import videojs from 'video.js';
import 'video.js/dist/video-js.css';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Film,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildBunnyResolutionCacheKey,
  bunnyResolutionCache,
  type BunnyResolutionPayload,
} from '@/lib/bunny-resolution-cache';
import {
  ANISTREAM_MAX_RECOVERY_RETRIES,
  BCDN_MAX_RECOVERY_RETRIES,
  MYWALLPAPER_MAX_RECOVERY_RETRIES,
  MAX_HLS_NETWORK_RETRIES,
  canUseDirectMaximaimgFallback,
  canUseProxyFallback,
  classifyHlsError,
  createBCdnStartupTracker,
  createHlsMasterPlaylistBlobUrl,
  createHlsRecoveryController,
  createSeekStallRecoveryController,
  createSegmentTelemetryTracker,
  doesFragmentCoverTime,
  getForwardBufferSeconds,
  getHlsConfigForProvider,
  isAniStreamHlsSource,
  isBCdnHlsSource,
  isDirectAniStreamHlsSource,
  isDirectBCdnHlsSource,
  isFragmentStaleForSeek,
  isPreloadableHlsSource,
  loadHlsModule,
  preloadHlsModule,
  resolveLatencywriterDirectRequestUrl,
  shouldRestartHlsLoadOnSeek,
  buildHlsMasterPlaylistContent,
  type PlaybackStrategy,
} from '@/lib/hls-playback';
import {
  createAdaptiveBufferManager,
  detectDeviceBufferEnvironment,
} from '@/lib/adaptive-buffer';
import {
  classifyPlaybackSourceCategory,
  createPlaybackDiagnosticsCollector,
  formatRemoteControlDiagnosticCode,
  mapHlsErrorToDiagnostic,
  type PlaybackDeliveryMode,
  type PlaybackDiagnosticEvent,
  type VideoMediaLifecycleEvent,
} from '@/lib/playback-diagnostics';
import { createRemoteControlDiagCollector } from '@/lib/remote-control-diagnostics';
import { isOpeningSkipVisible } from '@/lib/opening-skip';
import { resolvePlayerPosterUrl } from '@/lib/image-optimization';
import type { PlayableSource, PublicSubtitleTrack } from '@/lib/types';
import {
  areBufferedSegmentsEqual,
  extractBufferedSegments,
  isTimeInBufferedRanges,
  type BufferedSegmentPercent,
} from '@/lib/buffer-indicator';
import {
  computeRestoredPlaybackTime,
  getSelectableQualities,
  resolveInitialQualityKey,
  shouldShowQualitySelector,
  type PublicQualitySource,
  type VideoQualityKey,
} from '@/lib/video-qualities';
import {
  buildIframeSrcWithFreshTime,
  getIframeElementProps,
  getNextFallbackSourceIndex,
  isDirectMediaUrl,
  isLatencywriterUplinkUrl,
} from '@/lib/video-sources';

import {
  IframePlayerControls,
  type IframeHandshakeStatus,
} from '@/components/IframePlayerControls';
import { buildEnhancedIframeUrl } from '@/lib/iframe-controls';
import {
  DEFAULT_IFRAME_LOAD_TIMEOUT_MS,
  DEFAULT_IFRAME_STABILIZATION_DELAY_MS,
  createIframeLoadingController,
  type IframeLoadStatus,
  type IframeLoadingController,
} from '@/lib/iframe-loading';
import {
  DEFAULT_PLAYBACK_RATE,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
  clampPlaybackRate,
  formatPlaybackRate,
  getPlaybackRatePercent,
} from '@/lib/playback-speed';

interface EpisodePlayerProps {
  episodeId?: string;
  title: string;
  posterUrl: string;
  sources: PlayableSource[];
  qualities?: PublicQualitySource[];
  subtitles?: PublicSubtitleTrack[];
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
  /**
   * Optional stabilization window after iframe `load` event (clamped to 500..1000 ms).
   */
  iframeStabilizationDelayMs?: number;
  /**
   * Optional iframe load timeout in milliseconds.
   */
  iframeLoadTimeoutMs?: number;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function EpisodePlayer({
  episodeId,
  title,
  posterUrl,
  sources,
  qualities = [],
  subtitles = [],
  openingStartSeconds = null,
  openingEndSeconds = null,
  iframeStabilizationDelayMs = DEFAULT_IFRAME_STABILIZATION_DELAY_MS,
  iframeLoadTimeoutMs = DEFAULT_IFRAME_LOAD_TIMEOUT_MS,
}: EpisodePlayerProps) {
  const prefersReducedMotion = useReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoJsPlayerRef = useRef<any>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const scrubberRef = useRef<HTMLDivElement>(null);
  const hlsInstanceRef = useRef<any>(null);
  const hlsRecoveryControllerRef = useRef<ReturnType<typeof createHlsRecoveryController> | null>(
    null
  );
  const hlsRecoveryCleanupRef = useRef<(() => void) | null>(null);
  const seekStallRecoveryRef = useRef<ReturnType<typeof createSeekStallRecoveryController> | null>(
    null
  );
  const adaptiveBufferRef = useRef<ReturnType<typeof createAdaptiveBufferManager> | null>(null);
  const adaptiveBufferConnectionCleanupRef = useRef<(() => void) | null>(null);
  const segmentTelemetryRef = useRef<ReturnType<typeof createSegmentTelemetryTracker> | null>(
    null
  );
  const bcdnStartupTrackerRef = useRef<ReturnType<typeof createBCdnStartupTracker> | null>(null);
  const bcdnPostSeekMonitorRef = useRef<{
    targetTime: number;
    resumedAtTime: number | null;
    stalled: boolean;
    logged15s: boolean;
  } | null>(null);
  const remoteControlSeekTrackerRef = useRef<{
    seekId: number;
    startedAtMs: number;
    fromTimeSec: number | null;
    targetTimeSec: number | null;
    seekedAtMs: number | null;
    firstProgressAtMs: number | null;
    resumedAtMs: number | null;
    stallCountAfterSeek: number;
  } | null>(null);
  const remoteControlSeekSeqRef = useRef(0);
  const rcDiagCollectorRef = useRef(
    createRemoteControlDiagCollector({ deliveryMode: 'unknown' })
  );
  const bcdnFragLoadedCountRef = useRef(0);
  const activeMasterBlobUrlRef = useRef<string | null>(null);
  const diagnosticsCollectorRef = useRef<ReturnType<typeof createPlaybackDiagnosticsCollector> | null>(
    null
  );
  const playClickedAtRef = useRef<number | null>(null);
  const playStartedPerfMsRef = useRef<number | null>(null);
  const sourceLoadStartedAtRef = useRef<number | null>(null);
  const hasInitialLoadRecordedRef = useRef(false);
  const hasPlaybackStartedRef = useRef(false);
  const hasCompletedRunRef = useRef(false);
  const isBufferingRef = useRef(false);
  const seekStartTimeRef = useRef<number | null>(null);
  const seekFragLoadTimeRef = useRef<number | null>(null);
  const seekGenerationRef = useRef(0);
  const activeLoadingFragRef = useRef<{
    start?: number;
    end?: number;
    duration?: number;
    sn?: number | string;
    seekId: number;
    startedAtMs: number;
  } | null>(null);
  const lastCompletedSeekRef = useRef<{
    targetTime: number;
    completedAtMs: number;
  } | null>(null);
  const activeSeekTargetRef = useRef<{
    seekId: number;
    targetTime: number;
    startedAtMs: number;
    firstFragLogged: boolean;
  } | null>(null);
  const lastIssuedSeekRef = useRef<{ targetTime: number; issuedAtMs: number } | null>(null);
  const pendingHlsRecoveryRef = useRef<'network' | 'media' | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const seekFeedbackTimerRef = useRef<number | null>(null);
  const seekSequenceRef = useRef<{
    side: 'left' | 'right';
    baseTime: number;
    count: number;
    lastTapTime: number;
  } | null>(null);
  const sideTapRef = useRef<{
    side: 'left' | 'right';
    count: number;
    baseTime: number;
    lastTapTime: number;
    singleTapTimer: number | null;
    clearTimer: number | null;
  } | null>(null);
  const isMountedRef = useRef(true);

  const [hasStarted, setHasStarted] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [failedSlots, setFailedSlots] = useState<Set<number>>(() => new Set());

  // Resolved runtime mode for the active source (especially Bunny Stream -> HLS or iframe fallback)
  const [resolvedRuntime, setResolvedRuntime] = useState<{
    slot: number;
    mode: 'video' | 'hls' | 'iframe';
    url: string;
    audioUrl?: string | null;
    strategy: PlaybackStrategy;
  } | null>(null);

  const attemptedDirectSlotsRef = useRef<Set<number>>(new Set());
  const attemptedProxySlotsRef = useRef<Set<number>>(new Set());
  const bunnyCacheBypassRef = useRef(false);
  const bunnyFallbackScopeRef = useRef(`local-${Math.random().toString(36).slice(2, 10)}`);
  const iframeLoadingControllerRef = useRef<IframeLoadingController | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const [iframeReloadKey, setIframeReloadKey] = useState(0);
  const [iframeLoadStatus, setIframeLoadStatus] = useState<IframeLoadStatus>('loading');
  const iframeLoaded = iframeLoadStatus === 'loaded';
  const [iframeNativeControlsState, setIframeNativeControlsState] = useState<
    'probing' | 'connected' | 'fallback'
  >('probing');
  const [isLoadingSource, setIsLoadingSource] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [fatalErrorKind, setFatalErrorKind] = useState<'iframe' | 'media' | null>(null);
  const [posterError, setPosterError] = useState(false);

  // Video element state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedSegments, setBufferedSegments] = useState<BufferedSegmentPercent[]>([]);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [settingsSubmenu, setSettingsSubmenu] = useState<'main' | 'quality' | 'speed' | 'subtitles'>('main');

  const safeSubtitles = useMemo(
    () => (Array.isArray(subtitles) ? subtitles.filter((s) => s && typeof s.id === 'string' && s.id.trim().length > 0) : []),
    [subtitles]
  );
  const hasSubtitles = safeSubtitles.length > 0;
  const [selectedSubtitleId, setSelectedSubtitleId] = useState<string>(() => {
    const defaultTrack = Array.isArray(subtitles)
      ? subtitles.find((s) => s && s.isDefault && typeof s.id === 'string')
      : undefined;
    return defaultTrack ? defaultTrack.id : 'off';
  });
  const subtitleTrackElsRef = useRef<Map<string, HTMLTrackElement>>(new Map());
  const selectedSubtitleLabel = useMemo(() => {
    if (selectedSubtitleId === 'off') return 'Desativadas';
    return safeSubtitles.find((s) => s.id === selectedSubtitleId)?.label ?? 'Desativadas';
  }, [safeSubtitles, selectedSubtitleId]);

  const syncSubtitleTrackModes = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const managedTracks = new Set<TextTrack>();
    for (const track of safeSubtitles) {
      const trackEl = subtitleTrackElsRef.current.get(track.id);
      if (!trackEl?.track) continue;
      managedTracks.add(trackEl.track);
      const nextMode: TextTrackMode = track.id === selectedSubtitleId ? 'showing' : 'disabled';
      if (trackEl.track.mode !== nextMode) {
        try {
          trackEl.track.mode = nextMode;
        } catch {
          // ignora se o navegador restringir transição imediata
        }
      }
    }
    // Garante que nenhuma faixa residual fique sobreposta no elemento nativo
    const nativeTracks = videoEl.textTracks;
    if (nativeTracks) {
      for (let i = 0; i < nativeTracks.length; i++) {
        const nativeTrack = nativeTracks[i];
        if (nativeTrack && !managedTracks.has(nativeTrack) && selectedSubtitleId !== 'off') {
          if (nativeTrack.mode === 'showing') {
            try {
              nativeTrack.mode = 'disabled';
            } catch {
              // ignora
            }
          }
        }
      }
    }
  }, [safeSubtitles, selectedSubtitleId]);

  useEffect(() => {
    if (!hasSubtitles) {
      if (selectedSubtitleId !== 'off') {
        setSelectedSubtitleId('off');
      }
      return;
    }
    if (
      selectedSubtitleId !== 'off' &&
      !safeSubtitles.some((s) => s.id === selectedSubtitleId)
    ) {
      const defaultTrack = safeSubtitles.find((s) => s.isDefault);
      setSelectedSubtitleId(defaultTrack ? defaultTrack.id : 'off');
    }
  }, [hasSubtitles, safeSubtitles, selectedSubtitleId]);

  useEffect(() => {
    if (!hasSubtitles || !hasStarted || !resolvedRuntime || resolvedRuntime.mode === 'iframe') {
      return;
    }
    syncSubtitleTrackModes();
    const timer = window.setTimeout(syncSubtitleTrackModes, 150);
    return () => window.clearTimeout(timer);
  }, [hasSubtitles, hasStarted, resolvedRuntime, selectedSubtitleId, syncSubtitleTrackModes]);

  const selectableQualities = useMemo(
    () => getSelectableQualities(qualities),
    [qualities]
  );
  const showQualitySelector = shouldShowQualitySelector(selectableQualities);
  const [selectedQuality, setSelectedQuality] = useState<VideoQualityKey | null>(() =>
    resolveInitialQualityKey(qualities, sources[0] ?? null)
  );
  const pendingQualityRestoreRef = useRef<{
    time: number;
    wasPlaying: boolean;
  } | null>(null);
  const hlsDeferredStartRef = useRef<{ startPosition: number } | null>(null);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [hoverTime, setHoverTime] = useState<{ time: number; pct: number } | null>(null);
  const [isSeeking, setIsSeeking] = useState(false);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [isAdjustingVolume, setIsAdjustingVolume] = useState(false);
  const [isHoveringControls, setIsHoveringControls] = useState(false);
  const [seekFeedback, setSeekFeedback] = useState<{
    side: 'left' | 'right';
    seconds: number;
    key: number;
  } | null>(null);

  const safeActiveIndex =
    activeIndex >= 0 && activeIndex < sources.length ? activeIndex : 0;
  const selectedQualityEntry = useMemo(() => {
    if (!showQualitySelector || !selectedQuality) return null;
    return selectableQualities.find((entry) => entry.quality === selectedQuality) ?? null;
  }, [showQualitySelector, selectedQuality, selectableQualities]);
  const selectedQualitySource: PlayableSource | null = selectedQualityEntry?.source ?? null;
  const activeSource = selectedQualitySource ?? sources[safeActiveIndex] ?? null;
  const activeSourceRef = useRef(activeSource);
  activeSourceRef.current = activeSource;
  const runtimeSource = selectedQualitySource
    ? selectedQualitySource
    : resolvedRuntime
      ? (sources.find((s) => s.slot === resolvedRuntime.slot) ?? activeSource)
      : activeSource;
  const videoReferrerPolicyProps = {
    referrerPolicy:
      runtimeSource?.provider === 'remote_control' ? 'no-referrer' : undefined,
  } as Record<'referrerPolicy', 'no-referrer' | undefined>;

  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;

  const settingsMenuOpenRef = useRef(settingsMenuOpen);
  settingsMenuOpenRef.current = settingsMenuOpen;

  const isSeekingRef = useRef(isSeeking);
  isSeekingRef.current = isSeeking;

  const isAdjustingVolumeRef = useRef(isAdjustingVolume);
  isAdjustingVolumeRef.current = isAdjustingVolume;

  const isHoveringControlsRef = useRef(isHoveringControls);
  isHoveringControlsRef.current = isHoveringControls;

  const controlsVisibleRef = useRef(controlsVisible);
  controlsVisibleRef.current = controlsVisible;

  const pointerDownInfoRef = useRef<{
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
  } | null>(null);
  const lastTouchTapRef = useRef<{
    time: number;
    region: 'left' | 'center' | 'right';
  } | null>(null);
  const activeScrubPointerIdRef = useRef<number | null>(null);

  const cleanupHls = useCallback(() => {
    if (activeMasterBlobUrlRef.current) {
      try {
        URL.revokeObjectURL(activeMasterBlobUrlRef.current);
      } catch {}
      activeMasterBlobUrlRef.current = null;
    }
    if (hlsRecoveryCleanupRef.current) {
      try {
        hlsRecoveryCleanupRef.current();
      } catch {
        // Ignore cleanup errors
      }
      hlsRecoveryCleanupRef.current = null;
    }
    hlsRecoveryControllerRef.current = null;
    if (adaptiveBufferConnectionCleanupRef.current) {
      try {
        adaptiveBufferConnectionCleanupRef.current();
      } catch {
        // Ignore cleanup errors
      }
      adaptiveBufferConnectionCleanupRef.current = null;
    }
    if (adaptiveBufferRef.current) {
      try {
        adaptiveBufferRef.current.dispose();
      } catch {
        // Ignore cleanup errors
      }
      adaptiveBufferRef.current = null;
    }
    if (seekStallRecoveryRef.current) {
      try {
        seekStallRecoveryRef.current.dispose();
      } catch {
        // Ignore cleanup errors
      }
      seekStallRecoveryRef.current = null;
    }
    segmentTelemetryRef.current = null;
    bcdnStartupTrackerRef.current = null;
    bcdnPostSeekMonitorRef.current = null;
    bcdnFragLoadedCountRef.current = 0;
    activeSeekTargetRef.current = null;
    activeLoadingFragRef.current = null;
    lastCompletedSeekRef.current = null;
    lastIssuedSeekRef.current = null;
    hlsDeferredStartRef.current = null;
    if (hlsInstanceRef.current) {
      try {
        hlsInstanceRef.current.destroy();
      } catch {
        // Ignore cleanup errors
      }
      hlsInstanceRef.current = null;
    }
  }, []);

  const clearHideControlsTimer = useCallback(() => {
    if (hideControlsTimerRef.current !== null) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
  }, []);

  const scheduleHideControls = useCallback(() => {
    clearHideControlsTimer();
    if (
      !isPlaying ||
      settingsMenuOpenRef.current ||
      isSeekingRef.current ||
      isAdjustingVolumeRef.current ||
      isHoveringControlsRef.current
    ) {
      return;
    }
    hideControlsTimerRef.current = window.setTimeout(() => {
      if (
        isMountedRef.current &&
        videoRef.current &&
        !videoRef.current.paused &&
        !settingsMenuOpenRef.current &&
        !isSeekingRef.current &&
        !isAdjustingVolumeRef.current &&
        !isHoveringControlsRef.current
      ) {
        setControlsVisible(false);
        const player = videoJsPlayerRef.current;
        if (player) {
          try {
            player.userActive(false);
          } catch {}
        }
      }
    }, 3000);
  }, [clearHideControlsTimer, isPlaying]);

  const reportActivity = useCallback(() => {
    setControlsVisible(true);
    scheduleHideControls();
    const player = videoJsPlayerRef.current;
    if (player) {
      try {
        player.userActive(true);
        player.reportUserActivity();
      } catch {}
    }
  }, [scheduleHideControls]);

  const clearIframeLoadTimer = useCallback(() => {
    if (iframeLoadingControllerRef.current) {
      iframeLoadingControllerRef.current.dispose();
      iframeLoadingControllerRef.current = null;
    }
  }, []);

  const getDiagnosticsCollector = useCallback(() => {
    try {
      if (!diagnosticsCollectorRef.current) {
        diagnosticsCollectorRef.current = createPlaybackDiagnosticsCollector();
      }
      return diagnosticsCollectorRef.current;
    } catch {
      return null;
    }
  }, []);

  const emitDiagnostic = useCallback(
    (
      event: Omit<
        PlaybackDiagnosticEvent,
        'timestamp' | 'sessionId' | 'slot' | 'sourceCategory' | 'deliveryMode'
      > & {
        slot?: 1 | 2 | 3 | 4 | 5;
        source?: PlayableSource | null;
        strategy?: PlaybackStrategy | null;
      }
    ) => {
      try {
        const collector = getDiagnosticsCollector();
        if (!collector) return;
        const targetSource = event.source ?? activeSourceRef.current;
        const slot = event.slot ?? targetSource?.slot;
        if (!slot) return;
        const strategy =
          event.strategy ??
          (targetSource?.kind === 'iframe'
            ? 'iframe'
            : targetSource?.needsProxy
              ? 'proxy'
              : 'direct');
        const deliveryMode: PlaybackDeliveryMode =
          strategy === 'iframe' ? 'iframe' : strategy === 'proxy' ? 'proxy' : 'direct';
        const sourceCategory = classifyPlaybackSourceCategory(targetSource, strategy);

        const { source: _s, strategy: _st, slot: _sl, ...rest } = event;
        collector.record({
          ...rest,
          slot,
          sourceCategory,
          deliveryMode,
        });
      } catch {
        // Diagnóstico é estritamente fail-open e nunca interrompe a reprodução
      }
    },
    [getDiagnosticsCollector]
  );

  const emitDiagnosticRef = useRef(emitDiagnostic);
  emitDiagnosticRef.current = emitDiagnostic;

  const isLoadingSourceRef = useRef(isLoadingSource);
  isLoadingSourceRef.current = isLoadingSource;

  const emitRemoteControlVideoDiagnostic = useCallback(
    (
      mediaEvent: VideoMediaLifecycleEvent,
      videoEl?: HTMLVideoElement | null,
      loadingOverride?: boolean
    ) => {
      if (
        !resolvedRuntime ||
        resolvedRuntime.mode !== 'video' ||
        runtimeSource?.provider !== 'remote_control'
      ) {
        return;
      }
      const v = videoEl ?? videoRef.current;
      const readyState = typeof v?.readyState === 'number' ? v.readyState : null;
      const networkState = typeof v?.networkState === 'number' ? v.networkState : null;
      const mediaErrorCode = typeof v?.error?.code === 'number' ? v.error.code : null;
      const isLoading =
        typeof loadingOverride === 'boolean' ? loadingOverride : isLoadingSourceRef.current;
      const deliveryMode: PlaybackDeliveryMode =
        resolvedRuntime.strategy === 'proxy' ? 'proxy' : 'direct';
      const errorCode = formatRemoteControlDiagnosticCode({
        mediaEvent,
        readyState,
        networkState,
        mediaErrorCode,
        isLoading,
      });

      const currentTimeSec =
        typeof v?.currentTime === 'number' && Number.isFinite(v.currentTime)
          ? Number(v.currentTime.toFixed(2))
          : null;
      const forwardBufferSec =
        v && currentTimeSec !== null
          ? Number(getForwardBufferSeconds(v.buffered, v.currentTime).toFixed(2))
          : null;
      const bufferedRanges: Array<[number, number]> = [];
      if (v?.buffered) {
        const limit = Math.min(v.buffered.length, 6);
        for (let i = 0; i < limit; i++) {
          try {
            bufferedRanges.push([
              Number(v.buffered.start(i).toFixed(2)),
              Number(v.buffered.end(i).toFixed(2)),
            ]);
          } catch {
            // ignore
          }
        }
      }
      const rcSeek = remoteControlSeekTrackerRef.current;
      const nowPerf = performance.now();
      if (rcSeek && (mediaEvent === 'waiting' || mediaEvent === 'stalled')) {
        rcSeek.stallCountAfterSeek += 1;
      }
      let seekToPlayingMs: number | null = null;
      if (rcSeek && mediaEvent === 'playing' && rcSeek.resumedAtMs === null) {
        rcSeek.resumedAtMs = nowPerf;
        seekToPlayingMs = Math.max(0, Math.round(nowPerf - rcSeek.startedAtMs));
      }

      console.info('[Hikari Player MP4 Diagnostic]', {
        provider: 'remote_control',
        deliveryMode,
        event: mediaEvent,
        readyState,
        networkState,
        mediaErrorCode,
        isLoading,
        currentTimeSec,
        forwardBufferSec,
        bufferedRanges,
        ...(rcSeek
          ? {
              seekId: rcSeek.seekId,
              seekElapsedMs: Math.max(0, Math.round(nowPerf - rcSeek.startedAtMs)),
              stallCountAfterSeek: rcSeek.stallCountAfterSeek,
              ...(seekToPlayingMs !== null ? { seekToPlayingMs } : {}),
            }
          : {}),
      });

      rcDiagCollectorRef.current.recordEvent(mediaEvent, v);

      emitDiagnostic({
        type: 'video_lifecycle',
        slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
        source: runtimeSource,
        strategy: resolvedRuntime.strategy,
        provider: 'remote_control',
        mediaEvent,
        readyState,
        networkState,
        ...(mediaErrorCode !== null ? { mediaErrorCode } : {}),
        isLoading,
        errorCode,
      });
    },
    [emitDiagnostic, resolvedRuntime, runtimeSource]
  );

  const syncBufferedSegments = useCallback((videoEl?: HTMLVideoElement | null) => {
    const v = videoEl ?? videoRef.current;
    if (!v) return;
    const validDuration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    const nextSegments = extractBufferedSegments(v.buffered, validDuration);
    setBufferedSegments((prev) =>
      areBufferedSegmentsEqual(prev, nextSegments) ? prev : nextSegments
    );
  }, []);

  const syncBufferedSegmentsRef = useRef(syncBufferedSegments);
  syncBufferedSegmentsRef.current = syncBufferedSegments;

  // Mantém a barra branca atualizada e garante preenchimento contínuo do buffer durante a pausa
  // (em HLS.js/MSE, onTimeUpdate para e onProgress nem sempre dispara enquanto o vídeo está pausado).
  useEffect(() => {
    if (!hasStarted || !resolvedRuntime || resolvedRuntime.mode === 'iframe' || fatalError) {
      return;
    }
    if (isPlaying) {
      return;
    }
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || v.ended) return;
      syncBufferedSegmentsRef.current(v);
      if (v.paused && resolvedRuntime.mode === 'hls') {
        adaptiveBufferRef.current?.onTick(v.currentTime, v.buffered, true, v.readyState);
      }
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasStarted, resolvedRuntime, fatalError, isPlaying]);

  useEffect(() => {
    isMountedRef.current = true;
    const handlePageHide = () => {
      try {
        diagnosticsCollectorRef.current?.flushCritical();
      } catch {
        // Ignore flush errors
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      isMountedRef.current = false;
      window.removeEventListener('pagehide', handlePageHide);
      try {
        diagnosticsCollectorRef.current?.dispose();
        diagnosticsCollectorRef.current = null;
      } catch {
        // Ignore cleanup errors
      }
      clearIframeLoadTimer();
      clearHideControlsTimer();
      if (singleTapTimerRef.current !== null) {
        window.clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      if (seekFeedbackTimerRef.current !== null) {
        window.clearTimeout(seekFeedbackTimerRef.current);
        seekFeedbackTimerRef.current = null;
      }
      if (sideTapRef.current) {
        if (sideTapRef.current.singleTapTimer) window.clearTimeout(sideTapRef.current.singleTapTimer);
        if (sideTapRef.current.clearTimer) window.clearTimeout(sideTapRef.current.clearTimer);
        sideTapRef.current = null;
      }
    };
  }, [clearHideControlsTimer, clearIframeLoadTimer]);

  // Dynamic preconnect & DNS prefetch for external video CDN origins (e.g. cdn-s01.mywallpaper-4k-image.net, Mux, R2, etc.)
  useEffect(() => {
    if (!hasStarted) return;
    const url = resolvedRuntime?.url ?? activeSource?.playUrl ?? activeSource?.resolvedUrl;
    if (!url) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const origin = parsed.origin;
      if (typeof window !== 'undefined' && origin === window.location.origin) return;

      const preconnectLink = document.createElement('link');
      preconnectLink.rel = 'preconnect';
      preconnectLink.href = origin;
      preconnectLink.crossOrigin = 'anonymous';

      const dnsPrefetchLink = document.createElement('link');
      dnsPrefetchLink.rel = 'dns-prefetch';
      dnsPrefetchLink.href = origin;

      document.head.appendChild(preconnectLink);
      document.head.appendChild(dnsPrefetchLink);

      return () => {
        try {
          document.head.removeChild(preconnectLink);
          document.head.removeChild(dnsPrefetchLink);
        } catch {}
      };
    } catch {}
  }, [hasStarted, resolvedRuntime?.url, activeSource?.playUrl, activeSource?.resolvedUrl]);

  // Initialize Video.js for official activity detection and control management
  useEffect(() => {
    if (!hasStarted || !resolvedRuntime || resolvedRuntime.mode === 'iframe') {
      if (videoJsPlayerRef.current) {
        try {
          videoJsPlayerRef.current.dispose();
        } catch {}
        videoJsPlayerRef.current = null;
      }
      return;
    }

    const videoEl = videoRef.current;
    if (!videoEl) return;

    if (!videoJsPlayerRef.current) {
      let player: any = null;
      try {
        player = (videojs as any)(videoEl, {
          controls: false,
          autoplay: false,
          preload: 'none',
          userActions: {
            click: false,
            doubleClick: false,
          },
          inactivityTimeout: 3000,
        });
      } catch (err) {
        console.warn('[Hikari Player] Video.js init fallback:', err);
        const listeners: Record<string, (() => void)[]> = {};
        player = {
          on(evt: string, fn: () => void) {
            (listeners[evt] ||= []).push(fn);
          },
          off(evt: string, fn: () => void) {
            listeners[evt] = (listeners[evt] || []).filter((cb) => cb !== fn);
          },
          trigger(evt: string) {
            listeners[evt]?.forEach((fn) => fn());
          },
          userActive(val?: boolean) {
            if (val === true) {
              this.trigger('useractive');
            } else if (val === false) {
              this.trigger('userinactive');
            }
          },
          reportUserActivity() {
            this.trigger('useractive');
          },
          dispose() {
            listeners['useractive'] = [];
            listeners['userinactive'] = [];
          },
        };
      }

      if (player) {
        videoJsPlayerRef.current = player;

        player.on('useractive', () => {
          if (isMountedRef.current) {
            setControlsVisible(true);
          }
        });

        player.on('userinactive', () => {
          if (
            isMountedRef.current &&
            videoRef.current &&
            !videoRef.current.paused &&
            !settingsMenuOpenRef.current &&
            !isSeekingRef.current &&
            !isAdjustingVolumeRef.current &&
            !isHoveringControlsRef.current
          ) {
            setControlsVisible(false);
          }
        });
      }
    }

    return () => {
      if (videoJsPlayerRef.current) {
        try {
          videoJsPlayerRef.current.dispose();
        } catch {}
        videoJsPlayerRef.current = null;
      }
    };
  }, [hasStarted, resolvedRuntime]);

  // Keep controls visible during active interactions or auto-hide after inactivity
  useEffect(() => {
    if (!hasStarted || resolvedRuntime?.mode === 'iframe') return;

    if (
      !isPlaying ||
      settingsMenuOpen ||
      isSeeking ||
      isAdjustingVolume ||
      isHoveringControls
    ) {
      clearHideControlsTimer();
      setControlsVisible(true);
      return;
    }

    scheduleHideControls();
  }, [
    hasStarted,
    resolvedRuntime?.mode,
    isPlaying,
    settingsMenuOpen,
    isSeeking,
    isAdjustingVolume,
    isHoveringControls,
    clearHideControlsTimer,
    scheduleHideControls,
  ]);

  // Ensure volume-slider interaction lock never sticks if pointer is released outside slider
  useEffect(() => {
    if (!isAdjustingVolume) return;
    const stopAdjusting = () => {
      setIsAdjustingVolume(false);
    };
    window.addEventListener('pointerup', stopAdjusting);
    window.addEventListener('pointercancel', stopAdjusting);
    return () => {
      window.removeEventListener('pointerup', stopAdjusting);
      window.removeEventListener('pointercancel', stopAdjusting);
    };
  }, [isAdjustingVolume]);

  // Close settings menu when clicking outside
  useEffect(() => {
    if (!settingsMenuOpen) return;
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-settings-control]')) {
        setSettingsMenuOpen(false);
        setSettingsSubmenu('main');
      }
    };
    document.addEventListener('pointerdown', handleClickOutside);
    return () => {
      document.removeEventListener('pointerdown', handleClickOutside);
    };
  }, [settingsMenuOpen]);

  const triggerFailover = useCallback(
    (failedSlot: number, reason: string, errorKind: 'iframe' | 'media' = 'media') => {
      clearIframeLoadTimer();
      cleanupHls();

      const failedSource = sources.find((s) => s.slot === failedSlot) ?? activeSourceRef.current;

      setFailedSlots((prev) => {
        const next = new Set(prev);
        next.add(failedSlot);
        const fallbackIdx = getNextFallbackSourceIndex(sources, safeActiveIndex, next);
        const nextSource = fallbackIdx !== null ? sources[fallbackIdx] : null;
        if (fallbackIdx !== null && nextSource) {
          emitDiagnosticRef.current({
            type: 'failover',
            slot: failedSource?.slot ?? (failedSlot as 1 | 2 | 3 | 4 | 5),
            source: failedSource,
            errorCode: errorKind === 'iframe' ? 'iframe_failover' : 'media_failover',
          });
          emitDiagnosticRef.current({
            type: 'source_switch',
            slot: nextSource.slot,
            source: nextSource,
            fromSlot: failedSource?.slot ?? (failedSlot as 1 | 2 | 3 | 4 | 5),
            toSlot: nextSource.slot,
            switchReason: 'failover',
          });
          const failureLabel =
            errorKind === 'iframe'
              ? 'player do provedor não carregou'
              : 'fonte indisponível';
          setStatusNotice(
            `${sources[safeActiveIndex]?.label ?? 'Fonte atual'} (${failureLabel}) — alternando para ${nextSource.label}...`
          );
          setActiveIndex(fallbackIdx);
          setFatalError(null);
          setFatalErrorKind(null);
        } else {
          emitDiagnosticRef.current({
            type: 'failover',
            slot: failedSource?.slot ?? (failedSlot as 1 | 2 | 3 | 4 | 5),
            source: failedSource,
            errorCode: 'failover_exhausted',
          });
          emitDiagnosticRef.current({
            type: 'fatal_playback_failure',
            slot: failedSource?.slot ?? (failedSlot as 1 | 2 | 3 | 4 | 5),
            source: failedSource,
            errorCode: errorKind === 'iframe' ? 'iframe_unavailable' : 'all_sources_failed',
          });
          setStatusNotice(null);
          setFatalErrorKind(errorKind);
          setFatalError(
            reason ||
              (errorKind === 'iframe'
                ? 'Player do provedor não carregou.'
                : 'Fonte indisponível.')
          );
        }
        return next;
      });
    },
    [safeActiveIndex, cleanupHls, clearIframeLoadTimer, sources]
  );

  const triggerFailoverRef = useRef(triggerFailover);
  triggerFailoverRef.current = triggerFailover;

  // Preload hls.js chunk in parallel for any active HLS source (without loading manifests/segments)
  useEffect(() => {
    if (
      !isPreloadableHlsSource(activeSource) &&
      !isAniStreamHlsSource(activeSource) &&
      !isBCdnHlsSource(activeSource)
    ) {
      return;
    }
    preloadHlsModule();
  }, [activeSource]);

  // Resolve source ONLY after user clicks Play
  useEffect(() => {
    if (!hasStarted || !activeSource) return;

    let cancelled = false;
    hasInitialLoadRecordedRef.current = false;
    hasPlaybackStartedRef.current = false;
    hasCompletedRunRef.current = false;
    isBufferingRef.current = false;
    pendingHlsRecoveryRef.current = null;
    sourceLoadStartedAtRef.current = Date.now();
    setFatalError(null);
    setFatalErrorKind(null);
    setIsLoadingSource(true);
    if (!pendingQualityRestoreRef.current) {
      setCurrentTime(0);
      setIsPlaying(false);
    }
    setDuration(0);
    setBufferedSegments([]);

    async function prepareActiveSource(source: PlayableSource) {
      const isBlobDirect =
        Boolean(source.resolvedUrl && isDirectMediaUrl(source.resolvedUrl)) ||
        Boolean(source.rawUrl && isDirectMediaUrl(source.rawUrl)) ||
        isDirectMediaUrl(source.playUrl);
      if (isBlobDirect) {
        clearIframeLoadTimer();
        if (!cancelled) {
          setResolvedRuntime({
            slot: source.slot,
            mode: 'video',
            url: source.resolvedUrl || source.rawUrl || source.playUrl,
            strategy: 'direct',
          });
        }
        return;
      }

      if (source.kind === 'iframe') {
        pendingQualityRestoreRef.current = null;
        clearIframeLoadTimer();
        if (!cancelled) {
          const freshUrl = buildIframeSrcWithFreshTime(source.playUrl);
          setIframeLoadStatus('loading');
          setResolvedRuntime({
            slot: source.slot,
            mode: 'iframe',
            url: freshUrl,
            strategy: 'iframe',
          });
          setIsLoadingSource(true);
        }
        return;
      }

      if (source.kind === 'bunny' && source.requiresServerResolve) {
        const targetBunnyUrl = source.rawUrl || source.resolvedUrl || source.playUrl;
        const shouldBypassCache = bunnyCacheBypassRef.current;
        bunnyCacheBypassRef.current = false;
        const cacheKey = buildBunnyResolutionCacheKey({
          episodeId: episodeId ?? bunnyFallbackScopeRef.current,
          slot: source.slot,
          quality: selectedQuality ?? null,
          url: targetBunnyUrl,
        });
        try {
          const payload = await bunnyResolutionCache.resolve(
            cacheKey,
            async (): Promise<BunnyResolutionPayload> => {
              const res = await fetch(
                `/api/resolve-bunny?url=${encodeURIComponent(targetBunnyUrl)}`
              );
              if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
              }
              return (await res.json()) as BunnyResolutionPayload;
            },
            { bypass: shouldBypassCache, requestUrl: targetBunnyUrl }
          );
          if (cancelled) return;
          if (payload.ok && payload.hlsUrl) {
            setResolvedRuntime({
              slot: source.slot,
              mode: 'hls',
              url: payload.hlsUrl,
              strategy: 'direct',
            });
          } else {
            setStatusNotice(
              payload.reason ?? 'Usando reprodução via embed para Bunny Stream.'
            );
            setIframeLoadStatus('loading');
            setResolvedRuntime({
              slot: source.slot,
              mode: 'iframe',
              url: payload.embedUrl || source.fallbackIframeUrl || source.playUrl,
              strategy: 'iframe',
            });
            setIsLoadingSource(true);
          }
        } catch {
          if (cancelled) return;
          if (source.fallbackIframeUrl) {
            setIframeLoadStatus('loading');
            setResolvedRuntime({
              slot: source.slot,
              mode: 'iframe',
              url: source.fallbackIframeUrl,
              strategy: 'iframe',
            });
            setIsLoadingSource(true);
          } else {
            triggerFailover(source.slot, 'Falha ao resolver fonte Bunny Stream.');
          }
        }
        return;
      }

      if (source.kind === 'hls') {
        if (!cancelled) {
          const nextRuntime = {
            slot: source.slot,
            mode: 'hls' as const,
            url: source.playUrl,
            audioUrl: source.audioUrl ?? null,
            strategy: (source.needsProxy ? 'proxy' : 'direct') as PlaybackStrategy,
          };
          setResolvedRuntime((prev) =>
            prev &&
            prev.slot === nextRuntime.slot &&
            prev.mode === nextRuntime.mode &&
            prev.url === nextRuntime.url &&
            (prev.audioUrl ?? null) === nextRuntime.audioUrl &&
            prev.strategy === nextRuntime.strategy
              ? prev
              : nextRuntime
          );
        }
        return;
      }

      // Direct mp4 / webm
      if (!cancelled) {
        setResolvedRuntime({
          slot: source.slot,
          mode: 'video',
          url: source.playUrl,
          strategy: source.needsProxy ? 'proxy' : 'direct',
        });
      }
    }

    prepareActiveSource(activeSource);

    return () => {
      cancelled = true;
    };
  }, [hasStarted, activeSource, episodeId, selectedQuality, iframeReloadKey, clearIframeLoadTimer, triggerFailover]);

  // Lifecycle do carregamento inteligente do iframe gerenciado após definição de enhancedIframe

  // Mount video/hls.js playback ONLY after user interaction & source resolution
  useEffect(() => {
    if (!hasStarted || !resolvedRuntime || resolvedRuntime.mode === 'iframe') {
      cleanupHls();
      return;
    }

    const video = videoRef.current;
    if (!video) return;

    let cancelled = false;
    cleanupHls();

    const startPlayback = async () => {
      try {
        video.playbackRate = playbackRateRef.current;
        await video.play();
      } catch {
        // Browser may require explicit interaction if switched asynchronously; keep controls visible
        setControlsVisible(true);
      }
    };

    if (resolvedRuntime.mode === 'video') {
      const targetPreload = pendingQualityRestoreRef.current ? 'metadata' : 'none';
      if (video.preload !== targetPreload) {
        video.preload = targetPreload;
      }
      if (video.getAttribute('src') !== resolvedRuntime.url) {
        video.src = resolvedRuntime.url;
        video.load();
      }
      setIsLoadingSource(false);
      if (!pendingQualityRestoreRef.current) {
        void startPlayback();
      }
      return () => {
        video.pause();
      };
    }

    // HLS mode: prefer hls.js on MSE-capable browsers (desktop + Android), native HLS on iOS/Safari
    async function attachHls() {
      const el = videoRef.current;
      if (!el || !resolvedRuntime) return;

      console.info(
        `[Hikari Player] Iniciando reprodução HLS (slot=${resolvedRuntime.slot}, estratégia=${resolvedRuntime.strategy}).`
      );

      try {
        const HlsModule = await loadHlsModule();
        const Hls = HlsModule.default;

        if (cancelled) return;

        const videoPlaylistUrl = resolvedRuntime.url;
        const audioPlaylistUrl = resolvedRuntime.audioUrl?.trim() || null;
        const blobBaseOrigin =
          typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : undefined;
        let finalMasterUrl = videoPlaylistUrl;
        let masterContent = '';

        if (audioPlaylistUrl) {
          masterContent = buildHlsMasterPlaylistContent(
            videoPlaylistUrl,
            audioPlaylistUrl,
            blobBaseOrigin
          );
          const startsWithExt = masterContent.startsWith('#EXTM3U');
          const containsAudioMedia = masterContent.includes('#EXT-X-MEDIA:TYPE=AUDIO');
          const containsGroupAudio = masterContent.includes('AUDIO="audio"') || masterContent.includes('GROUP-ID="audio"');

          if (!startsWithExt || !containsAudioMedia || !containsGroupAudio) {
            console.error('[Hikari Player] Erro crítico: Manifesto mestre HLS inválido para áudio separado!', {
              startsWithExt,
              containsAudioMedia,
              containsGroupAudio,
            });
            throw new Error('Falha ao gerar manifesto mestre HLS válido com áudio separado.');
          }

          finalMasterUrl = createHlsMasterPlaylistBlobUrl(
            videoPlaylistUrl,
            audioPlaylistUrl,
            blobBaseOrigin
          );
          activeMasterBlobUrlRef.current = finalMasterUrl;
        }

        if (Hls.isSupported()) {
          const isLatencywriterDirect =
            resolvedRuntime.strategy === 'direct' &&
            (activeSourceRef.current?.provider === 'latencywriter' ||
              isLatencywriterUplinkUrl(videoPlaylistUrl) ||
              Boolean(audioPlaylistUrl && isLatencywriterUplinkUrl(audioPlaylistUrl)));
          let latencywriterMasterBaseUrl = videoPlaylistUrl;
          let latencywriterAudioBaseUrl =
            audioPlaylistUrl && isLatencywriterUplinkUrl(audioPlaylistUrl)
              ? audioPlaylistUrl
              : '';

          const isAniStreamSource = activeSourceRef.current?.provider === 'anistream';
          const isBCdnSource = activeSourceRef.current?.provider === 'bcdn';
          const isMywallpaperSource = activeSourceRef.current?.provider === 'mywallpaper';
          const isTrackedHlsSource = isBCdnSource || isMywallpaperSource;
          const telemetryTag = isBCdnSource
            ? 'B-CDN'
            : isMywallpaperSource
              ? 'MyWallpaper'
              : 'AniStream';
          const isFastStartupSource =
            isAniStreamSource || isBCdnSource || isMywallpaperSource;
          const segmentTelemetry = isFastStartupSource
            ? createSegmentTelemetryTracker({
                playStartedAtMs: playStartedPerfMsRef.current,
                deliveryMode: resolvedRuntime.strategy === 'proxy' ? 'proxy' : 'direct',
              })
            : null;
          segmentTelemetryRef.current = segmentTelemetry;
          const bcdnStartupTracker = isTrackedHlsSource
            ? createBCdnStartupTracker(playStartedPerfMsRef.current)
            : null;
          bcdnStartupTrackerRef.current = bcdnStartupTracker;

          const pendingStartTime =
            pendingQualityRestoreRef.current && pendingQualityRestoreRef.current.time > 0
              ? pendingQualityRestoreRef.current.time
              : -1;
          const isPausedQualityRestore = Boolean(
            pendingQualityRestoreRef.current && !pendingQualityRestoreRef.current.wasPlaying
          );
          if (isPausedQualityRestore) {
            hlsDeferredStartRef.current = {
              startPosition: Math.max(0, pendingQualityRestoreRef.current?.time ?? 0),
            };
          } else {
            hlsDeferredStartRef.current = null;
          }
          const hls = new Hls({
            ...getHlsConfigForProvider(activeSourceRef.current?.provider, pendingStartTime),
            ...(isPausedQualityRestore ? { autoStartLoad: false } : {}),
            ...(isLatencywriterDirect
              ? {
                  xhrSetup: (xhr, url, context) => {
                    if (url.startsWith('blob:') || url.startsWith('data:')) {
                      return;
                    }
                    const frag =
                      context && typeof context === 'object' && 'frag' in context
                        ? (context as { frag?: { baseurl?: string; type?: string } }).frag
                        : undefined;
                    const fragBaseUrl = frag?.baseurl;
                    const isAudioRequest = (() => {
                      if (context?.type === 'audioTrack' || frag?.type === 'audio') {
                        return true;
                      }
                      if (fragBaseUrl && isLatencywriterUplinkUrl(fragBaseUrl)) {
                        const lowerFrag = fragBaseUrl.toLowerCase();
                        if (lowerFrag.includes('/hls2-c/') || lowerFrag.includes('index-a1.m3u8')) {
                          return true;
                        }
                      }
                      if (
                        url.toLowerCase().includes('/hls2-c/') ||
                        url.toLowerCase().includes('index-a1.m3u8') ||
                        url.toLowerCase().includes('_audio')
                      ) {
                        return true;
                      }
                      if (!latencywriterAudioBaseUrl) {
                        return false;
                      }
                      try {
                        const reqUrl = new URL(url, latencywriterAudioBaseUrl);
                        const audioBase = new URL(latencywriterAudioBaseUrl);
                        const reqPath = reqUrl.pathname.toLowerCase();
                        const audioPath = audioBase.pathname.toLowerCase();
                        const audioDir = audioPath.substring(0, audioPath.lastIndexOf('/') + 1);

                        if (
                          reqPath.includes('index-a1.m3u8') ||
                          reqPath.includes('_audio') ||
                          reqPath.includes('/hls2-c/') ||
                          reqPath.endsWith('.m4a') ||
                          reqPath.endsWith('.aac') ||
                          (audioDir && audioDir !== '/' && reqPath.startsWith(audioDir))
                        ) {
                          return true;
                        }

                        return false;
                      } catch {
                        return (
                          url.includes('index-a1.m3u8') ||
                          url.includes('/hls2-c/') ||
                          url.includes('.m4a') ||
                          url.includes('.aac')
                        );
                      }
                    })();

                    const fallbackBaseUrl =
                      isAudioRequest && latencywriterAudioBaseUrl
                        ? latencywriterAudioBaseUrl
                        : latencywriterMasterBaseUrl;
                    const primaryFragBaseUrl =
                      fragBaseUrl && isLatencywriterUplinkUrl(fragBaseUrl)
                        ? fragBaseUrl
                        : fallbackBaseUrl;
                    const rewrittenUrl = resolveLatencywriterDirectRequestUrl(
                      url,
                      fallbackBaseUrl,
                      primaryFragBaseUrl
                    );
                    if (isAudioRequest) {
                      console.log('[AUD] REWRITE', { antes: url, depois: rewrittenUrl, mudou: rewrittenUrl !== url, audioBase: latencywriterAudioBaseUrl });
                    }
                    if (rewrittenUrl !== url) {
                      context.url = rewrittenUrl;
                      xhr.open('GET', rewrittenUrl, true);
                    }
                  },
                }
              : {}),
          });
          hlsInstanceRef.current = hls;

          const selectAudioTrackIfNeeded = () => {
            if (!audioPlaylistUrl) return;
            const tracks = hls.audioTracks;
            if (!tracks || !Array.isArray(tracks) || tracks.length === 0) return;

            let targetIdx = -1;
            for (let i = 0; i < tracks.length; i++) {
              const track = tracks[i];
              const trackUrl = (track?.url || '').trim();
              const trackName = (track?.name || '').trim().toLowerCase();

              if (!trackUrl && !trackName) continue;

              const matchesUrl =
                (trackUrl && audioPlaylistUrl && (trackUrl === audioPlaylistUrl || audioPlaylistUrl.includes(trackUrl) || trackUrl.includes(audioPlaylistUrl))) ||
                (trackUrl && (trackUrl.includes('index-a1.m3u8') || trackUrl.includes('_audio') || trackUrl.includes('.aac') || trackUrl.includes('.m4a')));

              const matchesName = trackName.includes('audio') || trackName.includes('a1');

              if (matchesUrl || matchesName) {
                targetIdx = i;
                break;
              }
            }

            if (targetIdx >= 0 && hls.audioTrack !== targetIdx) {
              console.info(
                `[Hikari Player] Ativando faixa de áudio HLS verificada (index=${targetIdx}, total=${tracks.length}).`
              );
              hls.audioTrack = targetIdx;
            }
          };

          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            selectAudioTrackIfNeeded();
          });

          hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
            if (cancelled) return;
            selectAudioTrackIfNeeded();
          });

          hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
            if (cancelled) return;
            console.info(`[Hikari Player] Faixa de áudio HLS alternada com sucesso (id=${(data as any)?.id ?? (data as any)?.index}).`);
          });

          if (isLatencywriterDirect) {
            hls.on(Hls.Events.MANIFEST_LOADED, (_event, data) => {
              if (cancelled) return;
              const responseUrl =
                (data?.networkDetails as { responseURL?: string } | null)?.responseURL ||
                data?.url;
              if (responseUrl && isLatencywriterUplinkUrl(responseUrl)) {
                latencywriterMasterBaseUrl = resolveLatencywriterDirectRequestUrl(
                  responseUrl,
                  videoPlaylistUrl
                );
              }
            });
            hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
              if (cancelled) return;
              const responseUrl =
                (data?.networkDetails as { responseURL?: string } | null)?.responseURL ||
                data?.details?.url;
              if (responseUrl && isLatencywriterUplinkUrl(responseUrl)) {
                latencywriterMasterBaseUrl = resolveLatencywriterDirectRequestUrl(
                  responseUrl,
                  videoPlaylistUrl
                );
              }
            });
            hls.on(Hls.Events.AUDIO_TRACK_LOADED, (_event, data) => {
              if (cancelled) return;
              const responseUrl =
                (data?.networkDetails as { responseURL?: string } | null)?.responseURL ||
                data?.details?.url;
              if (responseUrl && isLatencywriterUplinkUrl(responseUrl)) {
                latencywriterAudioBaseUrl = resolveLatencywriterDirectRequestUrl(
                  responseUrl,
                  audioPlaylistUrl || videoPlaylistUrl
                );
              }
            });
          }

          const recoveryController = createHlsRecoveryController({
            source: activeSourceRef.current,
            strategy: resolvedRuntime.strategy,
            alreadyAttemptedDirect: attemptedDirectSlotsRef.current.has(
              resolvedRuntime.slot
            ),
            alreadyAttemptedProxy: attemptedProxySlotsRef.current.has(
              resolvedRuntime.slot
            ),
            maxNetworkRetries: isAniStreamSource
              ? ANISTREAM_MAX_RECOVERY_RETRIES
              : isBCdnSource
                ? BCDN_MAX_RECOVERY_RETRIES
                : isMywallpaperSource
                  ? MYWALLPAPER_MAX_RECOVERY_RETRIES
                  : MAX_HLS_NETWORK_RETRIES,
            getRetryStartPosition: () => {
              const activeSeek = activeSeekTargetRef.current;
              if (
                activeSeek &&
                Number.isFinite(activeSeek.targetTime) &&
                activeSeek.targetTime >= 0
              ) {
                return activeSeek.targetTime;
              }
              const current = videoRef.current?.currentTime;
              return typeof current === 'number' && Number.isFinite(current) && current >= 0
                ? current
                : null;
            },
            isErrorStale: (input) => {
              if (!isMywallpaperSource) return false;
              const frag = (
                input as { frag?: { start?: number; end?: number; duration?: number } }
              ).frag;
              if (!frag) return false;
              const activeSeek = activeSeekTargetRef.current;
              if (activeSeek && isFragmentStaleForSeek(frag, activeSeek.targetTime)) {
                return true;
              }
              const lastCompleted = lastCompletedSeekRef.current;
              if (
                lastCompleted &&
                performance.now() - lastCompleted.completedAtMs < 5000 &&
                isFragmentStaleForSeek(frag, lastCompleted.targetTime)
              ) {
                return true;
              }
              return false;
            },
            hls,
            onRetryScheduled: ({ attempt, maxRetries, delayMs, diagnostic }) => {
              console.info(
                `[Hikari Player] Tentando recuperação controlada com hls.startLoad() (tentativa ${attempt}/${maxRetries} em ${delayMs}ms, slot=${resolvedRuntime.slot}, estratégia=${resolvedRuntime.strategy}).`
              );
              emitDiagnosticRef.current({
                type: 'hls_retry_scheduled',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source: activeSourceRef.current,
                strategy: resolvedRuntime.strategy,
                attempt,
                durationMs: delayMs,
                httpStatus: diagnostic.httpCode,
                errorCode: diagnostic.category,
              });
            },
            onRetryExecuted: () => {
              pendingHlsRecoveryRef.current = 'network';
            },
            onRecoverMedia: ({ attempt }) => {
              pendingHlsRecoveryRef.current = 'media';
              emitDiagnosticRef.current({
                type: 'hls_recovery_media',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source: activeSourceRef.current,
                strategy: resolvedRuntime.strategy,
                attempt,
                errorCode: 'decode_error',
              });
            },
            onFallbackDirect: (_reason, diagnostic) => {
              const source = activeSourceRef.current;
              if (!source || !source.resolvedUrl) {
                triggerFailoverRef.current(resolvedRuntime.slot, diagnostic.userMessage);
                return;
              }
              attemptedDirectSlotsRef.current.add(resolvedRuntime.slot);
              emitDiagnosticRef.current({
                type: 'source_switch',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source,
                strategy: 'direct',
                fromSlot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                toSlot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                switchReason: 'direct_fallback',
              });
              console.warn(
                `[Hikari Player] Proxy HLS falhou (${diagnostic.category}, HTTP ${diagnostic.httpCode ?? 'N/A'}); tentando URL original direta Maximaimg (tentativa única).`
              );
              cleanupHls();
              setStatusNotice('Tentando conexão direta com o servidor de vídeo...');
              setResolvedRuntime({
                slot: resolvedRuntime.slot,
                mode: 'hls',
                url: source.resolvedUrl,
                audioUrl: source.audioUrl ?? null,
                strategy: 'direct',
              });
            },
            onFallbackProxy: (_reason, diagnostic) => {
              const source = activeSourceRef.current;
              if (!source || !source.proxyPlayUrl) {
                triggerFailoverRef.current(resolvedRuntime.slot, diagnostic.userMessage);
                return;
              }
              attemptedProxySlotsRef.current.add(resolvedRuntime.slot);
              emitDiagnosticRef.current({
                type: 'source_switch',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source,
                strategy: 'proxy',
                fromSlot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                toSlot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                switchReason: 'proxy_fallback',
              });
              console.warn(
                `[Hikari Player] Reprodução direta HLS falhou (${diagnostic.category}, HTTP ${diagnostic.httpCode ?? 'N/A'}); tentando rota proxy alternativa (tentativa única).`
              );
              cleanupHls();
              setStatusNotice(null);
              setResolvedRuntime({
                slot: resolvedRuntime.slot,
                mode: 'hls',
                url: source.proxyPlayUrl,
                audioUrl:
                  source.audioProxyPlayUrl ??
                  (source.audioUrl?.startsWith('/api/proxy/stream?') ? source.audioUrl : null),
                strategy: 'proxy',
              });
            },
            onFailover: (reason) => {
              triggerFailoverRef.current(resolvedRuntime.slot, reason);
            },
          });
          hlsRecoveryControllerRef.current = recoveryController;
          hlsRecoveryCleanupRef.current = recoveryController.dispose;
          const adaptiveBuffer = createAdaptiveBufferManager({
            mode: 'hlsjs',
            hls: hls as unknown as Parameters<typeof createAdaptiveBufferManager>[0]['hls'],
            baseConfig: {
              maxBufferLength: hls.config?.maxBufferLength,
              maxMaxBufferLength: hls.config?.maxMaxBufferLength,
              maxBufferSize: hls.config?.maxBufferSize,
              backBufferLength: hls.config?.backBufferLength,
            },
            hasActiveLoad: (targetTime) => {
              const loading = activeLoadingFragRef.current;
              if (!loading) return false;
              if (!doesFragmentCoverTime(loading, targetTime, 2)) return false;
              return performance.now() - loading.startedAtMs < 18000;
            },
            getDuration: () => {
              const d = videoRef.current?.duration;
              return typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : 0;
            },
          });
          adaptiveBufferRef.current = adaptiveBuffer;
          const navConn =
            typeof navigator !== 'undefined'
              ? (
                  navigator as Navigator & {
                    connection?: {
                      addEventListener?: (ev: string, fn: () => void) => void;
                      removeEventListener?: (ev: string, fn: () => void) => void;
                    };
                  }
                ).connection
              : undefined;
          if (navConn?.addEventListener && navConn?.removeEventListener) {
            const onConnChange = () => {
              adaptiveBufferRef.current?.onConnectionChange(detectDeviceBufferEnvironment());
            };
            navConn.addEventListener('change', onConnChange);
            adaptiveBufferConnectionCleanupRef.current = () => {
              navConn.removeEventListener?.('change', onConnChange);
            };
          }

          seekStallRecoveryRef.current = createSeekStallRecoveryController({
            hls,
            getCurrentTime: () =>
              activeSeekTargetRef.current?.targetTime ?? videoRef.current?.currentTime ?? 0,
            isPaused: () => Boolean(videoRef.current?.paused),
            hasActiveTargetLoad: (targetTime) => {
              const loading = activeLoadingFragRef.current;
              if (!loading) return false;
              if (!doesFragmentCoverTime(loading, targetTime, 1.5)) return false;
              return performance.now() - loading.startedAtMs < 18000;
            },
            onRecovery: ({ attempt, maxAttempts, targetTime, reason, seekId }) => {
              pendingHlsRecoveryRef.current = 'network';
              if (isTrackedHlsSource) {
                console.warn(
                  `[Hikari Player Telemetry][${telemetryTag}] Recuperação de stall pós-seek (${attempt}/${maxAttempts}, seekId=${seekId}, motivo=${reason}, tempo=${targetTime.toFixed(2)}s).`
                );
              }
            },
          });

          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            console.info(
              `[Hikari Player] Manifesto HLS carregado (slot=${resolvedRuntime.slot}, estratégia=${resolvedRuntime.strategy}).`
            );
            if (!hasInitialLoadRecordedRef.current) {
              hasInitialLoadRecordedRef.current = true;
              const initialLoadMs =
                sourceLoadStartedAtRef.current !== null
                  ? Math.max(0, Date.now() - sourceLoadStartedAtRef.current)
                  : null;
              emitDiagnosticRef.current({
                type: 'initial_loaded',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source: activeSourceRef.current,
                strategy: resolvedRuntime.strategy,
                durationMs: initialLoadMs,
              });
            }
            if (pendingHlsRecoveryRef.current) {
              const recoveryMode = pendingHlsRecoveryRef.current;
              pendingHlsRecoveryRef.current = null;
              emitDiagnosticRef.current({
                type: 'hls_recovery_succeeded',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source: activeSourceRef.current,
                strategy: resolvedRuntime.strategy,
                errorCode: recoveryMode === 'media' ? 'media_recovery' : 'network_recovery',
              });
            }
            if (!isFastStartupSource) {
              setIsLoadingSource(false);
            }
            if (resolvedRuntime.strategy === 'direct') {
              setStatusNotice(null);
            }
            if (!pendingQualityRestoreRef.current) {
              void startPlayback();
            } else if (!pendingQualityRestoreRef.current.wasPlaying) {
              el.pause();
            }
          });

          if (bcdnStartupTracker) {
            hls.on(Hls.Events.MANIFEST_LOADING, () => {
              if (cancelled) return;
              bcdnStartupTracker.markFirstRequest(performance.now());
            });
            hls.on(Hls.Events.MANIFEST_LOADED, () => {
              if (cancelled) return;
              bcdnStartupTracker.markManifestLoaded(performance.now());
            });
            hls.on(Hls.Events.LEVEL_LOADED, () => {
              if (cancelled) return;
              bcdnStartupTracker.markPlaylistLoaded(performance.now());
            });
          }

          hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => {
            if (cancelled) return;
            if (bcdnStartupTracker) {
              bcdnStartupTracker.markFirstFragBuffered(performance.now());
            }
            const activeSeek = activeSeekTargetRef.current;
            if (activeSeek && data?.frag && doesFragmentCoverTime(data.frag, activeSeek.targetTime)) {
              seekStallRecoveryRef.current?.markProgress(activeSeek.targetTime);
            }
            if (isFastStartupSource) {
              setIsLoadingSource(false);
            }
            if (isTrackedHlsSource) {
              const fwd = getForwardBufferSeconds(el.buffered, el.currentTime);
              const afterSeek = segmentTelemetry?.getSnapshot().loadedAfterSeekCount ?? 0;
              if (afterSeek > 0 && afterSeek <= 3) {
                console.info(`[Hikari Player Telemetry][${telemetryTag}] Buffer pós-seek`, {
                  currentTime: Number(el.currentTime.toFixed(2)),
                  forwardBufferSec: Number(fwd.toFixed(2)),
                  loadedAfterSeek: afterSeek,
                  loadLevel: hls.loadLevel,
                  currentLevel: hls.currentLevel,
                  forwardBufferEndSec:
                    typeof hls.mainForwardBufferInfo?.end === 'number'
                      ? Number(hls.mainForwardBufferInfo.end.toFixed(2))
                      : null,
                });
              }
            }
            syncBufferedSegmentsRef.current(el);
          });

          hls.on(Hls.Events.FRAG_LOADING, (_event, data) => {
            if (cancelled) return;
            const nowMs = performance.now();
            if (bcdnStartupTracker) {
              bcdnStartupTracker.markFirstFragLoading(nowMs);
            }
            if (segmentTelemetry) {
              const isFirst = segmentTelemetry.getSnapshot().playToFirstFragMs === null;
              const rec = segmentTelemetry.onFragLoading({
                nowMs,
                frag: data.frag,
                url: data.frag?.url,
              });
              if (isFirst || rec.isDuplicate || rec.isRetry) {
                console.info(`[Hikari Player Telemetry][${telemetryTag}] Segmento iniciando`, {
                  key: rec.key,
                  origin: rec.origin,
                  mode: rec.deliveryMode,
                  isDuplicate: rec.isDuplicate,
                  isRetry: rec.isRetry,
                  playToFirstFragMs: isFirst
                    ? segmentTelemetry.getSnapshot().playToFirstFragMs
                    : undefined,
                });
              }
            }
            const activeSeek = activeSeekTargetRef.current;
            if (data.frag) {
              activeLoadingFragRef.current = {
                start: data.frag.start,
                end: data.frag.end,
                duration: data.frag.duration,
                sn: data.frag.sn,
                seekId: seekGenerationRef.current,
                startedAtMs: nowMs,
              };
              if (activeSeek && doesFragmentCoverTime(data.frag, activeSeek.targetTime)) {
                seekStallRecoveryRef.current?.markProgress(activeSeek.targetTime);
              }
            }
            if (
              activeSeek &&
              !activeSeek.firstFragLogged &&
              !isFragmentStaleForSeek(data.frag, activeSeek.targetTime)
            ) {
              activeSeek.firstFragLogged = true;
              seekFragLoadTimeRef.current = nowMs;
              const elapsedMs = nowMs - activeSeek.startedAtMs;
              console.info(
                `[Hikari Player Telemetry] Tempo até iniciar fragmento pós-seek: ${elapsedMs.toFixed(1)}ms (frag: ${data.frag?.start?.toFixed(1)}s)`
              );
            }
          });

          hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
            if (cancelled) return;
            const nowMs = performance.now();
            if (bcdnStartupTracker) {
              bcdnStartupTracker.markFirstFragLoaded(nowMs);
            }
            if (pendingHlsRecoveryRef.current) {
              const recoveryMode = pendingHlsRecoveryRef.current;
              pendingHlsRecoveryRef.current = null;
              emitDiagnosticRef.current({
                type: 'hls_recovery_succeeded',
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source: activeSourceRef.current,
                strategy: resolvedRuntime.strategy,
                errorCode: recoveryMode === 'media' ? 'media_recovery' : 'network_recovery',
              });
            }
            if (segmentTelemetry) {
              const fragBytes =
                typeof data.frag?.stats?.loaded === 'number' && Number.isFinite(data.frag.stats.loaded)
                  ? data.frag.stats.loaded
                  : typeof data.frag?.stats?.total === 'number' && Number.isFinite(data.frag.stats.total)
                    ? data.frag.stats.total
                    : null;
              const rec = segmentTelemetry.onFragLoaded({
                nowMs,
                frag: data.frag,
                url: data.frag?.url,
                bytes: fragBytes,
              });
              if (isTrackedHlsSource) {
                bcdnFragLoadedCountRef.current += 1;
                const snap = segmentTelemetry.getSnapshot();
                const shouldLog =
                  bcdnFragLoadedCountRef.current <= 4 ||
                  (snap.loadedAfterSeekCount > 0 && snap.loadedAfterSeekCount <= 4) ||
                  (rec.durationMs !== null && rec.durationMs > 1500) ||
                  rec.isRetry;
                if (shouldLog) {
                  console.info(`[Hikari Player Telemetry][${telemetryTag}] Segmento carregado`, {
                    key: rec.key,
                    origin: rec.origin,
                    mode: rec.deliveryMode,
                    durationMs: rec.durationMs !== null ? Math.round(rec.durationMs) : null,
                    bytes: rec.bytes,
                    bytesPerSec: rec.bytesPerSec,
                    gapFromPrevMs: rec.gapFromPrevMs,
                    fragDurationSec:
                      typeof data.frag?.duration === 'number'
                        ? Number(data.frag.duration.toFixed(2))
                        : null,
                    forwardBufferSec: Number(
                      getForwardBufferSeconds(el.buffered, el.currentTime).toFixed(2)
                    ),
                    loadLevel: hls.loadLevel,
                    currentLevel: hls.currentLevel,
                    forwardBufferEndSec:
                      typeof hls.mainForwardBufferInfo?.end === 'number'
                        ? Number(hls.mainForwardBufferInfo.end.toFixed(2))
                        : null,
                    isRetry: rec.isRetry,
                  });
                }
              } else if (rec.durationMs !== null && (rec.durationMs > 2000 || rec.isRetry)) {
                console.info('[Hikari Player Telemetry][AniStream] Segmento carregado', {
                  key: rec.key,
                  origin: rec.origin,
                  mode: rec.deliveryMode,
                  durationMs: Math.round(rec.durationMs),
                  isRetry: rec.isRetry,
                });
              }
            }
            if (data.frag) {
              const currentLoading = activeLoadingFragRef.current;
              if (currentLoading && currentLoading.sn === data.frag.sn) {
                activeLoadingFragRef.current = null;
              }
            }
            const activeSeek = activeSeekTargetRef.current;
            if (
              activeSeek &&
              doesFragmentCoverTime(data.frag, activeSeek.targetTime)
            ) {
              const elapsedMs = nowMs - activeSeek.startedAtMs;
              console.info(
                `[Hikari Player Telemetry] Tempo total até carregar fragmento pós-seek: ${elapsedMs.toFixed(1)}ms`
              );
              lastCompletedSeekRef.current = {
                targetTime: activeSeek.targetTime,
                completedAtMs: nowMs,
              };
              seekStallRecoveryRef.current?.markProgress(activeSeek.targetTime);
              activeSeekTargetRef.current = null;
              seekFragLoadTimeRef.current = null;
            }
          });

          hls.on(Hls.Events.BUFFER_APPENDED, () => {
            if (cancelled) return;
            if (activeSeekTargetRef.current) {
              seekStallRecoveryRef.current?.markProgress(activeSeekTargetRef.current.targetTime);
            }
            syncBufferedSegmentsRef.current(el);
          });

          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (cancelled) return;

            if (data.frag) {
              const currentLoading = activeLoadingFragRef.current;
              if (currentLoading && currentLoading.sn === data.frag.sn) {
                activeLoadingFragRef.current = null;
              }
            }
            adaptiveBufferRef.current?.onError();

            if (
              data.frag &&
              activeSeekTargetRef.current &&
              isFragmentStaleForSeek(data.frag, activeSeekTargetRef.current.targetTime)
            ) {
              return;
            }
            if (
              isMywallpaperSource &&
              data.frag &&
              !activeSeekTargetRef.current &&
              lastCompletedSeekRef.current &&
              performance.now() - lastCompletedSeekRef.current.completedAtMs < 5000 &&
              isFragmentStaleForSeek(data.frag, lastCompletedSeekRef.current.targetTime)
            ) {
              return;
            }

            const safeResponseHeaders: Record<string, string | null> = {};
            const netDetails = data.networkDetails as
              | {
                  getResponseHeader?: (name: string) => string | null;
                  headers?: { get?: (name: string) => string | null };
                }
              | undefined;
            if (netDetails) {
              for (const headerName of [
                'cf-ray',
                'cf-mitigated',
                'x-hikari-proxy-error',
                'x-hikari-upstream-status',
                'x-hikari-resource',
                'x-hikari-provider',
              ]) {
                try {
                  if (typeof netDetails.getResponseHeader === 'function') {
                    safeResponseHeaders[headerName] = netDetails.getResponseHeader(headerName);
                  } else if (typeof netDetails.headers?.get === 'function') {
                    safeResponseHeaders[headerName] = netDetails.headers.get(headerName);
                  } else {
                    safeResponseHeaders[headerName] = null;
                  }
                } catch {
                  safeResponseHeaders[headerName] = null;
                }
              }
            }
            const errorInput = {
              type: data.type,
              details: data.details,
              httpCode: data.response?.code,
              url: data.url ?? data.frag?.url ?? data.context?.url ?? resolvedRuntime.url,
              responseText: typeof data.response?.text === 'string' ? data.response.text : null,
              responseHeaders: safeResponseHeaders,
              provider: activeSourceRef.current?.provider ?? null,
              ...(data.frag ? { frag: data.frag } : {}),
            };
            const diagnostic = classifyHlsError(errorInput);

            if (segmentTelemetry && (data.frag || String(data.details ?? '').toLowerCase().includes('frag'))) {
              const isTimeout =
                diagnostic.category === 'timeout' ||
                String(data.details ?? '').toLowerCase().includes('timeout');
              const rec = segmentTelemetry.onFragError({
                nowMs: performance.now(),
                frag: data.frag,
                url: errorInput.url,
                isTimeout,
                httpStatus: diagnostic.httpCode,
              });
              console.warn(`[Hikari Player Telemetry][${telemetryTag}] Erro de segmento`, {
                key: rec.key,
                origin: rec.origin,
                mode: rec.deliveryMode,
                status: rec.status,
                httpStatus: rec.httpStatus,
                durationMs: rec.durationMs !== null ? Math.round(rec.durationMs) : null,
                fatal: Boolean(data.fatal),
              });
            }

            if (!data.fatal) {
              if (isTrackedHlsSource) {
                console.warn(`[Hikari Player Telemetry][${telemetryTag}] Erro não fatal HLS.js`, {
                  category: diagnostic.category,
                  type: diagnostic.type,
                  details: diagnostic.details,
                  httpCode: diagnostic.httpCode,
                  origin: diagnostic.url,
                  currentTime: Number(el.currentTime.toFixed(2)),
                  forwardBufferSec: Number(
                    getForwardBufferSeconds(el.buffered, el.currentTime).toFixed(2)
                  ),
                  readyState: el.readyState,
                  networkState: el.networkState,
                  loadLevel: hls.loadLevel,
                  currentLevel: hls.currentLevel,
                  forwardBufferEndSec:
                    typeof hls.mainForwardBufferInfo?.end === 'number'
                      ? Number(hls.mainForwardBufferInfo.end.toFixed(2))
                      : null,
                });
              }
              if (data.type === 'networkError') {
                const mapped = mapHlsErrorToDiagnostic(errorInput, diagnostic);
                emitDiagnosticRef.current({
                  type: mapped.type,
                  slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                  source: activeSourceRef.current,
                  strategy: resolvedRuntime.strategy,
                  httpStatus: mapped.httpStatus,
                  errorCode: mapped.errorCode,
                  hlsResource: mapped.hlsResource,
                });
              }
              return;
            }

            console.warn('[Hikari Player] Erro fatal HLS.js:', {
              slot: resolvedRuntime.slot,
              strategy: resolvedRuntime.strategy,
              provider: diagnostic.provider ?? null,
              resource: diagnostic.resource ?? null,
              category: diagnostic.category,
              errorCode: diagnostic.errorCode ?? null,
              type: diagnostic.type,
              details: diagnostic.details,
              proxyStatus: diagnostic.proxyStatus ?? null,
              upstreamStatus: diagnostic.upstreamStatus ?? null,
              httpCode: diagnostic.httpCode,
              wafBlocked: Boolean(diagnostic.wafBlocked),
              cfRay: diagnostic.cfRay ?? null,
              cfMitigated: diagnostic.cfMitigated ?? null,
              url: diagnostic.url,
            });

            if (diagnostic.category !== 'decode') {
              const mapped = mapHlsErrorToDiagnostic(errorInput, diagnostic);
              emitDiagnosticRef.current({
                type: mapped.type,
                slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                source: activeSourceRef.current,
                strategy: resolvedRuntime.strategy,
                httpStatus: mapped.httpStatus,
                errorCode: mapped.errorCode,
                hlsResource: mapped.hlsResource,
              });
            }

            const source = activeSourceRef.current;
            if (
              diagnostic.category !== 'decode' &&
              source?.fallbackIframeUrl &&
              source.provider === 'mux'
            ) {
              recoveryController.dispose();
              emitDiagnosticRef.current({
                type: 'source_switch',
                slot: source.slot,
                source,
                strategy: 'iframe',
                fromSlot: source.slot,
                toSlot: source.slot,
                switchReason: 'mux_embed',
              });
              setStatusNotice('Stream HLS indisponível — alternando para embed Mux.');
              clearIframeLoadTimer();
              setIframeLoadStatus('loading');
              setResolvedRuntime({
                slot: source.slot,
                mode: 'iframe',
                url: source.fallbackIframeUrl,
                strategy: 'iframe',
              });
              setIsLoadingSource(true);
              return;
            }

            recoveryController.handleFatalError(errorInput);
          });

          hls.loadSource(finalMasterUrl);
          hls.attachMedia(el);
          if (isPausedQualityRestore) {
            setIsLoadingSource(false);
            setIsPlaying(false);
          }
          return;
        }

        // Native HLS (iOS Safari / macOS Safari)
        if (el.canPlayType('application/vnd.apple.mpegurl')) {
          console.info(
            `[Hikari Player] Usando HLS nativo do navegador (slot=${resolvedRuntime.slot}, estratégia=${resolvedRuntime.strategy}).`
          );
          const targetPreload = pendingQualityRestoreRef.current ? 'metadata' : 'none';
          if (el.preload !== targetPreload) {
            el.preload = targetPreload;
          }
          el.src = finalMasterUrl;
          el.load();
          setIsLoadingSource(false);
          if (!pendingQualityRestoreRef.current) {
            void startPlayback();
          }
          return;
        }

        triggerFailoverRef.current(
          resolvedRuntime.slot,
          'Este navegador não oferece suporte à reprodução HLS.'
        );
      } catch {
        if (!cancelled) {
          triggerFailoverRef.current(
            resolvedRuntime.slot,
            'Erro ao inicializar motor de reprodução HLS.'
          );
        }
      }
    }

    void attachHls();

    return () => {
      cancelled = true;
      cleanupHls();
    };
  }, [hasStarted, resolvedRuntime, cleanupHls]);

  // Apply playbackRate changes without tearing down or remounting HLS.js / video
  useEffect(() => {
    const video = videoRef.current;
    if (video && video.playbackRate !== playbackRate) {
      video.playbackRate = playbackRate;
    }
  }, [playbackRate, resolvedRuntime]);

  // Sync fullscreen state (standard + iOS Safari webkitbeginfullscreen/webkitendfullscreen)
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const onWebkitBegin = () => setIsFullscreen(true);
    const onWebkitEnd = () => setIsFullscreen(false);

    document.addEventListener('fullscreenchange', onFsChange);
    const video = videoRef.current;
    if (video) {
      video.addEventListener('webkitbeginfullscreen', onWebkitBegin);
      video.addEventListener('webkitendfullscreen', onWebkitEnd);
    }
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      if (video) {
        video.removeEventListener('webkitbeginfullscreen', onWebkitBegin);
        video.removeEventListener('webkitendfullscreen', onWebkitEnd);
      }
    };
  }, [hasStarted, resolvedRuntime?.mode]);

  const performSeek = useCallback(
    (targetTime: number) => {
      const video = videoRef.current;
      if (!video) return;
      const validDuration =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTime;
      const clamped = Math.max(0, Math.min(validDuration, targetTime));
      const nowPerf = performance.now();

      const isMywallpaperProvider = activeSourceRef.current?.provider === 'mywallpaper';
      const seekId = ++seekGenerationRef.current;

      // Cancela qualquer retry agendado da posição anterior para não interferir no novo seek
      hlsRecoveryControllerRef.current?.cancelPendingRetry();
      const alreadyBuffered = isTimeInBufferedRanges(
        video.buffered,
        clamped,
        Number.isFinite(video.duration) ? video.duration : undefined
      );
      if (isMywallpaperProvider) {
        if (alreadyBuffered) {
          seekStallRecoveryRef.current?.reset();
        } else {
          seekStallRecoveryRef.current?.arm('seek', clamped);
        }
      } else {
        seekStallRecoveryRef.current?.arm('seek', clamped);
      }
      if (
        activeSourceRef.current?.provider === 'bcdn' ||
        isMywallpaperProvider
      ) {
        const tag = isMywallpaperProvider ? 'MyWallpaper' : 'B-CDN';
        const bufferBeforeSeek = getForwardBufferSeconds(video.buffered, video.currentTime);
        bcdnPostSeekMonitorRef.current = {
          targetTime: clamped,
          resumedAtTime: null,
          stalled: false,
          logged15s: false,
        };
        console.info(`[Hikari Player Telemetry][${tag}] Seek iniciado`, {
          seekId,
          fromTime: Number(video.currentTime.toFixed(2)),
          targetTime: Number(clamped.toFixed(2)),
          alreadyBuffered,
          forwardBufferBeforeSec: Number(bufferBeforeSeek.toFixed(2)),
        });
      } else if (activeSourceRef.current?.provider === 'remote_control') {
        const seekId = ++remoteControlSeekSeqRef.current;
        const fromTimeSec = Number.isFinite(video.currentTime)
          ? Number(video.currentTime.toFixed(2))
          : null;
        remoteControlSeekTrackerRef.current = {
          seekId,
          startedAtMs: nowPerf,
          fromTimeSec,
          targetTimeSec: Number(clamped.toFixed(2)),
          seekedAtMs: null,
          firstProgressAtMs: null,
          resumedAtMs: null,
          stallCountAfterSeek: 0,
        };
        console.info('[Hikari Player MP4 Diagnostic]', {
          provider: 'remote_control',
          deliveryMode: activeSourceRef.current.needsProxy ? 'proxy' : 'direct',
          event: 'seek_start',
          seekId,
          fromTimeSec,
          targetTimeSec: Number(clamped.toFixed(2)),
          readyState: video.readyState,
          networkState: video.networkState,
          forwardBufferBeforeSec: Number(
            getForwardBufferSeconds(video.buffered, video.currentTime).toFixed(2)
          ),
        });
        rcDiagCollectorRef.current.recordSeekStart(fromTimeSec, clamped, video);
      }
      segmentTelemetryRef.current?.onSeek();

      seekStartTimeRef.current = nowPerf;
      seekFragLoadTimeRef.current = null;
      activeSeekTargetRef.current = {
        seekId,
        targetTime: clamped,
        startedAtMs: nowPerf,
        firstFragLogged: false,
      };
      lastCompletedSeekRef.current = null;
      adaptiveBufferRef.current?.onSeek(clamped);

      const hls = hlsInstanceRef.current;
      const lastSeek = lastIssuedSeekRef.current;
      const isRedundantRapidSeek =
        !alreadyBuffered &&
        lastSeek !== null &&
        Math.abs(lastSeek.targetTime - clamped) < 0.25 &&
        nowPerf - lastSeek.issuedAtMs < 80;

      const currentLoading = activeLoadingFragRef.current;
      const shouldRestart =
        Boolean(hls && typeof hls.startLoad === 'function') &&
        shouldRestartHlsLoadOnSeek({
          alreadyBuffered,
          isRedundantRapidSeek,
          currentLoadingFrag: currentLoading,
          targetTime: clamped,
        });
      if (shouldRestart) {
        activeLoadingFragRef.current = null;
      }
      // Atualiza currentTime primeiro para que onMediaSeeking nativo do HLS.js veja imediatamente o novo destino.
      video.currentTime = clamped;
      setCurrentTime(clamped);
      syncBufferedSegments(video);
      reportActivity();
      // Chama startLoad() apenas uma vez (sem stopLoad() duplo antes), inclusive se pausado,
      // para reconstruir o buffer imediatamente à frente do novo ponto sem reiniciar o manifesto.
      const wasDeferredHls = Boolean(hlsDeferredStartRef.current);
      if (wasDeferredHls) {
        hlsDeferredStartRef.current = null;
        if (pendingQualityRestoreRef.current) {
          pendingQualityRestoreRef.current = null;
        }
      }
      if ((shouldRestart || wasDeferredHls) && hls && typeof hls.startLoad === 'function') {
        lastIssuedSeekRef.current = { targetTime: clamped, issuedAtMs: nowPerf };
        try {
          hls.startLoad(clamped, true);
        } catch {
          try {
            hls.startLoad(clamped);
          } catch {}
        }
      }
    },
    [reportActivity, syncBufferedSegments]
  );

  const togglePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      if (video.ended) {
        performSeek(0);
      }
      const deferred = hlsDeferredStartRef.current;
      if (deferred && hlsInstanceRef.current) {
        hlsDeferredStartRef.current = null;
        pendingQualityRestoreRef.current = null;
        setIsLoadingSource(true);
        const startPos = deferred.startPosition > 0 ? deferred.startPosition : -1;
        try {
          hlsInstanceRef.current.startLoad(startPos);
        } catch {}
      }
      void video.play().catch(() => {
        setControlsVisible(true);
      });
      setIsPlaying(true);
      reportActivity();
    } else {
      video.pause();
      setIsPlaying(false);
      clearHideControlsTimer();
      setControlsVisible(true);
      reportActivity();
    }
  }, [clearHideControlsTimer, performSeek, reportActivity]);

  const seekBy = useCallback(
    (deltaSeconds: number) => {
      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration)) return;
      const target = Math.max(0, Math.min(video.duration, video.currentTime + deltaSeconds));
      performSeek(target);
    },
    [performSeek]
  );

  const handleSkipOpening = useCallback(() => {
    const video = videoRef.current;
    if (
      !video ||
      typeof openingEndSeconds !== 'number' ||
      !Number.isFinite(openingEndSeconds)
    ) {
      return;
    }
    const maxTime =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : openingEndSeconds;
    const targetTime = Math.min(openingEndSeconds, maxTime);
    performSeek(targetTime);
  }, [openingEndSeconds, performSeek]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    video.muted = nextMuted;
    setIsMuted(nextMuted);
    reportActivity();
  }, [reportActivity]);

  const changeVolume = useCallback(
    (nextVol: number) => {
      const clamped = Math.max(0, Math.min(1, nextVol));
      const video = videoRef.current;
      if (video) {
        video.volume = clamped;
        video.muted = clamped === 0;
      }
      setVolume(clamped);
      setIsMuted(clamped === 0);
      reportActivity();
    },
    [reportActivity]
  );

  const changePlaybackRate = useCallback(
    (rate: number) => {
      const nextRate = clampPlaybackRate(rate);
      playbackRateRef.current = nextRate;
      setPlaybackRate(nextRate);
      if (videoRef.current) {
        videoRef.current.playbackRate = nextRate;
      }
      reportActivity();
    },
    [reportActivity]
  );

  const selectQuality = useCallback(
    (quality: VideoQualityKey) => {
      const targetEntry = selectableQualities.find((entry) => entry.quality === quality);
      if (!targetEntry) return;
      setSettingsMenuOpen(false);
      if (selectedQuality === quality) {
        reportActivity();
        return;
      }
      const videoEl = videoRef.current;
      const savedTime =
        videoEl && Number.isFinite(videoEl.currentTime)
          ? videoEl.currentTime
          : currentTime;
      const savedWasPlaying = videoEl ? !videoEl.paused : isPlaying;
      pendingQualityRestoreRef.current = {
        time: Math.max(0, savedTime),
        wasPlaying: savedWasPlaying,
      };
      clearIframeLoadTimer();
      attemptedDirectSlotsRef.current.delete(targetEntry.source.slot);
      attemptedProxySlotsRef.current.delete(targetEntry.source.slot);
      setStatusNotice(null);
      setFatalError(null);
      setFatalErrorKind(null);
      setIframeLoadStatus('loading');
      setIframeReloadKey((prev) => prev + 1);
      setSelectedQuality(quality);
      if (!hasStarted) {
        setHasStarted(true);
      }
      reportActivity();
    },
    [
      selectableQualities,
      selectedQuality,
      currentTime,
      isPlaying,
      clearIframeLoadTimer,
      hasStarted,
      reportActivity,
    ]
  );

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    const video = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!container) return;

    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (container.requestFullscreen) {
        await container.requestFullscreen();
      } else if (video?.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    } catch {
      if (video?.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    }
    reportActivity();
  }, [reportActivity]);

  const handleAccumulativeSeek = useCallback((side: 'left' | 'right') => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;

    const now = Date.now();
    const seq = seekSequenceRef.current;
    const TIMEOUT_MS = 850;

    let newCount = 1;
    let baseTime = video.currentTime;

    if (seq && seq.side === side && now - seq.lastTapTime <= TIMEOUT_MS) {
      newCount = seq.count + 1;
      baseTime = seq.baseTime;
    } else {
      baseTime = video.currentTime;
      newCount = 1;
    }

    seekSequenceRef.current = {
      side,
      baseTime,
      count: newCount,
      lastTapTime: now,
    };

    const totalSeconds = newCount * 10;
    const delta = side === 'left' ? -totalSeconds : totalSeconds;
    const target = Math.max(0, Math.min(video.duration, baseTime + delta));

    performSeek(target);

    if (seekFeedbackTimerRef.current !== null) {
      window.clearTimeout(seekFeedbackTimerRef.current);
    }

    setSeekFeedback({
      side,
      seconds: totalSeconds,
      key: seq && seq.side === side ? seekFeedback?.key ?? now : now,
    });

    seekFeedbackTimerRef.current = window.setTimeout(() => {
      seekFeedbackTimerRef.current = null;
      seekSequenceRef.current = null;
      if (isMountedRef.current) {
        setSeekFeedback(null);
      }
    }, TIMEOUT_MS);
  }, [performSeek, reportActivity, seekFeedback?.key]);

  const getScrubTimeFromClientX = useCallback(
    (clientX: number): { time: number; pct: number } | null => {
      const bar = scrubberRef.current;
      if (!bar || !Number.isFinite(duration) || duration <= 0) return null;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return { time: pct * duration, pct: pct * 100 };
    },
    [duration]
  );

  const handleScrubberPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      activeScrubPointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported
      }
      isSeekingRef.current = true;
      setIsSeeking(true);
      reportActivity();
      setControlsVisible(true);

      const pos = getScrubTimeFromClientX(e.clientX);
      if (pos) {
        setScrubTime(pos.time);
        setHoverTime(pos);
      }
    },
    [getScrubTimeFromClientX, reportActivity]
  );

  const handleScrubberPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const pos = getScrubTimeFromClientX(e.clientX);
      if (!pos) return;
      if (e.pointerType !== 'touch' || isSeekingRef.current) {
        setHoverTime(pos);
      }
      if (isSeekingRef.current && activeScrubPointerIdRef.current === e.pointerId) {
        setScrubTime(pos.time);
      }
    },
    [getScrubTimeFromClientX]
  );

  const finishScrub = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, commitSeek: boolean) => {
      if (!isSeekingRef.current || activeScrubPointerIdRef.current !== e.pointerId) {
        return;
      }
      e.stopPropagation();
      activeScrubPointerIdRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors
      }

      const pos = getScrubTimeFromClientX(e.clientX);
      const targetTime = pos ? pos.time : scrubTime;
      if (commitSeek && targetTime !== null && Number.isFinite(targetTime)) {
        performSeek(targetTime);
      }

      isSeekingRef.current = false;
      setIsSeeking(false);
      setScrubTime(null);
      if (e.pointerType === 'touch') {
        setHoverTime(null);
      }
      reportActivity();
    },
    [getScrubTimeFromClientX, performSeek, reportActivity, scrubTime]
  );

  const handleStagePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointerDownInfoRef.current = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      x: e.clientX,
      y: e.clientY,
    };
  }, []);

  const handleStagePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const down = pointerDownInfoRef.current;
      pointerDownInfoRef.current = null;
      if (!down || down.pointerId !== e.pointerId) return;

      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      if (moved > 12) {
        return;
      }

      if (settingsMenuOpenRef.current) {
        setSettingsMenuOpen(false);
        setSettingsSubmenu('main');
      }

      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const x = e.clientX - rect.left;
      const region: 'left' | 'center' | 'right' =
        x < rect.width * 0.35 ? 'left' : x > rect.width * 0.65 ? 'right' : 'center';

      const toggleStageControls = () => {
        if (controlsVisibleRef.current) {
          controlsVisibleRef.current = false;
          clearHideControlsTimer();
          setControlsVisible(false);
          const player = videoJsPlayerRef.current;
          if (player) {
            try {
              player.userActive(false);
            } catch {}
          }
        } else {
          controlsVisibleRef.current = true;
          reportActivity();
        }
      };

      if (region === 'center') {
        if (sideTapRef.current) {
          if (sideTapRef.current.singleTapTimer) window.clearTimeout(sideTapRef.current.singleTapTimer);
          if (sideTapRef.current.clearTimer) window.clearTimeout(sideTapRef.current.clearTimer);
          sideTapRef.current = null;
        }
        toggleStageControls();
        return;
      }

      // Left or Right region (progressive double-tap / multi-tap seek)
      const now = Date.now();
      const st = sideTapRef.current;
      const DOUBLE_TAP_WINDOW = 500;
      const INACTIVITY_TIMEOUT = 900;

      let newCount = 1;
      let baseTime = videoRef.current ? videoRef.current.currentTime : 0;

      if (st && st.side === region && (now - st.lastTapTime) <= DOUBLE_TAP_WINDOW) {
        newCount = st.count + 1;
        baseTime = st.baseTime;
        if (st.singleTapTimer) window.clearTimeout(st.singleTapTimer);
        if (st.clearTimer) window.clearTimeout(st.clearTimer);
      } else {
        if (st) {
          if (st.singleTapTimer) window.clearTimeout(st.singleTapTimer);
          if (st.clearTimer) window.clearTimeout(st.clearTimer);
        }
      }

      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration)) return;

      if (newCount === 1) {
        const singleTimer = window.setTimeout(() => {
          if (sideTapRef.current && sideTapRef.current.side === region && sideTapRef.current.count === 1) {
            sideTapRef.current = null;
            toggleStageControls();
          }
        }, 280);

        const clearTimer = window.setTimeout(() => {
          if (sideTapRef.current && sideTapRef.current.side === region) {
            sideTapRef.current = null;
            if (isMountedRef.current) {
              setSeekFeedback(null);
            }
          }
        }, INACTIVITY_TIMEOUT);

        sideTapRef.current = {
          side: region,
          count: 1,
          baseTime,
          lastTapTime: now,
          singleTapTimer: singleTimer,
          clearTimer,
        };
      } else {
        const seconds = (newCount - 1) * 10;
        const delta = region === 'left' ? -seconds : seconds;
        const target = Math.max(0, Math.min(video.duration, baseTime + delta));

        performSeek(target);

        if (seekFeedbackTimerRef.current !== null) {
          window.clearTimeout(seekFeedbackTimerRef.current);
        }

        setSeekFeedback({
          side: region,
          seconds,
          key: now,
        });

        const clearTimer = window.setTimeout(() => {
          if (sideTapRef.current && sideTapRef.current.side === region) {
            sideTapRef.current = null;
            if (isMountedRef.current) {
              setSeekFeedback(null);
            }
          }
        }, INACTIVITY_TIMEOUT);

        sideTapRef.current = {
          side: region,
          count: newCount,
          baseTime,
          lastTapTime: now,
          singleTapTimer: null,
          clearTimer,
        };
      }
    },
    [clearHideControlsTimer, performSeek, reportActivity]
  );

  const handleStagePointerCancel = useCallback(() => {
    pointerDownInfoRef.current = null;
  }, []);

  // Keyboard shortcuts while player is active in video/hls mode
  useEffect(() => {
    if (!hasStarted || resolvedRuntime?.mode === 'iframe') return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'Escape' && settingsMenuOpenRef.current) {
        e.preventDefault();
        setSettingsMenuOpen(false);
        setSettingsSubmenu('main');
        reportActivity();
        return;
      }

      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          e.preventDefault();
          togglePlayPause();
          break;
        case 'arrowleft':
        case 'j':
          e.preventDefault();
          handleAccumulativeSeek('left');
          break;
        case 'arrowright':
        case 'l':
          e.preventDefault();
          handleAccumulativeSeek('right');
          break;
        case 'arrowup':
          e.preventDefault();
          changeVolume((videoRef.current?.volume ?? volume) + 0.1);
          break;
        case 'arrowdown':
          e.preventDefault();
          changeVolume((videoRef.current?.volume ?? volume) - 0.1);
          break;
        case 'm':
          e.preventDefault();
          toggleMute();
          break;
        case 'f':
          e.preventDefault();
          void toggleFullscreen();
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    hasStarted,
    resolvedRuntime?.mode,
    togglePlayPause,
    seekBy,
    changeVolume,
    volume,
    toggleMute,
    toggleFullscreen,
    reportActivity,
  ]);

  const selectSourceManually = (index: number, preserveNotice = false) => {
    const target = sources[index];
    if (!target) return;
    clearIframeLoadTimer();
    cleanupHls();
    const currentVideo = videoRef.current;
    if (currentVideo) {
      try {
        currentVideo.pause();
        currentVideo.removeAttribute('src');
        currentVideo.load();
      } catch {
        // Ignore media reset errors during rapid source switching
      }
    }
    attemptedDirectSlotsRef.current.delete(target.slot);
    attemptedProxySlotsRef.current.delete(target.slot);
    if (activeSource && activeSource.slot !== target.slot) {
      emitDiagnostic({
        type: 'source_switch',
        slot: target.slot,
        source: target,
        fromSlot: activeSource.slot,
        toSlot: target.slot,
        switchReason: 'manual',
      });
    }
    playClickedAtRef.current = Date.now();
    sourceLoadStartedAtRef.current = Date.now();
    hasInitialLoadRecordedRef.current = false;
    hasPlaybackStartedRef.current = false;
    hasCompletedRunRef.current = false;
    isBufferingRef.current = false;
    pendingHlsRecoveryRef.current = null;
    setFailedSlots((prev) => {
      const next = new Set(prev);
      next.delete(target.slot);
      return next;
    });
    if (!preserveNotice) {
      setStatusNotice(null);
    }
    setFatalError(null);
    setFatalErrorKind(null);
    pendingQualityRestoreRef.current = null;
    setSelectedQuality(null);
    setSettingsMenuOpen(false);
    setSettingsSubmenu('main');
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    setBufferedSegments([]);
    setIsLoadingSource(true);
    setResolvedRuntime(null);
    setIframeLoadStatus('loading');
    setIframeReloadKey((prev) => prev + 1);
    setActiveIndex(index);
    if (!hasStarted) {
      setHasStarted(true);
    }
  };

  const reloadIframeSource = () => {
    clearIframeLoadTimer();
    const targetSlot = activeSource?.slot ?? resolvedRuntime?.slot;
    if (targetSlot !== undefined) {
      setFailedSlots((prev) => {
        const next = new Set(prev);
        next.delete(targetSlot);
        return next;
      });
    }
    playClickedAtRef.current = Date.now();
    sourceLoadStartedAtRef.current = Date.now();
    setFatalError(null);
    setFatalErrorKind(null);
    setStatusNotice(null);
    setIframeLoadStatus('loading');
    bunnyCacheBypassRef.current = true;
    setIframeReloadKey((prev) => prev + 1);
    setHasStarted(true);
  };

  const retryPlayback = () => {
    clearIframeLoadTimer();
    attemptedDirectSlotsRef.current.clear();
    attemptedProxySlotsRef.current.clear();
    playClickedAtRef.current = Date.now();
    sourceLoadStartedAtRef.current = Date.now();
    if (sources[0]) {
      emitDiagnostic({
        type: 'play_clicked',
        slot: sources[0].slot,
        source: sources[0],
      });
    }
    setFailedSlots(new Set());
    setFatalError(null);
    setFatalErrorKind(null);
    setStatusNotice(null);
    setIframeLoadStatus('loading');
    bunnyCacheBypassRef.current = true;
    setIframeReloadKey((prev) => prev + 1);
    setActiveIndex(0);
    setResolvedRuntime(null);
    setHasStarted(true);
  };

  const displayedTime = scrubTime ?? currentTime;

  const isControlsOverlayVisible =
    controlsVisible || settingsMenuOpen || isSeeking || isAdjustingVolume;

  const showSkipOpening = isOpeningSkipVisible({
    currentTime,
    openingStartSeconds,
    openingEndSeconds,
    hasStarted,
    isIframeMode: resolvedRuntime?.mode === 'iframe',
    fatalError: Boolean(fatalError),
  });

  const progressPct = useMemo(() => {
    if (!duration || duration <= 0) return 0;
    return Math.min(100, Math.max(0, (displayedTime / duration) * 100));
  }, [displayedTime, duration]);

  const speedPercent = useMemo(
    () => getPlaybackRatePercent(playbackRate),
    [playbackRate]
  );
  const formattedSpeed = useMemo(
    () => formatPlaybackRate(playbackRate),
    [playbackRate]
  );

  const iframeBaseUrl = resolvedRuntime?.mode === 'iframe' ? resolvedRuntime.url : null;
  const iframeSlot = resolvedRuntime?.mode === 'iframe' ? resolvedRuntime.slot : null;

  const iframeNativeControlsStateRef = useRef<'probing' | 'connected' | 'fallback'>('probing');
  iframeNativeControlsStateRef.current = iframeNativeControlsState;

  useEffect(() => {
    setIframeNativeControlsState('probing');
  }, [iframeBaseUrl, iframeSlot, iframeReloadKey]);

  const enhancedIframe = useMemo(() => {
    if (!iframeBaseUrl) return null;
    const currentOrigin = typeof window !== 'undefined' ? window.location.origin : null;
    return buildEnhancedIframeUrl(iframeBaseUrl, currentOrigin, {
      hideNativeControls: iframeNativeControlsState === 'connected',
    });
  }, [iframeBaseUrl, iframeNativeControlsState]);

  const enhancedIframeUrl = enhancedIframe?.url ?? null;

  // Smart iframe loading lifecycle:
  // loading -> (onLoad) -> stabilizing (500..1000ms) -> loaded
  // loading -> (timeout | onError) -> error
  // Resets automatically when URL changes, source changes, or user reloads.
  useEffect(() => {
    clearIframeLoadTimer();

    if (
      !hasStarted ||
      resolvedRuntime?.mode !== 'iframe' ||
      !enhancedIframeUrl ||
      fatalError
    ) {
      return;
    }

    const targetSlot = resolvedRuntime.slot;
    const controller = createIframeLoadingController({
      stabilizationDelayMs: iframeStabilizationDelayMs,
      timeoutMs: iframeLoadTimeoutMs,
      onStatusChange: (nextStatus) => {
        if (!isMountedRef.current) return;
        setIframeLoadStatus(nextStatus);
      },
      onRevealed: () => {
        if (!isMountedRef.current) return;
        setIsLoadingSource(false);
      },
      onTimeout: (durationMs) => {
        if (!isMountedRef.current) return;
        setIsLoadingSource(false);
        emitDiagnosticRef.current({
          type: 'timeout',
          slot: targetSlot as 1 | 2 | 3 | 4 | 5,
          source: activeSourceRef.current,
          strategy: 'iframe',
          errorCode: 'iframe_timeout',
          durationMs,
        });
        triggerFailoverRef.current(
          targetSlot,
          'Player do provedor não carregou.',
          'iframe'
        );
      },
    });

    iframeLoadingControllerRef.current = controller;
    controller.start(enhancedIframeUrl);

    return () => {
      controller.dispose();
      if (iframeLoadingControllerRef.current === controller) {
        iframeLoadingControllerRef.current = null;
      }
    };
  }, [
    hasStarted,
    resolvedRuntime?.mode,
    resolvedRuntime?.slot,
    enhancedIframeUrl,
    iframeReloadKey,
    fatalError,
    iframeStabilizationDelayMs,
    iframeLoadTimeoutMs,
    clearIframeLoadTimer,
  ]);

  const handleIframeHandshakeStatus = useCallback(
    (status: IframeHandshakeStatus) => {
      if (status === 'connected') {
        if (
          iframeNativeControlsStateRef.current === 'probing' &&
          enhancedIframe?.supportsVerifiedControlHiding
        ) {
          iframeNativeControlsStateRef.current = 'connected';
          setIframeLoadStatus('loading');
          setIframeNativeControlsState('connected');
        }
      } else if (status === 'timeout') {
        if (iframeNativeControlsStateRef.current === 'connected') {
          setIframeLoadStatus('loading');
        }
        iframeNativeControlsStateRef.current = 'fallback';
        setIframeNativeControlsState('fallback');
      }
    },
    [enhancedIframe?.supportsVerifiedControlHiding]
  );

  if (sources.length === 0) {
    return (
      <div className="w-full aspect-video bg-[#11151E] border border-white/10 rounded-xl flex flex-col items-center justify-center p-8 text-center">
        <AlertCircle className="w-10 h-10 text-rose-400 mb-3" />
        <h2 className="text-lg font-semibold text-white">Nenhuma fonte de vídeo válida</h2>
        <p className="mt-1.5 text-sm text-slate-400 max-w-md">
          Este episódio ainda não possui uma URL de reprodução configurada.
        </p>
      </div>
    );
  }

  return (
    <div className="w-full space-y-3">
      {/* Segmented source selector when multiple sources exist */}
      {sources.length > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="Fontes de vídeo disponíveis"
            className="inline-flex flex-wrap items-center gap-1 p-1 bg-[#11151E] border border-white/10 rounded-lg"
          >
            {sources.map((src, idx) => {
              const isActive = idx === safeActiveIndex;
              const isFailed = failedSlots.has(src.slot);
              return (
                <button
                  key={src.slot}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => selectSourceManually(idx)}
                  className={`px-3 py-1.5 min-h-[36px] text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 ${
                    isActive
                      ? 'bg-rose-600 text-white'
                      : isFailed
                        ? 'text-slate-500 hover:text-slate-300 line-through'
                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                  }`}
                >
                  {src.label}
                </button>
              );
            })}
          </div>

          {activeSource &&
            activeSource.kind !== 'iframe' &&
            activeSource.formatLabel !== 'Stream · HLS' && (
              <div className="flex items-center gap-2.5">
                <span className="text-xs text-slate-400 font-mono tabular-nums">
                  {activeSource.formatLabel}
                </span>
              </div>
            )}
        </div>
      )}

      {/* Cinema stage */}
      <div
        ref={containerRef}
        onPointerMove={
          hasStarted && resolvedRuntime?.mode !== 'iframe'
            ? (e) => {
                if (e.pointerType !== 'touch') {
                  reportActivity();
                }
              }
            : undefined
        }
        className="relative w-full aspect-video bg-black border border-white/10 rounded-xl overflow-hidden select-none group"
      >
        {/* INITIAL GATE: Static cover + Play button (no video/iframe/hls mounted before click) */}
        {!hasStarted && (
          <div className="absolute inset-0">
            {(() => {
              const resolvedPoster = resolvePlayerPosterUrl(posterUrl);
              return (
                <img
                  src={resolvedPoster}
                  data-fallback="/img/placeholder.svg"
                  width={1280}
                  height={720}
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  alt={`Capa de ${title}`}
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              );
            })()}

            <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/35 to-black/30" />

            <div className="absolute inset-0 flex flex-col items-center justify-center p-4 sm:p-6 text-center">
              <button
                type="button"
                onClick={() => {
                  const now = Date.now();
                  playClickedAtRef.current = now;
                  playStartedPerfMsRef.current = performance.now();
                  sourceLoadStartedAtRef.current = now;
                  if (activeSource) {
                    emitDiagnostic({
                      type: 'play_clicked',
                      slot: activeSource.slot,
                      source: activeSource,
                    });
                  }
                  if (
                    activeSource &&
                    (isDirectAniStreamHlsSource(activeSource) ||
                      isBCdnHlsSource(activeSource))
                  ) {
                    setResolvedRuntime({
                      slot: activeSource.slot,
                      mode: 'hls',
                      url: activeSource.playUrl,
                      audioUrl: activeSource.audioUrl ?? null,
                      strategy: activeSource.needsProxy ? 'proxy' : 'direct',
                    });
                    setIsLoadingSource(true);
                  }
                  setHasStarted(true);
                  reportActivity();
                }}
                aria-label={`Reproduzir ${title}`}
                className="w-12 h-12 sm:w-14 sm:h-14 md:w-16 md:h-16 rounded-full bg-[#a855f7] hover:bg-[#9333ea] active:scale-95 text-white flex items-center justify-center shadow-[0_0_24px_rgba(168,85,247,0.45)] transition-transform duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#a855f7]/50 cursor-pointer"
              >
                <Play className="w-5 h-5 sm:w-6 sm:h-6 md:w-7 md:h-7 fill-current ml-0.5 md:ml-1" />
              </button>
              <span className="mt-2.5 sm:mt-3 text-xs sm:text-sm font-medium text-white/90">
                Clique para reproduzir
              </span>
            </div>
          </div>
        )}

        {/* ACTIVE PLAYBACK: Iframe mode */}
        {hasStarted && resolvedRuntime?.mode === 'iframe' && enhancedIframe && !fatalError && (() => {
          const iframeProps = getIframeElementProps(resolvedRuntime.url);
          const isIframeRevealed = iframeLoadStatus === 'loaded';
          return (
            <>
              <iframe
                ref={iframeRef}
                key={`${resolvedRuntime.slot}-${iframeReloadKey}-${enhancedIframe.url}`}
                src={enhancedIframe.url}
                title={title}
                onLoad={() => {
                  if (
                    activeSourceRef.current?.slot !== resolvedRuntime.slot ||
                    iframeLoadingControllerRef.current?.getUrl() !== enhancedIframe.url
                  ) {
                    return;
                  }
                  const now = Date.now();
                  if (!hasInitialLoadRecordedRef.current) {
                    hasInitialLoadRecordedRef.current = true;
                    const loadDurationMs =
                      sourceLoadStartedAtRef.current !== null
                        ? Math.max(0, now - sourceLoadStartedAtRef.current)
                        : null;
                    emitDiagnostic({
                      type: 'initial_loaded',
                      slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                      source: activeSourceRef.current,
                      strategy: 'iframe',
                      durationMs: loadDurationMs,
                    });
                  }
                  iframeLoadingControllerRef.current?.handleLoad();
                }}
                onError={() => {
                  if (
                    activeSourceRef.current?.slot !== resolvedRuntime.slot ||
                    iframeLoadingControllerRef.current?.getUrl() !== enhancedIframe.url
                  ) {
                    return;
                  }
                  iframeLoadingControllerRef.current?.handleError();
                  setIsLoadingSource(false);
                  emitDiagnostic({
                    type: 'network_error',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: 'iframe',
                    errorCode: 'iframe_error',
                  });
                  triggerFailoverRef.current(
                    resolvedRuntime.slot,
                    'Player do provedor não carregou.',
                    'iframe'
                  );
                }}
                className={`absolute inset-0 w-full h-full border-0 bg-[#090b10] transition-opacity duration-500 ease-out motion-reduce:transition-none ${
                  isIframeRevealed
                    ? 'opacity-100'
                    : 'opacity-0 pointer-events-none'
                }`}
                allow={iframeProps.allow}
                sandbox={iframeProps.sandbox}
                allowFullScreen
                referrerPolicy={iframeProps.referrerPolicy}
              />
              <IframePlayerControls
                iframeRef={iframeRef}
                containerRef={containerRef}
                embedUrl={enhancedIframe.url}
                provider={enhancedIframe.provider}
                expectedOrigin={enhancedIframe.expectedOrigin}
                allowedOrigins={enhancedIframe.allowedOrigins}
                iframeLoaded={iframeLoaded}
                isFullscreen={isFullscreen}
                nativeControlsHiddenConfirmed={enhancedIframe.hidesNativeControls}
                onHandshakeStatusChange={handleIframeHandshakeStatus}
                onToggleFullscreen={toggleFullscreen}
              />
              {iframeLoadStatus !== 'error' && (
                <div
                  data-hikari-iframe-loading={iframeLoadStatus}
                  role={isIframeRevealed ? undefined : 'status'}
                  aria-live={isIframeRevealed ? undefined : 'polite'}
                  aria-hidden={isIframeRevealed}
                  className={`pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#090b10] transition-opacity duration-500 ease-out motion-reduce:transition-none ${
                    isIframeRevealed ? 'opacity-0' : 'opacity-100'
                  }`}
                >
                  <div className="w-10 h-10 rounded-full border-2 border-white/25 border-t-[#a855f7] animate-spin" />
                  <span className="text-xs sm:text-sm font-medium text-slate-300/90">
                    Carregando vídeo...
                  </span>
                </div>
              )}
              {iframeLoadStatus === 'error' && (
                <div
                  data-hikari-iframe-error="true"
                  role="alert"
                  className="absolute inset-0 z-30 bg-[#090b10] flex flex-col items-center justify-center p-6 text-center"
                >
                  <AlertCircle className="w-10 h-10 text-rose-400 mb-3" />
                  <h3 className="text-base font-semibold text-white">
                    Player do provedor não carregou
                  </h3>
                  <p className="mt-1.5 text-sm text-slate-400 max-w-md">
                    Não foi possível carregar o vídeo no tempo esperado.
                  </p>
                  <button
                    type="button"
                    onClick={reloadIframeSource}
                    className="mt-5 inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[#a855f7] hover:bg-[#9333ea] text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60"
                  >
                    <RotateCw className="w-4 h-4" />
                    Recarregar fonte
                  </button>
                </div>
              )}
            </>
          );
        })()}

        {/* ACTIVE PLAYBACK: HTML5 Video / HLS mode */}
        {hasStarted && resolvedRuntime && resolvedRuntime.mode !== 'iframe' && !fatalError && (
          <>
            <video
              ref={videoRef}
              src={resolvedRuntime.mode === 'video' ? resolvedRuntime.url : undefined}
              poster={posterError ? undefined : posterUrl}
              playsInline
              preload={pendingQualityRestoreRef.current ? 'metadata' : 'none'}
              {...videoReferrerPolicyProps}
              onLoadStart={(e) => {
                setIsLoadingSource(true);
                emitRemoteControlVideoDiagnostic('loadstart', e.currentTarget, true);
              }}
              onLoadedData={(e) => {
                bcdnStartupTrackerRef.current?.markFirstFrame(performance.now());
                syncBufferedSegments(e.currentTarget);
                emitRemoteControlVideoDiagnostic('loadeddata', e.currentTarget);
              }}
              onDurationChange={(e) => {
                const v = e.currentTarget;
                const nextDuration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
                setDuration(nextDuration);
                syncBufferedSegments(v);
              }}
              onProgress={(e) => {
                syncBufferedSegments(e.currentTarget);
                if (
                  resolvedRuntime.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control'
                ) {
                  rcDiagCollectorRef.current.recordEvent('progress', e.currentTarget);
                  if (remoteControlSeekTrackerRef.current) {
                    const v = e.currentTarget;
                    const tracker = remoteControlSeekTrackerRef.current;
                    const nowPerf = performance.now();
                    const isFirstProgress = tracker.firstProgressAtMs === null;
                    if (isFirstProgress) {
                      tracker.firstProgressAtMs = nowPerf;
                    }
                    if (isFirstProgress || nowPerf - tracker.startedAtMs <= 30_000) {
                      console.info('[Hikari Player MP4 Diagnostic]', {
                        provider: 'remote_control',
                        deliveryMode: resolvedRuntime.strategy === 'proxy' ? 'proxy' : 'direct',
                        event: 'progress',
                        seekId: tracker.seekId,
                        seekElapsedMs: Math.max(0, Math.round(nowPerf - tracker.startedAtMs)),
                        readyState: v.readyState,
                        networkState: v.networkState,
                        currentTimeSec: Number(v.currentTime.toFixed(2)),
                        forwardBufferSec: Number(
                          getForwardBufferSeconds(v.buffered, v.currentTime).toFixed(2)
                        ),
                      });
                    }
                  }
                }
              }}
              onCanPlay={(e) => {
                if (activeSourceRef.current?.slot !== resolvedRuntime.slot) return;
                setIsLoadingSource(false);
                syncBufferedSegments(e.currentTarget);
                emitRemoteControlVideoDiagnostic('canplay', e.currentTarget, false);
                if (!hasInitialLoadRecordedRef.current && resolvedRuntime.mode === 'video') {
                  hasInitialLoadRecordedRef.current = true;
                  const initialLoadMs =
                    sourceLoadStartedAtRef.current !== null
                      ? Math.max(0, Date.now() - sourceLoadStartedAtRef.current)
                      : null;
                  emitDiagnostic({
                    type: 'initial_loaded',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: resolvedRuntime.strategy,
                    durationMs: initialLoadMs,
                  });
                }
              }}
              onPlay={(e) => {
                setIsPlaying(true);
                setIsLoadingSource(false);
                syncBufferedSegments(e.currentTarget);
                adaptiveBufferRef.current?.onPlay(
                  e.currentTarget.currentTime,
                  e.currentTarget.buffered
                );
                if (videoRef.current && videoRef.current.playbackRate !== playbackRateRef.current) {
                  videoRef.current.playbackRate = playbackRateRef.current;
                }
                if (
                  resolvedRuntime.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control'
                ) {
                  rcDiagCollectorRef.current.recordEvent('play', e.currentTarget);
                }
                if (
                  hasCompletedRunRef.current &&
                  videoRef.current &&
                  videoRef.current.currentTime < 1
                ) {
                  hasCompletedRunRef.current = false;
                }
                reportActivity();
              }}
              onCanPlayThrough={(e) => {
                syncBufferedSegments(e.currentTarget);
              }}
              onPlaying={(e) => {
                if (activeSourceRef.current?.slot !== resolvedRuntime.slot) return;
                setIsPlaying(true);
                setIsLoadingSource(false);
                isBufferingRef.current = false;
                syncBufferedSegments(e.currentTarget);
                emitRemoteControlVideoDiagnostic('playing', e.currentTarget, false);
                seekStallRecoveryRef.current?.reset();
                if (seekStartTimeRef.current !== null) {
                  const seekToPlayingMs = performance.now() - seekStartTimeRef.current;
                  if (
                    activeSourceRef.current?.provider === 'bcdn' ||
                    activeSourceRef.current?.provider === 'mywallpaper'
                  ) {
                    const tag = activeSourceRef.current.provider === 'bcdn' ? 'B-CDN' : 'MyWallpaper';
                    const segSnap = segmentTelemetryRef.current?.getSnapshot();
                    const monitor = bcdnPostSeekMonitorRef.current;
                    if (monitor && monitor.resumedAtTime === null) {
                      monitor.resumedAtTime = e.currentTarget.currentTime;
                    }
                    console.info(`[Hikari Player Telemetry][${tag}] Seek`, {
                      seekToPlayingMs: Math.round(seekToPlayingMs),
                      forwardBufferSec: Number(
                        getForwardBufferSeconds(
                          e.currentTarget.buffered,
                          e.currentTarget.currentTime
                        ).toFixed(2)
                      ),
                      canceledCount: segSnap?.canceledCount ?? 0,
                      retryCount: segSnap?.retryCount ?? 0,
                      timeoutCount: segSnap?.timeoutCount ?? 0,
                      loadedAfterSeekCount: segSnap?.loadedAfterSeekCount ?? 0,
                    });
                  } else {
                    console.info(`[Hikari Player Telemetry] Tempo entre seek e playing: ${seekToPlayingMs.toFixed(1)}ms`);
                  }
                  seekStartTimeRef.current = null;
                }
                if (!hasPlaybackStartedRef.current) {
                  hasPlaybackStartedRef.current = true;
                  if (bcdnStartupTrackerRef.current) {
                    const tag =
                      activeSourceRef.current?.provider === 'mywallpaper' ? 'MyWallpaper' : 'B-CDN';
                    bcdnStartupTrackerRef.current.markPlaybackStarted(performance.now());
                    const segSnap = segmentTelemetryRef.current?.getSnapshot();
                    console.info(`[Hikari Player Telemetry][${tag}] Startup`, {
                      ...bcdnStartupTrackerRef.current.getSnapshot(),
                      retryCount: segSnap?.retryCount ?? 0,
                      timeoutCount: segSnap?.timeoutCount ?? 0,
                      errorCount: segSnap?.errorCount ?? 0,
                      canceledCount: segSnap?.canceledCount ?? 0,
                    });
                  }
                  const startAnchor = playClickedAtRef.current ?? sourceLoadStartedAtRef.current;
                  const startupMs =
                    startAnchor !== null ? Math.max(0, Date.now() - startAnchor) : null;
                  emitDiagnostic({
                    type: 'playback_started',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: resolvedRuntime.strategy,
                    durationMs: startupMs,
                  });
                }
                if (pendingHlsRecoveryRef.current) {
                  const recoveryMode = pendingHlsRecoveryRef.current;
                  pendingHlsRecoveryRef.current = null;
                  emitDiagnostic({
                    type: 'hls_recovery_succeeded',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: resolvedRuntime.strategy,
                    errorCode: recoveryMode === 'media' ? 'media_recovery' : 'network_recovery',
                  });
                }
              }}
              onPause={(e) => {
                const v = e.currentTarget;
                setIsPlaying(false);
                setControlsVisible(true);
                syncBufferedSegments(v);
                // Não interrompe o carregamento ao pausar: mantém o buffer crescendo em background
                // até o limite adaptativo do dispositivo.
                adaptiveBufferRef.current?.onPause(v.currentTime, v.buffered);
                seekStallRecoveryRef.current?.reset();
                if (
                  resolvedRuntime.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control'
                ) {
                  rcDiagCollectorRef.current.recordEvent('pause', v);
                }
              }}
              onEnded={(e) => {
                setIsPlaying(false);
                setControlsVisible(true);
                seekStallRecoveryRef.current?.reset();
                if (
                  resolvedRuntime.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control'
                ) {
                  rcDiagCollectorRef.current.recordEvent('ended', e.currentTarget);
                }
                if (!hasCompletedRunRef.current) {
                  hasCompletedRunRef.current = true;
                  emitDiagnostic({
                    type: 'playback_completed',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: resolvedRuntime.strategy,
                  });
                }
              }}
              onWaiting={(e) => {
                const waitingVideo = e.currentTarget;
                setIsLoadingSource(true);
                syncBufferedSegments(waitingVideo);
                adaptiveBufferRef.current?.onWaiting(waitingVideo.currentTime, waitingVideo.buffered);
                if (resolvedRuntime.mode === 'hls' && !waitingVideo.paused) {
                  seekStallRecoveryRef.current?.arm('waiting', waitingVideo.currentTime);
                }
                if (
                  activeSourceRef.current?.provider === 'bcdn' ||
                  activeSourceRef.current?.provider === 'mywallpaper'
                ) {
                  const tag = activeSourceRef.current.provider === 'bcdn' ? 'B-CDN' : 'MyWallpaper';
                  const v = waitingVideo;
                  const hls = hlsInstanceRef.current;
                  const segSnap = segmentTelemetryRef.current?.getSnapshot();
                  if (bcdnPostSeekMonitorRef.current) {
                    bcdnPostSeekMonitorRef.current.stalled = true;
                  }
                  console.warn(`[Hikari Player Telemetry][${tag}] Waiting/Stall`, {
                    currentTime: Number(v.currentTime.toFixed(2)),
                    forwardBufferSec: Number(
                      getForwardBufferSeconds(v.buffered, v.currentTime).toFixed(2)
                    ),
                    readyState: v.readyState,
                    networkState: v.networkState,
                    loadLevel: hls?.loadLevel ?? null,
                    currentLevel: hls?.currentLevel ?? null,
                    forwardBufferEndSec:
                      typeof hls?.mainForwardBufferInfo?.end === 'number'
                        ? Number(hls.mainForwardBufferInfo.end.toFixed(2))
                        : null,
                    canceledCount: segSnap?.canceledCount ?? 0,
                    retryCount: segSnap?.retryCount ?? 0,
                    timeoutCount: segSnap?.timeoutCount ?? 0,
                    loadedAfterSeekCount: segSnap?.loadedAfterSeekCount ?? 0,
                  });
                }
                emitRemoteControlVideoDiagnostic('waiting', e.currentTarget, true);
                if (
                  hasPlaybackStartedRef.current &&
                  !isSeekingRef.current &&
                  !isBufferingRef.current
                ) {
                  isBufferingRef.current = true;
                  emitDiagnostic({
                    type: 'buffering',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: resolvedRuntime.strategy,
                  });
                }
              }}
              onTimeUpdate={() => {
                const v = videoRef.current;
                if (!v) return;
                setCurrentTime(v.currentTime);
                if (!v.paused && !isPlaying) {
                  setIsPlaying(true);
                }
                if (!v.paused && seekStallRecoveryRef.current?.isArmed() && v.readyState >= 3) {
                  seekStallRecoveryRef.current.reset();
                }
                if (
                  activeSourceRef.current?.provider === 'bcdn' ||
                  activeSourceRef.current?.provider === 'mywallpaper'
                ) {
                  const tag = activeSourceRef.current.provider === 'bcdn' ? 'B-CDN' : 'MyWallpaper';
                  const monitor = bcdnPostSeekMonitorRef.current;
                  if (
                    monitor &&
                    monitor.resumedAtTime !== null &&
                    !monitor.logged15s &&
                    v.currentTime - monitor.resumedAtTime >= 15
                  ) {
                    monitor.logged15s = true;
                    const segSnap = segmentTelemetryRef.current?.getSnapshot();
                    console.info(`[Hikari Player Telemetry][${tag}] Post-seek 15s`, {
                      continuousWithoutStall: !monitor.stalled,
                      forwardBufferSec: Number(
                        getForwardBufferSeconds(v.buffered, v.currentTime).toFixed(2)
                      ),
                      loadedAfterSeekCount: segSnap?.loadedAfterSeekCount ?? 0,
                      retryCount: segSnap?.retryCount ?? 0,
                      timeoutCount: segSnap?.timeoutCount ?? 0,
                      canceledCount: segSnap?.canceledCount ?? 0,
                    });
                  }
                }
                if (Number.isFinite(v.duration) && v.duration > 0) {
                  setDuration((prev) => (Math.abs(prev - v.duration) > 0.05 ? v.duration : prev));
                }
                syncBufferedSegments(v);
                if (resolvedRuntime.mode === 'hls') {
                  adaptiveBufferRef.current?.onTick(v.currentTime, v.buffered, v.paused, v.readyState);
                }
              }}
              onSeeking={(e) => {
                const v = e.currentTarget;
                syncBufferedSegments(v);
                if (resolvedRuntime.mode === 'hls') {
                  const activeSeek = activeSeekTargetRef.current;
                  const target = Number.isFinite(v.currentTime) ? Math.max(0, v.currentTime) : 0;
                  const matchesActiveSeek =
                    activeSeek !== null && Math.abs(activeSeek.targetTime - target) < 0.75;
                  if (!matchesActiveSeek) {
                    const seekId = ++seekGenerationRef.current;
                    hlsRecoveryControllerRef.current?.cancelPendingRetry();
                    adaptiveBufferRef.current?.onSeek(target);
                    const bufferedHere = isTimeInBufferedRanges(
                      v.buffered,
                      target,
                      Number.isFinite(v.duration) ? v.duration : undefined
                    );
                    activeSeekTargetRef.current = {
                      seekId,
                      targetTime: target,
                      startedAtMs: performance.now(),
                      firstFragLogged: false,
                    };
                    lastCompletedSeekRef.current = null;
                    segmentTelemetryRef.current?.onSeek();
                    if (bufferedHere) {
                      seekStallRecoveryRef.current?.reset();
                    } else {
                      if (!v.paused) {
                        seekStallRecoveryRef.current?.arm('seek', target);
                      }
                      const hls = hlsInstanceRef.current;
                      if (
                        hls &&
                        typeof hls.startLoad === 'function' &&
                        shouldRestartHlsLoadOnSeek({
                          alreadyBuffered: false,
                          isRedundantRapidSeek: false,
                          currentLoadingFrag: activeLoadingFragRef.current,
                          targetTime: target,
                        })
                      ) {
                        activeLoadingFragRef.current = null;
                        try {
                          hls.startLoad(target, true);
                        } catch {
                          try {
                            hls.startLoad(target);
                          } catch {}
                        }
                      }
                    }
                  }
                }
                if (
                  resolvedRuntime.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control'
                ) {
                  rcDiagCollectorRef.current.recordEvent('seeking', v);
                  const nowPerf = performance.now();
                  if (
                    !remoteControlSeekTrackerRef.current ||
                    remoteControlSeekTrackerRef.current.seekedAtMs !== null
                  ) {
                    remoteControlSeekTrackerRef.current = {
                      seekId: ++remoteControlSeekSeqRef.current,
                      startedAtMs: nowPerf,
                      fromTimeSec: null,
                      targetTimeSec: Number(v.currentTime.toFixed(2)),
                      seekedAtMs: null,
                      firstProgressAtMs: null,
                      resumedAtMs: null,
                      stallCountAfterSeek: 0,
                    };
                  }
                  console.info('[Hikari Player MP4 Diagnostic]', {
                    provider: 'remote_control',
                    deliveryMode: resolvedRuntime.strategy === 'proxy' ? 'proxy' : 'direct',
                    event: 'seeking',
                    seekId: remoteControlSeekTrackerRef.current.seekId,
                    currentTimeSec: Number(v.currentTime.toFixed(2)),
                    readyState: v.readyState,
                    networkState: v.networkState,
                  });
                }
              }}
              onSeeked={(e) => {
                const v = e.currentTarget;
                setCurrentTime(v.currentTime);
                syncBufferedSegments(v);
                if (
                  activeSourceRef.current?.provider === 'mywallpaper' &&
                  !v.paused &&
                  v.readyState >= 3 &&
                  getForwardBufferSeconds(v.buffered, v.currentTime) > 0.5
                ) {
                  seekStallRecoveryRef.current?.reset();
                }
                if (
                  resolvedRuntime.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control'
                ) {
                  rcDiagCollectorRef.current.recordEvent('seeked', v);
                  if (remoteControlSeekTrackerRef.current) {
                    const tracker = remoteControlSeekTrackerRef.current;
                    const nowPerf = performance.now();
                    tracker.seekedAtMs = nowPerf;
                    console.info('[Hikari Player MP4 Diagnostic]', {
                      provider: 'remote_control',
                      deliveryMode: resolvedRuntime.strategy === 'proxy' ? 'proxy' : 'direct',
                      event: 'seeked',
                      seekId: tracker.seekId,
                      seekToSeekedMs: Math.max(0, Math.round(nowPerf - tracker.startedAtMs)),
                      currentTimeSec: Number(v.currentTime.toFixed(2)),
                      readyState: v.readyState,
                      networkState: v.networkState,
                      forwardBufferSec: Number(
                        getForwardBufferSeconds(v.buffered, v.currentTime).toFixed(2)
                      ),
                    });
                  }
                }
              }}
              onStalled={(e) => {
                syncBufferedSegments(e.currentTarget);
                emitRemoteControlVideoDiagnostic('stalled', e.currentTarget);
              }}
              onSuspend={(e) => {
                emitRemoteControlVideoDiagnostic('suspend', e.currentTarget);
              }}
              onAbort={(e) => {
                emitRemoteControlVideoDiagnostic('abort', e.currentTarget);
              }}
              onLoadedMetadata={(e) => {
                const v = videoRef.current;
                if (!v) return;
                if (v.playbackRate !== playbackRateRef.current) {
                  v.playbackRate = playbackRateRef.current;
                }
                setDuration(Number.isFinite(v.duration) ? v.duration : 0);
                syncBufferedSegments(v);
                emitRemoteControlVideoDiagnostic('loadedmetadata', e.currentTarget);
                if (pendingQualityRestoreRef.current) {
                  const pending = pendingQualityRestoreRef.current;
                  pendingQualityRestoreRef.current = null;
                  const targetTime = computeRestoredPlaybackTime(pending.time, v.duration);
                  if (targetTime > 0) {
                    try {
                      v.currentTime = targetTime;
                      setCurrentTime(targetTime);
                    } catch {
                      // Ignore seek errors on unseekable media
                    }
                  }
                  v.playbackRate = playbackRateRef.current;
                  if (pending.wasPlaying) {
                    void v.play().catch(() => {
                      setControlsVisible(true);
                    });
                  } else {
                    v.pause();
                    setIsPlaying(false);
                  }
                }
                if (!hasInitialLoadRecordedRef.current && resolvedRuntime.mode === 'video') {
                  hasInitialLoadRecordedRef.current = true;
                  const initialLoadMs =
                    sourceLoadStartedAtRef.current !== null
                      ? Math.max(0, Date.now() - sourceLoadStartedAtRef.current)
                      : null;
                  emitDiagnostic({
                    type: 'initial_loaded',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: activeSourceRef.current,
                    strategy: resolvedRuntime.strategy,
                    durationMs: initialLoadMs,
                  });
                }
              }}
              onVolumeChange={() => {
                const v = videoRef.current;
                if (!v) return;
                setVolume(v.volume);
                setIsMuted(v.muted);
              }}
              onError={(e) => {
                if (activeSourceRef.current?.slot !== resolvedRuntime.slot) return;
                const isRemoteControlVideo =
                  resolvedRuntime?.mode === 'video' &&
                  runtimeSource?.provider === 'remote_control';
                if (isRemoteControlVideo) {
                  const v = e.currentTarget;
                  const readyState = typeof v?.readyState === 'number' ? v.readyState : null;
                  const networkState = typeof v?.networkState === 'number' ? v.networkState : null;
                  const mediaErrorCode = typeof v?.error?.code === 'number' ? v.error.code : null;
                  const isLoading = isLoadingSourceRef.current;
                  const errorCode = formatRemoteControlDiagnosticCode({
                    mediaEvent: 'error',
                    readyState,
                    networkState,
                    mediaErrorCode,
                    isLoading,
                  });
                  emitRemoteControlVideoDiagnostic('error', v, isLoading);
                  emitDiagnostic({
                    type: 'network_error',
                    slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                    source: runtimeSource,
                    strategy: resolvedRuntime.strategy,
                    provider: 'remote_control',
                    mediaEvent: 'error',
                    readyState,
                    networkState,
                    ...(mediaErrorCode !== null ? { mediaErrorCode } : {}),
                    isLoading,
                    errorCode,
                  });
                } else if (activeSource) {
                  emitDiagnostic({
                    type: 'network_error',
                    slot: activeSource.slot,
                    source: activeSource,
                    strategy: resolvedRuntime?.strategy,
                    errorCode: 'video_element_error',
                  });
                }
                if (
                  activeSource &&
                  activeSource.resolvedUrl &&
                  resolvedRuntime?.mode === 'hls' &&
                  canUseDirectMaximaimgFallback(
                    activeSource,
                    resolvedRuntime.strategy,
                    attemptedDirectSlotsRef.current.has(activeSource.slot)
                  )
                ) {
                  attemptedDirectSlotsRef.current.add(activeSource.slot);
                  emitDiagnostic({
                    type: 'source_switch',
                    slot: activeSource.slot,
                    source: activeSource,
                    strategy: 'direct',
                    fromSlot: activeSource.slot,
                    toSlot: activeSource.slot,
                    switchReason: 'direct_fallback',
                  });
                  console.warn(
                    `[Hikari Player] Reprodução HLS via proxy falhou no elemento de vídeo (slot=${activeSource.slot}); tentando URL original direta Maximaimg.`
                  );
                  cleanupHls();
                  setStatusNotice('Tentando conexão direta com o servidor de vídeo...');
                  setResolvedRuntime({
                    slot: activeSource.slot,
                    mode: 'hls',
                    url: activeSource.resolvedUrl,
                    audioUrl: activeSource.audioUrl ?? null,
                    strategy: 'direct',
                  });
                  return;
                }
                if (
                  activeSource &&
                  activeSource.proxyPlayUrl &&
                  resolvedRuntime?.mode === 'hls' &&
                  canUseProxyFallback(
                    activeSource,
                    resolvedRuntime.strategy,
                    attemptedProxySlotsRef.current.has(activeSource.slot)
                  )
                ) {
                  attemptedProxySlotsRef.current.add(activeSource.slot);
                  emitDiagnostic({
                    type: 'source_switch',
                    slot: activeSource.slot,
                    source: activeSource,
                    strategy: 'proxy',
                    fromSlot: activeSource.slot,
                    toSlot: activeSource.slot,
                    switchReason: 'proxy_fallback',
                  });
                  console.warn(
                    `[Hikari Player] Reprodução HLS direta falhou no elemento de vídeo (slot=${activeSource.slot}); tentando rota proxy alternativa.`
                  );
                  cleanupHls();
                  setStatusNotice(null);
                  setResolvedRuntime({
                    slot: activeSource.slot,
                    mode: 'hls',
                    url: activeSource.proxyPlayUrl,
                    audioUrl:
                      activeSource.audioProxyPlayUrl ??
                      (activeSource.audioUrl?.startsWith('/api/proxy/stream?')
                        ? activeSource.audioUrl
                        : null),
                    strategy: 'proxy',
                  });
                  return;
                }
                if (
                  activeSource &&
                  activeSource.provider === 'direct' &&
                  (activeSource.kind === 'mp4' || activeSource.kind === 'webm') &&
                  activeSource.proxyPlayUrl &&
                  resolvedRuntime?.mode === 'video' &&
                  resolvedRuntime.strategy === 'direct' &&
                  !attemptedProxySlotsRef.current.has(activeSource.slot)
                ) {
                  attemptedProxySlotsRef.current.add(activeSource.slot);
                  emitDiagnostic({
                    type: 'source_switch',
                    slot: activeSource.slot,
                    source: activeSource,
                    strategy: 'proxy',
                    fromSlot: activeSource.slot,
                    toSlot: activeSource.slot,
                    switchReason: 'proxy_fallback',
                  });
                  console.warn(
                    `[Hikari Player] Reprodução direta ${activeSource.kind.toUpperCase()} falhou (slot=${activeSource.slot}); tentando rota proxy alternativa (tentativa única).`
                  );
                  setStatusNotice(null);
                  setResolvedRuntime({
                    slot: activeSource.slot,
                    mode: 'video',
                    url: activeSource.proxyPlayUrl,
                    strategy: 'proxy',
                  });
                  return;
                }
                if (activeSource) {
                  triggerFailover(
                    activeSource.slot,
                    'Não foi possível carregar este vídeo nesta fonte.'
                  );
                }
              }}
              className="w-full h-full object-contain bg-black"
            >
              {hasSubtitles &&
                safeSubtitles.map((track) => (
                  <track
                    key={track.id}
                    ref={(el) => {
                      if (el) {
                        subtitleTrackElsRef.current.set(track.id, el);
                      } else {
                        subtitleTrackElsRef.current.delete(track.id);
                      }
                    }}
                    kind="subtitles"
                    src={`/api/subtitles/${encodeURIComponent(track.id)}.vtt`}
                    srcLang={track.lang}
                    label={track.label}
                    default={track.id === selectedSubtitleId}
                    onLoad={syncSubtitleTrackModes}
                    onError={() => {
                      // Falha na legenda nunca interrompe a reprodução do vídeo.
                    }}
                  />
                ))}
            </video>

            {/* Interactive gesture layer (tap/click = toggle controls visibility; double-tap = seek/fullscreen) */}
            <div
              onPointerDown={handleStagePointerDown}
              onPointerUp={handleStagePointerUp}
              onPointerCancel={handleStagePointerCancel}
              className="absolute inset-0 z-10 cursor-pointer touch-manipulation"
            />

            {/* Seek feedback indicator */}
            {seekFeedback && (
              <div
                key={seekFeedback.key}
                className={`pointer-events-none absolute top-1/2 -translate-y-1/2 z-20 flex flex-col items-center gap-1 px-4 py-3 rounded-2xl bg-black/70 backdrop-blur-md border border-white/15 text-white shadow-xl transition-all duration-200 ${
                  seekFeedback.side === 'left' ? 'left-6 sm:left-12' : 'right-6 sm:right-12'
                }`}
              >
                <span className="text-sm sm:text-base font-mono font-bold tabular-nums">
                  {seekFeedback.side === 'left' ? `−${seekFeedback.seconds}s` : `+${seekFeedback.seconds}s`}
                </span>
              </div>
            )}

            {/* Loading spinner overlay */}
            {isLoadingSource && (
              <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/30">
                <div className="w-10 h-10 rounded-full border-2 border-white/25 border-t-[#a855f7] animate-spin" />
              </div>
            )}


            {/* Skip Opening button (HTML5 / HLS playback only) */}
            <AnimatePresence>
              {showSkipOpening && (
                <motion.button
                  key="skip-opening-button"
                  type="button"
                  initial={
                    prefersReducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, y: 10, scale: 0.95 }
                  }
                  animate={
                    prefersReducedMotion
                      ? { opacity: 1 }
                      : { opacity: 1, y: 0, scale: 1 }
                  }
                  exit={
                    prefersReducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.94 }
                  }
                  transition={
                    prefersReducedMotion
                      ? { duration: 0.01 }
                      : { duration: 0.24, ease: [0.22, 1, 0.36, 1] }
                  }
                  onPointerDown={(e) => e.stopPropagation()}
                  onPointerUp={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSkipOpening();
                  }}
                  aria-label="Pular abertura"
                  className="absolute bottom-[88px] sm:bottom-[96px] right-3 sm:right-5 z-20 inline-flex items-center gap-2 px-3.5 py-2 sm:px-4 sm:py-2.5 rounded-xl bg-[#11151E]/90 hover:bg-[#a855f7]/25 active:scale-95 text-white text-xs sm:text-sm font-medium border border-[#a855f7]/50 hover:border-[#a855f7] backdrop-blur-md shadow-[0_0_22px_rgba(168,85,247,0.32)] hover:shadow-[0_0_28px_rgba(168,85,247,0.5)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer"
                >
                  <SkipForward className="w-4 h-4 text-[#a855f7]" />
                  <span>Pular abertura</span>
                </motion.button>
              )}
            </AnimatePresence>

            {/* Floating speed panel (AnimesFHD reference) */}
            {settingsMenuOpen && settingsSubmenu === 'speed' && (
              <div
                data-speed-panel
                data-settings-control
                role="dialog"
                aria-label="Painel de velocidade"
                onPointerEnter={(e) => {
                  if (e.pointerType !== 'touch') {
                    setIsHoveringControls(true);
                  }
                }}
                onPointerLeave={(e) => {
                  if (e.pointerType !== 'touch') {
                    setIsHoveringControls(false);
                  }
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onPointerUp={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="absolute right-2 sm:right-4 bottom-[76px] sm:bottom-[88px] z-40 w-[min(276px,calc(100%-1rem))] sm:w-[300px] max-h-[calc(100%-82px)] sm:max-h-[calc(100%-96px)] overflow-y-auto rounded-xl sm:rounded-2xl bg-black/75 backdrop-blur-md border border-white/10 shadow-[0_8px_32px_rgba(0,0,0,0.55)] text-white"
              >
                <div className="flex items-center border-b border-white/10 px-2.5 py-1.5 sm:px-3.5 sm:py-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setIsHoveringControls(false);
                      setSettingsMenuOpen(false);
                      setSettingsSubmenu('main');
                      reportActivity();
                    }}
                    aria-label="Fechar painel de velocidade"
                    className="inline-flex items-center gap-1.5 rounded-lg px-1 py-0.5 text-slate-200 hover:text-white hover:bg-white/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer"
                  >
                    <ChevronLeft className="w-4 h-4 shrink-0" />
                    <span className="text-xs sm:text-sm font-semibold leading-tight">
                      Velocidade
                    </span>
                  </button>
                </div>

                <div className="p-1.5 sm:p-2.5">
                  <div className="rounded-lg sm:rounded-xl bg-white/[0.04] border border-white/10 px-2.5 py-1.5 sm:px-3.5 sm:py-2.5">
                    <div className="flex items-center justify-between gap-2 text-[11px] sm:text-xs leading-tight">
                      <span className="text-slate-300 font-medium">Velocidade</span>
                      <span
                        data-testid="speed-panel-value"
                        className="font-mono tabular-nums font-semibold text-white"
                      >
                        {formattedSpeed}
                      </span>
                    </div>

                    <div className="relative mt-1 sm:mt-2 h-5 flex items-center">
                      <div className="w-full h-1 rounded-full bg-white/20 overflow-hidden relative">
                        <div
                          className="absolute inset-y-0 left-0 rounded-full"
                          style={{
                            width: `${speedPercent}%`,
                            backgroundColor: '#a855f7',
                          }}
                        />
                      </div>
                      <div
                        style={{ left: `${speedPercent}%` }}
                        className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white border-2 border-[#a855f7] shadow-[0_0_8px_rgba(168,85,247,0.65)]"
                      />
                      <input
                        type="range"
                        aria-label="Velocidade de reprodução"
                        aria-valuetext={formattedSpeed}
                        min={MIN_PLAYBACK_RATE}
                        max={MAX_PLAYBACK_RATE}
                        step={PLAYBACK_RATE_STEP}
                        value={playbackRate}
                        onInput={(e) => changePlaybackRate(e.currentTarget.valueAsNumber)}
                        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer touch-none m-0"
                      />
                    </div>

                    <div className="grid grid-cols-3 items-center mt-0.5 sm:mt-1.5 text-[10px] sm:text-[11px] leading-tight">
                      <button
                        type="button"
                        onClick={() => changePlaybackRate(MIN_PLAYBACK_RATE)}
                        className={`text-left font-mono tabular-nums transition-colors cursor-pointer ${
                          playbackRate === MIN_PLAYBACK_RATE
                            ? 'text-[#d8b4fe] font-semibold'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        0.25x
                      </button>
                      <button
                        type="button"
                        onClick={() => changePlaybackRate(DEFAULT_PLAYBACK_RATE)}
                        className={`text-center transition-colors cursor-pointer ${
                          playbackRate === DEFAULT_PLAYBACK_RATE
                            ? 'text-[#d8b4fe] font-semibold'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        Normal
                      </button>
                      <button
                        type="button"
                        onClick={() => changePlaybackRate(MAX_PLAYBACK_RATE)}
                        className={`text-right font-mono tabular-nums transition-colors cursor-pointer ${
                          playbackRate === MAX_PLAYBACK_RATE
                            ? 'text-[#d8b4fe] font-semibold'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        2.25x
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Floating translucent bottom controls bar */}
            <div
              onPointerEnter={(e) => {
                if (e.pointerType !== 'touch') {
                  setIsHoveringControls(true);
                }
              }}
              onPointerLeave={(e) => {
                if (e.pointerType !== 'touch') {
                  setIsHoveringControls(false);
                }
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className={`absolute inset-x-2 bottom-2 sm:inset-x-4 sm:bottom-4 z-30 rounded-xl sm:rounded-2xl bg-black/75 backdrop-blur-md border border-white/10 shadow-[0_8px_32px_rgba(0,0,0,0.55)] px-2 sm:px-4 pt-1.5 pb-1.5 sm:pt-2 sm:pb-2 transition-all duration-200 ${
                isControlsOverlayVisible
                  ? 'opacity-100 translate-y-0'
                  : 'opacity-0 translate-y-2 pointer-events-none'
              }`}
            >
              {/* Scrubber with continuous pointer/mouse/touch drag & position knob */}
              <div
                ref={scrubberRef}
                role="slider"
                aria-label="Progresso do vídeo"
                aria-valuemin={0}
                aria-valuemax={Math.floor(duration) || 0}
                aria-valuenow={Math.floor(displayedTime)}
                tabIndex={0}
                onPointerDown={handleScrubberPointerDown}
                onPointerMove={handleScrubberPointerMove}
                onPointerUp={(e) => finishScrub(e, true)}
                onPointerCancel={(e) => finishScrub(e, false)}
                onPointerLeave={() => {
                  if (!isSeekingRef.current) {
                    setHoverTime(null);
                  }
                }}
                className="relative h-4 sm:h-5 flex items-center cursor-pointer group/bar touch-none"
              >
                {hoverTime && (
                  <div
                    style={{ left: `${hoverTime.pct}%` }}
                    className={`${
                      isSeeking ? 'block' : 'hidden sm:block'
                    } absolute -top-8 -translate-x-1/2 px-2 py-0.5 rounded-md bg-black/85 backdrop-blur-sm border border-white/15 text-[11px] font-mono tabular-nums text-white pointer-events-none shadow-lg`}
                  >
                    {formatTime(hoverTime.time)}
                  </div>
                )}

                <div
                  className="w-full h-1.5 group-hover/bar:h-2 transition-all rounded-full overflow-hidden relative"
                  style={{ backgroundColor: 'rgba(255,255,255,0.16)' }}
                >
                  {bufferedSegments.map((seg, idx) => (
                    <div
                      key={idx}
                      data-buffer-segment="true"
                      className="absolute inset-y-0 transition-[width] duration-150 ease-out pointer-events-none"
                      style={{
                        left: `${seg.leftPct}%`,
                        width: `${seg.widthPct}%`,
                        backgroundColor: 'rgba(255,255,255,0.45)',
                      }}
                    />
                  ))}
                  <div
                    className="absolute inset-y-0 left-0 rounded-full"
                    style={{
                      width: `${progressPct}%`,
                      backgroundColor: '#a855f7',
                    }}
                  />
                </div>

                {/* Position indicator knob */}
                <div
                  style={{ left: `${progressPct}%`, backgroundColor: '#a855f7' }}
                  className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full ring-2 ring-white shadow-[0_0_10px_rgba(168,85,247,0.85)] transition-transform duration-100 ${
                    isSeeking ? 'scale-125' : 'scale-100 sm:scale-90 sm:group-hover/bar:scale-110'
                  }`}
                />
              </div>

              {/* Control buttons row */}
              <div className="mt-1 flex items-center justify-between gap-1 sm:gap-2">
                <div className="flex items-center gap-1 sm:gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={togglePlayPause}
                    aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
                    className="w-8 h-8 sm:w-9 sm:h-9 flex items-center justify-center rounded-lg sm:rounded-xl text-white hover:bg-white/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer shrink-0"
                  >
                    {isPlaying ? (
                      <Pause className="w-4 h-4 sm:w-5 sm:h-5 fill-current" />
                    ) : (
                      <Play className="w-4 h-4 sm:w-5 sm:h-5 fill-current" />
                    )}
                  </button>

                  {/* Mute + Volume slider (available on mobile and desktop) */}
                  <div className="flex items-center gap-0.5 sm:gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={toggleMute}
                      aria-label={isMuted ? 'Ativar som' : 'Silenciar'}
                      className="w-8 h-8 sm:w-9 sm:h-9 flex items-center justify-center rounded-lg sm:rounded-xl text-slate-200 hover:text-white hover:bg-white/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer shrink-0"
                    >
                      {isMuted || volume === 0 ? (
                        <VolumeX className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                      ) : (
                        <Volume2 className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                      )}
                    </button>
                    <input
                      type="range"
                      aria-label="Volume"
                      min={0}
                      max={1}
                      step={0.05}
                      value={isMuted ? 0 : volume}
                      onPointerDown={() => {
                        setIsAdjustingVolume(true);
                        reportActivity();
                      }}
                      onPointerUp={() => setIsAdjustingVolume(false)}
                      onPointerCancel={() => setIsAdjustingVolume(false)}
                      onBlur={() => setIsAdjustingVolume(false)}
                      onChange={(e) => changeVolume(Number(e.target.value))}
                      className="w-10 sm:w-16 md:w-20 h-1.5 accent-[#a855f7] cursor-pointer touch-none"
                    />
                  </div>

                  {/* Timecode */}
                  <div className="ml-0.5 sm:ml-1 text-[10px] sm:text-xs font-mono tabular-nums text-slate-200 whitespace-nowrap truncate">
                    {formatTime(displayedTime)}{' '}
                    <span className="text-slate-400">/ {formatTime(duration)}</span>
                  </div>
                </div>

                {/* Right controls: Settings (Quality + Speed) + Fullscreen */}
                <div className="flex items-center gap-1 relative shrink-0">
                  <div className="relative" data-settings-control>
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsMenuOpen((prev) => {
                          const next = !prev;
                          if (next) setSettingsSubmenu('main');
                          return next;
                        });
                      }}
                      aria-label="Configurações de reprodução"
                      aria-expanded={settingsMenuOpen}
                      className={`w-8 h-8 sm:w-9 sm:h-9 flex items-center justify-center rounded-lg sm:rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer shrink-0 ${
                        settingsMenuOpen
                          ? 'bg-[#a855f7]/30 text-white border border-[#a855f7]/60'
                          : 'text-slate-200 hover:text-white hover:bg-white/10 border border-transparent'
                      }`}
                    >
                      <Settings className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                    </button>

                    {settingsMenuOpen && settingsSubmenu !== 'speed' && (
                      <div
                        role="menu"
                        aria-label="Configurações"
                        className="absolute right-0 bottom-full mb-1.5 bg-[#11151E]/95 backdrop-blur-md border border-white/15 rounded-xl shadow-2xl overflow-y-auto z-40 p-1.5 min-w-[150px] sm:min-w-[170px] max-h-[220px] sm:max-h-[250px] space-y-0.5 text-xs"
                      >
                        {settingsSubmenu === 'main' && (
                          <div className="space-y-0.5">
                            {showQualitySelector && (
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => setSettingsSubmenu('quality')}
                                className="w-full text-left px-2.5 py-2 rounded-lg text-slate-200 hover:bg-white/10 hover:text-white transition-colors cursor-pointer flex items-center justify-between group"
                              >
                                <span className="font-medium">Qualidade</span>
                                <div className="flex items-center gap-1.5 text-slate-400 group-hover:text-white font-mono text-[11px]">
                                  <span>{selectedQualityEntry?.label ?? ''}</span>
                                  <ChevronRight className="w-3.5 h-3.5" />
                                </div>
                              </button>
                            )}

                            {hasSubtitles && (
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => setSettingsSubmenu('subtitles')}
                                className="w-full text-left px-2.5 py-2 rounded-lg text-slate-200 hover:bg-white/10 hover:text-white transition-colors cursor-pointer flex items-center justify-between group"
                              >
                                <span className="font-medium">Legendas</span>
                                <div className="flex items-center gap-1.5 text-slate-400 group-hover:text-white text-[11px]">
                                  <span className="truncate max-w-[84px]">{selectedSubtitleLabel}</span>
                                  <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                                </div>
                              </button>
                            )}

                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => setSettingsSubmenu('speed')}
                              className="w-full text-left px-2.5 py-2 rounded-lg text-slate-200 hover:bg-white/10 hover:text-white transition-colors cursor-pointer flex items-center justify-between group"
                            >
                              <span className="font-medium">Velocidade</span>
                              <div className="flex items-center gap-1.5 text-slate-400 group-hover:text-white font-mono text-[11px]">
                                <span>{formattedSpeed}</span>
                                <ChevronRight className="w-3.5 h-3.5" />
                              </div>
                            </button>
                          </div>
                        )}

                        {settingsSubmenu === 'quality' && (
                          <div className="space-y-0.5">
                            <button
                              type="button"
                              onClick={() => setSettingsSubmenu('main')}
                              className="w-full text-left px-2 py-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer flex items-center gap-1.5 text-[11px] font-medium border-b border-white/10 mb-1 pb-1"
                            >
                              <ChevronLeft className="w-3.5 h-3.5" />
                              <span>Qualidade</span>
                            </button>
                            {selectableQualities.map((entry) => {
                              const isSelected = selectedQuality === entry.quality;
                              return (
                                <button
                                  key={entry.quality}
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    selectQuality(entry.quality);
                                    setSettingsSubmenu('main');
                                  }}
                                  className={`w-full text-left px-2.5 py-1 rounded-md font-mono tabular-nums transition-colors cursor-pointer flex items-center justify-between ${
                                    isSelected
                                      ? 'bg-[#a855f7] text-white font-semibold shadow-sm'
                                      : 'text-slate-300 hover:bg-white/10 hover:text-white'
                                  }`}
                                >
                                  <span>{entry.label}</span>
                                  {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {settingsSubmenu === 'subtitles' && hasSubtitles && (
                          <div className="space-y-0.5">
                            <button
                              type="button"
                              onClick={() => setSettingsSubmenu('main')}
                              className="w-full text-left px-2 py-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer flex items-center gap-1.5 text-[11px] font-medium border-b border-white/10 mb-1 pb-1"
                            >
                              <ChevronLeft className="w-3.5 h-3.5" />
                              <span>Legendas</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setSelectedSubtitleId('off');
                                setSettingsSubmenu('main');
                              }}
                              className={`w-full text-left px-2.5 py-1.5 rounded-md transition-colors cursor-pointer flex items-center justify-between ${
                                selectedSubtitleId === 'off'
                                  ? 'bg-[#a855f7] text-white font-semibold shadow-sm'
                                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
                              }`}
                            >
                              <span>Desativadas</span>
                              {selectedSubtitleId === 'off' && <span className="w-1.5 h-1.5 rounded-full bg-white shrink-0" />}
                            </button>
                            {safeSubtitles.map((track) => {
                              const isSelected = selectedSubtitleId === track.id;
                              return (
                                <button
                                  key={track.id}
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setSelectedSubtitleId(track.id);
                                    setSettingsSubmenu('main');
                                  }}
                                  className={`w-full text-left px-2.5 py-1.5 rounded-md transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                                    isSelected
                                      ? 'bg-[#a855f7] text-white font-semibold shadow-sm'
                                      : 'text-slate-300 hover:bg-white/10 hover:text-white'
                                  }`}
                                >
                                  <span className="truncate">{track.label}</span>
                                  {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-white shrink-0" />}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void toggleFullscreen()}
                    aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
                    className="w-8 h-8 sm:w-9 sm:h-9 flex items-center justify-center rounded-lg sm:rounded-xl text-slate-200 hover:text-white hover:bg-white/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer shrink-0"
                  >
                    {isFullscreen ? (
                      <Minimize className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                    ) : (
                      <Maximize className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
                    )}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* FATAL ERROR OVERLAY */}
        {fatalError && (
          <div className="absolute inset-0 z-30 bg-[#0B0E14]/95 flex flex-col items-center justify-center p-6 text-center">
            <AlertCircle className="w-10 h-10 text-rose-400 mb-3" />
            <h3 className="text-base font-semibold text-white">
              {fatalErrorKind === 'iframe'
                ? 'Player do provedor não carregou'
                : 'Fonte indisponível'}
            </h3>
            <p className="mt-1.5 text-sm text-slate-400 max-w-md">{fatalError}</p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={fatalErrorKind === 'iframe' ? reloadIframeSource : retryPlayback}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-rose-600 hover:bg-rose-500 text-white transition-colors cursor-pointer"
              >
                {fatalErrorKind === 'iframe' ? 'Recarregar fonte' : 'Tentar novamente'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Transient failover or adapter notice */}
      {statusNotice && !fatalError && (
        <p className="text-xs text-amber-300/90" role="status">
          {statusNotice}
        </p>
      )}
    </div>
  );
}

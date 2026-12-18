import videojs from 'video.js';
import 'video.js/dist/video-js.css';
import {
  AlertCircle,
  Film,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  canUseDirectMaximaimgFallback,
  canUseProxyFallback,
  classifyHlsError,
  createHlsMasterPlaylistBlobUrl,
  createHlsRecoveryController,
  resolveLatencywriterDirectRequestUrl,
  sanitizeUrlForConsole,
  buildHlsMasterPlaylistContent,
  type PlaybackStrategy,
} from '@/lib/hls-playback';
import {
  classifyPlaybackSourceCategory,
  createPlaybackDiagnosticsCollector,
  mapHlsErrorToDiagnostic,
  type PlaybackDeliveryMode,
  type PlaybackDiagnosticEvent,
} from '@/lib/playback-diagnostics';
import { isOpeningSkipVisible } from '@/lib/opening-skip';
import { resolvePlayerPosterUrl } from '@/lib/image-optimization';
import type { PlayableSource } from '@/lib/types';
import {
  areBufferedSegmentsEqual,
  extractBufferedSegments,
  isTimeInBufferedRanges,
  type BufferedSegmentPercent,
} from '@/lib/buffer-indicator';
import {
  buildIframeSrcWithFreshTime,
  getIframeElementProps,
  getNextFallbackSourceIndex,
  isDirectMediaUrl,
  isLatencywriterUplinkUrl,
} from '@/lib/video-sources';
import { AudioDiagnosticPanel } from '@/components/AudioDiagnosticPanel';

interface EpisodePlayerProps {
  title: string;
  posterUrl: string;
  sources: PlayableSource[];
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2] as const;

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
  title,
  posterUrl,
  sources,
  openingStartSeconds = null,
  openingEndSeconds = null,
}: EpisodePlayerProps) {
  const prefersReducedMotion = useReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const videoJsPlayerRef = useRef<any>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const scrubberRef = useRef<HTMLDivElement>(null);
  const hlsInstanceRef = useRef<any>(null);
  const hlsRecoveryCleanupRef = useRef<(() => void) | null>(null);
  const diagPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeMasterBlobUrlRef = useRef<string | null>(null);
  const diagnosticsCollectorRef = useRef<ReturnType<typeof createPlaybackDiagnosticsCollector> | null>(
    null
  );
  const playClickedAtRef = useRef<number | null>(null);
  const sourceLoadStartedAtRef = useRef<number | null>(null);
  const hasInitialLoadRecordedRef = useRef(false);
  const hasPlaybackStartedRef = useRef(false);
  const hasCompletedRunRef = useRef(false);
  const isBufferingRef = useRef(false);
  const seekStartTimeRef = useRef<number | null>(null);
  const seekFragLoadTimeRef = useRef<number | null>(null);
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
  const iframeLoadTimerRef = useRef<number | null>(null);

  const [iframeReloadKey, setIframeReloadKey] = useState(0);
  const [iframeLoaded, setIframeLoaded] = useState(false);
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
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);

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
  const activeSource = sources[safeActiveIndex] ?? null;
  const activeSourceRef = useRef(activeSource);
  activeSourceRef.current = activeSource;

  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;

  const speedMenuOpenRef = useRef(speedMenuOpen);
  speedMenuOpenRef.current = speedMenuOpen;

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
    if (diagPollTimerRef.current !== null) {
      clearInterval(diagPollTimerRef.current);
      diagPollTimerRef.current = null;
    }
    if (typeof window !== 'undefined' && (window as any).__hls === hlsInstanceRef.current) {
      (window as any).__hls = null;
    }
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
      speedMenuOpenRef.current ||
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
        !speedMenuOpenRef.current &&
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
    if (iframeLoadTimerRef.current !== null) {
      window.clearTimeout(iframeLoadTimerRef.current);
      iframeLoadTimerRef.current = null;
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

  useEffect(() => {
    isMountedRef.current = true;
    const handlePageHide = () => {
      try {
        diagnosticsCollectorRef.current?.flush();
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
    const url = resolvedRuntime?.url ?? activeSource?.playUrl ?? activeSource?.resolvedUrl;
    if (!url) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const origin = parsed.origin;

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
  }, [resolvedRuntime?.url, activeSource?.playUrl, activeSource?.resolvedUrl]);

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
          preload: 'metadata',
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
            !speedMenuOpenRef.current &&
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
      speedMenuOpen ||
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
    speedMenuOpen,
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

  // Close speed menu when clicking outside
  useEffect(() => {
    if (!speedMenuOpen) return;
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-speed-control]')) {
        setSpeedMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleClickOutside);
    return () => {
      document.removeEventListener('pointerdown', handleClickOutside);
    };
  }, [speedMenuOpen]);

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
    setCurrentTime(0);
    setDuration(0);
    setBufferedSegments([]);
    setIsPlaying(false);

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
        clearIframeLoadTimer();
        if (!cancelled) {
          const freshUrl = buildIframeSrcWithFreshTime(source.playUrl);
          setIframeLoaded(false);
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
        try {
          const res = await fetch(
            `/api/resolve-bunny?url=${encodeURIComponent(targetBunnyUrl)}`
          );
          const payload = (await res.json()) as {
            ok: boolean;
            hlsUrl?: string;
            embedUrl: string;
            reason?: string;
          };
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
            setResolvedRuntime({
              slot: source.slot,
              mode: 'iframe',
              url: payload.embedUrl || source.fallbackIframeUrl || source.playUrl,
              strategy: 'iframe',
            });
            setIsLoadingSource(false);
          }
        } catch {
          if (cancelled) return;
          if (source.fallbackIframeUrl) {
            setResolvedRuntime({
              slot: source.slot,
              mode: 'iframe',
              url: source.fallbackIframeUrl,
              strategy: 'iframe',
            });
            setIsLoadingSource(false);
          } else {
            triggerFailover(source.slot, 'Falha ao resolver fonte Bunny Stream.');
          }
        }
        return;
      }

      if (source.kind === 'hls') {
        if (!cancelled) {
          setResolvedRuntime({
            slot: source.slot,
            mode: 'hls',
            url: source.playUrl,
            audioUrl: source.audioUrl ?? null,
            strategy: source.needsProxy ? 'proxy' : 'direct',
          });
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
  }, [hasStarted, activeSource, iframeReloadKey, clearIframeLoadTimer, triggerFailover]);

  // Timeout de 12s para detectar falha de carregamento do iframe do provedor
  useEffect(() => {
    clearIframeLoadTimer();
    if (
      !hasStarted ||
      !resolvedRuntime ||
      resolvedRuntime.mode !== 'iframe' ||
      fatalError ||
      iframeLoaded
    ) {
      return;
    }

    const targetSlot = resolvedRuntime.slot;
    iframeLoadTimerRef.current = window.setTimeout(() => {
      iframeLoadTimerRef.current = null;
      if (!isMountedRef.current) return;
      setIsLoadingSource(false);
      emitDiagnosticRef.current({
        type: 'timeout',
        slot: targetSlot as 1 | 2 | 3 | 4 | 5,
        source: activeSourceRef.current,
        strategy: 'iframe',
        errorCode: 'iframe_timeout',
        durationMs: 12000,
      });
      triggerFailoverRef.current(
        targetSlot,
        'Player do provedor não carregou.',
        'iframe'
      );
    }, 12000);

    return () => {
      clearIframeLoadTimer();
    };
  }, [hasStarted, resolvedRuntime, iframeLoaded, fatalError, clearIframeLoadTimer]);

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
      if (video.getAttribute('src') !== resolvedRuntime.url) {
        video.src = resolvedRuntime.url;
        video.load();
      }
      setIsLoadingSource(false);
      void startPlayback();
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
        const HlsModule = await import('hls.js');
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
        const sourceAudioPresent = Boolean(activeSourceRef.current?.audioUrl);
        const resolvedAudioPresent = Boolean(audioPlaylistUrl);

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

        const loadArgIsBlob = finalMasterUrl.startsWith('blob:');
        const loadArgMatchesMaster = Boolean(audioPlaylistUrl ? loadArgIsBlob : !loadArgIsBlob);

        if (typeof window !== 'undefined') {
          (window as any).__hikariPhase0Audit = {
            ...(window as any).__hikariPhase0Audit,
            sourceAudioUrlPresent: sourceAudioPresent,
            resolvedAudioUrlPresent: resolvedAudioPresent,
            masterManifestStartsWithExtm3u: masterContent ? masterContent.startsWith('#EXTM3U') : false,
            masterManifestContainsAudio: masterContent ? masterContent.includes('#EXT-X-MEDIA:TYPE=AUDIO') : false,
            loadSourceArgumentType: typeof finalMasterUrl,
            loadSourceArgumentIsBlob: loadArgIsBlob,
            loadSourceArgumentMatchesGeneratedMaster: loadArgMatchesMaster,
            audioTracksCount: 0,
          };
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

          const hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            backBufferLength: 30,
            maxBufferLength: 15,
            maxMaxBufferLength: 40,
            maxBufferSize: 25 * 1000 * 1000,
            maxBufferHole: 0.5,
            maxFragLookUpTolerance: 0.4,
            startFragPrefetch: true,
            fragLoadingTimeOut: 10000,
            manifestLoadingTimeOut: 8000,
            levelLoadingTimeOut: 8000,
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

          const hlsInstanceId = `hls_${Math.random().toString(36).slice(2, 8)}`;
          (hls as any).__instanceId = hlsInstanceId;
          let loadSourceCallsCount = 0;
          const loadSourceHistory: any[] = [];
          const originalLoadSource = hls.loadSource.bind(hls);
          hls.loadSource = (url: string) => {
            loadSourceCallsCount++;
            const isBlob = url.startsWith('blob:');
            const audioPresent = Boolean(resolvedRuntime?.audioUrl);
            const entry = {
              instanceId: hlsInstanceId,
              callIndex: loadSourceCallsCount,
              arg: sanitizeUrlForConsole(url) ?? url,
              isBlob,
              audioUrlPresent: audioPresent,
              matchesGeneratedMaster: audioPresent ? (isBlob && url === finalMasterUrl) : !isBlob,
              timestamp: new Date().toISOString().split('T')[1].slice(0, 12),
            };
            loadSourceHistory.push(entry);
            console.info(`[HIKARI-LOADSOURCE-PROVE]`, entry);
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.instanceId = hlsInstanceId;
              (window as any).__hikariPhase0Audit.loadSourceCallsCount = loadSourceCallsCount;
              (window as any).__hikariPhase0Audit.loadSourceHistory = loadSourceHistory;
              (window as any).__hikariPhase0Audit.lastLoadSourceArg = sanitizeUrlForConsole(url);
            }
            originalLoadSource(url);
          };

          // Phase 0: Mandatory Manifest & Audio Audit Instrumentation
          const rawMasterContent = audioPlaylistUrl
            ? masterContent ||
              buildHlsMasterPlaylistContent(videoPlaylistUrl, audioPlaylistUrl, blobBaseOrigin)
            : videoPlaylistUrl;
          const sanitizedMasterContent = rawMasterContent.replace(/([?&](token|sig|key|auth|secure)=)[^&]+/gi, '$1[scrubbed]');

          if (typeof window !== 'undefined') {
            (window as any).__hikariPhase0Audit = {
              ...(window as any).__hikariPhase0Audit,
              audioUrlPresent: Boolean(audioPlaylistUrl),
              masterManifestGenerated: Boolean(audioPlaylistUrl && finalMasterUrl.startsWith('blob:')),
              masterManifestHasAudioGroup: Boolean(sanitizedMasterContent.includes('#EXT-X-MEDIA') && sanitizedMasterContent.includes('AUDIO="audio"')),
              loadSourceUsesBlob: finalMasterUrl.startsWith('blob:'),
              audioTracksCount: hls.audioTracks?.length ?? 0,
              audioTrackIndex: hls.audioTrack ?? -1,
              audioPlaylistLoading: 0,
              audioPlaylistLoaded: 0,
              audioFragmentLoading: 0,
              audioFragmentLoaded: 0,
              masterContent: sanitizedMasterContent,
              masterPlaylistUrl: sanitizeUrlForConsole(finalMasterUrl),
              events: [],
            };
          }

          const pushAuditEvt = (category: string, message: string, data?: any) => {
            const entry = { timestamp: new Date().toISOString().split('T')[1].slice(0, 12), category, message, data };
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit?.events) {
              (window as any).__hikariPhase0Audit.events.push(entry);
            }
          };

          if (audioPlaylistUrl) {
            console.info('[HIKARI-PHASE0] Master Playlist Generated:', {
              masterPlaylistUrl: sanitizeUrlForConsole(finalMasterUrl),
              masterContentSanitized: sanitizedMasterContent,
            });
            pushAuditEvt('master', 'Master Playlist Generated', { masterPlaylistUrl: sanitizeUrlForConsole(finalMasterUrl) });
          }

          hls.on(Hls.Events.MANIFEST_LOADING, (_e: any, d: any) => {
            const url = sanitizeUrlForConsole(d?.url);
            console.info('[HIKARI-PHASE0] MANIFEST_LOADING', { instanceId: hlsInstanceId, url });
            pushAuditEvt('manifest', `MANIFEST_LOADING [${hlsInstanceId}]: ${url}`, { instanceId: hlsInstanceId, url });
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.manifestLoadingInstanceId = hlsInstanceId;
              (window as any).__hikariPhase0Audit.manifestLoadingUrl = url;
              (window as any).__hikariPhase0Audit.sameInstanceLoadedBlob = hlsInstanceId === (window as any).__hikariPhase0Audit.instanceId && (d?.url?.startsWith('blob:') || finalMasterUrl.startsWith('blob:'));
            }
          });

          hls.on(Hls.Events.MANIFEST_LOADED, (_e: any, d: any) => {
            const net = d?.networkDetails;
            const status = net?.status ?? 200;
            const respUrl = sanitizeUrlForConsole(net?.responseURL || d?.url);
            console.info('[HIKARI-PHASE0] MANIFEST_LOADED', { url: respUrl, status });
            pushAuditEvt('manifest', `MANIFEST_LOADED: Status=${status}, URL=${respUrl}`, { status, responseURL: respUrl });
          });

          hls.on(Hls.Events.MANIFEST_PARSED, (_e: any, d: any) => {
            const firstLevel = d?.levels?.[0];
            const firstLevelAttrs = firstLevel?.attrs;
            const audioTracks = hls.audioTracks;
            const effectiveAudioTracksCount =
              d?.audioTracks?.length || audioTracks?.length || 0;
            const parsedInfo = {
              levelsCount: d?.levels?.length,
              eventAudioTracksCount: d?.audioTracks?.length ?? 0,
              eventAudioTracks: (d?.audioTracks || []).map((t: any) => ({ name: t.name, groupId: t.groupId })),
              levelAudioTracksCount: (hls.levels?.[0] as any)?.audioTracks?.length ?? 0,
              sameInstance: hls === hlsInstanceRef.current,
              parsedCount: ((window as any).__parsedCount = ((window as any).__parsedCount || 0) + 1),
              manifestLoadingCount: ((window as any).__mlCount = ((window as any).__mlCount || 0) + 1),
              audioGroupId: firstLevelAttrs?.AUDIO,
              audioTracksCount: effectiveAudioTracksCount,
              audioTrackIndex: hls.audioTrack,
            };
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.audioTracksCount = effectiveAudioTracksCount;
              (window as any).__hikariPhase0Audit.audioTrackIndex = hls.audioTrack;
            }
            console.info('[HIKARI-PHASE0] MANIFEST_PARSED', parsedInfo);
            pushAuditEvt('manifest', `MANIFEST_PARSED: Levels=${d?.levels?.length}, AudioTracks=${effectiveAudioTracksCount}, ActiveTrack=${hls.audioTrack}`, parsedInfo);
          });

          hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e: any, d: any) => {
            const sourceTracks = hls.audioTracks?.length ? hls.audioTracks : (d?.audioTracks ?? []);
            const tracks = sourceTracks.map((t: any) => ({ name: t.name, url: sanitizeUrlForConsole(t.url), groupId: t.audioGroupId || t.groupId }));
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.audioTracksCount = tracks.length;
              (window as any).__hikariPhase0Audit.audioTrackIndex = hls.audioTrack;
            }
            console.info('[HIKARI-PHASE0] AUDIO_TRACKS_UPDATED', { tracks });
            pushAuditEvt('event', `AUDIO_TRACKS_UPDATED: Total=${tracks?.length}`, { tracks });
          });

          const audioTrackLoadingEvent = Hls.Events.AUDIO_TRACK_LOADING || 'audioTrackLoading';
          const audioTrackLoadedEvent = Hls.Events.AUDIO_TRACK_LOADED || 'audioTrackLoaded';

          hls.on(audioTrackLoadingEvent, (_e: any, d: any) => {
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.audioPlaylistLoading = ((window as any).__hikariPhase0Audit.audioPlaylistLoading || 0) + 1;
            }
            const url = sanitizeUrlForConsole(d?.url);
            console.info('[HIKARI-PHASE0] AUDIO_TRACK_LOADING', { id: d?.id, url });
            pushAuditEvt('event', `AUDIO_TRACK_LOADING [ID=${d?.id}]: ${url}`);
          });

          hls.on(audioTrackLoadedEvent, (_e: any, d: any) => {
            if (typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.audioPlaylistLoaded = ((window as any).__hikariPhase0Audit.audioPlaylistLoaded || 0) + 1;
              if (hls.audioTracks) {
                (window as any).__hikariPhase0Audit.audioTracksCount = hls.audioTracks.length;
              }
              (window as any).__hikariPhase0Audit.audioTrackIndex = hls.audioTrack;
            }
            const net = d?.networkDetails;
            const status = net?.status ?? 200;
            const respUrl = sanitizeUrlForConsole(net?.responseURL || d?.url);
            console.info('[HIKARI-PHASE0] AUDIO_TRACK_LOADED', { id: d?.id, status, responseURL: respUrl });
            pushAuditEvt('event', `AUDIO_TRACK_LOADED [ID=${d?.id}]: Status=${status}, URL=${respUrl}`, { status, responseURL: respUrl });
          });

          hls.on(Hls.Events.ERROR, (_e: any, d: any) => {
            const net = d?.networkDetails;
            const errInfo = {
              type: d?.type,
              details: d?.details,
              fatal: d?.fatal,
              url: sanitizeUrlForConsole(d?.url || d?.frag?.url),
              status: net?.status ?? null,
            };
            console.warn('[HIKARI-PHASE0] ERROR', errInfo);
            pushAuditEvt('error', `HLS ERROR [${d?.type}]: ${d?.details} (Fatal=${d?.fatal})`, errInfo);

            if (d?.details?.toLowerCase().includes('audiotrack') || d?.details?.toLowerCase().includes('audio')) {
              console.warn('[HIKARI-PHASE0] AUDIO_TRACK_ERROR', errInfo);
              pushAuditEvt('error', `AUDIO_TRACK_ERROR: ${d?.details}`, errInfo);
            }
          });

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

          // Expose hls instance on window.__hls for development debugging
          if (typeof window !== 'undefined') {
            (window as any).__hls = hls;
          }

          const sanitizeDiagUrl = (raw: string | undefined | null) => {
            if (!raw) return '';
            try {
              const u = new URL(raw, 'http://localhost');
              if (u.protocol === 'blob:') {
                return `blob:${u.pathname}`;
              }
              if (u.protocol === 'data:') {
                return 'data:[omitted]';
              }
              return `${u.origin}${u.pathname}? [sanitized]`;
            } catch {
              return raw.replace(/[?#].*$/, '? [sanitized]');
            }
          };

          const probePayload = (payload: any, fType: string) => {
            if (!payload) return 'No payload';
            try {
              const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
              const total = bytes.byteLength || bytes.length;
              const sample = bytes.subarray(0, Math.min(32, total));
              const hex = Array.from(sample).map(b => b.toString(16).padStart(2, '0')).join(' ');
              let cls = 'Unknown';
              if (bytes[0] === 0x47) cls = 'MPEG-TS';
              else if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) cls = 'ID3';
              else if (bytes[0] === 0xFF && (bytes[1] & 0xF0) === 0xF0) cls = 'AAC ADTS';
              else {
                const txt = Array.from(bytes.subarray(0, Math.min(128, total))).map(b => String.fromCharCode(b)).join('');
                const boxes = [];
                if (txt.includes('ftyp')) boxes.push('ftyp');
                if (txt.includes('styp')) boxes.push('styp');
                if (txt.includes('moof')) boxes.push('moof');
                if (txt.includes('moov')) boxes.push('moov');
                if (txt.includes('mdat')) boxes.push('mdat');
                if (boxes.length > 0) cls = `fMP4 (${boxes.join(', ')})`;
              }
              return `Type: ${fType}, Size: ${total} bytes, Class: ${cls}, Hex(32): [${hex}]`;
            } catch (err) {
              return `Probe error: ${err}`;
            }
          };

          hls.on(Hls.Events.MANIFEST_PARSED, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] MANIFEST_PARSED', {
              levels: d?.levels?.length,
              audioTracks: hls.audioTracks?.map((t: any, idx: number) => ({ index: idx, name: t.name, url: sanitizeDiagUrl(t.url), default: t.default })),
              selectedAudioTrack: hls.audioTrack,
              masterUrl: sanitizeDiagUrl(finalMasterUrl),
              audioPlaylistUrl: sanitizeDiagUrl(audioPlaylistUrl),
            });
          });

          hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] AUDIO_TRACKS_UPDATED', {
              tracks: hls.audioTracks?.map((t: any, idx: number) => ({ index: idx, name: t.name, url: sanitizeDiagUrl(t.url) })),
            });
          });

          hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] AUDIO_TRACK_SWITCHED', {
              id: d?.id,
              index: d?.index,
              selectedAudioTrack: hls.audioTrack,
            });
          });

          hls.on(Hls.Events.LEVEL_LOADED, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] LEVEL_LOADED', {
              level: d?.level,
              details: {
                url: sanitizeDiagUrl(d?.details?.url),
                totalduration: d?.details?.totalduration,
                fragments: d?.details?.fragments?.length,
                audioCodec: d?.details?.audioCodec,
                videoCodec: d?.details?.videoCodec,
              },
            });
          });

          hls.on(Hls.Events.FRAG_LOADING, (_e: any, d: any) => {
            if (cancelled) return;
            if (d?.frag?.type === 'audio' && typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.audioFragmentLoading = ((window as any).__hikariPhase0Audit.audioFragmentLoading || 0) + 1;
            }
            const u = d?.frag?.url;
            let hostPath = '';
            try {
              const parsed = new URL(u);
              hostPath = `${parsed.host}${parsed.pathname}`;
            } catch {
              hostPath = u;
            }
            console.info('[HIKARI-AUDIO-DIAG] FRAG_LOADING', {
              type: d?.frag?.type,
              sn: d?.frag?.sn,
              url: sanitizeDiagUrl(u),
              hostPath,
            });
          });

          hls.on(Hls.Events.FRAG_LOADED, (_e: any, d: any) => {
            if (cancelled) return;
            if (d?.frag?.type === 'audio' && typeof window !== 'undefined' && (window as any).__hikariPhase0Audit) {
              (window as any).__hikariPhase0Audit.audioFragmentLoaded = ((window as any).__hikariPhase0Audit.audioFragmentLoaded || 0) + 1;
            }
            const payload = d?.payload;
            const probeStr = probePayload(payload, d?.frag?.type ?? 'unknown');
            console.info('[HIKARI-AUDIO-DIAG] FRAG_LOADED', {
              type: d?.frag?.type,
              sn: d?.frag?.sn,
              stats: d?.stats,
              probe: probeStr,
            });
          });

          hls.on(Hls.Events.FRAG_PARSING_INIT_SEGMENT, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] FRAG_PARSING_INIT_SEGMENT', {
              tracks: d?.tracks,
            });
          });

          hls.on(Hls.Events.FRAG_PARSING_USERDATA, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] FRAG_PARSING_USERDATA', {
              samples: d?.samples?.length,
            });
          });

          hls.on(Hls.Events.BUFFER_CREATED, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] BUFFER_CREATED', {
              tracks: d?.tracks,
            });
          });

          hls.on(Hls.Events.BUFFER_APPENDING, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] BUFFER_APPENDING', {
              type: d?.type,
              byteLength: d?.data?.byteLength || d?.data?.length,
            });
          });

          hls.on(Hls.Events.BUFFER_APPENDED, (_e: any, d: any) => {
            if (cancelled) return;
            console.info('[HIKARI-AUDIO-DIAG] BUFFER_APPENDED', {
              type: d?.type,
            });
          });

          hls.on(Hls.Events.ERROR, (_e: any, d: any) => {
            if (cancelled) return;
            console.warn('[HIKARI-AUDIO-DIAG] ERROR', {
              type: d?.type,
              details: d?.details,
              fatal: d?.fatal,
              url: sanitizeDiagUrl(d?.url || d?.frag?.url),
              reason: d?.reason,
              error: d?.error?.message,
            });
          });

          // State polling timer for 15s
          let diagPollCount = 0;
          diagPollTimerRef.current = setInterval(() => {
            diagPollCount++;
            if (diagPollCount > 15 || !videoRef.current) {
              if (diagPollTimerRef.current) {
                clearInterval(diagPollTimerRef.current);
                diagPollTimerRef.current = null;
              }
              return;
            }
            const v = videoRef.current;
            const decodedBytes = 'webkitAudioDecodedByteCount' in v ? (v as any).webkitAudioDecodedByteCount : 'not available';
            console.info('[HIKARI-AUDIO-DIAG] [POLL]', {
              elapsedSeconds: diagPollCount,
              webkitAudioDecodedByteCount: decodedBytes,
              muted: v.muted,
              volume: v.volume,
              defaultMuted: v.defaultMuted,
              readyState: v.readyState,
              currentTime: v.currentTime,
              paused: v.paused,
              error: v.error ? { code: v.error.code, message: v.error.message } : null,
            });
          }, 1000);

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
              setStatusNotice('Tentando reprodução via proxy do servidor...');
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
          hlsRecoveryCleanupRef.current = recoveryController.dispose;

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
            setIsLoadingSource(false);
            if (resolvedRuntime.strategy === 'direct') {
              setStatusNotice(null);
            }
            void startPlayback();
          });

          hls.on(Hls.Events.FRAG_LOADED, () => {
            if (cancelled || !pendingHlsRecoveryRef.current) return;
            const recoveryMode = pendingHlsRecoveryRef.current;
            pendingHlsRecoveryRef.current = null;
            emitDiagnosticRef.current({
              type: 'hls_recovery_succeeded',
              slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
              source: activeSourceRef.current,
              strategy: resolvedRuntime.strategy,
              errorCode: recoveryMode === 'media' ? 'media_recovery' : 'network_recovery',
            });
          });

          hls.on(Hls.Events.FRAG_BUFFERED, () => {
            if (cancelled) return;
            syncBufferedSegmentsRef.current(el);
          });

          hls.on(Hls.Events.FRAG_LOADING, (_event, data) => {
            if (cancelled) return;
            if (seekStartTimeRef.current !== null && seekFragLoadTimeRef.current === null) {
              seekFragLoadTimeRef.current = performance.now();
              const elapsedMs = seekFragLoadTimeRef.current - seekStartTimeRef.current;
              console.info(`[Hikari Player Telemetry] Tempo até iniciar fragmento pós-seek: ${elapsedMs.toFixed(1)}ms (frag: ${data.frag?.start?.toFixed(1)}s)`);
            }
          });

          hls.on(Hls.Events.FRAG_LOADED, () => {
            if (cancelled) return;
            if (seekStartTimeRef.current !== null && seekFragLoadTimeRef.current !== null) {
              const elapsedMs = performance.now() - seekStartTimeRef.current;
              console.info(`[Hikari Player Telemetry] Tempo total até carregar fragmento pós-seek: ${elapsedMs.toFixed(1)}ms`);
            }
          });

          hls.on(Hls.Events.BUFFER_APPENDED, () => {
            if (cancelled) return;
            syncBufferedSegmentsRef.current(el);
          });

          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (cancelled) return;

            const errorInput = {
              type: data.type,
              details: data.details,
              httpCode: data.response?.code,
              url: data.url ?? data.frag?.url ?? data.context?.url ?? resolvedRuntime.url,
            };
            const diagnostic = classifyHlsError(errorInput);

            if (!data.fatal) {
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
              category: diagnostic.category,
              type: diagnostic.type,
              details: diagnostic.details,
              httpCode: diagnostic.httpCode,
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
              setResolvedRuntime({
                slot: source.slot,
                mode: 'iframe',
                url: source.fallbackIframeUrl,
                strategy: 'iframe',
              });
              setIsLoadingSource(false);
              return;
            }

            recoveryController.handleFatalError(errorInput);
          });

          hls.loadSource(finalMasterUrl);
          hls.attachMedia(el);
          return;
        }

        // Native HLS (iOS Safari / macOS Safari)
        if (el.canPlayType('application/vnd.apple.mpegurl')) {
          console.info(
            `[Hikari Player] Usando HLS nativo do navegador (slot=${resolvedRuntime.slot}, estratégia=${resolvedRuntime.strategy}).`
          );
          el.src = finalMasterUrl;
          el.load();
          setIsLoadingSource(false);
          void startPlayback();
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

      seekStartTimeRef.current = performance.now();
      seekFragLoadTimeRef.current = null;

      const alreadyBuffered = isTimeInBufferedRanges(
        video.buffered,
        clamped,
        Number.isFinite(video.duration) ? video.duration : undefined
      );

      const hls = hlsInstanceRef.current;
      if (!alreadyBuffered && hls) {
        if (typeof hls.stopLoad === 'function') {
          try {
            hls.stopLoad();
          } catch {}
        }
        if (typeof hls.nextLoadPosition === 'number') {
          hls.nextLoadPosition = clamped;
        }
      }

      video.currentTime = clamped;
      setCurrentTime(clamped);
      syncBufferedSegments(video);
      reportActivity();

      if (!alreadyBuffered && hls && typeof hls.startLoad === 'function') {
        try {
          hls.startLoad(clamped);
        } catch {
          try {
            hls.startLoad();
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
      void video.play();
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
      setPlaybackRate(rate);
      if (videoRef.current) {
        videoRef.current.playbackRate = rate;
      }
      setSpeedMenuOpen(false);
      reportActivity();
    },
    [reportActivity]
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
  }, [reportActivity, seekFeedback?.key]);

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
    [getScrubTimeFromClientX, reportActivity, scrubTime]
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

      if (speedMenuOpenRef.current) {
        setSpeedMenuOpen(false);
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
    [clearHideControlsTimer, reportActivity]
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

      if (e.key === 'Escape' && speedMenuOpenRef.current) {
        e.preventDefault();
        setSpeedMenuOpen(false);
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
    setIframeLoaded(false);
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
    setIframeLoaded(false);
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
    setIframeLoaded(false);
    setIframeReloadKey((prev) => prev + 1);
    setActiveIndex(0);
    setResolvedRuntime(null);
    setHasStarted(true);
  };

  const displayedTime = scrubTime ?? currentTime;

  const isControlsOverlayVisible =
    controlsVisible || speedMenuOpen || isSeeking || isAdjustingVolume;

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
      {/* Segmented source selector when multiple sources exist (or iframe reload control) */}
      {(sources.length > 1 || (hasStarted && activeSource?.kind === 'iframe')) && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {sources.length > 1 ? (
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
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2.5">
            {hasStarted && activeSource?.kind === 'iframe' && (
              <button
                type="button"
                onClick={reloadIframeSource}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-white/10 bg-[#11151E] hover:bg-white/5 text-xs font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RotateCw className="w-3.5 h-3.5" />
                Recarregar fonte
              </button>
            )}
            {activeSource && (
              <span className="text-xs text-slate-400 font-mono tabular-nums">
                {activeSource.formatLabel}
              </span>
            )}
          </div>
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
                  sourceLoadStartedAtRef.current = now;
                  if (activeSource) {
                    emitDiagnostic({
                      type: 'play_clicked',
                      slot: activeSource.slot,
                      source: activeSource,
                    });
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
        {hasStarted && resolvedRuntime?.mode === 'iframe' && !fatalError && (() => {
          const iframeProps = getIframeElementProps(resolvedRuntime.url);
          return (
            <>
              <iframe
                key={`${resolvedRuntime.slot}-${iframeReloadKey}-${resolvedRuntime.url}`}
                src={resolvedRuntime.url}
                title={title}
                onLoad={() => {
                  clearIframeLoadTimer();
                  setIframeLoaded(true);
                  setIsLoadingSource(false);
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
                  if (!hasPlaybackStartedRef.current) {
                    hasPlaybackStartedRef.current = true;
                    const startAnchor = playClickedAtRef.current ?? sourceLoadStartedAtRef.current;
                    const startupMs =
                      startAnchor !== null ? Math.max(0, now - startAnchor) : null;
                    emitDiagnostic({
                      type: 'playback_started',
                      slot: resolvedRuntime.slot as 1 | 2 | 3 | 4 | 5,
                      source: activeSourceRef.current,
                      strategy: 'iframe',
                      durationMs: startupMs,
                    });
                  }
                }}
                onError={() => {
                  clearIframeLoadTimer();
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
                className="w-full h-full border-0 bg-black"
                allow={iframeProps.allow}
                sandbox={iframeProps.sandbox}
                allowFullScreen
                referrerPolicy={iframeProps.referrerPolicy}
              />
              {!iframeLoaded && isLoadingSource && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-black/35">
                  <div className="w-10 h-10 rounded-full border-2 border-white/25 border-t-[#a855f7] animate-spin" />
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
              preload={resolvedRuntime.mode === 'video' ? 'auto' : 'metadata'}
              onLoadStart={() => setIsLoadingSource(true)}
              onLoadedData={() => syncBufferedSegments()}
              onProgress={() => syncBufferedSegments()}
              onCanPlay={() => {
                setIsLoadingSource(false);
                syncBufferedSegments();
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
              onPlay={() => {
                setIsPlaying(true);
                setIsLoadingSource(false);
                if (
                  hasCompletedRunRef.current &&
                  videoRef.current &&
                  videoRef.current.currentTime < 1
                ) {
                  hasCompletedRunRef.current = false;
                }
                reportActivity();
              }}
              onPlaying={() => {
                setIsPlaying(true);
                setIsLoadingSource(false);
                isBufferingRef.current = false;
                if (seekStartTimeRef.current !== null) {
                  const seekToPlayingMs = performance.now() - seekStartTimeRef.current;
                  console.info(`[Hikari Player Telemetry] Tempo entre seek e playing: ${seekToPlayingMs.toFixed(1)}ms`);
                  seekStartTimeRef.current = null;
                }
                if (!hasPlaybackStartedRef.current) {
                  hasPlaybackStartedRef.current = true;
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
              onPause={() => {
                setIsPlaying(false);
                setControlsVisible(true);
              }}
              onEnded={() => {
                setIsPlaying(false);
                setControlsVisible(true);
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
              onWaiting={() => {
                setIsLoadingSource(true);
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
                syncBufferedSegments(v);
              }}
              onSeeking={() => {
                syncBufferedSegments();
              }}
              onSeeked={() => {
                const v = videoRef.current;
                if (!v) return;
                setCurrentTime(v.currentTime);
                syncBufferedSegments(v);
              }}
              onLoadedMetadata={() => {
                const v = videoRef.current;
                if (!v) return;
                setDuration(Number.isFinite(v.duration) ? v.duration : 0);
                syncBufferedSegments(v);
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
              onError={() => {
                if (activeSource) {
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
                  setStatusNotice('Tentando reprodução via proxy do servidor...');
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
                if (activeSource) {
                  triggerFailover(
                    activeSource.slot,
                    'Não foi possível carregar este vídeo nesta fonte.'
                  );
                }
              }}
              className="w-full h-full object-contain bg-black"
            />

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
                      key={`${idx}-${seg.startSeconds.toFixed(1)}`}
                      data-buffer-segment="true"
                      className="absolute inset-y-0 rounded-full transition-[left,width] duration-150 ease-out pointer-events-none"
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

                {/* Right controls: Speed + Fullscreen */}
                <div className="flex items-center gap-1 relative shrink-0">
                  <div className="relative" data-speed-control>
                    <button
                      type="button"
                      onClick={() => setSpeedMenuOpen((prev) => !prev)}
                      aria-label="Velocidade de reprodução"
                      aria-expanded={speedMenuOpen}
                      className={`px-1.5 sm:px-2 h-7 sm:h-8 rounded-lg text-[11px] sm:text-xs font-mono tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] cursor-pointer whitespace-nowrap shrink-0 flex items-center justify-center ${
                        speedMenuOpen
                          ? 'bg-[#a855f7]/30 text-white border border-[#a855f7]/60'
                          : 'text-slate-200 hover:text-white hover:bg-white/10 border border-transparent'
                      }`}
                    >
                      {playbackRate}x
                    </button>

                    {speedMenuOpen && (
                      <div
                        role="menu"
                        aria-label="Opções de velocidade"
                        className="absolute right-0 bottom-full mb-1.5 bg-[#11151E]/95 backdrop-blur-md border border-white/15 rounded-lg p-1 shadow-2xl min-w-[62px] sm:min-w-[68px] max-h-[140px] sm:max-h-[160px] overflow-y-auto z-40 space-y-0.5"
                      >
                        {SPEED_OPTIONS.map((rate) => {
                          const isSelected = playbackRate === rate;
                          return (
                            <button
                              key={rate}
                              type="button"
                              role="menuitem"
                              onClick={() => changePlaybackRate(rate)}
                              className={`w-full text-center px-1.5 py-1 rounded-md text-[11px] sm:text-xs font-mono tabular-nums transition-colors cursor-pointer ${
                                isSelected
                                  ? 'bg-[#a855f7] text-white font-semibold shadow-sm'
                                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
                              }`}
                            >
                              {rate}x
                            </button>
                          );
                        })}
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

      {/* Temporary Audio Diagnostic Panel for Mobile/Android */}
      <AudioDiagnosticPanel
        hlsInstanceRef={hlsInstanceRef}
        videoRef={videoRef}
        activeSource={activeSource}
        resolvedRuntime={resolvedRuntime}
      />
    </div>
  );
}

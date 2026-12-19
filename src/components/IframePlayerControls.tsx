import { Maximize, Minimize, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import {
  IFRAME_HANDSHAKE_TIMEOUT_MS,
  buildProviderCommandMessage,
  buildProviderInitMessages,
  formatIframeTime,
  hasConfirmedHiddenNativeControls,
  isBrowserFullscreenSupported,
  parseProviderPostMessage,
  type IframeControlCommand,
  type IframeProviderKind,
} from '@/lib/iframe-controls';

export type IframeHandshakeStatus = 'connected' | 'timeout';

export interface IframePlayerControlsProps {
  iframeRef: RefObject<HTMLIFrameElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  embedUrl: string;
  provider: IframeProviderKind;
  expectedOrigin: string | null;
  allowedOrigins: readonly string[];
  iframeLoaded: boolean;
  isFullscreen: boolean;
  /**
   * True only when the provider URL was confirmed to hide native controls
   * after a successful handshake (never forced for Vimeo or generic embeds).
   */
  nativeControlsHiddenConfirmed?: boolean;
  onHandshakeStatusChange?: (status: IframeHandshakeStatus) => void;
  onToggleFullscreen: () => void | Promise<void>;
}

const API_AUTO_HIDE_DELAY_MS = 3000;
const EXTERNAL_AUTO_HIDE_DELAY_MS = 3500;

/**
 * Secondary, isolated visual control overlay for iframe playback ONLY.
 *
 * Design & Same-Origin guarantees:
 * - Never couples to the main HTML5/HLS/Video.js controls.
 * - Never simulates playback state, progress, volume, or timecode.
 * - Custom bottom playback bar renders ONLY when:
 *   1) A real handshake is confirmed via a documented postMessage API, AND
 *   2) The provider has confirmed hidden native controls (YouTube after
 *      verified handshake switched to controls=0).
 * - For Vimeo (where controls=0 cannot be reliably confirmed across plans),
 *   YouTube pre-handshake/fallback, and generic cross-origin iframes, renders
 *   ONLY the non-blocking subtle dark bottom gradient and the real working
 *   external fullscreen button at top-right so native controls are never overlapped.
 */
export function IframePlayerControls({
  iframeRef,
  containerRef,
  embedUrl,
  provider,
  expectedOrigin,
  allowedOrigins,
  iframeLoaded,
  isFullscreen,
  nativeControlsHiddenConfirmed = false,
  onHandshakeStatusChange,
  onToggleFullscreen,
}: IframePlayerControlsProps) {
  const isMountedRef = useRef(true);
  const hideTimerRef = useRef<number | null>(null);
  const handshakeTimeoutRef = useRef<number | null>(null);
  const handshakeNotifiedRef = useRef(false);
  const scrubberRef = useRef<HTMLDivElement>(null);
  const isHoveringBarRef = useRef(false);
  const isFocusedRef = useRef(false);
  const isDraggingRef = useRef(false);

  const allowedOriginsRef = useRef<readonly string[]>(allowedOrigins);
  allowedOriginsRef.current = allowedOrigins;
  const allowedOriginsKey = allowedOrigins.join('|');

  const onHandshakeStatusChangeRef = useRef(onHandshakeStatusChange);
  onHandshakeStatusChangeRef.current = onHandshakeStatusChange;

  const [apiConnected, setApiConnected] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [hasStateUpdate, setHasStateUpdate] = useState(false);
  const [currentTime, setCurrentTime] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [volume, setVolume] = useState<number | null>(null);
  const [isMuted, setIsMuted] = useState<boolean | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [hoverPreview, setHoverPreview] = useState<{ pct: number; time: number } | null>(null);
  const [fullscreenSupported, setFullscreenSupported] = useState(false);

  const canUseCustomBottomBar =
    provider !== 'generic' &&
    apiConnected &&
    hasConfirmedHiddenNativeControls(provider, nativeControlsHiddenConfirmed);
  const canShowPlayPause = canUseCustomBottomBar && hasStateUpdate;
  const canShowVolume = canUseCustomBottomBar && volume !== null;
  const canShowTime =
    canUseCustomBottomBar && currentTime !== null && duration !== null && duration > 0;
  const canShowProgress = canShowTime;

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const clearHandshakeTimeout = useCallback(() => {
    if (handshakeTimeoutRef.current !== null) {
      window.clearTimeout(handshakeTimeoutRef.current);
      handshakeTimeoutRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(
    (delayMs?: number) => {
      clearHideTimer();
      if (isHoveringBarRef.current || isFocusedRef.current || isDraggingRef.current) {
        return;
      }
      // Keep API-mode controls visible while paused or unstarted so the user can easily play/resume
      if (canUseCustomBottomBar && hasStateUpdate && !isPlaying) {
        return;
      }
      const timeout =
        delayMs ?? (canUseCustomBottomBar ? API_AUTO_HIDE_DELAY_MS : EXTERNAL_AUTO_HIDE_DELAY_MS);
      hideTimerRef.current = window.setTimeout(() => {
        if (
          isMountedRef.current &&
          !isHoveringBarRef.current &&
          !isFocusedRef.current &&
          !isDraggingRef.current
        ) {
          setControlsVisible(false);
        }
      }, timeout);
    },
    [clearHideTimer, canUseCustomBottomBar, hasStateUpdate, isPlaying]
  );

  const stopDragging = useCallback(() => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    setIsDragging(false);
    setIsScrubbing(false);
    setScrubTime(null);
    scheduleHide();
  }, [scheduleHide]);

  const beginDragging = useCallback(() => {
    isDraggingRef.current = true;
    setIsDragging(true);
    clearHideTimer();
  }, [clearHideTimer]);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  // Detect real browser fullscreen support once mounted
  useEffect(() => {
    setFullscreenSupported(isBrowserFullscreenSupported(containerRef.current));
  }, [containerRef, embedUrl]);

  // Reset provider telemetry whenever the embed URL or provider changes
  useEffect(() => {
    handshakeNotifiedRef.current = false;
    clearHandshakeTimeout();
    setApiConnected(false);
    setHasStateUpdate(false);
    setIsPlaying(false);
    setCurrentTime(null);
    setDuration(null);
    setVolume(null);
    setIsMuted(null);
    setScrubTime(null);
    setIsScrubbing(false);
    isDraggingRef.current = false;
    setIsDragging(false);
    setHoverPreview(null);
    setControlsVisible(true);
  }, [embedUrl, provider, clearHandshakeTimeout]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearHideTimer();
      clearHandshakeTimeout();
    };
  }, [clearHideTimer, clearHandshakeTimeout]);

  // Guarantee drag state resets even when pointer is released outside slider or window loses focus
  useEffect(() => {
    if (!isDragging) return;
    const handleGlobalRelease = () => {
      stopDragging();
    };
    window.addEventListener('pointerup', handleGlobalRelease);
    window.addEventListener('pointercancel', handleGlobalRelease);
    window.addEventListener('blur', handleGlobalRelease);
    return () => {
      window.removeEventListener('pointerup', handleGlobalRelease);
      window.removeEventListener('pointercancel', handleGlobalRelease);
      window.removeEventListener('blur', handleGlobalRelease);
    };
  }, [isDragging, stopDragging]);

  // Track pointer activity on the shared player container without blocking iframe clicks
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleActivity = () => {
      revealControls();
    };
    const handlePointerLeave = () => {
      if (!isHoveringBarRef.current && !isFocusedRef.current && !isDraggingRef.current) {
        scheduleHide(900);
      }
    };

    container.addEventListener('pointermove', handleActivity, { passive: true });
    container.addEventListener('pointerdown', handleActivity, { passive: true });
    container.addEventListener('pointerleave', handlePointerLeave, { passive: true });
    return () => {
      container.removeEventListener('pointermove', handleActivity);
      container.removeEventListener('pointerdown', handleActivity);
      container.removeEventListener('pointerleave', handlePointerLeave);
    };
  }, [containerRef, revealControls, scheduleHide]);

  // Reveal briefly on fullscreen state transitions or after iframe finishes loading
  useEffect(() => {
    if (iframeLoaded) {
      revealControls();
    }
  }, [iframeLoaded, isFullscreen, revealControls]);

  // Re-evaluate auto-hide when playback state changes in custom bar mode
  useEffect(() => {
    if (canUseCustomBottomBar && hasStateUpdate && !isPlaying) {
      clearHideTimer();
      setControlsVisible(true);
      return;
    }
    scheduleHide();
  }, [canUseCustomBottomBar, hasStateUpdate, isPlaying, clearHideTimer, scheduleHide]);

  // Send documented postMessage init handshake after iframe loads (YouTube / Vimeo only)
  const sendCommand = useCallback(
    (command: IframeControlCommand, value?: number) => {
      if (provider === 'generic' || !expectedOrigin) return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const message = buildProviderCommandMessage(provider, command, value);
      if (!message) return;
      try {
        win.postMessage(message, expectedOrigin);
      } catch {
        // Ignore cross-origin messaging errors
      }
    },
    [provider, expectedOrigin, iframeRef]
  );

  useEffect(() => {
    if (provider === 'generic' || !expectedOrigin || !iframeLoaded) return;

    const sendHandshake = () => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const initMessages = buildProviderInitMessages(provider);
      for (const msg of initMessages) {
        try {
          win.postMessage(msg, expectedOrigin);
        } catch {
          // Ignore cross-origin errors
        }
      }
    };

    sendHandshake();
    // Retry once briefly in case the embedded player script finishes binding slightly after load
    const retryTimer = window.setTimeout(sendHandshake, 600);

    // Handshake watchdog for YouTube: if handshake fails or times out, fall back to native controls
    clearHandshakeTimeout();
    if (provider === 'youtube' && !handshakeNotifiedRef.current) {
      handshakeTimeoutRef.current = window.setTimeout(() => {
        handshakeTimeoutRef.current = null;
        if (isMountedRef.current && !handshakeNotifiedRef.current) {
          onHandshakeStatusChangeRef.current?.('timeout');
        }
      }, IFRAME_HANDSHAKE_TIMEOUT_MS);
    }

    return () => {
      window.clearTimeout(retryTimer);
      clearHandshakeTimeout();
    };
  }, [provider, expectedOrigin, iframeLoaded, embedUrl, iframeRef, clearHandshakeTimeout]);

  // Receive documented postMessage events strictly verified against source & origin.
  // Depends on primitive allowedOriginsKey so parent re-renders never reinstall the listener.
  useEffect(() => {
    if (provider === 'generic' || !allowedOriginsKey) return;

    const handleMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      if (!iframeWindow || event.source !== iframeWindow) return;

      const update = parseProviderPostMessage(
        event.origin,
        event.data,
        provider,
        allowedOriginsRef.current
      );
      if (!update) return;

      if (update.ready) {
        clearHandshakeTimeout();
        setApiConnected(true);
        if (!handshakeNotifiedRef.current) {
          handshakeNotifiedRef.current = true;
          onHandshakeStatusChangeRef.current?.('connected');
        }
      }
      if (typeof update.isPlaying === 'boolean') {
        setHasStateUpdate(true);
        setIsPlaying(update.isPlaying);
      }
      if (typeof update.currentTime === 'number') {
        setCurrentTime(update.currentTime);
      }
      if (typeof update.duration === 'number') {
        setDuration(update.duration);
      }
      if (typeof update.volume === 'number') {
        setVolume(update.volume);
      }
      if (typeof update.isMuted === 'boolean') {
        setIsMuted(update.isMuted);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [provider, allowedOriginsKey, iframeRef, clearHandshakeTimeout]);

  const computeSeekTimeFromPointer = useCallback(
    (clientX: number): { time: number; pct: number } | null => {
      const bar = scrubberRef.current;
      if (!bar || !duration || duration <= 0) return null;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return { time: pct * duration, pct: pct * 100 };
    },
    [duration]
  );

  const handleScrubberPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canShowProgress) return;
    e.stopPropagation();
    const res = computeSeekTimeFromPointer(e.clientX);
    if (!res) return;
    beginDragging();
    setIsScrubbing(true);
    setScrubTime(res.time);
    setHoverPreview(res);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors
    }
  };

  const handleScrubberPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canShowProgress) return;
    const res = computeSeekTimeFromPointer(e.clientX);
    if (!res) return;
    setHoverPreview(res);
    if (isDraggingRef.current) {
      setScrubTime(res.time);
    }
  };

  const finishScrub = (e: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    if (!isDraggingRef.current) return;
    e.stopPropagation();
    const res = computeSeekTimeFromPointer(e.clientX);
    if (commit && res) {
      sendCommand('seek', res.time);
      setCurrentTime(res.time);
    }
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore release errors
    }
    stopDragging();
  };

  const handleTogglePlayPause = () => {
    if (!canShowPlayPause) return;
    sendCommand(isPlaying ? 'pause' : 'play');
    revealControls();
  };

  const handleToggleMute = () => {
    if (!canShowVolume) return;
    const currentlyMuted = Boolean(isMuted) || (volume ?? 0) === 0;
    sendCommand(currentlyMuted ? 'unmute' : 'mute');
    revealControls();
  };

  const handleVolumeChange = (nextVolume: number) => {
    if (!canShowVolume) return;
    const clamped = Math.max(0, Math.min(1, nextVolume));
    sendCommand('setVolume', clamped);
    if (clamped > 0 && isMuted) {
      sendCommand('unmute');
    }
    setVolume(clamped);
    setIsMuted(clamped === 0);
    revealControls();
  };

  const handleBarEnter = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'touch') {
      isHoveringBarRef.current = true;
      clearHideTimer();
      setControlsVisible(true);
    }
  };

  const handleBarLeave = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'touch') {
      isHoveringBarRef.current = false;
      scheduleHide();
    }
  };

  const handleControlFocus = () => {
    isFocusedRef.current = true;
    clearHideTimer();
    setControlsVisible(true);
  };

  const handleControlBlur = () => {
    isFocusedRef.current = false;
    stopDragging();
    scheduleHide();
  };

  const displayedTime = isScrubbing && scrubTime !== null ? scrubTime : (currentTime ?? 0);
  const progressPct =
    duration && duration > 0 ? Math.max(0, Math.min(100, (displayedTime / duration) * 100)) : 0;
  const effectiveVolume = isMuted ? 0 : (volume ?? 1);

  if (!iframeLoaded) {
    return null;
  }

  // External-only mode (generic cross-origin iframe, Vimeo without confirmed hidden
  // native controls, or YouTube while probing/fallback):
  // Never overlap native controls and never show fake media controls.
  if (!canUseCustomBottomBar) {
    return (
      <div
        data-hikari-iframe-controls="external"
        data-provider={provider}
        className="pointer-events-none absolute inset-0 z-20"
      >
        {/* Subtle dark bottom gradient — strictly non-blocking */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 bottom-0 h-16 sm:h-20 bg-gradient-to-t from-black/60 via-black/20 to-transparent transition-opacity duration-300 motion-reduce:transition-none ${
            controlsVisible ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {fullscreenSupported && (
          <div
            onPointerEnter={handleBarEnter}
            onPointerLeave={handleBarLeave}
            onFocus={handleControlFocus}
            onBlur={handleControlBlur}
            className={`absolute top-2.5 right-2.5 sm:top-3.5 sm:right-3.5 transition-all duration-300 motion-reduce:transition-none ${
              controlsVisible
                ? 'opacity-100 translate-y-0 pointer-events-auto'
                : 'opacity-0 -translate-y-1 pointer-events-none'
            }`}
          >
            <button
              type="button"
              onClick={() => {
                void onToggleFullscreen();
                revealControls();
              }}
              aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
              title={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
              className="w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center rounded-full bg-black/45 hover:bg-black/65 active:scale-95 backdrop-blur-md border border-white/15 text-white shadow-[0_4px_18px_rgba(0,0,0,0.4)] transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 cursor-pointer"
            >
              {isFullscreen ? (
                <Minimize className="w-4 h-4 sm:w-[18px] sm:h-[18px] text-white" />
              ) : (
                <Maximize className="w-4 h-4 sm:w-[18px] sm:h-[18px] text-white" />
              )}
            </button>
          </div>
        )}
      </div>
    );
  }

  // API-connected mode with confirmed hidden native controls (YouTube after verified handshake)
  return (
    <div
      data-hikari-iframe-controls="api"
      data-provider={provider}
      className="pointer-events-none absolute inset-0 z-20 flex flex-col justify-end"
    >
      {/* Subtle bottom gradient + minimalist translucent streaming control bar */}
      <div
        onPointerEnter={handleBarEnter}
        onPointerLeave={handleBarLeave}
        onFocus={handleControlFocus}
        onBlur={handleControlBlur}
        className={`w-full bg-gradient-to-t from-black/80 via-black/40 to-transparent px-3 pt-10 pb-2.5 sm:px-5 sm:pt-14 sm:pb-3.5 transition-all duration-300 motion-reduce:transition-none ${
          controlsVisible
            ? 'opacity-100 translate-y-0 pointer-events-auto'
            : 'opacity-0 translate-y-2 pointer-events-none'
        }`}
      >
        {/* Pure white progress bar (only rendered when real time & duration exist) */}
        {canShowProgress && (
          <div
            ref={scrubberRef}
            role="slider"
            aria-label="Progresso do vídeo"
            aria-valuemin={0}
            aria-valuemax={Math.floor(duration ?? 0)}
            aria-valuenow={Math.floor(displayedTime)}
            tabIndex={0}
            onPointerDown={handleScrubberPointerDown}
            onPointerMove={handleScrubberPointerMove}
            onPointerUp={(e) => finishScrub(e, true)}
            onPointerCancel={(e) => finishScrub(e, false)}
            onBlur={stopDragging}
            onPointerLeave={() => {
              if (!isDraggingRef.current) setHoverPreview(null);
            }}
            onKeyDown={(e) => {
              if (!duration) return;
              if (e.key === 'ArrowRight') {
                e.preventDefault();
                const next = Math.min(duration, displayedTime + 10);
                sendCommand('seek', next);
                setCurrentTime(next);
              } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                const next = Math.max(0, displayedTime - 10);
                sendCommand('seek', next);
                setCurrentTime(next);
              }
            }}
            className="relative h-5 flex items-center cursor-pointer group/iframe-bar touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 rounded-full"
          >
            {hoverPreview && (
              <div
                style={{ left: `${hoverPreview.pct}%` }}
                className="hidden sm:block absolute -top-7 -translate-x-1/2 px-2 py-0.5 rounded bg-black/75 backdrop-blur-sm border border-white/15 text-[11px] font-mono tabular-nums text-white pointer-events-none"
              >
                {formatIframeTime(hoverPreview.time)}
              </div>
            )}

            <div className="w-full h-[3px] group-hover/iframe-bar:h-[5px] transition-all duration-150 rounded-full bg-white/25 overflow-hidden relative">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-white"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            <div
              style={{ left: `${progressPct}%` }}
              className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)] transition-transform duration-150 ${
                isScrubbing
                  ? 'scale-125'
                  : 'scale-90 sm:scale-0 sm:group-hover/iframe-bar:scale-100'
              }`}
            />
          </div>
        )}

        {/* Controls row: white minimalist icons */}
        <div className="mt-1 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            {canShowPlayPause && (
              <button
                type="button"
                onClick={handleTogglePlayPause}
                aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
                className="w-9 h-9 flex items-center justify-center rounded-full text-white hover:bg-white/15 active:scale-95 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 cursor-pointer shrink-0"
              >
                {isPlaying ? (
                  <Pause className="w-5 h-5 text-white fill-white" />
                ) : (
                  <Play className="w-5 h-5 text-white fill-white ml-0.5" />
                )}
              </button>
            )}

            {canShowVolume && (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleToggleMute}
                  aria-label={effectiveVolume === 0 ? 'Ativar som' : 'Silenciar'}
                  className="w-9 h-9 flex items-center justify-center rounded-full text-white hover:bg-white/15 active:scale-95 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 cursor-pointer shrink-0"
                >
                  {effectiveVolume === 0 ? (
                    <VolumeX className="w-[18px] h-[18px] text-white" />
                  ) : (
                    <Volume2 className="w-[18px] h-[18px] text-white" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={effectiveVolume}
                  onPointerDown={beginDragging}
                  onPointerUp={stopDragging}
                  onPointerCancel={stopDragging}
                  onBlur={stopDragging}
                  onChange={(e) => handleVolumeChange(Number(e.target.value))}
                  className="w-12 sm:w-20 h-1 accent-white cursor-pointer touch-none"
                />
              </div>
            )}

            {canShowTime && (
              <span className="ml-1 text-[11px] sm:text-xs font-mono tabular-nums text-white/95 whitespace-nowrap truncate">
                {formatIframeTime(displayedTime)}{' '}
                <span className="text-white/60">/ {formatIframeTime(duration ?? 0)}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {fullscreenSupported && (
              <button
                type="button"
                onClick={() => {
                  void onToggleFullscreen();
                  revealControls();
                }}
                aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
                className="w-9 h-9 flex items-center justify-center rounded-full text-white hover:bg-white/15 active:scale-95 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 cursor-pointer shrink-0"
              >
                {isFullscreen ? (
                  <Minimize className="w-[18px] h-[18px] text-white" />
                ) : (
                  <Maximize className="w-[18px] h-[18px] text-white" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

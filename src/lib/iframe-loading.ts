export type IframeLoadStatus = 'loading' | 'stabilizing' | 'loaded' | 'error';

export const MIN_IFRAME_STABILIZATION_DELAY_MS = 500;
export const MAX_IFRAME_STABILIZATION_DELAY_MS = 1000;
export const DEFAULT_IFRAME_STABILIZATION_DELAY_MS = 750;
export const DEFAULT_IFRAME_LOAD_TIMEOUT_MS = 12000;

export function clampIframeStabilizationDelay(delayMs?: number): number {
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs)) {
    return DEFAULT_IFRAME_STABILIZATION_DELAY_MS;
  }
  return Math.min(
    MAX_IFRAME_STABILIZATION_DELAY_MS,
    Math.max(MIN_IFRAME_STABILIZATION_DELAY_MS, Math.round(delayMs))
  );
}

export function normalizeIframeLoadTimeout(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_IFRAME_LOAD_TIMEOUT_MS;
  }
  return Math.round(timeoutMs);
}

export interface IframeLoadingControllerOptions {
  /**
   * Visual stabilization window after the iframe fires `load` (clamped to 500..1000 ms).
   */
  stabilizationDelayMs?: number;
  /**
   * Maximum time to wait for the iframe `load` event before transitioning to `error`.
   */
  timeoutMs?: number;
  onStatusChange: (status: IframeLoadStatus) => void;
  onTimeout?: (durationMs: number) => void;
  onRevealed?: () => void;
}

export interface IframeLoadingController {
  getStatus: () => IframeLoadStatus;
  getUrl: () => string | null;
  isRevealed: () => boolean;
  start: (url: string) => void;
  syncUrl: (url: string | null) => void;
  handleLoad: () => void;
  handleError: () => void;
  reload: () => void;
  reset: () => void;
  dispose: () => void;
}

/**
 * Isolated timer-managed state machine for cross-origin iframe loading:
 *   loading -> (iframe load event) -> stabilizing -> (500..1000ms) -> loaded
 *   loading -> (timeout | error)   -> error
 *
 * Guarantees:
 * - Never accesses cross-origin iframe DOM internals.
 * - Never treats `load` as proof that video playback has started.
 * - Never schedules duplicate timers.
 * - Never emits state updates after `dispose()`.
 */
export function createIframeLoadingController(
  options: IframeLoadingControllerOptions
): IframeLoadingController {
  const stabilizationDelayMs = clampIframeStabilizationDelay(options.stabilizationDelayMs);
  const timeoutMs = normalizeIframeLoadTimeout(options.timeoutMs);

  let status: IframeLoadStatus = 'loading';
  let currentUrl: string | null = null;
  let loadTimer: ReturnType<typeof setTimeout> | null = null;
  let stabilizationTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearLoadTimer = () => {
    if (loadTimer !== null) {
      clearTimeout(loadTimer);
      loadTimer = null;
    }
  };

  const clearStabilizationTimer = () => {
    if (stabilizationTimer !== null) {
      clearTimeout(stabilizationTimer);
      stabilizationTimer = null;
    }
  };

  const clearAllTimers = () => {
    clearLoadTimer();
    clearStabilizationTimer();
  };

  const emitStatus = (next: IframeLoadStatus) => {
    if (disposed) return;
    status = next;
    options.onStatusChange(next);
  };

  const beginLoading = (url: string) => {
    if (disposed) return;
    clearAllTimers();
    currentUrl = url;
    emitStatus('loading');

    loadTimer = setTimeout(() => {
      loadTimer = null;
      if (disposed || status !== 'loading') return;
      clearStabilizationTimer();
      emitStatus('error');
      options.onTimeout?.(timeoutMs);
    }, timeoutMs);
  };

  return {
    getStatus: () => status,
    getUrl: () => currentUrl,
    isRevealed: () => status === 'loaded',

    start(url: string) {
      beginLoading(url);
    },

    syncUrl(url: string | null) {
      if (disposed) return;
      if (!url) {
        clearAllTimers();
        currentUrl = null;
        return;
      }
      if (url === currentUrl) return;
      beginLoading(url);
    },

    handleLoad() {
      if (disposed) return;
      // Ignore duplicate load events after stabilization has already started or completed
      if (status !== 'loading') return;

      clearLoadTimer();
      clearStabilizationTimer();
      emitStatus('stabilizing');

      stabilizationTimer = setTimeout(() => {
        stabilizationTimer = null;
        if (disposed || status !== 'stabilizing') return;
        emitStatus('loaded');
        options.onRevealed?.();
      }, stabilizationDelayMs);
    },

    handleError() {
      if (disposed) return;
      clearAllTimers();
      emitStatus('error');
    },

    reload() {
      if (disposed) return;
      if (!currentUrl) {
        clearAllTimers();
        emitStatus('loading');
        return;
      }
      beginLoading(currentUrl);
    },

    reset() {
      clearAllTimers();
      currentUrl = null;
      if (!disposed) {
        emitStatus('loading');
      }
    },

    dispose() {
      disposed = true;
      clearAllTimers();
    },
  };
}

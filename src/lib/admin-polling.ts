export const ADMIN_POLL_INTERVAL_MS = 4000;
export const ADMIN_POLL_MAX_BACKOFF_MS = 30_000;

export interface AdminPollTaskResult {
  /** True when the request succeeded (resets error backoff). False triggers exponential backoff. */
  ok: boolean;
  /** True when polling reached a terminal state and must stop permanently. */
  done?: boolean;
}

export interface VisibilityAwarePollerOptions {
  /** When true, runs immediately on start (if the tab is visible). */
  immediate?: boolean;
  /** Base polling delay in milliseconds (defaults to 4000ms). */
  intervalMs?: number;
  /** Maximum backoff delay after repeated failures (defaults to 30000ms). */
  maxBackoffMs?: number;
  /** Async task executed on each poll cycle. Receives `isActive()` to guard stale updates after stop. */
  task: (context: { isActive: () => boolean }) => Promise<AdminPollTaskResult>;
  /** Injectable document-like object for deterministic tests. */
  doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> | null;
  /** Injectable timer functions for deterministic tests. */
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface VisibilityAwarePoller {
  start: () => void;
  stop: () => void;
  isRunning: () => boolean;
}

export function computeAdminPollDelayMs(
  consecutiveErrors: number,
  baseMs = ADMIN_POLL_INTERVAL_MS,
  maxMs = ADMIN_POLL_MAX_BACKOFF_MS
): number {
  const safeErrors = Math.max(0, Math.floor(consecutiveErrors));
  if (safeErrors === 0) return baseMs;
  const delay = baseMs * 2 ** safeErrors;
  return Math.min(delay, maxMs);
}

export function createVisibilityAwarePoller(
  options: VisibilityAwarePollerOptions
): VisibilityAwarePoller {
  const intervalMs = options.intervalMs ?? ADMIN_POLL_INTERVAL_MS;
  const maxBackoffMs = options.maxBackoffMs ?? ADMIN_POLL_MAX_BACKOFF_MS;
  const doc =
    options.doc !== undefined
      ? options.doc
      : typeof document !== 'undefined'
        ? document
        : null;
  const setTimer =
    options.setTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimer =
    options.clearTimer ?? ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));

  let active = false;
  let done = false;
  let inFlight = false;
  let consecutiveErrors = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let listenerAttached = false;

  const isHidden = () => Boolean(doc?.hidden);

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const scheduleNext = (delayMs: number) => {
    clearPendingTimer();
    if (!active || done || isHidden()) return;
    timer = setTimer(() => {
      timer = null;
      void runTick();
    }, delayMs);
  };

  const runTick = async () => {
    if (!active || done || inFlight || isHidden()) return;
    inFlight = true;
    let result: AdminPollTaskResult = { ok: false };
    try {
      result = await options.task({ isActive: () => active && !done });
    } catch {
      result = { ok: false };
    } finally {
      inFlight = false;
    }

    if (!active || done) return;

    if (result.done) {
      done = true;
      stop();
      return;
    }

    if (result.ok) {
      consecutiveErrors = 0;
      scheduleNext(intervalMs);
    } else {
      consecutiveErrors += 1;
      scheduleNext(computeAdminPollDelayMs(consecutiveErrors, intervalMs, maxBackoffMs));
    }
  };

  const handleVisibilityChange = () => {
    if (!active || done) return;
    if (isHidden()) {
      clearPendingTimer();
      return;
    }
    if (!inFlight && timer === null) {
      void runTick();
    }
  };

  const start = () => {
    if (active || done) return;
    active = true;
    if (doc && !listenerAttached) {
      doc.addEventListener('visibilitychange', handleVisibilityChange);
      listenerAttached = true;
    }
    if (isHidden()) return;
    if (options.immediate) {
      void runTick();
    } else {
      scheduleNext(intervalMs);
    }
  };

  const stop = () => {
    active = false;
    clearPendingTimer();
    if (doc && listenerAttached) {
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
      listenerAttached = false;
    }
  };

  return {
    start,
    stop,
    isRunning: () => active && !done,
  };
}

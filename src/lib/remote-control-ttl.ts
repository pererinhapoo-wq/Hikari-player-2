import {
  extractRawQueryParam,
  isRemoteControlEndpointUrl,
  parseSourceUrlWithPipes,
} from '@/lib/video-sources';

export const REMOTE_CONTROL_DEFAULT_TTL_SECONDS = 16200; // 4h30
export const REMOTE_CONTROL_MIN_TTL_SECONDS = 3600; // 1h
export const REMOTE_CONTROL_MAX_TTL_SECONDS = 86400; // 24h
export const REMOTE_CONTROL_STALE_RATIO = 0.85;
export const REMOTE_CONTROL_CLOCK_CACHE_MS = 60_000; // 60s
export const REMOTE_CONTROL_TTL_STORAGE_PREFIX = 'hikari:rc_ttl:';

export const EXPIRED_SOURCE_ERROR_MESSAGE = 'Fonte expirada.';
export const CONNECTED_PING_ERROR_MESSAGE = 'URL sem parâmetro file';

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export type RemoteControlExpirationStatus =
  | 'skipped'
  | 'valida'
  | 'stale'
  | 'expirada'
  | 'inconclusivo';

export interface RemoteControlExpirationResult {
  skipped: boolean;
  status: RemoteControlExpirationStatus;
  hostname: string | null;
  ageSeconds: number | null;
  serverNowSeconds: number | null;
  urlTimeSeconds: number | null;
  ttlSeconds: number | null;
  shouldPlay: boolean;
  userMessage: string | null;
}

export interface RemoteControlClockFetchResult {
  status: 'skipped' | 'ok' | 'inconclusivo';
  epochSeconds: number | null;
  fromCache: boolean;
}

export interface RemoteControlConnectedProbeResult {
  skipped: boolean;
  isConnectedPing: boolean;
  isErrno3: boolean;
  isValidMedia200: boolean;
  status: number | null;
  contentType: string | null;
  bodySnippet: string | null;
  userMessage: string | null;
}

const ttlMemoryCache = new Map<string, number>();
const clockMemoryCache = new Map<
  string,
  { epochSeconds: number; fetchedAtMs: number }
>();

function normalizeHostKey(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, '');
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage ?? null;
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

export function getRemoteControlTtlStorageKey(hostname: string): string {
  return `${REMOTE_CONTROL_TTL_STORAGE_PREFIX}${normalizeHostKey(hostname)}`;
}

export function clampRemoteControlTtl(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds)) {
    return REMOTE_CONTROL_DEFAULT_TTL_SECONDS;
  }
  return Math.min(
    REMOTE_CONTROL_MAX_TTL_SECONDS,
    Math.max(REMOTE_CONTROL_MIN_TTL_SECONDS, Math.round(ttlSeconds))
  );
}

export function clearRemoteControlTtlCaches(): void {
  ttlMemoryCache.clear();
  clockMemoryCache.clear();
}

export function getRemoteControlTtlSeconds(
  hostname: string,
  storage: StorageLike | null = getDefaultStorage()
): number {
  const hostKey = normalizeHostKey(hostname);
  if (!hostKey) {
    return REMOTE_CONTROL_DEFAULT_TTL_SECONDS;
  }

  const cached = ttlMemoryCache.get(hostKey);
  if (typeof cached === 'number' && Number.isFinite(cached)) {
    return clampRemoteControlTtl(cached);
  }

  if (storage) {
    try {
      const raw = storage.getItem(getRemoteControlTtlStorageKey(hostKey));
      if (raw !== null && raw.trim() !== '') {
        const parsed = Number(raw.trim());
        if (Number.isFinite(parsed)) {
          const clamped = clampRemoteControlTtl(parsed);
          ttlMemoryCache.set(hostKey, clamped);
          return clamped;
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  return REMOTE_CONTROL_DEFAULT_TTL_SECONDS;
}

export function setRemoteControlTtlSeconds(
  hostname: string,
  ttlSeconds: number,
  storage: StorageLike | null = getDefaultStorage()
): number {
  const hostKey = normalizeHostKey(hostname);
  const clamped = clampRemoteControlTtl(ttlSeconds);
  if (!hostKey) {
    return clamped;
  }

  ttlMemoryCache.set(hostKey, clamped);
  if (storage) {
    try {
      storage.setItem(getRemoteControlTtlStorageKey(hostKey), String(clamped));
    } catch {
      // ignore storage errors
    }
  }
  return clamped;
}

export function isConnectedPingBody(body: string | null | undefined): boolean {
  if (typeof body !== 'string') return false;
  return body.replace(/^\uFEFF/, '').trimStart().toLowerCase().startsWith('connected');
}

function isMediaActionEndpointUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const action = extractRawQueryParam(rawUrl, 'action');
  if (action === null) return false;
  const lower = action.trim().toLowerCase();
  return lower === 'time' || lower === 'version';
}

function isValidMedia200ContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return true;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime) return true;
  return mime.startsWith('video/') || mime === 'application/octet-stream';
}

export function calibrateRemoteControlTtlOnErrno3(
  hostname: string,
  ageSeconds: number,
  storage: StorageLike | null = getDefaultStorage()
): number {
  const hostKey = normalizeHostKey(hostname);
  if (!hostKey || !Number.isFinite(ageSeconds) || ageSeconds < 0) {
    return getRemoteControlTtlSeconds(hostname, storage);
  }
  const nextTtl = Math.max(REMOTE_CONTROL_MIN_TTL_SECONDS, ageSeconds);
  return setRemoteControlTtlSeconds(hostKey, nextTtl, storage);
}

export function calibrateRemoteControlTtlOnValidMedia200(
  hostname: string,
  ageSeconds: number,
  options: {
    contentType?: string | null;
    bodySnippet?: string | null;
    url?: string | null;
    storage?: StorageLike | null;
  } = {}
): number {
  const storage = options.storage !== undefined ? options.storage : getDefaultStorage();
  const currentTtl = getRemoteControlTtlSeconds(hostname, storage);
  const hostKey = normalizeHostKey(hostname);

  if (!hostKey || !Number.isFinite(ageSeconds) || ageSeconds < 0) {
    return currentTtl;
  }
  if (isMediaActionEndpointUrl(options.url)) {
    return currentTtl;
  }
  if (isConnectedPingBody(options.bodySnippet)) {
    return currentTtl;
  }
  if (options.contentType !== undefined && !isValidMedia200ContentType(options.contentType)) {
    return currentTtl;
  }

  const nextTtl = Math.min(
    REMOTE_CONTROL_MAX_TTL_SECONDS,
    Math.max(currentTtl, ageSeconds * 1.1)
  );
  return setRemoteControlTtlSeconds(hostKey, nextTtl, storage);
}

async function readUpTo120BytesText(response: Response): Promise<string> {
  const MAX_BYTES = 120;
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const remaining = MAX_BYTES - total;
          const slice =
            value.byteLength > remaining ? value.slice(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    const buf = new Uint8Array(await response.arrayBuffer());
    return new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, MAX_BYTES));
  } catch {
    return '';
  }
}

export async function fetchRemoteControlCdnClock(
  rawUrl: string,
  options: {
    fetcher?: typeof fetch;
    nowMs?: () => number;
    forceRefresh?: boolean;
    timeoutMs?: number;
  } = {}
): Promise<RemoteControlClockFetchResult> {
  const cleanUrl = typeof rawUrl === 'string' ? parseSourceUrlWithPipes(rawUrl).cleanUrl : '';
  if (!cleanUrl || !isRemoteControlEndpointUrl(cleanUrl)) {
    return { status: 'skipped', epochSeconds: null, fromCache: false };
  }

  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { status: 'inconclusivo', epochSeconds: null, fromCache: false };
  }

  const hostKey = normalizeHostKey(parsed.hostname);
  const nowMs = options.nowMs ?? (() => Date.now());
  const currentMs = nowMs();

  if (!options.forceRefresh) {
    const cached = clockMemoryCache.get(hostKey);
    if (
      cached &&
      currentMs >= cached.fetchedAtMs &&
      currentMs - cached.fetchedAtMs < REMOTE_CONTROL_CLOCK_CACHE_MS
    ) {
      return {
        status: 'ok',
        epochSeconds: cached.epochSeconds,
        fromCache: true,
      };
    }
  }

  const fetcher = options.fetcher ?? globalThis.fetch;
  if (typeof fetcher !== 'function') {
    return { status: 'inconclusivo', epochSeconds: null, fromCache: false };
  }

  const timeUrl = `${parsed.origin}${parsed.pathname}?action=time`;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 6000;
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

  try {
    const res = await fetcher(timeUrl, {
      method: 'GET',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return { status: 'inconclusivo', epochSeconds: null, fromCache: false };
    }
    const text = (await readUpTo120BytesText(res)).trim();
    if (!/^\d{9,12}$/.test(text)) {
      return { status: 'inconclusivo', epochSeconds: null, fromCache: false };
    }
    const epochSeconds = Number(text);
    if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) {
      return { status: 'inconclusivo', epochSeconds: null, fromCache: false };
    }
    clockMemoryCache.set(hostKey, { epochSeconds, fetchedAtMs: nowMs() });
    return { status: 'ok', epochSeconds, fromCache: false };
  } catch {
    return { status: 'inconclusivo', epochSeconds: null, fromCache: false };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function evaluateRemoteControlExpiration(params: {
  url: string;
  serverNowSeconds: number | null;
  ttlSeconds: number;
}): RemoteControlExpirationResult {
  const cleanUrl =
    typeof params.url === 'string' ? parseSourceUrlWithPipes(params.url).cleanUrl : '';
  if (!cleanUrl || !isRemoteControlEndpointUrl(cleanUrl)) {
    return {
      skipped: true,
      status: 'skipped',
      hostname: null,
      ageSeconds: null,
      serverNowSeconds: null,
      urlTimeSeconds: null,
      ttlSeconds: null,
      shouldPlay: true,
      userMessage: null,
    };
  }

  let hostname: string | null = null;
  try {
    hostname = normalizeHostKey(new URL(cleanUrl).hostname);
  } catch {
    hostname = null;
  }

  const effectiveTtl = clampRemoteControlTtl(params.ttlSeconds);
  const rawTime = extractRawQueryParam(cleanUrl, 'time');
  const urlTimeSeconds =
    rawTime !== null && /^\d{9,12}$/.test(rawTime.trim())
      ? Number(rawTime.trim())
      : null;

  if (
    params.serverNowSeconds === null ||
    !Number.isFinite(params.serverNowSeconds) ||
    urlTimeSeconds === null
  ) {
    return {
      skipped: false,
      status: 'inconclusivo',
      hostname,
      ageSeconds: null,
      serverNowSeconds:
        params.serverNowSeconds !== null && Number.isFinite(params.serverNowSeconds)
          ? params.serverNowSeconds
          : null,
      urlTimeSeconds,
      ttlSeconds: effectiveTtl,
      shouldPlay: true,
      userMessage: null,
    };
  }

  const ageSeconds = params.serverNowSeconds - urlTimeSeconds;

  if (ageSeconds >= effectiveTtl) {
    return {
      skipped: false,
      status: 'expirada',
      hostname,
      ageSeconds,
      serverNowSeconds: params.serverNowSeconds,
      urlTimeSeconds,
      ttlSeconds: effectiveTtl,
      shouldPlay: false,
      userMessage: EXPIRED_SOURCE_ERROR_MESSAGE,
    };
  }

  if (ageSeconds >= effectiveTtl * REMOTE_CONTROL_STALE_RATIO) {
    return {
      skipped: false,
      status: 'stale',
      hostname,
      ageSeconds,
      serverNowSeconds: params.serverNowSeconds,
      urlTimeSeconds,
      ttlSeconds: effectiveTtl,
      shouldPlay: true,
      userMessage: null,
    };
  }

  return {
    skipped: false,
    status: 'valida',
    hostname,
    ageSeconds,
    serverNowSeconds: params.serverNowSeconds,
    urlTimeSeconds,
    ttlSeconds: effectiveTtl,
    shouldPlay: true,
    userMessage: null,
  };
}

export async function checkRemoteControlExpirationGate(
  rawUrl: string,
  options: {
    fetcher?: typeof fetch;
    nowMs?: () => number;
    storage?: StorageLike | null;
    forceRefreshClock?: boolean;
  } = {}
): Promise<RemoteControlExpirationResult> {
  const cleanUrl = typeof rawUrl === 'string' ? parseSourceUrlWithPipes(rawUrl).cleanUrl : '';
  if (!cleanUrl || !isRemoteControlEndpointUrl(cleanUrl)) {
    return {
      skipped: true,
      status: 'skipped',
      hostname: null,
      ageSeconds: null,
      serverNowSeconds: null,
      urlTimeSeconds: null,
      ttlSeconds: null,
      shouldPlay: true,
      userMessage: null,
    };
  }

  let hostname = '';
  try {
    hostname = normalizeHostKey(new URL(cleanUrl).hostname);
  } catch {
    hostname = '';
  }

  const ttlSeconds = getRemoteControlTtlSeconds(hostname, options.storage);
  const clock = await fetchRemoteControlCdnClock(cleanUrl, {
    fetcher: options.fetcher,
    nowMs: options.nowMs,
    forceRefresh: options.forceRefreshClock,
  });

  return evaluateRemoteControlExpiration({
    url: cleanUrl,
    serverNowSeconds: clock.status === 'ok' ? clock.epochSeconds : null,
    ttlSeconds,
  });
}

export async function probeRemoteControlConnectedResponse(
  rawUrl: string,
  options: {
    fetcher?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<RemoteControlConnectedProbeResult> {
  const cleanUrl = typeof rawUrl === 'string' ? parseSourceUrlWithPipes(rawUrl).cleanUrl : '';
  if (!cleanUrl || !isRemoteControlEndpointUrl(cleanUrl)) {
    return {
      skipped: true,
      isConnectedPing: false,
      isErrno3: false,
      isValidMedia200: false,
      status: null,
      contentType: null,
      bodySnippet: null,
      userMessage: null,
    };
  }

  const fetcher = options.fetcher ?? globalThis.fetch;
  if (typeof fetcher !== 'function') {
    return {
      skipped: false,
      isConnectedPing: false,
      isErrno3: false,
      isValidMedia200: false,
      status: null,
      contentType: null,
      bodySnippet: null,
      userMessage: null,
    };
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 6000;
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

  try {
    const res = await fetcher(cleanUrl, {
      method: 'GET',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: controller.signal,
    });
    const contentType = res.headers.get('content-type');
    const kvsErrno = res.headers.get('kvs-errno')?.trim() ?? '';
    const bodySnippet = await readUpTo120BytesText(res);
    controller.abort();

    const isConnected = res.status === 200 && isConnectedPingBody(bodySnippet);
    if (isConnected) {
      return {
        skipped: false,
        isConnectedPing: true,
        isErrno3: false,
        isValidMedia200: false,
        status: res.status,
        contentType,
        bodySnippet,
        userMessage: CONNECTED_PING_ERROR_MESSAGE,
      };
    }

    const isErrno3 =
      res.status === 403 &&
      (kvsErrno === '3' || /\berrno\s*[:=]?\s*3\b/i.test(bodySnippet));

    const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const isValidMedia200 =
      res.status === 200 &&
      !isMediaActionEndpointUrl(cleanUrl) &&
      (mime.startsWith('video/') || mime === 'application/octet-stream');

    return {
      skipped: false,
      isConnectedPing: false,
      isErrno3,
      isValidMedia200,
      status: res.status,
      contentType,
      bodySnippet,
      userMessage: null,
    };
  } catch {
    return {
      skipped: false,
      isConnectedPing: false,
      isErrno3: false,
      isValidMedia200: false,
      status: null,
      contentType: null,
      bodySnippet: null,
      userMessage: null,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

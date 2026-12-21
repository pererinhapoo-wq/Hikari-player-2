export interface BunnyResolutionPayload {
  ok: boolean;
  hlsUrl?: string;
  embedUrl: string;
  reason?: string;
}

export interface BunnyResolutionCacheKeyInput {
  episodeId?: string | null;
  slot: number;
  quality?: string | null;
  url: string;
}

export const BUNNY_CACHE_MAX_TTL_MS = 5 * 60 * 1000;
export const BUNNY_EXPIRY_SAFETY_MARGIN_MS = 60 * 1000;
export const MAX_BUNNY_CACHE_ENTRIES = 50;

const NUMERIC_EXPIRY_PARAMS = new Set(['expires', 'expire', 'exp', 'st', 'e']);
const OPAQUE_TOKEN_PARAMS = new Set([
  'token',
  'bcdn_token',
  'token_path',
  'sig',
  'signature',
  'hdnts',
  'lsig',
  'h',
  'x-amz-signature',
]);

export function buildBunnyResolutionCacheKey(input: BunnyResolutionCacheKeyInput): string {
  return JSON.stringify([
    input.episodeId ?? '',
    input.slot,
    input.quality ?? '',
    input.url.trim(),
  ]);
}

function inspectUrlExpiryTtlMs(rawUrl: string | undefined, nowMs: number): {
  hasOpaqueToken: boolean;
  minExpiryTtlMs: number | null;
} {
  if (!rawUrl || !rawUrl.trim()) {
    return { hasOpaqueToken: false, minExpiryTtlMs: null };
  }
  try {
    const parsed = new URL(rawUrl);
    let hasOpaqueToken = false;
    let minExpiryTtlMs: number | null = null;

    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const key = rawKey.toLowerCase();
      if (NUMERIC_EXPIRY_PARAMS.has(key)) {
        const numeric = Number(rawVal);
        if (Number.isFinite(numeric) && numeric > 0) {
          // Bunny/CDN epoch timestamps are seconds; guard against ms values (> 1e12).
          const expiryMs = numeric > 1e12 ? numeric : numeric * 1000;
          const remainingMs = expiryMs - BUNNY_EXPIRY_SAFETY_MARGIN_MS - nowMs;
          if (minExpiryTtlMs === null || remainingMs < minExpiryTtlMs) {
            minExpiryTtlMs = remainingMs;
          }
        } else {
          hasOpaqueToken = true;
        }
      } else if (OPAQUE_TOKEN_PARAMS.has(key)) {
        hasOpaqueToken = true;
      }
    }

    return { hasOpaqueToken, minExpiryTtlMs };
  } catch {
    return { hasOpaqueToken: true, minExpiryTtlMs: 0 };
  }
}

export function computeBunnyCacheTtlMs(
  payload: BunnyResolutionPayload,
  nowMs = Date.now(),
  requestUrl?: string
): number {
  if (!payload.ok || typeof payload.hlsUrl !== 'string' || !payload.hlsUrl.trim()) {
    return 0;
  }

  const hlsInfo = inspectUrlExpiryTtlMs(payload.hlsUrl, nowMs);
  const reqInfo = inspectUrlExpiryTtlMs(requestUrl, nowMs);
  const embedInfo = inspectUrlExpiryTtlMs(payload.embedUrl, nowMs);

  const expiryCandidates = [
    hlsInfo.minExpiryTtlMs,
    reqInfo.minExpiryTtlMs,
    embedInfo.minExpiryTtlMs,
  ].filter((v): v is number => v !== null);

  if (expiryCandidates.length > 0) {
    const minRemaining = Math.min(...expiryCandidates);
    if (minRemaining <= 0) {
      return 0;
    }
    return Math.min(BUNNY_CACHE_MAX_TTL_MS, minRemaining);
  }

  // Token/assinatura opaca sem timestamp numérico verificável: não armazena.
  if (hlsInfo.hasOpaqueToken || reqInfo.hasOpaqueToken || embedInfo.hasOpaqueToken) {
    return 0;
  }

  return BUNNY_CACHE_MAX_TTL_MS;
}

interface BunnyCacheEntry {
  payload: BunnyResolutionPayload;
  expiresAtMs: number;
}

export interface BunnyResolutionCache {
  get: (key: string) => BunnyResolutionPayload | null;
  resolve: (
    key: string,
    fetcher: () => Promise<BunnyResolutionPayload>,
    options?: { bypass?: boolean; requestUrl?: string }
  ) => Promise<BunnyResolutionPayload>;
  delete: (key: string) => void;
  clear: () => void;
  size: () => number;
}

export function createBunnyResolutionCache(options: {
  nowMs?: () => number;
  maxEntries?: number;
} = {}): BunnyResolutionCache {
  const nowMs = options.nowMs ?? (() => Date.now());
  const maxEntries = options.maxEntries ?? MAX_BUNNY_CACHE_ENTRIES;
  const entries = new Map<string, BunnyCacheEntry>();
  const inFlight = new Map<string, Promise<BunnyResolutionPayload>>();

  const get = (key: string): BunnyResolutionPayload | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs()) {
      entries.delete(key);
      return null;
    }
    return entry.payload;
  };

  const set = (key: string, payload: BunnyResolutionPayload, requestUrl?: string): void => {
    const currentNow = nowMs();
    const ttlMs = computeBunnyCacheTtlMs(payload, currentNow, requestUrl);
    if (ttlMs <= 0) {
      entries.delete(key);
      return;
    }
    if (!entries.has(key) && entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) {
        entries.delete(oldestKey);
      }
    }
    entries.set(key, {
      payload,
      expiresAtMs: currentNow + ttlMs,
    });
  };

  const resolve = (
    key: string,
    fetcher: () => Promise<BunnyResolutionPayload>,
    opts: { bypass?: boolean; requestUrl?: string } = {}
  ): Promise<BunnyResolutionPayload> => {
    if (opts.bypass) {
      entries.delete(key);
    } else {
      const cached = get(key);
      if (cached) {
        return Promise.resolve(cached);
      }
      const existingPromise = inFlight.get(key);
      if (existingPromise) {
        return existingPromise;
      }
    }

    const pending = fetcher()
      .then((payload) => {
        set(key, payload, opts.requestUrl);
        return payload;
      })
      .finally(() => {
        if (inFlight.get(key) === pending) {
          inFlight.delete(key);
        }
      });

    if (!opts.bypass) {
      inFlight.set(key, pending);
    }
    return pending;
  };

  return {
    get,
    resolve,
    delete: (key: string) => {
      entries.delete(key);
    },
    clear: () => {
      entries.clear();
      inFlight.clear();
    },
    size: () => entries.size,
  };
}

export const bunnyResolutionCache = createBunnyResolutionCache();

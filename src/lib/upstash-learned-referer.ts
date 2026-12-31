export interface UpstashCredentials {
  url?: string;
  token?: string;
}

export interface UpstashLearnedRefererStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

interface LocalEntry {
  value: string | null;
  expiresAt: number;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const LOCAL_POSITIVE_TTL_MS = 15 * 60 * 1000;
const LOCAL_NEGATIVE_TTL_MS = 15 * 60 * 1000;
const MAX_LOCAL_ENTRIES = 256;
const REQUEST_TIMEOUT_MS = 500;
// PING fica restrito ao CI/deploy; o Worker nunca envia PING por requisição. O L1 reduz chamadas REST por host e evita GETs repetidos durante o HLS. TTLs locais também limitam misses consecutivos.
const KEY_PREFIX = 'hikari:player:proxy:referer:v1:';

function normalizeBaseUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function rememberLocal(
  cache: Map<string, LocalEntry>,
  key: string,
  value: string | null,
  nowMs: number,
  ttlMs: number
): void {
  if (!cache.has(key) && cache.size >= MAX_LOCAL_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: nowMs + ttlMs });
}

export function createUpstashLearnedRefererStore(options: {
  getCredentials: () => UpstashCredentials;
  fetcher?: FetchLike;
  nowMs?: () => number;
}): UpstashLearnedRefererStore {
  const cache = new Map<string, LocalEntry>();
  const fetcher = options.fetcher ?? fetch;
  const nowMs = options.nowMs ?? Date.now;
  let warnedUnavailable = false;

  const credentials = () => {
    const current = options.getCredentials();
    const url = normalizeBaseUrl(current.url);
    const token = current.token?.trim();
    return url && token ? { url, token } : null;
  };

  const command = async (args: Array<string>): Promise<unknown> => {
    const auth = credentials();
    if (!auth) return null;
    const response = await fetcher(auth.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Upstash REST HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { result?: unknown; error?: string | null };
    if (payload.error) throw new Error('Upstash REST command failed');
    return payload.result;
  };

  const redisKey = (key: string) => {
    // O chamador fornece somente escopo + hostname; nunca URL completa, query ou token.
    const safe = key.toLowerCase().replace(/[^a-z0-9:._|-]/g, '').slice(0, 240);
    return `${KEY_PREFIX}${safe}`;
  };

  const reportFailureOnce = (error: unknown) => {
    if (warnedUnavailable) return;
    warnedUnavailable = true;
    console.warn('[Hikari Player Upstash] Redis indisponível; seguindo em modo fail-open.', {
      reason: error instanceof Error ? error.message.slice(0, 120) : 'unknown',
    });
  };

  return {
    async get(key) {
      const cacheKey = redisKey(key);
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAt > nowMs()) return cached.value;
      if (cached) cache.delete(cacheKey);

      try {
        const result = await command(['GET', cacheKey]);
        const value = typeof result === 'string' && result.length <= 2048 ? result : null;
        rememberLocal(
          cache,
          cacheKey,
          value,
          nowMs(),
          value === null ? LOCAL_NEGATIVE_TTL_MS : LOCAL_POSITIVE_TTL_MS
        );
        return value;
      } catch (error) {
        reportFailureOnce(error);
        // Cache negativo curto evita martelar Redis durante indisponibilidade.
        rememberLocal(cache, cacheKey, null, nowMs(), LOCAL_NEGATIVE_TTL_MS);
        return null;
      }
    },

    async set(key, value, ttlSeconds) {
      const cacheKey = redisKey(key);
      const ttl = Math.max(1, Math.min(3600, Math.floor(ttlSeconds)));
      if (!value || value.length > 2048 || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return;
      const current = cache.get(cacheKey);
      const now = nowMs();
      // Se esta instância já tem exatamente o mesmo Referer válido, não repete SET no Redis.
      if (current && current.expiresAt > now && current.value === value) return;
      rememberLocal(cache, cacheKey, value, now, Math.min(ttl * 1000, LOCAL_POSITIVE_TTL_MS));
      try {
        await command(['SET', cacheKey, value, 'EX', String(ttl)]);
      } catch (error) {
        reportFailureOnce(error);
        // O cache local mantém a reprodução mesmo se o Redis falhar.
      }
    },

    async delete(key) {
      const cacheKey = redisKey(key);
      rememberLocal(cache, cacheKey, null, nowMs(), LOCAL_NEGATIVE_TTL_MS);
      try {
        await command(['DEL', cacheKey]);
      } catch (error) {
        reportFailureOnce(error);
      }
    },
  };
}

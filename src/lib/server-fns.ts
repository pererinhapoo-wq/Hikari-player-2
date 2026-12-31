import { createServerFn, createServerOnlyFn } from '@tanstack/react-start';
import {
  deleteCookie,
  getCookie,
  getRequest,
  getRequestIP,
  setCookie,
  setResponseHeader,
  setResponseStatus,
} from '@tanstack/react-start/server';
import {
  buildPremiumDashboardData,
  type PremiumDashboardPayload,
} from '@/lib/admin-analytics';
import type { DashboardPeriod } from '@/lib/dashboard-navigation';
import {
  formatEpisodeIdentification,
  sanitizeAnimeName,
  sanitizeEpisodeNumber,
} from '@/lib/anime-library';
import {
  ADMIN_SESSION_COOKIE_NAME,
  buildPublicEpisodeUrl,
  checkLoginRateLimit,
  clearLoginAttempts,
  createSessionToken,
  getPublicBaseUrl,
  isAuthEnvConfigured,
  isSameOriginPostRequest,
  recordFailedLogin,
  verifyAdminPassword,
  verifySessionToken,
} from '@/lib/auth';
import {
  type BatchItemReport,
  type BatchValidateDeps,
  type ParsedBatchLine,
  validateBatchIframeItem,
} from '@/lib/batch-import';
import {
  appendEpisodeIframeSource,
  createEpisode,
  createMuxMirrorJobDb,
  DatabaseNotConfiguredError,
  deleteEpisode,
  diagnoseDatabaseConnection,
  duplicateEpisodeToDubbed,
  EpisodeConflictError,
  getEpisodeById,
  getMuxMirrorJobByIdDb,
  isDatabaseConfigured,
  listEpisodes,
  listEpisodeSubtitles,
  type PlayerEpisode,
  sanitizeDiagnosticError,
  updateEpisode,
  updateJobStatusToFailedDb,
  saveGumletMirrorAssetDb,
  getGumletMirrorAssetByEpisodeIdDb,
  saveGumletMirrorToEpisodeDb,
} from '@/lib/db';
import { triggerMuxMirrorWorkflow } from '@/lib/github-dispatch';
import {
  type ReservedEpisodeIdentity,
  reserveEpisodeId,
  verifyEpisodeIdReservationToken,
} from '@/lib/episode-reservation';
import { resolvePlayerPosterUrl } from '@/lib/image-optimization';
import {
  buildSignedProxyPath,
  createProxyExpirableSignature,
  createProxyOriginSignature,
  createProxyRefererSignature,
  createProxySignature,
  createProxyUserAgentSignature,
  getStableProxyExpiry,
} from '@/lib/proxy-signing';
import {
  clearPlaybackDiagnosticsStore,
  getPlaybackDiagnosticsSnapshot,
  type PlaybackDiagnosticsSnapshot,
} from '@/lib/playback-diagnostics-store';
import {
  attemptControlledR2Resolution,
  type ControlledR2ResolutionDeps,
  type ControlledR2ResolutionResult,
} from '@/lib/r2-resolver';
import {
  diagnoseEpisodeSources,
  diagnoseVideoSource,
  type SourceTestInput,
} from '@/lib/source-diagnostics';
import {
  assertValidMuxJobSourceUrl,
  preflightMuxSourceUrl,
  type PreflightMuxSourceResult,
} from '@/lib/mux-source-url';
import { assertSafeExternalUrl } from '@/lib/ssrf';
import { isCdnSubdomainHost, resolveUpstreamReferer } from '@/lib/stream-proxy';
import type {
  AdminDashboardState,
  DatabaseDiagnosticResult,
  EpisodeDto,
  EpisodeFormPayload,
  InternalPlayableSource,
  PublicEpisodeResult,
  PublicPlayableSource,
  PublicSubtitleTrack,
  SourceTestReport,
} from '@/lib/types';
import { resolveThumbnailSourceForAdmin } from '@/lib/thumbnails';
import type { ThumbnailSourcePlan } from '@/lib/thumbnail-utils';
import {
  extractFilledQualityUrls,
  type PublicQualitySource,
} from '@/lib/video-qualities';
import {
  buildIframePlayUrl,
  collectEpisodeSources,
  type ExplicitSourceKind,
  hasExpirableHlsTokens,
  hasR2SignedQueryParams,
  isBlockedBlobUrl,
  isDirectMediaUrl,
  isGoogleVideoUrl,
  isLatencywriterUplinkUrl,
  isR2StorageUrl,
  normalizeVideoSource,
  type NormalizedVideoSource,
  sanitizePlayableSourceForPublic,
} from '@/lib/video-sources';
import { startGumletImport, getGumletAssetStatus } from '@/lib/gumlet';

export function resolveProxyPlayUrl(
  targetUrl: string,
  workerBaseEnv = process.env.WORKER_BASE,
  nowSeconds = Math.floor(Date.now() / 1000),
  customReferer?: string | null,
  expirable = false,
  customOrigin?: string | null,
  customUserAgent?: string | null
): string {
  const cleanRef = typeof customReferer === 'string' ? customReferer.trim() : '';
  const cleanOrig = typeof customOrigin === 'string' ? customOrigin.trim() : '';
  const cleanUa = typeof customUserAgent === 'string' ? customUserAgent.trim() : '';
  const effectiveExpirable =
    Boolean(expirable) ||
    isR2StorageUrl(targetUrl) ||
    isGoogleVideoUrl(targetUrl) ||
    isLatencywriterUplinkUrl(targetUrl) ||
    hasExpirableHlsTokens(targetUrl);
  const rawBase = workerBaseEnv?.trim();
  if (rawBase) {
    try {
      const parsed = new URL(rawBase);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const normalizedBase = parsed
          .toString()
          .replace(/\/+$/, '')
          .replace(/\/api\/proxy\/stream$/, '');
        const stableExp = getStableProxyExpiry(nowSeconds);
        const sig = createProxySignature(targetUrl, stableExp);
        const params = new URLSearchParams({
          url: targetUrl,
          exp: String(stableExp),
          sig,
        });
        if (cleanRef) {
          params.set('ref', cleanRef);
          params.set('rsig', createProxyRefererSignature(targetUrl, stableExp, cleanRef));
        }
        if (cleanOrig) {
          params.set('orig', cleanOrig);
          params.set('osig', createProxyOriginSignature(targetUrl, stableExp, cleanOrig));
        }
        if (cleanUa) {
          params.set('ua', cleanUa);
          params.set('uasig', createProxyUserAgentSignature(targetUrl, stableExp, cleanUa));
        }
        if (effectiveExpirable) {
          params.set('ex', '1');
          params.set('xsig', createProxyExpirableSignature(targetUrl, stableExp));
        }
        return `${normalizedBase}/api/proxy/stream?${params.toString()}`;
      }
    } catch {
      // WORKER_BASE inválida: mantém fallback para /api/proxy/stream na Vercel
    }
  }
  return buildSignedProxyPath(
    targetUrl,
    undefined,
    nowSeconds,
    0,
    cleanRef || undefined,
    effectiveExpirable,
    cleanOrig || undefined,
    cleanUa || undefined
  );
}

export class ServerAuthError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ServerAuthError';
    this.status = status;
  }
}

function trySetResponseHeader(name: string, value: string): void {
  try {
    setResponseHeader(name, value);
  } catch {
    // Ignorado fora do contexto HTTP (ex.: testes unitários)
  }
}

function trySetResponseStatus(status: number): void {
  try {
    setResponseStatus(status);
  } catch {
    // Ignorado fora do contexto HTTP (ex.: testes unitários)
  }
}

const tryGetRequest = createServerOnlyFn((): Request | null => {
  try {
    return getRequest();
  } catch {
    return null;
  }
});

type PlayerD1Statement = {
  bind(...values: Array<string | number | null>): {
    first<T>(): Promise<T | null>;
    run(): Promise<unknown>;
  };
};

type PlayerD1Database = {
  prepare(query: string): PlayerD1Statement;
};

// Keep D1 entries available beyond the public CDN's 60-second freshness window.
// Admin mutations invalidate this cache immediately; signed/expiring sources remain excluded.
const PUBLIC_EPISODE_D1_CACHE_TTL_SECONDS = 120;

const D1_CACHE_EXPIRING_QUERY_KEY =
  /^(?:token|access_token|auth|authorization|sig|signature|lsig|hdnts|st|exp|expire|expires|x-amz-(?:signature|credential|date|expires|security-token)|x-goog-(?:signature|credential|date|expires)|policy|key-pair-id)$/i;

type D1CacheSkipReason =
  | 'r2_signed_url'
  | 'expiring_hls_token'
  | 'expiring_query_parameter'
  | 'unparseable_source_url';

function getPotentiallyExpiringEpisodeSource(
  episode: PlayerEpisode
): { sourceField: string; reason: D1CacheSkipReason } | null {
  const sources: Array<{ sourceField: string; rawUrl: string | null | undefined }> = [
    { sourceField: 'video_url', rawUrl: episode.video_url },
    { sourceField: 'video_url_2', rawUrl: episode.video_url_2 },
    { sourceField: 'video_url_3', rawUrl: episode.video_url_3 },
    { sourceField: 'video_url_4', rawUrl: episode.video_url_4 },
    { sourceField: 'video_url_5', rawUrl: episode.video_url_5 },
    { sourceField: 'video_url_480p', rawUrl: episode.video_url_480p },
    { sourceField: 'video_url_720p', rawUrl: episode.video_url_720p },
    { sourceField: 'video_url_1080p', rawUrl: episode.video_url_1080p },
    { sourceField: 'audio_url', rawUrl: episode.audio_url },
    { sourceField: 'audio_url_2', rawUrl: episode.audio_url_2 },
    { sourceField: 'audio_url_3', rawUrl: episode.audio_url_3 },
    { sourceField: 'audio_url_4', rawUrl: episode.audio_url_4 },
    { sourceField: 'audio_url_5', rawUrl: episode.audio_url_5 },
  ];

  for (const { sourceField, rawUrl } of sources) {
    const value = rawUrl?.trim();
    if (!value) continue;

    // Nunca registrar a URL: ela pode conter tokens ou credenciais.
    if (isR2StorageUrl(value)) {
      if (hasR2SignedQueryParams(value)) {
        return { sourceField, reason: 'r2_signed_url' };
      }
    } else if (hasExpirableHlsTokens(value)) {
      return { sourceField, reason: 'expiring_hls_token' };
    }

    try {
      const parsed = new URL(value.split("|", 1)[0].trim());
      if ([...parsed.searchParams.keys()].some((key) => D1_CACHE_EXPIRING_QUERY_KEY.test(key))) {
        return { sourceField, reason: 'expiring_query_parameter' };
      }
    } catch {
      // URLs que não podem ser classificadas não entram no cache.
      return { sourceField, reason: 'unparseable_source_url' };
    }
  }

  return null;
}

function hasPotentiallyExpiringEpisodeSource(episode: PlayerEpisode): boolean {
  return getPotentiallyExpiringEpisodeSource(episode) !== null;
}

function isSafeForPublicEpisodeD1Cache(episode: PlayerEpisode): boolean {
  return !hasPotentiallyExpiringEpisodeSource(episode);
}

const getPlayerD1Database = createServerOnlyFn(async (): Promise<PlayerD1Database | null> => {
  // TanStack Start on Cloudflare exposes bindings through the Workers env module.
  // Keep this module dynamically loaded so Node-based unit tests can import this file.
  try {
    const { getPlayerD1Binding } = await import('./cloudflare-player-env.server');
    return getPlayerD1Binding();
  } catch (error) {
    console.warn('[player-d1-cache] Cloudflare PLAYER_DB binding unavailable', error);
    return null;
  }
});

type PublicEpisodeD1CachePayload = {
  episode: PlayerEpisode;
  subtitles: PublicSubtitleTrack[];
};

async function readPublicEpisodeFromD1(
  id: string
): Promise<PublicEpisodeD1CachePayload | null> {
  const database = await getPlayerD1Database();
  if (!database) return null;

  try {
    const now = Math.floor(Date.now() / 1000);
    const row = await database
      .prepare(
        'SELECT payload_json FROM episode_cache WHERE episode_id = ?1 AND expires_at > ?2 LIMIT 1'
      )
      .bind(id, now)
      .first<{ payload_json: string }>();

    if (!row?.payload_json) return null;
    const parsed = JSON.parse(row.payload_json) as Partial<PublicEpisodeD1CachePayload>;
    // Descarta entradas antigas (somente episódio) para preencher o novo formato com legendas.
    if (
      !parsed?.episode ||
      parsed.episode.id !== id ||
      !Array.isArray(parsed.subtitles) ||
      !isSafeForPublicEpisodeD1Cache(parsed.episode)
    ) return null;
    return { episode: parsed.episode, subtitles: parsed.subtitles };
  } catch (error) {
    console.warn('[player-d1-cache] D1 read failed; falling back to Neon', error);
    return null;
  }
}

async function writePublicEpisodeToD1(
  episode: PlayerEpisode,
  subtitles: PublicSubtitleTrack[]
): Promise<void> {
  const skipReason = getPotentiallyExpiringEpisodeSource(episode);
  if (skipReason) {
    // Log only the field and reason; never expose playback URLs or query values.
    console.info('[player-d1-cache] episode skipped because a playback URL may expire', {
      episodeId: episode.id,
      sourceField: skipReason.sourceField,
      reason: skipReason.reason,
    });
    return;
  }

  const database = await getPlayerD1Database();
  if (!database) return;

  try {
    const now = Math.floor(Date.now() / 1000);
    await database
      .prepare(
        'INSERT INTO episode_cache (episode_id, payload_json, cached_at, expires_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(episode_id) DO UPDATE SET payload_json = excluded.payload_json, cached_at = excluded.cached_at, expires_at = excluded.expires_at'
      )
      .bind(
        episode.id,
        JSON.stringify({ episode, subtitles }),
        now,
        now + PUBLIC_EPISODE_D1_CACHE_TTL_SECONDS
      )
      .run();
  } catch (error) {
    console.warn('[player-d1-cache] D1 write failed; playback continues from Neon', error);
  }
}

async function invalidatePublicEpisodeD1Cache(id: string): Promise<void> {
  const database = await getPlayerD1Database();
  if (!database) return;

  try {
    await database.prepare('DELETE FROM episode_cache WHERE episode_id = ?1').bind(id).run();
  } catch {
    // Cache invalidation is best-effort; the short TTL bounds stale entries.
  }
}

async function getPublicEpisodeWithD1Cache(
  id: string
): Promise<PublicEpisodeD1CachePayload | null> {
  const cached = await readPublicEpisodeFromD1(id);
  if (cached) return cached;

  const episode = await getEpisodeById(id);
  if (!episode) return null;

  let subtitles: PublicSubtitleTrack[] = [];
  try {
    const rows = await listEpisodeSubtitles(episode.id);
    subtitles = rows.map((row) => ({
      id: row.id,
      lang: row.lang,
      label: row.label,
      isDefault: row.is_default,
      sortOrder: row.sort_order,
    }));
  } catch {
    // Mantém compatibilidade caso a tabela de legendas ainda não esteja disponível.
  }

  await writePublicEpisodeToD1(episode, subtitles);
  return { episode, subtitles };
}

function toEpisodeDto(ep: PlayerEpisode): EpisodeDto {
  return {
    ...ep,
    public_url: buildPublicEpisodeUrl(ep.id),
  };
}

function isRequestHttps(): boolean {
  try {
    const req = getRequest();
    const proto = req.headers.get('x-forwarded-proto') || new URL(req.url).protocol;
    return proto.includes('https');
  } catch {
    return process.env.NODE_ENV === 'production';
  }
}

export function validateMutableServerFnRequest(request: Request | null): void {
  if (!request) {
    throw new ServerAuthError('Contexto HTTP da requisição ausente para operação administrativa.', 403);
  }

  if (request.method.toUpperCase() !== 'POST') {
    throw new ServerAuthError('Método não permitido. Use POST.', 405);
  }

  if (!isSameOriginPostRequest(request)) {
    throw new ServerAuthError('Origem da requisição não permitida.', 403);
  }

  const contentTypeRaw = request.headers.get('content-type');
  if (contentTypeRaw !== null) {
    const mediaType = contentTypeRaw.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json') {
      throw new ServerAuthError('Content-Type inválido. Utilize application/json.', 415);
    }
  }
}

export function validateAdminRequestContext(options: {
  request: Request | null;
  token: string | undefined | null;
}): void {
  const { request, token } = options;
  const method = request?.method?.toUpperCase() ?? 'POST';
  const isMutation = method !== 'GET' && method !== 'HEAD';

  if (isMutation) {
    validateMutableServerFnRequest(request);
  }

  const session = verifySessionToken(token);
  if (!session) {
    throw new ServerAuthError('Sessão administrativa expirada ou não autenticada.', 401);
  }
}

function requireSameOriginMutationRequest(): void {
  validateMutableServerFnRequest(tryGetRequest());
}

function requireAdminSession(): void {
  validateAdminRequestContext({
    request: tryGetRequest(),
    token: getCookie(ADMIN_SESSION_COOKIE_NAME),
  });
}

export const getPublicEpisodeFn = createServerFn({ method: 'GET' })
  .validator((data: { id: string }) => ({ id: String(data?.id ?? '') }))
  .handler(async ({ data }): Promise<PublicEpisodeResult> => {
    trySetResponseHeader(
      'Cache-Control',
      'public, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400'
    );

    if (!isDatabaseConfigured()) {
      return { status: 'db_unconfigured' };
    }

    const cached = await getPublicEpisodeWithD1Cache(data.id);
    if (!cached) {
      return { status: 'not_found' };
    }

    return buildPublicEpisodeResult(cached.episode, cached.subtitles);
  });

const KNOWN_UPSTREAM_REFERER_HOSTS = [
  'animeflix.blog',
  'maximaimg.online',
  'mywallpaper-4k-image.net',
  'anitube22.vip',
  'anitube.biz',
  'anitube.zip',
  'anitube.ninja',
  'hinatasoul.com',
  'anidrive.click',
  'static.anidrive.click',
] as const;

function matchesHostSuffix(hostname: string, pattern: string): boolean {
  if (pattern.startsWith('cdn-*.')) {
    const suffix = pattern.slice('cdn-*.'.length);
    return Boolean(
      suffix &&
        isCdnSubdomainHost(hostname) &&
        (hostname === suffix || hostname.endsWith(`.${suffix}`))
    );
  }
  return hostname === pattern || hostname.endsWith(`.${pattern}`);
}

export function requiresKnownUpstreamReferer(
  rawUrl: string,
  refererMapJson = process.env.PLAYER_REFERER_MAP
): boolean {
  try {
    const parsed = new URL(rawUrl);
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!hostname) return true;

    const rawMap = refererMapJson?.trim();
    if (rawMap) {
      try {
        const parsedMap = JSON.parse(rawMap) as Record<string, unknown>;
        if (parsedMap && typeof parsedMap === 'object' && !Array.isArray(parsedMap)) {
          let bestLen = -1;
          let bestValue: string | null = null;
          for (const [rawPattern, rawRef] of Object.entries(parsedMap)) {
            if (typeof rawRef !== 'string') continue;
            const pattern = rawPattern.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
            if (!pattern) continue;
            if (matchesHostSuffix(hostname, pattern) && pattern.length > bestLen) {
              bestLen = pattern.length;
              bestValue = rawRef.trim();
            }
          }
          if (bestValue !== null) {
            return bestValue !== '';
          }
        }
      } catch {
        // Ignora JSON inválido e mantém lista estática
      }
    }

    if (KNOWN_UPSTREAM_REFERER_HOSTS.some((pattern) => matchesHostSuffix(hostname, pattern))) {
      return true;
    }

    return isCdnSubdomainHost(hostname);
  } catch {
    return true;
  }
}

export function buildPublicEpisodeResult(
  episode: PlayerEpisode,
  subtitles: PublicSubtitleTrack[] = []
): PublicEpisodeResult {
  const forceProxyBySlot: Record<1 | 2 | 3 | 4 | 5, boolean | null> = {
    1: episode.force_proxy,
    2: episode.force_proxy_2,
    3: episode.force_proxy_3,
    4: episode.force_proxy_4,
    5: episode.force_proxy_5,
  };

  const sourceRefererBySlot: Record<1 | 2 | 3 | 4 | 5, string | null> = {
    1: episode.source_referer ?? null,
    2: episode.source_referer_2 ?? null,
    3: episode.source_referer_3 ?? null,
    4: episode.source_referer_4 ?? null,
    5: episode.source_referer_5 ?? null,
  };

  const buildSinglePublicPlayableSource = (
    src: NormalizedVideoSource,
    forceProxyFlag: boolean | null,
    slotReferer: string | null
  ): PublicPlayableSource => {
    const isMirrorSource = Boolean(
      src.isMirror || isDirectMediaUrl(src.resolvedUrl)
    );
    let customRefererForProxy = src.customReferer ?? slotReferer ?? null;
    const customOriginForProxy = src.customOrigin ?? null;
    const customUserAgentForProxy = src.customUserAgent ?? null;
    if (customRefererForProxy) {
      try {
        const defaultRef = resolveUpstreamReferer(new URL(src.resolvedUrl));
        if (customRefererForProxy === defaultRef && !src.customReferer) {
          customRefererForProxy = null;
        }
      } catch {
        // Ignora URL inválida ao resolver referer
      }
    }
    const hasCustomProxyHeaders = Boolean(
      customRefererForProxy || customOriginForProxy || customUserAgentForProxy
    );
    const isGenericDirectVideo =
      src.provider === 'direct' && (src.kind === 'mp4' || src.kind === 'webm');
    const canPlayGenericDirect =
      isGenericDirectVideo &&
      forceProxyFlag !== true &&
      !hasCustomProxyHeaders &&
      !slotReferer &&
      !requiresKnownUpstreamReferer(src.resolvedUrl);
    const shouldProxy =
      src.kind !== 'iframe' &&
      !src.requiresServerResolve &&
      !isMirrorSource &&
      (src.provider === 'latencywriter'
        ? Boolean(hasCustomProxyHeaders)
        : src.provider === 'anistream'
          ? Boolean(hasCustomProxyHeaders)
          : src.provider === 'bcdn'
            ? Boolean(hasCustomProxyHeaders)
            : src.provider === 'remote_control'
              ? Boolean(hasCustomProxyHeaders)
              : canPlayGenericDirect
                ? false
                : forceProxyFlag !== false && src.needsProxy);
    const playUrl =
      src.kind === 'iframe'
        ? buildIframePlayUrl(src.resolvedUrl)
        : shouldProxy
          ? resolveProxyPlayUrl(
              src.resolvedUrl,
              undefined,
              undefined,
              customRefererForProxy,
              Boolean(src.isExpirable),
              customOriginForProxy,
              customUserAgentForProxy
            )
          : src.resolvedUrl;
    const proxyPlayUrl =
      !shouldProxy &&
      (((src.provider === 'latencywriter' || src.provider === 'bcdn') &&
        src.kind === 'hls') ||
        canPlayGenericDirect) &&
      forceProxyFlag !== false
        ? resolveProxyPlayUrl(
            src.resolvedUrl,
            undefined,
            undefined,
            customRefererForProxy,
            Boolean(src.isExpirable),
            customOriginForProxy,
            customUserAgentForProxy
          )
        : undefined;
    const audioTarget = src.resolvedAudioUrl ?? src.audioUrl ?? null;
    const audioPlayUrl = audioTarget
      ? (shouldProxy
          ? resolveProxyPlayUrl(
              audioTarget,
              undefined,
              undefined,
              customRefererForProxy,
              Boolean(src.isExpirable),
              customOriginForProxy,
              customUserAgentForProxy
            )
          : audioTarget)
      : null;
    const audioProxyPlayUrl =
      proxyPlayUrl && audioTarget
        ? resolveProxyPlayUrl(
            audioTarget,
            undefined,
            undefined,
            customRefererForProxy,
            Boolean(src.isExpirable),
            customOriginForProxy,
            customUserAgentForProxy
          )
        : undefined;
    const internalSource: InternalPlayableSource = {
      ...src,
      isMirror: isMirrorSource,
      needsProxy: shouldProxy,
      playUrl,
      ...(audioPlayUrl ? { audioUrl: audioPlayUrl } : { audioUrl: null }),
      ...(proxyPlayUrl ? { proxyPlayUrl } : {}),
      ...(audioProxyPlayUrl ? { audioProxyPlayUrl } : {}),
    };
    return sanitizePlayableSourceForPublic(internalSource);
  };

  const normalizedSources = collectEpisodeSources(episode);
  const sources: PublicPlayableSource[] = normalizedSources.map((src) =>
    buildSinglePublicPlayableSource(
      src,
      forceProxyBySlot[src.slot],
      sourceRefererBySlot[src.slot] ?? null
    )
  );

  const filledQualities = extractFilledQualityUrls(episode);
  const qualities: PublicQualitySource[] = [];
  for (const entry of filledQualities) {
    if (isBlockedBlobUrl(entry.url)) continue;
    const normalized = normalizeVideoSource(entry.url, 1, null, null);
    if (!normalized) continue;
    const qualitySlotReferer = (() => {
      if (normalized.customReferer) return normalized.customReferer;
      const fallbackRef = episode.source_referer ?? null;
      if (!fallbackRef) return null;
      if (!episode.video_url?.trim()) return fallbackRef;
      try {
        return new URL(normalized.resolvedUrl).hostname ===
          new URL(episode.video_url).hostname
          ? fallbackRef
          : null;
      } catch {
        return null;
      }
    })();
    qualities.push({
      quality: entry.quality,
      label: entry.label,
      source: buildSinglePublicPlayableSource(
        normalized,
        episode.force_proxy,
        qualitySlotReferer
      ),
    });
  }

  const effectiveSources =
    sources.length > 0 ? sources : qualities.length > 0 ? [qualities[0].source] : [];

  const cleanAnimeName = sanitizeAnimeName(episode.anime_name);
  const cleanEpisodeNumber = sanitizeEpisodeNumber(episode.episode_number);
  const cleanEpisodeTitle =
    typeof episode.title === 'string' && episode.title.trim().length > 0
      ? episode.title.trim()
      : null;

  return {
    status: 'ok',
    episode: {
      id: episode.id,
      anime_name: cleanAnimeName,
      episode_number: cleanEpisodeNumber,
      episode_title: cleanEpisodeTitle,
      title: formatEpisodeIdentification({
        anime_name: cleanAnimeName,
        episode_number: cleanEpisodeNumber,
        title: cleanEpisodeTitle,
      }),
      poster_url: resolvePlayerPosterUrl(episode.poster_url),
      opening_start_seconds: episode.opening_start_seconds,
      opening_end_seconds: episode.opening_end_seconds,
      sources: effectiveSources,
      qualities,
      ...(subtitles.length > 0 ? { subtitles } : {}),
    },
  };
}

export const getAdminDashboardFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<AdminDashboardState> => {
    trySetResponseHeader('Cache-Control', 'private, no-store');
    trySetResponseHeader('Pragma', 'no-cache');
    trySetResponseHeader('Vary', 'Cookie');

    const authEnv = isAuthEnvConfigured();
    const databaseConfigured = isDatabaseConfigured();
    const publicBaseUrl = getPublicBaseUrl();

    const token = getCookie(ADMIN_SESSION_COOKIE_NAME);
    const authenticated = Boolean(verifySessionToken(token));

    if (!authenticated) {
      return {
        authenticated: false,
        databaseConfigured,
        authConfigured: authEnv.ready,
        passwordConfigured: authEnv.passwordConfigured,
        secretConfigured: authEnv.secretConfigured,
        publicBaseUrl,
        episodes: [],
      };
    }

    if (!databaseConfigured) {
      return {
        authenticated: true,
        databaseConfigured: false,
        authConfigured: authEnv.ready,
        passwordConfigured: authEnv.passwordConfigured,
        secretConfigured: authEnv.secretConfigured,
        publicBaseUrl,
        episodes: [],
      };
    }

    try {
      const episodes = await listEpisodes();
      return {
        authenticated: true,
        databaseConfigured: true,
        authConfigured: authEnv.ready,
        passwordConfigured: authEnv.passwordConfigured,
        secretConfigured: authEnv.secretConfigured,
        publicBaseUrl,
        episodes: episodes.map(toEpisodeDto),
      };
    } catch (err) {
      let message: string;
      if (err instanceof DatabaseNotConfiguredError) {
        message = err.message;
      } else {
        const sanitized = sanitizeDiagnosticError(err);
        const codeTag = sanitized.code ? ` [${sanitized.code}]` : '';
        message = `Erro ao consultar episódios no banco Neon (${sanitized.name}${codeTag}): ${sanitized.message}`;
      }
      return {
        authenticated: true,
        databaseConfigured: true,
        authConfigured: authEnv.ready,
        passwordConfigured: authEnv.passwordConfigured,
        secretConfigured: authEnv.secretConfigured,
        publicBaseUrl,
        episodes: [],
        errorMessage: message,
      };
    }
  }
);

export const adminLoginFn = createServerFn({ method: 'POST' })
  .validator((data: { password: string }) => ({
    password: typeof data?.password === 'string' ? data.password : '',
  }))
  .handler(async ({ data }): Promise<{ ok: boolean; error?: string }> => {
    try {
      requireSameOriginMutationRequest();
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Origem da requisição não permitida.',
      };
    }

    const authEnv = isAuthEnvConfigured();
    if (!authEnv.passwordConfigured) {
      return {
        ok: false,
        error: 'PLAYER_ADMIN_PASSWORD não está configurada no servidor.',
      };
    }
    if (!authEnv.ready) {
      return {
        ok: false,
        error: 'PLAYER_SESSION_SECRET (mínimo 16 caracteres) é obrigatória em produção.',
      };
    }

    const clientIp = getRequestIP({ xForwardedFor: true }) ?? 'local';
    const rate = checkLoginRateLimit(clientIp);
    if (!rate.allowed) {
      return {
        ok: false,
        error: `Muitas tentativas inválidas. Aguarde ${rate.retryAfterSeconds ?? 60} segundos.`,
      };
    }

    if (!verifyAdminPassword(data.password)) {
      recordFailedLogin(clientIp);
      return {
        ok: false,
        error: 'Senha administrativa incorreta.',
      };
    }

    clearLoginAttempts(clientIp);
    const token = createSessionToken();
    const secure = process.env.NODE_ENV === 'production' || isRequestHttps();

    setCookie(ADMIN_SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
      secure,
    });

    return { ok: true };
  });

export const adminLogoutFn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      requireSameOriginMutationRequest();
      deleteCookie(ADMIN_SESSION_COOKIE_NAME, { path: '/' });
      return { ok: true };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Origem da requisição não permitida.',
      };
    }
  }
);

export const adminReserveEpisodeIdFn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<({ ok: true } & ReservedEpisodeIdentity) | { ok: false; error: string }> => {
    try {
      requireAdminSession();
      const reserved = await reserveEpisodeId();
      return { ok: true, ...reserved };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error:
          err instanceof Error ? err.message : 'Falha ao reservar ID para o novo episódio.',
      };
    }
  }
);

export async function executeReservedEpisodeCreation(
  data: EpisodeFormPayload,
  deps: {
    verifyReservation?: typeof verifyEpisodeIdReservationToken;
    createEp?: typeof createEpisode;
  } = {}
): Promise<{ ok: true; episode: EpisodeDto } | { ok: false; status: number; error: string }> {
  const reservedId = typeof data.reserved_id === 'string' ? data.reserved_id.trim() : '';
  const reservationToken =
    typeof data.reservation_token === 'string' ? data.reservation_token.trim() : '';

  const verifyToken = deps.verifyReservation ?? verifyEpisodeIdReservationToken;
  if (!reservedId || !reservationToken || !verifyToken(reservedId, reservationToken)) {
    return {
      ok: false,
      status: 400,
      error:
        'Reserva de ID do episódio ausente, inválida ou expirada. Recarregue o formulário para reservar um novo ID.',
    };
  }

  const runCreate = deps.createEp ?? createEpisode;
  try {
    const created = await runCreate(data, undefined, { reservedId });
    await invalidatePublicEpisodeD1Cache(created.id);
    return { ok: true, episode: toEpisodeDto(created) };
  } catch (err) {
    if (err instanceof EpisodeConflictError) {
      return {
        ok: false,
        status: 409,
        error: err.message,
      };
    }
    return {
      ok: false,
      status: 400,
      error: err instanceof Error ? err.message : 'Falha ao cadastrar episódio.',
    };
  }
}

export const adminCreateEpisodeFn = createServerFn({ method: 'POST' })
  .validator((data: EpisodeFormPayload) => data)
  .handler(async ({ data }): Promise<{ ok: true; episode: EpisodeDto } | { ok: false; error: string }> => {
    try {
      requireAdminSession();
      const result = await executeReservedEpisodeCreation(data);
      if (!result.ok) {
        trySetResponseStatus(result.status);
        return { ok: false, error: result.error };
      }
      return result;
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao cadastrar episódio.',
      };
    }
  });

export const adminUpdateEpisodeFn = createServerFn({ method: 'POST' })
  .validator((data: { id: string } & EpisodeFormPayload) => data)
  .handler(async ({ data }): Promise<{ ok: true; episode: EpisodeDto } | { ok: false; error: string }> => {
    try {
      requireAdminSession();
      const { id, ...payload } = data;
      const updated = await updateEpisode(id, payload);
      if (updated) await invalidatePublicEpisodeD1Cache(updated.id);
      if (!updated) {
        return { ok: false, error: 'Episódio não encontrado.' };
      }
      return { ok: true, episode: toEpisodeDto(updated) };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao atualizar episódio.',
      };
    }
  });

export const adminDeleteEpisodeFn = createServerFn({ method: 'POST' })
  .validator((data: { id: string }) => ({ id: String(data?.id ?? '') }))
  .handler(async ({ data }): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      requireAdminSession();
      const deleted = await deleteEpisode(data.id);
      if (deleted) await invalidatePublicEpisodeD1Cache(data.id);
      if (!deleted) {
        return { ok: false, error: 'Episódio não encontrado.' };
      }
      return { ok: true };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao excluir episódio.',
      };
    }
  });

export const adminDuplicateEpisodeFn = createServerFn({ method: 'POST' })
  .validator((data: { sourceId: string }) => ({
    sourceId: typeof data?.sourceId === 'string' ? data.sourceId : '',
  }))
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; episode: EpisodeDto } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        const duplicated = await duplicateEpisodeToDubbed(data.sourceId);
        await invalidatePublicEpisodeD1Cache(duplicated.id);
        return { ok: true, episode: toEpisodeDto(duplicated) };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error ? err.message : 'Falha ao duplicar episódio para dublado.',
        };
      }
    }
  );

export const adminDiagnoseDatabaseFn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<
    { ok: true; diagnostic: DatabaseDiagnosticResult } | { ok: false; error: string }
  > => {
    try {
      requireAdminSession();
      const diagnostic = await diagnoseDatabaseConnection();
      return { ok: true, diagnostic };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : 'Sessão administrativa expirada ou não autenticada.',
      };
    }
  }
);

export const adminTestSourceFn = createServerFn({ method: 'POST' })
  .validator(
    (data: {
      slot?: number;
      label?: string;
      url: string;
      kind?: ExplicitSourceKind | '' | null;
      sourceReferer?: string | null;
      isMirror?: boolean;
      originalContentLength?: number | null;
      originalUrl?: string | null;
    }) => ({
      slot: ([1, 2, 3, 4, 5].includes(Number(data?.slot)) ? Number(data?.slot) : 1) as
        | 1
        | 2
        | 3
        | 4
        | 5,
      label: typeof data?.label === 'string' ? data.label : undefined,
      url: typeof data?.url === 'string' ? data.url : '',
      kind: data?.kind ?? null,
      sourceReferer: typeof data?.sourceReferer === 'string' ? data.sourceReferer : null,
      isMirror: typeof data?.isMirror === 'boolean' ? data.isMirror : undefined,
      originalContentLength:
        typeof data?.originalContentLength === 'number' &&
        Number.isFinite(data.originalContentLength)
          ? data.originalContentLength
          : null,
      originalUrl: typeof data?.originalUrl === 'string' ? data.originalUrl : null,
    })
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; report: SourceTestReport } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        const report = await diagnoseVideoSource(data);
        return { ok: true, report };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error ? err.message : 'Falha ao testar fonte no servidor.',
        };
      }
    }
  );

export const adminTestEpisodeSourcesFn = createServerFn({ method: 'POST' })
  .validator((data: { sources: SourceTestInput[] }) => ({
    sources: Array.isArray(data?.sources) ? data.sources : [],
  }))
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; reports: SourceTestReport[] } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        const reports = await diagnoseEpisodeSources(data.sources);
        return { ok: true, reports };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Falha ao testar fontes do episódio no servidor.',
        };
      }
    }
  );

export interface ProcessBatchItemInput extends ParsedBatchLine {
  save: boolean;
}

export interface ProcessBatchItemDeps {
  validateDeps?: BatchValidateDeps;
  saveSource?: (
    episodeId: string,
    normalizedUrl: string
  ) => Promise<{ saved: boolean; slot: 1 | 2 | 3 | 4 | 5 | null; reason: string }>;
}

export async function processBatchItemServer(
  input: ProcessBatchItemInput,
  deps: ProcessBatchItemDeps = {}
): Promise<BatchItemReport> {
  const validation = await validateBatchIframeItem(input, deps.validateDeps);

  if (validation.verdict !== 'aprovado' || !validation.normalizedUrl) {
    return {
      lineNumber: input.lineNumber,
      episodeId: input.episodeId,
      url: input.url,
      explicitKind: input.explicitKind,
      verdict: 'reprovado',
      saveStatus: 'skipado',
      savedSlot: null,
      reason: validation.reason,
    };
  }

  if (!input.save) {
    return {
      lineNumber: input.lineNumber,
      episodeId: input.episodeId,
      url: validation.normalizedUrl,
      explicitKind: input.explicitKind,
      verdict: 'aprovado',
      saveStatus: 'skipado',
      savedSlot: null,
      reason: validation.reason,
    };
  }

  const saver =
    deps.saveSource ??
    (async (episodeId: string, normalizedUrl: string) => {
      if (!isDatabaseConfigured()) {
        return {
          saved: false,
          slot: null,
          reason: 'DATABASE_URL não configurada no servidor.',
        };
      }
      return await appendEpisodeIframeSource(episodeId, normalizedUrl);
    });

  const saveRes = await saver(input.episodeId, validation.normalizedUrl);
  if (saveRes.saved) await invalidatePublicEpisodeD1Cache(input.episodeId);

  return {
    lineNumber: input.lineNumber,
    episodeId: input.episodeId,
    url: validation.normalizedUrl,
    explicitKind: input.explicitKind,
    verdict: 'aprovado',
    saveStatus: saveRes.saved ? 'salvo' : 'skipado',
    savedSlot: saveRes.slot,
    reason: `${validation.reason} ${saveRes.reason}`,
  };
}

export const adminProcessBatchItemFn = createServerFn({ method: 'POST' })
  .validator((data: ProcessBatchItemInput) => ({
    lineNumber: Number(data?.lineNumber) || 0,
    rawLine: typeof data?.rawLine === 'string' ? data.rawLine : '',
    episodeId: typeof data?.episodeId === 'string' ? data.episodeId : '',
    url: typeof data?.url === 'string' ? data.url : '',
    explicitKind:
      data?.explicitKind === 'iframe' ||
      data?.explicitKind === 'hls' ||
      data?.explicitKind === 'mp4'
        ? data.explicitKind
        : null,
    parseError: typeof data?.parseError === 'string' ? data.parseError : null,
    save: Boolean(data?.save),
  }))
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; report: BatchItemReport } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        const report = await processBatchItemServer(data);
        return { ok: true, report };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Falha ao processar item do lote no servidor.',
        };
      }
    }
  );

export const adminResolveThumbnailSourceFn = createServerFn({ method: 'POST' })
  .validator(
    (data: {
      episodeId?: string | null;
      videoUrl?: string | null;
      sourceKind?: ExplicitSourceKind | '' | null;
      sourceReferer?: string | null;
      forceProxy?: boolean | null;
    }) => ({
      episodeId: typeof data?.episodeId === 'string' ? data.episodeId : null,
      videoUrl: typeof data?.videoUrl === 'string' ? data.videoUrl : null,
      sourceKind:
        data?.sourceKind === 'iframe' ||
        data?.sourceKind === 'hls' ||
        data?.sourceKind === 'mp4'
          ? data.sourceKind
          : null,
      sourceReferer: typeof data?.sourceReferer === 'string' ? data.sourceReferer : null,
      forceProxy: typeof data?.forceProxy === 'boolean' ? data.forceProxy : null,
    })
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; plan: ThumbnailSourcePlan } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        const plan = await resolveThumbnailSourceForAdmin(data, {
          signProxyUrl: (targetUrl, opts) =>
            resolveProxyPlayUrl(
              targetUrl,
              undefined,
              undefined,
              opts?.customReferer ?? null,
              Boolean(opts?.expirable),
              opts?.customOrigin ?? null,
              opts?.customUserAgent ?? null
            ),
        });
        return { ok: true, plan };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Falha ao preparar fonte de vídeo para gerar thumbnails.',
        };
      }
    }
  );

export async function processControlledR2ResolutionServer(
  input: { url: string },
  deps: ControlledR2ResolutionDeps = {}
): Promise<ControlledR2ResolutionResult> {
  return await attemptControlledR2Resolution(input.url, {
    ...deps,
    assertSafeUrl: deps.assertSafeUrl ?? (async (u: string) => assertSafeExternalUrl(u)),
  });
}

export const adminResolveR2SourceFn = createServerFn({ method: 'POST' })
  .validator((data: { url?: string }) => ({
    url: typeof data?.url === 'string' ? data.url : '',
  }))
  .handler(
    async ({
      data,
    }): Promise<
      { ok: true; resolution: ControlledR2ResolutionResult } | { ok: false; error: string }
    > => {
      try {
        requireAdminSession();
        const resolution = await processControlledR2ResolutionServer({ url: data.url });
        return { ok: true, resolution };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Falha ao executar resolução controlada do link R2 no servidor.',
        };
      }
    }
  );

export const adminGetPlaybackDiagnosticsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<
    { ok: true; snapshot: PlaybackDiagnosticsSnapshot } | { ok: false; error: string }
  > => {
    trySetResponseHeader('Cache-Control', 'private, no-store');
    try {
      requireAdminSession();
      return {
        ok: true,
        snapshot: getPlaybackDiagnosticsSnapshot(30),
      };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : 'Falha ao carregar diagnóstico de reprodução.',
      };
    }
  }
);

export const adminClearPlaybackDiagnosticsFn = createServerFn({ method: 'POST' }).handler(
  async (): Promise<
    { ok: true; snapshot: PlaybackDiagnosticsSnapshot } | { ok: false; error: string }
  > => {
    trySetResponseHeader('Cache-Control', 'private, no-store');
    try {
      requireAdminSession();
      clearPlaybackDiagnosticsStore();
      return {
        ok: true,
        snapshot: getPlaybackDiagnosticsSnapshot(30),
      };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : 'Falha ao limpar diagnóstico de reprodução.',
      };
    }
  }
);

export interface StartMuxMirrorDeps {
  preflightUrl?: (
    url: string,
    options?: { requireAllowedMediaHost?: boolean }
  ) => Promise<PreflightMuxSourceResult>;
  createJob?: typeof createMuxMirrorJobDb;
  triggerWorkflow?: typeof triggerMuxMirrorWorkflow;
  markJobFailed?: typeof updateJobStatusToFailedDb;
}

export async function startMuxMirrorServer(
  data: {
    episodeId1: string;
    episodeId2: string;
    sourceUrl1: string;
    sourceUrl2: string;
  },
  deps: StartMuxMirrorDeps = {}
): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> {
  const episodeId1 = typeof data?.episodeId1 === 'string' ? data.episodeId1.trim() : '';
  const episodeId2 = typeof data?.episodeId2 === 'string' ? data.episodeId2.trim() : '';
  const sourceUrl1 = typeof data?.sourceUrl1 === 'string' ? data.sourceUrl1.trim() : '';
  const sourceUrl2 = typeof data?.sourceUrl2 === 'string' ? data.sourceUrl2.trim() : '';

  if (!episodeId1 || !episodeId2 || !sourceUrl1 || !sourceUrl2) {
    return { ok: false, error: 'Preencha os dois episódios e ambas as URLs de origem.' };
  }

  if (episodeId1 === episodeId2) {
    return { ok: false, error: 'Selecione dois episódios distintos para o espelhamento.' };
  }

  const validatedUrl1 = assertValidMuxJobSourceUrl(sourceUrl1, 'URL Original do Vídeo 1');
  const validatedUrl2 = assertValidMuxJobSourceUrl(sourceUrl2, 'URL Original do Vídeo 2');

  const preflight =
    deps.preflightUrl ??
    ((url: string, opts?: { requireAllowedMediaHost?: boolean }) =>
      preflightMuxSourceUrl(url, opts));

  // Valida ambas as URLs imediatamente em paralelo antes de enfileirar no GitHub Actions
  const [check1, check2] = await Promise.all([
    preflight(validatedUrl1, { requireAllowedMediaHost: true }),
    preflight(validatedUrl2, { requireAllowedMediaHost: true }),
  ]);

  if (!check1.ok && !check1.transientNetworkFailure) {
    return {
      ok: false,
      error: `URL Original do Vídeo 1: ${check1.error || 'URL recusada ou inválida.'}`,
    };
  }
  if (!check2.ok && !check2.transientNetworkFailure) {
    return {
      ok: false,
      error: `URL Original do Vídeo 2: ${check2.error || 'URL recusada ou inválida.'}`,
    };
  }

  const createJob = deps.createJob ?? createMuxMirrorJobDb;
  const triggerWorkflow = deps.triggerWorkflow ?? triggerMuxMirrorWorkflow;
  const markFailed = deps.markJobFailed ?? updateJobStatusToFailedDb;

  const { jobId, isExisting, jobStatus } = await createJob(
    episodeId1,
    episodeId2,
    validatedUrl1,
    validatedUrl2
  );

  if (isExisting && ['pending', 'locked', 'downloading', 'concatenating', 'uploading'].includes(jobStatus)) {
    return { ok: true, jobId };
  }

  const dispatchRes = await triggerWorkflow(jobId);
  if (!dispatchRes.ok) {
    await markFailed(jobId, dispatchRes.error || 'Falha ao acionar GitHub Actions.');
    return {
      ok: false,
      error: dispatchRes.error || 'Falha ao acionar o GitHub Actions para processamento.',
    };
  }

  return { ok: true, jobId };
}

export const adminStartMuxMirrorFn = createServerFn({ method: 'POST' })
  .validator((data: { episodeId1: string; episodeId2: string; sourceUrl1: string; sourceUrl2: string }) => ({
    episodeId1: typeof data?.episodeId1 === 'string' ? data.episodeId1.trim() : '',
    episodeId2: typeof data?.episodeId2 === 'string' ? data.episodeId2.trim() : '',
    sourceUrl1: typeof data?.sourceUrl1 === 'string' ? data.sourceUrl1.trim() : '',
    sourceUrl2: typeof data?.sourceUrl2 === 'string' ? data.sourceUrl2.trim() : '',
  }))
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        return await startMuxMirrorServer(data);
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Falha ao iniciar espelhamento para Mux.',
        };
      }
    }
  );

export const adminGetMuxMirrorJobStatusFn = createServerFn({ method: 'POST' })
  .validator((data: { jobId: string }) => ({
    jobId: typeof data?.jobId === 'string' ? data.jobId.trim() : '',
  }))
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; job: any } | { ok: false; error: string }> => {
      try {
        requireAdminSession();
        if (!data.jobId) {
          return { ok: false, error: 'ID da tarefa ausente.' };
        }
        const job = await getMuxMirrorJobByIdDb(data.jobId);
        if (!job) {
          return { ok: false, error: 'Tarefa não encontrada.' };
        }
        return { ok: true, job };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Falha ao consultar status da tarefa.',
        };
      }
    }
  );

function normalizeDashboardPeriodInput(raw: unknown): DashboardPeriod {
  if (raw === '7d' || raw === '30d') return raw;
  return '24h';
}

export const adminGetPremiumDashboardFn = createServerFn({ method: 'GET' })
  .validator((data?: { period?: DashboardPeriod }) => ({
    period: normalizeDashboardPeriodInput(data?.period),
  }))
  .handler(async ({ data }): Promise<PremiumDashboardPayload> => {
    trySetResponseHeader('Cache-Control', 'private, no-store');
    trySetResponseHeader('Pragma', 'no-cache');
    trySetResponseHeader('Vary', 'Cookie');

    const authEnv = isAuthEnvConfigured();
    const token = getCookie(ADMIN_SESSION_COOKIE_NAME);
    const authenticated = Boolean(verifySessionToken(token));

    return await buildPremiumDashboardData({
      authenticated,
      authConfigured: authEnv.ready,
      passwordConfigured: authEnv.passwordConfigured,
      secretConfigured: authEnv.secretConfigured,
      period: data.period,
    });
  });

export const adminRefreshPremiumDashboardFn = createServerFn({ method: 'POST' })
  .validator((data?: { period?: DashboardPeriod }) => ({
    period: normalizeDashboardPeriodInput(data?.period),
  }))
  .handler(
    async ({
      data,
    }): Promise<
      { ok: true; payload: PremiumDashboardPayload } | { ok: false; error: string }
    > => {
      trySetResponseHeader('Cache-Control', 'private, no-store');
      try {
        requireAdminSession();
        const authEnv = isAuthEnvConfigured();
        const payload = await buildPremiumDashboardData({
          authenticated: true,
          authConfigured: authEnv.ready,
          passwordConfigured: authEnv.passwordConfigured,
          secretConfigured: authEnv.secretConfigured,
          period: data.period,
          forceRefresh: true,
        });
        return { ok: true, payload };
      } catch (err) {
        if (err instanceof ServerAuthError) {
          trySetResponseStatus(err.status);
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Sessão administrativa expirada ou não autenticada.',
        };
      }
    }
  );

export const adminStartGumletImportFn = createServerFn({ method: 'POST' })
  .validator((data: { url: string }) => ({ url: String(data?.url ?? '') }))
  .handler(async ({ data }) => {
    try {
      requireAdminSession();
      const res = await startGumletImport(data.url);
      return res;
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao iniciar importação na Gumlet.',
      };
    }
  });

export const adminGetGumletAssetStatusFn = createServerFn({ method: 'POST' })
  .validator((data: { assetId: string }) => ({ assetId: String(data?.assetId ?? '') }))
  .handler(async ({ data }) => {
    try {
      requireAdminSession();
      const res = await getGumletAssetStatus(data.assetId);
      return res;
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao consultar status na Gumlet.',
      };
    }
  });

export const adminStartEpisodeGumletImportFn = createServerFn({ method: 'POST' })
  .validator((data: { episodeId: string; url: string }) => ({
    episodeId: String(data?.episodeId ?? ''),
    url: String(data?.url ?? ''),
  }))
  .handler(async ({ data }) => {
    try {
      requireAdminSession();
      if (!data.episodeId || !data.url) {
        return { ok: false, error: 'ID do episódio e URL M3U8 são obrigatórios.' };
      }
      const episode = await getEpisodeById(data.episodeId);
      if (!episode) {
        return { ok: false, error: 'Episódio não encontrado.' };
      }
      const res = await startGumletImport(data.url);
      if (!res.ok || !res.assetId) {
        return { ok: false, error: res.error || 'Falha ao iniciar importação na Gumlet.' };
      }
      await saveGumletMirrorAssetDb({
        episodeId: episode.id,
        assetId: res.assetId,
        sourceUrl: data.url,
        status: 'queued',
        progressPercent: 0,
      });
      return { ok: true, assetId: res.assetId, status: 'queued' };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao iniciar importação na Gumlet.',
      };
    }
  });

export const adminPollEpisodeGumletStatusFn = createServerFn({ method: 'POST' })
  .validator((data: { episodeId: string; assetId: string }) => ({
    episodeId: String(data?.episodeId ?? ''),
    assetId: String(data?.assetId ?? ''),
  }))
  .handler(async ({ data }) => {
    try {
      requireAdminSession();
      if (!data.episodeId || !data.assetId) {
        return { ok: false, error: 'ID do episódio e Asset ID são obrigatórios.' };
      }
      const episode = await getEpisodeById(data.episodeId);
      if (!episode) {
        return { ok: false, error: 'Episódio não encontrado.' };
      }
      const statusRes = await getGumletAssetStatus(data.assetId);
      if (!statusRes.ok) {
        return { ok: false, error: statusRes.error || 'Falha ao consultar status na Gumlet.' };
      }

      const status = statusRes.status ?? 'unknown';
      const progressPercent = typeof statusRes.progressPercent === 'number' ? statusRes.progressPercent : 0;

      await saveGumletMirrorAssetDb({
        episodeId: data.episodeId,
        assetId: data.assetId,
        sourceUrl: '',
        status,
        playbackUrl: statusRes.playbackUrl,
        errorMessage: statusRes.error,
        progressPercent,
      });

      if (status === 'ready' && statusRes.playbackUrl) {
        await saveGumletMirrorToEpisodeDb(episode.id, statusRes.playbackUrl);
        await invalidatePublicEpisodeD1Cache(episode.id);
      }

      return {
        ok: true,
        status,
        playbackUrl: statusRes.playbackUrl,
        progressPercent,
        error: statusRes.error,
      };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao consultar status na Gumlet.',
      };
    }
  });

export const adminGetEpisodeGumletStatusFn = createServerFn({ method: 'POST' })
  .validator((data: { episodeId: string }) => ({
    episodeId: String(data?.episodeId ?? ''),
  }))
  .handler(async ({ data }) => {
    try {
      requireAdminSession();
      if (!data.episodeId) {
        return { ok: false, error: 'ID do episódio é obrigatório.' };
      }
      const asset = await getGumletMirrorAssetByEpisodeIdDb(data.episodeId);
      return { ok: true, asset };
    } catch (err) {
      if (err instanceof ServerAuthError) {
        trySetResponseStatus(err.status);
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Falha ao consultar status Gumlet do episódio.',
      };
    }
  });






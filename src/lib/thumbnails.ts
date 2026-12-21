import crypto from 'node:crypto';
import ImageKit, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  AuthenticationError,
  BadRequestError,
  PermissionDeniedError,
  RateLimitError,
  toFile,
} from '@imagekit/nodejs';
import { verifyAdminRequest } from '@/lib/auth';
import { resolveBunnyStreamSource } from '@/lib/bunny';
import { getEpisodeById, isDatabaseConfigured, type PlayerEpisode } from '@/lib/db';
import {
  isValidEpisodeIdFormat,
  verifyEpisodeIdReservationToken,
} from '@/lib/episode-reservation';
import {
  buildSignedProxyPath,
  createProxyExpirableSignature,
  createProxyOriginSignature,
  createProxyRefererSignature,
  createProxySignature,
  createProxyUserAgentSignature,
  getStableProxyExpiry,
} from '@/lib/proxy-signing';
import { resolveUpstreamReferer } from '@/lib/stream-proxy';
import {
  buildIncompatibleEmbedMessage,
  MAX_THUMBNAIL_UPLOAD_BYTES,
  pickBestThumbnailCandidate,
  type ThumbnailSourceInput,
  type ThumbnailSourcePlan,
} from '@/lib/thumbnail-utils';
import {
  type ExplicitSourceKind,
  hasExpirableHlsTokens,
  isGoogleVideoUrl,
  isLatencywriterUplinkUrl,
  isR2StorageUrl,
  isVercelBlobUrl,
} from '@/lib/video-sources';

export type SupportedThumbnailMime = 'image/jpeg' | 'image/webp' | 'image/png';

const MIME_TO_EXT: Record<SupportedThumbnailMime, 'jpg' | 'webp' | 'png'> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/png': 'png',
};

const IMAGEKIT_UPLOAD_TIMEOUT_MS = 15_000;
const THUMBNAIL_UPLOAD_WINDOW_MS = 60_000;
const THUMBNAIL_UPLOAD_MAX_PER_WINDOW = 20;
const THUMBNAIL_DEDUPE_TTL_MS = 60_000;
const THUMBNAIL_DEDUPE_MAX_ENTRIES = 100;
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;

export interface ThumbnailProxySignOptions {
  customReferer?: string | null;
  customOrigin?: string | null;
  customUserAgent?: string | null;
  expirable?: boolean;
}

export function resolveProxyUrlWithOptionalWorker(
  targetUrl: string,
  workerBaseEnv = process.env.WORKER_BASE,
  nowSeconds = Math.floor(Date.now() / 1000),
  options?: ThumbnailProxySignOptions
): string {
  const cleanRef = typeof options?.customReferer === 'string' ? options.customReferer.trim() : '';
  const cleanOrig = typeof options?.customOrigin === 'string' ? options.customOrigin.trim() : '';
  const cleanUa = typeof options?.customUserAgent === 'string' ? options.customUserAgent.trim() : '';
  const effectiveExpirable =
    Boolean(options?.expirable) ||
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
      // Fallback para /api/proxy/stream local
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

export function detectImageMagicMime(bytes: Uint8Array): SupportedThumbnailMime | null {
  if (!bytes || bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

export interface ImageKitThumbnailTarget {
  folder: string;
  fileName: string;
  useUniqueFileName: boolean;
  overwriteFile: boolean;
  fullPath: string;
}

function sanitizeAnimeSlug(animeName: string | null | undefined): string {
  const rawAnime = typeof animeName === 'string' ? animeName.trim() : '';
  const animeSlug = rawAnime
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

  return animeSlug || 'sem-anime';
}

function sanitizeEpisodeIdSegment(episodeId: string | null | undefined): string {
  const rawEpId = typeof episodeId === 'string' ? episodeId.trim() : '';
  return rawEpId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

function sanitizeThumbnailVersionSegment(version: string | null | undefined): string {
  const rawVersion = typeof version === 'string' ? version.trim() : '';
  return rawVersion.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
}

let lastThumbnailVersionMs = 0;

export function generateThumbnailVersionToken(nowMs = Date.now()): string {
  const monotonicMs = nowMs > lastThumbnailVersionMs ? nowMs : lastThumbnailVersionMs + 1;
  lastThumbnailVersionMs = monotonicMs;
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${monotonicMs}-${suffix}`;
}

export function buildThumbnailBlobPathname(
  animeName: string | null | undefined,
  episodeId: string | null | undefined,
  ext: 'jpg' | 'webp' | 'png' = 'jpg'
): string {
  const animeSegment = sanitizeAnimeSlug(animeName);
  const safeEpId = sanitizeEpisodeIdSegment(episodeId) || 'novo';
  return `thumbnails/${animeSegment}/${safeEpId}.${ext}`;
}

export function buildImageKitThumbnailTarget(
  animeName: string | null | undefined,
  episodeId: string | null | undefined,
  ext: 'jpg' | 'webp' | 'png' = 'webp',
  version?: string | null
): ImageKitThumbnailTarget {
  const animeSegment = sanitizeAnimeSlug(animeName);
  const safeEpId = sanitizeEpisodeIdSegment(episodeId);
  const folder = `/thumbnails/${animeSegment}`;

  if (safeEpId) {
    const safeVersion = sanitizeThumbnailVersionSegment(version) || generateThumbnailVersionToken();
    const fileName = `episode-${safeEpId}-${safeVersion}.${ext}`;
    return {
      folder,
      fileName,
      useUniqueFileName: false,
      overwriteFile: true,
      fullPath: `${folder}/${fileName}`,
    };
  }

  const fileName = `episode-novo.${ext}`;
  return {
    folder,
    fileName,
    useUniqueFileName: true,
    overwriteFile: false,
    fullPath: `${folder}/${fileName}`,
  };
}

export function resolveImageKitUploadMaxRetries(
  target: Pick<ImageKitThumbnailTarget, 'useUniqueFileName' | 'overwriteFile'>
): number {
  // O SDK @imagekit/nodejs v7.15.0 não envia Idempotency-Key em uploads:
  // 1) Para useUniqueFileName: true, retry automático pode criar arquivos duplicados em timeout -> maxRetries: 0.
  // 2) Para nomes versionados determinísticos (episode-<id>-<versao>.<ext> + overwriteFile: true),
  //    1 retry automático escreve no mesmo caminho versionado sem sobrescrever a URL já publicada no Neon.
  if (target.useUniqueFileName) {
    return 0;
  }
  return target.overwriteFile ? 1 : 0;
}

export interface ResolveThumbnailSourceInput {
  episodeId?: string | null;
  videoUrl?: string | null;
  sourceKind?: ExplicitSourceKind | '' | null;
  sourceReferer?: string | null;
  forceProxy?: boolean | null;
}

export interface ResolveThumbnailSourceDeps {
  getEpisodeById?: (id: string) => Promise<PlayerEpisode | null>;
  isDbConfigured?: () => boolean;
  resolveBunny?: typeof resolveBunnyStreamSource;
  signProxyUrl?: (targetUrl: string, options?: ThumbnailProxySignOptions) => string;
}

function collectSourcesFromEpisode(ep: PlayerEpisode): ThumbnailSourceInput[] {
  const slots: Array<{
    slot: 1 | 2 | 3 | 4 | 5;
    url: string | null | undefined;
    kind: ExplicitSourceKind | null | undefined;
    isMirror: boolean | null | undefined;
    forceProxy: boolean | null | undefined;
    sourceReferer: string | null | undefined;
  }> = [
    {
      slot: 1,
      url: ep.video_url,
      kind: ep.source_kind,
      isMirror: ep.is_mirror,
      forceProxy: ep.force_proxy,
      sourceReferer: ep.source_referer,
    },
    {
      slot: 2,
      url: ep.video_url_2,
      kind: ep.source_kind_2,
      isMirror: ep.is_mirror_2,
      forceProxy: ep.force_proxy_2,
      sourceReferer: ep.source_referer_2,
    },
    {
      slot: 3,
      url: ep.video_url_3,
      kind: ep.source_kind_3,
      isMirror: ep.is_mirror_3,
      forceProxy: ep.force_proxy_3,
      sourceReferer: ep.source_referer_3,
    },
    {
      slot: 4,
      url: ep.video_url_4,
      kind: ep.source_kind_4,
      isMirror: ep.is_mirror_4,
      forceProxy: ep.force_proxy_4,
      sourceReferer: ep.source_referer_4,
    },
    {
      slot: 5,
      url: ep.video_url_5,
      kind: ep.source_kind_5,
      isMirror: ep.is_mirror_5,
      forceProxy: ep.force_proxy_5,
      sourceReferer: ep.source_referer_5,
    },
  ];

  return slots
    .filter(
      (
        item
      ): item is {
        slot: 1 | 2 | 3 | 4 | 5;
        url: string;
        kind: ExplicitSourceKind | null | undefined;
        isMirror: boolean | null | undefined;
        forceProxy: boolean | null | undefined;
        sourceReferer: string | null | undefined;
      } => Boolean(item.url && item.url.trim())
    )
    .map((item) => ({
      slot: item.slot,
      url: item.url.trim(),
      kind: item.kind ?? null,
      isMirror: Boolean(item.isMirror || isVercelBlobUrl(item.url)),
      forceProxy: typeof item.forceProxy === 'boolean' ? item.forceProxy : null,
      sourceReferer: typeof item.sourceReferer === 'string' && item.sourceReferer.trim()
        ? item.sourceReferer.trim()
        : null,
    }));
}

function getSafeHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export async function resolveThumbnailSourceForAdmin(
  input: ResolveThumbnailSourceInput,
  deps: ResolveThumbnailSourceDeps = {}
): Promise<ThumbnailSourcePlan> {
  const candidateSources: ThumbnailSourceInput[] = [];
  let loadedEpisode: PlayerEpisode | null = null;

  const episodeId = input.episodeId?.trim();
  const dbReady = deps.isDbConfigured ? deps.isDbConfigured() : isDatabaseConfigured();
  if (episodeId && dbReady) {
    const loadEp = deps.getEpisodeById ?? getEpisodeById;
    try {
      loadedEpisode = await loadEp(episodeId);
    } catch {
      // Continua usando a URL informada no formulário caso o lookup falhe
      loadedEpisode = null;
    }
  }

  const formVideoUrl = input.videoUrl?.trim();
  if (formVideoUrl) {
    const formHost = getSafeHostname(formVideoUrl);
    const matchingEpisodeSource =
      loadedEpisode && formHost
        ? collectSourcesFromEpisode(loadedEpisode).find(
            (src) => getSafeHostname(src.url) === formHost
          )
        : undefined;
    const explicitFormReferer =
      typeof input.sourceReferer === 'string' && input.sourceReferer.trim()
        ? input.sourceReferer.trim()
        : null;
    const explicitFormForceProxy =
      typeof input.forceProxy === 'boolean' ? input.forceProxy : null;

    candidateSources.push({
      slot: 1,
      url: formVideoUrl,
      kind: input.sourceKind || null,
      isMirror: isVercelBlobUrl(formVideoUrl),
      isFormSource: true,
      forceProxy: explicitFormForceProxy ?? matchingEpisodeSource?.forceProxy ?? null,
      sourceReferer: explicitFormReferer ?? matchingEpisodeSource?.sourceReferer ?? null,
    });
  }

  if (loadedEpisode) {
    candidateSources.push(...collectSourcesFromEpisode(loadedEpisode));
  }

  const picked = pickBestThumbnailCandidate(candidateSources);
  if (!picked) {
    return {
      ok: false,
      mode: 'incompatible',
      sourceKind: 'unknown',
      sourceLabel: 'Nenhuma fonte válida',
      sourceUrl: '',
      directUrl: null,
      proxyUrl: null,
      blobPreferred: false,
      reason: 'Informe uma URL de vídeo válida antes de gerar thumbnails.',
    };
  }

  const DIRECT_CAPTURE_CUSTOM_HEADERS_MESSAGE =
    'Esta fonte exige headers personalizados (Referer, Origin ou User-Agent) não suportados na captura direta pelo navegador. Cadastre a thumbnail manualmente.';

  let customRefererForProxy = picked.customReferer ?? null;
  if (customRefererForProxy && !picked.rawUrl.includes('|')) {
    try {
      const defaultRef = resolveUpstreamReferer(new URL(picked.resolvedUrl));
      if (customRefererForProxy === defaultRef) {
        customRefererForProxy = null;
      }
    } catch {
      // Ignora URL inválida ao comparar Referer padrão
    }
  }
  const customOriginForProxy = picked.customOrigin ?? null;
  const customUserAgentForProxy = picked.customUserAgent ?? null;
  const hasCustomProxyHeaders = Boolean(
    customRefererForProxy || customOriginForProxy || customUserAgentForProxy
  );
  const isExpirableTarget = (targetUrl: string, forceExpirable = false): boolean =>
    forceExpirable ||
    Boolean(picked.isExpirable) ||
    isR2StorageUrl(targetUrl) ||
    isGoogleVideoUrl(targetUrl) ||
    isLatencywriterUplinkUrl(targetUrl) ||
    hasExpirableHlsTokens(targetUrl);

  if (picked.kind === 'bunny' && picked.requiresServerResolve) {
    const resolveBunny = deps.resolveBunny ?? resolveBunnyStreamSource;
    try {
      const bunnyRes = await resolveBunny(picked.rawUrl);
      if (bunnyRes.ok && bunnyRes.hlsUrl) {
        if (hasCustomProxyHeaders) {
          return {
            ok: false,
            mode: 'incompatible',
            sourceKind: 'hls',
            sourceLabel: 'Bunny Stream · HLS',
            sourceUrl: bunnyRes.hlsUrl,
            directUrl: null,
            proxyUrl: null,
            blobPreferred: false,
            preferDirect: false,
            reason: DIRECT_CAPTURE_CUSTOM_HEADERS_MESSAGE,
          };
        }
        return {
          ok: true,
          mode: 'hls',
          sourceKind: 'hls',
          sourceLabel: 'Bunny Stream · HLS',
          sourceUrl: bunnyRes.hlsUrl,
          directUrl: bunnyRes.hlsUrl,
          proxyUrl: null,
          blobPreferred: false,
          preferDirect: true,
          isExpirable: isExpirableTarget(
            bunnyRes.hlsUrl,
            hasExpirableHlsTokens(bunnyRes.hlsUrl)
          ),
        };
      }
      return {
        ok: false,
        mode: 'incompatible',
        sourceKind: 'bunny',
        sourceLabel: picked.formatLabel,
        sourceUrl: picked.rawUrl,
        directUrl: null,
        proxyUrl: null,
        blobPreferred: false,
        reason:
          bunnyRes.reason ||
          buildIncompatibleEmbedMessage('Bunny Stream protegido'),
      };
    } catch {
      return {
        ok: false,
        mode: 'incompatible',
        sourceKind: 'bunny',
        sourceLabel: picked.formatLabel,
        sourceUrl: picked.rawUrl,
        directUrl: null,
        proxyUrl: null,
        blobPreferred: false,
        reason: buildIncompatibleEmbedMessage('Bunny Stream'),
      };
    }
  }

  if (picked.kind === 'iframe') {
    let hostHint = '';
    try {
      hostHint = new URL(picked.resolvedUrl).hostname;
    } catch {
      hostHint = '';
    }
    return {
      ok: false,
      mode: 'incompatible',
      sourceKind: 'iframe',
      sourceLabel: picked.formatLabel,
      sourceUrl: picked.resolvedUrl,
      directUrl: null,
      proxyUrl: null,
      blobPreferred: false,
      reason: buildIncompatibleEmbedMessage(hostHint),
    };
  }

  if (hasCustomProxyHeaders) {
    return {
      ok: false,
      mode: 'incompatible',
      sourceKind: picked.kind,
      sourceLabel: picked.formatLabel,
      sourceUrl: picked.resolvedUrl,
      directUrl: null,
      proxyUrl: null,
      blobPreferred: picked.isBlob,
      preferDirect: false,
      reason: DIRECT_CAPTURE_CUSTOM_HEADERS_MESSAGE,
    };
  }

  if (picked.kind === 'hls') {
    // Captura direta apenas (inclui Gumlet, Mux, AniStream, BCDN, Latencywriter e demais HLS sem headers personalizados),
    // desacoplada de force_proxy para não consumir requisições do Worker de vídeo.
    return {
      ok: true,
      mode: 'hls',
      sourceKind: 'hls',
      sourceLabel: picked.formatLabel,
      sourceUrl: picked.resolvedUrl,
      directUrl: picked.resolvedUrl,
      proxyUrl: null,
      blobPreferred: picked.isBlob,
      preferDirect: true,
      isExpirable: isExpirableTarget(picked.resolvedUrl),
    };
  }

  // mp4 or webm — captura direta apenas, desacoplada de force_proxy.
  return {
    ok: true,
    mode: 'direct',
    sourceKind: picked.kind,
    sourceLabel: picked.formatLabel,
    sourceUrl: picked.resolvedUrl,
    directUrl: picked.resolvedUrl,
    proxyUrl: null,
    blobPreferred: picked.isBlob,
    preferDirect: true,
    isExpirable: isExpirableTarget(picked.resolvedUrl),
  };
}

export interface ImageKitUploadInput {
  bytes: Uint8Array;
  mimeType: SupportedThumbnailMime;
  folder: string;
  fileName: string;
  useUniqueFileName: boolean;
  overwriteFile: boolean;
  maxRetries?: number;
  privateKey: string;
  urlEndpoint: string;
}

export interface ImageKitUploadResult {
  url?: string | null;
  fileId?: string | null;
  filePath?: string | null;
  versionInfo?: {
    id?: string | null;
    name?: string | null;
  } | null;
}

export interface ThumbnailUploadDeps {
  verifyAdmin?: typeof verifyAdminRequest;
  uploadToImageKit?: (input: ImageKitUploadInput) => Promise<ImageKitUploadResult>;
  verifyEpisodeExists?: (episodeId: string) => Promise<boolean>;
  isDbConfigured?: () => boolean;
  imagekitPrivateKey?: string;
  imagekitUrlEndpoint?: string;
  enableDedupe?: boolean;
  enableRateLimit?: boolean;
}

interface UploadRateLimitEntry {
  count: number;
  windowStart: number;
}

interface CachedThumbnailUploadEntry {
  url: string;
  fileId: string | null;
  pathname: string;
  expiresAt: number;
}

// Soft per-instance burst limiter (Vercel Serverless scales horizontally;
// primary protection remains authenticated admin session + CSRF validation).
const uploadRateLimitMap = new Map<string, UploadRateLimitEntry>();
const recentUploadCache = new Map<string, CachedThumbnailUploadEntry>();
let lastFallbackCacheVersionMs = 0;

function getMonotonicFallbackCacheVersion(nowMs = Date.now()): string {
  const uniqueMs = nowMs > lastFallbackCacheVersionMs ? nowMs : lastFallbackCacheVersionMs + 1;
  lastFallbackCacheVersionMs = uniqueMs;
  return String(uniqueMs);
}

export function resetThumbnailUploadGuards(): void {
  uploadRateLimitMap.clear();
  recentUploadCache.clear();
  lastFallbackCacheVersionMs = 0;
  lastThumbnailVersionMs = 0;
}

function getUploadClientKey(request: Request): string {
  const forwardedFor = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip')?.trim();
  const ip = forwardedFor || realIp || 'unknown';
  const sessionCookie = request.headers.get('cookie') ?? '';
  const sessionFingerprint = sessionCookie
    ? crypto.createHash('sha256').update(sessionCookie).digest('hex').slice(0, 12)
    : 'nosession';
  return `${ip}:${sessionFingerprint}`;
}

function checkThumbnailUploadRateLimit(
  clientKey: string,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSeconds?: number } {
  const entry = uploadRateLimitMap.get(clientKey);
  if (!entry || nowMs - entry.windowStart >= THUMBNAIL_UPLOAD_WINDOW_MS) {
    uploadRateLimitMap.set(clientKey, { count: 1, windowStart: nowMs });
    return { allowed: true };
  }

  if (entry.count >= THUMBNAIL_UPLOAD_MAX_PER_WINDOW) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((THUMBNAIL_UPLOAD_WINDOW_MS - (nowMs - entry.windowStart)) / 1000)
    );
    return { allowed: false, retryAfterSeconds };
  }

  entry.count += 1;
  return { allowed: true };
}

function parseConfiguredImageKitEndpoint(rawEndpoint: string | undefined): URL | null {
  const trimmed = rawEndpoint?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function normalizeAndValidateImageKitUrl(
  rawUrl: string | null | undefined,
  configuredEndpoint: string,
  cacheVersion?: string | null
): string | null {
  const endpointUrl = parseConfiguredImageKitEndpoint(configuredEndpoint);
  if (!endpointUrl) return null;

  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== 'https:' || parsedUrl.origin !== endpointUrl.origin) {
    return null;
  }

  const endpointBasePath = endpointUrl.pathname.replace(/\/+$/, '');
  const expectedPrefix = endpointBasePath ? `${endpointBasePath}/` : '/';
  if (!parsedUrl.pathname.startsWith(expectedPrefix)) {
    return null;
  }

  const cleanVersion = typeof cacheVersion === 'string' ? cacheVersion.trim() : '';
  if (cleanVersion) {
    parsedUrl.searchParams.set('v', cleanVersion);
  }

  return parsedUrl.toString();
}

export async function defaultUploadToImageKit(
  input: ImageKitUploadInput,
  deps: { fetch?: typeof globalThis.fetch } = {}
): Promise<ImageKitUploadResult> {
  const maxRetries =
    typeof input.maxRetries === 'number' && Number.isInteger(input.maxRetries) && input.maxRetries >= 0
      ? input.maxRetries
      : resolveImageKitUploadMaxRetries(input);

  const client = new ImageKit({
    privateKey: input.privateKey,
    timeout: IMAGEKIT_UPLOAD_TIMEOUT_MS,
    maxRetries,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });

  const file = await toFile(Buffer.from(input.bytes), input.fileName, {
    type: input.mimeType,
  });

  return client.files.upload(
    {
      file,
      fileName: input.fileName,
      folder: input.folder,
      useUniqueFileName: input.useUniqueFileName,
      overwriteFile: input.overwriteFile,
    },
    {
      timeout: IMAGEKIT_UPLOAD_TIMEOUT_MS,
      maxRetries,
    }
  );
}

function mapImageKitUploadError(err: unknown): { status: number; message: string } {
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError) {
    return {
      status: 502,
      message: 'Falha de autenticação com o serviço de armazenamento de imagens.',
    };
  }
  if (err instanceof RateLimitError) {
    return {
      status: 429,
      message: 'Limite temporário de envios atingido no serviço de imagens. Tente novamente em instantes.',
    };
  }
  if (
    err instanceof APIConnectionTimeoutError ||
    (err instanceof Error && err.name === 'AbortError')
  ) {
    return {
      status: 504,
      message: 'Tempo limite esgotado ao enviar a thumbnail para o ImageKit.',
    };
  }
  if (err instanceof APIConnectionError) {
    return {
      status: 502,
      message: 'Erro de rede ao conectar com o serviço de imagens. Tente novamente.',
    };
  }
  if (err instanceof BadRequestError) {
    return {
      status: 400,
      message: 'O serviço de imagens rejeitou o arquivo enviado.',
    };
  }
  if (err instanceof APIError) {
    if (err.status === 401 || err.status === 403) {
      return {
        status: 502,
        message: 'Falha de autenticação com o serviço de armazenamento de imagens.',
      };
    }
    if (err.status === 429) {
      return {
        status: 429,
        message: 'Limite temporário de envios atingido no serviço de imagens. Tente novamente em instantes.',
      };
    }
  }
  return {
    status: 502,
    message: 'Falha ao enviar thumbnail para o ImageKit. Tente novamente.',
  };
}

export async function handleThumbnailUploadRequest(
  request: Request,
  deps: ThumbnailUploadDeps = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST') {
    return Response.json(
      { ok: false, success: false, error: 'Método não permitido. Use POST.' },
      { status: 405, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const checkAdmin = deps.verifyAdmin ?? verifyAdminRequest;
  const auth = checkAdmin(request);

  if (!auth.sameOrigin) {
    return Response.json(
      { ok: false, success: false, error: 'Origem da requisição não permitida.' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (!auth.authenticated) {
    return Response.json(
      { ok: false, success: false, error: 'Sessão administrativa expirada ou não autenticada.' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (deps.enableRateLimit !== false) {
    const rate = checkThumbnailUploadRateLimit(getUploadClientKey(request));
    if (!rate.allowed) {
      return Response.json(
        {
          ok: false,
          success: false,
          error: 'Muitos envios consecutivos de thumbnail. Aguarde alguns segundos antes de tentar novamente.',
        },
        {
          status: 429,
          headers: {
            'Cache-Control': 'no-store',
            'Retry-After': String(rate.retryAfterSeconds ?? 60),
          },
        }
      );
    }
  }

  const contentTypeRaw = request.headers.get('content-type') ?? '';
  const mediaType = contentTypeRaw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'multipart/form-data') {
    return Response.json(
      {
        ok: false,
        success: false,
        error: 'Content-Type inválido. Utilize multipart/form-data com o arquivo de imagem.',
      },
      { status: 415, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const privateKey = (deps.imagekitPrivateKey ?? process.env.IMAGEKIT_PRIVATE_KEY ?? '').trim();
  const rawEndpoint = (deps.imagekitUrlEndpoint ?? process.env.IMAGEKIT_URL_ENDPOINT ?? '').trim();
  const endpointUrl = parseConfiguredImageKitEndpoint(rawEndpoint);

  if (!privateKey || !endpointUrl) {
    return Response.json(
      {
        ok: false,
        success: false,
        error: 'Armazenamento de thumbnails no ImageKit não configurado no servidor.',
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredSize = Number.parseInt(contentLengthHeader, 10);
    if (
      Number.isFinite(declaredSize) &&
      declaredSize > MAX_THUMBNAIL_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES
    ) {
      return Response.json(
        {
          ok: false,
          success: false,
          error: `Imagem excede o limite máximo de ${Math.round(MAX_THUMBNAIL_UPLOAD_BYTES / 1024)} KB.`,
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json(
      { ok: false, success: false, error: 'Envio inválido. Utilize multipart/form-data com o arquivo de imagem.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const fileEntry = formData.get('file');
  if (!fileEntry || typeof fileEntry === 'string' || typeof fileEntry.arrayBuffer !== 'function') {
    return Response.json(
      { ok: false, success: false, error: 'Arquivo de thumbnail ausente no envio.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (fileEntry.size <= 0 || fileEntry.size > MAX_THUMBNAIL_UPLOAD_BYTES) {
    return Response.json(
      {
        ok: false,
        success: false,
        error: `Imagem inválida ou excede o limite de ${Math.round(MAX_THUMBNAIL_UPLOAD_BYTES / 1024)} KB.`,
      },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const bytes = new Uint8Array(await fileEntry.arrayBuffer());
  if (bytes.length <= 0 || bytes.length > MAX_THUMBNAIL_UPLOAD_BYTES) {
    return Response.json(
      { ok: false, success: false, error: 'Tamanho do arquivo de thumbnail fora dos limites permitidos.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const verifiedMime = detectImageMagicMime(bytes);
  if (!verifiedMime) {
    return Response.json(
      { ok: false, success: false, error: 'Formato de imagem não suportado. Use JPEG, WebP ou PNG.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const animeNameRaw = formData.get('animeName');
  const episodeIdRaw = formData.get('episodeId');
  const reservationTokenRaw = formData.get('reservationToken');

  const rawEpisodeIdTrimmed = typeof episodeIdRaw === 'string' ? episodeIdRaw.trim() : '';
  const rawReservationToken =
    typeof reservationTokenRaw === 'string' ? reservationTokenRaw.trim() : '';

  if (rawEpisodeIdTrimmed && !isValidEpisodeIdFormat(rawEpisodeIdTrimmed)) {
    return Response.json(
      { ok: false, success: false, error: 'ID de episódio inválido para envio de thumbnail.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (rawReservationToken) {
    if (!rawEpisodeIdTrimmed || !verifyEpisodeIdReservationToken(rawEpisodeIdTrimmed, rawReservationToken)) {
      return Response.json(
        {
          ok: false,
          success: false,
          error: 'Reserva de ID inválida ou expirada para envio de thumbnail.',
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  } else if (rawEpisodeIdTrimmed) {
    const dbReady = deps.isDbConfigured ? deps.isDbConfigured() : isDatabaseConfigured();
    if (dbReady) {
      const checkExists =
        deps.verifyEpisodeExists ?? (async (id: string) => Boolean(await getEpisodeById(id)));
      const exists = await checkExists(rawEpisodeIdTrimmed);
      if (!exists) {
        return Response.json(
          {
            ok: false,
            success: false,
            error: 'Episódio não encontrado ou reserva de ID ausente para envio de thumbnail.',
          },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }
  }

  const animeNameStr = typeof animeNameRaw === 'string' ? animeNameRaw : '';
  const animeSlug = sanitizeAnimeSlug(animeNameStr);
  const logicalTargetKey = `/thumbnails/${animeSlug}/${rawEpisodeIdTrimmed || 'novo'}.${MIME_TO_EXT[verifiedMime]}`;

  const dedupeEnabled = deps.enableDedupe !== false;
  const dedupeKey = dedupeEnabled
    ? crypto
        .createHash('sha256')
        .update(endpointUrl.toString())
        .update('|')
        .update(logicalTargetKey)
        .update('|')
        .update(verifiedMime)
        .update('|')
        .update(bytes)
        .digest('hex')
    : null;

  if (dedupeKey) {
    const cached = recentUploadCache.get(dedupeKey);
    if (cached && cached.expiresAt > Date.now()) {
      return Response.json(
        {
          ok: true,
          success: true,
          url: cached.url,
          fileId: cached.fileId,
          pathname: cached.pathname,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (cached) {
      recentUploadCache.delete(dedupeKey);
    }
  }

  const target = buildImageKitThumbnailTarget(
    animeNameStr,
    rawEpisodeIdTrimmed,
    MIME_TO_EXT[verifiedMime]
  );
  const maxRetries = resolveImageKitUploadMaxRetries(target);

  const upload = deps.uploadToImageKit ?? defaultUploadToImageKit;
  try {
    const result = await upload({
      bytes,
      mimeType: verifiedMime,
      folder: target.folder,
      fileName: target.fileName,
      useUniqueFileName: target.useUniqueFileName,
      overwriteFile: target.overwriteFile,
      maxRetries,
      privateKey,
      urlEndpoint: endpointUrl.toString().replace(/\/+$/, ''),
    });

    const rawVersionId = typeof result.versionInfo?.id === 'string' ? result.versionInfo.id.trim() : '';
    const cacheVersion = target.overwriteFile
      ? rawVersionId || getMonotonicFallbackCacheVersion()
      : null;

    const validatedUrl = normalizeAndValidateImageKitUrl(
      result.url,
      endpointUrl.toString(),
      cacheVersion
    );

    if (!validatedUrl) {
      return Response.json(
        {
          ok: false,
          success: false,
          error: 'O serviço de imagens retornou uma URL inválida ou incompatível com o endpoint configurado.',
        },
        { status: 502, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const fileId = typeof result.fileId === 'string' && result.fileId.trim() ? result.fileId.trim() : null;
    const pathname =
      typeof result.filePath === 'string' && result.filePath.trim()
        ? result.filePath.trim().replace(/^\/+/, '')
        : target.fullPath.replace(/^\/+/, '');

    if (dedupeKey) {
      if (recentUploadCache.size >= THUMBNAIL_DEDUPE_MAX_ENTRIES) {
        const oldestKey = recentUploadCache.keys().next().value;
        if (oldestKey) recentUploadCache.delete(oldestKey);
      }
      recentUploadCache.set(dedupeKey, {
        url: validatedUrl,
        fileId,
        pathname,
        expiresAt: Date.now() + THUMBNAIL_DEDUPE_TTL_MS,
      });
    }

    return Response.json(
      {
        ok: true,
        success: true,
        url: validatedUrl,
        fileId,
        pathname,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const mapped = mapImageKitUploadError(err);
    return Response.json(
      {
        ok: false,
        success: false,
        error: mapped.message,
      },
      { status: mapped.status, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

import {
  buildSignedProxyPath,
  MAX_HLS_REWRITE_DEPTH,
  rewriteM3u8Playlist,
  verifyProxyDepth,
  verifyProxyExpirable,
  verifyProxyOrigin,
  verifyProxyReferer,
  verifyProxySignature,
  verifyProxyUserAgent,
} from '@/lib/proxy-signing';
import { isAllowedProxyMediaUrl, safeFetchWithRedirects } from '@/lib/ssrf';
import {
  DIRECT_MEDIA_HOSTS,
  extractExpirableTokenRemainingSeconds,
  hasExpirableHlsTokens,
  isBCdnHost,
  isDirectMediaHost,
  isGoogleVideoPlaybackUrl,
  isGoogleVideoUrl,
  isLatencywriterUplinkHost,
  isLatencywriterUplinkUrl,
  isMaximaimgHost,
  isMywallpaperHost,
  isRemoteControlMp4Url,
  isR2StorageHost,
  isR2StorageUrl,
  validateHttpUrl,
} from '@/lib/video-sources';

export { DIRECT_MEDIA_HOSTS, isDirectMediaHost, isMywallpaperHost };
const MAX_PROXY_URL_LENGTH = 8192;
const BCDN_PROXY_UPSTREAM_TIMEOUT_MS = 12000;
const MYWALLPAPER_PROXY_UPSTREAM_TIMEOUT_MS = 12000;

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_ANITUBE_BIZ_REFERER = 'https://www.anitube.biz/';
export const LEGACY_MAXIMAIMG_REFERER = 'https://api.anivideo.net/';
export const DEFAULT_COEMPREGOS_REFERER = 'https://www.coempregos.com.br/';
export const ANIDRIVE_ORIGIN = 'https://anidrive.click';
export const ANIDRIVE_REFERER = 'https://anidrive.click/';
export const LEARNED_REFERER_TTL_SECONDS = 15 * 60; // 15 minutos
const MAX_LEARNED_REFERER_ENTRIES = 256;
const EXTM3U_BYTES = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55] as const; // "#EXTM3U"
const MAX_PEEK_BYTES = 512;
const WAF_BLOCKED_PATTERN = /Attention Required!|you have been blocked/i;
const CF_CHALLENGE_PATTERN = /just a moment|checking your browser|enable javascript and cookies/i;

export type ProxyResourceType = 'manifest' | 'level' | 'segment' | 'key';
export type ProxyNetworkFailureKind = 'timeout' | 'dns_error' | 'connection_error' | 'network_error';

export interface ProxyErrorMeta {
  provider?: 'anidrive' | null;
  resource?: ProxyResourceType | null;
  upstreamStatus?: number | null;
  proxyStatus?: number | null;
  errorCode?: string | null;
  failureKind?: ProxyNetworkFailureKind | null;
  cfRay?: string | null;
  cfMitigated?: string | null;
}

export function isAnidriveHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'anidrive.click' || lower === 'static.anidrive.click';
}

export function isWafBlockedBody(bodyText: string): boolean {
  return WAF_BLOCKED_PATTERN.test(bodyText) || CF_CHALLENGE_PATTERN.test(bodyText);
}

function sanitizeDiagnosticHeaderValue(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > 128 ? cleaned.slice(0, 128) : cleaned;
}

export function extractSafeCfDiagnosticHeaders(headers: Headers): {
  cfRay: string | null;
  cfMitigated: string | null;
} {
  return {
    cfRay: sanitizeDiagnosticHeaderValue(headers.get('cf-ray')),
    cfMitigated: sanitizeDiagnosticHeaderValue(headers.get('cf-mitigated')),
  };
}

export function isWafBlockedResponse(headers: Headers, bodyText: string): boolean {
  const mitigated = headers.get('cf-mitigated')?.trim().toLowerCase();
  if (mitigated === 'challenge' || mitigated === 'block') return true;
  return isWafBlockedBody(bodyText);
}

export function classifyProxyResourceType(targetUrl: URL, depth = 0): ProxyResourceType {
  const lowerPath = targetUrl.pathname.toLowerCase();
  if (lowerPath.endsWith('.key')) return 'key';
  if (lowerPath.endsWith('.m3u8') || lowerPath.endsWith('.m3u')) {
    return depth > 0 ? 'level' : 'manifest';
  }
  return 'segment';
}

export function classifyProxyNetworkFailure(err: unknown): ProxyNetworkFailureKind {
  if (!err || typeof err !== 'object') return 'network_error';
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } };
  const name = (e.name ?? '').toLowerCase();
  const code = (e.code ?? e.cause?.code ?? '').toUpperCase();
  const message = `${e.message ?? ''} ${e.cause?.message ?? ''}`.toLowerCase();

  if (name === 'aborterror' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || message.includes('timeout') || message.includes('timed out')) {
    return 'timeout';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ESERVFAIL' || message.includes('enotfound') || message.includes('getaddrinfo')) {
    return 'dns_error';
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'UND_ERR_SOCKET' ||
    message.includes('econnrefused') ||
    message.includes('econnreset')
  ) {
    return 'connection_error';
  }
  return 'network_error';
}

function applyProxyMetaHeaders(headers: Headers, meta?: ProxyErrorMeta): void {
  if (!meta) return;
  const exposed = new Set([
    'Accept-Ranges',
    'Content-Length',
    'Content-Range',
    'X-Hikari-Proxy-Error',
    'X-Hikari-Upstream-Status',
    'X-Hikari-Resource',
    'X-Hikari-Provider',
    'CF-Ray',
    'CF-Mitigated',
  ]);
  if (meta.errorCode) headers.set('X-Hikari-Proxy-Error', meta.errorCode);
  if (typeof meta.upstreamStatus === 'number' && Number.isFinite(meta.upstreamStatus)) {
    headers.set('X-Hikari-Upstream-Status', String(meta.upstreamStatus));
  }
  if (meta.resource) headers.set('X-Hikari-Resource', meta.resource);
  if (meta.provider) headers.set('X-Hikari-Provider', meta.provider);
  if (meta.cfRay) headers.set('CF-Ray', meta.cfRay);
  if (meta.cfMitigated) headers.set('CF-Mitigated', meta.cfMitigated);
  headers.set('Access-Control-Expose-Headers', Array.from(exposed).join(', '));
}

function logProxyFailureDiagnostic(meta: ProxyErrorMeta): void {
  console.warn('[Hikari Player Proxy][diagnostic]', {
    provider: meta.provider ?? null,
    resource: meta.resource ?? null,
    upstreamStatus: meta.upstreamStatus ?? null,
    proxyStatus: meta.proxyStatus ?? null,
    errorCode: meta.errorCode ?? null,
    failureKind: meta.failureKind ?? null,
    cfRay: meta.cfRay ?? null,
    cfMitigated: meta.cfMitigated ?? null,
  });
}

export interface LearnedRefererStore {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string, ttlSeconds: number): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

interface LearnedRefererEntry {
  referer: string;
  expiresAtMs: number;
}

const learnedRefererMemory = new Map<string, LearnedRefererEntry>();

export function clearLearnedRefererCache(): void {
  learnedRefererMemory.clear();
}

function resolveRefererCacheEnvScope(): string {
  const vercelEnv = process.env.VERCEL_ENV?.trim().toLowerCase();
  if (vercelEnv) {
    if (vercelEnv === 'preview') {
      const vercelUrl = process.env.VERCEL_URL?.trim().toLowerCase();
      return vercelUrl ? `preview:${vercelUrl}` : 'preview';
    }
    return vercelEnv;
  }
  const nodeEnv = process.env.NODE_ENV?.trim().toLowerCase();
  return nodeEnv || 'default';
}

function buildLearnedRefererKey(envScope: string, hostname: string): string {
  return `${envScope}|${hostname}`;
}

function normalizeStoredReferer(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw === '') return '';
  const check = validateHttpUrl(raw);
  if (check.valid && check.normalizedUrl) {
    return check.normalizedUrl;
  }
  return null;
}

function createMemoryLearnedRefererStore(nowMs: () => number): LearnedRefererStore {
  return {
    get(key: string): string | null {
      const entry = learnedRefererMemory.get(key);
      if (!entry) return null;
      if (entry.expiresAtMs <= nowMs()) {
        learnedRefererMemory.delete(key);
        return null;
      }
      const normalized = normalizeStoredReferer(entry.referer);
      if (normalized === null) {
        learnedRefererMemory.delete(key);
        return null;
      }
      return normalized;
    },
    set(key: string, value: string, ttlSeconds: number): void {
      const normalized = normalizeStoredReferer(value);
      if (normalized === null || ttlSeconds <= 0) return;
      if (!learnedRefererMemory.has(key) && learnedRefererMemory.size >= MAX_LEARNED_REFERER_ENTRIES) {
        const oldestKey = learnedRefererMemory.keys().next().value;
        if (oldestKey !== undefined) {
          learnedRefererMemory.delete(oldestKey);
        }
      }
      learnedRefererMemory.set(key, {
        referer: normalized,
        expiresAtMs: nowMs() + ttlSeconds * 1000,
      });
    },
    delete(key: string): void {
      learnedRefererMemory.delete(key);
    },
  };
}

// isMywallpaperHost re-exportado de @/lib/video-sources

export function isCdnSubdomainHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  const labels = lower.split('.').filter(Boolean);
  if (labels.length < 2) return false;
  return labels.slice(0, -1).some((label) => label.startsWith('cdn-'));
}

function matchesRefererPattern(hostname: string, pattern: string): number {
  if (pattern.startsWith('cdn-*.')) {
    const suffix = pattern.slice('cdn-*.'.length);
    if (
      suffix &&
      isCdnSubdomainHost(hostname) &&
      (hostname === suffix || hostname.endsWith(`.${suffix}`))
    ) {
      return pattern.length;
    }
    return -1;
  }
  if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
    return pattern.length;
  }
  return -1;
}

function resolveUpstreamRefererMatch(
  targetUrl: URL,
  refererMapJson = process.env.PLAYER_REFERER_MAP,
  maximaimgReferer = process.env.PLAYER_MAXIMAIMG_REFERER
): { primary: string; matchedRule: boolean } {
  const hostname = targetUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (hostname === 'doce-de-leite-vegano.b-cdn.net') {
    return { primary: 'https://www.sbt.com.br/', matchedRule: true };
  }

  const rules = new Map<string, string>([
    ['animeflix.blog', 'https://animeflix.blog/'],
    ['www.animeflix.blog', 'https://animeflix.blog/'],
    ['maximaimg.online', maximaimgReferer?.trim() || DEFAULT_ANITUBE_BIZ_REFERER],
    ['mywallpaper-4k-image.net', DEFAULT_ANITUBE_BIZ_REFERER],
    ['anitube22.vip', DEFAULT_COEMPREGOS_REFERER],
    ['anitube.biz', DEFAULT_COEMPREGOS_REFERER],
    ['anitube.zip', DEFAULT_COEMPREGOS_REFERER],
    ['anitube.ninja', DEFAULT_COEMPREGOS_REFERER],
    ['hinatasoul.com', DEFAULT_COEMPREGOS_REFERER],
    ['anidrive.click', ANIDRIVE_REFERER],
    ['static.anidrive.click', targetUrl.toString()],
    ['latencywriter-uplink.com', ''],
  ]);

  const rawMap = refererMapJson?.trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [rawPattern, rawRef] of Object.entries(parsed)) {
          if (typeof rawRef !== 'string') continue;
          const pattern = rawPattern.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
          if (!pattern) continue;
          const trimmedRef = rawRef.trim();
          if (trimmedRef === '') {
            rules.set(pattern, '');
            continue;
          }
          const check = validateHttpUrl(trimmedRef);
          if (check.valid && check.normalizedUrl) {
            rules.set(pattern, check.normalizedUrl);
          }
        }
      }
    } catch {
      // Ignora JSON inválido e mantém mapa padrão
    }
  }

  let bestMatchLen = -1;
  let bestReferer: string | null = null;
  for (const [pattern, refValue] of rules.entries()) {
    const matchLen = matchesRefererPattern(hostname, pattern);
    if (matchLen > bestMatchLen) {
      bestMatchLen = matchLen;
      bestReferer = refValue;
    }
  }

  if (bestReferer !== null) {
    return { primary: bestReferer, matchedRule: true };
  }

  if (isCdnSubdomainHost(hostname)) {
    return { primary: DEFAULT_ANITUBE_BIZ_REFERER, matchedRule: false };
  }

  return { primary: `${targetUrl.origin}/`, matchedRule: false };
}

export function resolveUpstreamReferer(
  targetUrl: URL,
  refererMapJson = process.env.PLAYER_REFERER_MAP,
  maximaimgReferer = process.env.PLAYER_MAXIMAIMG_REFERER
): string {
  return resolveUpstreamRefererMatch(targetUrl, refererMapJson, maximaimgReferer).primary;
}

export function resolveUpstreamRefererCandidates(
  targetUrl: URL,
  refererMapJson = process.env.PLAYER_REFERER_MAP,
  maximaimgReferer = process.env.PLAYER_MAXIMAIMG_REFERER,
  customReferer?: string | null,
  learnedReferer?: string | null
): string[] {
  const candidates: string[] = [];
  const pushUnique = (value: string) => {
    if (!candidates.includes(value)) {
      candidates.push(value);
    }
  };

  if (customReferer && customReferer.trim()) {
    const check = validateHttpUrl(customReferer);
    if (check.valid && check.normalizedUrl) {
      pushUnique(check.normalizedUrl);
    }
  }

  const hostname = targetUrl.hostname.toLowerCase().replace(/\.+$/, '');
  const hostOrigin = `${targetUrl.origin}/`;

  if (!isMaximaimgHost(hostname) && learnedReferer !== undefined && learnedReferer !== null) {
    const normalizedLearned = normalizeStoredReferer(learnedReferer);
    if (normalizedLearned !== null) {
      pushUnique(normalizedLearned);
    }
  }

  const { primary, matchedRule } = resolveUpstreamRefererMatch(
    targetUrl,
    refererMapJson,
    maximaimgReferer
  );
  pushUnique(primary);

  if (isMaximaimgHost(hostname)) {
    pushUnique(DEFAULT_ANITUBE_BIZ_REFERER);
    pushUnique(LEGACY_MAXIMAIMG_REFERER);
    pushUnique(hostOrigin);
    pushUnique('');
    return candidates;
  }

  if (isMywallpaperHost(hostname)) {
    pushUnique(DEFAULT_ANITUBE_BIZ_REFERER);
    pushUnique(LEGACY_MAXIMAIMG_REFERER);
    pushUnique(DEFAULT_COEMPREGOS_REFERER);
    pushUnique('');
    pushUnique(hostOrigin);
    return candidates;
  }

  if (isLatencywriterUplinkHost(hostname)) {
    pushUnique('');
    pushUnique(hostOrigin);
    return candidates;
  }

  if (isCdnSubdomainHost(hostname) || matchedRule) {
    pushUnique(DEFAULT_ANITUBE_BIZ_REFERER);
    pushUnique(LEGACY_MAXIMAIMG_REFERER);
    pushUnique(DEFAULT_COEMPREGOS_REFERER);
    pushUnique(hostOrigin);
    pushUnique('');
    return candidates;
  }

  pushUnique(hostOrigin);
  pushUnique('');
  return candidates;
}

export function getUpstreamHeaders(
  targetUrl: URL,
  incomingRequest: Request,
  customReferer?: string | null,
  customOrigin?: string | null,
  customUserAgent?: string | null
): Record<string, string> {
  const cleanUa =
    typeof customUserAgent === 'string'
      ? customUserAgent.replace(/[\r\n\0]+/g, ' ').trim()
      : '';

  const headers: Record<string, string> = {
    'User-Agent': cleanUa || BROWSER_UA,
    Accept: '*/*',
  };

  let referer = resolveUpstreamReferer(targetUrl);
  if (customReferer && customReferer.trim()) {
    const check = validateHttpUrl(customReferer);
    if (check.valid && check.normalizedUrl) {
      referer = check.normalizedUrl;
    }
  }
  if (referer) {
    headers['Referer'] = referer;
  }

  if (customOrigin && customOrigin.trim()) {
    const origCheck = validateHttpUrl(customOrigin);
    if (origCheck.valid && origCheck.normalizedUrl) {
      try {
        headers['Origin'] = new URL(origCheck.normalizedUrl).origin;
      } catch {
        // ignore invalid origin
      }
    }
  } else if (isAnidriveHost(targetUrl.hostname)) {
    headers['Origin'] = ANIDRIVE_ORIGIN;
  } else if (
    targetUrl.hostname.toLowerCase().replace(/\.+$/, '') === 'doce-de-leite-vegano.b-cdn.net'
  ) {
    headers['Origin'] = 'https://www.sbt.com.br';
  }

  // Encaminhar apenas Range do cliente para seeking; nunca enviar Host/Accept-Encoding manuais nem Referer/Origin do cliente.
  const range = incomingRequest.headers.get('range');
  if (range) {
    headers['Range'] = range;
  }

  return headers;
}

export function shouldInspectForHlsManifest(
  contentType: string,
  targetUrl: URL,
  fromPlaylist = false
): boolean {
  const lowerCt = contentType.toLowerCase();
  const lowerPath = targetUrl.pathname.toLowerCase();
  // Exceção estrita: este endpoint B-CDN usa extensão .m para entregar um manifesto HLS.
  // Não tratar outros arquivos .m como playlists.
  if (
    targetUrl.hostname.toLowerCase().replace(/\\.+$/, '') === 'doce-de-leite-vegano.b-cdn.net' &&
    lowerPath === '/sbt/f-cdn/google/node/playready/fast/da46fc1c-cd8a-4fac-a5ae-78ffdef43331/cdn_stream.m'
  ) {
    return true;
  }
  if (lowerCt.includes('mpegurl') || lowerCt.includes('m3u8')) {
    return true;
  }
  if (
    lowerPath.endsWith('.webp') ||
    lowerPath.endsWith('.ts') ||
    lowerPath.endsWith('.m4s') ||
    lowerPath.endsWith('.mp4') ||
    lowerPath.endsWith('.m4v') ||
    lowerPath.endsWith('.webm') ||
    lowerPath.endsWith('.aac') ||
    lowerPath.endsWith('.mp3') ||
    lowerPath.endsWith('.vtt') ||
    lowerPath.endsWith('.srt') ||
    lowerPath.endsWith('.png') ||
    lowerPath.endsWith('.jpg') ||
    lowerPath.endsWith('.jpeg') ||
    lowerPath.endsWith('.gif') ||
    lowerPath.endsWith('.key')
  ) {
    return false;
  }
  if (
    lowerCt.includes('text/') ||
    lowerPath.endsWith('.m3u8') ||
    lowerPath.endsWith('.m3u') ||
    (targetUrl.searchParams.get('kind')?.toLowerCase() === 'playlist' &&
      (targetUrl.searchParams.get('playlist')?.toLowerCase().endsWith('.m3u8') ||
       targetUrl.searchParams.get('playlist')?.toLowerCase().endsWith('.m3u')))
  ) {
    return true;
  }
  return fromPlaylist;
}

export function bytesStartWithExtM3u(bytes: Uint8Array): boolean {
  let offset = 0;

  // Ignorar UTF-8 BOM opcional
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    offset = 3;
  }

  // Ignorar espaços em branco ASCII iniciais
  while (
    offset < bytes.length &&
    (bytes[offset] === 0x20 ||
      bytes[offset] === 0x09 ||
      bytes[offset] === 0x0a ||
      bytes[offset] === 0x0d)
  ) {
    offset++;
  }

  if (bytes.length - offset < EXTM3U_BYTES.length) {
    return false;
  }

  for (let i = 0; i < EXTM3U_BYTES.length; i++) {
    if (bytes[offset + i] !== EXTM3U_BYTES[i]) {
      return false;
    }
  }

  return true;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

function hasEnoughBytesToDecide(prefix: Uint8Array): boolean {
  let offset = 0;
  if (
    prefix.length >= 3 &&
    prefix[0] === 0xef &&
    prefix[1] === 0xbb &&
    prefix[2] === 0xbf
  ) {
    offset = 3;
  }
  while (
    offset < prefix.length &&
    (prefix[offset] === 0x20 ||
      prefix[offset] === 0x09 ||
      prefix[offset] === 0x0a ||
      prefix[offset] === 0x0d)
  ) {
    offset++;
  }
  return prefix.length - offset >= EXTM3U_BYTES.length || prefix.length >= MAX_PEEK_BYTES;
}

function resolveBinaryContentType(contentType: string, targetUrl?: URL): string {
  const lowerCt = contentType.toLowerCase();
  if (targetUrl) {
    const path = targetUrl.pathname.toLowerCase();
    if (path.endsWith('.mp4') || path.endsWith('.m4v')) {
      return 'video/mp4';
    }
    if (path.endsWith('.webm')) {
      return 'video/webm';
    }
    if (path.endsWith('.m3u8')) {
      return 'application/vnd.apple.mpegurl';
    }
    if (path.endsWith('.webp')) {
      if (!lowerCt || lowerCt.startsWith('image/') || lowerCt === 'application/octet-stream') {
        return 'video/mp2t';
      }
    }
  }
  if (!lowerCt || lowerCt === 'application/octet-stream' || lowerCt === 'binary/octet-stream') {
    return 'video/mp4';
  }
  return contentType || 'video/mp4';
}

const MAX_EXPIRABLE_BINARY_CACHE_SECONDS = 30;
const EXPIRABLE_SAFETY_MARGIN_SECONDS = 5;

function safeDetectExpirable(
  input: string,
  detector: (value: string) => boolean = hasExpirableHlsTokens
): boolean {
  if (!input) return false;
  try {
    return Boolean(detector(input));
  } catch {
    // Falha na detecção de tokens não interrompe reprodução e assume política conservadora
    return true;
  }
}

interface OriginCacheDirectives {
  hasNoStore: boolean;
  hasNoCache: boolean;
  hasPrivate: boolean;
  effectiveMaxAge: number | null;
}

function parseOriginCacheDirectives(upstream: Response): OriginCacheDirectives {
  const cc = upstream.headers.get('cache-control') || '';
  if (!cc.trim()) {
    return { hasNoStore: false, hasNoCache: false, hasPrivate: false, effectiveMaxAge: null };
  }
  const hasNoStore = /\bno-store\b/i.test(cc);
  const hasNoCache = /\bno-cache\b/i.test(cc);
  const hasPrivate = /\bprivate\b/i.test(cc);

  const ageCandidates: number[] = [];
  const sMaxMatch = /\bs-maxage=(\d+)/i.exec(cc);
  if (sMaxMatch) {
    const val = Number(sMaxMatch[1]);
    if (Number.isFinite(val)) ageCandidates.push(val);
  }
  const maxAgeMatch = /\bmax-age=(\d+)/i.exec(cc);
  if (maxAgeMatch) {
    const val = Number(maxAgeMatch[1]);
    if (Number.isFinite(val)) ageCandidates.push(val);
  }

  return {
    hasNoStore,
    hasNoCache,
    hasPrivate,
    effectiveMaxAge: ageCandidates.length > 0 ? Math.min(...ageCandidates) : null,
  };
}

function isAniStreamProxyHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  return hostname.toLowerCase().replace(/\.+$/, '') === 'app.anistream.biz';
}

function isAniStreamProxyUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return isAniStreamProxyHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function isLatencywriterProxyUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  return isLatencywriterUplinkUrl(rawUrl);
}

function buildBinaryResponseHeaders(
  upstream: Response,
  contentType: string,
  targetUrl?: URL,
  inheritedExpirable = false,
  nowSeconds = Math.floor(Date.now() / 1000),
  sourceTargetUrl?: string,
  detectExpirable: (input: string) => boolean = hasExpirableHlsTokens
): Headers {
  const outHeaders = new Headers();
  outHeaders.set('Content-Type', resolveBinaryContentType(contentType, targetUrl));
  const isR2Target =
    isR2StorageUrl(sourceTargetUrl ?? '') ||
    Boolean(targetUrl && isR2StorageHost(targetUrl.hostname));
  const isGoogleVideoTarget =
    isGoogleVideoUrl(sourceTargetUrl ?? '') ||
    Boolean(targetUrl && isGoogleVideoPlaybackUrl(targetUrl.toString()));
  const isAniStreamTarget =
    isAniStreamProxyUrl(sourceTargetUrl) || isAniStreamProxyHost(targetUrl?.hostname);
  const isLatencywriterTarget =
    isLatencywriterProxyUrl(sourceTargetUrl) ||
    Boolean(targetUrl && isLatencywriterUplinkHost(targetUrl.hostname));
  const isRemoteControlMp4Target =
    Boolean(sourceTargetUrl && isRemoteControlMp4Url(sourceTargetUrl)) ||
    Boolean(targetUrl && isRemoteControlMp4Url(targetUrl));
  const isExpirable =
    inheritedExpirable ||
    isR2Target ||
    isGoogleVideoTarget ||
    isLatencywriterTarget ||
    Boolean(sourceTargetUrl && safeDetectExpirable(sourceTargetUrl, detectExpirable)) ||
    Boolean(targetUrl && safeDetectExpirable(targetUrl.toString(), detectExpirable));
  const origin = parseOriginCacheDirectives(upstream);

  let cacheControl: string;
  let cdnCacheControl: string;

  if (isGoogleVideoTarget || isAniStreamTarget || isLatencywriterTarget || isRemoteControlMp4Target) {
    cacheControl = 'no-store';
    cdnCacheControl = 'no-store';
  } else if (isExpirable) {
    cdnCacheControl = 'no-store';
    if (
      origin.hasNoStore ||
      origin.hasNoCache ||
      origin.effectiveMaxAge === 0 ||
      (origin.hasPrivate && origin.effectiveMaxAge === null)
    ) {
      cacheControl = 'no-store';
    } else {
      const candidateRemaining =
        (targetUrl
          ? extractExpirableTokenRemainingSeconds(targetUrl.toString(), nowSeconds)
          : null) ??
        (sourceTargetUrl
          ? extractExpirableTokenRemainingSeconds(sourceTargetUrl, nowSeconds)
          : null);

      if (candidateRemaining === null) {
        cacheControl = 'no-store';
      } else {
        const capped = Math.min(
          MAX_EXPIRABLE_BINARY_CACHE_SECONDS,
          Math.floor(candidateRemaining) - EXPIRABLE_SAFETY_MARGIN_SECONDS,
          origin.effectiveMaxAge ?? MAX_EXPIRABLE_BINARY_CACHE_SECONDS
        );
        cacheControl =
          capped > 0 ? `private, max-age=${capped}, must-revalidate` : 'no-store';
      }
    }
  } else if (origin.hasNoStore) {
    cacheControl = 'no-store';
    cdnCacheControl = 'no-store';
  } else if (origin.hasPrivate) {
    const capped = origin.effectiveMaxAge !== null ? Math.min(300, origin.effectiveMaxAge) : 0;
    cacheControl = capped > 0 ? `private, max-age=${capped}, must-revalidate` : 'private, no-store';
    cdnCacheControl = 'no-store';
  } else if (origin.hasNoCache || origin.effectiveMaxAge === 0) {
    cacheControl = 'no-cache, must-revalidate';
    cdnCacheControl = 'no-cache, must-revalidate';
  } else if (origin.effectiveMaxAge !== null && origin.effectiveMaxAge < 31536000) {
    cacheControl = `public, max-age=${origin.effectiveMaxAge}`;
    cdnCacheControl = `public, max-age=${origin.effectiveMaxAge}`;
  } else {
    cacheControl = 'public, max-age=31536000, immutable';
    cdnCacheControl = 'public, max-age=31536000, immutable';
  }

  outHeaders.set('Cache-Control', cacheControl);
  outHeaders.set('CDN-Cache-Control', cdnCacheControl);
  outHeaders.set('X-Content-Type-Options', 'nosniff');
  outHeaders.set('Access-Control-Allow-Origin', '*');
  if (isExpirable) {
    outHeaders.set('X-Hikari-Source-Expirable', '1');
    outHeaders.set(
      'Access-Control-Expose-Headers',
      'Accept-Ranges, Content-Length, Content-Range, X-Hikari-Source-Expirable'
    );
  } else {
    outHeaders.set('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
  }

  const passthroughHeaders = ['content-length', 'content-range', 'accept-ranges'];
  for (const h of passthroughHeaders) {
    const val = upstream.headers.get(h);
    if (val) outHeaders.set(h, val);
  }

  return outHeaders;
}

function buildManifestResponseHeaders(
  upstream: Response,
  isExpirable = false,
  isAniStreamTarget = false,
  isLatencywriterTarget = false
): Headers {
  const outHeaders = new Headers();
  outHeaders.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  const origin = parseOriginCacheDirectives(upstream);

  let cacheControl = 'public, max-age=5, stale-while-revalidate=30';
  let cdnCacheControl = 'public, max-age=5, stale-while-revalidate=30';

  if (isExpirable || isAniStreamTarget || isLatencywriterTarget) {
    cacheControl = 'no-store';
    cdnCacheControl = 'no-store';
  } else if (origin.hasNoStore) {
    cacheControl = 'no-store';
    cdnCacheControl = 'no-store';
  } else if (origin.hasPrivate) {
    cacheControl = 'private, no-cache';
    cdnCacheControl = 'no-store';
  } else if (origin.hasNoCache || origin.effectiveMaxAge === 0) {
    cacheControl = 'no-cache, must-revalidate';
    cdnCacheControl = 'no-cache, must-revalidate';
  } else if (origin.effectiveMaxAge !== null && origin.effectiveMaxAge < 5) {
    cacheControl = `public, max-age=${origin.effectiveMaxAge}`;
    cdnCacheControl = `public, max-age=${origin.effectiveMaxAge}`;
  }

  outHeaders.set('Cache-Control', cacheControl);
  outHeaders.set('CDN-Cache-Control', cdnCacheControl);
  outHeaders.set('Access-Control-Allow-Origin', '*');
  if (isExpirable) {
    outHeaders.set('X-Hikari-Source-Expirable', '1');
    outHeaders.set('Access-Control-Expose-Headers', 'X-Hikari-Source-Expirable');
  }
  return outHeaders;
}

function buildProxyErrorResponse(
  message: string,
  status: number,
  meta?: ProxyErrorMeta
): Response {
  const headers = new Headers({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  applyProxyMetaHeaders(headers, meta);
  return new Response(message, {
    status,
    headers,
  });
}

function buildWafBlockedResponse(
  upstreamStatus = 403,
  meta?: Omit<ProxyErrorMeta, 'errorCode' | 'upstreamStatus' | 'proxyStatus'>
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  applyProxyMetaHeaders(headers, {
    ...meta,
    errorCode: 'waf_blocked',
    upstreamStatus,
    proxyStatus: 403,
  });
  return new Response(
    JSON.stringify({
      error: 'waf_blocked',
      upstreamStatus,
    }),
    {
      status: 403,
      headers,
    }
  );
}

async function readResponseTextUpToLimit(
  response: Response,
  maxBytes = 65_536
): Promise<string> {
  if (!response.body) {
    try {
      const buf = new Uint8Array(await response.arrayBuffer());
      return new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, maxBytes));
    } catch {
      return '';
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  } catch {
    // ignore
  }

  if (total === 0) return '';
  return new TextDecoder('utf-8', { fatal: false }).decode(concatChunks(chunks).slice(0, maxBytes));
}

function looksLikeBinaryMediaPrefix(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  // MPEG-TS sync byte (0x47)
  if (bytes[0] === 0x47) return true;
  // NUL byte indicates binary payload (e.g. fMP4 / MP4 / AES key)
  for (let i = 0; i < Math.min(bytes.length, 64); i++) {
    if (bytes[i] === 0x00) return true;
  }
  return false;
}

function isManifestResourceTarget(
  contentType: string,
  targetUrl: URL,
  sourceTargetUrl?: string
): boolean {
  const lowerCt = contentType.toLowerCase();
  const lowerPath = targetUrl.pathname.toLowerCase();
  let sourcePath = '';
  if (sourceTargetUrl) {
    try {
      sourcePath = new URL(sourceTargetUrl).pathname.toLowerCase();
    } catch {
      sourcePath = '';
    }
  }
  return (
    lowerPath.endsWith('.m3u8') ||
    lowerPath.endsWith('.m3u') ||
    sourcePath.endsWith('.m3u8') ||
    sourcePath.endsWith('.m3u') ||
    lowerCt.includes('mpegurl') ||
    lowerCt.includes('m3u8')
  );
}

function isSegmentMediaPayload(
  bytes: Uint8Array,
  contentType: string,
  targetUrl: URL,
  sourceTargetUrl?: string
): boolean {
  if (isManifestResourceTarget(contentType, targetUrl, sourceTargetUrl)) {
    return false;
  }
  if (looksLikeBinaryMediaPrefix(bytes)) {
    return true;
  }
  const lowerCt = contentType.toLowerCase();
  if (
    lowerCt.startsWith('video/') ||
    lowerCt.startsWith('audio/') ||
    lowerCt.startsWith('image/') ||
    lowerCt === 'application/octet-stream' ||
    lowerCt === 'binary/octet-stream'
  ) {
    return true;
  }
  const lowerPath = targetUrl.pathname.toLowerCase();
  return (
    lowerPath.endsWith('.ts') ||
    lowerPath.endsWith('.m4s') ||
    lowerPath.endsWith('.mp4') ||
    lowerPath.endsWith('.m4v') ||
    lowerPath.endsWith('.webm') ||
    lowerPath.endsWith('.webp') ||
    lowerPath.endsWith('.aac') ||
    lowerPath.endsWith('.mp3') ||
    lowerPath.endsWith('.vtt') ||
    lowerPath.endsWith('.srt') ||
    lowerPath.endsWith('.key')
  );
}

function isInvalidHtmlManifestResponse(
  bytes: Uint8Array,
  contentType: string,
  targetUrl: URL
): boolean {
  if (looksLikeBinaryMediaPrefix(bytes)) {
    return false;
  }

  const lowerCt = contentType.toLowerCase();
  const lowerPath = targetUrl.pathname.toLowerCase();
  const isManifestTarget =
    lowerPath.endsWith('.m3u8') ||
    lowerPath.endsWith('.m3u') ||
    lowerCt.includes('mpegurl') ||
    lowerCt.includes('m3u8');

  if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml')) {
    return true;
  }

  if (!isManifestTarget) {
    return false;
  }

  const headText = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.slice(0, 256))
    .trimStart()
    .toLowerCase();

  return (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<head') ||
    headText.startsWith('<body') ||
    headText.startsWith('<?xml')
  );
}

async function handleInspectedUpstreamResponse(
  upstream: Response,
  finalUrl: string,
  contentType: string,
  depth: number,
  sourceTargetUrl: string,
  propagatedReferer?: string | null,
  inheritedExpirable = false,
  nowSeconds = Math.floor(Date.now() / 1000),
  detectExpirable: (input: string) => boolean = hasExpirableHlsTokens,
  propagatedOrigin?: string | null,
  propagatedUserAgent?: string | null,
  onCancel?: () => void,
  abortSignal?: AbortSignal | null
): Promise<Response> {
  const finalParsed = new URL(finalUrl);
  const visitedPlaylistUrls = new Set<string>([sourceTargetUrl, finalUrl]);
  const rewriteManifestResponse = (text: string): Response => {
    const baseExpirable =
      inheritedExpirable ||
      isR2StorageUrl(sourceTargetUrl) ||
      isR2StorageUrl(finalUrl) ||
      safeDetectExpirable(sourceTargetUrl, detectExpirable) ||
      safeDetectExpirable(finalUrl, detectExpirable) ||
      safeDetectExpirable(text, detectExpirable);
    let childTokenDetected = false;
    const signNowSeconds = Math.floor(Date.now() / 1000);
    const nextDepth = depth + 1;
    const rewritten = rewriteM3u8Playlist(
      text,
      finalUrl,
      (resolved) => {
        const childExpirable = baseExpirable || safeDetectExpirable(resolved, detectExpirable);
        if (childExpirable) {
          childTokenDetected = true;
        }
        return buildSignedProxyPath(
          resolved,
          undefined,
          signNowSeconds,
          nextDepth,
          propagatedReferer,
          childExpirable,
          propagatedOrigin,
          propagatedUserAgent
        );
      },
      visitedPlaylistUrls
    );
    const isExpirable = baseExpirable || childTokenDetected;
    const isAniStreamTarget =
      isAniStreamProxyUrl(sourceTargetUrl) || isAniStreamProxyHost(finalParsed.hostname);
    const isLatencywriterTarget =
      isLatencywriterProxyUrl(sourceTargetUrl) || isLatencywriterUplinkHost(finalParsed.hostname);
    return new Response(rewritten, {
      status: 200,
      headers: buildManifestResponseHeaders(
        upstream,
        isExpirable,
        isAniStreamTarget,
        isLatencywriterTarget
      ),
    });
  };

  if (!upstream.body) {
    const rawBytes = new Uint8Array(await upstream.arrayBuffer());
    if (bytesStartWithExtM3u(rawBytes)) {
      if (depth > MAX_HLS_REWRITE_DEPTH) {
        return buildProxyErrorResponse(
          `Profundidade máxima de playlist HLS (${MAX_HLS_REWRITE_DEPTH}) excedida.`,
          502
        );
      }
      const text = new TextDecoder('utf-8').decode(rawBytes);
      return rewriteManifestResponse(text);
    }

    if (!looksLikeBinaryMediaPrefix(rawBytes)) {
      const decodedHead = new TextDecoder('utf-8', { fatal: false }).decode(
        rawBytes.slice(0, 65_536)
      );
      if (isWafBlockedBody(decodedHead)) {
        return buildWafBlockedResponse(403);
      }
    }

    if (isInvalidHtmlManifestResponse(rawBytes, contentType, finalParsed)) {
      return buildProxyErrorResponse(
        'Origem retornou página HTML em vez de manifesto HLS válido.',
        502
      );
    }

    if (!isSegmentMediaPayload(rawBytes, contentType, finalParsed, sourceTargetUrl)) {
      return buildProxyErrorResponse(
        'Origem não retornou um manifesto HLS (#EXTM3U) ou segmento válido.',
        502
      );
    }

    const outHeaders = buildBinaryResponseHeaders(
      upstream,
      contentType,
      finalParsed,
      inheritedExpirable,
      nowSeconds,
      sourceTargetUrl,
      detectExpirable
    );
    return new Response(rawBytes, {
      status: upstream.status,
      headers: outHeaders,
    });
  }

  const reader = upstream.body.getReader();
  const bufferedChunks: Uint8Array[] = [];
  let streamEnded = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      streamEnded = true;
      break;
    }
    if (value && value.byteLength > 0) {
      bufferedChunks.push(value);
      const mergedPrefix = concatChunks(bufferedChunks);
      if (hasEnoughBytesToDecide(mergedPrefix)) {
        break;
      }
    }
  }

  const initialBytes = concatChunks(bufferedChunks);
  if (bytesStartWithExtM3u(initialBytes)) {
    if (depth > MAX_HLS_REWRITE_DEPTH) {
      try {
        await reader.cancel();
      } catch {
        // Ignorar erro ao cancelar leitura excedente
      }
      return buildProxyErrorResponse(
        `Profundidade máxima de playlist HLS (${MAX_HLS_REWRITE_DEPTH}) excedida.`,
        502
      );
    }
    while (!streamEnded) {
      const { done, value } = await reader.read();
      if (done) {
        streamEnded = true;
        break;
      }
      if (value && value.byteLength > 0) {
        bufferedChunks.push(value);
      }
    }
    const fullBytes = concatChunks(bufferedChunks);
    const text = new TextDecoder('utf-8').decode(fullBytes);
    return rewriteManifestResponse(text);
  }

  const readUpTo64kFromReader = async (): Promise<Uint8Array> => {
    let total = initialBytes.byteLength;
    while (!streamEnded && total < 65_536) {
      const { done, value } = await reader.read();
      if (done) {
        streamEnded = true;
        break;
      }
      if (value && value.byteLength > 0) {
        bufferedChunks.push(value);
        total += value.byteLength;
      }
    }
    try {
      await reader.cancel();
    } catch {
      // Ignorar erro ao cancelar leitura inválida
    }
    return concatChunks(bufferedChunks);
  };

  if (isInvalidHtmlManifestResponse(initialBytes, contentType, finalParsed)) {
    const sampleBytes = await readUpTo64kFromReader();
    const sampleText = new TextDecoder('utf-8', { fatal: false }).decode(sampleBytes);
    if (isWafBlockedBody(sampleText)) {
      return buildWafBlockedResponse(403);
    }
    return buildProxyErrorResponse(
      'Origem retornou página HTML em vez de manifesto HLS válido.',
      502
    );
  }

  if (!isSegmentMediaPayload(initialBytes, contentType, finalParsed, sourceTargetUrl)) {
    const sampleBytes = await readUpTo64kFromReader();
    const sampleText = new TextDecoder('utf-8', { fatal: false }).decode(sampleBytes);
    if (isWafBlockedBody(sampleText)) {
      return buildWafBlockedResponse(403);
    }
    return buildProxyErrorResponse(
      'Origem não retornou um manifesto HLS (#EXTM3U) ou segmento válido.',
      502
    );
  }

  // Não é manifesto #EXTM3U (ex.: segmento binário ou chave servido com Content-Type: text/plain):
  // retransmitir os bytes originais intactos via stream sem decodificação UTF-8.
  const outHeaders = buildBinaryResponseHeaders(
    upstream,
    contentType,
    finalParsed,
    inheritedExpirable,
    nowSeconds,
    sourceTargetUrl,
    detectExpirable
  );
  let chunkIndex = 0;
  let streamClosed = false;

  const cancelUpstreamReader = async () => {
    if (streamClosed) return;
    streamClosed = true;
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onClientAbort);
    }
    try {
      await reader.cancel();
    } catch {
      // Ignorar erro de cancelamento do stream
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignorar erro ao liberar reader
      }
      onCancel?.();
    }
  };

  const onClientAbort = () => {
    void cancelUpstreamReader();
  };

  if (abortSignal) {
    if (abortSignal.aborted) {
      void cancelUpstreamReader();
    } else {
      abortSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }

  const passthroughStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (streamClosed || abortSignal?.aborted) {
        await cancelUpstreamReader();
        try {
          controller.close();
        } catch {
          // ignore
        }
        return;
      }
      if (chunkIndex < bufferedChunks.length) {
        controller.enqueue(bufferedChunks[chunkIndex]);
        chunkIndex++;
        return;
      }
      if (streamEnded) {
        streamClosed = true;
        if (abortSignal) {
          abortSignal.removeEventListener('abort', onClientAbort);
        }
        controller.close();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (streamClosed) {
          return;
        }
        if (done) {
          streamEnded = true;
          streamClosed = true;
          if (abortSignal) {
            abortSignal.removeEventListener('abort', onClientAbort);
          }
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch (err) {
        if (!streamClosed) {
          await cancelUpstreamReader();
          try {
            controller.error(err);
          } catch {
            // ignore
          }
        }
      }
    },
    async cancel() {
      await cancelUpstreamReader();
    },
  });

  return new Response(passthroughStream, {
    status: upstream.status,
    headers: outHeaders,
  });
}

let nextRemoteControlProxyStreamId = 0;
const activeRemoteControlProxyStreams = new Set<number>();

function sanitizeRangeHeaderForLog(rawRange: string | null): string {
  if (!rawRange) return 'none';
  const trimmed = rawRange.trim();
  const match = /^bytes=\d*-\d*$/i.exec(trimmed);
  return match ? trimmed.toLowerCase() : 'invalid';
}

function sanitizeContentRangeHeaderForLog(rawContentRange: string | null): string {
  if (!rawContentRange) return 'none';
  const trimmed = rawContentRange.trim();
  const match = /^bytes\s+(?:\d+-\d+|\*)\/(?:\d+|\*)$/i.exec(trimmed);
  return match ? trimmed.toLowerCase() : 'present';
}

function createRemoteControlAbortBridge(incomingSignal?: AbortSignal | null) {
  const controller = new AbortController();
  const onIncomingAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (incomingSignal) {
    if (incomingSignal.aborted) {
      controller.abort();
    } else {
      incomingSignal.addEventListener('abort', onIncomingAbort, { once: true });
    }
  }
  const cleanup = () => {
    if (incomingSignal) {
      incomingSignal.removeEventListener('abort', onIncomingAbort);
    }
  };
  return { controller, cleanup };
}

function createAbortableRemoteControlStream(params: {
  upstreamBody: ReadableStream<Uint8Array>;
  upstreamController: AbortController;
  cleanupAbortListener: () => void;
  incomingSignal?: AbortSignal | null;
  streamId: number;
  startedAtMs: number;
  headersTtfbMs: number;
  requestedRange: string;
  httpStatus: number;
  contentRange: string;
  contentLength: number | null;
}): ReadableStream<Uint8Array> {
  const {
    upstreamBody,
    upstreamController,
    cleanupAbortListener,
    incomingSignal,
    streamId,
    startedAtMs,
    headersTtfbMs,
    requestedRange,
    httpStatus,
    contentRange,
    contentLength,
  } = params;

  const reader = upstreamBody.getReader();
  let closed = false;
  let bytesSent = 0;
  let firstByteMs: number | null = null;

  const releaseReader = () => {
    try {
      reader.releaseLock();
    } catch {
      // Ignorar erro se lock já foi liberado
    }
  };

  const finalize = async (
    outcome: 'upstream_end' | 'client_abort' | 'stream_cancel' | 'stream_error',
    reason?: unknown
  ) => {
    if (closed) return;
    closed = true;
    cleanupAbortListener();
    if (incomingSignal) {
      incomingSignal.removeEventListener('abort', onClientAbort);
    }
    activeRemoteControlProxyStreams.delete(streamId);

    if (outcome !== 'upstream_end') {
      if (!upstreamController.signal.aborted) {
        upstreamController.abort();
      }
      try {
        await reader.cancel(reason);
      } catch {
        // Ignorar erro ao cancelar reader upstream
      }
    }
    releaseReader();

    console.info('[Hikari Player Proxy MP4][remote_control]', {
      phase: 'stream_end',
      streamId,
      outcome,
      range: requestedRange,
      status: httpStatus,
      contentRange,
      contentLength,
      headersTtfbMs,
      firstByteMs,
      bytesSent,
      durationMs: Math.max(0, Math.round(performance.now() - startedAtMs)),
      activeAfter: activeRemoteControlProxyStreams.size,
    });
  };

  const onClientAbort = () => {
    void finalize('client_abort', 'client_abort');
  };

  if (incomingSignal) {
    if (incomingSignal.aborted) {
      void finalize('client_abort', 'client_abort');
    } else {
      incomingSignal.addEventListener('abort', onClientAbort, { once: true });
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        try {
          controller.close();
        } catch {
          // ignore
        }
        return;
      }
      if (incomingSignal?.aborted || upstreamController.signal.aborted) {
        await finalize('client_abort', 'client_abort');
        try {
          controller.close();
        } catch {
          // ignore
        }
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (closed) {
          return;
        }
        if (done) {
          await finalize('upstream_end');
          try {
            controller.close();
          } catch {
            // ignore
          }
          return;
        }
        if (value && value.byteLength > 0) {
          if (firstByteMs === null) {
            firstByteMs = Math.max(0, Math.round(performance.now() - startedAtMs));
          }
          bytesSent += value.byteLength;
          controller.enqueue(value);
        }
      } catch (err) {
        if (!closed) {
          await finalize(
            incomingSignal?.aborted || upstreamController.signal.aborted
              ? 'client_abort'
              : 'stream_error',
            err
          );
          try {
            controller.error(err);
          } catch {
            // ignore
          }
        }
      }
    },
    async cancel(reason) {
      await finalize('stream_cancel', reason);
    },
  });
}

export interface ProxyStreamDeps {
  fetchWithRedirects?: typeof safeFetchWithRedirects;
  learnedRefererStore?: LearnedRefererStore | null;
  nowMs?: () => number;
  nowSeconds?: () => number;
  detectExpirableTokens?: (input: string) => boolean;
}

async function cancelResponseBodySafely(res: Response): Promise<void> {
  if (!res.body) return;
  try {
    await res.body.cancel();
  } catch {
    // Ignorar erro ao descartar corpo de resposta anterior
  }
}

interface AnidriveFetchAttempt {
  referer: string | null;
  origin: string | null;
  userAgent: string;
}

async function fetchAnidriveWith403Fallback(
  targetUrl: URL,
  incomingRequest: Request,
  fetchWithRedirects: typeof safeFetchWithRedirects,
  customReferer?: string | null,
  customOrigin?: string | null,
  customUserAgent?: string | null,
  externalAbortSignal?: AbortSignal | null
): Promise<{
  response: Response;
  finalUrl: string;
  winningReferer: string;
  winningOrigin: string | null;
  winningUserAgent: string;
  usedFallback: boolean;
}> {
  const baseHeaders = getUpstreamHeaders(
    targetUrl,
    incomingRequest,
    customReferer,
    customOrigin,
    customUserAgent
  );
  const initialUa = baseHeaders['User-Agent'] || BROWSER_UA;
  const manifestReferer = baseHeaders['Referer'] || targetUrl.toString();
  const initialOrigin = baseHeaders['Origin'] || ANIDRIVE_ORIGIN;

  const attempts: AnidriveFetchAttempt[] = [
    { referer: manifestReferer, origin: initialOrigin, userAgent: initialUa },
    { referer: ANIDRIVE_REFERER, origin: ANIDRIVE_ORIGIN, userAgent: initialUa },
    { referer: ANIDRIVE_REFERER, origin: null, userAgent: initialUa },
    { referer: null, origin: null, userAgent: initialUa },
  ];

  if (initialUa !== BROWSER_UA) {
    attempts.push({ referer: null, origin: null, userAgent: BROWSER_UA });
  }

  let lastResult: { response: Response; finalUrl: string } | null = null;
  const maxAttempts = Math.min(attempts.length, 5);
  const effectiveAbortSignal = externalAbortSignal ?? incomingRequest.signal ?? null;

  for (let i = 0; i < maxAttempts; i++) {
    if (effectiveAbortSignal?.aborted || incomingRequest.signal?.aborted) {
      break;
    }
    const attempt = attempts[i];
    const headers: Record<string, string> = { ...baseHeaders };
    headers['User-Agent'] = attempt.userAgent;
    if (attempt.referer) {
      headers['Referer'] = attempt.referer;
    } else {
      delete headers['Referer'];
    }
    if (attempt.origin) {
      headers['Origin'] = attempt.origin;
    } else {
      delete headers['Origin'];
    }

    if (lastResult) {
      await cancelResponseBodySafely(lastResult.response);
    }

    lastResult = await fetchWithRedirects(targetUrl.toString(), {
      method: incomingRequest.method,
      headers,
      timeoutMs: 30000,
      ...(effectiveAbortSignal ? { signal: effectiveAbortSignal } : {}),
    });

    if (lastResult.response.status !== 403) {
      return {
        ...lastResult,
        winningReferer: attempt.referer ?? '',
        winningOrigin: attempt.origin,
        winningUserAgent: attempt.userAgent,
        usedFallback: i > 0,
      };
    }
  }

  if (!lastResult) {
    throw new Error('Requisição AniDrive cancelada pelo cliente.');
  }

  const lastAttempt = attempts[maxAttempts - 1];
  return {
    ...lastResult!,
    winningReferer: lastAttempt?.referer ?? '',
    winningOrigin: lastAttempt?.origin ?? null,
    winningUserAgent: lastAttempt?.userAgent ?? BROWSER_UA,
    usedFallback: maxAttempts > 1,
  };
}

function shouldForwardClientAbortForTarget(targetUrl: URL, fromPlaylist: boolean): boolean {
  const hostname = targetUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (
    isRemoteControlMp4Url(targetUrl) ||
    isBCdnHost(hostname) ||
    isMywallpaperHost(hostname) ||
    isAnidriveHost(hostname)
  ) {
    return true;
  }
  if (fromPlaylist) {
    return true;
  }
  const lowerPath = targetUrl.pathname.toLowerCase();
  if (
    lowerPath.endsWith('.m3u8') ||
    lowerPath.endsWith('.m3u') ||
    lowerPath.endsWith('.ts') ||
    lowerPath.endsWith('.m4s') ||
    lowerPath.endsWith('.m4a') ||
    lowerPath.endsWith('.aac') ||
    lowerPath.endsWith('.key') ||
    lowerPath.endsWith('.webp') ||
    lowerPath.endsWith('.jpg') ||
    lowerPath.endsWith('.jpeg') ||
    lowerPath.endsWith('.png')
  ) {
    return true;
  }
  return shouldInspectForHlsManifest('', targetUrl, fromPlaylist);
}

async function fetchWith403RefererFallback(
  targetUrl: URL,
  incomingRequest: Request,
  fetchWithRedirects: typeof safeFetchWithRedirects,
  customReferer?: string | null,
  learnedStore?: LearnedRefererStore | null,
  customOrigin?: string | null,
  customUserAgent?: string | null,
  externalAbortSignal?: AbortSignal | null,
  fromPlaylist = false
): Promise<{
  response: Response;
  finalUrl: string;
  winningReferer: string;
  winningOrigin: string | null;
  winningUserAgent: string | null;
  usedFallback: boolean;
}> {
  const hostname = targetUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (isAnidriveHost(hostname)) {
    return await fetchAnidriveWith403Fallback(
      targetUrl,
      incomingRequest,
      fetchWithRedirects,
      customReferer,
      customOrigin,
      customUserAgent,
      externalAbortSignal
    );
  }

  const baseHeaders = getUpstreamHeaders(
    targetUrl,
    incomingRequest,
    customReferer,
    customOrigin,
    customUserAgent
  );
  const hasExplicitSourceHeaders = Boolean(
    customReferer?.trim() || customOrigin?.trim() || customUserAgent?.trim()
  );
  const allowLearnedCache =
    !isMaximaimgHost(hostname) && !hasExplicitSourceHeaders && Boolean(learnedStore);
  const cacheKey = buildLearnedRefererKey(resolveRefererCacheEnvScope(), hostname);

  let learnedReferer: string | null = null;
  if (allowLearnedCache && learnedStore) {
    try {
      const rawLearned = await learnedStore.get(cacheKey);
      if (rawLearned !== null && rawLearned !== undefined) {
        const normalized = normalizeStoredReferer(rawLearned);
        if (normalized !== null) {
          learnedReferer = normalized;
        } else {
          await learnedStore.delete(cacheKey);
        }
      }
    } catch {
      // Fail-open: erro no cache temporário nunca interrompe reprodução
      learnedReferer = null;
    }
  }

  const { primary } = resolveUpstreamRefererMatch(targetUrl);
  const refererCandidates = resolveUpstreamRefererCandidates(
    targetUrl,
    undefined,
    undefined,
    customReferer,
    allowLearnedCache ? learnedReferer : null
  );

  const isBCdnTarget = isBCdnHost(hostname);
  const isMywallpaperTarget = isMywallpaperHost(hostname);
  const isRemoteControlTarget = isRemoteControlMp4Url(targetUrl);
  const shouldForwardClientAbort =
    isRemoteControlTarget || shouldForwardClientAbortForTarget(targetUrl, fromPlaylist);
  const effectiveAbortSignal = shouldForwardClientAbort
    ? (externalAbortSignal ?? incomingRequest.signal ?? null)
    : null;
  const upstreamTimeoutMs = isBCdnTarget
    ? BCDN_PROXY_UPSTREAM_TIMEOUT_MS
    : isMywallpaperTarget
      ? MYWALLPAPER_PROXY_UPSTREAM_TIMEOUT_MS
      : 30000;
  let lastResult: { response: Response; finalUrl: string } | null = null;

  for (let i = 0; i < refererCandidates.length; i++) {
    if (shouldForwardClientAbort && (effectiveAbortSignal?.aborted || incomingRequest.signal?.aborted)) {
      break;
    }
    const candidateRef = refererCandidates[i];
    const headers: Record<string, string> = { ...baseHeaders };
    if (candidateRef) {
      headers['Referer'] = candidateRef;
    } else {
      delete headers['Referer'];
    }

    if (lastResult) {
      await cancelResponseBodySafely(lastResult.response);
    }

    lastResult = await fetchWithRedirects(targetUrl.toString(), {
      method: incomingRequest.method,
      headers,
      timeoutMs: upstreamTimeoutMs,
      ...(shouldForwardClientAbort && effectiveAbortSignal
        ? { signal: effectiveAbortSignal }
        : {}),
    });

    if (lastResult.response.status !== 403) {
      const usedFallback =
        (!customReferer && candidateRef !== primary) ||
        (Boolean(customReferer) && i > 0);

      if (
        allowLearnedCache &&
        learnedStore &&
        (lastResult.response.ok || lastResult.response.status === 206)
      ) {
        try {
          if (
            candidateRef !== primary &&
            candidateRef !== learnedReferer &&
            (!customReferer || i > 0)
          ) {
            const validToStore = normalizeStoredReferer(candidateRef);
            if (validToStore !== null) {
              await learnedStore.set(cacheKey, validToStore, LEARNED_REFERER_TTL_SECONDS);
            }
          } else if (candidateRef === primary && learnedReferer !== null && !customReferer) {
            await learnedStore.delete(cacheKey);
          }
        } catch {
          // Fail-open ao atualizar ou invalidar cache temporário
        }
      }

      return {
        ...lastResult,
        winningReferer: candidateRef,
        winningOrigin: customOrigin ?? null,
        winningUserAgent: customUserAgent ?? null,
        usedFallback,
      };
    }
  }

  if (!lastResult) {
    throw new Error(
      isRemoteControlTarget
        ? 'Requisição MP4 remote_control cancelada pelo cliente.'
        : isBCdnTarget
          ? 'Requisição BunnyCDN cancelada pelo cliente.'
          : isMywallpaperTarget
            ? 'Requisição MyWallpaper cancelada pelo cliente.'
            : 'Requisição HLS cancelada pelo cliente.'
    );
  }

  if (allowLearnedCache && learnedStore && learnedReferer !== null) {
    try {
      await learnedStore.delete(cacheKey);
    } catch {
      // Fail-open ao invalidar cache após 403 em todos os candidatos
    }
  }

  return {
    ...lastResult!,
    winningReferer: refererCandidates[refererCandidates.length - 1] ?? '',
    winningOrigin: customOrigin ?? null,
    winningUserAgent: customUserAgent ?? null,
    usedFallback: refererCandidates.length > 1,
  };
}

export async function handleProxyStreamRequest(
  request: Request,
  deps: ProxyStreamDeps = {}
): Promise<Response> {
  const fetchWithRedirects = deps.fetchWithRedirects ?? safeFetchWithRedirects;
  const nowSecondsFn =
    deps.nowSeconds ??
    (deps.nowMs ? () => Math.floor(deps.nowMs!() / 1000) : () => Math.floor(Date.now() / 1000));
  const nowSeconds = nowSecondsFn();
  const nowMs = deps.nowMs ?? (() => nowSecondsFn() * 1000);
  const detectExpirable = deps.detectExpirableTokens ?? hasExpirableHlsTokens;
  const learnedStore =
    deps.learnedRefererStore !== undefined
      ? deps.learnedRefererStore
      : createMemoryLearnedRefererStore(nowMs);
  const reqUrl = new URL(request.url);
  const rawTarget = reqUrl.searchParams.get('url') ?? '';
  const exp = reqUrl.searchParams.get('exp');
  const sig = reqUrl.searchParams.get('sig');
  const depthParam = reqUrl.searchParams.get('d');
  const depthSigParam = reqUrl.searchParams.get('dsig');
  const refParam = reqUrl.searchParams.get('ref');
  const refSigParam = reqUrl.searchParams.get('rsig');
  const origParam = reqUrl.searchParams.get('orig');
  const origSigParam = reqUrl.searchParams.get('osig');
  const uaParam = reqUrl.searchParams.get('ua');
  const uaSigParam = reqUrl.searchParams.get('uasig');
  const expirableParam = reqUrl.searchParams.get('ex');
  const expirableSigParam = reqUrl.searchParams.get('xsig');

  const urlCheck = validateHttpUrl(rawTarget, MAX_PROXY_URL_LENGTH);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return buildProxyErrorResponse('Parâmetro de URL inválido.', 400);
  }

  if (!verifyProxySignature(urlCheck.normalizedUrl, exp, sig)) {
    return buildProxyErrorResponse('Assinatura de proxy inválida ou expirada.', 403);
  }

  const depthCheck = verifyProxyDepth(
    urlCheck.normalizedUrl,
    exp,
    depthParam,
    depthSigParam
  );
  if (!depthCheck.valid) {
    return buildProxyErrorResponse('Assinatura de profundidade do proxy inválida.', 403);
  }

  const refCheck = verifyProxyReferer(
    urlCheck.normalizedUrl,
    exp,
    refParam,
    refSigParam
  );
  if (!refCheck.valid) {
    return buildProxyErrorResponse('Assinatura de Referer do proxy inválida.', 403);
  }

  const origCheck = verifyProxyOrigin(
    urlCheck.normalizedUrl,
    exp,
    origParam,
    origSigParam
  );
  if (!origCheck.valid) {
    return buildProxyErrorResponse('Assinatura de Origin do proxy inválida.', 403);
  }

  const uaCheck = verifyProxyUserAgent(
    urlCheck.normalizedUrl,
    exp,
    uaParam,
    uaSigParam
  );
  if (!uaCheck.valid) {
    return buildProxyErrorResponse('Assinatura de User-Agent do proxy inválida.', 403);
  }

  const expirableCheck = verifyProxyExpirable(
    urlCheck.normalizedUrl,
    exp,
    expirableParam,
    expirableSigParam
  );
  if (!expirableCheck.valid) {
    return buildProxyErrorResponse('Assinatura de expiração do proxy inválida.', 403);
  }

  const remoteControlAbortBridgeRef: {
    current: ReturnType<typeof createRemoteControlAbortBridge> | null;
    streamId: number | null;
    handedOffToStream: boolean;
  } = {
    current: null,
    streamId: null,
    handedOffToStream: false,
  };

  try {
    const targetUrl = new URL(urlCheck.normalizedUrl);
    if (
      !depthCheck.fromPlaylist &&
      !isDirectMediaHost(targetUrl.hostname) &&
      !isAllowedProxyMediaUrl(targetUrl)
    ) {
      return buildProxyErrorResponse('Extensão de destino não permitida no proxy.', 403);
    }

    const isRemoteControlTarget = isRemoteControlMp4Url(targetUrl);
    const rcStartedAtMs = isRemoteControlTarget ? performance.now() : 0;
    const rcRequestedRange = isRemoteControlTarget
      ? sanitizeRangeHeaderForLog(request.headers.get('range'))
      : 'none';
    if (isRemoteControlTarget) {
      const bridge = createRemoteControlAbortBridge(request.signal);
      const streamId = ++nextRemoteControlProxyStreamId;
      remoteControlAbortBridgeRef.current = bridge;
      remoteControlAbortBridgeRef.streamId = streamId;
      activeRemoteControlProxyStreams.add(streamId);
      console.info('[Hikari Player Proxy MP4][remote_control]', {
        phase: 'request_start',
        streamId,
        method: request.method,
        range: rcRequestedRange,
        activeCount: activeRemoteControlProxyStreams.size,
      });
    }

    const {
      response: upstream,
      finalUrl,
      winningReferer,
      winningOrigin,
      winningUserAgent,
      usedFallback,
    } = await fetchWith403RefererFallback(
      targetUrl,
      request,
      fetchWithRedirects,
      refCheck.referer,
      learnedStore,
      origCheck.origin,
      uaCheck.userAgent,
      remoteControlAbortBridgeRef.current?.controller.signal ?? null,
      depthCheck.fromPlaylist
    );

    const rcHeadersTtfbMs = isRemoteControlTarget
      ? Math.max(0, Math.round(performance.now() - rcStartedAtMs))
      : 0;

    if (
      isRemoteControlTarget &&
      remoteControlAbortBridgeRef.current &&
      (request.signal?.aborted || remoteControlAbortBridgeRef.current.controller.signal.aborted)
    ) {
      await cancelResponseBodySafely(upstream);
      remoteControlAbortBridgeRef.current.controller.abort();
      remoteControlAbortBridgeRef.current.cleanup();
      if (remoteControlAbortBridgeRef.streamId !== null) {
        activeRemoteControlProxyStreams.delete(remoteControlAbortBridgeRef.streamId);
      }
      console.info('[Hikari Player Proxy MP4][remote_control]', {
        phase: 'canceled_before_stream',
        streamId: remoteControlAbortBridgeRef.streamId,
        range: rcRequestedRange,
        status: upstream.status,
        headersTtfbMs: rcHeadersTtfbMs,
        activeAfter: activeRemoteControlProxyStreams.size,
      });
      return buildProxyErrorResponse('Requisição MP4 remote_control cancelada pelo cliente.', 499);
    }

    if (!upstream.ok && upstream.status !== 206) {
      if (isRemoteControlTarget) {
        console.info('[Hikari Player Proxy MP4][remote_control]', {
          phase: 'stream_end',
          streamId: remoteControlAbortBridgeRef.streamId,
          outcome: 'upstream_http_error',
          range: rcRequestedRange,
          status: upstream.status,
          contentRange: sanitizeContentRangeHeaderForLog(upstream.headers.get('content-range')),
          contentLength: (() => {
            const rawCl = upstream.headers.get('content-length');
            return rawCl && /^\d+$/.test(rawCl.trim()) ? Number(rawCl.trim()) : null;
          })(),
          headersTtfbMs: rcHeadersTtfbMs,
          firstByteMs: null,
          bytesSent: 0,
          durationMs: rcHeadersTtfbMs,
          activeAfter: Math.max(
            0,
            activeRemoteControlProxyStreams.size -
              (remoteControlAbortBridgeRef.streamId !== null ? 1 : 0)
          ),
        });
      }
      const isAnidriveUpstream = isAnidriveHost(targetUrl.hostname);
      const resourceType = classifyProxyResourceType(targetUrl, depthCheck.depth);
      const cfDiag = extractSafeCfDiagnosticHeaders(upstream.headers);
      if (upstream.status === 403) {
        const bodyText = await readResponseTextUpToLimit(upstream, 65_536);
        const wafDetected = isWafBlockedResponse(upstream.headers, bodyText);
        const diagMeta: ProxyErrorMeta = {
          provider: isAnidriveUpstream ? 'anidrive' : null,
          resource: resourceType,
          upstreamStatus: 403,
          proxyStatus: 403,
          errorCode: wafDetected ? 'waf_blocked' : 'http_403',
          cfRay: cfDiag.cfRay,
          cfMitigated: cfDiag.cfMitigated,
        };
        if (isAnidriveUpstream || wafDetected) {
          logProxyFailureDiagnostic(diagMeta);
        }
        if (wafDetected) {
          return buildWafBlockedResponse(403, {
            provider: diagMeta.provider,
            resource: diagMeta.resource,
            cfRay: diagMeta.cfRay,
            cfMitigated: diagMeta.cfMitigated,
          });
        }
        return buildProxyErrorResponse('Origem retornou erro HTTP 403.', 403, diagMeta);
      }
      await cancelResponseBodySafely(upstream);
      const proxyStatus = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
      const errMeta: ProxyErrorMeta = {
        provider: isAnidriveUpstream ? 'anidrive' : null,
        resource: resourceType,
        upstreamStatus: upstream.status,
        proxyStatus,
        errorCode: `http_${upstream.status}`,
        cfRay: cfDiag.cfRay,
        cfMitigated: cfDiag.cfMitigated,
      };
      if (isAnidriveUpstream) {
        logProxyFailureDiagnostic(errMeta);
      }
      return buildProxyErrorResponse(
        `Origem retornou erro HTTP ${upstream.status}.`,
        proxyStatus,
        errMeta
      );
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    const finalParsed = new URL(finalUrl);
    if (
      !depthCheck.fromPlaylist &&
      !isDirectMediaHost(finalParsed.hostname) &&
      !isAllowedProxyMediaUrl(finalParsed)
    ) {
      await cancelResponseBodySafely(upstream);
      return buildProxyErrorResponse('Extensão de destino não permitida no proxy.', 403);
    }

    const isAnidriveFinal = isAnidriveHost(finalParsed.hostname);
    const propagatedReferer = isAnidriveFinal
      ? winningReferer || null
      : winningReferer && (usedFallback || Boolean(refCheck.referer))
        ? winningReferer
        : null;
    const propagatedOrigin = isAnidriveFinal ? winningOrigin : origCheck.origin;
    const propagatedUserAgent = isAnidriveFinal
      ? winningUserAgent && winningUserAgent !== BROWSER_UA
        ? winningUserAgent
        : uaCheck.userAgent
      : uaCheck.userAgent;

    if (
      upstream.status !== 206 &&
      shouldInspectForHlsManifest(contentType, finalParsed, depthCheck.fromPlaylist)
    ) {
      const inspectedBridge = remoteControlAbortBridgeRef.current;
      const inspectedStreamId = remoteControlAbortBridgeRef.streamId;
      if (isRemoteControlTarget && inspectedBridge) {
        remoteControlAbortBridgeRef.handedOffToStream = true;
      }
      const inspectedResponse = await handleInspectedUpstreamResponse(
        upstream,
        finalUrl,
        contentType,
        depthCheck.depth,
        targetUrl.toString(),
        propagatedReferer,
        expirableCheck.expirable,
        nowSeconds,
        detectExpirable,
        propagatedOrigin,
        propagatedUserAgent,
        isRemoteControlTarget && inspectedBridge
          ? () => {
              if (!inspectedBridge.controller.signal.aborted) {
                inspectedBridge.controller.abort();
              }
              inspectedBridge.cleanup();
              if (inspectedStreamId !== null) {
                activeRemoteControlProxyStreams.delete(inspectedStreamId);
              }
            }
          : undefined,
        shouldForwardClientAbortForTarget(finalParsed, depthCheck.fromPlaylist)
          ? request.signal
          : null
      );
      if (isRemoteControlTarget && inspectedBridge && !inspectedResponse.body) {
        inspectedBridge.cleanup();
        if (inspectedStreamId !== null) {
          activeRemoteControlProxyStreams.delete(inspectedStreamId);
        }
      }
      return inspectedResponse;
    }

    const outHeaders = buildBinaryResponseHeaders(
      upstream,
      contentType,
      finalParsed,
      expirableCheck.expirable,
      nowSeconds,
      targetUrl.toString(),
      detectExpirable
    );

    if (
      isRemoteControlTarget &&
      upstream.body &&
      remoteControlAbortBridgeRef.current &&
      remoteControlAbortBridgeRef.streamId !== null
    ) {
      const bridge = remoteControlAbortBridgeRef.current;
      const streamId = remoteControlAbortBridgeRef.streamId;
      const contentRangeLog = sanitizeContentRangeHeaderForLog(
        upstream.headers.get('content-range')
      );
      const rawCl = upstream.headers.get('content-length');
      const parsedCl = rawCl && /^\d+$/.test(rawCl.trim()) ? Number(rawCl.trim()) : null;
      remoteControlAbortBridgeRef.handedOffToStream = true;
      const abortableBody = createAbortableRemoteControlStream({
        upstreamBody: upstream.body,
        upstreamController: bridge.controller,
        cleanupAbortListener: bridge.cleanup,
        incomingSignal: request.signal,
        streamId,
        startedAtMs: rcStartedAtMs,
        headersTtfbMs: rcHeadersTtfbMs,
        requestedRange: rcRequestedRange,
        httpStatus: upstream.status,
        contentRange: contentRangeLog,
        contentLength: parsedCl,
      });
      return new Response(abortableBody, {
        status: upstream.status,
        headers: outHeaders,
      });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    if (remoteControlAbortBridgeRef.streamId !== null) {
      console.info('[Hikari Player Proxy MP4][remote_control]', {
        phase: 'stream_end',
        streamId: remoteControlAbortBridgeRef.streamId,
        outcome: remoteControlAbortBridgeRef.current?.controller.signal.aborted
          ? 'client_abort'
          : 'upstream_error',
        activeAfter: Math.max(0, activeRemoteControlProxyStreams.size - 1),
      });
    }
    const failureKind = classifyProxyNetworkFailure(err);
    let safeProvider: 'anidrive' | null = null;
    let safeResource: ProxyResourceType | null = null;
    try {
      const parsedTarget = new URL(urlCheck.normalizedUrl);
      safeProvider = isAnidriveHost(parsedTarget.hostname) ? 'anidrive' : null;
      safeResource = classifyProxyResourceType(parsedTarget, depthCheck.depth);
    } catch {
      // ignore
    }
    const failMeta: ProxyErrorMeta = {
      provider: safeProvider,
      resource: safeResource,
      upstreamStatus: null,
      proxyStatus: 502,
      errorCode: failureKind,
      failureKind,
    };
    if (safeProvider === 'anidrive' || failureKind !== 'network_error') {
      logProxyFailureDiagnostic(failMeta);
    }
    const message =
      err instanceof Error ? err.message : 'Falha ao processar stream via proxy.';
    return buildProxyErrorResponse(message, 502, failMeta);
  } finally {
    if (
      remoteControlAbortBridgeRef.current &&
      !remoteControlAbortBridgeRef.handedOffToStream
    ) {
      remoteControlAbortBridgeRef.current.cleanup();
      if (remoteControlAbortBridgeRef.streamId !== null) {
        activeRemoteControlProxyStreams.delete(remoteControlAbortBridgeRef.streamId);
      }
    }
  }
}

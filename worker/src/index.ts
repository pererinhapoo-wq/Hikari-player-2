const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_MAXIMAIMG_REFERER = 'https://www.anitube.biz/';
const LEGACY_MAXIMAIMG_REFERER = 'https://api.anivideo.net/';
const DEFAULT_COEMPREGOS_REFERER = 'https://www.coempregos.com.br/';
const ANIDRIVE_ORIGIN = 'https://anidrive.click';
const ANIDRIVE_REFERER = 'https://anidrive.click/';
const EXTM3U_BYTES = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55] as const; // "#EXTM3U"
const MAX_PEEK_BYTES = 512;
const MAX_URL_LENGTH = 8192;
const MAX_HLS_REWRITE_DEPTH = 3;
const WAF_BLOCKED_PATTERN = /Attention Required!|you have been blocked/i;
const SEGMENT_CACHE_TTL_SECONDS = 31536000; // 1 ano
const MAX_EXPIRABLE_BINARY_CACHE_SECONDS = 30;
const EXPIRABLE_SAFETY_MARGIN_SECONDS = 5;
const MANIFEST_CACHE_TTL_SECONDS = 5;
const STABLE_SIGN_WINDOW_SECONDS = 60 * 60 * 24 * 7; // 7 dias (chave de cache estável)
export const LEARNED_REFERER_TTL_SECONDS = 15 * 60; // 15 minutos
const MAX_LEARNED_REFERER_ENTRIES = 256;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

export interface WorkerEnv {
  PLAYER_SESSION_SECRET: string;
  PLAYER_MAXIMAIMG_REFERER?: string;
  PLAYER_REFERER_MAP?: string;
  ENVIRONMENT?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface CloudflareCfProperties {
  cacheEverything?: boolean;
  cacheTtl?: number;
}

export type CfRequestInit = RequestInit & {
  cf?: CloudflareCfProperties;
};

export interface WorkerLearnedRefererStore {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string, ttlSeconds: number): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

export interface WorkerFetchDeps {
  fetcher?: (input: string, init?: CfRequestInit) => Promise<Response>;
  edgeCache?: Cache | null;
  nowSeconds?: () => number;
  learnedRefererStore?: WorkerLearnedRefererStore | null;
  detectExpirableTokens?: (input: string) => boolean;
}

interface WorkerLearnedRefererEntry {
  referer: string;
  expiresAtMs: number;
}

const workerLearnedRefererMemory = new Map<string, WorkerLearnedRefererEntry>();

export function clearWorkerLearnedRefererCache(): void {
  workerLearnedRefererMemory.clear();
}

const CF_CHALLENGE_PATTERN = /just a moment|checking your browser|enable javascript and cookies/i;

type WorkerProxyResourceType = 'manifest' | 'level' | 'segment' | 'key';
type WorkerNetworkFailureKind = 'timeout' | 'dns_error' | 'connection_error' | 'network_error';

interface WorkerProxyErrorMeta {
  provider?: 'anidrive' | null;
  resource?: WorkerProxyResourceType | null;
  upstreamStatus?: number | null;
  proxyStatus?: number | null;
  errorCode?: string | null;
  failureKind?: WorkerNetworkFailureKind | null;
  cfRay?: string | null;
  cfMitigated?: string | null;
}

function sanitizeWorkerDiagHeader(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > 128 ? cleaned.slice(0, 128) : cleaned;
}

function extractWorkerCfDiagHeaders(headers: Headers): {
  cfRay: string | null;
  cfMitigated: string | null;
} {
  return {
    cfRay: sanitizeWorkerDiagHeader(headers.get('cf-ray')),
    cfMitigated: sanitizeWorkerDiagHeader(headers.get('cf-mitigated')),
  };
}

function classifyWorkerResourceType(targetUrl: URL, depth = 0): WorkerProxyResourceType {
  const lowerPath = targetUrl.pathname.toLowerCase();
  if (lowerPath.endsWith('.key')) return 'key';
  if (lowerPath.endsWith('.m3u8') || lowerPath.endsWith('.m3u')) {
    return depth > 0 ? 'level' : 'manifest';
  }
  return 'segment';
}

function classifyWorkerNetworkFailure(err: unknown): WorkerNetworkFailureKind {
  if (!err || typeof err !== 'object') return 'network_error';
  const e = err as { name?: string; message?: string; code?: string };
  const name = (e.name ?? '').toLowerCase();
  const code = (e.code ?? '').toUpperCase();
  const message = (e.message ?? '').toLowerCase();
  if (name === 'aborterror' || code === 'ETIMEDOUT' || message.includes('timeout') || message.includes('timed out')) {
    return 'timeout';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || message.includes('enotfound') || message.includes('dns')) {
    return 'dns_error';
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || message.includes('connection')) {
    return 'connection_error';
  }
  return 'network_error';
}

function applyWorkerProxyMetaHeaders(headers: Headers, meta?: WorkerProxyErrorMeta): void {
  if (!meta) return;
  if (meta.errorCode) headers.set('X-Hikari-Proxy-Error', meta.errorCode);
  if (typeof meta.upstreamStatus === 'number' && Number.isFinite(meta.upstreamStatus)) {
    headers.set('X-Hikari-Upstream-Status', String(meta.upstreamStatus));
  }
  if (meta.resource) headers.set('X-Hikari-Resource', meta.resource);
  if (meta.provider) headers.set('X-Hikari-Provider', meta.provider);
  if (meta.cfRay) headers.set('CF-Ray', meta.cfRay);
  if (meta.cfMitigated) headers.set('CF-Mitigated', meta.cfMitigated);
}

function logWorkerProxyFailureDiagnostic(meta: WorkerProxyErrorMeta): void {
  console.warn('[Hikari Worker Proxy][diagnostic]', {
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

function getCorsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Accept, Content-Type',
    'Access-Control-Expose-Headers':
      'Accept-Ranges, Content-Length, Content-Range, CF-Cache-Status, CF-Ray, CF-Mitigated, X-Hikari-Source-Expirable, X-Hikari-Proxy-Error, X-Hikari-Upstream-Status, X-Hikari-Resource, X-Hikari-Provider',
  };
}

const NAMED_EXPIRABLE_PARAM_RE =
  /(?:^|[?&#,;,\s"'/~])(expires|expire|exp|token|sig|lsig|signature|hash|auth|hmac|hdnea|hdnts|policy|key-pair-id|x-amz-expires|x-amz-date|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-expires|x-goog-date|x-goog-signature|x-goog-credential|bcdn_token)=[^\s"'<>&#,;]+/gi;

const SHORT_QUERY_EXPIRABLE_PARAM_RE = /[?&](e|t)=[^&#\s"'<>]+/gi;

const PATH_NAMED_EXPIRY_RE = /\/(?:expires|exp)\/\d{9,13}(?:\/|[?#]|$)/i;

const PATH_NAMED_TOKEN_RE =
  /\/(?:token|sig|signature|hmac|hash|auth)\/(?![^/\s"'?#]*\.(?:m3u8?|ts|m4s|mp4|m4v|webm|webp|key|aac|mp3|vtt|srt|png|jpg|jpeg)(?:[/?#]|$))[A-Za-z0-9._~-]{6,}(?:\/|[?#]|$)/i;

const PATH_PAIRED_TOKEN_TS_RE =
  /\/(?:[A-Za-z0-9_-]{16,}\/(?:1[5-9]\d{8}|2\d{9})|(?:1[5-9]\d{8}|2\d{9})\/[A-Za-z0-9_-]{16,})(?:\/|[?#]|$)/;

const EMBEDDED_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;

export function hasExpirableHlsTokens(input: string): boolean {
  if (!input) return false;
  try {
    NAMED_EXPIRABLE_PARAM_RE.lastIndex = 0;
    if (NAMED_EXPIRABLE_PARAM_RE.test(input)) return true;

    SHORT_QUERY_EXPIRABLE_PARAM_RE.lastIndex = 0;
    if (SHORT_QUERY_EXPIRABLE_PARAM_RE.test(input)) return true;

    if (
      PATH_NAMED_EXPIRY_RE.test(input) ||
      PATH_NAMED_TOKEN_RE.test(input) ||
      PATH_PAIRED_TOKEN_TS_RE.test(input) ||
      EMBEDDED_JWT_RE.test(input)
    ) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

function safeDetectExpirableWorker(
  input: string,
  detector: (value: string) => boolean = hasExpirableHlsTokens
): boolean {
  if (!input) return false;
  try {
    return Boolean(detector(input));
  } catch {
    return true;
  }
}

function parseUnixEpochSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{9,13}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return null;
  return trimmed.length >= 12 ? Math.floor(num / 1000) : num;
}

function parseAmzIsoDateSeconds(raw: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, min, sec);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function extractExpirableTokenRemainingSecondsWorker(
  rawUrl: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): number | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const expiries: number[] = [];
    const paramsLower = new Map<string, string>();

    for (const [k, v] of parsed.searchParams.entries()) {
      paramsLower.set(k.toLowerCase(), v);
    }

    for (const key of ['expire', 'expires', 'exp', 'e', 'x-goog-expires']) {
      const val = paramsLower.get(key);
      if (val) {
        const ts = parseUnixEpochSeconds(val);
        if (ts !== null) {
          expiries.push(ts - nowSeconds);
        }
      }
    }

    for (const nestedKey of ['hdnea', 'hdnts']) {
      const nestedVal = paramsLower.get(nestedKey);
      if (nestedVal) {
        const m = /(?:^|[~&])(?:exp|expires)=(\d{9,13})(?:$|[~&])/i.exec(nestedVal);
        if (m) {
          const ts = parseUnixEpochSeconds(m[1]);
          if (ts !== null) {
            expiries.push(ts - nowSeconds);
          }
        }
      }
    }

    const amzDate = paramsLower.get('x-amz-date');
    const amzExpires = paramsLower.get('x-amz-expires');
    if (amzDate && amzExpires && /^\d+$/.test(amzExpires.trim())) {
      const signedAt = parseAmzIsoDateSeconds(amzDate);
      const ttl = Number(amzExpires.trim());
      if (signedAt !== null && Number.isFinite(ttl) && ttl >= 0) {
        expiries.push(signedAt + ttl - nowSeconds);
      }
    }

    const pathNestedExp = /(?:^|[~/])(?:exp|expires)[=/](\d{9,13})(?:$|[~/?#])/i.exec(
      parsed.pathname
    );
    if (pathNestedExp) {
      const ts = parseUnixEpochSeconds(pathNestedExp[1]);
      if (ts !== null) {
        expiries.push(ts - nowSeconds);
      }
    }

    const pathPaired = /\/(?:1[5-9]\d{8}|2\d{9})(?:\/|$)/.exec(parsed.pathname);
    if (pathPaired && PATH_PAIRED_TOKEN_TS_RE.test(parsed.pathname)) {
      const tsMatch = /(1[5-9]\d{8}|2\d{9})/.exec(pathPaired[0]);
      if (tsMatch) {
        const ts = parseUnixEpochSeconds(tsMatch[1]);
        if (ts !== null) {
          expiries.push(ts - nowSeconds);
        }
      }
    }

    if (expiries.length === 0) return null;
    return Math.min(...expiries);
  } catch {
    return null;
  }
}

function isMaximaimgHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'maximaimg.online' || lower.endsWith('.maximaimg.online');
}

function isMywallpaperHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'mywallpaper-4k-image.net' || lower.endsWith('.mywallpaper-4k-image.net');
}

function isAnidriveHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'anidrive.click' || lower === 'static.anidrive.click';
}

function isWorkerLatencywriterHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower === 'latencywriter-uplink.com' || lower.endsWith('.latencywriter-uplink.com');
}

function isWorkerLatencywriterUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isWorkerLatencywriterHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isWorkerRemoteControlMp4Url(rawUrl: string | URL | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = typeof rawUrl === 'string' ? new URL(rawUrl.trim()) : rawUrl;
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    if (!parsed.pathname.toLowerCase().endsWith('/remote_control.php')) {
      return false;
    }
    const fileParam = parsed.searchParams.get('file')?.trim().toLowerCase() ?? '';
    if (!fileParam) return false;
    return fileParam.includes('.mp4') || fileParam.includes('.m4v');
  } catch {
    return false;
  }
}

let nextWorkerRemoteControlStreamId = 0;
const activeWorkerRemoteControlStreams = new Set<number>();

function sanitizeWorkerRangeForLog(rawRange: string | null): string {
  if (!rawRange) return 'none';
  const trimmed = rawRange.trim();
  return /^bytes=\d*-\d*$/i.test(trimmed) ? trimmed.toLowerCase() : 'invalid';
}

function sanitizeWorkerContentRangeForLog(rawContentRange: string | null): string {
  if (!rawContentRange) return 'none';
  const trimmed = rawContentRange.trim();
  return /^bytes\s+(?:\d+-\d+|\*)\/(?:\d+|\*)$/i.test(trimmed)
    ? trimmed.toLowerCase()
    : 'present';
}

function createWorkerRemoteControlAbortBridge(incomingSignal?: AbortSignal | null) {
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

function createWorkerAbortableRemoteControlStream(params: {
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
      // ignore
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
    activeWorkerRemoteControlStreams.delete(streamId);
    if (outcome !== 'upstream_end') {
      if (!upstreamController.signal.aborted) {
        upstreamController.abort();
      }
      try {
        await reader.cancel(reason);
      } catch {
        // ignore
      }
    }
    releaseReader();
    console.info('[Hikari Worker Proxy MP4][remote_control]', {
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
      durationMs: Math.max(0, Math.round(Date.now() - startedAtMs)),
      activeAfter: activeWorkerRemoteControlStreams.size,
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
        if (closed) return;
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
            firstByteMs = Math.max(0, Math.round(Date.now() - startedAtMs));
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

function isWafBlockedBody(bodyText: string): boolean {
  return WAF_BLOCKED_PATTERN.test(bodyText) || CF_CHALLENGE_PATTERN.test(bodyText);
}

function isWorkerWafBlockedResponse(headers: Headers, bodyText: string): boolean {
  const mitigated = headers.get('cf-mitigated')?.trim().toLowerCase();
  if (mitigated === 'challenge' || mitigated === 'block') return true;
  return isWafBlockedBody(bodyText);
}

function isR2StorageHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower === 'r2.cloudflarestorage.com' || lower.endsWith('.r2.cloudflarestorage.com');
}

function isR2StorageUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return isR2StorageHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isGoogleVideoHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower === 'googlevideo.com' || lower.endsWith('.googlevideo.com');
}

function isGoogleVideoPlaybackUrl(url: URL): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }
  if (!isGoogleVideoHost(url.hostname)) {
    return false;
  }
  const path = url.pathname.toLowerCase();
  return path === '/videoplayback' || path.startsWith('/videoplayback/');
}

export function isGoogleVideoUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return isGoogleVideoPlaybackUrl(parsed);
  } catch {
    return false;
  }
}

function isCdnSubdomainHost(hostname: string): boolean {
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

function validateHttpUrl(raw: string): { valid: boolean; normalizedUrl?: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    return { valid: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false };
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return { valid: false };
  }
  return { valid: true, normalizedUrl: parsed.toString() };
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isIpv4Literal(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function isPrivateOrBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  if (isIpv4Literal(host)) {
    return isPrivateIpv4(host);
  }

  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fc') || host.startsWith('fd')) return true;
    if (
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb')
    ) {
      return true;
    }
    if (host.startsWith('ff')) return true;
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      return isIpv4Literal(mapped) ? isPrivateIpv4(mapped) : true;
    }
  }

  return false;
}

function assertSafeExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL inválida para requisição externa.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Protocolo não permitido.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Credenciais na URL não são permitidas.');
  }
  if (isPrivateOrBlockedHostname(parsed.hostname)) {
    throw new Error('Destino de rede interno ou reservado bloqueado.');
  }
  return parsed;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const keyBytes = new TextEncoder().encode(secret);
  return await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function createWorkerProxySignature(
  targetUrl: string,
  expUnixSeconds: number,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy:${targetUrl}:${expUnixSeconds}`);
  const sigBuf = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function verifyWorkerProxySignature(
  targetUrl: string,
  expParam: string | null,
  sigParam: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!expParam || !sigParam) return false;
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp < nowSeconds) return false;

  const sigBytes = base64UrlToBytes(sigParam);
  if (!sigBytes || sigBytes.byteLength !== 32) return false;

  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy:${targetUrl}:${exp}`);
  return await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as unknown as BufferSource,
    payload as unknown as BufferSource
  );
}

export async function createWorkerDepthSignature(
  targetUrl: string,
  expUnixSeconds: number,
  depth: number,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-depth:${targetUrl}:${expUnixSeconds}:${depth}`);
  const sigBuf = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function verifyWorkerProxyDepth(
  targetUrl: string,
  expParam: string | null,
  depthParam: string | null,
  depthSigParam: string | null,
  secret: string
): Promise<{ valid: boolean; depth: number; fromPlaylist: boolean }> {
  if (depthParam === null) {
    return { valid: true, depth: 0, fromPlaylist: false };
  }
  if (!expParam || !depthSigParam) {
    return { valid: false, depth: 0, fromPlaylist: false };
  }
  const exp = Number(expParam);
  const depth = Number(depthParam);
  if (
    !Number.isInteger(exp) ||
    !Number.isInteger(depth) ||
    depth < 1 ||
    depth > MAX_HLS_REWRITE_DEPTH + 1
  ) {
    return { valid: false, depth: 0, fromPlaylist: false };
  }

  const sigBytes = base64UrlToBytes(depthSigParam);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { valid: false, depth: 0, fromPlaylist: false };
  }

  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-depth:${targetUrl}:${exp}:${depth}`);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as unknown as BufferSource,
    payload as unknown as BufferSource
  );

  return valid
    ? { valid: true, depth, fromPlaylist: true }
    : { valid: false, depth: 0, fromPlaylist: false };
}

export async function createWorkerRefererSignature(
  targetUrl: string,
  expUnixSeconds: number,
  referer: string,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-ref:${targetUrl}:${expUnixSeconds}:${referer}`);
  const sigBuf = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function verifyWorkerProxyReferer(
  targetUrl: string,
  expParam: string | null,
  refParam: string | null,
  refSigParam: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<{ valid: boolean; referer: string | null }> {
  if (refParam === null) {
    return { valid: true, referer: null };
  }
  if (!expParam || !refSigParam || !refParam.trim()) {
    return { valid: false, referer: null };
  }
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp < nowSeconds) {
    return { valid: false, referer: null };
  }
  let parsedRef: URL;
  try {
    parsedRef = new URL(refParam);
  } catch {
    return { valid: false, referer: null };
  }
  if (
    (parsedRef.protocol !== 'http:' && parsedRef.protocol !== 'https:') ||
    parsedRef.username ||
    parsedRef.password
  ) {
    return { valid: false, referer: null };
  }
  const sigBytes = base64UrlToBytes(refSigParam);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { valid: false, referer: null };
  }
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-ref:${targetUrl}:${exp}:${refParam}`);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as unknown as BufferSource,
    payload as unknown as BufferSource
  );
  return valid ? { valid: true, referer: refParam } : { valid: false, referer: null };
}

export async function createWorkerOriginSignature(
  targetUrl: string,
  expUnixSeconds: number,
  origin: string,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-orig:${targetUrl}:${expUnixSeconds}:${origin}`);
  const sigBuf = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function verifyWorkerProxyOrigin(
  targetUrl: string,
  expParam: string | null,
  origParam: string | null,
  origSigParam: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<{ valid: boolean; origin: string | null }> {
  if (origParam === null) {
    return { valid: true, origin: null };
  }
  if (!expParam || !origSigParam || !origParam.trim()) {
    return { valid: false, origin: null };
  }
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp < nowSeconds) {
    return { valid: false, origin: null };
  }
  let parsedOrig: URL;
  try {
    parsedOrig = new URL(origParam);
  } catch {
    return { valid: false, origin: null };
  }
  if (
    (parsedOrig.protocol !== 'http:' && parsedOrig.protocol !== 'https:') ||
    parsedOrig.username ||
    parsedOrig.password
  ) {
    return { valid: false, origin: null };
  }
  const sigBytes = base64UrlToBytes(origSigParam);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { valid: false, origin: null };
  }
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-orig:${targetUrl}:${exp}:${origParam}`);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as unknown as BufferSource,
    payload as unknown as BufferSource
  );
  return valid ? { valid: true, origin: parsedOrig.origin } : { valid: false, origin: null };
}

export async function createWorkerUserAgentSignature(
  targetUrl: string,
  expUnixSeconds: number,
  userAgent: string,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-ua:${targetUrl}:${expUnixSeconds}:${userAgent}`);
  const sigBuf = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function verifyWorkerProxyUserAgent(
  targetUrl: string,
  expParam: string | null,
  uaParam: string | null,
  uaSigParam: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<{ valid: boolean; userAgent: string | null }> {
  if (uaParam === null) {
    return { valid: true, userAgent: null };
  }
  if (!expParam || !uaSigParam || !uaParam.trim()) {
    return { valid: false, userAgent: null };
  }
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp < nowSeconds) {
    return { valid: false, userAgent: null };
  }
  const cleanUa = uaParam.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleanUa) {
    return { valid: false, userAgent: null };
  }
  const sigBytes = base64UrlToBytes(uaSigParam);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { valid: false, userAgent: null };
  }
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-ua:${targetUrl}:${exp}:${cleanUa}`);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as unknown as BufferSource,
    payload as unknown as BufferSource
  );
  return valid ? { valid: true, userAgent: cleanUa } : { valid: false, userAgent: null };
}

export async function createWorkerExpirableSignature(
  targetUrl: string,
  expUnixSeconds: number,
  secret: string
): Promise<string> {
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-exp:${targetUrl}:${expUnixSeconds}:1`);
  const sigBuf = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToBase64Url(new Uint8Array(sigBuf));
}

export async function verifyWorkerProxyExpirable(
  targetUrl: string,
  expParam: string | null,
  expirableParam: string | null,
  expirableSigParam: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<{ valid: boolean; expirable: boolean }> {
  if (expirableParam === null) {
    return { valid: true, expirable: false };
  }
  if (expirableParam !== '1' || !expParam || !expirableSigParam) {
    return { valid: false, expirable: false };
  }
  const exp = Number(expParam);
  if (!Number.isInteger(exp) || exp < nowSeconds) {
    return { valid: false, expirable: false };
  }
  const sigBytes = base64UrlToBytes(expirableSigParam);
  if (!sigBytes || sigBytes.byteLength !== 32) {
    return { valid: false, expirable: false };
  }
  const key = await importHmacKey(secret);
  const payload = new TextEncoder().encode(`proxy-exp:${targetUrl}:${exp}:1`);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as unknown as BufferSource,
    payload as unknown as BufferSource
  );
  return valid ? { valid: true, expirable: true } : { valid: false, expirable: false };
}

export function getStableSegmentExpiry(nowSeconds = Math.floor(Date.now() / 1000)): number {
  return (Math.floor(nowSeconds / STABLE_SIGN_WINDOW_SECONDS) + 2) * STABLE_SIGN_WINDOW_SECONDS;
}

function normalizeWorkerStoredReferer(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw === '') return '';
  const check = validateHttpUrl(raw);
  if (check.valid && check.normalizedUrl) {
    return check.normalizedUrl;
  }
  return null;
}

function resolveWorkerRefererCacheEnvScope(request: Request, env: WorkerEnv): string {
  const envTag = env.ENVIRONMENT?.trim().toLowerCase() || 'default';
  try {
    const workerHost = new URL(request.url).hostname.toLowerCase();
    return `${envTag}:${workerHost}`;
  } catch {
    return envTag;
  }
}

function buildWorkerLearnedRefererKey(envScope: string, hostname: string): string {
  return `${envScope}|${hostname}`;
}

function parseWorkerLearnedRefererKey(key: string): { envScope: string; hostname: string } {
  const sep = key.indexOf('|');
  if (sep === -1) return { envScope: 'default', hostname: key };
  return { envScope: key.slice(0, sep), hostname: key.slice(sep + 1) };
}

function buildWorkerLearnedRefererCacheRequest(key: string): Request {
  const { envScope, hostname } = parseWorkerLearnedRefererKey(key);
  const cacheUrl = new URL('https://hikari-learned-referer.internal/v1');
  cacheUrl.searchParams.set('env', envScope);
  cacheUrl.searchParams.set('host', hostname);
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

function createWorkerMemoryLearnedRefererStore(nowSeconds: () => number): WorkerLearnedRefererStore {
  return {
    get(key: string): string | null {
      const entry = workerLearnedRefererMemory.get(key);
      if (!entry) return null;
      if (entry.expiresAtMs <= nowSeconds() * 1000) {
        workerLearnedRefererMemory.delete(key);
        return null;
      }
      const normalized = normalizeWorkerStoredReferer(entry.referer);
      if (normalized === null) {
        workerLearnedRefererMemory.delete(key);
        return null;
      }
      return normalized;
    },
    set(key: string, value: string, ttlSeconds: number): void {
      const normalized = normalizeWorkerStoredReferer(value);
      if (normalized === null || ttlSeconds <= 0) return;
      if (!workerLearnedRefererMemory.has(key) && workerLearnedRefererMemory.size >= MAX_LEARNED_REFERER_ENTRIES) {
        const oldestKey = workerLearnedRefererMemory.keys().next().value;
        if (oldestKey !== undefined) {
          workerLearnedRefererMemory.delete(oldestKey);
        }
      }
      workerLearnedRefererMemory.set(key, {
        referer: normalized,
        expiresAtMs: nowSeconds() * 1000 + ttlSeconds * 1000,
      });
    },
    delete(key: string): void {
      workerLearnedRefererMemory.delete(key);
    },
  };
}

function createWorkerEdgeLearnedRefererStore(
  edgeCache: Cache,
  nowSeconds: () => number,
  ctx?: WorkerExecutionContext
): WorkerLearnedRefererStore {
  return {
    async get(key: string): Promise<string | null> {
      const cacheReq = buildWorkerLearnedRefererCacheRequest(key);
      const cached = await edgeCache.match(cacheReq);
      if (!cached) return null;
      const payload = (await cached.json()) as { referer?: unknown; expiresAtMs?: unknown };
      if (
        !payload ||
        typeof payload.expiresAtMs !== 'number' ||
        payload.expiresAtMs <= nowSeconds() * 1000 ||
        typeof payload.referer !== 'string'
      ) {
        const delPromise = edgeCache.delete(cacheReq).catch(() => {});
        if (ctx) {
          ctx.waitUntil(delPromise);
        } else {
          await delPromise;
        }
        return null;
      }
      const normalized = normalizeWorkerStoredReferer(payload.referer);
      if (normalized === null) {
        const delPromise = edgeCache.delete(cacheReq).catch(() => {});
        if (ctx) {
          ctx.waitUntil(delPromise);
        } else {
          await delPromise;
        }
        return null;
      }
      return normalized;
    },
    async set(key: string, value: string, ttlSeconds: number): Promise<void> {
      const normalized = normalizeWorkerStoredReferer(value);
      if (normalized === null || ttlSeconds <= 0) return;
      const cacheReq = buildWorkerLearnedRefererCacheRequest(key);
      const res = new Response(
        JSON.stringify({
          referer: normalized,
          expiresAtMs: nowSeconds() * 1000 + ttlSeconds * 1000,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': `public, max-age=${ttlSeconds}`,
          },
        }
      );
      const putPromise = edgeCache.put(cacheReq, res).catch(() => {});
      if (ctx) {
        ctx.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    },
    async delete(key: string): Promise<void> {
      const cacheReq = buildWorkerLearnedRefererCacheRequest(key);
      const delPromise = edgeCache.delete(cacheReq).catch(() => {});
      if (ctx) {
        ctx.waitUntil(delPromise);
      } else {
        await delPromise;
      }
    },
  };
}

function resolveUpstreamRefererMatch(
  targetUrl: URL,
  env: WorkerEnv
): { primary: string; matchedRule: boolean } {
  const hostname = targetUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (hostname === 'doce-de-leite-vegano.b-cdn.net') {
    return { primary: 'https://www.sbt.com.br/', matchedRule: true };
  }
  const rules = new Map<string, string>([
    ['maximaimg.online', env.PLAYER_MAXIMAIMG_REFERER?.trim() || DEFAULT_MAXIMAIMG_REFERER],
    ['mywallpaper-4k-image.net', DEFAULT_MAXIMAIMG_REFERER],
    ['public.blob.vercel-storage.com', ''],
    ['anitube22.vip', DEFAULT_COEMPREGOS_REFERER],
    ['anitube.biz', DEFAULT_COEMPREGOS_REFERER],
    ['anitube.zip', DEFAULT_COEMPREGOS_REFERER],
    ['anitube.ninja', DEFAULT_COEMPREGOS_REFERER],
    ['hinatasoul.com', DEFAULT_COEMPREGOS_REFERER],
    ['anidrive.click', ANIDRIVE_REFERER],
    ['static.anidrive.click', targetUrl.toString()],
    ['latencywriter-uplink.com', ''],
  ]);

  const rawMap = env.PLAYER_REFERER_MAP?.trim();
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
          const refCheck = validateHttpUrl(trimmedRef);
          if (refCheck.valid && refCheck.normalizedUrl) {
            rules.set(pattern, refCheck.normalizedUrl);
          }
        }
      }
    } catch {
      // Ignora JSON inválido e usa fallback abaixo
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
    return { primary: DEFAULT_MAXIMAIMG_REFERER, matchedRule: false };
  }

  return { primary: `${targetUrl.origin}/`, matchedRule: false };
}

export function resolveUpstreamReferer(targetUrl: URL, env: WorkerEnv): string {
  return resolveUpstreamRefererMatch(targetUrl, env).primary;
}

export function resolveUpstreamRefererCandidates(
  targetUrl: URL,
  env: WorkerEnv,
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
    const normalizedLearned = normalizeWorkerStoredReferer(learnedReferer);
    if (normalizedLearned !== null) {
      pushUnique(normalizedLearned);
    }
  }

  const { primary, matchedRule } = resolveUpstreamRefererMatch(targetUrl, env);
  pushUnique(primary);

  if (isMaximaimgHost(hostname)) {
    pushUnique(DEFAULT_MAXIMAIMG_REFERER);
    pushUnique(LEGACY_MAXIMAIMG_REFERER);
    pushUnique(hostOrigin);
    pushUnique('');
    return candidates;
  }

  if (isMywallpaperHost(hostname)) {
    pushUnique(DEFAULT_MAXIMAIMG_REFERER);
    pushUnique(LEGACY_MAXIMAIMG_REFERER);
    pushUnique(DEFAULT_COEMPREGOS_REFERER);
    pushUnique('');
    pushUnique(hostOrigin);
    return candidates;
  }

  if (isWorkerLatencywriterHost(hostname)) {
    pushUnique('');
    pushUnique(hostOrigin);
    return candidates;
  }

  if (isCdnSubdomainHost(hostname) || matchedRule) {
    pushUnique(DEFAULT_MAXIMAIMG_REFERER);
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
  env: WorkerEnv,
  customReferer?: string | null,
  customOrigin?: string | null,
  customUserAgent?: string | null
): Headers {
  const headers = new Headers();
  const cleanUa =
    typeof customUserAgent === 'string'
      ? customUserAgent.replace(/[\r\n\0]+/g, ' ').trim()
      : '';
  headers.set('User-Agent', cleanUa || BROWSER_UA);
  headers.set('Accept', '*/*');

  let referer = resolveUpstreamReferer(targetUrl, env);
  if (customReferer && customReferer.trim()) {
    const check = validateHttpUrl(customReferer);
    if (check.valid && check.normalizedUrl) {
      referer = check.normalizedUrl;
    }
  }
  if (referer) {
    headers.set('Referer', referer);
  }

  // Encaminhar apenas Range para seeking; remover Origin do cliente e aplicar apenas Origin assinado por fonte.
  const range = incomingRequest.headers.get('range');
  if (range) {
    headers.set('Range', range);
  }
  headers.delete('Origin');
  if (customOrigin && customOrigin.trim()) {
    const origCheck = validateHttpUrl(customOrigin);
    if (origCheck.valid && origCheck.normalizedUrl) {
      try {
        headers.set('Origin', new URL(origCheck.normalizedUrl).origin);
      } catch {
        // ignore
      }
    }
  } else if (isAnidriveHost(targetUrl.hostname)) {
    headers.set('Origin', ANIDRIVE_ORIGIN);
  } else if (
    targetUrl.hostname.toLowerCase().replace(/\.+$/, '') === 'doce-de-leite-vegano.b-cdn.net'
  ) {
    headers.set('Origin', 'https://www.sbt.com.br');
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
    lowerPath.endsWith('.m3u')
  ) {
    return true;
  }
  return fromPlaylist;
}

function bytesStartWithExtM3u(bytes: Uint8Array): boolean {
  let offset = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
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

function hasEnoughBytesToDecide(prefix: Uint8Array): boolean {
  let offset = 0;
  if (prefix.length >= 3 && prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) {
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

function isPassthroughUriScheme(trimmedUri: string): boolean {
  const lower = trimmedUri.toLowerCase();
  return (
    lower.startsWith('data:') ||
    lower.startsWith('skd:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:')
  );
}

const WORKER_ANISTREAM_HOST = 'app.anistream.biz';

function normalizeWorkerAniStreamHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '');
}

function isWorkerAniStreamUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return normalizeWorkerAniStreamHostname(new URL(rawUrl).hostname) === WORKER_ANISTREAM_HOST;
  } catch {
    return false;
  }
}

function isWorkerLatencywriterAuthorizedTarget(baseObj: URL, resolved: URL): boolean {
  return (
    baseObj.protocol === resolved.protocol &&
    baseObj.port === resolved.port &&
    !resolved.username &&
    !resolved.password &&
    isWorkerLatencywriterHost(baseObj.hostname) &&
    isWorkerLatencywriterHost(resolved.hostname)
  );
}

function decodeWorkerRawQueryKey(rawKey: string): string {
  const plusAsSpace = rawKey.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return rawKey;
  }
}

function propagateWorkerMissingQueryParamsExact(baseObj: URL, resolved: URL): string {
  if (!baseObj.search || baseObj.search === '?') {
    return resolved.toString();
  }

  if (!resolved.search || resolved.search === '?') {
    resolved.search = baseObj.search;
    return resolved.toString();
  }

  const existingLowerKeys = new Set<string>();
  for (const existingKey of resolved.searchParams.keys()) {
    existingLowerKeys.add(existingKey.toLowerCase());
  }

  const missingPairs: string[] = [];
  for (const rawPair of baseObj.search.slice(1).split('&')) {
    if (!rawPair) continue;
    const eqIdx = rawPair.indexOf('=');
    const rawKey = eqIdx === -1 ? rawPair : rawPair.slice(0, eqIdx);
    const decodedKey = decodeWorkerRawQueryKey(rawKey);
    if (!existingLowerKeys.has(decodedKey.toLowerCase())) {
      missingPairs.push(rawPair);
    }
  }

  if (missingPairs.length > 0) {
    const cleanedExisting = resolved.search.slice(1).replace(/&+$/, '');
    resolved.search = cleanedExisting
      ? `?${cleanedExisting}&${missingPairs.join('&')}`
      : `?${missingPairs.join('&')}`;
  }

  return resolved.toString();
}

function resolveWorkerHlsResourceUrl(trimmedUri: string, baseUrl: string): string {
  const baseObj = new URL(baseUrl);
  const resolved = new URL(trimmedUri, baseObj);

  if (
    baseObj.protocol === resolved.protocol &&
    baseObj.port === resolved.port &&
    normalizeWorkerAniStreamHostname(baseObj.hostname) === WORKER_ANISTREAM_HOST &&
    normalizeWorkerAniStreamHostname(resolved.hostname) === WORKER_ANISTREAM_HOST
  ) {
    const existingLowerKeys = new Set<string>();
    for (const existingKey of resolved.searchParams.keys()) {
      existingLowerKeys.add(existingKey.toLowerCase());
    }

    for (const [key, value] of baseObj.searchParams.entries()) {
      if (!existingLowerKeys.has(key.toLowerCase())) {
        resolved.searchParams.append(key, value);
      }
    }

    return resolved.toString();
  }

  // B-CDN desta fonte usa token de query no manifesto e pode omiti-lo
  // nas referências relativas. Só propaga credenciais dentro do mesmo host exato.
  if (
    baseObj.protocol === resolved.protocol &&
    baseObj.port === resolved.port &&
    normalizeWorkerAniStreamHostname(baseObj.hostname) === 'doce-de-leite-vegano.b-cdn.net' &&
    normalizeWorkerAniStreamHostname(resolved.hostname) === 'doce-de-leite-vegano.b-cdn.net' &&
    baseObj.pathname.toLowerCase().startsWith('/sbt/f-cdn/google/node/playready/')
  ) {
    return propagateWorkerMissingQueryParamsExact(baseObj, resolved);
  }

  if (isWorkerLatencywriterHost(baseObj.hostname)) {
    if (!isWorkerLatencywriterAuthorizedTarget(baseObj, resolved)) {
      return resolved.toString();
    }
    return propagateWorkerMissingQueryParamsExact(baseObj, resolved);
  }

  return resolved.toString();
}

async function rewriteM3u8PlaylistAsync(
  playlistContent: string,
  baseUrl: string,
  signFn: (resolvedUrl: string) => Promise<string>,
  visitedUrls?: ReadonlySet<string>
): Promise<string> {
  const lines = playlistContent.split(/\r?\n/);
  const cache = new Map<string, string>();
  const visitedPlaylistUrls = new Set<string>(visitedUrls);
  visitedPlaylistUrls.add(baseUrl);
  let expectVariantLine = false;

  const isLoopVariantUri = (rawUri: string): boolean => {
    const trimmed = rawUri.trim();
    if (!trimmed || isPassthroughUriScheme(trimmed)) return false;
    try {
      const resolved = resolveWorkerHlsResourceUrl(trimmed, baseUrl);
      return visitedPlaylistUrls.has(resolved);
    } catch {
      return false;
    }
  };

  const resolveAndSign = async (rawUri: string): Promise<string> => {
    const trimmed = rawUri.trim();
    if (!trimmed || isPassthroughUriScheme(trimmed)) {
      return rawUri;
    }
    const absolute = resolveWorkerHlsResourceUrl(trimmed, baseUrl);
    const cached = cache.get(absolute);
    if (cached) return cached;
    const signed = await signFn(absolute);
    cache.set(absolute, signed);
    return signed;
  };

  const output: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      output.push(line);
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (/^#EXT-X-STREAM-INF\b/i.test(trimmed)) {
        expectVariantLine = true;
      }

      if (/^#EXT-X-PREFETCH:/i.test(trimmed)) {
        const rawPrefetchUri = trimmed.slice('#EXT-X-PREFETCH:'.length).trim();
        try {
          const proxied = await resolveAndSign(rawPrefetchUri);
          output.push(`#EXT-X-PREFETCH:${proxied}`);
        } catch {
          output.push(line);
        }
        continue;
      }

      const isPlaylistRefTag = /^#(?:EXT-X-MEDIA|EXT-X-I-FRAME-STREAM-INF)\b/i.test(trimmed);

      const regex = /URI\s*=\s*(?:(["'])([^"']+)\1|([^,\s]+))/gi;
      let lastIndex = 0;
      let rebuilt = '';
      let match: RegExpExecArray | null;
      while ((match = regex.exec(line)) !== null) {
        rebuilt += line.slice(lastIndex, match.index);
        const quote = match[1];
        const uriValue = match[2] ?? match[3] ?? '';
        const outQuote = quote ?? '"';
        try {
          if (isPlaylistRefTag && isLoopVariantUri(uriValue)) {
            const absolute = resolveWorkerHlsResourceUrl(uriValue.trim(), baseUrl);
            rebuilt += `URI=${outQuote}${absolute}${outQuote}`;
          } else {
            const proxied = await resolveAndSign(uriValue);
            rebuilt += `URI=${outQuote}${proxied}${outQuote}`;
          }
        } catch {
          rebuilt += quote ? `URI=${quote}${uriValue}${quote}` : `URI=${uriValue}`;
        }
        lastIndex = regex.lastIndex;
      }
      rebuilt += line.slice(lastIndex);
      output.push(rebuilt);
      continue;
    }

    const isVariantLine = expectVariantLine;
    expectVariantLine = false;
    try {
      if (isVariantLine && isLoopVariantUri(trimmed)) {
        output.push(resolveWorkerHlsResourceUrl(trimmed, baseUrl));
      } else {
        output.push(await resolveAndSign(trimmed));
      }
    } catch {
      output.push(line);
    }
  }

  return output.join('\n');
}

function resolveBinaryContentType(contentType: string, targetUrl?: URL): string {
  const lowerCt = contentType.toLowerCase();
  if (targetUrl && targetUrl.pathname.toLowerCase().endsWith('.webp')) {
    if (!lowerCt || lowerCt.startsWith('image/') || lowerCt === 'application/octet-stream') {
      return 'video/mp2t';
    }
  }
  if (
    targetUrl &&
    isWorkerRemoteControlMp4Url(targetUrl) &&
    (!lowerCt || lowerCt === 'application/octet-stream' || lowerCt === 'binary/octet-stream')
  ) {
    return 'video/mp4';
  }
  return contentType || 'application/octet-stream';
}

interface OriginCacheDirectives {
  hasNoStore: boolean;
  hasNoCache: boolean;
  hasPrivate: boolean;
  effectiveMaxAge: number | null;
}

function parseOriginCacheDirectivesWorker(upstream: Response): OriginCacheDirectives {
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

function buildBinaryResponseHeaders(
  upstream: Response,
  contentType: string,
  targetUrl?: URL,
  inheritedExpirable = false,
  nowSeconds = Math.floor(Date.now() / 1000),
  sourceTargetUrl?: string,
  detectExpirable: (input: string) => boolean = hasExpirableHlsTokens
): Headers {
  const outHeaders = new Headers(getCorsHeaders());
  outHeaders.set('Content-Type', resolveBinaryContentType(contentType, targetUrl));
  const isR2Target =
    isR2StorageUrl(sourceTargetUrl ?? '') ||
    Boolean(targetUrl && isR2StorageHost(targetUrl.hostname));
  const isGoogleVideoTarget =
    isGoogleVideoUrl(sourceTargetUrl ?? '') ||
    Boolean(targetUrl && isGoogleVideoPlaybackUrl(targetUrl));
  const isAniStreamTarget =
    isWorkerAniStreamUrl(sourceTargetUrl) ||
    Boolean(targetUrl && normalizeWorkerAniStreamHostname(targetUrl.hostname) === WORKER_ANISTREAM_HOST);
  const isLatencywriterTarget =
    isWorkerLatencywriterUrl(sourceTargetUrl) ||
    Boolean(targetUrl && isWorkerLatencywriterHost(targetUrl.hostname));
  const isRemoteControlMp4Target =
    isWorkerRemoteControlMp4Url(sourceTargetUrl) ||
    Boolean(targetUrl && isWorkerRemoteControlMp4Url(targetUrl));
  const isExpirable =
    inheritedExpirable ||
    isR2Target ||
    isGoogleVideoTarget ||
    isLatencywriterTarget ||
    Boolean(sourceTargetUrl && safeDetectExpirableWorker(sourceTargetUrl, detectExpirable)) ||
    Boolean(targetUrl && safeDetectExpirableWorker(targetUrl.toString(), detectExpirable));
  const origin = parseOriginCacheDirectivesWorker(upstream);

  let cacheHeader: string;
  let cdnCacheHeader: string;

  if (isGoogleVideoTarget) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
    outHeaders.set('X-Hikari-Source-Expirable', '1');
  } else if (isLatencywriterTarget) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
    outHeaders.set('X-Hikari-Source-Expirable', '1');
  } else if (isAniStreamTarget || isRemoteControlMp4Target) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
  } else if (isExpirable) {
    cdnCacheHeader = 'no-store';
    if (
      origin.hasNoStore ||
      origin.hasNoCache ||
      origin.effectiveMaxAge === 0 ||
      (origin.hasPrivate && origin.effectiveMaxAge === null)
    ) {
      cacheHeader = 'no-store';
    } else {
      const candidateRemaining =
        (targetUrl
          ? extractExpirableTokenRemainingSecondsWorker(targetUrl.toString(), nowSeconds)
          : null) ??
        (sourceTargetUrl
          ? extractExpirableTokenRemainingSecondsWorker(sourceTargetUrl, nowSeconds)
          : null);

      if (candidateRemaining === null) {
        cacheHeader = 'no-store';
      } else {
        const capped = Math.min(
          MAX_EXPIRABLE_BINARY_CACHE_SECONDS,
          Math.floor(candidateRemaining) - EXPIRABLE_SAFETY_MARGIN_SECONDS,
          origin.effectiveMaxAge ?? MAX_EXPIRABLE_BINARY_CACHE_SECONDS
        );
        cacheHeader =
          capped > 0 ? `private, max-age=${capped}, must-revalidate` : 'no-store';
      }
    }
    outHeaders.set('X-Hikari-Source-Expirable', '1');
  } else if (origin.hasNoStore) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
  } else if (origin.hasPrivate) {
    const capped = origin.effectiveMaxAge !== null ? Math.min(300, origin.effectiveMaxAge) : 0;
    cacheHeader = capped > 0 ? `private, max-age=${capped}, must-revalidate` : 'private, no-store';
    cdnCacheHeader = 'no-store';
  } else if (origin.hasNoCache || origin.effectiveMaxAge === 0) {
    cacheHeader = 'no-cache, must-revalidate';
    cdnCacheHeader = 'no-cache, must-revalidate';
  } else if (origin.effectiveMaxAge !== null && origin.effectiveMaxAge < SEGMENT_CACHE_TTL_SECONDS) {
    cacheHeader = `public, max-age=${origin.effectiveMaxAge}`;
    cdnCacheHeader = `public, max-age=${origin.effectiveMaxAge}`;
  } else {
    cacheHeader = `public, max-age=${SEGMENT_CACHE_TTL_SECONDS}, immutable`;
    cdnCacheHeader = `public, max-age=${SEGMENT_CACHE_TTL_SECONDS}, immutable`;
  }

  outHeaders.set('Cache-Control', cacheHeader);
  outHeaders.set('CDN-Cache-Control', cdnCacheHeader);
  outHeaders.set('X-Content-Type-Options', 'nosniff');

  const passthroughHeaders = [
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
    'cf-cache-status',
  ];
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
  const outHeaders = new Headers(getCorsHeaders());
  outHeaders.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  const origin = parseOriginCacheDirectivesWorker(upstream);

  let cacheHeader = `public, max-age=${MANIFEST_CACHE_TTL_SECONDS}`;
  let cdnCacheHeader = `public, max-age=${MANIFEST_CACHE_TTL_SECONDS}, stale-while-revalidate=30`;

  if (isExpirable) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
    outHeaders.set('X-Hikari-Source-Expirable', '1');
  } else if (isAniStreamTarget || isLatencywriterTarget) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
  } else if (origin.hasNoStore) {
    cacheHeader = 'no-store';
    cdnCacheHeader = 'no-store';
  } else if (origin.hasPrivate) {
    cacheHeader = 'private, no-cache';
    cdnCacheHeader = 'no-store';
  } else if (origin.hasNoCache || origin.effectiveMaxAge === 0) {
    cacheHeader = 'no-cache, must-revalidate';
    cdnCacheHeader = 'no-cache, must-revalidate';
  } else if (origin.effectiveMaxAge !== null && origin.effectiveMaxAge < MANIFEST_CACHE_TTL_SECONDS) {
    cacheHeader = `public, max-age=${origin.effectiveMaxAge}`;
    cdnCacheHeader = `public, max-age=${origin.effectiveMaxAge}`;
  }

  outHeaders.set('Cache-Control', cacheHeader);
  outHeaders.set('CDN-Cache-Control', cdnCacheHeader);

  const cfStatus = upstream.headers.get('cf-cache-status');
  if (cfStatus) {
    outHeaders.set('CF-Cache-Status', cfStatus);
  }

  return outHeaders;
}

async function fetchWithRedirectsSafe(
  initialUrl: string,
  init: CfRequestInit,
  fetcher: (input: string, init?: CfRequestInit) => Promise<Response>,
  maxRedirects = 5
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = assertSafeExternalUrl(initialUrl).toString();
  const visitedUrls = new Set<string>([currentUrl]);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validatedUrl = assertSafeExternalUrl(currentUrl);
    const response = await fetcher(validatedUrl.toString(), {
      ...init,
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await cancelResponseBodySafely(response);
      if (!location) {
        throw new Error('Redirecionamento sem cabeçalho Location.');
      }
      if (hop === maxRedirects) {
        throw new Error('Número máximo de redirecionamentos excedido.');
      }
      const nextUrl = assertSafeExternalUrl(new URL(location, validatedUrl).toString()).toString();
      if (visitedUrls.has(nextUrl)) {
        throw new Error('Loop de redirecionamento detectado.');
      }
      visitedUrls.add(nextUrl);
      currentUrl = nextUrl;
      continue;
    }

    return {
      response,
      finalUrl: validatedUrl.toString(),
    };
  }

  throw new Error('Falha ao seguir redirecionamentos.');
}

async function cancelResponseBodySafely(res: Response): Promise<void> {
  if (!res.body) return;
  try {
    await res.body.cancel();
  } catch {
    // Ignorar erro ao descartar corpo anterior
  }
}

interface WorkerAnidriveFetchAttempt {
  referer: string | null;
  origin: string | null;
  userAgent: string;
}

async function fetchAnidriveWith403FallbackWorker(
  targetUrl: URL,
  incomingRequest: Request,
  env: WorkerEnv,
  cf: CloudflareCfProperties,
  fetcher: (input: string, init?: CfRequestInit) => Promise<Response>,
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
    env,
    customReferer,
    customOrigin,
    customUserAgent
  );
  const initialUa = baseHeaders.get('User-Agent') || BROWSER_UA;
  const manifestReferer = baseHeaders.get('Referer') || targetUrl.toString();
  const initialOrigin = baseHeaders.get('Origin') || ANIDRIVE_ORIGIN;

  const attempts: WorkerAnidriveFetchAttempt[] = [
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
    const headers = new Headers(baseHeaders);
    headers.set('User-Agent', attempt.userAgent);
    if (attempt.referer) {
      headers.set('Referer', attempt.referer);
    } else {
      headers.delete('Referer');
    }
    if (attempt.origin) {
      headers.set('Origin', attempt.origin);
    } else {
      headers.delete('Origin');
    }

    if (lastResult) {
      await cancelResponseBodySafely(lastResult.response);
    }

    lastResult = await fetchWithRedirectsSafe(
      targetUrl.toString(),
      {
        method: incomingRequest.method,
        headers,
        cf,
        ...(effectiveAbortSignal ? { signal: effectiveAbortSignal } : {}),
      },
      fetcher
    );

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

async function fetchWith403RefererFallbackWorker(
  targetUrl: URL,
  incomingRequest: Request,
  env: WorkerEnv,
  cf: CloudflareCfProperties,
  fetcher: (input: string, init?: CfRequestInit) => Promise<Response>,
  customReferer?: string | null,
  learnedStore?: WorkerLearnedRefererStore | null,
  customOrigin?: string | null,
  customUserAgent?: string | null,
  externalAbortSignal?: AbortSignal | null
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
    return await fetchAnidriveWith403FallbackWorker(
      targetUrl,
      incomingRequest,
      env,
      cf,
      fetcher,
      customReferer,
      customOrigin,
      customUserAgent,
      externalAbortSignal
    );
  }

  const baseHeaders = getUpstreamHeaders(
    targetUrl,
    incomingRequest,
    env,
    customReferer,
    customOrigin,
    customUserAgent
  );
  const hasExplicitSourceHeaders = Boolean(
    customReferer?.trim() || customOrigin?.trim() || customUserAgent?.trim()
  );
  const allowLearnedCache =
    !isMaximaimgHost(hostname) &&
    hostname !== 'doce-de-leite-vegano.b-cdn.net' &&
    !hasExplicitSourceHeaders &&
    Boolean(learnedStore);
  const cacheKey = buildWorkerLearnedRefererKey(
    resolveWorkerRefererCacheEnvScope(incomingRequest, env),
    hostname
  );

  let learnedReferer: string | null = null;
  if (allowLearnedCache && learnedStore) {
    try {
      const rawLearned = await learnedStore.get(cacheKey);
      if (rawLearned !== null && rawLearned !== undefined) {
        const normalized = normalizeWorkerStoredReferer(rawLearned);
        if (normalized !== null) {
          learnedReferer = normalized;
        } else {
          await learnedStore.delete(cacheKey);
        }
      }
    } catch {
      // Fail-open: erro no cache temporário nunca bloqueia reprodução
      learnedReferer = null;
    }
  }

  const { primary } = resolveUpstreamRefererMatch(targetUrl, env);
  const refererCandidates = resolveUpstreamRefererCandidates(
    targetUrl,
    env,
    customReferer,
    allowLearnedCache ? learnedReferer : null
  );

  const isRemoteControlTarget = isWorkerRemoteControlMp4Url(targetUrl);
  const effectiveAbortSignal = externalAbortSignal ?? incomingRequest.signal ?? null;
  const shouldForwardClientAbort = effectiveAbortSignal !== null;
  let lastResult: { response: Response; finalUrl: string } | null = null;

  for (let i = 0; i < refererCandidates.length; i++) {
    if (shouldForwardClientAbort && (effectiveAbortSignal?.aborted || incomingRequest.signal?.aborted)) {
      break;
    }
    const candidateRef = refererCandidates[i];
    const headers = new Headers(baseHeaders);
    if (candidateRef) {
      headers.set('Referer', candidateRef);
    } else {
      headers.delete('Referer');
    }

    if (lastResult) {
      await cancelResponseBodySafely(lastResult.response);
    }

    lastResult = await fetchWithRedirectsSafe(
      targetUrl.toString(),
      {
        method: incomingRequest.method,
        headers,
        cf,
        ...(shouldForwardClientAbort && effectiveAbortSignal ? { signal: effectiveAbortSignal } : {}),
      },
      fetcher
    );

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
            const validToStore = normalizeWorkerStoredReferer(candidateRef);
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

  if (allowLearnedCache && learnedStore && learnedReferer !== null) {
    try {
      await learnedStore.delete(cacheKey);
    } catch {
      // Fail-open ao invalidar cache após 403 em todos os candidatos
    }
  }

  if (!lastResult) {
    throw new Error(
      isRemoteControlTarget
        ? 'Requisição MP4 remote_control cancelada pelo cliente.'
        : 'Requisição cancelada pelo cliente.'
    );
  }

  return {
    ...lastResult,
    winningReferer: refererCandidates[refererCandidates.length - 1] ?? '',
    winningOrigin: customOrigin ?? null,
    winningUserAgent: customUserAgent ?? null,
    usedFallback: refererCandidates.length > 1,
  };
}

function buildStableEdgeCacheRequest(targetUrl: string, depth = 0): Request {
  const cacheUrl = new URL('https://hikari-edge-cache.internal/v1');
  cacheUrl.searchParams.set('url', targetUrl);
  if (depth > 0) {
    cacheUrl.searchParams.set('d', String(depth));
  }
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

function getDefaultEdgeCache(): Cache | null {
  try {
    const globalCaches = caches as unknown as { default?: Cache };
    return globalCaches?.default ?? null;
  } catch {
    return null;
  }
}

function buildWorkerErrorResponse(
  message: string,
  status: number,
  meta?: WorkerProxyErrorMeta
): Response {
  const headers = new Headers({
    ...getCorsHeaders(),
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
  });
  applyWorkerProxyMetaHeaders(headers, meta);
  return new Response(message, {
    status,
    headers,
  });
}

function buildWorkerWafBlockedResponse(
  upstreamStatus = 403,
  meta?: Omit<WorkerProxyErrorMeta, 'errorCode' | 'upstreamStatus' | 'proxyStatus'>
): Response {
  const headers = new Headers({
    ...getCorsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
  });
  applyWorkerProxyMetaHeaders(headers, {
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

async function readWorkerResponseTextUpToLimit(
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
  if (bytes[0] === 0x47) return true;
  for (let i = 0; i < Math.min(bytes.length, 64); i++) {
    if (bytes[i] === 0x00) return true;
  }
  return false;
}

function isWorkerManifestResourceTarget(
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

function isWorkerSegmentMediaPayload(
  bytes: Uint8Array,
  contentType: string,
  targetUrl: URL,
  sourceTargetUrl?: string
): boolean {
  if (isWorkerManifestResourceTarget(contentType, targetUrl, sourceTargetUrl)) {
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

export async function handleWorkerProxyRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: WorkerExecutionContext,
  deps: WorkerFetchDeps = {}
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...getCorsHeaders(),
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Método não permitido.', {
      status: 405,
      headers: getCorsHeaders(),
    });
  }

  const secret = env.PLAYER_SESSION_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return new Response('PLAYER_SESSION_SECRET não configurado no Worker.', {
      status: 500,
      headers: getCorsHeaders(),
    });
  }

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

  const urlCheck = validateHttpUrl(rawTarget);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return new Response('Parâmetro de URL inválido.', {
      status: 400,
      headers: getCorsHeaders(),
    });
  }

  const nowSecondsFn = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const nowSeconds = nowSecondsFn();
  const detectExpirable = deps.detectExpirableTokens ?? hasExpirableHlsTokens;
  const signatureValid = await verifyWorkerProxySignature(
    urlCheck.normalizedUrl,
    exp,
    sig,
    secret,
    nowSeconds
  );
  if (!signatureValid) {
    return new Response('Assinatura de proxy inválida ou expirada.', {
      status: 403,
      headers: getCorsHeaders(),
    });
  }

  const depthCheck = await verifyWorkerProxyDepth(
    urlCheck.normalizedUrl,
    exp,
    depthParam,
    depthSigParam,
    secret
  );
  if (!depthCheck.valid) {
    return new Response('Assinatura de profundidade do proxy inválida.', {
      status: 403,
      headers: getCorsHeaders(),
    });
  }

  const refCheck = await verifyWorkerProxyReferer(
    urlCheck.normalizedUrl,
    exp,
    refParam,
    refSigParam,
    secret,
    nowSeconds
  );
  if (!refCheck.valid) {
    return new Response('Assinatura de Referer do proxy inválida.', {
      status: 403,
      headers: getCorsHeaders(),
    });
  }

  const origCheck = await verifyWorkerProxyOrigin(
    urlCheck.normalizedUrl,
    exp,
    origParam,
    origSigParam,
    secret,
    nowSeconds
  );
  if (!origCheck.valid) {
    return new Response('Assinatura de Origin do proxy inválida.', {
      status: 403,
      headers: getCorsHeaders(),
    });
  }

  const uaCheck = await verifyWorkerProxyUserAgent(
    urlCheck.normalizedUrl,
    exp,
    uaParam,
    uaSigParam,
    secret,
    nowSeconds
  );
  if (!uaCheck.valid) {
    return new Response('Assinatura de User-Agent do proxy inválida.', {
      status: 403,
      headers: getCorsHeaders(),
    });
  }

  const expirableCheck = await verifyWorkerProxyExpirable(
    urlCheck.normalizedUrl,
    exp,
    expirableParam,
    expirableSigParam,
    secret,
    nowSeconds
  );
  if (!expirableCheck.valid) {
    return new Response('Assinatura de expiração do proxy inválida.', {
      status: 403,
      headers: getCorsHeaders(),
    });
  }

  const normalizedTargetUrl = urlCheck.normalizedUrl;
  const targetIsAniStream = isWorkerAniStreamUrl(normalizedTargetUrl);
  const targetIsLatencywriter = isWorkerLatencywriterUrl(normalizedTargetUrl);
  const targetIsRemoteControl = isWorkerRemoteControlMp4Url(normalizedTargetUrl);
  const targetIsExpirable =
    expirableCheck.expirable ||
    isR2StorageUrl(normalizedTargetUrl) ||
    isGoogleVideoUrl(normalizedTargetUrl) ||
    targetIsLatencywriter ||
    safeDetectExpirableWorker(normalizedTargetUrl, detectExpirable);
  const rangeHeader = request.headers.get('range');
  const edgeCache = deps.edgeCache !== undefined ? deps.edgeCache : getDefaultEdgeCache();
  const learnedStore =
    deps.learnedRefererStore !== undefined
      ? deps.learnedRefererStore
      : edgeCache
        ? createWorkerEdgeLearnedRefererStore(edgeCache, nowSecondsFn, ctx)
        : createWorkerMemoryLearnedRefererStore(nowSecondsFn);
  const cacheKeyReq =
    !rangeHeader &&
    request.method === 'GET' &&
    !targetIsExpirable &&
    !targetIsAniStream &&
    !targetIsLatencywriter &&
    !targetIsRemoteControl &&
    !refCheck.referer &&
    !origCheck.origin &&
    !uaCheck.userAgent
      ? buildStableEdgeCacheRequest(normalizedTargetUrl, depthCheck.depth)
      : null;

  if (edgeCache && cacheKeyReq) {
    try {
      const cached = await edgeCache.match(cacheKeyReq);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        for (const [k, v] of Object.entries(getCorsHeaders())) {
          hitHeaders.set(k, v);
        }
        hitHeaders.set('CF-Cache-Status', 'HIT');
        return new Response(cached.body, {
          status: cached.status,
          headers: hitHeaders,
        });
      }
    } catch {
      // Ignora erro da Cache API e segue para origem
    }
  }

  const fetcher =
    deps.fetcher ?? ((input: string, init?: CfRequestInit) => fetch(input, init));

  const remoteControlAbortBridgeRef: {
    current: ReturnType<typeof createWorkerRemoteControlAbortBridge> | null;
    streamId: number | null;
    handedOffToStream: boolean;
  } = {
    current: null,
    streamId: null,
    handedOffToStream: false,
  };

  try {
    const targetUrl = new URL(normalizedTargetUrl);
    const isLikelyManifest = shouldInspectForHlsManifest('', targetUrl);
    const cfProps: CloudflareCfProperties =
      targetIsExpirable || targetIsAniStream || targetIsLatencywriter || targetIsRemoteControl
        ? { cacheEverything: false, cacheTtl: 0 }
        : {
            cacheEverything: true,
            cacheTtl: isLikelyManifest ? MANIFEST_CACHE_TTL_SECONDS : SEGMENT_CACHE_TTL_SECONDS,
          };

    const rcStartedAtMs = targetIsRemoteControl ? Date.now() : 0;
    const rcRequestedRange = targetIsRemoteControl
      ? sanitizeWorkerRangeForLog(rangeHeader)
      : 'none';
    if (targetIsRemoteControl) {
      const bridge = createWorkerRemoteControlAbortBridge(request.signal);
      const streamId = ++nextWorkerRemoteControlStreamId;
      remoteControlAbortBridgeRef.current = bridge;
      remoteControlAbortBridgeRef.streamId = streamId;
      activeWorkerRemoteControlStreams.add(streamId);
      console.info('[Hikari Worker Proxy MP4][remote_control]', {
        phase: 'request_start',
        streamId,
        method: request.method,
        range: rcRequestedRange,
        activeCount: activeWorkerRemoteControlStreams.size,
      });
    }

    const {
      response: upstream,
      finalUrl,
      winningReferer,
      winningOrigin,
      winningUserAgent,
      usedFallback,
    } = await fetchWith403RefererFallbackWorker(
      targetUrl,
      request,
      env,
      cfProps,
      fetcher,
      refCheck.referer,
      learnedStore,
      origCheck.origin,
      uaCheck.userAgent,
      remoteControlAbortBridgeRef.current?.controller.signal ?? null
    );

    const rcHeadersTtfbMs = targetIsRemoteControl
      ? Math.max(0, Math.round(Date.now() - rcStartedAtMs))
      : 0;

    if (
      targetIsRemoteControl &&
      remoteControlAbortBridgeRef.current &&
      (request.signal?.aborted || remoteControlAbortBridgeRef.current.controller.signal.aborted)
    ) {
      await cancelResponseBodySafely(upstream);
      remoteControlAbortBridgeRef.current.controller.abort();
      remoteControlAbortBridgeRef.current.cleanup();
      if (remoteControlAbortBridgeRef.streamId !== null) {
        activeWorkerRemoteControlStreams.delete(remoteControlAbortBridgeRef.streamId);
      }
      console.info('[Hikari Worker Proxy MP4][remote_control]', {
        phase: 'canceled_before_stream',
        streamId: remoteControlAbortBridgeRef.streamId,
        range: rcRequestedRange,
        status: upstream.status,
        headersTtfbMs: rcHeadersTtfbMs,
        activeAfter: activeWorkerRemoteControlStreams.size,
      });
      return new Response('Requisição MP4 remote_control cancelada pelo cliente.', {
        status: 499,
        headers: {
          ...getCorsHeaders(),
          'Cache-Control': 'no-store',
          'CDN-Cache-Control': 'no-store',
        },
      });
    }

    if (!upstream.ok && upstream.status !== 206) {
      if (targetIsRemoteControl) {
        const rawCl = upstream.headers.get('content-length');
        console.info('[Hikari Worker Proxy MP4][remote_control]', {
          phase: 'stream_end',
          streamId: remoteControlAbortBridgeRef.streamId,
          outcome: 'upstream_http_error',
          range: rcRequestedRange,
          status: upstream.status,
          contentRange: sanitizeWorkerContentRangeForLog(upstream.headers.get('content-range')),
          contentLength: rawCl && /^\d+$/.test(rawCl.trim()) ? Number(rawCl.trim()) : null,
          headersTtfbMs: rcHeadersTtfbMs,
          firstByteMs: null,
          bytesSent: 0,
          durationMs: rcHeadersTtfbMs,
          activeAfter: Math.max(
            0,
            activeWorkerRemoteControlStreams.size -
              (remoteControlAbortBridgeRef.streamId !== null ? 1 : 0)
          ),
        });
      }
      const isAnidriveUpstream = isAnidriveHost(targetUrl.hostname);
      const resourceType = classifyWorkerResourceType(targetUrl, depthCheck.depth);
      const cfDiag = extractWorkerCfDiagHeaders(upstream.headers);
      if (upstream.status === 403) {
        const bodyText = await readWorkerResponseTextUpToLimit(upstream, 65_536);
        const wafDetected = isWorkerWafBlockedResponse(upstream.headers, bodyText);
        const diagMeta: WorkerProxyErrorMeta = {
          provider: isAnidriveUpstream ? 'anidrive' : null,
          resource: resourceType,
          upstreamStatus: 403,
          proxyStatus: 403,
          errorCode: wafDetected ? 'waf_blocked' : 'http_403',
          cfRay: cfDiag.cfRay,
          cfMitigated: cfDiag.cfMitigated,
        };
        if (isAnidriveUpstream || wafDetected) {
          logWorkerProxyFailureDiagnostic(diagMeta);
        }
        if (wafDetected) {
          return buildWorkerWafBlockedResponse(403, {
            provider: diagMeta.provider,
            resource: diagMeta.resource,
            cfRay: diagMeta.cfRay,
            cfMitigated: diagMeta.cfMitigated,
          });
        }
        return buildWorkerErrorResponse('Origem retornou erro HTTP 403.', 403, diagMeta);
      }
      await cancelResponseBodySafely(upstream);
      const proxyStatus = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
      const errMeta: WorkerProxyErrorMeta = {
        provider: isAnidriveUpstream ? 'anidrive' : null,
        resource: resourceType,
        upstreamStatus: upstream.status,
        proxyStatus,
        errorCode: `http_${upstream.status}`,
        cfRay: cfDiag.cfRay,
        cfMitigated: cfDiag.cfMitigated,
      };
      if (isAnidriveUpstream) {
        logWorkerProxyFailureDiagnostic(errMeta);
      }
      return buildWorkerErrorResponse(
        `Origem retornou erro HTTP ${upstream.status}.`,
        proxyStatus,
        errMeta
      );
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    const finalParsed = new URL(finalUrl);
    const proxyPath = reqUrl.pathname || '/api/proxy/stream';
    const stableExp = getStableSegmentExpiry(nowSeconds);
    const nextDepth = depthCheck.depth + 1;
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

    const createSignChildUrl = (baseExpirable: boolean, onChildToken: () => void) => {
      return async (resolvedUrl: string): Promise<string> => {
        const childSig = await createWorkerProxySignature(resolvedUrl, stableExp, secret);
        const childDepthSig = await createWorkerDepthSignature(resolvedUrl, stableExp, nextDepth, secret);
        const childExpirable =
          baseExpirable || safeDetectExpirableWorker(resolvedUrl, detectExpirable);
        if (childExpirable) {
          onChildToken();
        }
        const params = new URLSearchParams({
          url: resolvedUrl,
          exp: String(stableExp),
          sig: childSig,
          d: String(nextDepth),
          dsig: childDepthSig,
        });
        if (propagatedReferer) {
          const childRefSig = await createWorkerRefererSignature(
            resolvedUrl,
            stableExp,
            propagatedReferer,
            secret
          );
          params.set('ref', propagatedReferer);
          params.set('rsig', childRefSig);
        }
        if (propagatedOrigin) {
          const childOrigSig = await createWorkerOriginSignature(
            resolvedUrl,
            stableExp,
            propagatedOrigin,
            secret
          );
          params.set('orig', propagatedOrigin);
          params.set('osig', childOrigSig);
        }
        if (propagatedUserAgent) {
          const childUaSig = await createWorkerUserAgentSignature(
            resolvedUrl,
            stableExp,
            propagatedUserAgent,
            secret
          );
          params.set('ua', propagatedUserAgent);
          params.set('uasig', childUaSig);
        }
        if (childExpirable) {
          const childExpSig = await createWorkerExpirableSignature(resolvedUrl, stableExp, secret);
          params.set('ex', '1');
          params.set('xsig', childExpSig);
        }
        return `${proxyPath}?${params.toString()}`;
      };
    };

    const isResponseCacheableForEdge = (res: Response, responseIsExpirable: boolean): boolean => {
      if (responseIsExpirable || !edgeCache || !cacheKeyReq || res.status !== 200) {
        return false;
      }
      const cc = (res.headers.get('cache-control') || '').toLowerCase();
      if (
        cc.includes('no-store') ||
        cc.includes('private') ||
        cc.includes('no-cache') ||
        /\bmax-age=0\b/.test(cc)
      ) {
        return false;
      }
      return true;
    };

    const cacheIfEligible = (res: Response, responseIsExpirable: boolean): Response => {
      if (edgeCache && cacheKeyReq && isResponseCacheableForEdge(res, responseIsExpirable)) {
        const putPromise = edgeCache.put(cacheKeyReq, res.clone()).catch(() => {});
        if (ctx) {
          ctx.waitUntil(putPromise);
        }
      }
      return res;
    };

    const visitedPlaylistUrls = new Set<string>([normalizedTargetUrl, finalUrl]);
    const handleManifestBytes = async (text: string): Promise<Response> => {
      const baseExpirable =
        targetIsExpirable ||
        isR2StorageUrl(finalUrl) ||
        safeDetectExpirableWorker(finalUrl, detectExpirable) ||
        safeDetectExpirableWorker(text, detectExpirable);
      let childTokenDetected = false;
      const rewritten = await rewriteM3u8PlaylistAsync(
        text,
        finalUrl,
        createSignChildUrl(baseExpirable, () => {
          childTokenDetected = true;
        }),
        visitedPlaylistUrls
      );
      const isExpirable = baseExpirable || childTokenDetected;
      const responseIsAniStream = targetIsAniStream || isWorkerAniStreamUrl(finalUrl);
      const responseIsLatencywriter = targetIsLatencywriter || isWorkerLatencywriterUrl(finalUrl);
      return cacheIfEligible(
        new Response(rewritten, {
          status: 200,
          headers: buildManifestResponseHeaders(
            upstream,
            isExpirable,
            responseIsAniStream,
            responseIsLatencywriter
          ),
        }),
        isExpirable || responseIsAniStream || responseIsLatencywriter
      );
    };

    const binaryExpirable =
      targetIsExpirable ||
      isR2StorageUrl(finalUrl) ||
      isGoogleVideoUrl(finalUrl) ||
      isWorkerLatencywriterUrl(finalUrl) ||
      safeDetectExpirableWorker(finalUrl, detectExpirable);

    if (
      request.method === 'GET' &&
      upstream.status !== 206 &&
      shouldInspectForHlsManifest(contentType, finalParsed, depthCheck.fromPlaylist)
    ) {
      if (!upstream.body) {
        const rawBytes = new Uint8Array(await upstream.arrayBuffer());
        if (bytesStartWithExtM3u(rawBytes)) {
          if (depthCheck.depth > MAX_HLS_REWRITE_DEPTH) {
            return buildWorkerErrorResponse(
              `Profundidade máxima de playlist HLS (${MAX_HLS_REWRITE_DEPTH}) excedida.`,
              502
            );
          }
          const text = new TextDecoder('utf-8').decode(rawBytes);
          return await handleManifestBytes(text);
        }
        if (!looksLikeBinaryMediaPrefix(rawBytes)) {
          const decodedHead = new TextDecoder('utf-8', { fatal: false }).decode(
            rawBytes.slice(0, 65_536)
          );
          if (isWafBlockedBody(decodedHead)) {
            return buildWorkerWafBlockedResponse(403);
          }
        }
        if (isInvalidHtmlManifestResponse(rawBytes, contentType, finalParsed)) {
          return buildWorkerErrorResponse(
            'Origem retornou página HTML em vez de manifesto HLS válido.',
            502
          );
        }
        if (!isWorkerSegmentMediaPayload(rawBytes, contentType, finalParsed, normalizedTargetUrl)) {
          return buildWorkerErrorResponse(
            'Origem não retornou um manifesto HLS (#EXTM3U) ou segmento válido.',
            502
          );
        }
        return cacheIfEligible(
          new Response(rawBytes, {
            status: upstream.status,
            headers: buildBinaryResponseHeaders(
              upstream,
              contentType,
              finalParsed,
              targetIsExpirable,
              nowSeconds,
              normalizedTargetUrl,
              detectExpirable
            ),
          }),
          binaryExpirable
        );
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
          if (hasEnoughBytesToDecide(concatChunks(bufferedChunks))) {
            break;
          }
        }
      }

      const initialBytes = concatChunks(bufferedChunks);
      if (bytesStartWithExtM3u(initialBytes)) {
        if (depthCheck.depth > MAX_HLS_REWRITE_DEPTH) {
          try {
            await reader.cancel();
          } catch {
            // Ignorar erro ao cancelar leitura excedente
          }
          return buildWorkerErrorResponse(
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
        const text = new TextDecoder('utf-8').decode(concatChunks(bufferedChunks));
        return await handleManifestBytes(text);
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
          return buildWorkerWafBlockedResponse(403);
        }
        return buildWorkerErrorResponse(
          'Origem retornou página HTML em vez de manifesto HLS válido.',
          502
        );
      }

      if (!isWorkerSegmentMediaPayload(initialBytes, contentType, finalParsed, normalizedTargetUrl)) {
        const sampleBytes = await readUpTo64kFromReader();
        const sampleText = new TextDecoder('utf-8', { fatal: false }).decode(sampleBytes);
        if (isWafBlockedBody(sampleText)) {
          return buildWorkerWafBlockedResponse(403);
        }
        return buildWorkerErrorResponse(
          'Origem não retornou um manifesto HLS (#EXTM3U) ou segmento válido.',
          502
        );
      }

      const outHeaders = buildBinaryResponseHeaders(
        upstream,
        contentType,
        finalParsed,
        targetIsExpirable,
        nowSeconds,
        normalizedTargetUrl,
        detectExpirable
      );
      let chunkIndex = 0;
      const passthroughStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (chunkIndex < bufferedChunks.length) {
            controller.enqueue(bufferedChunks[chunkIndex]);
            chunkIndex++;
            return;
          }
          if (streamEnded) {
            controller.close();
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            streamEnded = true;
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
          }
        },
        async cancel() {
          try {
            await reader.cancel();
          } catch {
            // Ignorar erro ao cancelar leitura
          }
        },
      });

      return cacheIfEligible(
        new Response(passthroughStream, {
          status: upstream.status,
          headers: outHeaders,
        }),
        binaryExpirable
      );
    }

    const outHeaders = buildBinaryResponseHeaders(
      upstream,
      contentType,
      finalParsed,
      targetIsExpirable,
      nowSeconds,
      normalizedTargetUrl,
      detectExpirable
    );
    if (
      targetIsRemoteControl &&
      upstream.body &&
      remoteControlAbortBridgeRef.current &&
      remoteControlAbortBridgeRef.streamId !== null
    ) {
      const bridge = remoteControlAbortBridgeRef.current;
      const streamId = remoteControlAbortBridgeRef.streamId;
      const rawCl = upstream.headers.get('content-length');
      const parsedCl = rawCl && /^\d+$/.test(rawCl.trim()) ? Number(rawCl.trim()) : null;
      remoteControlAbortBridgeRef.handedOffToStream = true;
      const abortableBody = createWorkerAbortableRemoteControlStream({
        upstreamBody: upstream.body,
        upstreamController: bridge.controller,
        cleanupAbortListener: bridge.cleanup,
        incomingSignal: request.signal,
        streamId,
        startedAtMs: rcStartedAtMs,
        headersTtfbMs: rcHeadersTtfbMs,
        requestedRange: rcRequestedRange,
        httpStatus: upstream.status,
        contentRange: sanitizeWorkerContentRangeForLog(upstream.headers.get('content-range')),
        contentLength: parsedCl,
      });
      return new Response(abortableBody, {
        status: upstream.status,
        headers: outHeaders,
      });
    }

    return cacheIfEligible(
      new Response(upstream.body, {
        status: upstream.status,
        headers: outHeaders,
      }),
      binaryExpirable || targetIsRemoteControl
    );
  } catch (err) {
    if (remoteControlAbortBridgeRef.streamId !== null) {
      console.info('[Hikari Worker Proxy MP4][remote_control]', {
        phase: 'stream_end',
        streamId: remoteControlAbortBridgeRef.streamId,
        outcome: remoteControlAbortBridgeRef.current?.controller.signal.aborted
          ? 'client_abort'
          : 'upstream_error',
        activeAfter: Math.max(0, activeWorkerRemoteControlStreams.size - 1),
      });
    }
    const failureKind = classifyWorkerNetworkFailure(err);
    let safeProvider: 'anidrive' | null = null;
    let safeResource: WorkerProxyResourceType | null = null;
    try {
      const parsedTarget = new URL(normalizedTargetUrl);
      safeProvider = isAnidriveHost(parsedTarget.hostname) ? 'anidrive' : null;
      safeResource = classifyWorkerResourceType(parsedTarget, depthCheck.depth);
    } catch {
      // ignore
    }
    const failMeta: WorkerProxyErrorMeta = {
      provider: safeProvider,
      resource: safeResource,
      upstreamStatus: null,
      proxyStatus: 502,
      errorCode: failureKind,
      failureKind,
    };
    if (safeProvider === 'anidrive' || failureKind !== 'network_error') {
      logWorkerProxyFailureDiagnostic(failMeta);
    }
    const message =
      err instanceof Error ? err.message : 'Falha ao processar stream via Worker.';
    return buildWorkerErrorResponse(message, 502, failMeta);
  } finally {
    if (
      remoteControlAbortBridgeRef.current &&
      !remoteControlAbortBridgeRef.handedOffToStream
    ) {
      remoteControlAbortBridgeRef.current.cleanup();
      if (remoteControlAbortBridgeRef.streamId !== null) {
        activeWorkerRemoteControlStreams.delete(remoteControlAbortBridgeRef.streamId);
      }
    }
  }
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    return await handleWorkerProxyRequest(request, env, ctx);
  },
};

export type SourceKind = 'iframe' | 'hls' | 'mp4' | 'webm' | 'bunny';
export type ExplicitSourceKind = 'iframe' | 'hls' | 'mp4' | 'webm' | 'bunny';

export interface NormalizedVideoSource {
  slot: 1 | 2 | 3 | 4 | 5;
  label: string;
  rawUrl: string;
  resolvedUrl: string;
  fallbackIframeUrl: string;
  kind: SourceKind;
  provider: string;
  needsProxy: boolean;
  requiresServerResolve: boolean;
  formatLabel: string;
  isExpirable?: boolean;
  expirableReason?: string | null;
  isMirror?: boolean;
  customReferer?: string | null;
  customOrigin?: string | null;
  customUserAgent?: string | null;
  audioUrl?: string | null;
  resolvedAudioUrl?: string | null;
}

export interface ParsedSourceInput {
  cleanUrl: string;
  customReferer?: string | null;
  customOrigin?: string | null;
  customUserAgent?: string | null;
  invalidHeadersError?: string | null;
}

const FORBIDDEN_PIPE_HEADER_KEYS = new Set([
  'host',
  'range',
  'accept-encoding',
  'accept_encoding',
]);

const KNOWN_PIPE_HEADER_KEY_REGEX =
  /^(referer|referrer|origin|user-agent|user_agent|ua|host|range|accept-encoding|accept_encoding)=(.*)$/i;

const PIPE_AMP_SPLIT_REGEX =
  /&(?=(?:referer|referrer|origin|user-agent|user_agent|ua|host|range|accept-encoding|accept_encoding)=)/i;

function sanitizePipeHeaderValue(raw: string): string {
  return raw.replace(/[\r\n\0]+/g, ' ').trim();
}

function decodePipeValueIfEncoded(raw: string): string {
  const cleaned = sanitizePipeHeaderValue(raw);
  if (!/%[0-9a-f]{2}/i.test(cleaned)) {
    return cleaned;
  }
  try {
    return sanitizePipeHeaderValue(decodeURIComponent(cleaned));
  } catch {
    return cleaned;
  }
}

function normalizePipeReferer(raw: string): { value: string | null; valid: boolean } {
  const decoded = decodePipeValueIfEncoded(raw);
  if (!decoded) return { value: null, valid: true };
  const check = validateHttpUrl(decoded, 2048);
  if (!check.valid || !check.normalizedUrl) {
    return { value: null, valid: false };
  }
  return { value: check.normalizedUrl, valid: true };
}

function normalizePipeOrigin(raw: string): { value: string | null; valid: boolean } {
  const decoded = decodePipeValueIfEncoded(raw);
  if (!decoded) return { value: null, valid: true };
  const check = validateHttpUrl(decoded, 2048);
  if (!check.valid || !check.normalizedUrl) {
    return { value: null, valid: false };
  }
  try {
    return { value: new URL(check.normalizedUrl).origin, valid: true };
  } catch {
    return { value: null, valid: false };
  }
}

function normalizePipeUserAgent(raw: string): { value: string | null; valid: boolean } {
  const decoded = decodePipeValueIfEncoded(raw);
  if (!decoded) return { value: null, valid: true };
  if (decoded.length > 512) {
    return { value: null, valid: false };
  }
  return { value: decoded, valid: true };
}

export function parseSourceUrlWithPipes(rawInput: string): ParsedSourceInput {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!trimmed) return { cleanUrl: '' };

  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx === -1) {
    return {
      cleanUrl: trimmed,
      customReferer: null,
      customOrigin: null,
      customUserAgent: null,
      invalidHeadersError: null,
    };
  }

  const cleanUrl = trimmed.slice(0, pipeIdx).trim();
  const rawSuffix = trimmed.slice(pipeIdx + 1);
  const rawParts = rawSuffix
    .split('|')
    .flatMap((part) => part.split(PIPE_AMP_SPLIT_REGEX))
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  let customReferer: string | null = null;
  let customOrigin: string | null = null;
  let customUserAgent: string | null = null;
  let invalidHeadersError: string | null = null;
  let positionalIdx = 0;

  for (const part of rawParts) {
    const kvMatch = KNOWN_PIPE_HEADER_KEY_REGEX.exec(part);
    if (kvMatch) {
      const key = kvMatch[1].toLowerCase();
      const rawVal = kvMatch[2];
      if (FORBIDDEN_PIPE_HEADER_KEYS.has(key)) {
        continue;
      }
      if (key === 'referer' || key === 'referrer') {
        const res = normalizePipeReferer(rawVal);
        if (!res.valid) {
          invalidHeadersError = invalidHeadersError ?? 'Cabeçalho Referer inválido na URL da fonte.';
        } else if (res.value) {
          customReferer = res.value;
        }
      } else if (key === 'origin') {
        const res = normalizePipeOrigin(rawVal);
        if (!res.valid) {
          invalidHeadersError = invalidHeadersError ?? 'Cabeçalho Origin inválido na URL da fonte.';
        } else if (res.value) {
          customOrigin = res.value;
        }
      } else if (key === 'user-agent' || key === 'user_agent' || key === 'ua') {
        const res = normalizePipeUserAgent(rawVal);
        if (!res.valid) {
          invalidHeadersError = invalidHeadersError ?? 'Cabeçalho User-Agent inválido na URL da fonte.';
        } else if (res.value) {
          customUserAgent = res.value;
        }
      }
      continue;
    }

    // Ignore arbitrary header=value keys that are forbidden (e.g. Host, Range, Accept-Encoding)
    const genericKv = /^([A-Za-z0-9_-]+)\s*=(.*)$/.exec(part);
    if (genericKv && FORBIDDEN_PIPE_HEADER_KEYS.has(genericKv[1].toLowerCase())) {
      continue;
    }

    if (positionalIdx === 0) {
      const res = normalizePipeReferer(part);
      if (!res.valid) {
        invalidHeadersError = invalidHeadersError ?? 'Cabeçalho Referer inválido na URL da fonte.';
      } else if (res.value) {
        customReferer = res.value;
      }
    } else if (positionalIdx === 1) {
      const res = normalizePipeOrigin(part);
      if (!res.valid) {
        invalidHeadersError = invalidHeadersError ?? 'Cabeçalho Origin inválido na URL da fonte.';
      } else if (res.value) {
        customOrigin = res.value;
      }
    } else if (positionalIdx === 2) {
      const res = normalizePipeUserAgent(part);
      if (!res.valid) {
        invalidHeadersError = invalidHeadersError ?? 'Cabeçalho User-Agent inválido na URL da fonte.';
      } else if (res.value) {
        customUserAgent = res.value;
      }
    }
    positionalIdx += 1;
  }

  return {
    cleanUrl,
    customReferer,
    customOrigin,
    customUserAgent,
    invalidHeadersError,
  };
}

export const MAX_VIDEO_SOURCE_URL_LENGTH = 8192;
export const DIRECT_MEDIA_HOSTS = [] as const;

export function isDirectMediaHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return DIRECT_MEDIA_HOSTS.some((h) => lower === h || lower.endsWith(`.${h}`));
}

export function isDirectMediaUrl(rawUrl: string): boolean {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isDirectMediaHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isBlockedBlobHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower === 'public.blob.vercel-storage.com' || lower.includes('vercel-storage.com');
}

export function isBlockedBlobUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isBlockedBlobHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function parseBunnyEmbedUrl(url: string | URL) {
  const str = typeof url === 'string' ? parseSourceUrlWithPipes(url).cleanUrl : url.toString();
  try {
    const parsed = new URL(str);
    const match = /\/embed\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)/.exec(parsed.pathname);
    const videoId = match ? match[2] : parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    const embedUrl = `https://iframe.mediadelivery.net${parsed.pathname}${parsed.search}`;
    return { ok: true, embedUrl, videoId };
  } catch {
    return { ok: true, embedUrl: str, videoId: '' };
  }
}

export function describeExpirableHlsTokens(rawUrl: string): string[] {
  const tokens: string[] = [];
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    for (const [key] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (['expire', 'expires', 'exp', 'hdnts', 'st', 'e', 'lsig', 'h', 'token', 'signature'].includes(lower)) {
        if (!tokens.includes(lower)) tokens.push(lower);
      }
    }
  } catch {
    // ignore
  }
  return tokens;
}

export function isVercelBlobUrl(rawUrl: string | null | undefined): boolean {
  return isBlockedBlobUrl(rawUrl);
}

export function preserveRawUrlQuery(raw: string, parsed?: URL): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  const urlObj = parsed ?? new URL(trimmed);
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawHash = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  const rawQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';
  return `${urlObj.origin}${urlObj.pathname}${rawQuery}${rawHash}`;
}

export function extractRawQueryParam(rawUrl: string, paramName: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string' || !paramName) return null;
  const hashIdx = rawUrl.indexOf('#');
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const queryIdx = beforeHash.indexOf('?');
  if (queryIdx < 0) return null;
  const rawQuery = beforeHash.slice(queryIdx + 1);
  if (!rawQuery) return null;

  const pairs = rawQuery.split('&');
  let lastValue: string | null = null;
  for (const pair of pairs) {
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
    if (rawKey === paramName) {
      lastValue = eqIdx === -1 ? '' : pair.slice(eqIdx + 1);
    }
  }
  return lastValue;
}

export function validateHttpUrl(
  raw: string,
  maxLength = MAX_VIDEO_SOURCE_URL_LENGTH
): { valid: boolean; normalizedUrl?: string; error?: string } {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { valid: false, error: 'URL vazia.' };
  if (trimmed.length > maxLength) {
    return { valid: false, error: `URL excede o limite máximo de ${maxLength} caracteres.` };
  }
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      return { valid: false, error: 'Protocolo HTTP/HTTPS obrigatório.' };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, error: 'Credenciais na URL não permitidas.' };
    }
    return { valid: true, normalizedUrl: preserveRawUrlQuery(trimmed, parsed) };
  } catch {
    return { valid: false, error: 'URL malformada.' };
  }
}

export function validateVideoSourceUrl(
  rawUrl: string,
  maxLength = MAX_VIDEO_SOURCE_URL_LENGTH
): { valid: boolean; normalizedUrl?: string; error?: string } {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return { valid: false, error: 'URL vazia.' };
  if (trimmed.length > maxLength) {
    return { valid: false, error: `URL excede o limite máximo de ${maxLength} caracteres.` };
  }
  if (!trimmed.includes('|')) {
    return validateHttpUrl(trimmed, maxLength);
  }
  const parsedPipe = parseSourceUrlWithPipes(trimmed);
  if (parsedPipe.invalidHeadersError) {
    return { valid: false, error: parsedPipe.invalidHeadersError };
  }
  const baseCheck = validateHttpUrl(parsedPipe.cleanUrl, maxLength);
  if (!baseCheck.valid || !baseCheck.normalizedUrl) {
    return baseCheck;
  }
  const headerSegments: string[] = [];
  if (parsedPipe.customReferer) {
    headerSegments.push(`Referer=${parsedPipe.customReferer}`);
  }
  if (parsedPipe.customOrigin) {
    headerSegments.push(`Origin=${parsedPipe.customOrigin}`);
  }
  if (parsedPipe.customUserAgent) {
    headerSegments.push(`User-Agent=${parsedPipe.customUserAgent}`);
  }
  const reconstructed =
    headerSegments.length > 0
      ? `${baseCheck.normalizedUrl}|${headerSegments.join('|')}`
      : baseCheck.normalizedUrl;
  if (reconstructed.length > maxLength) {
    return { valid: false, error: `URL excede o limite máximo de ${maxLength} caracteres.` };
  }
  return { valid: true, normalizedUrl: reconstructed };
}

export function isMaximaimgHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'maximaimg.online' || lower.endsWith('.maximaimg.online');
}

export function isAniStreamHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'app.anistream.biz';
}

export function isLatencywriterUplinkHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower === 'latencywriter-uplink.com' || lower.endsWith('.latencywriter-uplink.com');
}

export function isBCdnHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower.endsWith('.b-cdn.net') && lower.length > '.b-cdn.net'.length;
}

export function isBCdnUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isBCdnHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isLatencywriterUplinkUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isLatencywriterUplinkHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isLatencywriterAuthorizedTarget(baseObj: URL, resolved: URL): boolean {
  return (
    (baseObj.protocol === 'http:' || baseObj.protocol === 'https:') &&
    baseObj.protocol === resolved.protocol &&
    baseObj.port === resolved.port &&
    !resolved.username &&
    !resolved.password &&
    isLatencywriterUplinkHost(baseObj.hostname) &&
    isLatencywriterUplinkHost(resolved.hostname)
  );
}

function decodeRawQueryKey(rawKey: string): string {
  const plusAsSpace = rawKey.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return rawKey;
  }
}

export function propagateMissingQueryParamsExact(baseObj: URL, resolved: URL): string {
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
    const decodedKey = decodeRawQueryKey(rawKey);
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

export function resolveLatencywriterAuthorizedUrl(rawUri: string, baseUrl: string): string {
  const trimmed = typeof rawUri === 'string' ? rawUri.trim() : '';
  if (!trimmed || !baseUrl) return rawUri;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('data:') ||
    lower.startsWith('skd:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:')
  ) {
    return rawUri;
  }
  try {
    const baseObj = new URL(baseUrl);
    const resolved = new URL(trimmed, baseObj);
    if (!isLatencywriterAuthorizedTarget(baseObj, resolved)) {
      return resolved.toString();
    }
    return propagateMissingQueryParamsExact(baseObj, resolved);
  } catch {
    return rawUri;
  }
}

export function isGoogleVideoHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'googlevideo.com' || lower.endsWith('.googlevideo.com');
}

export function isGoogleVideoUrl(rawUrl: string): boolean {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const path = parsed.pathname.toLowerCase();
    return isGoogleVideoHost(parsed.hostname) && (path === '/videoplayback' || path.startsWith('/videoplayback/'));
  } catch {
    return false;
  }
}

export function isGoogleVideoPlaybackUrl(rawUrl: string): boolean {
  return isGoogleVideoUrl(rawUrl);
}

export const REMOTE_CONTROL_REQUIRED_PARAMS = ['file', 'time', 'cv2', 'cv4'] as const;

export type RemoteControlRequiredParam = (typeof REMOTE_CONTROL_REQUIRED_PARAMS)[number];

export interface RemoteControlValidationResult {
  applies: boolean;
  valid: boolean;
  missingParams: RemoteControlRequiredParam[];
  reason: string | null;
}

export function isRemoteControlEndpointUrl(rawUrl: string | URL): boolean {
  try {
    const parsed =
      typeof rawUrl === 'string'
        ? new URL(parseSourceUrlWithPipes(rawUrl).cleanUrl)
        : rawUrl;
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return parsed.pathname.toLowerCase().endsWith('/remote_control.php');
  } catch {
    return false;
  }
}

const HEX_32_REGEX = /^[0-9a-f]{32}$/i;

export interface RemoteControlIngestionValidationResult extends RemoteControlValidationResult {
  issues: string[];
}

function formatRemoteControlMissingReason(missingParams: RemoteControlRequiredParam[]): string {
  const details: string[] = [];
  if (missingParams.includes('file')) {
    details.push('file ausente (captura quebrada ou URL mutilada)');
  }
  if (missingParams.includes('cv4')) {
    details.push('cv4 ausente (captura parcial da URL assinada)');
  }
  const others = missingParams.filter((p) => p !== 'file' && p !== 'cv4');
  if (others.length > 0) {
    details.push(`parâmetro(s) obrigatório(s) ausente(s): ${others.join(', ')}`);
  }
  return `URL remote_control.php incompleta: ${details.join('; ')}.`;
}

export function validateRemoteControlUrl(rawUrl: string): RemoteControlValidationResult {
  const cleanUrl = typeof rawUrl === 'string' ? parseSourceUrlWithPipes(rawUrl).cleanUrl : '';
  if (!cleanUrl || !isRemoteControlEndpointUrl(cleanUrl)) {
    return {
      applies: false,
      valid: true,
      missingParams: [],
      reason: null,
    };
  }

  const missingParams: RemoteControlRequiredParam[] = [];
  for (const param of REMOTE_CONTROL_REQUIRED_PARAMS) {
    const rawValue = extractRawQueryParam(cleanUrl, param);
    if (rawValue === null || rawValue.trim().length === 0) {
      missingParams.push(param);
    }
  }

  if (missingParams.length > 0) {
    return {
      applies: true,
      valid: false,
      missingParams,
      reason: formatRemoteControlMissingReason(missingParams),
    };
  }

  return {
    applies: true,
    valid: true,
    missingParams: [],
    reason: null,
  };
}

export function validateSignedRemoteControlUrlForIngestion(
  rawUrl: string
): RemoteControlIngestionValidationResult {
  const cleanUrl = typeof rawUrl === 'string' ? parseSourceUrlWithPipes(rawUrl).cleanUrl : '';
  if (!cleanUrl || !isRemoteControlEndpointUrl(cleanUrl)) {
    return {
      applies: false,
      valid: true,
      missingParams: [],
      issues: [],
      reason: null,
    };
  }

  const baseCheck = validateRemoteControlUrl(cleanUrl);
  const issues: string[] = [];

  if (baseCheck.missingParams.includes('file')) {
    issues.push('file ausente (captura quebrada ou URL mutilada)');
  } else {
    const rawFile = extractRawQueryParam(cleanUrl, 'file') ?? '';
    if (!/%2f/i.test(rawFile)) {
      issues.push('file sem caminho codificado válido (%2F ausente)');
    }
  }

  if (baseCheck.missingParams.includes('time')) {
    issues.push('time ausente');
  }
  if (baseCheck.missingParams.includes('cv2')) {
    issues.push('cv2 ausente');
  }

  if (baseCheck.missingParams.includes('cv4')) {
    issues.push('cv4 ausente (captura parcial da URL assinada)');
  } else {
    const rawCv4 = (extractRawQueryParam(cleanUrl, 'cv4') ?? '').trim();
    if (!HEX_32_REGEX.test(rawCv4)) {
      issues.push('cv4 inválido (esperados 32 caracteres hexadecimais)');
    }
  }

  if (issues.length > 0) {
    return {
      applies: true,
      valid: false,
      missingParams: baseCheck.missingParams,
      issues,
      reason: `URL remote_control.php incompleta ou inválida: ${issues.join('; ')}.`,
    };
  }

  return {
    applies: true,
    valid: true,
    missingParams: [],
    issues: [],
    reason: null,
  };
}

export function isCompleteSignedRemoteControlUrl(rawUrl: string): boolean {
  const result = validateSignedRemoteControlUrlForIngestion(rawUrl);
  return result.applies && result.valid;
}

export function isRemoteControlMp4Url(rawUrl: string | URL): boolean {
  try {
    const rawClean =
      typeof rawUrl === 'string'
        ? parseSourceUrlWithPipes(rawUrl).cleanUrl
        : rawUrl.toString();
    const parsed = typeof rawUrl === 'string' ? new URL(rawClean) : rawUrl;
    if (!isRemoteControlEndpointUrl(parsed)) {
      return false;
    }
    const fileParam = extractRawQueryParam(rawClean, 'file');
    return fileParam !== null && fileParam.trim().length > 0;
  } catch {
    return false;
  }
}

export function hasExpirableHlsTokens(rawUrl: string): boolean {
  try {
    const parsedInput = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(parsedInput.cleanUrl);
    let hasExpire = false;
    let hasLsig = false;
    for (const [key] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (lower === 'expire' || lower === 'expires' || lower === 'exp' || lower === 'hdnts' || lower === 'st' || lower === 'e') {
        hasExpire = true;
      }
      if (lower === 'lsig' || lower === 'h' || lower === 'token' || lower === 'signature') {
        hasLsig = true;
      }
    }
    return (
      (hasExpire && hasLsig) ||
      isGoogleVideoUrl(parsedInput.cleanUrl) ||
      isR2StorageUrl(parsedInput.cleanUrl) ||
      isLatencywriterUplinkUrl(parsedInput.cleanUrl)
    );
  } catch {
    return false;
  }
}

export function isExpirableHlsSourceUrl(rawUrl: string, _explicitKind?: unknown): boolean {
  return hasExpirableHlsTokens(rawUrl);
}

export function extractExpirableTokenRemainingSeconds(rawUrl: string, nowSeconds = Math.floor(Date.now() / 1000)): number | null {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    for (const [key, val] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (['expire', 'expires', 'exp', 'st', 'e'].includes(lower)) {
        const num = Number(val);
        if (Number.isFinite(num)) {
          return Math.max(0, num - nowSeconds);
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export interface GoogleVideoSourceInspection {
  isGoogleVideo: boolean;
  hasSignedParams: boolean;
  hasExpireParam: boolean;
  badgeLabel: string | null;
  warningMessage: string | null;
}

export function inspectGoogleVideoSourceUrl(rawUrl: string): GoogleVideoSourceInspection {
  const isGoogle = isGoogleVideoUrl(rawUrl);
  return {
    isGoogleVideo: isGoogle,
    hasSignedParams: isGoogle,
    hasExpireParam: isGoogle,
    badgeLabel: isGoogle ? 'Google Video · temporário' : null,
    warningMessage: isGoogle ? 'URL temporária do Google Video.' : null,
  };
}

export function isR2StorageHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'r2.cloudflarestorage.com' || lower.endsWith('.r2.cloudflarestorage.com');
}

export function isR2StorageUrl(rawUrl: string): boolean {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isR2StorageHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function hasR2SignedQueryParams(rawUrl: string): boolean {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!isR2StorageHost(parsed.hostname)) return false;
    for (const key of parsed.searchParams.keys()) {
      if (key.toLowerCase().startsWith('x-amz-')) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface R2SourceInspection {
  isR2: boolean;
  hasAmzSignature: boolean;
  hasOtherAuthParams: boolean;
  status: 'none' | 'r2_signed' | 'r2_unsigned';
  badgeLabel: string | null;
  warningMessage: string | null;
}

export function inspectR2SourceUrl(rawUrl: string): R2SourceInspection {
  const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
  if (!cleanUrl || !isR2StorageUrl(cleanUrl)) {
    return {
      isR2: false,
      hasAmzSignature: false,
      hasOtherAuthParams: false,
      status: 'none',
      badgeLabel: null,
      warningMessage: null,
    };
  }
  const hasAmz = hasR2SignedQueryParams(cleanUrl);
  return {
    isR2: true,
    hasAmzSignature: hasAmz,
    hasOtherAuthParams: !hasAmz && hasExpirableHlsTokens(cleanUrl),
    status: hasAmz ? 'r2_signed' : 'r2_unsigned',
    badgeLabel: hasAmz ? 'R2 · assinatura temporária' : 'R2 · sem assinatura na URL',
    warningMessage: hasAmz ? 'Link R2 temporário.' : 'Cloudflare R2 sem assinatura na URL.',
  };
}

export function normalizeExplicitSourceKind(raw: unknown): ExplicitSourceKind | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'iframe' || lower === 'embed') return 'iframe';
  if (lower === 'hls' || lower === 'm3u8') return 'hls';
  if (lower === 'mp4' || lower === 'm4v') return 'mp4';
  if (lower === 'webm') return 'webm';
  if (lower === 'bunny') return 'bunny';
  return null;
}

export function classifyEmbedHost(rawUrl: string): 'direct' | 'proxied' | 'other' {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('anitube') || host.includes('filevideo') || host.includes('blogger')) {
      return 'proxied';
    }
    return 'direct';
  } catch {
    return 'other';
  }
}

export function detectSourceKind(
  rawUrl: string,
  explicitKind?: ExplicitSourceKind | string | null
): SourceKind {
  const normalizedExplicit = normalizeExplicitSourceKind(explicitKind);
  if (normalizedExplicit) return normalizedExplicit;

  const trimmed = parseSourceUrlWithPipes(rawUrl).cleanUrl;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (isGoogleVideoUrl(trimmed)) return 'mp4';
    if (isRemoteControlEndpointUrl(trimmed)) return 'mp4';
    if (host.includes('player.mediadelivery.net') || host.includes('mediadelivery.net')) return 'bunny';
    if (
      isLatencywriterUplinkHost(host) &&
      (path.includes('/engine/hls2/') || path.includes('/engine/hls2-c/') || path.includes('.m3u8'))
    ) {
      return 'hls';
    }
    if (path.endsWith('.m3u8') || path.endsWith('.m3u') || path.includes('/index.m3u8') || path.includes('/m3u8')) return 'hls';
    if (path.endsWith('.mp4') || path.endsWith('.m4v') || path.includes('.mp4?')) return 'mp4';
    if (path.endsWith('.webm') || path.includes('.webm?')) return 'webm';
    if (host.includes('mux.com')) return 'hls';
    if (host.includes('gumlet.io') || host.includes('gumlet.com')) return 'hls';
  } catch {
    // ignore
  }

  const lower = trimmed.toLowerCase();
  if (isGoogleVideoUrl(trimmed)) return 'mp4';
  if (lower.includes('player.mediadelivery.net')) return 'bunny';
  if (lower.includes('.m3u8') || lower.includes('.m3u')) return 'hls';
  if (lower.includes('.mp4')) return 'mp4';
  if (lower.includes('.webm')) return 'webm';

  return 'iframe';
}

export function buildIframePlayUrl(rawUrl: string): string {
  const trimmed = parseSourceUrlWithPipes(rawUrl).cleanUrl;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('player.mediadelivery.net') || (host.includes('anitube') && parsed.pathname.includes('/embed/'))) {
      return trimmed;
    }
  } catch {
    // ignore
  }
  return trimmed;
}

export const EMBED_DIRECT_HOSTS = [] as const;
export const EMBED_NO_REFERRER_HOSTS = [] as const;
export const EMBED_PROXIED_HOSTS = [] as const;

export function getIframeElementProps(_url: string) {
  return {
    allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture',
    sandbox: 'allow-scripts allow-same-origin allow-forms allow-presentation',
    referrerPolicy: 'no-referrer' as const,
  };
}

export function isEmbedAllowedFinalHost(_hostname: string): boolean {
  return true;
}

export function isEmbedProxiedHost(_hostname: string): boolean {
  return false;
}

export function buildIframeSrcWithFreshTime(url: string, _time = Math.floor(Date.now() / 1000)): string {
  return url;
}

export function getIframeReferrerPolicy(_url?: string): string {
  return 'no-referrer';
}

export function hasUrlHashParams(rawUrl: string): boolean {
  try {
    const { cleanUrl } = parseSourceUrlWithPipes(rawUrl);
    const parsed = new URL(cleanUrl);
    for (const key of parsed.searchParams.keys()) {
      if (/^cv\d*$/i.test(key)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function getNextFallbackSourceIndex(
  sources: Array<{ slot?: number | null } | unknown> | null | undefined,
  currentIndex: number,
  failed?: Set<number> | null
): number | null {
  if (!sources || !Array.isArray(sources) || sources.length <= 1) {
    return null;
  }

  const len = sources.length;
  const safeCurrent =
    typeof currentIndex === 'number' && Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < len
      ? currentIndex
      : -1;

  if (safeCurrent >= 0) {
    for (let step = 1; step < len; step++) {
      const idx = (safeCurrent + step) % len;
      const candidate = sources[idx];
      if (!candidate) continue;

      const slot =
        typeof candidate === 'object' && candidate !== null && 'slot' in candidate
          ? Number((candidate as { slot: unknown }).slot)
          : null;

      if (slot !== null && !Number.isNaN(slot) && failed && failed.has(slot)) {
        continue;
      }

      return idx;
    }
  } else {
    for (let idx = 0; idx < len; idx++) {
      const candidate = sources[idx];
      if (!candidate) continue;

      const slot =
        typeof candidate === 'object' && candidate !== null && 'slot' in candidate
          ? Number((candidate as { slot: unknown }).slot)
          : null;

      if (slot !== null && !Number.isNaN(slot) && failed && failed.has(slot)) {
        continue;
      }

      return idx;
    }
  }

  return null;
}

export function normalizeVideoSource(
  rawUrl: string,
  slot: 1 | 2 | 3 | 4 | 5 = 1,
  explicitKind?: ExplicitSourceKind | string | null,
  rawAudioUrl?: string | null
): NormalizedVideoSource | null {
  const parsedInput = parseSourceUrlWithPipes(rawUrl);
  const trimmed = parsedInput.cleanUrl;
  if (!trimmed) return null;

  const urlCheck = validateHttpUrl(trimmed, MAX_VIDEO_SOURCE_URL_LENGTH);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) return null;

  const resolvedUrl = urlCheck.normalizedUrl;
  const normalizedExplicit = normalizeExplicitSourceKind(explicitKind);

  let audioUrl: string | null = null;
  let resolvedAudioUrl: string | null = null;
  const trimmedAudio = rawAudioUrl?.trim() || '';
  if (trimmedAudio) {
    const audioCheck = validateVideoSourceUrl(trimmedAudio, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (audioCheck.valid && audioCheck.normalizedUrl) {
      const parsedAudioInput = parseSourceUrlWithPipes(audioCheck.normalizedUrl);
      audioUrl = parsedAudioInput.cleanUrl;
      resolvedAudioUrl = parsedAudioInput.cleanUrl;
    }
  }

  let kind = detectSourceKind(resolvedUrl, normalizedExplicit);
  let provider = 'direct';
  let formatLabel = 'Player Direto';
  let needsProxy = true;
  let requiresServerResolve = false;

  try {
    const parsed = new URL(resolvedUrl);
    const host = parsed.hostname.toLowerCase();

    if (host.includes('player.mediadelivery.net')) {
      provider = 'bunny';
      formatLabel = 'Bunny Stream · HLS';
      kind = 'bunny';
      needsProxy = false;
      requiresServerResolve = true;
    } else if (host.includes('mux.com')) {
      provider = 'mux';
      formatLabel = 'Mux · HLS';
      kind = normalizedExplicit ?? 'hls';
      needsProxy = false;
      requiresServerResolve = false;
      if (host.includes('player.mux.com') && kind !== 'iframe') {
        const playbackId = parsed.pathname.replace(/^\/+/, '').split('/')[0];
        if (playbackId) {
          const newParsed = new URL(`https://stream.mux.com/${playbackId}.m3u8`);
          for (const [k, v] of parsed.searchParams.entries()) newParsed.searchParams.set(k, v);
          return {
            slot,
            label: `Player ${slot}`,
            rawUrl: rawUrl.trim(),
            resolvedUrl: newParsed.toString(),
            fallbackIframeUrl: resolvedUrl,
            kind: 'hls',
            provider: 'mux',
            needsProxy: false,
            requiresServerResolve: false,
            formatLabel: 'Mux · HLS',
            isExpirable: hasExpirableHlsTokens(newParsed.toString()),
            customReferer: parsedInput.customReferer,
            customOrigin: parsedInput.customOrigin,
            customUserAgent: parsedInput.customUserAgent,
            audioUrl,
            resolvedAudioUrl,
          };
        }
      }
    } else if (host.includes('gumlet.io') || host.includes('gumlet.com')) {
      provider = 'gumlet';
      formatLabel = 'Gumlet · HLS';
      kind = normalizedExplicit ?? 'hls';
      needsProxy = false;
      requiresServerResolve = false;
    } else if (isAniStreamHost(host)) {
      provider = 'anistream';
      formatLabel = 'AniStream · HLS';
      kind = normalizedExplicit ?? 'hls';
      needsProxy = false;
      requiresServerResolve = false;
    } else if (isLatencywriterUplinkHost(host)) {
      const hasCustomPipeHeaders = Boolean(
        parsedInput.customReferer || parsedInput.customOrigin || parsedInput.customUserAgent
      );
      provider = 'latencywriter';
      kind = normalizedExplicit ?? (kind === 'iframe' ? 'hls' : kind);
      formatLabel = kind === 'hls' ? 'Latencywriter · HLS' : 'Latencywriter · Vídeo';
      needsProxy = kind !== 'iframe' && hasCustomPipeHeaders;
      requiresServerResolve = false;
    } else if (isMaximaimgHost(host)) {
      provider = 'maximaimg';
      formatLabel = kind === 'hls' ? 'Maximaimg · HLS' : 'Maximaimg · Vídeo';
      needsProxy = kind !== 'iframe';
    } else if (isR2StorageUrl(resolvedUrl)) {
      provider = 'r2';
      formatLabel = kind === 'hls' ? 'R2 · HLS' : 'R2 · MP4';
      needsProxy = kind !== 'iframe';
    } else if (isGoogleVideoUrl(resolvedUrl)) {
      provider = 'googlevideo';
      formatLabel = 'Google Video · MP4';
      if (!normalizedExplicit) {
        kind = 'mp4';
      }
      needsProxy = kind !== 'iframe';
    } else if (isBCdnHost(host) && kind === 'hls') {
      const hasCustomPipeHeaders = Boolean(
        parsedInput.customReferer || parsedInput.customOrigin || parsedInput.customUserAgent
      );
      provider = 'bcdn';
      formatLabel = 'B-CDN · HLS';
      needsProxy = hasCustomPipeHeaders;
      requiresServerResolve = false;
    } else if (kind === 'hls') {
      provider = 'hls';
      formatLabel = 'Stream · HLS';
      needsProxy = true;
    } else if (isRemoteControlEndpointUrl(resolvedUrl) && kind !== 'iframe') {
      const hasCustomPipeHeaders = Boolean(
        parsedInput.customReferer || parsedInput.customOrigin || parsedInput.customUserAgent
      );
      provider = 'remote_control';
      formatLabel = 'MP4 · Direto';
      kind = normalizedExplicit ?? 'mp4';
      needsProxy = hasCustomPipeHeaders;
      requiresServerResolve = false;
    } else if (kind === 'mp4' || kind === 'webm') {
      provider = 'direct';
      formatLabel = kind.toUpperCase();
      needsProxy = true;
    } else {
      provider = 'iframe';
      formatLabel = 'Embed · Iframe';
      kind = 'iframe';
      needsProxy = false;
    }
  } catch {
    // fallback
  }

  const isExpirable = isR2StorageUrl(resolvedUrl) || isGoogleVideoUrl(resolvedUrl) || hasExpirableHlsTokens(resolvedUrl);

  return {
    slot,
    label: `Player ${slot}`,
    rawUrl: rawUrl.trim(),
    resolvedUrl,
    fallbackIframeUrl: resolvedUrl,
    kind,
    provider,
    needsProxy,
    requiresServerResolve,
    formatLabel,
    isExpirable,
    expirableReason: isExpirable ? 'Link com assinatura temporária' : null,
    isMirror: false,
    customReferer: parsedInput.customReferer,
    customOrigin: parsedInput.customOrigin,
    customUserAgent: parsedInput.customUserAgent,
    audioUrl,
    resolvedAudioUrl,
  };
}

export function deriveKindFromExtension(rawUrl: string): ExplicitSourceKind {
  const trimmed = parseSourceUrlWithPipes(rawUrl).cleanUrl;
  if (!trimmed) return 'mp4';
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    const path = parsed.pathname.toLowerCase();
    if (/\.(m3u8|m3u)$/i.test(path)) return 'hls';
    if (/\.(mp4|m4v|webm)$/i.test(path)) return 'mp4';
  } catch {
    // ignore
  }
  return 'mp4';
}

export interface EpisodeUrlsInput {
  video_url?: string | null;
  video_url_2?: string | null;
  video_url_3?: string | null;
  video_url_4?: string | null;
  video_url_5?: string | null;
  audio_url?: string | null;
  audio_url_2?: string | null;
  audio_url_3?: string | null;
  audio_url_4?: string | null;
  audio_url_5?: string | null;
  source_kind?: ExplicitSourceKind | string | null;
  source_kind_2?: ExplicitSourceKind | string | null;
  source_kind_3?: ExplicitSourceKind | string | null;
  source_kind_4?: ExplicitSourceKind | string | null;
  source_kind_5?: ExplicitSourceKind | string | null;
  is_mirror?: boolean | null;
  is_mirror_2?: boolean | null;
  is_mirror_3?: boolean | null;
  is_mirror_4?: boolean | null;
  is_mirror_5?: boolean | null;
}

function getSourcePriorityRank(src: NormalizedVideoSource): number {
  if (src.kind !== 'iframe') return 0;
  return 0;
}

export function collectEpisodeSources(episode: EpisodeUrlsInput): NormalizedVideoSource[] {
  const candidates = [
    { slot: 1 as const, url: episode.video_url, kind: episode.source_kind, audio: episode.audio_url },
    { slot: 2 as const, url: episode.video_url_2, kind: episode.source_kind_2, audio: episode.audio_url_2 },
    { slot: 3 as const, url: episode.video_url_3, kind: episode.source_kind_3, audio: episode.audio_url_3 },
    { slot: 4 as const, url: episode.video_url_4, kind: episode.source_kind_4, audio: episode.audio_url_4 },
    { slot: 5 as const, url: episode.video_url_5, kind: episode.source_kind_5, audio: episode.audio_url_5 },
  ];

  const sources: NormalizedVideoSource[] = [];
  for (const item of candidates) {
    const rawUrl = item.url?.trim() || item.audio?.trim();
    if (!rawUrl) continue;
    if (isBlockedBlobUrl(rawUrl)) continue;
    const effectiveAudio = item.url?.trim() ? item.audio : null;
    const normalized = normalizeVideoSource(rawUrl, item.slot, item.kind, effectiveAudio);
    if (normalized) sources.push(normalized);
  }
  return sources.sort((a, b) => getSourcePriorityRank(a) - getSourcePriorityRank(b));
}

export interface EpisodeMirrorInfo {
  hasMirror: boolean;
  slot: 1 | 2 | 3 | 4 | 5 | null;
  url: string | null;
  kind: ExplicitSourceKind | null;
  isVercelBlob?: boolean;
}

export function getEpisodeMirrorInfo(episode: EpisodeUrlsInput): EpisodeMirrorInfo {
  const slots = [
    { slot: 1 as const, url: episode.video_url, explicitKind: episode.source_kind, isMirrorFlag: episode.is_mirror },
    { slot: 2 as const, url: episode.video_url_2, explicitKind: episode.source_kind_2, isMirrorFlag: episode.is_mirror_2 },
    { slot: 3 as const, url: episode.video_url_3, explicitKind: episode.source_kind_3, isMirrorFlag: episode.is_mirror_3 },
    { slot: 4 as const, url: episode.video_url_4, explicitKind: episode.source_kind_4, isMirrorFlag: episode.is_mirror_4 },
    { slot: 5 as const, url: episode.video_url_5, explicitKind: episode.source_kind_5, isMirrorFlag: episode.is_mirror_5 },
  ];

  for (const item of slots) {
    const trimmed = item.url?.trim() ?? '';
    if (!trimmed || isBlockedBlobUrl(trimmed)) continue;
    const urlCheck = validateVideoSourceUrl(trimmed, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (!urlCheck.valid || !urlCheck.normalizedUrl) continue;
    const cleanTarget = parseSourceUrlWithPipes(urlCheck.normalizedUrl).cleanUrl;
    if (item.isMirrorFlag === true && !isR2StorageUrl(cleanTarget)) {
      const detected = detectSourceKind(cleanTarget, item.explicitKind);
      return {
        hasMirror: true,
        slot: item.slot,
        url: cleanTarget,
        kind: normalizeExplicitSourceKind(item.explicitKind) ?? (detected === 'hls' || detected === 'mp4' || detected === 'iframe' ? detected : 'mp4'),
        isVercelBlob: false,
      };
    }
  }

  return { hasMirror: false, slot: null, url: null, kind: null, isVercelBlob: false };
}

export type PublicSafeSourceFields = Omit<
  NormalizedVideoSource,
  | 'rawUrl'
  | 'resolvedUrl'
  | 'fallbackIframeUrl'
  | 'customReferer'
  | 'customOrigin'
  | 'customUserAgent'
  | 'resolvedAudioUrl'
>;

export interface ProxiedPublicPlayableSource extends PublicSafeSourceFields {
  needsProxy: true;
  playUrl: string;
  rawUrl?: never;
  resolvedUrl?: never;
  fallbackIframeUrl?: never;
  proxyPlayUrl?: never;
  audioProxyPlayUrl?: never;
}

export interface DirectPublicPlayableSource extends Omit<
  NormalizedVideoSource,
  'customReferer' | 'customOrigin' | 'customUserAgent' | 'resolvedAudioUrl'
> {
  needsProxy: false;
  playUrl: string;
  proxyPlayUrl?: string;
  audioProxyPlayUrl?: string;
}

export type PublicPlayableSource =
  | ProxiedPublicPlayableSource
  | DirectPublicPlayableSource;

export interface InternalPlayableSource extends NormalizedVideoSource {
  playUrl: string;
  proxyPlayUrl?: string;
  audioProxyPlayUrl?: string;
}

export function sanitizePlayableSourceForPublic(
  source: InternalPlayableSource | PublicPlayableSource
): PublicPlayableSource {
  const base: PublicSafeSourceFields = {
    slot: source.slot,
    label: source.label,
    kind: source.kind,
    provider: source.provider,
    needsProxy: source.needsProxy,
    requiresServerResolve: source.requiresServerResolve,
    formatLabel: source.formatLabel,
    isExpirable: source.isExpirable,
    expirableReason: source.expirableReason,
    isMirror: source.isMirror,
    ...(source.audioUrl ? { audioUrl: source.audioUrl } : {}),
  };

  if (source.needsProxy) {
    return {
      ...base,
      needsProxy: true,
      playUrl: source.playUrl,
    };
  }

  return {
    ...base,
    needsProxy: false,
    rawUrl: source.rawUrl ?? '',
    resolvedUrl: source.resolvedUrl ?? '',
    fallbackIframeUrl: source.fallbackIframeUrl ?? '',
    playUrl: source.playUrl,
    ...(source.proxyPlayUrl ? { proxyPlayUrl: source.proxyPlayUrl } : {}),
    ...(source.audioProxyPlayUrl ? { audioProxyPlayUrl: source.audioProxyPlayUrl } : {}),
  };
}

export function repairLatencywriterHost(targetUrl: string, referenceAliveUrl?: string | null): string {
  if (!targetUrl || !isLatencywriterUplinkUrl(targetUrl)) return targetUrl;
  if (!referenceAliveUrl || !isLatencywriterUplinkUrl(referenceAliveUrl)) return targetUrl;
  try {
    const targetObj = new URL(targetUrl);
    const refObj = new URL(referenceAliveUrl);
    if (targetObj.hostname !== refObj.hostname) {
      targetObj.hostname = refObj.hostname;
      return targetObj.toString();
    }
  } catch {}
  return targetUrl;
}

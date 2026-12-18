import crypto from 'node:crypto';
import {
  hasExpirableHlsTokens,
  isGoogleVideoUrl,
  isLatencywriterUplinkHost,
  isLatencywriterUplinkUrl,
  isR2StorageUrl,
} from '@/lib/video-sources';

let ephemeralDevSecret: string | null = null;

export function getSessionSecret(): string {
  const configured = process.env.PLAYER_SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'PLAYER_SESSION_SECRET não configurado (mínimo de 16 caracteres obrigatório em produção).'
    );
  }

  if (!ephemeralDevSecret) {
    ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralDevSecret;
}

export function createProxySignature(targetUrl: string, expUnixSeconds: number): string {
  const secret = getSessionSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`proxy:${targetUrl}:${expUnixSeconds}`)
    .digest('base64url');
}

export const PROXY_EXP_BUCKET_SECONDS = 60 * 60 * 6; // Janela fixa de 6h
export const MAX_HLS_REWRITE_DEPTH = 3;

export function getStableProxyExpiry(
  nowSeconds = Math.floor(Date.now() / 1000),
  bucketSeconds = PROXY_EXP_BUCKET_SECONDS
): number {
  return (Math.floor(nowSeconds / bucketSeconds) + 2) * bucketSeconds;
}

export function createProxyDepthSignature(
  targetUrl: string,
  expUnixSeconds: number,
  depth: number
): string {
  const secret = getSessionSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`proxy-depth:${targetUrl}:${expUnixSeconds}:${depth}`)
    .digest('base64url');
}

export function createProxyRefererSignature(
  targetUrl: string,
  expUnixSeconds: number,
  referer: string
): string {
  const secret = getSessionSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`proxy-ref:${targetUrl}:${expUnixSeconds}:${referer}`)
    .digest('base64url');
}

export function createProxyExpirableSignature(
  targetUrl: string,
  expUnixSeconds: number
): string {
  const secret = getSessionSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`proxy-exp:${targetUrl}:${expUnixSeconds}:1`)
    .digest('base64url');
}

export function createProxyOriginSignature(
  targetUrl: string,
  expUnixSeconds: number,
  origin: string
): string {
  const secret = getSessionSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`proxy-orig:${targetUrl}:${expUnixSeconds}:${origin}`)
    .digest('base64url');
}

export function createProxyUserAgentSignature(
  targetUrl: string,
  expUnixSeconds: number,
  userAgent: string
): string {
  const secret = getSessionSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`proxy-ua:${targetUrl}:${expUnixSeconds}:${userAgent}`)
    .digest('base64url');
}

export function buildSignedProxyPath(
  targetUrl: string,
  ttlSeconds?: number,
  nowSeconds = Math.floor(Date.now() / 1000),
  depth = 0,
  referer?: string | null,
  expirable = false,
  origin?: string | null,
  userAgent?: string | null
): string {
  const exp =
    typeof ttlSeconds === 'number' && ttlSeconds < 0
      ? nowSeconds + ttlSeconds
      : getStableProxyExpiry(nowSeconds);
  const sig = createProxySignature(targetUrl, exp);
  const params = new URLSearchParams({
    url: targetUrl,
    exp: String(exp),
    sig,
  });
  if (Number.isInteger(depth) && depth > 0) {
    params.set('d', String(depth));
    params.set('dsig', createProxyDepthSignature(targetUrl, exp, depth));
  }
  const cleanRef = typeof referer === 'string' ? referer.trim() : '';
  if (cleanRef) {
    params.set('ref', cleanRef);
    params.set('rsig', createProxyRefererSignature(targetUrl, exp, cleanRef));
  }
  const cleanOrig = typeof origin === 'string' ? origin.trim() : '';
  if (cleanOrig) {
    params.set('orig', cleanOrig);
    params.set('osig', createProxyOriginSignature(targetUrl, exp, cleanOrig));
  }
  const cleanUa = typeof userAgent === 'string' ? userAgent.trim() : '';
  if (cleanUa) {
    params.set('ua', cleanUa);
    params.set('uasig', createProxyUserAgentSignature(targetUrl, exp, cleanUa));
  }
  const effectiveExpirable =
    Boolean(expirable) ||
    isR2StorageUrl(targetUrl) ||
    isGoogleVideoUrl(targetUrl) ||
    isLatencywriterUplinkUrl(targetUrl) ||
    hasExpirableHlsTokens(targetUrl);
  if (effectiveExpirable) {
    params.set('ex', '1');
    params.set('xsig', createProxyExpirableSignature(targetUrl, exp));
  }
  return `/api/proxy/stream?${params.toString()}`;
}

export function verifyProxySignature(
  targetUrl: string,
  expParam: string | null,
  sigParam: string | null
): boolean {
  if (!expParam || !sigParam) return false;
  const exp = Number(expParam);
  if (!Number.isInteger(exp)) return false;

  const now = Math.floor(Date.now() / 1000);
  if (exp < now) return false;

  const expected = createProxySignature(targetUrl, exp);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(sigParam, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

export function verifyProxyReferer(
  targetUrl: string,
  expParam: string | null,
  refParam: string | null,
  refSigParam: string | null,
  nowSeconds = Math.floor(Date.now() / 1000)
): { valid: boolean; referer: string | null } {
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
  const expected = createProxyRefererSignature(targetUrl, exp, refParam);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(refSigParam, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, referer: null };
  }
  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, referer: null };
  }
  return { valid: true, referer: refParam };
}

export function verifyProxyOrigin(
  targetUrl: string,
  expParam: string | null,
  origParam: string | null,
  origSigParam: string | null,
  nowSeconds = Math.floor(Date.now() / 1000)
): { valid: boolean; origin: string | null } {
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
  const expected = createProxyOriginSignature(targetUrl, exp, origParam);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(origSigParam, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, origin: null };
  }
  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, origin: null };
  }
  return { valid: true, origin: origParam };
}

export function verifyProxyUserAgent(
  targetUrl: string,
  expParam: string | null,
  uaParam: string | null,
  uaSigParam: string | null,
  nowSeconds = Math.floor(Date.now() / 1000)
): { valid: boolean; userAgent: string | null } {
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
  const cleanUa = uaParam.trim();
  if (!cleanUa) {
    return { valid: false, userAgent: null };
  }
  const expected = createProxyUserAgentSignature(targetUrl, exp, cleanUa);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(uaSigParam, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, userAgent: null };
  }
  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, userAgent: null };
  }
  return { valid: true, userAgent: cleanUa };
}

export function verifyProxyExpirable(
  targetUrl: string,
  expParam: string | null,
  expirableParam: string | null,
  expirableSigParam: string | null,
  nowSeconds = Math.floor(Date.now() / 1000)
): { valid: boolean; expirable: boolean } {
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
  const expected = createProxyExpirableSignature(targetUrl, exp);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(expirableSigParam, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, expirable: false };
  }
  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, expirable: false };
  }
  return { valid: true, expirable: true };
}

export function verifyProxyDepth(
  targetUrl: string,
  expParam: string | null,
  depthParam: string | null,
  depthSigParam: string | null
): { valid: boolean; depth: number; fromPlaylist: boolean } {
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

  const expected = createProxyDepthSignature(targetUrl, exp, depth);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(depthSigParam, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, depth: 0, fromPlaylist: false };
  }
  if (!crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { valid: false, depth: 0, fromPlaylist: false };
  }

  return { valid: true, depth, fromPlaylist: true };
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

const AUTH_PARAM_NAMES = new Set([
  'token',
  'expires',
  'expire',
  'exp',
  'sig',
  'lsig',
  'signature',
  'hash',
  'auth',
  'hmac',
  'hdnea',
  'hdnts',
  'policy',
  'key-pair-id',
  'bcdn_token',
  'e',
  't',
]);

const ANISTREAM_HOST = 'app.anistream.biz';

function normalizeAniStreamHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '');
}

function isAniStreamAuthorizedTarget(baseObj: URL, resolved: URL): boolean {
  return (
    baseObj.protocol === resolved.protocol &&
    baseObj.port === resolved.port &&
    normalizeAniStreamHostname(baseObj.hostname) === ANISTREAM_HOST &&
    normalizeAniStreamHostname(resolved.hostname) === ANISTREAM_HOST
  );
}

function isLatencywriterAuthorizedTarget(baseObj: URL, resolved: URL): boolean {
  return (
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

function propagateMissingQueryParamsExact(baseObj: URL, resolved: URL): string {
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

function resolveHlsResourceUrl(rawUri: string, baseUrl: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed || isPassthroughUriScheme(trimmed)) {
    return rawUri;
  }
  const baseObj = new URL(baseUrl);
  const resolved = new URL(trimmed, baseObj);
  const isAniStreamBase = normalizeAniStreamHostname(baseObj.hostname) === ANISTREAM_HOST;

  if (isAniStreamBase) {
    if (!isAniStreamAuthorizedTarget(baseObj, resolved)) {
      // Nunca propaga credenciais ou identificadores de sessão do AniStream para domínios externos
      return resolved.toString();
    }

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

  if (isLatencywriterUplinkHost(baseObj.hostname)) {
    if (!isLatencywriterAuthorizedTarget(baseObj, resolved)) {
      return resolved.toString();
    }
    return propagateMissingQueryParamsExact(baseObj, resolved);
  }

  for (const [key, value] of baseObj.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    const isGenericAuthParam =
      AUTH_PARAM_NAMES.has(lowerKey) ||
      lowerKey.startsWith('x-amz-') ||
      lowerKey.startsWith('x-goog-');

    if (isGenericAuthParam && !resolved.searchParams.has(key)) {
      resolved.searchParams.set(key, value);
    }
  }

  return resolved.toString();
}

function resolveAndSignUri(
  rawUri: string,
  baseUrl: string,
  signFn: (resolvedUrl: string) => string
): string {
  const trimmed = rawUri.trim();
  if (!trimmed || isPassthroughUriScheme(trimmed)) {
    return rawUri;
  }
  const resolvedUrl = resolveHlsResourceUrl(trimmed, baseUrl);
  return signFn(resolvedUrl);
}

export function rewriteM3u8Playlist(
  playlistContent: string,
  baseUrl: string,
  signFn: (resolvedUrl: string) => string,
  visitedUrls?: ReadonlySet<string>
): string {
  const lines = playlistContent.split(/\r?\n/);
  const output: string[] = [];
  const visitedPlaylistUrls = new Set<string>(visitedUrls);
  visitedPlaylistUrls.add(baseUrl);
  let expectVariantLine = false;

  const isLoopVariantUri = (rawUri: string): boolean => {
    const trimmed = rawUri.trim();
    if (!trimmed || isPassthroughUriScheme(trimmed)) return false;
    try {
      const resolved = resolveHlsResourceUrl(trimmed, baseUrl);
      return visitedPlaylistUrls.has(resolved);
    } catch {
      return false;
    }
  };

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
          const proxied = resolveAndSignUri(rawPrefetchUri, baseUrl, signFn);
          output.push(`#EXT-X-PREFETCH:${proxied}`);
        } catch {
          output.push(line);
        }
        continue;
      }

      const isPlaylistRefTag = /^#(?:EXT-X-MEDIA|EXT-X-I-FRAME-STREAM-INF)\b/i.test(trimmed);

      // Rewrite URI="..." / URI='...' / URI=... inside tags such as
      // #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, #EXT-X-SESSION-KEY, #EXT-X-PART
      const rewrittenTag = line.replace(
        /URI\s*=\s*(?:(["'])([^"']+)\1|([^,\s]+))/gi,
        (_match, quote: string | undefined, quotedUri: string | undefined, unquotedUri: string | undefined) => {
          const rawValue = quotedUri ?? unquotedUri ?? '';
          const outQuote = quote ?? '"';
          try {
            if (isPlaylistRefTag && isLoopVariantUri(rawValue)) {
              const absolute = resolveHlsResourceUrl(rawValue, baseUrl);
              return `URI=${outQuote}${absolute}${outQuote}`;
            }
            const proxied = resolveAndSignUri(rawValue, baseUrl, signFn);
            return `URI=${outQuote}${proxied}${outQuote}`;
          } catch {
            return quote ? `URI=${quote}${rawValue}${quote}` : `URI=${rawValue}`;
          }
        }
      );
      output.push(rewrittenTag);
      continue;
    }

    // Media segment or variant playlist URI line
    const isVariantLine = expectVariantLine;
    expectVariantLine = false;
    try {
      if (isVariantLine && isLoopVariantUri(trimmed)) {
        output.push(resolveHlsResourceUrl(trimmed, baseUrl));
      } else {
        output.push(resolveAndSignUri(trimmed, baseUrl, signFn));
      }
    } catch {
      output.push(line);
    }
  }

  return output.join('\n');
}

export function extractHlsVariantUrls(playlistContent: string, baseUrl: string): string[] {
  const lines = playlistContent.split(/\r?\n/);
  const urls: string[] = [];
  const seen = new Set<string>();
  let expectVariantLine = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('#')) {
      if (/^#EXT-X-STREAM-INF\b/i.test(trimmed)) {
        expectVariantLine = true;
      } else if (/^#(?:EXT-X-MEDIA|EXT-X-I-FRAME-STREAM-INF)\b/i.test(trimmed)) {
        const match = /URI\s*=\s*(?:(["'])([^"']+)\1|([^,\s]+))/i.exec(trimmed);
        const rawUri = (match?.[2] ?? match?.[3] ?? '').trim();
        if (rawUri && !isPassthroughUriScheme(rawUri)) {
          try {
            const abs = resolveHlsResourceUrl(rawUri, baseUrl);
            if (!seen.has(abs)) {
              seen.add(abs);
              urls.push(abs);
            }
          } catch {
            // Ignora URI inválida
          }
        }
      }
      continue;
    }

    if (expectVariantLine) {
      expectVariantLine = false;
      if (!isPassthroughUriScheme(trimmed)) {
        try {
          const abs = resolveHlsResourceUrl(trimmed, baseUrl);
          if (!seen.has(abs)) {
            seen.add(abs);
            urls.push(abs);
          }
        } catch {
          // Ignora URI inválida
        }
      }
    }
  }

  return urls;
}

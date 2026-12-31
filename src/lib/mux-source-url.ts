import { assertSafeExternalUrl, isTrustedMediaHost } from './ssrf';
import { isBlockedBlobUrl, validateHttpUrl } from './video-sources';

const EXACT_ALLOWED_MUX_MEDIA_HOSTS = new Set([
  'stream.mux.com',
  'api.anivideo.net',
  'test-videos.co.uk',
]);

const HTTPS_ONLY_EXACT_MUX_HOSTS = new Set([
  'test-videos.co.uk',
]);

function getConfiguredExtraAllowedHosts(): string[] {
  const raw = (process.env.MUX_ALLOWED_SOURCE_HOSTS || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.+$/, ''))
    .filter((h) => Boolean(h) && h !== '*' && !isGoogleWrapperHostname(h));
}

export function isGoogleWrapperHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return /^(?:[a-z0-9-]+\.)*google(?:\.[a-z]{2,3}){1,2}$/i.test(lower);
}

export function isGoogleRedirectWrapperUrl(rawUrl: string): boolean {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    if (!isGoogleWrapperHostname(parsed.hostname)) return false;
    return /^\/url(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function isAllowedMuxMediaHost(
  hostname: string,
  extraAllowedHosts: readonly string[] = []
): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;

  if (isGoogleWrapperHostname(lower)) {
    return false;
  }

  if (lower === 'public.blob.vercel-storage.com' || lower.endsWith('.blob.vercel-storage.com')) {
    return false;
  }

  // Exigir subdomínio específico em buckets R2 / Bunny (nunca domínio raiz genérico)
  if (lower === 'r2.cloudflarestorage.com' || lower === 'r2.dev' || lower === 'b-cdn.net') {
    return false;
  }

  if (lower.endsWith('.r2.cloudflarestorage.com') && lower.length > '.r2.cloudflarestorage.com'.length) {
    return true;
  }

  if (lower.endsWith('.r2.dev') && lower.length > '.r2.dev'.length) {
    return true;
  }

  if (lower.endsWith('.b-cdn.net') && lower.length > '.b-cdn.net'.length) {
    return true;
  }

  if (EXACT_ALLOWED_MUX_MEDIA_HOSTS.has(lower)) {
    return true;
  }

  if (isTrustedMediaHost(lower)) {
    return true;
  }

  const extra = [...extraAllowedHosts, ...getConfiguredExtraAllowedHosts()]
    .map((h) => h.trim().toLowerCase().replace(/\.+$/, ''))
    .filter((h) => Boolean(h) && h !== '*' && !isGoogleWrapperHostname(h));

  return extra.some((allowed) => lower === allowed || lower.endsWith(`.${allowed}`));
}

export function isHttpsRequiredForMuxHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return HTTPS_ONLY_EXACT_MUX_HOSTS.has(lower);
}

export function isAllowedMuxMediaUrl(
  parsedUrl: URL,
  extraAllowedHosts: readonly string[] = []
): boolean {
  const host = parsedUrl.hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!isAllowedMuxMediaHost(host, extraAllowedHosts)) {
    return false;
  }
  if (isHttpsRequiredForMuxHost(host) && parsedUrl.protocol.toLowerCase() !== 'https:') {
    return false;
  }
  return true;
}

export function sanitizeMuxSourceUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[url-inválida]';
  }
}

export type MuxSourceValidationReasonCode =
  | 'direct_valid'
  | 'invalid_url'
  | 'https_required'
  | 'blocked_blob'
  | 'disallowed_media_host'
  | 'google_wrapper_missing_destination'
  | 'google_wrapper_unsafe_destination'
  | 'google_wrapper_nested'
  | 'google_wrapper_disallowed_destination'
  | 'google_wrapper_with_valid_destination';

export interface GoogleWrapperDestinationValidation {
  rawCandidate: string | null;
  sanitizedUrl: string | null;
  hostname: string | null;
  safe: boolean;
  allowedHost: boolean;
  error?: string;
}

export interface MuxSourceUrlInspection {
  ok: boolean;
  isGoogleRedirectWrapper: boolean;
  preservedOriginalUrl: string;
  sanitizedUrl: string;
  hostname: string | null;
  allowedHost: boolean;
  reasonCode: MuxSourceValidationReasonCode;
  destinationValidation?: GoogleWrapperDestinationValidation;
  error?: string;
}

function extractGoogleRedirectCandidate(parsedWrapper: URL): string | null {
  for (const paramName of ['q', 'url', 'u']) {
    const val = parsedWrapper.searchParams.get(paramName);
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

export function inspectMuxSourceUrl(
  rawUrl: string,
  options: {
    requireAllowedMediaHost?: boolean;
    extraAllowedHosts?: readonly string[];
  } = {}
): MuxSourceUrlInspection {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const sanitizedUrl = sanitizeMuxSourceUrlForLog(trimmed);
  const requireAllowedMediaHost = options.requireAllowedMediaHost ?? true;

  const httpCheck = validateHttpUrl(trimmed);
  if (!httpCheck.valid || !httpCheck.normalizedUrl) {
    return {
      ok: false,
      isGoogleRedirectWrapper: false,
      preservedOriginalUrl: trimmed,
      sanitizedUrl,
      hostname: null,
      allowedHost: false,
      reasonCode: 'invalid_url',
      error: httpCheck.error ?? 'URL externa inválida.',
    };
  }

  let parsed: URL;
  try {
    parsed = assertSafeExternalUrl(trimmed);
  } catch (err) {
    return {
      ok: false,
      isGoogleRedirectWrapper: false,
      preservedOriginalUrl: trimmed,
      sanitizedUrl,
      hostname: null,
      allowedHost: false,
      reasonCode: 'invalid_url',
      error: err instanceof Error ? err.message : 'URL externa bloqueada na validação SSRF.',
    };
  }

  if (isBlockedBlobUrl(parsed.toString())) {
    return {
      ok: false,
      isGoogleRedirectWrapper: false,
      preservedOriginalUrl: trimmed,
      sanitizedUrl,
      hostname: parsed.hostname.toLowerCase(),
      allowedHost: false,
      reasonCode: 'blocked_blob',
      error: 'URLs do Vercel Blob estão bloqueadas para espelhamento.',
    };
  }

  if (isGoogleRedirectWrapperUrl(trimmed)) {
    const candidate = extractGoogleRedirectCandidate(parsed);
    if (!candidate) {
      return {
        ok: false,
        isGoogleRedirectWrapper: true,
        preservedOriginalUrl: trimmed,
        sanitizedUrl,
        hostname: parsed.hostname.toLowerCase(),
        allowedHost: false,
        reasonCode: 'google_wrapper_missing_destination',
        destinationValidation: {
          rawCandidate: null,
          sanitizedUrl: null,
          hostname: null,
          safe: false,
          allowedHost: false,
          error: 'Wrapper google.com/url não contém parâmetro de destino válido.',
        },
        error:
          'URL intermediária do Google (google.com/url) não é um arquivo de vídeo e não possui destino válido. Informe uma URL direta de mídia.',
      };
    }

    if (isGoogleRedirectWrapperUrl(candidate)) {
      return {
        ok: false,
        isGoogleRedirectWrapper: true,
        preservedOriginalUrl: trimmed,
        sanitizedUrl,
        hostname: parsed.hostname.toLowerCase(),
        allowedHost: false,
        reasonCode: 'google_wrapper_nested',
        destinationValidation: {
          rawCandidate: candidate,
          sanitizedUrl: sanitizeMuxSourceUrlForLog(candidate),
          hostname: null,
          safe: false,
          allowedHost: false,
          error: 'Redirecionamento aninhado do Google não permitido.',
        },
        error:
          'URL intermediária do Google aponta para outro wrapper do Google. Informe uma URL direta de mídia.',
      };
    }

    let parsedDest: URL;
    try {
      parsedDest = assertSafeExternalUrl(candidate);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Destino inválido ou bloqueado por SSRF.';
      return {
        ok: false,
        isGoogleRedirectWrapper: true,
        preservedOriginalUrl: trimmed,
        sanitizedUrl,
        hostname: parsed.hostname.toLowerCase(),
        allowedHost: false,
        reasonCode: 'google_wrapper_unsafe_destination',
        destinationValidation: {
          rawCandidate: candidate,
          sanitizedUrl: sanitizeMuxSourceUrlForLog(candidate),
          hostname: null,
          safe: false,
          allowedHost: false,
          error: msg,
        },
        error: `URL intermediária do Google (google.com/url) bloqueada: destino inseguro ou inválido (${msg}).`,
      };
    }

    const destHost = parsedDest.hostname.toLowerCase().replace(/\.+$/, '');
    const destSanitized = sanitizeMuxSourceUrlForLog(parsedDest.toString());
    const destHttpsViolation =
      isHttpsRequiredForMuxHost(destHost) && parsedDest.protocol.toLowerCase() !== 'https:';
    const destAllowed =
      !isBlockedBlobUrl(parsedDest.toString()) &&
      !destHttpsViolation &&
      isAllowedMuxMediaHost(destHost, options.extraAllowedHosts);

    if (!destAllowed) {
      return {
        ok: false,
        isGoogleRedirectWrapper: true,
        preservedOriginalUrl: trimmed,
        sanitizedUrl,
        hostname: parsed.hostname.toLowerCase(),
        allowedHost: false,
        reasonCode: 'google_wrapper_disallowed_destination',
        destinationValidation: {
          rawCandidate: candidate,
          sanitizedUrl: destSanitized,
          hostname: destHost,
          safe: true,
          allowedHost: false,
          error: destHttpsViolation
            ? `Host de destino "${destHost}" exige HTTPS (TLS).`
            : `Host de destino "${destHost}" não pertence aos hosts de mídia permitidos.`,
        },
        error: destHttpsViolation
          ? `URL intermediária do Google (google.com/url) rejeitada: o destino (${destSanitized}) exige HTTPS (TLS).`
          : `URL intermediária do Google (google.com/url) rejeitada: o destino identificado (${destSanitized}) não pertence a um host de mídia permitido.`,
      };
    }

    return {
      ok: false,
      isGoogleRedirectWrapper: true,
      preservedOriginalUrl: trimmed,
      sanitizedUrl,
      hostname: parsed.hostname.toLowerCase(),
      allowedHost: false,
      reasonCode: 'google_wrapper_with_valid_destination',
      destinationValidation: {
        rawCandidate: candidate,
        sanitizedUrl: destSanitized,
        hostname: destHost,
        safe: true,
        allowedHost: true,
      },
      error: `URL intermediária do Google (google.com/url) não pode ser usada diretamente como mídia. Informe diretamente a URL de origem validada (${destSanitized}).`,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const allowedHost = isAllowedMuxMediaHost(host, options.extraAllowedHosts);

  if (isHttpsRequiredForMuxHost(host) && parsed.protocol.toLowerCase() !== 'https:') {
    return {
      ok: false,
      isGoogleRedirectWrapper: false,
      preservedOriginalUrl: trimmed,
      sanitizedUrl,
      hostname: host,
      allowedHost: false,
      reasonCode: 'https_required',
      error: `Host de origem "${host}" exige protocolo HTTPS (TLS). HTTP sem TLS não é permitido.`,
    };
  }

  if (requireAllowedMediaHost && !allowedHost) {
    return {
      ok: false,
      isGoogleRedirectWrapper: false,
      preservedOriginalUrl: trimmed,
      sanitizedUrl,
      hostname: host,
      allowedHost: false,
      reasonCode: 'disallowed_media_host',
      error: `Host de origem "${host}" não é um host de mídia permitido para espelhamento Mux.`,
    };
  }

  return {
    ok: true,
    isGoogleRedirectWrapper: false,
    preservedOriginalUrl: trimmed,
    sanitizedUrl,
    hostname: host,
    allowedHost,
    reasonCode: 'direct_valid',
  };
}

export function assertValidMuxJobSourceUrl(
  rawUrl: string,
  label = 'URL de origem',
  options: {
    requireAllowedMediaHost?: boolean;
    extraAllowedHosts?: readonly string[];
  } = {}
): string {
  const inspection = inspectMuxSourceUrl(rawUrl, options);
  if (!inspection.ok) {
    throw new Error(`${label}: ${inspection.error || 'URL de origem inválida.'}`);
  }
  return inspection.preservedOriginalUrl;
}

export interface SanitizedOriginXmlError {
  isXml: boolean;
  code: string | null;
  message: string | null;
  isExpired: boolean;
}

export function sanitizeOriginErrorText(raw: string, maxLen = 240): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  // Redact URLs with query strings and sensitive signing/token parameters
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      return parsed.search ? `${parsed.origin}${parsed.pathname}?[redacted]` : `${parsed.origin}${parsed.pathname}`;
    } catch {
      return '[url-redacted]';
    }
  });
  text = text.replace(
    /((?:X-Amz-(?:Signature|Credential|Security-Token|Date|Algorithm|SignedHeaders|Expires)|AWSAccessKeyId|Signature|Authorization|token|sig|secret|password)\s*[=:]\s*)[^\s&"',<>]+/gi,
    '$1[redacted]'
  );

  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}...` : text;
}

export function parseSanitizedXmlOriginError(rawBody: string): SanitizedOriginXmlError {
  const sample = typeof rawBody === 'string' ? rawBody.slice(0, 8192).trim() : '';
  if (!sample) {
    return { isXml: false, code: null, message: null, isExpired: false };
  }

  const looksLikeXml =
    /^<\?xml/i.test(sample) ||
    /<(?:[\w.-]+:)?(?:Error|ErrorResponse|Response|html|body)(?:\s|>)/i.test(sample) ||
    /<(?:[\w.-]+:)?Code(?:\s|>)/i.test(sample) ||
    /<(?:[\w.-]+:)?Message(?:\s|>)/i.test(sample);

  if (!looksLikeXml) {
    return { isXml: false, code: null, message: null, isExpired: false };
  }

  const codeMatch = sample.match(/<(?:[\w.-]+:)?Code(?:\s[^>]*)?>\s*([^<]{1,120})\s*<\/(?:[\w.-]+:)?Code\s*>/i);
  const msgMatch = sample.match(/<(?:[\w.-]+:)?Message(?:\s[^>]*)?>\s*([^<]{1,600})\s*<\/(?:[\w.-]+:)?Message\s*>/i);

  const code = codeMatch?.[1] ? sanitizeOriginErrorText(codeMatch[1], 80) : null;
  const message = msgMatch?.[1] ? sanitizeOriginErrorText(msgMatch[1], 240) : null;

  const expiredByCode = Boolean(
    code && /^(ExpiredToken|RequestExpired|XAmzExpired|TokenExpired|ExpiredPresignedUrl)$/i.test(code)
  );
  const expiredByMessage = Boolean(
    message &&
      /(request has expired|url has expired|presigned url.*expired|expired token|x-amz-expires.*expired|signature.*expired|link.*expirad)/i.test(
        message
      )
  );

  return {
    isXml: true,
    code,
    message,
    isExpired: expiredByCode || expiredByMessage,
  };
}

export function inspectPresignedUrlExpiry(
  rawUrl: string,
  nowMs = Date.now()
): {
  hasExpiryParams: boolean;
  expired: boolean;
  expiresAtIso?: string;
} {
  try {
    const parsed = new URL(rawUrl.trim());
    const amzDate = parsed.searchParams.get('X-Amz-Date')?.trim();
    const amzExpires = parsed.searchParams.get('X-Amz-Expires')?.trim();

    if (amzDate && amzExpires) {
      const m = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
      const ttlSeconds = Number(amzExpires);
      if (m && Number.isFinite(ttlSeconds) && ttlSeconds >= 0) {
        const issuedMs = Date.UTC(
          Number(m[1]),
          Number(m[2]) - 1,
          Number(m[3]),
          Number(m[4]),
          Number(m[5]),
          Number(m[6])
        );
        const expiresAtMs = issuedMs + ttlSeconds * 1000;
        return {
          hasExpiryParams: true,
          expired: nowMs >= expiresAtMs,
          expiresAtIso: new Date(expiresAtMs).toISOString(),
        };
      }
    }
  } catch {
    // Ignore malformed URL here; inspectMuxSourceUrl handles validation
  }

  return { hasExpiryParams: false, expired: false };
}

export interface PreflightMuxSourceResult {
  ok: boolean;
  sanitizedUrl: string;
  stage?: string;
  httpStatus?: number;
  contentType?: string | null;
  totalBytes?: number | null;
  xmlCode?: string | null;
  transientNetworkFailure?: boolean;
  error?: string;
}

export async function preflightMuxSourceUrl(
  rawUrl: string,
  options: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    maxRedirects?: number;
    requireAllowedMediaHost?: boolean;
    extraAllowedHosts?: readonly string[];
    nowMs?: number;
  } = {}
): Promise<PreflightMuxSourceResult> {
  const inspection = inspectMuxSourceUrl(rawUrl, {
    requireAllowedMediaHost: options.requireAllowedMediaHost ?? true,
    extraAllowedHosts: options.extraAllowedHosts,
  });

  if (!inspection.ok) {
    return {
      ok: false,
      sanitizedUrl: inspection.sanitizedUrl,
      stage: inspection.reasonCode,
      error: inspection.error || 'URL de origem inválida.',
    };
  }

  const expiry = inspectPresignedUrlExpiry(inspection.preservedOriginalUrl, options.nowMs);
  if (expiry.expired) {
    return {
      ok: false,
      sanitizedUrl: inspection.sanitizedUrl,
      stage: 'r2_url_expired',
      error: `URL temporária já expirada (expiração em ${expiry.expiresAtIso}). Gere e informe uma nova URL de origem válida.`,
    };
  }

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = Math.max(500, options.timeoutMs ?? 8000);
  const maxRedirects = Math.max(0, options.maxRedirects ?? 5);
  const requireAllowedMediaHost = options.requireAllowedMediaHost ?? true;

  let currentUrl = inspection.preservedOriginalUrl;
  const initialHostname = new URL(currentUrl).hostname.toLowerCase().replace(/\.+$/, '');
  let sanitizedUrl = inspection.sanitizedUrl;
  let redirectCount = 0;
  let res: Response;

  while (true) {
    try {
      res = await fetchFn(currentUrl, {
        method: 'GET',
        headers: {
          Range: 'bytes=0-511',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: '*/*',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        sanitizedUrl,
        stage: 'network_error',
        transientNetworkFailure: true,
        error: err instanceof Error ? err.message : 'Falha de rede ao consultar URL de origem.',
      };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return {
          ok: false,
          sanitizedUrl,
          stage: 'http_redirect',
          httpStatus: res.status,
          error: `Redirecionamento HTTP ${res.status} sem cabeçalho Location.`,
        };
      }
      redirectCount++;
      if (redirectCount > maxRedirects) {
        return {
          ok: false,
          sanitizedUrl,
          stage: 'http_redirect',
          httpStatus: res.status,
          error: `Limite máximo de redirecionamentos (${maxRedirects}) excedido.`,
        };
      }

      const resolvedNext = new URL(location, currentUrl).toString();
      let safeNextUrl: URL;
      try {
        safeNextUrl = assertSafeExternalUrl(resolvedNext);
      } catch (err) {
        return {
          ok: false,
          sanitizedUrl: sanitizeMuxSourceUrlForLog(resolvedNext),
          stage: 'http_redirect_ssrf',
          httpStatus: res.status,
          error: err instanceof Error ? err.message : 'Redirecionamento bloqueado por validação SSRF.',
        };
      }

      if (isGoogleRedirectWrapperUrl(safeNextUrl.toString())) {
        return {
          ok: false,
          sanitizedUrl: sanitizeMuxSourceUrlForLog(safeNextUrl.toString()),
          stage: 'http_redirect_google_wrapper',
          httpStatus: res.status,
          error: 'Redirecionamento para wrapper google.com/url bloqueado.',
        };
      }

      const nextHost = safeNextUrl.hostname.toLowerCase().replace(/\.+$/, '');
      if (isHttpsRequiredForMuxHost(nextHost) && safeNextUrl.protocol.toLowerCase() !== 'https:') {
        return {
          ok: false,
          sanitizedUrl: sanitizeMuxSourceUrlForLog(safeNextUrl.toString()),
          stage: 'http_redirect_https_required',
          httpStatus: res.status,
          error: `Redirecionamento para ${nextHost} sem HTTPS (TLS) bloqueado.`,
        };
      }

      const nextHostAllowed = requireAllowedMediaHost
        ? isAllowedMuxMediaHost(nextHost, options.extraAllowedHosts)
        : nextHost === initialHostname || isAllowedMuxMediaHost(nextHost, options.extraAllowedHosts);

      if (!nextHostAllowed) {
        return {
          ok: false,
          sanitizedUrl: sanitizeMuxSourceUrlForLog(safeNextUrl.toString()),
          stage: 'http_redirect_untrusted_host',
          httpStatus: res.status,
          error: `Redirecionamento para domínio não confiável (${nextHost}) bloqueado.`,
        };
      }

      currentUrl = safeNextUrl.toString();
      sanitizedUrl = sanitizeMuxSourceUrlForLog(currentUrl);
      continue;
    }

    break;
  }

  const contentTypeHeader = res.headers.get('content-type');
  const contentType = contentTypeHeader ? contentTypeHeader.split(';')[0]!.trim().toLowerCase() : null;

  if (res.status < 200 || res.status >= 300) {
    let snippet = '';
    try {
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalRead = 0;
        while (totalRead < 8192) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          chunks.push(value);
          totalRead += value.byteLength;
        }
        try {
          await reader.cancel();
        } catch {}
        snippet = Buffer.concat(chunks).toString('utf8');
      }
    } catch {}

    const xmlErr = parseSanitizedXmlOriginError(snippet);
    if (xmlErr.isExpired) {
      return {
        ok: false,
        sanitizedUrl,
        stage: 'r2_url_expired',
        httpStatus: res.status,
        contentType,
        xmlCode: xmlErr.code,
        error: `URL temporária expirada na origem (HTTP ${res.status}${xmlErr.code ? `, XML ${xmlErr.code}` : ''}). Gere e informe uma nova URL válida.${xmlErr.message ? ` Detalhe: ${xmlErr.message}` : ''}`,
      };
    }

    if (xmlErr.isXml) {
      return {
        ok: false,
        sanitizedUrl,
        stage: 'http_status_xml',
        httpStatus: res.status,
        contentType,
        xmlCode: xmlErr.code,
        error: `Origem recusou a URL com HTTP ${res.status} (${xmlErr.code ?? 'erro XML'}${xmlErr.message ? `: ${xmlErr.message}` : ''}). Verifique a URL ou forneça uma nova URL válida.`,
      };
    }

    const safeErrorDetail = sanitizeOriginErrorText(snippet, 240);
    const isXmlResponse = Boolean(contentType?.includes('xml'));
    return {
      ok: false,
      sanitizedUrl,
      stage: isXmlResponse ? 'http_status_xml' : 'http_status',
      httpStatus: res.status,
      contentType,
      error: isXmlResponse
        ? `Origem retornou HTTP ${res.status} com XML não reconhecido pelo parser.${safeErrorDetail ? ` Detalhe sanitizado: ${safeErrorDetail}` : ''}`
        : `Origem retornou HTTP ${res.status} ao validar a URL (${sanitizedUrl}). Se a URL temporária expirou ou foi recusada, informe uma nova URL válida.`,
    };
  }

  if (
    contentType &&
    (contentType.includes('html') ||
      contentType.includes('xml') ||
      contentType.includes('json') ||
      contentType.startsWith('text/') ||
      contentType.includes('javascript'))
  ) {
    try {
      await res.body?.cancel();
    } catch {}
    return {
      ok: false,
      sanitizedUrl,
      stage: 'content_type_validation',
      httpStatus: res.status,
      contentType,
      error: `Content-Type incompatível com vídeo (${contentType}). Forneça uma URL direta de arquivo MP4 válida.`,
    };
  }

  let totalBytes: number | null = null;
  const contentRangeHeader = res.headers.get('content-range');
  const contentLengthHeader = res.headers.get('content-length');
  if (contentRangeHeader) {
    const crMatch = contentRangeHeader.match(/\/(\d+)\s*$/);
    if (crMatch?.[1]) {
      const parsedTotal = Number(crMatch[1]);
      if (Number.isSafeInteger(parsedTotal)) {
        totalBytes = parsedTotal;
      }
    }
  } else if (contentLengthHeader && contentLengthHeader.trim()) {
    const parsedLength = Number(contentLengthHeader.trim());
    if (Number.isSafeInteger(parsedLength)) {
      totalBytes = parsedLength;
    }
  }

  if (totalBytes !== null && totalBytes <= 0) {
    try {
      await res.body?.cancel();
    } catch {}
    return {
      ok: false,
      sanitizedUrl,
      stage: 'empty_file_check',
      httpStatus: res.status,
      contentType,
      totalBytes,
      error: 'Arquivo de origem está vazio (0 bytes). Forneça uma URL válida.',
    };
  }

  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalRead = 0;
    try {
      while (totalRead < 512) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        totalRead += value.byteLength;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }

    const sample = Buffer.concat(chunks).subarray(0, 512);
    if (sample.length === 0) {
      return {
        ok: false,
        sanitizedUrl,
        stage: 'empty_file_check',
        httpStatus: res.status,
        contentType,
        totalBytes: 0,
        error: 'Arquivo de origem retornou 0 bytes. Forneça uma URL válida.',
      };
    }

    const headText = sample.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (
      headText.startsWith('<!doctype html') ||
      headText.startsWith('<html') ||
      headText.startsWith('<?xml') ||
      headText.startsWith('<error') ||
      (headText.startsWith('{') && (headText.includes('"error"') || headText.includes('"message"')))
    ) {
      return {
        ok: false,
        sanitizedUrl,
        stage: 'magic_bytes_non_media',
        httpStatus: res.status,
        contentType,
        totalBytes,
        error: 'Origem retornou conteúdo HTML/XML/JSON em vez de arquivo MP4. Forneça uma nova URL válida.',
      };
    }

    const hasFtyp =
      sample.length >= 12 &&
      sample.subarray(4, 8).toString('ascii') === 'ftyp' &&
      sample.readUInt32BE(0) >= 8;
    if (!hasFtyp) {
      return {
        ok: false,
        sanitizedUrl,
        stage: 'mp4_signature_validation',
        httpStatus: res.status,
        contentType,
        totalBytes,
        error: 'Assinatura MP4 "ftyp" ausente no início do arquivo. Forneça uma URL MP4 direta válida.',
      };
    }
  }

  return {
    ok: true,
    sanitizedUrl,
    httpStatus: res.status,
    contentType,
    totalBytes,
  };
}

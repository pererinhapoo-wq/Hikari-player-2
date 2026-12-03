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

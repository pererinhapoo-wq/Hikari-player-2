import {
  CLOUDFLARE_SERVER_BLOCK_MESSAGE,
  formatEmbedAttemptSequence,
  isCloudflareBlockedBody,
  resolveEmbedProxy,
} from '@/lib/embed-proxy';
import { safeFetchWithRedirects } from '@/lib/ssrf';
import {
  BROWSER_UA,
  resolveUpstreamReferer,
  resolveUpstreamRefererCandidates,
} from '@/lib/stream-proxy';
import type {
  EmbedAuthStrategy,
  EmbedHostDiagnostic,
  EmbedRedirectHopDiagnostic,
  KvsDiagnosticCode,
  RemoteControlClockReport,
  RemoteControlDiagnosticReport,
  RemoteControlRequestReport,
  SourceAttemptDiagnostic,
  SourceTestReport,
  SourceTestVerdict,
} from '@/lib/types';
import { extractHlsVariantUrls } from '@/lib/proxy-signing';
import {
  classifyEmbedHost,
  describeExpirableHlsTokens,
  detectSourceKind,
  type ExplicitSourceKind,
  extractRawQueryParam,
  hasExpirableHlsTokens,
  inspectGoogleVideoSourceUrl,
  inspectR2SourceUrl,
  isGoogleVideoUrl,
  isLatencywriterUplinkHost,
  isR2StorageUrl,
  isRemoteControlEndpointUrl,
  isVercelBlobUrl,
  MAX_VIDEO_SOURCE_URL_LENGTH,
  parseSourceUrlWithPipes,
  validateHttpUrl,
  validateVideoSourceUrl,
} from '@/lib/video-sources';
import { resolveVideoInputUrl } from '@/lib/r2-resolver';
import {
  calibrateRemoteControlTtlOnErrno3,
  calibrateRemoteControlTtlOnValidMedia200,
} from '@/lib/remote-control-ttl';
import { logRemoteControlAuditStage } from '@/lib/remote-control-audit';

export const MIN_MIRROR_SIZE_RATIO = 0.9;

export interface SourceTestInput {
  slot: 1 | 2 | 3 | 4 | 5;
  label?: string;
  url: string;
  kind?: ExplicitSourceKind | '' | null;
  sourceReferer?: string | null;
  isMirror?: boolean;
  originalContentLength?: number | null;
  originalUrl?: string | null;
}

export interface SourceDiagnosticsDeps {
  fetchWithRedirects?: typeof safeFetchWithRedirects;
  embedFetchImpl?: typeof fetch;
  embedAssertSafeUrl?: (rawUrl: string) => Promise<URL>;
}

interface InternalAttemptResult {
  diagnostic: SourceAttemptDiagnostic;
  cspHeader: string | null;
  xFrameOptions: string | null;
  cloudflareBlocked: boolean;
  finalUrl: string | null;
  manifestText: string | null;
}

function extractFrameAncestorsDirective(cspHeader: string | null): string | null {
  if (!cspHeader) return null;
  for (const part of cspHeader.split(';')) {
    const trimmed = part.trim();
    if (/^frame-ancestors\b/i.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

async function read200InspectionSafely(
  response: Response,
  contentType: string | null
): Promise<{ firstLine: string | null; manifestText: string | null }> {
  if (response.status !== 200) {
    return { firstLine: null, manifestText: null };
  }

  const lowerCt = (contentType ?? '').toLowerCase();
  const isLikelyBinary =
    lowerCt.startsWith('video/') ||
    lowerCt.startsWith('audio/') ||
    lowerCt.startsWith('image/') ||
    lowerCt === 'application/octet-stream';

  try {
    let bytes: Uint8Array;
    const MAX_BYTES = 65_536;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < MAX_BYTES) {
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
        // Ignora erro de cancelamento
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      bytes = buf.slice(0, MAX_BYTES);
    }

    if (bytes.byteLength === 0) {
      return { firstLine: null, manifestText: null };
    }

    // Se contém NUL byte ou sync MPEG-TS sem #EXTM3U, trata como binário
    if (isLikelyBinary && bytes[0] !== 0x23) {
      return {
        firstLine: `(binário: ${contentType || 'application/octet-stream'})`,
        manifestText: null,
      };
    }

    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (decoded.includes('\u0000')) {
      return {
        firstLine: `(binário: ${contentType || 'application/octet-stream'})`,
        manifestText: null,
      };
    }

    const firstLine = decoded
      .split(/\r?\n/)
      .map((line) => line.replace(/^\uFEFF/, '').trim())
      .find((line) => line.length > 0);

    const normalizedTrimmed = decoded.replace(/^\uFEFF/, '').trimStart();
    const manifestText = normalizedTrimmed.startsWith('#EXTM3U') ? decoded : null;

    if (!firstLine) return { firstLine: null, manifestText };
    return {
      firstLine: firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine,
      manifestText,
    };
  } catch {
    return { firstLine: null, manifestText: null };
  }
}

async function readTextSnippetSafely(
  response: Response,
  contentType: string | null,
  maxBytes = 32_768
): Promise<string | null> {
  const lowerCt = (contentType ?? '').toLowerCase();
  const isLikelyBinary =
    lowerCt.startsWith('video/') ||
    lowerCt.startsWith('audio/') ||
    lowerCt.startsWith('image/') ||
    lowerCt === 'application/octet-stream';

  if (isLikelyBinary) {
    if (response.body) {
      try {
        await response.body.cancel();
      } catch {
        // ignore
      }
    }
    return null;
  }

  try {
    let bytes: Uint8Array;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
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
        // Ignora erro de cancelamento
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      bytes = buf.slice(0, maxBytes);
    }

    if (bytes.byteLength === 0) return null;
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function parseHeaderContentLength(response: Response): number | null {
  const contentRange = response.headers.get('content-range');
  if (contentRange) {
    const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim());
    if (match) {
      const total = Number(match[1]);
      if (Number.isFinite(total) && total >= 0) {
        return total;
      }
    }
  }
  const rawLength = response.headers.get('content-length');
  if (rawLength && /^\d+$/.test(rawLength.trim())) {
    const parsed = Number(rawLength.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return null;
}

const DIAGNOSTIC_BODY_SNIPPET_BYTES = 120;

const SENSITIVE_QUERY_KEY_REGEX =
  /^(?:cv\d*|sig|signature|token|lsig|h|x-amz-signature|x-amz-security-token|x-amz-credential)$/i;

export function redactDiagnosticUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return '';
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = beforeHash.indexOf('?');
  if (queryIdx < 0) return beforeHash;
  const base = beforeHash.slice(0, queryIdx);
  const rawQuery = beforeHash.slice(queryIdx + 1);
  if (!rawQuery) return `${base}?`;

  const redactedPairs = rawQuery.split('&').map((pair) => {
    if (!pair) return pair;
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) return pair;
    const rawKey = pair.slice(0, eqIdx);
    if (SENSITIVE_QUERY_KEY_REGEX.test(rawKey)) {
      return `${rawKey}=[REDACTED]`;
    }
    return pair;
  });

  return `${base}?${redactedPairs.join('&')}`;
}

async function readFirstBytesSafely(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const remaining = maxBytes - total;
          const slice =
            value.byteLength > remaining ? value.slice(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // Ignora erro de cancelamento
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    }
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.slice(0, maxBytes);
  } catch {
    return new Uint8Array(0);
  }
}

function decodeBodySnippet120(
  bytes: Uint8Array,
  contentType: string | null
): string | null {
  if (bytes.byteLength === 0) return null;
  const slice = bytes.slice(0, DIAGNOSTIC_BODY_SNIPPET_BYTES);
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  if (decoded.trimStart().toLowerCase().startsWith('connected')) {
    return decoded;
  }
  const hasBinaryNul = slice.some((b) => b === 0x00);
  const lowerCt = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const isLikelyBinary =
    lowerCt.startsWith('video/') ||
    lowerCt.startsWith('audio/') ||
    lowerCt.startsWith('image/') ||
    lowerCt === 'application/octet-stream';
  if (hasBinaryNul && isLikelyBinary) {
    return `(binário: ${contentType || 'application/octet-stream'}, ${slice.byteLength}B capturados)`;
  }
  if (hasBinaryNul) {
    return `(binário: ${slice.byteLength}B capturados)`;
  }
  return decoded;
}

function isAntiHotlinkLocationStub(location: string | null): boolean {
  if (!location || !location.trim()) return false;
  const trimmed = location.trim();
  if (/hotlink|denied|block|forbidden|stub|nohotlink|anti[-_]?hotlink/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed, 'https://stub.invalid');
    const lowerPath = parsed.pathname.toLowerCase();
    if (/\.(jpg|jpeg|png|gif|webp|html|htm|txt)$/i.test(lowerPath)) {
      return true;
    }
    if (lowerPath && !lowerPath.endsWith('/remote_control.php')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function classifyKvsRemoteControlResponse(attempt: {
  status: number | null;
  bodySnippet: string | null;
  kvsErrno: string | null;
  location: string | null;
  contentType: string | null;
  contentLength: string | null;
  error?: string | null;
}): { code: KvsDiagnosticCode; evidence: string } {
  const { status, bodySnippet, kvsErrno, location, contentType, contentLength, error } = attempt;

  if (status === null) {
    return {
      code: 'inconclusivo',
      evidence: error
        ? `Falha de rede/requisição sem status HTTP (${error}).`
        : 'Sem status HTTP na resposta.',
    };
  }

  const trimmedBody = (bodySnippet ?? '').replace(/^\uFEFF/, '').trimStart();
  if (trimmedBody.toLowerCase().startsWith('connected')) {
    return {
      code: 'url_sem_file',
      evidence: `Corpo começa com "connected" (HTTP ${status}): endpoint sem parâmetro file válido.`,
    };
  }

  const mapErrno = (
    errno: string,
    sourceLabel: string
  ): { code: KvsDiagnosticCode; evidence: string } | null => {
    if (errno === '3') {
      return {
        code: 'expirado',
        evidence: `${sourceLabel} errno 3 (janela de tempo expirada no CDN).`,
      };
    }
    if (errno === '4') {
      return {
        code: 'assinatura_cv2',
        evidence: `${sourceLabel} errno 4 (assinatura inválida cv2; verificar também distinção de IP se aplicável ao modo B64).`,
      };
    }
    if (errno === '5') {
      return {
        code: 'referer',
        evidence: `${sourceLabel} errno 5 (Referer não autorizado com cv3 presente).`,
      };
    }
    if (errno === '6') {
      return {
        code: 'assinatura_cv4',
        evidence: `${sourceLabel} errno 6 (assinatura cv4 ausente ou inválida).`,
      };
    }
    return null;
  };

  const normalizedErrnoHeader = kvsErrno?.trim() ?? '';
  if (normalizedErrnoHeader) {
    const headerMatch = mapErrno(normalizedErrnoHeader, 'Header KVS-Errno:');
    if (headerMatch) return headerMatch;
  }

  const bodyErrnoMatch = /\berrno\s*[:=]?\s*([3456])\b/i.exec(trimmedBody);
  if (bodyErrnoMatch?.[1]) {
    const bodyMatch = mapErrno(bodyErrnoMatch[1], 'Corpo da resposta indica');
    if (bodyMatch) return bodyMatch;
  }

  if (status === 403 && Boolean(location && location.trim().length > 0)) {
    const stubHint = isAntiHotlinkLocationStub(location) ? ' de stub anti-hotlink' : '';
    return {
      code: 'anti_hotlink',
      evidence: `HTTP 403 com header Location${stubHint} (${location}).`,
    };
  }

  if (status === 404) {
    return {
      code: 'no_errado_ou_arquivo_ausente',
      evidence: 'HTTP 404 (nó errado ou arquivo ausente na origem).',
    };
  }

  const mime = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const looksLikeNonMediaBody =
    /^<(?:!doctype|html|head|body|script|xml)/i.test(trimmedBody) ||
    /^access denied/i.test(trimmedBody) ||
    /^\{\s*"(?:error|message)"/i.test(trimmedBody);
  if (
    status === 200 &&
    (mime === 'video/mp4' || mime === 'application/octet-stream') &&
    !looksLikeNonMediaBody
  ) {
    return {
      code: 'ok',
      evidence: `HTTP 200 com Content-Type ${mime} (ausência de CORS não impede <video src>).`,
    };
  }

  return {
    code: 'inconclusivo',
    evidence: `HTTP ${status} sem evidência conclusiva (KVS-Errno: ${kvsErrno ?? 'ausente'}, Location: ${location ?? 'ausente'}, Content-Type: ${contentType ?? 'ausente'}, Content-Length: ${contentLength ?? 'ausente'}).`,
  };
}

function normalizeRemoteControlHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '');
}

function pickKvsRequestReport(
  role: RemoteControlRequestReport['role'],
  attempt: InternalAttemptResult
): RemoteControlRequestReport {
  const { diagnostic } = attempt;
  const classified = classifyKvsRemoteControlResponse({
    status: diagnostic.status,
    bodySnippet: diagnostic.bodySnippet ?? null,
    kvsErrno: diagnostic.kvsErrno ?? null,
    location: diagnostic.location ?? null,
    contentType: diagnostic.contentType,
    contentLength: diagnostic.contentLengthHeader ?? null,
    error: diagnostic.error,
  });

  return {
    role,
    redactedUrl: diagnostic.redactedUrl ?? '',
    status: diagnostic.status,
    bodySnippet: diagnostic.bodySnippet ?? null,
    kvsErrno: diagnostic.kvsErrno ?? null,
    location: diagnostic.location ?? null,
    contentType: diagnostic.contentType,
    contentLength: diagnostic.contentLengthHeader ?? null,
    sentReferer: diagnostic.sentReferer,
    classification: classified.code,
    evidence: classified.evidence,
    error: diagnostic.error,
  };
}

function pickPrimaryKvsClassification(
  noHeadersReq: RemoteControlRequestReport,
  withHeadersReq: RemoteControlRequestReport | null
): { code: KvsDiagnosticCode; evidence: string } {
  const candidates = withHeadersReq ? [withHeadersReq, noHeadersReq] : [noHeadersReq];
  const okHit = candidates.find((c) => c.classification === 'ok');
  if (okHit) return { code: okHit.classification, evidence: okHit.evidence };

  const concreteHit = candidates.find((c) => c.classification !== 'inconclusivo');
  if (concreteHit) {
    return { code: concreteHit.classification, evidence: concreteHit.evidence };
  }

  return {
    code: 'inconclusivo',
    evidence: noHeadersReq.evidence,
  };
}

async function runSingleAttempt(
  url: string,
  headers: Record<string, string>,
  sentReferer: string | null,
  fetchWithRedirects: typeof safeFetchWithRedirects,
  options: { captureRaw120?: boolean } = {}
): Promise<InternalAttemptResult> {
  const redactedUrl = redactDiagnosticUrl(url);
  try {
    const { response, finalUrl } = await fetchWithRedirects(url, {
      headers,
      timeoutMs: 12000,
    });
    const acao = response.headers.get('access-control-allow-origin');
    const contentType = response.headers.get('content-type');
    const contentLengthHeader = response.headers.get('content-length');
    const contentLength = parseHeaderContentLength(response);
    const kvsErrno = response.headers.get('kvs-errno');
    const location = response.headers.get('location');
    const cspHeader = response.headers.get('content-security-policy');
    const xFrameOptions = response.headers.get('x-frame-options');
    let firstLine: string | null = null;
    let bodySnippet: string | null = null;
    let manifestText: string | null = null;
    let cloudflareBlocked = false;

    if (options.captureRaw120) {
      const bytes = await readFirstBytesSafely(response, DIAGNOSTIC_BODY_SNIPPET_BYTES);
      bodySnippet = decodeBodySnippet120(bytes, contentType);
      if (bodySnippet) {
        const line = bodySnippet
          .split(/\r?\n/)
          .map((l) => l.replace(/^\uFEFF/, '').trim())
          .find((l) => l.length > 0);
        firstLine = line ?? null;
      }
      if (response.status !== 200 && bodySnippet && isCloudflareBlockedBody(bodySnippet)) {
        cloudflareBlocked = true;
      }
    } else if (response.status === 200) {
      const inspected = await read200InspectionSafely(response, contentType);
      firstLine = inspected.firstLine;
      bodySnippet = inspected.firstLine
        ? inspected.firstLine.slice(0, DIAGNOSTIC_BODY_SNIPPET_BYTES)
        : null;
      manifestText = inspected.manifestText;
    } else {
      const errSnippet = await readTextSnippetSafely(response, contentType);
      if (errSnippet) {
        bodySnippet = errSnippet.slice(0, DIAGNOSTIC_BODY_SNIPPET_BYTES);
        if (isCloudflareBlockedBody(errSnippet)) {
          cloudflareBlocked = true;
        }
      }
    }

    const kvsResult = options.captureRaw120
      ? classifyKvsRemoteControlResponse({
          status: response.status,
          bodySnippet,
          kvsErrno,
          location,
          contentType,
          contentLength: contentLengthHeader,
          error: null,
        })
      : null;

    return {
      diagnostic: {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        accessControlAllowOrigin: acao,
        hasAcao: Boolean(acao && acao.trim().length > 0),
        firstLine,
        bodySnippet,
        kvsErrno,
        location,
        contentType,
        contentLength,
        contentLengthHeader,
        sentReferer,
        error: null,
        redactedUrl,
        ...(kvsResult
          ? {
              kvsClassification: kvsResult.code,
              kvsEvidence: kvsResult.evidence,
            }
          : {}),
      },
      cspHeader,
      xFrameOptions,
      cloudflareBlocked,
      finalUrl,
      manifestText,
    };
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : 'Falha de rede ao consultar origem.';
    return {
      diagnostic: {
        status: null,
        ok: false,
        accessControlAllowOrigin: null,
        hasAcao: false,
        firstLine: null,
        bodySnippet: null,
        kvsErrno: null,
        location: null,
        contentType: null,
        contentLength: null,
        contentLengthHeader: null,
        sentReferer,
        error: errorMessage,
        redactedUrl,
        ...(options.captureRaw120
          ? {
              kvsClassification: 'inconclusivo' as const,
              kvsEvidence: `Falha de rede/requisição sem status HTTP (${errorMessage}).`,
            }
          : {}),
      },
      cspHeader: null,
      xFrameOptions: null,
      cloudflareBlocked: false,
      finalUrl: null,
      manifestText: null,
    };
  }
}

function isVideoContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mime.startsWith('video/');
}

function isHtmlContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mime === 'text/html' || mime === 'application/xhtml+xml';
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isMirrorSizeBelowThreshold(
  mirrorContentLength: number | null | undefined,
  originalContentLength: number | null | undefined
): boolean {
  if (
    typeof originalContentLength !== 'number' ||
    !Number.isFinite(originalContentLength) ||
    originalContentLength <= 0
  ) {
    return false;
  }
  if (
    typeof mirrorContentLength !== 'number' ||
    !Number.isFinite(mirrorContentLength) ||
    mirrorContentLength < 0
  ) {
    return true;
  }
  return mirrorContentLength < originalContentLength * MIN_MIRROR_SIZE_RATIO;
}

function applyMirrorIntegrityCheck(
  report: SourceTestReport,
  originalContentLength: number | null | undefined
): SourceTestReport {
  if (report.verdict === 'bloqueado') {
    return report;
  }
  if (
    typeof originalContentLength !== 'number' ||
    !Number.isFinite(originalContentLength) ||
    originalContentLength <= 0
  ) {
    return report;
  }

  const mirrorSize =
    report.withHeaders.contentLength ?? report.noHeaders.contentLength ?? null;
  if (!isMirrorSizeBelowThreshold(mirrorSize, originalContentLength)) {
    return report;
  }

  const reason =
    mirrorSize === null
      ? `Espelho reprovado: não informou content-length para validar mínimo de 90% de ${formatMegabytes(originalContentLength)} originais.`
      : `Espelho incompleto: ${formatMegabytes(mirrorSize)} vs ${formatMegabytes(originalContentLength)} originais (abaixo de 90%).`;

  return {
    ...report,
    verdict: 'bloqueado',
    verdictLabel: 'bloqueado',
    verdictReason: reason,
  };
}

async function probeOriginalContentLength(
  rawUrl: string,
  fetchWithRedirects: typeof safeFetchWithRedirects
): Promise<number | null> {
  let effective = rawUrl.trim();
  if (!effective) return null;
  try {
    const resolved = await resolveVideoInputUrl(effective);
    effective = resolved.finalUrl;
  } catch {
    // Segue com URL informada se resolução falhar
  }
  const urlCheck = validateHttpUrl(effective, MAX_VIDEO_SOURCE_URL_LENGTH);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    return null;
  }
  try {
    const parsed = new URL(urlCheck.normalizedUrl);
    const headers: Record<string, string> = {
      'User-Agent': BROWSER_UA,
      Accept: '*/*',
      Range: 'bytes=0-0',
    };
    const referer = resolveUpstreamReferer(parsed);
    if (referer && !parsed.hostname.toLowerCase().endsWith('.r2.cloudflarestorage.com')) {
      headers['Referer'] = referer;
    }
    const { response } = await fetchWithRedirects(parsed.toString(), {
      headers,
      timeoutMs: 12000,
    });
    const length = response.ok ? parseHeaderContentLength(response) : null;
    try {
      await response.body?.cancel();
    } catch {
      // Ignora erro ao descartar corpo da sonda
    }
    return length;
  } catch {
    return null;
  }
}

export function classifySourceDiagnostic(
  detectedKind: ExplicitSourceKind,
  noHeaders: SourceAttemptDiagnostic,
  withHeaders: SourceAttemptDiagnostic,
  targetOrigin: string,
  embedDiagnostic?: EmbedHostDiagnostic,
  cloudflareServerBlocked = false
): {
  verdict: SourceTestVerdict;
  verdictLabel: 'direto ok' | 'proxy necessário' | 'bloqueado' | 'inconclusivo';
  verdictReason: string;
} {
  if (detectedKind === 'iframe') {
    if (embedDiagnostic?.hostCategory === 'proxied') {
      const directStatusText =
        embedDiagnostic.directStatus !== null ? `HTTP ${embedDiagnostic.directStatus}` : 'erro';
      const faText = embedDiagnostic.hasFrameAncestors
        ? `frame-ancestors presente (${embedDiagnostic.frameAncestorsValue})`
        : 'frame-ancestors ausente';
      const attemptSequence = formatEmbedAttemptSequence(embedDiagnostic.redirectChain);
      if (embedDiagnostic.embedProxyOk) {
        const strategyText =
          embedDiagnostic.successfulStrategy === 'chrome_ua_no_referer'
            ? 'UA Chrome sem Referer (fallback após 403)'
            : 'UA Chrome + Referer';
        return {
          verdict: 'proxy_necessario',
          verdictLabel: 'proxy necessário',
          verdictReason: `Host exige /api/embed (fetch direto: ${directStatusText}; ${faText}; /api/embed: HTTP ${embedDiagnostic.embedProxyStatus} via ${strategyText}; tentativas: ${attemptSequence}).`,
        };
      }
      if (
        cloudflareServerBlocked ||
        embedDiagnostic.embedProxyError === CLOUDFLARE_SERVER_BLOCK_MESSAGE
      ) {
        return {
          verdict: 'bloqueado',
          verdictLabel: 'bloqueado',
          verdictReason: CLOUDFLARE_SERVER_BLOCK_MESSAGE,
        };
      }
      const errorDetail =
        embedDiagnostic.embedProxyError ?? `HTTP ${embedDiagnostic.embedProxyStatus ?? 'erro'}`;
      const includesSequence =
        embedDiagnostic.redirectChain.length > 0 && errorDetail.includes(attemptSequence);
      const sequenceSuffix =
        embedDiagnostic.redirectChain.length > 0 && !includesSequence
          ? `; tentativas: ${attemptSequence}`
          : '';
      return {
        verdict: 'bloqueado',
        verdictLabel: 'bloqueado',
        verdictReason: `Host exige /api/embed, mas /api/embed falhou (${errorDetail}${sequenceSuffix}). Fetch direto: ${directStatusText}; ${faText}.`,
      };
    }

    if (withHeaders.ok || noHeaders.ok) {
      return {
        verdict: 'direto_ok',
        verdictLabel: 'direto ok',
        verdictReason:
          embedDiagnostic?.hostCategory === 'direct'
            ? 'Host em EMBED_DIRECT_HOSTS reproduz em iframe direto (sem /api/embed) e respondeu 2xx.'
            : 'Fonte iframe não depende de CORS/proxy e respondeu 2xx.',
      };
    }
    if (cloudflareServerBlocked) {
      return {
        verdict: 'direto_ok',
        verdictLabel: 'direto ok',
        verdictReason: CLOUDFLARE_SERVER_BLOCK_MESSAGE,
      };
    }
    return {
      verdict: 'bloqueado',
      verdictLabel: 'bloqueado',
      verdictReason: `Página do player respondeu HTTP ${withHeaders.status ?? noHeaders.status ?? 'erro'}.`,
    };
  }

  const withHeadersIsHtml = withHeaders.status === 200 && isHtmlContentType(withHeaders.contentType);
  const noHeadersIsHtml = noHeaders.status === 200 && isHtmlContentType(noHeaders.contentType);
  if (withHeadersIsHtml || (!withHeaders.ok && noHeadersIsHtml)) {
    return {
      verdict: 'bloqueado',
      verdictLabel: 'bloqueado',
      verdictReason:
        'Origem respondeu HTTP 200 com Content-Type text/html em vez de vídeo ou stream válido.',
    };
  }

  if (noHeaders.status === 200 && isVideoContentType(noHeaders.contentType)) {
    return {
      verdict: 'direto_ok',
      verdictLabel: 'direto ok',
      verdictReason:
        'Origem respondeu HTTP 200 com Content-Type de vídeo; reprodução direta compatível com <video>.',
    };
  }

  if (withHeaders.ok) {
    const requiredProviderReferer =
      Boolean(withHeaders.sentReferer) &&
      !withHeaders.sentReferer!.startsWith(targetOrigin) &&
      !noHeaders.ok;

    if (withHeaders.status === 200 && isVideoContentType(withHeaders.contentType) && !requiredProviderReferer) {
      return {
        verdict: 'direto_ok',
        verdictLabel: 'direto ok',
        verdictReason:
          'Origem respondeu HTTP 200 com Content-Type de vídeo; reprodução direta compatível com <video>.',
      };
    }

    const acaoAllowsBrowser =
      withHeaders.hasAcao &&
      (withHeaders.accessControlAllowOrigin?.trim() === '*' ||
        withHeaders.accessControlAllowOrigin?.includes('vercel.app') === true);

    if (acaoAllowsBrowser && !requiredProviderReferer && (noHeaders.ok || !withHeaders.sentReferer)) {
      return {
        verdict: 'direto_ok',
        verdictLabel: 'direto ok',
        verdictReason: 'Origem respondeu 2xx com Access-Control-Allow-Origin e sem exigir Referer de terceiros.',
      };
    }

    if (!withHeaders.hasAcao) {
      return {
        verdict: 'proxy_necessario',
        verdictLabel: 'proxy necessário',
        verdictReason: noHeaders.ok
          ? 'Origem respondeu 2xx sem Referer, mas sem Access-Control-Allow-Origin (navegador bloqueia por CORS).'
          : 'Origem respondeu 2xx com UA/Referer do proxy, mas sem Access-Control-Allow-Origin.',
      };
    }

    return {
      verdict: 'proxy_necessario',
      verdictLabel: 'proxy necessário',
      verdictReason: 'Origem exige cabeçalhos do proxy (ex.: Referer do provedor) para responder 2xx.',
    };
  }

  if (noHeaders.ok && noHeaders.hasAcao) {
    return {
      verdict: 'direto_ok',
      verdictLabel: 'direto ok',
      verdictReason: 'Origem respondeu 2xx com Access-Control-Allow-Origin na requisição direta.',
    };
  }

  const statusCode = withHeaders.status ?? noHeaders.status ?? null;
  let targetHost = '';
  try {
    targetHost = new URL(targetOrigin).hostname;
  } catch {
    targetHost = '';
  }
  if (
    targetHost &&
    isLatencywriterUplinkHost(targetHost) &&
    (statusCode === 401 || statusCode === 403)
  ) {
    return {
      verdict: 'bloqueado',
      verdictLabel: 'bloqueado',
      verdictReason: `Origem latencywriter-uplink.com retornou HTTP ${statusCode} para o IP do servidor (URL assinada vinculada a i=/asn= do cliente); a reprodução direta no navegador é usada por padrão.`,
    };
  }

  return {
    verdict: 'bloqueado',
    verdictLabel: 'bloqueado',
    verdictReason: withHeaders.error
      ? withHeaders.error
      : `Origem retornou HTTP ${withHeaders.status ?? noHeaders.status ?? 'desconhecido'} mesmo com User-Agent/Referer do mapa.`,
  };
}

async function detectExpirableHlsSource(params: {
  detectedKind: ExplicitSourceKind;
  targetUrl: string;
  withHeadersRes: InternalAttemptResult;
  noHeadersRes: InternalAttemptResult;
  fetchWithRedirects: typeof safeFetchWithRedirects;
}): Promise<{ isExpirable: boolean; expirableReason: string | null }> {
  const r2Candidate =
    (isR2StorageUrl(params.withHeadersRes.finalUrl ?? '') ? params.withHeadersRes.finalUrl : null) ??
    (isR2StorageUrl(params.noHeadersRes.finalUrl ?? '') ? params.noHeadersRes.finalUrl : null) ??
    (isR2StorageUrl(params.targetUrl) ? params.targetUrl : null);

  if (r2Candidate) {
    const r2Info = inspectR2SourceUrl(r2Candidate);
    return {
      isExpirable: true,
      expirableReason: r2Info.warningMessage,
    };
  }

  const googleVideoCandidate =
    (isGoogleVideoUrl(params.withHeadersRes.finalUrl ?? '') ? params.withHeadersRes.finalUrl : null) ??
    (isGoogleVideoUrl(params.noHeadersRes.finalUrl ?? '') ? params.noHeadersRes.finalUrl : null) ??
    (isGoogleVideoUrl(params.targetUrl) ? params.targetUrl : null);

  if (googleVideoCandidate) {
    const gvInfo = inspectGoogleVideoSourceUrl(googleVideoCandidate);
    return {
      isExpirable: true,
      expirableReason: gvInfo.warningMessage,
    };
  }

  const manifestText = params.withHeadersRes.manifestText ?? params.noHeadersRes.manifestText;
  const manifestBaseUrl =
    (params.withHeadersRes.manifestText ? params.withHeadersRes.finalUrl : params.noHeadersRes.finalUrl) ??
    params.targetUrl;

  const isHls = params.detectedKind === 'hls' || Boolean(manifestText);
  if (!isHls) {
    return { isExpirable: false, expirableReason: null };
  }

  const matchedTokens: string[] = [];
  const collectTokenMatches = (text: string | null | undefined) => {
    if (!text) return;
    for (const label of describeExpirableHlsTokens(text)) {
      if (!matchedTokens.includes(label)) {
        matchedTokens.push(label);
      }
    }
  };

  if (
    hasExpirableHlsTokens(params.targetUrl) ||
    hasExpirableHlsTokens(params.withHeadersRes.finalUrl ?? '') ||
    hasExpirableHlsTokens(params.noHeadersRes.finalUrl ?? '')
  ) {
    collectTokenMatches(params.targetUrl);
    collectTokenMatches(params.withHeadersRes.finalUrl);
    collectTokenMatches(params.noHeadersRes.finalUrl);
  }

  if (manifestText && hasExpirableHlsTokens(manifestText)) {
    collectTokenMatches(manifestText);
  }

  if (matchedTokens.length === 0 && manifestText) {
    const variantUrls = extractHlsVariantUrls(manifestText, manifestBaseUrl);
    if (variantUrls.length > 0) {
      const firstVariantUrl = variantUrls[0];
      if (hasExpirableHlsTokens(firstVariantUrl)) {
        collectTokenMatches(firstVariantUrl);
      } else {
        try {
          const parsedVar = new URL(firstVariantUrl);
          const varHeaders: Record<string, string> = {
            'User-Agent': BROWSER_UA,
            Accept: '*/*',
          };
          const varReferer = resolveUpstreamReferer(parsedVar);
          if (varReferer) {
            varHeaders['Referer'] = varReferer;
          }
          const varAttempt = await runSingleAttempt(
            firstVariantUrl,
            varHeaders,
            varReferer || null,
            params.fetchWithRedirects
          );
          if (
            hasExpirableHlsTokens(varAttempt.finalUrl ?? '') ||
            hasExpirableHlsTokens(varAttempt.manifestText ?? '')
          ) {
            collectTokenMatches(varAttempt.finalUrl);
            collectTokenMatches(varAttempt.manifestText);
          }
        } catch {
          // Sonda auxiliar de variante não deve interromper o diagnóstico principal
        }
      }
    }
  }

  if (matchedTokens.length === 0) {
    return { isExpirable: false, expirableReason: null };
  }

  return {
    isExpirable: true,
    expirableReason: `Fonte HLS expirável (${matchedTokens.join(', ')}): pode parar de reproduzir após o vencimento do link.`,
  };
}

export async function diagnoseVideoSource(
  input: SourceTestInput,
  deps: SourceDiagnosticsDeps = {}
): Promise<SourceTestReport> {
  const fetchWithRedirects = deps.fetchWithRedirects ?? safeFetchWithRedirects;
  const label = input.label?.trim() || `Player ${input.slot}`;
  logRemoteControlAuditStage('7_diagnose_input', input.url, input.kind ?? null);
  const parsedPipe = parseSourceUrlWithPipes(input.url);
  let effectiveUrl = parsedPipe.cleanUrl || input.url;
  if (!parsedPipe.invalidHeadersError) {
    try {
      const resolved = await resolveVideoInputUrl(effectiveUrl);
      effectiveUrl = resolved.finalUrl;
    } catch {
      // let validateVideoSourceUrl handle error if resolution fails
    }
  }
  const urlCheck = parsedPipe.invalidHeadersError
    ? validateVideoSourceUrl(input.url, MAX_VIDEO_SOURCE_URL_LENGTH)
    : validateHttpUrl(effectiveUrl, MAX_VIDEO_SOURCE_URL_LENGTH);
  const detectedKind = detectSourceKind(effectiveUrl, input.kind);

  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    const invalidAttempt: SourceAttemptDiagnostic = {
      status: null,
      ok: false,
      accessControlAllowOrigin: null,
      hasAcao: false,
      firstLine: null,
      contentType: null,
      sentReferer: null,
      error: urlCheck.error ?? 'URL inválida.',
    };
    return {
      slot: input.slot,
      label,
      url: input.url.trim(),
      detectedKind,
      noHeaders: invalidAttempt,
      withHeaders: invalidAttempt,
      verdict: 'bloqueado',
      verdictLabel: 'bloqueado',
      verdictReason: urlCheck.error ?? 'URL inválida.',
    };
  }

  const rawTargetUrl = urlCheck.normalizedUrl;
  logRemoteControlAuditStage('8_diagnose_target', rawTargetUrl, detectedKind);
  const targetUrl = new URL(rawTargetUrl);
  const effectiveCustomReferer = parsedPipe.customReferer ?? input.sourceReferer ?? null;
  const effectiveCustomOrigin = parsedPipe.customOrigin ?? null;
  const effectiveCustomUserAgent = parsedPipe.customUserAgent ?? null;

  if (isRemoteControlEndpointUrl(rawTargetUrl)) {
    const cdnHost = normalizeRemoteControlHostname(targetUrl.hostname);
    const cv3Raw = extractRawQueryParam(rawTargetUrl, 'cv3');
    const hasCv3 = cv3Raw !== null && cv3Raw.trim().length > 0;

    let originRefererFromMap: string | null = null;
    if (hasCv3) {
      const candidates = [
        effectiveCustomReferer,
        resolveUpstreamReferer(targetUrl),
      ];
      for (const candidate of candidates) {
        if (!candidate || !candidate.trim()) continue;
        const check = validateHttpUrl(candidate);
        if (!check.valid || !check.normalizedUrl) continue;
        try {
          const refHost = normalizeRemoteControlHostname(new URL(check.normalizedUrl).hostname);
          if (refHost && refHost !== cdnHost) {
            originRefererFromMap = check.normalizedUrl;
            break;
          }
        } catch {
          // ignore invalid candidate
        }
      }
    }

    const refererStrategy: RemoteControlDiagnosticReport['refererStrategy'] = !hasCv3
      ? 'absent_no_variation'
      : originRefererFromMap
        ? 'cv3_origin_from_map'
        : 'cv3_no_origin_configured';

    const noHeadersRes = await runSingleAttempt(
      rawTargetUrl,
      {},
      null,
      fetchWithRedirects,
      { captureRaw120: true }
    );

    const mediaHeaders: Record<string, string> = {
      'User-Agent': effectiveCustomUserAgent || BROWSER_UA,
      Accept: '*/*',
    };
    if (originRefererFromMap) {
      mediaHeaders['Referer'] = originRefererFromMap;
    }
    if (effectiveCustomOrigin) {
      mediaHeaders['Origin'] = effectiveCustomOrigin;
    }

    const withHeadersRes = await runSingleAttempt(
      rawTargetUrl,
      mediaHeaders,
      originRefererFromMap,
      fetchWithRedirects,
      { captureRaw120: true }
    );

    const endpointBase = `${targetUrl.origin}${targetUrl.pathname}`;
    const versionUrl = `${endpointBase}?action=version`;
    const timeUrl = `${endpointBase}?action=time`;

    const versionRes = await runSingleAttempt(
      versionUrl,
      { 'User-Agent': effectiveCustomUserAgent || BROWSER_UA, Accept: '*/*' },
      null,
      fetchWithRedirects,
      { captureRaw120: true }
    );
    const timeRes = await runSingleAttempt(
      timeUrl,
      { 'User-Agent': effectiveCustomUserAgent || BROWSER_UA, Accept: '*/*' },
      null,
      fetchWithRedirects,
      { captureRaw120: true }
    );

    const versionBodyTrimmed = (versionRes.diagnostic.bodySnippet ?? '').trim();
    const versionMatchesExpected =
      versionRes.diagnostic.status === 200 && versionBodyTrimmed === '5.3.0';
    const versionNote = versionMatchesExpected
      ? 'action=version respondeu HTTP 200 com "5.3.0" (confirma resposta do endpoint público pelo caminho testado, sem comprovar acesso às rotas de mídia).'
      : `action=version retornou HTTP ${versionRes.diagnostic.status ?? 'erro'} (corpo: ${versionBodyTrimmed || 'vazio'}).`;

    const timeBodyTrimmed = (timeRes.diagnostic.bodySnippet ?? '').trim();
    const cdnEpochSeconds =
      timeRes.diagnostic.status === 200 && /^\d{9,12}$/.test(timeBodyTrimmed)
        ? Number(timeBodyTrimmed)
        : null;
    const rawUrlTime = extractRawQueryParam(rawTargetUrl, 'time');
    const urlTimeSeconds =
      rawUrlTime !== null && /^\d{9,12}$/.test(rawUrlTime.trim())
        ? Number(rawUrlTime.trim())
        : null;

    const clock: RemoteControlClockReport =
      cdnEpochSeconds !== null && urlTimeSeconds !== null
        ? {
            status: 'ok',
            cdnEpochSeconds,
            urlTimeSeconds,
            diffSeconds: cdnEpochSeconds - urlTimeSeconds,
            note: `Diferença calculada pelo relógio do CDN: ${cdnEpochSeconds - urlTimeSeconds}s (CDN=${cdnEpochSeconds}, time=${urlTimeSeconds}).`,
          }
        : {
            status: 'inconclusivo',
            cdnEpochSeconds,
            urlTimeSeconds,
            diffSeconds: null,
            note:
              cdnEpochSeconds === null
                ? 'action=time não retornou um epoch válido; comparação inconclusiva (relógio local não utilizado).'
                : 'Parâmetro time da URL ausente ou inválido; comparação inconclusiva.',
          };

    const noHeadersReq = pickKvsRequestReport('media_no_headers', noHeadersRes);
    const withHeadersReq = pickKvsRequestReport('media_with_headers', withHeadersRes);
    const versionReq = pickKvsRequestReport('version', versionRes);
    const timeReq = pickKvsRequestReport('time', timeRes);

    const primary = pickPrimaryKvsClassification(noHeadersReq, withHeadersReq);

    if (clock.status === 'ok' && clock.diffSeconds !== null && clock.diffSeconds >= 0) {
      if (primary.code === 'expirado') {
        calibrateRemoteControlTtlOnErrno3(cdnHost, clock.diffSeconds);
      } else if (primary.code === 'ok') {
        const winningMediaReq =
          withHeadersReq.classification === 'ok' ? withHeadersReq : noHeadersReq;
        calibrateRemoteControlTtlOnValidMedia200(cdnHost, clock.diffSeconds, {
          contentType: winningMediaReq.contentType,
          bodySnippet: winningMediaReq.bodySnippet,
          url: rawTargetUrl,
        });
      }
    }

    const verdictMap: Record<
      KvsDiagnosticCode,
      { verdict: SourceTestVerdict; label: SourceTestReport['verdictLabel'] }
    > = {
      ok: { verdict: 'direto_ok', label: 'direto ok' },
      url_sem_file: { verdict: 'incompleto', label: 'incompleto' },
      assinatura_cv4: { verdict: 'incompleto', label: 'incompleto' },
      expirado: { verdict: 'expirado', label: 'expirado' },
      assinatura_cv2: { verdict: 'assinatura_invalida', label: 'assinatura inválida' },
      referer: { verdict: 'bloqueado_referer', label: 'bloqueado_referer' },
      anti_hotlink: { verdict: 'bloqueado_hotlink', label: 'bloqueado_hotlink' },
      no_errado_ou_arquivo_ausente: { verdict: 'nao_encontrado', label: 'nao_encontrado' },
      inconclusivo: { verdict: 'inconclusivo', label: 'inconclusivo' },
    };
    const mappedVerdict = verdictMap[primary.code];
    const verdict: SourceTestVerdict = mappedVerdict.verdict;
    const verdictLabel: SourceTestReport['verdictLabel'] = mappedVerdict.label;

    const remoteControlDiagnostic: RemoteControlDiagnosticReport = {
      classification: primary.code,
      evidence: primary.evidence,
      hasCv3,
      refererStrategy,
      versionCheck: {
        matchesExpected: versionMatchesExpected,
        note: versionNote,
      },
      clock,
      requests: [noHeadersReq, withHeadersReq, versionReq, timeReq],
    };

    return {
      slot: input.slot,
      label,
      url: redactDiagnosticUrl(rawTargetUrl),
      detectedKind,
      noHeaders: noHeadersRes.diagnostic,
      withHeaders: withHeadersRes.diagnostic,
      verdict,
      verdictLabel,
      verdictReason: `[${primary.code}] ${primary.evidence}`,
      isExpirable: true,
      expirableReason: 'URL remote_control.php assinada; expiração depende do relógio e TTL do CDN.',
      remoteControlDiagnostic,
    };
  }

  const refererCandidates = resolveUpstreamRefererCandidates(
    targetUrl,
    undefined,
    undefined,
    effectiveCustomReferer
  );

  const noHeadersRes = await runSingleAttempt(
    targetUrl.toString(),
    {},
    null,
    fetchWithRedirects
  );

  const tryWithReferer = async (ref: string): Promise<InternalAttemptResult> => {
    const proxyHeaders: Record<string, string> = {
      'User-Agent': effectiveCustomUserAgent || BROWSER_UA,
      Accept: '*/*',
    };
    if (ref) {
      proxyHeaders['Referer'] = ref;
    }
    if (effectiveCustomOrigin) {
      proxyHeaders['Origin'] = effectiveCustomOrigin;
    }
    return await runSingleAttempt(
      targetUrl.toString(),
      proxyHeaders,
      ref || null,
      fetchWithRedirects
    );
  };

  let withHeadersRes = await tryWithReferer(refererCandidates[0] ?? '');

  if (
    detectedKind !== 'iframe' &&
    !isVercelBlobUrl(targetUrl.toString()) &&
    (withHeadersRes.diagnostic.status === 403 || withHeadersRes.diagnostic.status === 404)
  ) {
    for (let i = 1; i < refererCandidates.length; i++) {
      const candidateAttempt = await tryWithReferer(refererCandidates[i]);
      if (candidateAttempt.diagnostic.ok) {
        withHeadersRes = candidateAttempt;
        break;
      }
      if (
        candidateAttempt.diagnostic.status !== null &&
        candidateAttempt.diagnostic.status !== 403 &&
        candidateAttempt.diagnostic.status !== 404
      ) {
        withHeadersRes = candidateAttempt;
        break;
      }
    }
  }

  const hostCategory = classifyEmbedHost(targetUrl.toString());
  const frameAncestorsValue =
    extractFrameAncestorsDirective(noHeadersRes.cspHeader) ??
    extractFrameAncestorsDirective(withHeadersRes.cspHeader);
  const directStatus =
    noHeadersRes.diagnostic.status ?? withHeadersRes.diagnostic.status;

  let embedDiagnostic: EmbedHostDiagnostic | undefined;
  if (hostCategory === 'proxied') {
    let embedProxyStatus: number | null = null;
    let embedProxyOk = false;
    let embedProxyError: string | null = null;
    let redirectChain: EmbedRedirectHopDiagnostic[] = [];
    let successfulStrategy: EmbedAuthStrategy | null = null;
    let finalUrl: string | null = null;

    try {
      const embedReq = new Request(
        `https://local.test/api/embed?u=${encodeURIComponent(targetUrl.toString())}`,
        { method: 'GET' }
      );
      const embedResult = await resolveEmbedProxy(embedReq, {
        fetchImpl: deps.embedFetchImpl,
        assertSafeUrl: deps.embedAssertSafeUrl,
      });
      const embedRes = embedResult.response;
      redirectChain = embedResult.redirectChain;
      successfulStrategy = embedResult.successfulStrategy;
      finalUrl = embedResult.finalUrl;
      embedProxyStatus = embedRes.status;
      embedProxyOk = embedRes.ok;
      if (!embedRes.ok) {
        const bodyText = await embedRes.text();
        const reasonMatch = /<p>([^<]+)<\/p>/i.exec(bodyText);
        const rawReason = reasonMatch?.[1];
        embedProxyError = rawReason
          ? rawReason
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'")
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&amp;/g, '&')
          : `HTTP ${embedRes.status}`;
      } else if (embedRes.body) {
        try {
          await embedRes.body.cancel();
        } catch {
          // ignore
        }
      }
    } catch (err) {
      embedProxyError =
        err instanceof Error ? err.message : 'Falha ao testar rota /api/embed.';
    }

    embedDiagnostic = {
      hostCategory: 'proxied',
      hostLabel: 'Exige /api/embed',
      directStatus,
      hasFrameAncestors: Boolean(frameAncestorsValue),
      frameAncestorsValue,
      embedProxyStatus,
      embedProxyOk,
      embedProxyError,
      redirectChain,
      successfulStrategy,
      finalUrl,
    };
  } else if (hostCategory === 'direct') {
    embedDiagnostic = {
      hostCategory: 'direct',
      hostLabel: 'Iframe direto (sem /api/embed)',
      directStatus,
      hasFrameAncestors: Boolean(frameAncestorsValue),
      frameAncestorsValue,
      embedProxyStatus: null,
      embedProxyOk: false,
      embedProxyError: null,
      redirectChain: [],
      successfulStrategy: null,
      finalUrl: null,
    };
  }

  const cloudflareServerBlocked =
    noHeadersRes.cloudflareBlocked ||
    withHeadersRes.cloudflareBlocked ||
    embedDiagnostic?.embedProxyError === CLOUDFLARE_SERVER_BLOCK_MESSAGE;

  const classification = classifySourceDiagnostic(
    detectedKind,
    noHeadersRes.diagnostic,
    withHeadersRes.diagnostic,
    targetUrl.origin,
    embedDiagnostic,
    cloudflareServerBlocked
  );

  const expirableCheck = await detectExpirableHlsSource({
    detectedKind,
    targetUrl: targetUrl.toString(),
    withHeadersRes,
    noHeadersRes,
    fetchWithRedirects,
  });

  const report: SourceTestReport = {
    slot: input.slot,
    label,
    url: targetUrl.toString(),
    detectedKind,
    noHeaders: noHeadersRes.diagnostic,
    withHeaders: withHeadersRes.diagnostic,
    ...classification,
    isExpirable: expirableCheck.isExpirable,
    expirableReason: expirableCheck.expirableReason,
    embedDiagnostic,
  };

  const isMirror = Boolean(input.isMirror || isVercelBlobUrl(targetUrl.toString()));
  if (!isMirror) {
    return report;
  }

  let originalSize =
    typeof input.originalContentLength === 'number' &&
    Number.isFinite(input.originalContentLength) &&
    input.originalContentLength > 0
      ? input.originalContentLength
      : null;

  if (originalSize === null && input.originalUrl?.trim()) {
    originalSize = await probeOriginalContentLength(input.originalUrl, fetchWithRedirects);
  }

  return applyMirrorIntegrityCheck(report, originalSize);
}

export async function diagnoseEpisodeSources(
  sources: SourceTestInput[],
  deps: SourceDiagnosticsDeps = {}
): Promise<SourceTestReport[]> {
  const validInputs = sources.filter((item) => item.url && item.url.trim().length > 0);
  const reports = await Promise.all(
    validInputs.map((item) => diagnoseVideoSource(item, deps))
  );

  let siblingOriginalLength: number | null = null;
  for (let i = 0; i < reports.length; i++) {
    const input = validInputs[i];
    const report = reports[i];
    const isMirror = Boolean(input.isMirror || isVercelBlobUrl(report.url));
    if (isMirror || report.detectedKind === 'iframe') continue;

    const candidateCt = report.withHeaders.contentType ?? report.noHeaders.contentType;
    const candidateLen = report.withHeaders.contentLength ?? report.noHeaders.contentLength;
    const isVideoLike =
      isVideoContentType(candidateCt) ||
      candidateCt?.toLowerCase().startsWith('application/octet-stream') === true ||
      report.detectedKind === 'mp4';

    if (
      isVideoLike &&
      typeof candidateLen === 'number' &&
      Number.isFinite(candidateLen) &&
      candidateLen > 0
    ) {
      siblingOriginalLength = candidateLen;
      break;
    }
  }

  if (siblingOriginalLength === null) {
    return reports;
  }

  return reports.map((report, idx) => {
    const input = validInputs[idx];
    const isMirror = Boolean(input.isMirror || isVercelBlobUrl(report.url));
    if (!isMirror) return report;
    return applyMirrorIntegrityCheck(report, siblingOriginalLength);
  });
}

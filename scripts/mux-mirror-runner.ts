import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';
import {
  inspectMuxSourceUrl,
  inspectPresignedUrlExpiry,
  isAllowedMuxMediaHost,
  isGoogleRedirectWrapperUrl,
  isHttpsRequiredForMuxHost,
  parseSanitizedXmlOriginError,
  sanitizeOriginErrorText,
} from '../src/lib/mux-source-url';
import { assertSafeExternalUrl } from '../src/lib/ssrf';
import {
  createMuxDirectUpload,
  checkMuxAssetStatus,
  checkMuxUploadStatus,
  parseStrictPositiveDuration,
  uploadToMuxResumable,
  validateConcatenatedDuration,
  commitMuxMirrorCompletion,
} from '../src/lib/mux';

const execFileAsync = promisify(execFile);

export interface VideoProbeResult {
  duration: number;
  formatDuration: number | null;
  videoDuration: number | null;
  audioDuration: number | null;
  startTime: number;
  videoStartTime: number;
  audioStartTime: number | null;
  videoCodec: string;
  audioCodec: string;
  hasAudio: boolean;
  width: number;
  height: number;
  fps: number;
  rFrameRate: string;
  avgFrameRate: string;
  timeBase: string;
  nbFrames: number | null;
  pixFmt: string;
  profile: string;
  sampleAspectRatio: string;
  sampleRate: number;
  channels: number;
}

export interface DownloadMediaMetadata {
  sanitizedUrl: string;
  httpStatus: number;
  contentType: string | null;
  expectedBytes: number | null;
  bytesWritten: number;
}

export interface DownloadToFileOptions {
  fetchFn?: typeof fetch;
  createWriteStream?: (destPath: string) => Writable;
  timeoutMs?: number;
  maxRedirects?: number;
  validateMp4Signature?: boolean;
  requireAllowedMediaHost?: boolean;
  extraAllowedHosts?: readonly string[];
}

export interface ProbeVideoOptions {
  execFn?: (file: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>;
  downloadMeta?: Partial<DownloadMediaMetadata>;
}

export interface ConcatVideosOptions {
  allowStreamCopy?: boolean;
  execFn?: (file: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>;
}

export interface MediaFileInspection {
  sizeBytes: number;
  kind: 'mp4_ftyp' | 'html' | 'json' | 'xml' | 'non_mp4';
  hasFtyp: boolean;
  hasMoov: boolean;
  truncatedBox: boolean;
  detail: string;
}

function getDb() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error('DATABASE_URL não configurada no runner.');
  }
  return neon(url);
}

export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[url-inválida]';
  }
}

export function validateContentTypeForMedia(contentTypeHeader: string | null): {
  ok: boolean;
  normalized: string | null;
  reason?: string;
} {
  if (!contentTypeHeader || !contentTypeHeader.trim()) {
    return { ok: true, normalized: null };
  }
  const normalized = contentTypeHeader.split(';')[0]!.trim().toLowerCase();
  if (!normalized) {
    return { ok: true, normalized: null };
  }

  if (
    normalized.includes('html') ||
    normalized.includes('xhtml') ||
    normalized === 'application/json' ||
    normalized.endsWith('+json') ||
    normalized.includes('xml') ||
    normalized.startsWith('text/') ||
    normalized.includes('javascript')
  ) {
    return {
      ok: false,
      normalized,
      reason: `Content-Type incompatível com vídeo (${normalized})`,
    };
  }

  const allowed =
    normalized.startsWith('video/') ||
    normalized.startsWith('audio/') ||
    normalized === 'application/octet-stream' ||
    normalized === 'binary/octet-stream' ||
    normalized === 'application/mp4' ||
    normalized === 'application/mxf';

  if (!allowed) {
    return {
      ok: false,
      normalized,
      reason: `Content-Type não reconhecido como mídia (${normalized})`,
    };
  }

  return { ok: true, normalized };
}

function scanMp4TopLevelBoxes(filePath: string, sizeBytes: number): {
  hasFtyp: boolean;
  hasMoov: boolean;
  truncatedBox: boolean;
} {
  let hasFtyp = false;
  let hasMoov = false;
  let truncatedBox = false;

  const fd = fs.openSync(filePath, 'r');
  try {
    const headerBuf = Buffer.alloc(16);
    let offset = 0;
    let guard = 0;

    while (offset + 8 <= sizeBytes && guard < 1024) {
      guard++;
      const bytesRead = fs.readSync(fd, headerBuf, 0, Math.min(16, sizeBytes - offset), offset);
      if (bytesRead < 8) {
        truncatedBox = true;
        break;
      }

      const boxSize32 = headerBuf.readUInt32BE(0);
      const boxType = headerBuf.subarray(4, 8).toString('ascii');

      if (offset === 0 && boxType === 'ftyp') {
        hasFtyp = true;
      }
      if (boxType === 'moov') {
        hasMoov = true;
      }

      let effectiveSize: number;
      if (boxSize32 === 0) {
        effectiveSize = sizeBytes - offset;
      } else if (boxSize32 === 1) {
        if (bytesRead < 16) {
          truncatedBox = true;
          break;
        }
        const hi = headerBuf.readUInt32BE(8);
        const lo = headerBuf.readUInt32BE(12);
        effectiveSize = hi * 0x100000000 + lo;
        if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 16) {
          truncatedBox = true;
          break;
        }
      } else if (boxSize32 < 8) {
        truncatedBox = true;
        break;
      } else {
        effectiveSize = boxSize32;
      }

      if (offset + effectiveSize > sizeBytes) {
        truncatedBox = true;
        break;
      }

      offset += effectiveSize;
      if (boxSize32 === 0) break;
    }
  } finally {
    fs.closeSync(fd);
  }

  return { hasFtyp, hasMoov, truncatedBox };
}

export function inspectDownloadedMediaFile(filePath: string): MediaFileInspection {
  const stats = fs.statSync(filePath);
  const sizeBytes = stats.size;

  const sampleSize = Math.min(512, sizeBytes);
  const head = Buffer.alloc(sampleSize);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, head, 0, sampleSize, 0);
  } finally {
    fs.closeSync(fd);
  }

  const headUtf8 = head.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  const headLower = headUtf8.toLowerCase();

  if (
    headLower.startsWith('<!doctype html') ||
    headLower.startsWith('<html') ||
    headLower.startsWith('<head') ||
    headLower.startsWith('<body') ||
    headLower.startsWith('<script') ||
    headLower.startsWith('<title') ||
    headLower.includes('<html') ||
    headLower.includes('just a moment...') ||
    headLower.includes('access denied')
  ) {
    return {
      sizeBytes,
      kind: 'html',
      hasFtyp: false,
      hasMoov: false,
      truncatedBox: false,
      detail: 'Conteúdo recebido é uma página HTML/bloqueio salva como vídeo.',
    };
  }

  if (headLower.startsWith('<?xml') || headLower.startsWith('<error') || headLower.startsWith('<svg')) {
    return {
      sizeBytes,
      kind: 'xml',
      hasFtyp: false,
      hasMoov: false,
      truncatedBox: false,
      detail: 'Conteúdo recebido é XML/erro salvo como vídeo.',
    };
  }

  if (headUtf8.startsWith('{') || headUtf8.startsWith('[')) {
    const looksLikeJson =
      /^[\[{]\s*("|\d|true|false|null|\]|\})/.test(headUtf8) ||
      headUtf8.includes('"error"') ||
      headUtf8.includes('"message"');
    if (looksLikeJson) {
      return {
        sizeBytes,
        kind: 'json',
        hasFtyp: false,
        hasMoov: false,
        truncatedBox: false,
        detail: 'Conteúdo recebido é uma resposta JSON de erro salva como vídeo.',
      };
    }
  }

  const hasValidFtypHeader =
    sizeBytes >= 12 &&
    head.subarray(4, 8).toString('ascii') === 'ftyp' &&
    head.readUInt32BE(0) >= 8;

  if (!hasValidFtypHeader) {
    return {
      sizeBytes,
      kind: 'non_mp4',
      hasFtyp: false,
      hasMoov: false,
      truncatedBox: false,
      detail: 'Assinatura MP4 "ftyp" ausente ou em posição inválida no cabeçalho do arquivo.',
    };
  }

  const scan = scanMp4TopLevelBoxes(filePath, sizeBytes);
  return {
    sizeBytes,
    kind: 'mp4_ftyp',
    hasFtyp: scan.hasFtyp,
    hasMoov: scan.hasMoov,
    truncatedBox: scan.truncatedBox,
    detail: scan.hasMoov
      ? 'Contêiner MP4 com assinaturas ftyp e moov presentes.'
      : scan.truncatedBox
        ? 'Contêiner MP4 possui ftyp, mas foi truncado antes de concluir o arquivo/átomo moov.'
        : 'Contêiner MP4 possui ftyp, mas não possui átomo moov.',
  };
}

function formatDownloadError(params: {
  stage: string;
  sanitizedUrl: string;
  httpStatus?: number | null;
  contentType?: string | null;
  expectedBytes?: number | null;
  receivedBytes?: number | null;
  reason: string;
}): string {
  return (
    `Falha no download na etapa "${params.stage}": ${params.reason} ` +
    `[url=${params.sanitizedUrl}, httpStatus=${params.httpStatus ?? 'n/a'}, ` +
    `contentType=${params.contentType ?? 'n/a'}, expectedBytes=${params.expectedBytes ?? 'n/a'}, ` +
    `receivedBytes=${params.receivedBytes ?? 0}]`
  );
}

async function readBoundedErrorBody(res: Response, maxBytes = 8192): Promise<string> {
  try {
    if (!res.body) {
      return '';
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }
    return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
  } catch {
    return '';
  }
}

export async function downloadToFile(
  url: string,
  destPath: string,
  options: DownloadToFileOptions = {}
): Promise<DownloadMediaMetadata> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const maxRedirects = Math.max(0, options.maxRedirects ?? 5);
  const validateMp4Signature = options.validateMp4Signature !== false;
  const requireAllowedMediaHost = options.requireAllowedMediaHost ?? false;

  const initialInspection = inspectMuxSourceUrl(url, {
    requireAllowedMediaHost,
    extraAllowedHosts: options.extraAllowedHosts,
  });

  if (initialInspection.isGoogleRedirectWrapper) {
    throw new Error(
      formatDownloadError({
        stage: 'google_redirect_wrapper',
        sanitizedUrl: initialInspection.sanitizedUrl,
        reason:
          initialInspection.error ||
          'URL intermediária do Google (google.com/url) não pode ser baixada como arquivo de vídeo.',
      })
    );
  }

  if (!initialInspection.ok) {
    throw new Error(
      formatDownloadError({
        stage: initialInspection.reasonCode,
        sanitizedUrl: initialInspection.sanitizedUrl,
        reason: initialInspection.error || 'URL de origem rejeitada na validação inicial.',
      })
    );
  }

  const expiry = inspectPresignedUrlExpiry(initialInspection.preservedOriginalUrl);
  if (expiry.expired) {
    throw new Error(
      formatDownloadError({
        stage: 'r2_url_expired',
        sanitizedUrl: initialInspection.sanitizedUrl,
        reason: `URL temporária expirada antes do download (vencida em ${expiry.expiresAtIso}). É necessário fornecer uma nova URL de origem válida.`,
      })
    );
  }

  let currentUrl = assertSafeExternalUrl(initialInspection.preservedOriginalUrl).toString();
  const initialHostname = new URL(currentUrl).hostname.toLowerCase().replace(/\.+$/, '');
  let sanitizedUrl = sanitizeUrlForLog(currentUrl);
  let redirectCount = 0;
  let res: Response;

  while (true) {
    try {
      res = await fetchFn(currentUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: '*/*',
        },
        redirect: 'manual',
        ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
      });
    } catch (err) {
      throw new Error(
        formatDownloadError({
          stage: 'http_request',
          sanitizedUrl,
          reason: err instanceof Error ? err.message : String(err),
        })
      );
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error(
          formatDownloadError({
            stage: 'http_redirect',
            sanitizedUrl,
            httpStatus: res.status,
            contentType: res.headers.get('content-type'),
            reason: `Redirecionamento HTTP ${res.status} sem cabeçalho Location.`,
          })
        );
      }
      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new Error(
          formatDownloadError({
            stage: 'http_redirect',
            sanitizedUrl,
            httpStatus: res.status,
            contentType: res.headers.get('content-type'),
            reason: `Limite máximo de redirecionamentos (${maxRedirects}) excedido.`,
          })
        );
      }
      const resolvedNext = new URL(location, currentUrl).toString();
      let safeNextUrl: URL;
      try {
        safeNextUrl = assertSafeExternalUrl(resolvedNext);
      } catch (err) {
        throw new Error(
          formatDownloadError({
            stage: 'http_redirect_ssrf',
            sanitizedUrl: sanitizeUrlForLog(resolvedNext),
            httpStatus: res.status,
            contentType: res.headers.get('content-type'),
            reason: err instanceof Error ? err.message : 'Redirecionamento bloqueado por validação SSRF.',
          })
        );
      }

      if (isGoogleRedirectWrapperUrl(safeNextUrl.toString())) {
        throw new Error(
          formatDownloadError({
            stage: 'http_redirect_google_wrapper',
            sanitizedUrl: sanitizeUrlForLog(safeNextUrl.toString()),
            httpStatus: res.status,
            contentType: res.headers.get('content-type'),
            reason: 'Redirecionamento para wrapper google.com/url bloqueado.',
          })
        );
      }

      const nextHost = safeNextUrl.hostname.toLowerCase().replace(/\.+$/, '');
      if (isHttpsRequiredForMuxHost(nextHost) && safeNextUrl.protocol.toLowerCase() !== 'https:') {
        throw new Error(
          formatDownloadError({
            stage: 'http_redirect_https_required',
            sanitizedUrl: sanitizeUrlForLog(safeNextUrl.toString()),
            httpStatus: res.status,
            contentType: res.headers.get('content-type'),
            reason: `Redirecionamento para ${nextHost} sem HTTPS (TLS) bloqueado.`,
          })
        );
      }

      const nextHostAllowed = requireAllowedMediaHost
        ? isAllowedMuxMediaHost(nextHost, options.extraAllowedHosts)
        : nextHost === initialHostname || isAllowedMuxMediaHost(nextHost, options.extraAllowedHosts);

      if (!nextHostAllowed) {
        throw new Error(
          formatDownloadError({
            stage: 'http_redirect_untrusted_host',
            sanitizedUrl: sanitizeUrlForLog(safeNextUrl.toString()),
            httpStatus: res.status,
            contentType: res.headers.get('content-type'),
            reason: `Redirecionamento para domínio não confiável (${nextHost}) bloqueado.`,
          })
        );
      }

      currentUrl = safeNextUrl.toString();
      sanitizedUrl = sanitizeUrlForLog(currentUrl);
      continue;
    }

    break;
  }

  const contentTypeHeader = res.headers.get('content-type');
  const contentLengthHeader = res.headers.get('content-length');
  const contentEncoding = res.headers.get('content-encoding');

  if (res.status < 200 || res.status >= 300 || !res.body) {
    const errorSnippet = res.body ? await readBoundedErrorBody(res, 8192) : '';
    const xmlErr = parseSanitizedXmlOriginError(errorSnippet);
    const parsedExpected = contentLengthHeader ? Number(contentLengthHeader) || null : null;

    if (xmlErr.isExpired) {
      throw new Error(
        formatDownloadError({
          stage: 'r2_url_expired',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes: parsedExpected,
          receivedBytes: 0,
          reason: `URL temporária expirada na origem (HTTP ${res.status}${xmlErr.code ? `, XML ${xmlErr.code}` : ''}). Forneça uma nova URL de origem válida.${xmlErr.message ? ` Detalhe: ${xmlErr.message}` : ''}`,
        })
      );
    }

    if (xmlErr.isXml) {
      throw new Error(
        formatDownloadError({
          stage: 'http_status_xml',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes: parsedExpected,
          receivedBytes: 0,
          reason: `Origem retornou HTTP ${res.status} com XML (${xmlErr.code ?? 'erro XML'}${xmlErr.message ? `: ${xmlErr.message}` : ''}). Verifique a URL ou forneça uma nova URL válida.`,
        })
      );
    }

    const safeErrorDetail = sanitizeOriginErrorText(errorSnippet, 240);
    const isXmlResponse = Boolean(contentTypeHeader?.toLowerCase().includes('xml'));
    throw new Error(
      formatDownloadError({
        stage: isXmlResponse ? 'http_status_xml' : 'http_status',
        sanitizedUrl,
        httpStatus: res.status,
        contentType: contentTypeHeader,
        expectedBytes: parsedExpected,
        receivedBytes: 0,
        reason: isXmlResponse
          ? `Origem retornou HTTP ${res.status} com XML não reconhecido pelo parser.${safeErrorDetail ? ` Detalhe sanitizado: ${safeErrorDetail}` : ''}`
          : res.status === 403
            ? 'Origem retornou HTTP 403 (acesso recusado ou URL temporária expirada). Forneça uma nova URL válida.'
            : `Origem retornou HTTP ${res.status}.`,
      })
    );
  }

  const ctCheck = validateContentTypeForMedia(contentTypeHeader);
  if (!ctCheck.ok) {
    throw new Error(
      formatDownloadError({
        stage: 'content_type_validation',
        sanitizedUrl,
        httpStatus: res.status,
        contentType: contentTypeHeader,
        expectedBytes: contentLengthHeader ? Number(contentLengthHeader) || null : null,
        receivedBytes: 0,
        reason: ctCheck.reason || 'Content-Type inválido.',
      })
    );
  }

  let expectedBytes: number | null = null;
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== '') {
    const parsedLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(parsedLength) || parsedLength <= 0) {
      throw new Error(
        formatDownloadError({
          stage: 'content_length_validation',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes: null,
          receivedBytes: 0,
          reason: `Cabeçalho Content-Length inválido ou vazio: "${contentLengthHeader}".`,
        })
      );
    }
    if (!contentEncoding) {
      expectedBytes = parsedLength;
    }
  }

  const nodeReadable = Readable.fromWeb(res.body as any);
  const fileStream = options.createWriteStream
    ? options.createWriteStream(destPath)
    : fs.createWriteStream(destPath);

  let writeFinished = false;
  fileStream.once('finish', () => {
    writeFinished = true;
  });

  try {
    try {
      await pipeline(nodeReadable, fileStream);
    } catch (err) {
      const partialSize = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
      throw new Error(
        formatDownloadError({
          stage: 'stream_pipeline',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: partialSize,
          reason: err instanceof Error ? err.message : String(err),
        })
      );
    }

    if (!writeFinished) {
      const partialSize = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
      throw new Error(
        formatDownloadError({
          stage: 'stream_finish',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: partialSize,
          reason: `WriteStream encerrou sem confirmar evento "finish" para ${destPath}.`,
        })
      );
    }

    if (!fs.existsSync(destPath)) {
      throw new Error(
        formatDownloadError({
          stage: 'file_exists_check',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: 0,
          reason: `Arquivo de destino não encontrado após download: ${destPath}.`,
        })
      );
    }

    const stats = fs.statSync(destPath);
    if (!Number.isSafeInteger(stats.size) || stats.size <= 0) {
      throw new Error(
        formatDownloadError({
          stage: 'empty_file_check',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: stats.size,
          reason: `Arquivo baixado está vazio (0 bytes): ${destPath}.`,
        })
      );
    }

    if (expectedBytes !== null && stats.size !== expectedBytes) {
      throw new Error(
        formatDownloadError({
          stage: 'content_length_mismatch',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: stats.size,
          reason: `Download incompleto/truncado: esperado ${expectedBytes} bytes, recebido ${stats.size} bytes.`,
        })
      );
    }

    const inspection = inspectDownloadedMediaFile(destPath);
    if (inspection.kind === 'html' || inspection.kind === 'json' || inspection.kind === 'xml') {
      throw new Error(
        formatDownloadError({
          stage: `magic_bytes_${inspection.kind}`,
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: stats.size,
          reason: inspection.detail,
        })
      );
    }

    if (validateMp4Signature && !inspection.hasFtyp) {
      throw new Error(
        formatDownloadError({
          stage: 'mp4_signature_validation',
          sanitizedUrl,
          httpStatus: res.status,
          contentType: contentTypeHeader,
          expectedBytes,
          receivedBytes: stats.size,
          reason: inspection.detail,
        })
      );
    }

    return {
      sanitizedUrl,
      httpStatus: res.status,
      contentType: contentTypeHeader,
      expectedBytes,
      bytesWritten: stats.size,
    };
  } catch (err) {
    try {
      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
    } catch {}
    throw err;
  }
}

function parseHmsDurationTag(raw: string): number | null {
  const m = raw.trim().match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) ? total : null;
}

function parseStrictFfprobeDuration(raw: unknown, label: string): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toUpperCase() === 'N/A') {
      return null;
    }
    const hms = parseHmsDurationTag(trimmed);
    if (hms !== null) {
      if (hms < 0) {
        throw new Error(`Duração negativa em ${label}: "${trimmed}"`);
      }
      return hms;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Duração inválida em ${label} retornada pelo ffprobe: "${trimmed}"`);
    }
    return num;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new Error(`Duração numérica inválida em ${label} retornada pelo ffprobe: ${raw}`);
    }
    return raw;
  }
  throw new Error(`Tipo inesperado de duração em ${label}: ${typeof raw}`);
}

function parseOptionalStartTime(raw: unknown, label: string): number {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toUpperCase() === 'N/A') return 0;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new Error(`start_time inválido em ${label}: "${trimmed}"`);
    }
    return parsed;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new Error(`start_time numérico inválido em ${label}: ${raw}`);
    }
    return raw;
  }
  return 0;
}

function parseFrameRateRatio(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split('/');
  if (parts.length !== 2) return null;
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return null;
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 ? fps : null;
}

function parseOptionalPositiveInt(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.toUpperCase() === 'N/A') return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export async function probeVideo(
  filePath: string,
  options: ProbeVideoOptions = {}
): Promise<VideoProbeResult> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Arquivo não encontrado para inspeção com ffprobe: ${filePath}`);
  }
  const fileStats = fs.statSync(filePath);
  if (fileStats.size <= 0) {
    throw new Error(`Arquivo vazio (0 bytes) não pode ser inspecionado pelo ffprobe: ${filePath}`);
  }

  const preInspection = inspectDownloadedMediaFile(filePath);
  if (preInspection.kind === 'html' || preInspection.kind === 'json' || preInspection.kind === 'xml') {
    throw new Error(
      `Arquivo inválido bloqueado antes do ffprobe (${preInspection.kind}): ${preInspection.detail} [${filePath}, bytes=${fileStats.size}]`
    );
  }

  const execFn = options.execFn ?? execFileAsync;
  let stdout = '';

  try {
    const result = await execFn('ffprobe', [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]);
    stdout = result.stdout ?? '';
    if (result.stderr && result.stderr.trim()) {
      console.warn(`[ffprobe stderr] ${filePath}: ${result.stderr.trim()}`);
    }
  } catch (err: any) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    const exitCode = err?.code !== undefined ? ` (código ${String(err.code)})` : '';
    if (stderr) {
      console.error(`[ffprobe error]${exitCode} ${filePath}: ${stderr}`);
    }
    const baseMsg = err instanceof Error ? err.message : String(err);

    const isMoovError = /moov atom not found|invalid data found/i.test(`${stderr} ${baseMsg}`);
    if (isMoovError) {
      const postInspection = inspectDownloadedMediaFile(filePath);
      const dm = options.downloadMeta;
      const truncatedByLength =
        dm?.expectedBytes !== undefined &&
        dm?.expectedBytes !== null &&
        fileStats.size !== dm.expectedBytes;
      const classification =
        postInspection.kind === 'html' || postInspection.kind === 'json' || postInspection.kind === 'xml'
          ? `resposta ${postInspection.kind.toUpperCase()} da origem salva como MP4`
          : truncatedByLength || postInspection.truncatedBox
            ? 'falha de transporte / download truncado antes do átomo moov'
            : !postInspection.hasFtyp
              ? 'arquivo MP4 inválido (assinatura ftyp ausente)'
              : 'arquivo MP4 da origem sem átomo moov acessível';

      throw new Error(
        `Falha ao executar ffprobe${exitCode} em "${filePath}": ${stderr || baseMsg} | Diagnóstico moov: ${classification} (${postInspection.detail}) [url=${dm?.sanitizedUrl ?? 'n/a'}, httpStatus=${dm?.httpStatus ?? 'n/a'}, contentType=${dm?.contentType ?? 'n/a'}, expectedBytes=${dm?.expectedBytes ?? 'n/a'}, receivedBytes=${fileStats.size}]`
      );
    }

    throw new Error(
      `Falha ao executar ffprobe${exitCode} em "${filePath}": ${stderr || baseMsg}`
    );
  }

  let data: any;
  try {
    data = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `Saída JSON inválida do ffprobe para "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const streams: any[] = Array.isArray(data?.streams) ? data.streams : [];
  const videoStreams = streams.filter((s) => s?.codec_type === 'video');
  const vStream = videoStreams[0];
  if (!vStream) {
    throw new Error(`Nenhum stream de vídeo válido encontrado pelo ffprobe em "${filePath}".`);
  }

  const aStream = streams.find((s) => s?.codec_type === 'audio');
  const hasAudio = Boolean(aStream);
  const format = data?.format || {};

  const formatDuration = parseStrictFfprobeDuration(format.duration, 'format.duration');

  let videoDuration: number | null = null;
  for (const vs of videoStreams) {
    const streamDur = parseStrictFfprobeDuration(vs?.duration, 'video_stream.duration');
    if (streamDur !== null) {
      videoDuration = streamDur;
      break;
    }
    const tagDur = parseStrictFfprobeDuration(
      vs?.tags?.DURATION ?? vs?.tags?.duration,
      'video_stream.tags.DURATION'
    );
    if (tagDur !== null) {
      videoDuration = tagDur;
      break;
    }
  }

  let audioDuration: number | null = null;
  if (aStream) {
    audioDuration =
      parseStrictFfprobeDuration(aStream.duration, 'audio_stream.duration') ??
      parseStrictFfprobeDuration(aStream?.tags?.DURATION ?? aStream?.tags?.duration, 'audio_stream.tags.DURATION');
  }

  // Nunca aceitar duração 0 quando explicitamente presente em qualquer referência principal
  if (videoDuration === 0) {
    throw new Error(
      `Não foi possível determinar duração válida (> 0) via ffprobe para "${filePath}" (video_stream.duration=0).`
    );
  }
  if (formatDuration === 0 && (videoDuration === null || videoDuration <= 0)) {
    throw new Error(
      `Não foi possível determinar duração válida (> 0) via ffprobe para "${filePath}" (format.duration=0).`
    );
  }
  if (hasAudio && audioDuration === 0) {
    throw new Error(
      `Não foi possível determinar duração válida (> 0) do stream de áudio via ffprobe para "${filePath}" (audio_stream.duration=0).`
    );
  }

  const effectiveFormatDuration = formatDuration !== null && formatDuration > 0 ? formatDuration : null;
  const effectiveVideoDuration = videoDuration !== null && videoDuration > 0 ? videoDuration : null;

  // Comparar duração do contêiner com a duração do stream de vídeo quando ambos existem
  if (effectiveFormatDuration !== null && effectiveVideoDuration !== null) {
    const maxRef = Math.max(effectiveFormatDuration, effectiveVideoDuration);
    const allowedStreamDiff = Math.max(1.5, Math.min(10.0, maxRef * 0.05));
    const containerVsVideoDiff = Math.abs(effectiveFormatDuration - effectiveVideoDuration);
    if (containerVsVideoDiff > allowedStreamDiff) {
      throw new Error(
        `Divergência crítica entre duração do contêiner (format.duration=${effectiveFormatDuration}s) e do stream de vídeo (video_stream.duration=${effectiveVideoDuration}s) em "${filePath}" (diferença ${containerVsVideoDiff.toFixed(3)}s > ${allowedStreamDiff.toFixed(3)}s).`
      );
    }
  }

  const duration = effectiveVideoDuration ?? effectiveFormatDuration;
  if (duration === null || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(
      `Não foi possível determinar duração válida (> 0) via ffprobe para "${filePath}" (format.duration=${String(format.duration)}, video_stream.duration=${String(vStream.duration)}).`
    );
  }

  const startTime = parseOptionalStartTime(format.start_time, 'format.start_time');
  const videoStartTime = parseOptionalStartTime(vStream.start_time, 'video_stream.start_time');
  const audioStartTime = hasAudio ? parseOptionalStartTime(aStream.start_time, 'audio_stream.start_time') : null;

  const rFrameRate = typeof vStream.r_frame_rate === 'string' && vStream.r_frame_rate.trim() ? vStream.r_frame_rate.trim() : '0/0';
  const avgFrameRate = typeof vStream.avg_frame_rate === 'string' && vStream.avg_frame_rate.trim() ? vStream.avg_frame_rate.trim() : '0/0';
  const rFps = parseFrameRateRatio(rFrameRate);
  const avgFps = parseFrameRateRatio(avgFrameRate);

  let fps = 24;
  if (avgFps !== null && avgFps >= 1 && avgFps <= 120) {
    fps = rFps !== null && rFps >= 1 && rFps <= 120 && Math.abs(rFps - avgFps) < 0.05 ? rFps : avgFps;
  } else if (rFps !== null && rFps >= 1 && rFps <= 120) {
    fps = rFps;
  }

  const timeBase = typeof vStream.time_base === 'string' && vStream.time_base.trim() ? vStream.time_base.trim() : 'unknown';
  const nbFrames = parseOptionalPositiveInt(vStream.nb_frames);
  const pixFmt = typeof vStream.pix_fmt === 'string' && vStream.pix_fmt.trim() ? vStream.pix_fmt.trim() : 'unknown';
  const profile = typeof vStream.profile === 'string' && vStream.profile.trim() ? vStream.profile.trim() : 'unknown';
  const sampleAspectRatio =
    typeof vStream.sample_aspect_ratio === 'string' && vStream.sample_aspect_ratio.trim() && vStream.sample_aspect_ratio.trim() !== '0:1'
      ? vStream.sample_aspect_ratio.trim()
      : '1:1';

  const parsedSampleRate = hasAudio ? Number(aStream.sample_rate || 44100) : 0;
  const sampleRate = hasAudio && Number.isFinite(parsedSampleRate) && parsedSampleRate > 0 ? parsedSampleRate : 0;
  const parsedChannels = hasAudio ? Number(aStream.channels || 0) : 0;
  const channels = hasAudio && Number.isSafeInteger(parsedChannels) && parsedChannels > 0 ? parsedChannels : 0;

  const result: VideoProbeResult = {
    duration,
    formatDuration: effectiveFormatDuration,
    videoDuration: effectiveVideoDuration,
    audioDuration: audioDuration !== null && audioDuration > 0 ? audioDuration : null,
    startTime,
    videoStartTime,
    audioStartTime,
    videoCodec: vStream.codec_name || 'unknown',
    audioCodec: hasAudio ? aStream.codec_name || 'unknown' : 'none',
    hasAudio,
    width: Number(vStream.width || 0),
    height: Number(vStream.height || 0),
    fps,
    rFrameRate,
    avgFrameRate,
    timeBase,
    nbFrames,
    pixFmt,
    profile,
    sampleAspectRatio,
    sampleRate,
    channels,
  };

  console.info(
    `[ffprobe] ${path.basename(filePath)} | formatDur=${result.formatDuration ?? 'n/a'}s | videoDur=${result.videoDuration ?? 'n/a'}s | audioDur=${result.audioDuration ?? 'n/a'}s | start=${result.startTime}s | ${result.width}x${result.height} SAR=${result.sampleAspectRatio} pix_fmt=${result.pixFmt} profile=${result.profile} | fps=${result.fps.toFixed(3)} (r=${result.rFrameRate}, avg=${result.avgFrameRate}) tbn=${result.timeBase} frames=${result.nbFrames ?? 'n/a'} | audio=${result.hasAudio ? `${result.audioCodec} ${result.sampleRate}Hz ${result.channels}ch` : 'none'}`
  );

  return result;
}

export function canUseSafeStreamCopy(
  p1: VideoProbeResult,
  p2: VideoProbeResult
): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];

  if (p1.videoCodec === 'unknown' || p1.videoCodec !== p2.videoCodec) {
    reasons.push(`videoCodec incompatível (${p1.videoCodec} vs ${p2.videoCodec})`);
  }
  if (p1.width <= 0 || p1.height <= 0 || p1.width !== p2.width || p1.height !== p2.height) {
    reasons.push(`resolução incompatível (${p1.width}x${p1.height} vs ${p2.width}x${p2.height})`);
  }
  if (p1.pixFmt === 'unknown' || p1.pixFmt !== p2.pixFmt) {
    reasons.push(`pix_fmt incompatível (${p1.pixFmt} vs ${p2.pixFmt})`);
  }
  if (p1.profile === 'unknown' || p1.profile !== p2.profile) {
    reasons.push(`profile incompatível (${p1.profile} vs ${p2.profile})`);
  }
  if (p1.sampleAspectRatio !== p2.sampleAspectRatio) {
    reasons.push(`SAR incompatível (${p1.sampleAspectRatio} vs ${p2.sampleAspectRatio})`);
  }
  if (p1.timeBase === 'unknown' || p1.timeBase !== p2.timeBase) {
    reasons.push(`time_base incompatível (${p1.timeBase} vs ${p2.timeBase})`);
  }
  if (p1.rFrameRate === '0/0' || p1.rFrameRate !== p2.rFrameRate) {
    reasons.push(`r_frame_rate incompatível (${p1.rFrameRate} vs ${p2.rFrameRate})`);
  }
  if (p1.avgFrameRate === '0/0' || p1.avgFrameRate !== p2.avgFrameRate) {
    reasons.push(`avg_frame_rate incompatível / possível VFR (${p1.avgFrameRate} vs ${p2.avgFrameRate})`);
  }
  if (Math.abs(p1.fps - p2.fps) > 0.001) {
    reasons.push(`fps incompatível (${p1.fps} vs ${p2.fps})`);
  }
  if (Math.abs(p1.startTime) > 0.05 || Math.abs(p2.startTime) > 0.05 || Math.abs(p1.videoStartTime) > 0.05 || Math.abs(p2.videoStartTime) > 0.05) {
    reasons.push(`start_time não-zero (f1=${p1.startTime}/${p1.videoStartTime}, f2=${p2.startTime}/${p2.videoStartTime})`);
  }
  if (p1.hasAudio !== p2.hasAudio) {
    reasons.push(`presença de áudio divergente (${p1.hasAudio} vs ${p2.hasAudio})`);
  } else if (p1.hasAudio) {
    if (p1.audioCodec === 'unknown' || p1.audioCodec !== p2.audioCodec) {
      reasons.push(`audioCodec incompatível (${p1.audioCodec} vs ${p2.audioCodec})`);
    }
    if (p1.sampleRate <= 0 || p1.sampleRate !== p2.sampleRate) {
      reasons.push(`sample_rate incompatível (${p1.sampleRate} vs ${p2.sampleRate})`);
    }
    if (p1.channels <= 0 || p1.channels !== p2.channels) {
      reasons.push(`canais incompatíveis (${p1.channels} vs ${p2.channels})`);
    }
    if (Math.abs(p1.audioStartTime ?? 0) > 0.05 || Math.abs(p2.audioStartTime ?? 0) > 0.05) {
      reasons.push(`audio start_time não-zero (${p1.audioStartTime} vs ${p2.audioStartTime})`);
    }
  }

  return { eligible: reasons.length === 0, reasons };
}

function makeEvenDimension(val: number, fallback: number): number {
  const base = Number.isFinite(val) && val >= 2 ? Math.round(val) : fallback;
  return base % 2 === 0 ? base : base + 1;
}

export function buildNormalizedConcatArgs(
  file1: string,
  file2: string,
  outPath: string,
  probe1: VideoProbeResult,
  probe2: VideoProbeResult
): { args: string[]; targetFps: number; targetWidth: number; targetHeight: number; hasOutputAudio: boolean; targetSampleRate: number } {
  const targetWidth = makeEvenDimension(Math.max(probe1.width, probe2.width), 1280);
  const targetHeight = makeEvenDimension(Math.max(probe1.height, probe2.height), 720);

  const rawMaxFps = Math.max(probe1.fps || 24, probe2.fps || 24);
  const targetFps = Math.max(24, Math.min(60, Number(rawMaxFps.toFixed(3))));
  const gopSize = Math.max(24, Math.round(targetFps * 2));

  const videoFilterFor = (idx: 0 | 1, label: string) =>
    `[${idx}:v]setpts=PTS-STARTPTS,fps=${targetFps},scale='if(gt(sar,0),max(2,trunc(iw*sar/2)*2),iw)':ih,setsar=1,scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p[${label}]`;

  const hasOutputAudio = probe1.hasAudio || probe2.hasAudio;
  const targetSampleRate =
    probe1.sampleRate === 48000 || probe2.sampleRate === 48000 ? 48000 : 44100;

  const filterParts: string[] = [
    videoFilterFor(0, 'v0'),
    videoFilterFor(1, 'v1'),
  ];

  const args: string[] = ['-y', '-i', file1, '-i', file2];

  if (hasOutputAudio) {
    if (probe1.hasAudio) {
      filterParts.push(
        `[0:a]aresample=${targetSampleRate}:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=${targetSampleRate}:channel_layouts=stereo,asetpts=PTS-STARTPTS[a0]`
      );
    } else {
      filterParts.push(
        `anullsrc=channel_layout=stereo:sample_rate=${targetSampleRate},atrim=duration=${probe1.duration},asetpts=PTS-STARTPTS[a0]`
      );
    }

    if (probe2.hasAudio) {
      filterParts.push(
        `[1:a]aresample=${targetSampleRate}:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=${targetSampleRate}:channel_layouts=stereo,asetpts=PTS-STARTPTS[a1]`
      );
    } else {
      filterParts.push(
        `anullsrc=channel_layout=stereo:sample_rate=${targetSampleRate},atrim=duration=${probe2.duration},asetpts=PTS-STARTPTS[a1]`
      );
    }

    filterParts.push('[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]');
    args.push(
      '-filter_complex', filterParts.join(';'),
      '-map', '[outv]',
      '-map', '[outa]',
      '-vsync', 'cfr',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '23',
      '-g', String(gopSize),
      '-keyint_min', String(gopSize),
      '-sc_threshold', '0',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      outPath
    );
  } else {
    filterParts.push('[v0][v1]concat=n=2:v=1:a=0[outv]');
    args.push(
      '-filter_complex', filterParts.join(';'),
      '-map', '[outv]',
      '-an',
      '-vsync', 'cfr',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '23',
      '-g', String(gopSize),
      '-keyint_min', String(gopSize),
      '-sc_threshold', '0',
      '-movflags', '+faststart',
      outPath
    );
  }

  return { args, targetFps, targetWidth, targetHeight, hasOutputAudio, targetSampleRate };
}

export async function concatVideos(
  file1: string,
  file2: string,
  outPath: string,
  probe1: VideoProbeResult,
  probe2: VideoProbeResult,
  options: ConcatVideosOptions = {}
): Promise<{ mode: 'normalized_transcode' | 'stream_copy' }> {
  const execFn = options.execFn ?? execFileAsync;

  if (options.allowStreamCopy === true) {
    const eligibility = canUseSafeStreamCopy(probe1, probe2);
    if (eligibility.eligible) {
      const listPath = path.join(path.dirname(outPath), `concat_${crypto.randomBytes(4).toString('hex')}.txt`);
      fs.writeFileSync(listPath, `file '${file1}'\nfile '${file2}'\n`);
      try {
        console.info('[Mux Mirror] Stream copy seguro aprovado após compatibilidade completa.');
        await execFn('ffmpeg', [
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', listPath,
          '-c', 'copy',
          '-movflags', '+faststart',
          outPath,
        ]);
        return { mode: 'stream_copy' };
      } finally {
        if (fs.existsSync(listPath)) fs.unlinkSync(listPath);
      }
    }
    console.info(`[Mux Mirror] Stream copy recusado (${eligibility.reasons.join('; ')}). Executando transcodificação normalizada.`);
  }

  const normalized = buildNormalizedConcatArgs(file1, file2, outPath, probe1, probe2);
  console.info(
    `[Mux Mirror] Executando concatenação normalizada (${normalized.targetWidth}x${normalized.targetHeight} @ ${normalized.targetFps}fps, audio=${normalized.hasOutputAudio ? `${normalized.targetSampleRate}Hz stereo` : 'none'}).`
  );

  try {
    await execFn('ffmpeg', normalized.args);
  } catch (err: any) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    const baseMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Falha na concatenação FFmpeg normalizada: ${stderr || baseMsg}`);
  }

  return { mode: 'normalized_transcode' };
}

export function validateConcatenatedOutput(
  probe1: VideoProbeResult,
  probe2: VideoProbeResult,
  combinedProbe: VideoProbeResult,
  toleranceSeconds?: number
): { expectedTotal: number; combinedDuration: number; diffSeconds: number; toleranceSeconds: number } {
  const expectedTotal = Number((probe1.duration + probe2.duration).toFixed(6));

  // 1. Verificar integridade de start_time no arquivo final (evita offset residual que distorce clipping no Mux)
  if (Math.abs(combinedProbe.startTime) > 0.25 || Math.abs(combinedProbe.videoStartTime) > 0.25) {
    throw new Error(
      `Arquivo concatenado possui start_time inválido (format=${combinedProbe.startTime}s, video=${combinedProbe.videoStartTime}s).`
    );
  }

  // 2. Validar duração do stream de vídeo final contra a soma das durações reais dos dois vídeos
  const videoCheck = validateConcatenatedDuration(
    probe1.duration,
    probe2.duration,
    combinedProbe.videoDuration ?? combinedProbe.duration,
    toleranceSeconds
  );

  // 3. Validar também a duração do contêiner final quando disponível
  if (combinedProbe.formatDuration !== null) {
    validateConcatenatedDuration(
      probe1.duration,
      probe2.duration,
      combinedProbe.formatDuration,
      toleranceSeconds
    );
  }

  // 4. Quando houver áudio na saída, validar que a duração da faixa de áudio acompanha a soma esperada
  if (combinedProbe.hasAudio && combinedProbe.audioDuration !== null) {
    validateConcatenatedDuration(
      probe1.duration,
      probe2.duration,
      combinedProbe.audioDuration,
      toleranceSeconds
    );
  }

  // 5. Verificar coerência de frames quando nbFrames está disponível (detecta perda severa de frames)
  if (combinedProbe.nbFrames !== null && combinedProbe.fps > 0) {
    const expectedFrames = expectedTotal * combinedProbe.fps;
    const minAcceptableFrames = Math.floor(
      Math.max(1, (expectedTotal - videoCheck.toleranceSeconds) * combinedProbe.fps * 0.9)
    );
    if (combinedProbe.nbFrames < minAcceptableFrames) {
      throw new Error(
        `Contagem de frames insuficiente no arquivo concatenado: obtido ${combinedProbe.nbFrames}, esperado ~${Math.round(expectedFrames)} (mínimo ${minAcceptableFrames}).`
      );
    }
  }

  return videoCheck;
}

export interface ExecuteMuxMirrorJobOptions {
  sql: any;
  job: any;
  leaseToken: string;
  tmpDir?: string;
  downloadFn?: typeof downloadToFile;
  probeFn?: typeof probeVideo;
  concatFn?: typeof concatVideos;
  checkUploadStatusFn?: typeof checkMuxUploadStatus;
  createDirectUploadFn?: typeof createMuxDirectUpload;
  uploadResumableFn?: typeof uploadToMuxResumable;
  checkAssetStatusFn?: typeof checkMuxAssetStatus;
  commitCompletionFn?: typeof commitMuxMirrorCompletion;
  pollIntervalMs?: number;
}

export async function executeMuxMirrorJob(options: ExecuteMuxMirrorJobOptions): Promise<{
  muxAssetId: string;
  playbackId: string;
  hls1: string;
  hls2: string;
  skippedDownload: boolean;
}> {
  const {
    sql,
    job,
    leaseToken,
    downloadFn = downloadToFile,
    probeFn = probeVideo,
    concatFn = concatVideos,
    checkUploadStatusFn = checkMuxUploadStatus,
    createDirectUploadFn = createMuxDirectUpload,
    uploadResumableFn = uploadToMuxResumable,
    checkAssetStatusFn = checkMuxAssetStatus,
    commitCompletionFn = commitMuxMirrorCompletion,
    pollIntervalMs = 5000,
  } = options;

  const ownsTmpDir = !options.tmpDir;
  const tmpDir = options.tmpDir ?? fs.mkdtempSync(path.join('/tmp', 'mux_mirror_'));
  const f1 = path.join(tmpDir, 'v1.mp4');
  const f2 = path.join(tmpDir, 'v2.mp4');
  const outF = path.join(tmpDir, 'combined.mp4');

  const updateProgress = async (status: string, progress: number) => {
    const res = await sql`
      UPDATE public.mux_mirror_jobs
      SET status = ${status},
          progress_percent = ${progress},
          heartbeat_at = now(),
          updated_at = now()
      WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
      RETURNING id
    `;
    if (!Array.isArray(res) || res.length === 0) {
      throw new Error('Fencing token violation: lease perdida ou expirada para este runner.');
    }
  };

  try {
    // 0. Antes de baixar URLs temporárias, verificar se já existe asset Mux ou upload concluído
    let existingAssetId = job.mux_asset_id ? String(job.mux_asset_id).trim() : '';
    let uploadId = job.mux_upload_id ? String(job.mux_upload_id).trim() : '';
    let uploadUrl = '';
    let isFreshUpload = false;

    if (!existingAssetId && uploadId) {
      console.info(`[Mux Mirror] Encontrado mux_upload_id persistido (${uploadId}). Verificando status antes de baixar...`);
      const uploadStatusRes = await checkUploadStatusFn(uploadId);
      if (uploadStatusRes.ok) {
        if (uploadStatusRes.status === 'asset_created' && uploadStatusRes.assetId) {
          existingAssetId = uploadStatusRes.assetId;
          const persistAssetRes = await sql`
            UPDATE public.mux_mirror_jobs
            SET mux_asset_id = ${existingAssetId},
                mux_upload_status = 'asset_created',
                mux_upload_completed_at = COALESCE(mux_upload_completed_at, now()),
                heartbeat_at = now(),
                updated_at = now()
            WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
            RETURNING id
          `;
          if (!Array.isArray(persistAssetRes) || persistAssetRes.length === 0) {
            throw new Error('Fencing token violation ao salvar asset_id recuperado.');
          }
        } else if (['errored', 'cancelled', 'timed_out'].includes(uploadStatusRes.status ?? '')) {
          uploadId = '';
        } else {
          uploadUrl = uploadStatusRes.uploadUrl || '';
          isFreshUpload = false;
        }
      } else if (uploadStatusRes.httpStatus === 404 || uploadStatusRes.httpStatus === 410) {
        uploadId = '';
      } else {
        throw new Error(uploadStatusRes.error || `Falha ao consultar status do upload existente (${uploadId}) no Mux.`);
      }
    }

    let duration1 = parseStrictPositiveDuration(job.video_1_duration, 'video_1_duration');
    let duration2 = parseStrictPositiveDuration(job.video_2_duration, 'video_2_duration');

    if (existingAssetId && (duration1 === null || duration2 === null)) {
      const clipRows = await sql`
        SELECT player_episode_id, clip_start_seconds, clip_end_seconds
        FROM public.mux_asset_episodes
        WHERE mux_asset_id = ${existingAssetId}
      `;
      if (Array.isArray(clipRows)) {
        const c1 = clipRows.find((r: any) => String(r.player_episode_id) === String(job.episode_id_1));
        const c2 = clipRows.find((r: any) => String(r.player_episode_id) === String(job.episode_id_2));
        if (c1 && c2) {
          const s1 = Number(c1.clip_start_seconds);
          const e1 = Number(c1.clip_end_seconds);
          const s2 = Number(c2.clip_start_seconds);
          const e2 = Number(c2.clip_end_seconds);
          if (Number.isFinite(s1) && Number.isFinite(e1) && Number.isFinite(s2) && Number.isFinite(e2) && s1 === 0 && e1 > 0 && s2 === e1 && e2 > s2) {
            duration1 = e1;
            duration2 = Number((e2 - s2).toFixed(6));
          }
        }
      }
    }

    let skippedDownload = false;
    let combinedDurationForCommit =
      duration1 !== null && duration2 !== null ? Number((duration1 + duration2).toFixed(6)) : 0;

    if (existingAssetId && duration1 !== null && duration2 !== null) {
      skippedDownload = true;
      console.info(
        `[Mux Mirror] Asset Mux existente (${existingAssetId}) e durações já persistidos. Pulando download, concatenação e reenvio.`
      );
    } else {
      // 1 & 2. Download paralelo das duas fontes imediatamente para reduzir risco de expiração da URL R2
      await updateProgress('downloading', 15);
      const [dl1, dl2] = await Promise.all([
        downloadFn(job.source_url_1, f1, { requireAllowedMediaHost: true }),
        downloadFn(job.source_url_2, f2, { requireAllowedMediaHost: true }),
      ]);

      // 3. Probe paralelo dos dois vídeos e persistência antecipada das durações
      await updateProgress('concatenating', 40);
      const [p1, p2] = await Promise.all([
        probeFn(f1, { downloadMeta: dl1 }),
        probeFn(f2, { downloadMeta: dl2 }),
      ]);

      duration1 = p1.duration;
      duration2 = p2.duration;
      combinedDurationForCommit = Number((p1.duration + p2.duration).toFixed(6));

      await sql`
        UPDATE public.mux_mirror_jobs
        SET video_1_duration = ${duration1},
            video_2_duration = ${duration2},
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
      `;

      if (!existingAssetId) {
        await concatFn(f1, f2, outF, p1, p2);
        const combinedProbe = await probeFn(outF);
        const concatValidation = validateConcatenatedOutput(p1, p2, combinedProbe);
        combinedDurationForCommit = combinedProbe.duration;
        console.info(
          `[Mux Mirror] Concatenação validada: ep1=${p1.duration}s, ep2=${p2.duration}s, concatenado=${combinedProbe.duration}s (dif=${concatValidation.diffSeconds.toFixed(3)}s, tol=${concatValidation.toleranceSeconds.toFixed(3)}s).`
        );
      } else {
        console.info(
          `[Mux Mirror] Asset Mux existente (${existingAssetId}) detectado. Pulando concatenação e reenvio.`
        );
      }
    }

    // 5. Upload to Mux with early persistence and idempotent recovery
    await updateProgress('uploading', 50);
    let assetIdForPolling = existingAssetId;

    if (assetIdForPolling) {
      console.info(`[Mux Mirror] Encontrado mux_asset_id persistido (${assetIdForPolling}). Pulando envio de bytes.`);
    } else {
      if (!uploadId) {
        const uploadRes = await createDirectUploadFn(job.id);
        if (!uploadRes.ok || !uploadRes.uploadId || !uploadRes.uploadUrl) {
          throw new Error(uploadRes.error || 'Falha ao gerar URL de upload direto no Mux.');
        }
        uploadId = uploadRes.uploadId;
        uploadUrl = uploadRes.uploadUrl;
        isFreshUpload = true;

        // EARLY PERSISTENCE of mux_upload_id BEFORE sending bytes, protected by fencing token
        const persistRes = await sql`
          UPDATE public.mux_mirror_jobs
          SET mux_upload_id = ${uploadId},
              mux_upload_status = 'waiting',
              mux_upload_offset = 0,
              mux_upload_created_at = COALESCE(mux_upload_created_at, now()),
              heartbeat_at = now(),
              updated_at = now()
          WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
          RETURNING id
        `;
        if (!Array.isArray(persistRes) || persistRes.length === 0) {
          throw new Error('Fencing token violation: lease perdida antes de iniciar upload dos bytes.');
        }
      }

      if (!uploadUrl) {
        const statusRes2 = await checkUploadStatusFn(uploadId);
        uploadUrl = statusRes2.uploadUrl || '';
        if (!uploadUrl) {
          throw new Error(statusRes2.error || 'Não foi possível obter a URL de upload direto do Mux.');
        }
      }

      await updateProgress('uploading', 60);
      await uploadResumableFn({
        filePath: outF,
        uploadUrl,
        jobId: job.id,
        leaseToken,
        sql,
        isFreshUpload,
      });

      // Poll Direct Upload until Mux creates the corresponding Asset ID
      let uploadPollAttempts = 30;
      while (uploadPollAttempts > 0) {
        const uploadCheck = await checkUploadStatusFn(uploadId);
        if (uploadCheck.ok && uploadCheck.status === 'asset_created' && uploadCheck.assetId) {
          assetIdForPolling = uploadCheck.assetId;
          break;
        }
        if (uploadCheck.ok && ['errored', 'cancelled', 'timed_out'].includes(uploadCheck.status ?? '')) {
          throw new Error(`Mux falhou ao finalizar Direct Upload (${uploadCheck.status}): ${uploadCheck.error || 'erro desconhecido'}`);
        }
        uploadPollAttempts--;
        if (uploadPollAttempts > 0) {
          await new Promise((r) => setTimeout(r, Math.min(2000, pollIntervalMs)));
        }
      }

      if (!assetIdForPolling) {
        throw new Error(`Timeout aguardando criação do asset a partir do Direct Upload (${uploadId}) no Mux.`);
      }

      const compUploadRes = await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_asset_id = ${assetIdForPolling},
            mux_upload_status = 'asset_created',
            mux_upload_completed_at = COALESCE(mux_upload_completed_at, now()),
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `;
      if (!Array.isArray(compUploadRes) || compUploadRes.length === 0) {
        throw new Error('Fencing token violation ao concluir upload e registrar mux_asset_id.');
      }
    }

    // 6. Poll Mux asset status
    await updateProgress('uploading', 80);
    let playbackId = '';
    let muxAssetId = '';
    let muxAssetStatus = '';
    let muxAssetDuration: number | undefined = undefined;
    let maxPolls = 60;
    while (maxPolls > 0) {
      const statusRes = await checkAssetStatusFn(assetIdForPolling);
      if (statusRes.ok && statusRes.status === 'ready' && statusRes.playbackId && statusRes.assetId) {
        if (typeof statusRes.duration !== 'number' || !Number.isFinite(statusRes.duration) || statusRes.duration <= 0) {
          throw new Error(
            `Asset Mux (${statusRes.assetId}) está ready mas retornou duração inválida: ${String(statusRes.duration)}.`
          );
        }
        playbackId = statusRes.playbackId;
        muxAssetId = statusRes.assetId;
        muxAssetStatus = statusRes.status;
        muxAssetDuration = statusRes.duration;
        break;
      }
      if (statusRes.status === 'errored') {
        throw new Error(`Mux reportou erro de processamento no asset: ${statusRes.error || 'erro desconhecido'}`);
      }
      maxPolls--;
      if (maxPolls > 0) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }

    if (!playbackId || !muxAssetId || muxAssetStatus !== 'ready' || !muxAssetDuration) {
      throw new Error('Timeout ou metadados incompletos aguardando processamento do asset no Mux.');
    }

    // 7. Validate intervals, build HLS clip URLs and save to database transactionally
    const committed = await commitCompletionFn({
      sql,
      jobId: job.id,
      episodeId1: job.episode_id_1,
      episodeId2: job.episode_id_2,
      leaseToken,
      muxAssetId,
      playbackId,
      assetStatus: muxAssetStatus,
      duration1: duration1!,
      duration2: duration2!,
      combinedDuration: combinedDurationForCommit,
      assetDuration: muxAssetDuration,
    });

    console.info(
      `Mux mirror job completed successfully. ep1=[${committed.intervals.episode1Start}, ${committed.intervals.episode1End}], ep2=[${committed.intervals.episode2Start}, ${committed.intervals.episode2End}].`
    );

    return {
      muxAssetId,
      playbackId,
      hls1: committed.hls1,
      hls2: committed.hls2,
      skippedDownload,
    };
  } finally {
    if (ownsTmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

async function main() {
  const jobId = (process.env.JOB_ID || '').trim();
  if (!jobId) {
    console.error('JOB_ID não informado.');
    process.exit(1);
  }

  const sql = getDb();
  const workerId = `gha_runner_${process.env.GITHUB_RUN_ID || crypto.randomBytes(4).toString('hex')}`;
  const leaseToken = crypto.randomBytes(16).toString('hex');

  // Acquire job atomically using CTE with FOR UPDATE SKIP LOCKED, allowing lease recovery for expired heartbeats
  const rows = await sql`
    WITH next_job AS (
      SELECT id
      FROM public.mux_mirror_jobs
      WHERE id = ${jobId}
        AND (
          status IN ('pending', 'failed')
          OR (status IN ('locked', 'downloading', 'concatenating', 'uploading') AND heartbeat_at < now() - interval '20 minutes')
        )
        AND attempt_count < max_attempts
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public.mux_mirror_jobs j
    SET 
      status = 'locked',
      worker_id = ${workerId},
      worker_lease_token = ${leaseToken},
      locked_at = now(),
      heartbeat_at = now(),
      started_at = COALESCE(started_at, now()),
      attempt_count = j.attempt_count + 1,
      progress_percent = 5,
      updated_at = now()
    FROM next_job
    WHERE j.id = next_job.id
    RETURNING j.*
  `;

  if (!Array.isArray(rows) || rows.length === 0) {
    console.error('Job não encontrado ou já em execução por outro worker válido.');
    process.exit(1);
  }

  const job = rows[0] as any;
  try {
    await executeMuxMirrorJob({
      sql,
      job,
      leaseToken,
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Mux mirror job failed:', errorMsg);
    try {
      await sql`
        UPDATE public.mux_mirror_jobs
        SET status = 'failed',
            error_message = ${errorMsg},
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
      `;
    } catch {}
    process.exit(1);
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((err) => {
    console.error('Fatal runner error:', err);
    process.exit(1);
  });
}

export const MAX_SUBTITLE_UPLOAD_BYTES = 512 * 1024; // 512 KB
export const SUBTITLE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export interface SuggestedSubtitleLanguage {
  lang: string;
  label: string;
}

export const SUGGESTED_SUBTITLE_LANGUAGES: readonly SuggestedSubtitleLanguage[] = [
  { lang: 'pt-BR', label: 'Português (Brasil)' },
  { lang: 'pt', label: 'Português' },
  { lang: 'en', label: 'Inglês' },
  { lang: 'es', label: 'Espanhol' },
  { lang: 'ja', label: 'Japonês' },
] as const;

export type SubtitleDecodeEncoding = 'utf-8' | 'windows-1252';

export type ConvertSrtResult =
  | {
      ok: true;
      vttContent: string;
      sizeBytes: number;
      cueCount: number;
      encoding: SubtitleDecodeEncoding;
    }
  | {
      ok: false;
      error: string;
    };

export function isValidSubtitleId(id: string | null | undefined): id is string {
  if (typeof id !== 'string') return false;
  return SUBTITLE_ID_REGEX.test(id.trim());
}

/**
 * Valida se o nome de arquivo ou pathname de URL termina com extensão ".srt".
 */
export function hasSrtExtension(filenameOrUrl: string | null | undefined): boolean {
  if (typeof filenameOrUrl !== 'string') return false;
  const trimmed = filenameOrUrl.trim();
  if (!trimmed) return false;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      return parsed.pathname.toLowerCase().endsWith('.srt');
    }
  } catch {
    return false;
  }
  const cleanPath = trimmed.split('?')[0]?.split('#')[0] ?? '';
  return cleanPath.toLowerCase().endsWith('.srt');
}

/**
 * Normaliza código de idioma BCP-47 simples (ex.: "pt-br" -> "pt-BR", "en_us" -> "en-US", "ja" -> "ja").
 */
export function normalizeBcp47Lang(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned || cleaned.length > 20) return null;
  const parts = cleaned.split('-');
  if (parts.length === 0 || parts.length > 3) return null;

  const language = parts[0]?.toLowerCase() ?? '';
  if (!/^[a-z]{2,3}$/.test(language)) return null;

  const normalized: string[] = [language];
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i] ?? '';
    if (!part) return null;
    if (/^[a-zA-Z]{2}$/.test(part)) {
      normalized.push(part.toUpperCase());
    } else if (/^[a-zA-Z]{4}$/.test(part)) {
      normalized.push(part[0].toUpperCase() + part.slice(1).toLowerCase());
    } else if (/^\d{3}$/.test(part)) {
      normalized.push(part);
    } else if (/^[a-zA-Z0-9]{2,8}$/.test(part)) {
      normalized.push(part.toLowerCase());
    } else {
      return null;
    }
  }

  return normalized.join('-');
}

/**
 * Sanitiza o rótulo exibido no menu do player (remove caracteres de controle e limita comprimento).
 */
export function sanitizeSubtitleLabel(
  raw: string | null | undefined,
  fallbackLang?: string | null
): string | null {
  const fromRaw = typeof raw === 'string'
    ? raw
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
    : '';

  if (fromRaw.length > 0) return fromRaw;

  if (fallbackLang) {
    const match = SUGGESTED_SUBTITLE_LANGUAGES.find(
      (item) => item.lang.toLowerCase() === fallbackLang.toLowerCase()
    );
    return match ? match.label : fallbackLang;
  }

  return null;
}

/**
 * Detecta conteúdo binário inválido (bytes NUL ou alta proporção de caracteres de controle).
 */
function isLikelyBinaryBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let controlCount = 0;
  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i];
    if (b === 0x00) {
      return true;
    }
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLen > 0.05;
}

/**
 * Decodifica bytes de legenda SRT em UTF-8 (estrito) com fallback seguro para Windows-1252.
 */
export function decodeSubtitleBytes(
  bytes: Uint8Array
): { ok: true; text: string; encoding: SubtitleDecodeEncoding } | { ok: false; error: string } {
  if (!bytes || bytes.length === 0) {
    return { ok: false, error: 'O arquivo de legenda está vazio.' };
  }
  if (bytes.length > MAX_SUBTITLE_UPLOAD_BYTES) {
    return {
      ok: false,
      error: `O arquivo de legenda excede o limite máximo de ${Math.round(MAX_SUBTITLE_UPLOAD_BYTES / 1024)} KB.`,
    };
  }
  if (isLikelyBinaryBytes(bytes)) {
    return { ok: false, error: 'Arquivo binário não suportado. Envie um arquivo .srt em texto.' };
  }

  // Rejeita UTF-16 BOM explícito caso chegue como binário/não-UTF-8
  if (
    bytes.length >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
  ) {
    return {
      ok: false,
      error: 'Codificação UTF-16 não suportada. Converta o arquivo .srt para UTF-8 ou Windows-1252.',
    };
  }

  let encoding: SubtitleDecodeEncoding = 'utf-8';
  let text: string;
  try {
    const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
    text = utf8Decoder.decode(bytes);
  } catch {
    try {
      const win1252Decoder = new TextDecoder('windows-1252', { fatal: false });
      text = win1252Decoder.decode(bytes);
      encoding = 'windows-1252';
    } catch {
      return {
        ok: false,
        error: 'Não foi possível decodificar o texto da legenda (use UTF-8 ou Windows-1252).',
      };
    }
  }

  if (text.includes('\u0000')) {
    return { ok: false, error: 'Arquivo binário não suportado. Envie um arquivo .srt em texto.' };
  }

  return { ok: true, text, encoding };
}

function decodeSafeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };

  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in named) {
      return named[lower];
    }
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && code !== 0x7f) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return '';
        }
      }
      return '';
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isInteger(code) && code >= 0x20 && code <= 0x10ffff && code !== 0x7f) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return '';
        }
      }
      return '';
    }
    return full;
  });
}

function escapeVttText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Sanitiza o texto de um cue SRT para uso seguro em WebVTT:
 * - Remove blocos ativos (<script>, <style>, <svg>, <math>, <iframe>, <object>, <embed>)
 * - Remove todas as tags HTML e atributos executáveis
 * - Remove códigos de estilo ASS/SSA ({\an8}, {\pos(...)}, etc.)
 * - Trata entidades HTML com segurança e escapa <, >, & para WebVTT puro (sem markup ativo)
 */
export function sanitizeCueText(rawLine: string): string {
  let text = rawLine.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

  // Decodifica uma vez antes para neutralizar payloads ofuscados via entidades (ex.: &lt;script&gt;...&lt;/script&gt;)
  text = decodeSafeHtmlEntities(text);

  // Remove blocos ativos inteiros (incluindo conteúdo interno)
  text = text.replace(
    /<\s*(script|style|svg|math|iframe|object|embed|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    ''
  );
  // Remove tags soltas de abertura desses elementos com eventual payload
  text = text.replace(
    /<\s*\/?\s*(script|style|svg|math|iframe|object|embed|noscript|template)\b[^>]*>/gi,
    ''
  );

  // Remove quaisquer outras tags HTML e atributos executáveis (mantendo apenas o texto)
  text = text.replace(/<\/?[a-zA-Z!/?][^>]*>/g, '');

  // Remove overrides ASS/SSA comuns em legendas de anime (ex.: {\an8}, {\i1}, {\pos(1,2)})
  text = text.replace(/\{\\[^}\n]{1,80}\}/g, '');

  // Neutraliza eventual URL javascript:/vbscript:/data: em texto isolado caso sobre de atributo malformado
  text = text.replace(/\b(?:javascript|vbscript)\s*:/gi, '');

  // Normaliza espaços internos preservando pontuação e acentos
  text = text.replace(/[ \t]+/g, ' ').trim();

  // Escapa caracteres especiais para que o WebVTT nunca interprete tags/markup ativos no player
  return escapeVttText(text);
}

const SRT_TIMESTAMP_LINE_REGEX =
  /^(\d{2,3}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2,3}):(\d{2}):(\d{2})[,.](\d{3})(?:\s+.*)?$/;

function parseTimestampToMs(
  hoursStr: string,
  minutesStr: string,
  secondsStr: string,
  msStr: string
): number | null {
  const hours = Number.parseInt(hoursStr, 10);
  const minutes = Number.parseInt(minutesStr, 10);
  const seconds = Number.parseInt(secondsStr, 10);
  const ms = Number.parseInt(msStr, 10);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds) ||
    !Number.isInteger(ms)
  ) {
    return null;
  }
  if (hours < 0 || hours > 99 || minutes < 0 || minutes >= 60 || seconds < 0 || seconds >= 60 || ms < 0 || ms >= 1000) {
    return null;
  }
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

function formatVttTimestamp(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function looksLikeHtmlOrXmlDocument(text: string): boolean {
  const head = text.trimStart().slice(0, 512).toLowerCase();
  if (
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<body') ||
    head.startsWith('<script') ||
    head.startsWith('<svg') ||
    head.startsWith('<?xml') ||
    head.startsWith('{') ||
    head.startsWith('[')
  ) {
    return true;
  }
  const hasTimestamp = /\d{2,3}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2,3}:\d{2}:\d{2}[,.]\d{3}/.test(text);
  if (!hasTimestamp && /<\s*(html|head|body|script|svg)\b/i.test(head)) {
    return true;
  }
  return false;
}

/**
 * Converte conteúdo SRT (bytes ou string) em WebVTT seguro e validado.
 */
export function convertSrtToVtt(input: Uint8Array | string): ConvertSrtResult {
  let rawText: string;
  let encoding: SubtitleDecodeEncoding = 'utf-8';

  if (typeof input === 'string') {
    const byteLength = Buffer.byteLength(input, 'utf8');
    if (byteLength === 0) {
      return { ok: false, error: 'O arquivo de legenda está vazio.' };
    }
    if (byteLength > MAX_SUBTITLE_UPLOAD_BYTES) {
      return {
        ok: false,
        error: `O arquivo de legenda excede o limite máximo de ${Math.round(MAX_SUBTITLE_UPLOAD_BYTES / 1024)} KB.`,
      };
    }
    if (input.includes('\u0000')) {
      return { ok: false, error: 'Arquivo binário não suportado. Envie um arquivo .srt em texto.' };
    }
    rawText = input;
  } else {
    const decoded = decodeSubtitleBytes(input);
    if (!decoded.ok) {
      return decoded;
    }
    rawText = decoded.text;
    encoding = decoded.encoding;
  }

  // Remove BOM UTF-8 e normaliza quebras de linha CRLF / CR -> LF
  const normalized = rawText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!normalized) {
    return { ok: false, error: 'O arquivo de legenda está vazio.' };
  }

  if (looksLikeHtmlOrXmlDocument(normalized)) {
    return {
      ok: false,
      error: 'O conteúdo recebido parece ser HTML/XML/JSON, não um arquivo .srt válido.',
    };
  }

  // Se o usuário enviou um arquivo que já começa com WEBVTT em vez de SRT, rejeita pela regra estrita de SRT
  if (/^WEBVTT(?:\s|$)/i.test(normalized)) {
    return {
      ok: false,
      error: 'Envie um arquivo no formato .srt válido (não WebVTT).',
    };
  }

  const blocks = normalized.split(/\n{2,}/);
  const cues: Array<{ startMs: number; endMs: number; lines: string[] }> = [];
  let sawTimestampLine = false;
  let invalidTimestampCount = 0;

  for (const rawBlock of blocks) {
    const blockLines = rawBlock
      .split('\n')
      .map((line) => line.replace(/\r/g, ''));
    // Remove linhas vazias nas extremidades do bloco
    while (blockLines.length > 0 && blockLines[0].trim() === '') blockLines.shift();
    while (blockLines.length > 0 && blockLines[blockLines.length - 1].trim() === '') blockLines.pop();
    if (blockLines.length === 0) continue;

    let timeLineIndex = 0;
    if (/^\d+$/.test(blockLines[0].trim())) {
      timeLineIndex = 1;
    }

    const timeLine = blockLines[timeLineIndex]?.trim() ?? '';
    if (!timeLine) {
      continue;
    }

    const match = SRT_TIMESTAMP_LINE_REGEX.exec(timeLine);
    if (!match) {
      if (timeLine.includes('-->')) {
        invalidTimestampCount += 1;
      }
      continue;
    }

    sawTimestampLine = true;
    const startMs = parseTimestampToMs(match[1], match[2], match[3], match[4]);
    const endMs = parseTimestampToMs(match[5], match[6], match[7], match[8]);
    if (startMs === null || endMs === null || endMs <= startMs) {
      invalidTimestampCount += 1;
      continue;
    }

    const rawCueText = blockLines.slice(timeLineIndex + 1).join('\n');
    const sanitizedLines = rawCueText
      .replace(
        /<\s*(script|style|svg|math|iframe|object|embed|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
        ''
      )
      .split('\n')
      .map((line) => sanitizeCueText(line))
      .filter((line) => line.length > 0);

    if (sanitizedLines.length === 0) {
      continue;
    }

    cues.push({
      startMs,
      endMs,
      lines: sanitizedLines,
    });
  }

  if (!sawTimestampLine || cues.length === 0) {
    if (invalidTimestampCount > 0) {
      return {
        ok: false,
        error: 'Timestamps inválidos encontrados no arquivo .srt. Verifique o formato HH:MM:SS,mmm --> HH:MM:SS,mmm.',
      };
    }
    return {
      ok: false,
      error: 'Nenhum trecho de legenda válido foi encontrado no arquivo .srt.',
    };
  }

  if (invalidTimestampCount > 0 && invalidTimestampCount >= cues.length) {
    return {
      ok: false,
      error: 'O arquivo .srt contém muitos timestamps inválidos.',
    };
  }

  // Garante ordenação cronológica estável em casos com múltiplos cues fora de ordem
  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const body = cues
    .map((cue) => `${formatVttTimestamp(cue.startMs)} --> ${formatVttTimestamp(cue.endMs)}\n${cue.lines.join('\n')}`)
    .join('\n\n');

  const vttContent = `WEBVTT\n\n${body}\n`;
  const sizeBytes = Buffer.byteLength(vttContent, 'utf8');

  if (sizeBytes > MAX_SUBTITLE_UPLOAD_BYTES) {
    return {
      ok: false,
      error: `A legenda convertida excede o limite máximo de ${Math.round(MAX_SUBTITLE_UPLOAD_BYTES / 1024)} KB.`,
    };
  }

  return {
    ok: true,
    vttContent,
    sizeBytes,
    cueCount: cues.length,
    encoding,
  };
}

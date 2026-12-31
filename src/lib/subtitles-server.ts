import crypto from 'node:crypto';
import { verifyAdminRequest } from '@/lib/auth';
import {
  createEpisodeSubtitle,
  deleteEpisodeSubtitle,
  getEpisodeById,
  getEpisodeSubtitleMetaById,
  getSubtitleById,
  isDatabaseConfigured,
  listEpisodeSubtitles,
  updateEpisodeSubtitle,
  type EpisodeSubtitleMeta,
  type EpisodeSubtitleRecord,
} from '@/lib/db';
import {
  isValidEpisodeIdFormat,
  verifyEpisodeIdReservationToken,
} from '@/lib/episode-reservation';
import { assertSafeExternalUrl } from '@/lib/ssrf';
import {
  convertSrtToVtt,
  hasSrtExtension,
  isValidSubtitleId,
  MAX_SUBTITLE_UPLOAD_BYTES,
  normalizeBcp47Lang,
  sanitizeSubtitleLabel,
} from '@/lib/subtitles';
import type { AdminSubtitleTrack } from '@/lib/types';

const SUBTITLE_UPLOAD_WINDOW_MS = 60_000;
const SUBTITLE_UPLOAD_MAX_PER_WINDOW = 30;
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const EXTERNAL_SRT_TIMEOUT_MS = 8_000;
const EXTERNAL_SRT_MAX_REDIRECTS = 3;

const recentSubtitleRequests = new Map<string, { count: number; firstAt: number }>();

async function invalidatePublicEpisodeCache(episodeId: string): Promise<void> {
  try {
    const { getPlayerD1Binding } = await import('./cloudflare-player-env.server');
    const database = getPlayerD1Binding();
    if (!database) return;
    await database.prepare('DELETE FROM episode_cache WHERE episode_id = ?1').bind(episodeId).run();
  } catch {
    // A expiração curta do cache limita dados antigos quando o D1 estiver indisponível.
  }
}

export function resetSubtitleRateLimitForTests(): void {
  recentSubtitleRequests.clear();
}

function getClientRateKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim() || request.headers.get('x-real-ip')?.trim() || 'unknown';
  return `sub:${ip}`;
}

function checkSubtitleRateLimit(clientKey: string): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const entry = recentSubtitleRequests.get(clientKey);
  if (!entry || now - entry.firstAt > SUBTITLE_UPLOAD_WINDOW_MS) {
    recentSubtitleRequests.set(clientKey, { count: 1, firstAt: now });
    return { allowed: true };
  }
  if (entry.count >= SUBTITLE_UPLOAD_MAX_PER_WINDOW) {
    const retryAfterSeconds = Math.max(1, Math.ceil((SUBTITLE_UPLOAD_WINDOW_MS - (now - entry.firstAt)) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  entry.count += 1;
  return { allowed: true };
}

function toAdminSubtitleTrack(row: EpisodeSubtitleMeta): AdminSubtitleTrack {
  return {
    id: row.id,
    episodeId: row.episode_id,
    lang: row.lang,
    label: row.label,
    sourceType: row.source_type,
    externalUrl: row.external_url,
    sizeBytes: row.size_bytes,
    isDefault: row.is_default,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Valida estritamente URLs externas para busca de SRT:
 * - Somente HTTPS
 * - Usa assertSafeExternalUrl() (bloqueia localhost, privados, link-local, metadata)
 * - Bloqueia adicionalmente IPv4-mapped IPv6 (ex.: ::ffff:127.0.0.1) e hostnames entre colchetes
 */
export function assertSafeHttpsSubtitleUrl(rawUrl: string): URL {
  const parsed = assertSafeExternalUrl(rawUrl);
  if (parsed.protocol.toLowerCase() !== 'https:') {
    throw new Error('Apenas URLs HTTPS são permitidas para legendas externas.');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host.includes('::ffff:')) {
    throw new Error('Endereço IPv6 mapeado não permitido para legendas externas.');
  }
  if (host === '0.0.0.0' || host === '::' || host === '::1') {
    throw new Error('Endereço de loopback ou reservado não permitido.');
  }
  return parsed;
}

async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const declaredLen = response.headers.get('content-length');
  if (declaredLen) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error(`O arquivo de legenda excede o limite máximo de ${Math.round(maxBytes / 1024)} KB.`);
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`O arquivo de legenda excede o limite máximo de ${Math.round(maxBytes / 1024)} KB.`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      total += value.length;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignora
        }
        throw new Error(`O arquivo de legenda excede o limite máximo de ${Math.round(maxBytes / 1024)} KB.`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignora
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export interface FetchExternalSrtOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
}

/**
 * Busca um arquivo .srt externo em HTTPS validando cada hop de redirecionamento,
 * com timeout curto, limite de bytes e sem confiar no Content-Type retornado.
 */
export async function fetchExternalSrtSafely(
  rawUrl: string,
  options: FetchExternalSrtOptions = {}
): Promise<{ finalUrl: string; bytes: Uint8Array }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? EXTERNAL_SRT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? EXTERNAL_SRT_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? MAX_SUBTITLE_UPLOAD_BYTES;

  let currentUrl = assertSafeHttpsSubtitleUrl(rawUrl).toString();
  const visited = new Set<string>([currentUrl]);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validatedUrl = assertSafeHttpsSubtitleUrl(currentUrl);
      const response = await fetchImpl(validatedUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'text/plain, application/x-subrip, text/vtt, */*;q=0.5',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // ignora
          }
        }
        if (!location) {
          throw new Error('Redirecionamento externo sem cabeçalho Location.');
        }
        if (hop === maxRedirects) {
          throw new Error(`Número máximo de redirecionamentos (${maxRedirects}) excedido.`);
        }
        const nextUrl = assertSafeHttpsSubtitleUrl(
          new URL(location, validatedUrl).toString()
        ).toString();
        if (visited.has(nextUrl)) {
          throw new Error('Loop de redirecionamento detectado ao buscar legenda externa.');
        }
        visited.add(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      if (!response.ok) {
        throw new Error(`Falha ao baixar legenda externa (HTTP ${response.status}).`);
      }

      const finalUrl = response.url
        ? assertSafeHttpsSubtitleUrl(response.url).toString()
        : validatedUrl.toString();

      const bytes = await readResponseBytesWithLimit(response, maxBytes);
      return { finalUrl, bytes };
    }

    throw new Error('Falha ao seguir redirecionamentos da legenda externa.');
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Tempo limite esgotado ao buscar a legenda externa.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export interface AdminSubtitlesDeps {
  verifyAdmin?: typeof verifyAdminRequest;
  isDbConfigured?: () => boolean;
  verifyEpisodeExists?: (episodeId: string) => Promise<boolean>;
  verifyReservation?: typeof verifyEpisodeIdReservationToken;
  listSubtitles?: typeof listEpisodeSubtitles;
  getSubtitleMeta?: typeof getEpisodeSubtitleMetaById;
  createSubtitle?: typeof createEpisodeSubtitle;
  updateSubtitle?: typeof updateEpisodeSubtitle;
  deleteSubtitle?: typeof deleteEpisodeSubtitle;
  fetchExternalSrt?: (url: string) => Promise<{ finalUrl: string; bytes: Uint8Array }>;
  enableRateLimit?: boolean;
}

export async function handleAdminSubtitlesRequest(
  request: Request,
  deps: AdminSubtitlesDeps = {}
): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST') {
    return Response.json(
      { ok: false, error: 'Método não permitido. Use POST.' },
      { status: 405, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const checkAdmin = deps.verifyAdmin ?? verifyAdminRequest;
  const auth = checkAdmin(request);

  if (!auth.sameOrigin) {
    return Response.json(
      { ok: false, error: 'Origem da requisição não permitida.' },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (!auth.authenticated) {
    return Response.json(
      { ok: false, error: 'Sessão administrativa expirada ou não autenticada.' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (deps.enableRateLimit !== false) {
    const rate = checkSubtitleRateLimit(getClientRateKey(request));
    if (!rate.allowed) {
      return Response.json(
        { ok: false, error: 'Muitas operações consecutivas de legenda. Aguarde alguns segundos.' },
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

  const dbReady = deps.isDbConfigured ? deps.isDbConfigured() : isDatabaseConfigured();
  const verifyReservation = deps.verifyReservation ?? verifyEpisodeIdReservationToken;
  const verifyExists =
    deps.verifyEpisodeExists ?? (async (id: string) => Boolean(await getEpisodeById(id)));
  const listFn = deps.listSubtitles ?? listEpisodeSubtitles;
  const getMetaFn = deps.getSubtitleMeta ?? getEpisodeSubtitleMetaById;
  const createFn = deps.createSubtitle ?? createEpisodeSubtitle;
  const updateFn = deps.updateSubtitle ?? updateEpisodeSubtitle;
  const deleteFn = deps.deleteSubtitle ?? deleteEpisodeSubtitle;
  const fetchSrt = deps.fetchExternalSrt ?? ((url: string) => fetchExternalSrtSafely(url));

  const contentTypeRaw = request.headers.get('content-type') ?? '';
  const mediaType = contentTypeRaw.split(';')[0]?.trim().toLowerCase() ?? '';

  // 1) Upload multipart/form-data (.srt)
  if (mediaType === 'multipart/form-data') {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredSize = Number.parseInt(contentLengthHeader, 10);
      if (
        Number.isFinite(declaredSize) &&
        declaredSize > MAX_SUBTITLE_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES
      ) {
        return Response.json(
          {
            ok: false,
            error: `Arquivo excede o limite máximo de ${Math.round(MAX_SUBTITLE_UPLOAD_BYTES / 1024)} KB.`,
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
        { ok: false, error: 'Envio inválido. Utilize multipart/form-data com arquivo .srt.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const fileEntry = formData.get('file');
    if (!fileEntry || typeof fileEntry === 'string' || typeof fileEntry.arrayBuffer !== 'function') {
      return Response.json(
        { ok: false, error: 'Arquivo .srt ausente no envio.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const fileName = typeof (fileEntry as File).name === 'string' ? (fileEntry as File).name : '';
    if (!hasSrtExtension(fileName)) {
      return Response.json(
        { ok: false, error: 'Extensão inválida. Envie exclusivamente arquivos .srt.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (fileEntry.size <= 0 || fileEntry.size > MAX_SUBTITLE_UPLOAD_BYTES) {
      return Response.json(
        {
          ok: false,
          error: `Arquivo inválido ou excede o limite de ${Math.round(MAX_SUBTITLE_UPLOAD_BYTES / 1024)} KB.`,
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    const converted = convertSrtToVtt(bytes);
    if (!converted.ok) {
      return Response.json(
        { ok: false, error: converted.error },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const stageOnly = String(formData.get('stageOnly') ?? '').trim() === 'true';
    const rawEpisodeId = String(formData.get('episodeId') ?? '').trim();
    const rawReservationToken = String(formData.get('reservationToken') ?? '').trim();
    const rawSubtitleId = String(formData.get('subtitleId') ?? '').trim();
    const lang = normalizeBcp47Lang(String(formData.get('lang') ?? ''));
    if (!lang) {
      return Response.json(
        { ok: false, error: 'Informe um código de idioma BCP-47 válido (ex.: pt-BR, en, es, ja).' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const label = sanitizeSubtitleLabel(String(formData.get('label') ?? ''), lang);
    if (!label) {
      return Response.json(
        { ok: false, error: 'Informe um rótulo válido para a legenda.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const isDefault = String(formData.get('isDefault') ?? '').trim().toLowerCase() === 'true';

    if (stageOnly) {
      if (rawReservationToken) {
        if (!isValidEpisodeIdFormat(rawEpisodeId) || !verifyReservation(rawEpisodeId, rawReservationToken)) {
          return Response.json(
            { ok: false, error: 'Reserva de ID inválida ou expirada para legenda.' },
            { status: 400, headers: { 'Cache-Control': 'no-store' } }
          );
        }
      }
      return Response.json(
        {
          ok: true,
          staged: {
            lang,
            label,
            sourceType: 'upload',
            externalUrl: null,
            sizeBytes: converted.sizeBytes,
            cueCount: converted.cueCount,
            encoding: converted.encoding,
            isDefault,
          },
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (!dbReady) {
      return Response.json(
        { ok: false, error: 'Banco de dados não configurado.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (rawSubtitleId) {
      if (!isValidSubtitleId(rawSubtitleId)) {
        return Response.json(
          { ok: false, error: 'ID de legenda inválido.' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const updated = await updateFn(rawSubtitleId, {
        lang,
        label,
        is_default: isDefault,
        source_type: 'upload',
        external_url: null,
        vtt_content: converted.vttContent,
        size_bytes: converted.sizeBytes,
      });
      if (!updated) {
        return Response.json(
          { ok: false, error: 'Legenda não encontrada para substituição.' },
          { status: 404, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      await invalidatePublicEpisodeCache(updated.episode_id);
      await invalidatePublicEpisodeCache(updated.episode_id);
      return Response.json(
        {
          ok: true,
          subtitle: toAdminSubtitleTrack(updated),
          cueCount: converted.cueCount,
          encoding: converted.encoding,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (!isValidEpisodeIdFormat(rawEpisodeId)) {
      return Response.json(
        { ok: false, error: 'ID de episódio inválido.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const exists = await verifyExists(rawEpisodeId);
    if (!exists) {
      return Response.json(
        { ok: false, error: 'Episódio não encontrado. Salve o episódio antes de persistir a legenda.' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const created = await createFn({
      episode_id: rawEpisodeId,
      lang,
      label,
      source_type: 'upload',
      external_url: null,
      vtt_content: converted.vttContent,
      size_bytes: converted.sizeBytes,
      is_default: isDefault,
    });

    await invalidatePublicEpisodeCache(created.episode_id);
    await invalidatePublicEpisodeCache(created.episode_id);
    return Response.json(
      {
        ok: true,
        subtitle: toAdminSubtitleTrack(created),
        cueCount: converted.cueCount,
        encoding: converted.encoding,
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // 2) Operações JSON (list, create_url, stage_url, update, delete)
  if (mediaType !== 'application/json') {
    return Response.json(
      { ok: false, error: 'Content-Type inválido. Use multipart/form-data ou application/json.' },
      { status: 415, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON inválido.');
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return Response.json(
      { ok: false, error: 'Corpo JSON inválido.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const action = String(body.action ?? '').trim();

  if (action === 'list') {
    const episodeId = String(body.episodeId ?? '').trim();
    if (!isValidEpisodeIdFormat(episodeId)) {
      return Response.json(
        { ok: false, error: 'ID de episódio inválido.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (!dbReady) {
      return Response.json(
        { ok: true, subtitles: [] },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const rows = await listFn(episodeId);
    return Response.json(
      { ok: true, subtitles: rows.map(toAdminSubtitleTrack) },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (action === 'stage_url' || action === 'create_url') {
    const rawUrl = String(body.url ?? '').trim();
    const rawEpisodeId = String(body.episodeId ?? '').trim();
    const rawReservationToken = String(body.reservationToken ?? '').trim();
    const rawSubtitleId = String(body.subtitleId ?? '').trim();
    const isDefault = Boolean(body.isDefault);

    const lang = normalizeBcp47Lang(String(body.lang ?? ''));
    if (!lang) {
      return Response.json(
        { ok: false, error: 'Informe um código de idioma BCP-47 válido (ex.: pt-BR, en, es, ja).' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const label = sanitizeSubtitleLabel(String(body.label ?? ''), lang);
    if (!label) {
      return Response.json(
        { ok: false, error: 'Informe um rótulo válido para a legenda.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    let safeUrl: URL;
    try {
      safeUrl = assertSafeHttpsSubtitleUrl(rawUrl);
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : 'URL externa inválida.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (!hasSrtExtension(safeUrl.toString())) {
      return Response.json(
        { ok: false, error: 'A URL externa deve apontar para um arquivo .srt.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (action === 'stage_url' && rawReservationToken) {
      if (!isValidEpisodeIdFormat(rawEpisodeId) || !verifyReservation(rawEpisodeId, rawReservationToken)) {
        return Response.json(
          { ok: false, error: 'Reserva de ID inválida ou expirada para legenda.' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    if (action === 'create_url') {
      if (!dbReady) {
        return Response.json(
          { ok: false, error: 'Banco de dados não configurado.' },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (rawSubtitleId) {
        if (!isValidSubtitleId(rawSubtitleId)) {
          return Response.json(
            { ok: false, error: 'ID de legenda inválido.' },
            { status: 400, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        const existingMeta = await getMetaFn(rawSubtitleId);
        if (!existingMeta) {
          return Response.json(
            { ok: false, error: 'Legenda não encontrada para substituição.' },
            { status: 404, headers: { 'Cache-Control': 'no-store' } }
          );
        }
      } else {
        if (!isValidEpisodeIdFormat(rawEpisodeId)) {
          return Response.json(
            { ok: false, error: 'ID de episódio inválido.' },
            { status: 400, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        const exists = await verifyExists(rawEpisodeId);
        if (!exists) {
          return Response.json(
            { ok: false, error: 'Episódio não encontrado. Salve o episódio antes de persistir a legenda.' },
            { status: 404, headers: { 'Cache-Control': 'no-store' } }
          );
        }
      }
    }

    let downloaded: { finalUrl: string; bytes: Uint8Array };
    try {
      downloaded = await fetchSrt(safeUrl.toString());
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : 'Falha ao buscar legenda externa.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const converted = convertSrtToVtt(downloaded.bytes);
    if (!converted.ok) {
      return Response.json(
        { ok: false, error: converted.error },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (action === 'stage_url') {
      return Response.json(
        {
          ok: true,
          staged: {
            lang,
            label,
            sourceType: 'external_url',
            externalUrl: safeUrl.toString(),
            sizeBytes: converted.sizeBytes,
            cueCount: converted.cueCount,
            encoding: converted.encoding,
            isDefault,
          },
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (rawSubtitleId) {
      const updated = await updateFn(rawSubtitleId, {
        lang,
        label,
        is_default: isDefault,
        source_type: 'external_url',
        external_url: safeUrl.toString(),
        vtt_content: converted.vttContent,
        size_bytes: converted.sizeBytes,
      });
      if (!updated) {
        return Response.json(
          { ok: false, error: 'Legenda não encontrada para substituição.' },
          { status: 404, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        {
          ok: true,
          subtitle: toAdminSubtitleTrack(updated),
          cueCount: converted.cueCount,
          encoding: converted.encoding,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const created = await createFn({
      episode_id: rawEpisodeId,
      lang,
      label,
      source_type: 'external_url',
      external_url: safeUrl.toString(),
      vtt_content: converted.vttContent,
      size_bytes: converted.sizeBytes,
      is_default: isDefault,
    });

    return Response.json(
      {
        ok: true,
        subtitle: toAdminSubtitleTrack(created),
        cueCount: converted.cueCount,
        encoding: converted.encoding,
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (action === 'update') {
    const subtitleId = String(body.subtitleId ?? '').trim();
    if (!isValidSubtitleId(subtitleId)) {
      return Response.json(
        { ok: false, error: 'ID de legenda inválido.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (!dbReady) {
      return Response.json(
        { ok: false, error: 'Banco de dados não configurado.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const patch: Parameters<typeof updateEpisodeSubtitle>[1] = {};
    if (body.lang !== undefined) {
      const lang = normalizeBcp47Lang(String(body.lang ?? ''));
      if (!lang) {
        return Response.json(
          { ok: false, error: 'Código de idioma BCP-47 inválido.' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      patch.lang = lang;
    }
    if (body.label !== undefined) {
      const label = sanitizeSubtitleLabel(String(body.label ?? ''), patch.lang ?? undefined);
      if (!label) {
        return Response.json(
          { ok: false, error: 'Rótulo de legenda inválido.' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      patch.label = label;
    }
    if (body.isDefault !== undefined) {
      patch.is_default = Boolean(body.isDefault);
    }
    if (body.sortOrder !== undefined && typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)) {
      patch.sort_order = Math.max(0, Math.floor(body.sortOrder));
    }

    const updated = await updateFn(subtitleId, patch);
    if (!updated) {
      return Response.json(
        { ok: false, error: 'Legenda não encontrada.' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    await invalidatePublicEpisodeCache(updated.episode_id);
    return Response.json(
      { ok: true, subtitle: toAdminSubtitleTrack(updated) },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (action === 'delete') {
    const subtitleId = String(body.subtitleId ?? '').trim();
    if (!isValidSubtitleId(subtitleId)) {
      return Response.json(
        { ok: false, error: 'ID de legenda inválido.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (!dbReady) {
      return Response.json(
        { ok: false, error: 'Banco de dados não configurado.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const existingMeta = await getMetaFn(subtitleId);
    const deleted = await deleteFn(subtitleId);
    if (!deleted) {
      return Response.json(
        { ok: false, error: 'Legenda não encontrada.' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (existingMeta) await invalidatePublicEpisodeCache(existingMeta.episode_id);
    return Response.json(
      { ok: true },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return Response.json(
    { ok: false, error: 'Ação de legenda inválida.' },
    { status: 400, headers: { 'Cache-Control': 'no-store' } }
  );
}

export interface PublicSubtitleVttDeps {
  isDbConfigured?: () => boolean;
  getSubtitleById?: (id: string) => Promise<EpisodeSubtitleRecord | null>;
}

/**
 * Rota pública same-origin para servir exclusivamente o conteúdo WebVTT já salvo no banco.
 * Nunca aceita URLs arbitrárias, nunca retorna HTML e nunca expõe external_url.
 */
export async function handlePublicSubtitleVttRequest(
  rawIdParam: string | undefined,
  deps: PublicSubtitleVttDeps = {}
): Promise<Response> {
  const baseHeaders = {
    'X-Content-Type-Options': 'nosniff',
  };

  const cleanedParam = String(rawIdParam ?? '').trim().replace(/\.vtt$/i, '');
  if (!isValidSubtitleId(cleanedParam)) {
    return new Response('Legenda inválida.', {
      status: 400,
      headers: {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const dbReady = deps.isDbConfigured ? deps.isDbConfigured() : isDatabaseConfigured();
  if (!dbReady) {
    return new Response('Banco de dados não configurado.', {
      status: 503,
      headers: {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const fetchById = deps.getSubtitleById ?? getSubtitleById;
  let record: EpisodeSubtitleRecord | null;
  try {
    record = await fetchById(cleanedParam);
  } catch {
    return new Response('Falha ao carregar legenda.', {
      status: 500,
      headers: {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (!record || !record.vtt_content || !record.vtt_content.startsWith('WEBVTT')) {
    return new Response('Legenda não encontrada.', {
      status: 404,
      headers: {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  const etag = `"${crypto.createHash('sha256').update(record.vtt_content).digest('hex').slice(0, 16)}"`;

  return new Response(record.vtt_content, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
      ETag: etag,
    },
  });
}

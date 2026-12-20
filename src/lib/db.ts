import crypto from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import {
  buildDubbedEpisodeTitle,
  sanitizeAnimeName,
  sanitizeEpisodeNumber,
} from '@/lib/anime-library';
import { validateOpeningSecondsPair } from '@/lib/opening-skip';
import type {
  DatabaseDiagnosisCode,
  DatabaseDiagnosticResult,
  DatabaseEnvDiagnostic,
  DatabaseQueryDiagnostic,
  SanitizedDbError,
} from '@/lib/types';
import { planEpisodeSlotInsertion } from '@/lib/batch-import';
import {
  deriveKindFromExtension,
  type ExplicitSourceKind,
  isBlockedBlobUrl,
  isDirectMediaUrl,
  MAX_VIDEO_SOURCE_URL_LENGTH,
  normalizeExplicitSourceKind,
  validateHttpUrl,
  validateVideoSourceUrl,
} from '@/lib/video-sources';
import { resolveVideoInputUrl } from '@/lib/r2-resolver';
import { buildValidatedMuxJobView, type MuxJobStatusView } from '@/lib/mux-clipping';
import { assertValidMuxJobSourceUrl } from '@/lib/mux-source-url';

export interface PlayerEpisode {
  id: string;
  anime_name: string | null;
  episode_number: string | null;
  opening_start_seconds: number | null;
  opening_end_seconds: number | null;
  title: string;
  poster_url: string;
  video_url: string;
  video_url_2: string | null;
  video_url_3: string | null;
  video_url_4: string | null;
  video_url_5: string | null;
  video_url_480p?: string | null;
  video_url_720p?: string | null;
  video_url_1080p?: string | null;
  audio_url: string | null;
  audio_url_2: string | null;
  audio_url_3: string | null;
  audio_url_4: string | null;
  audio_url_5: string | null;
  source_kind: ExplicitSourceKind | null;
  source_kind_2: ExplicitSourceKind | null;
  source_kind_3: ExplicitSourceKind | null;
  source_kind_4: ExplicitSourceKind | null;
  source_kind_5: ExplicitSourceKind | null;
  force_proxy: boolean | null;
  force_proxy_2: boolean | null;
  force_proxy_3: boolean | null;
  force_proxy_4: boolean | null;
  force_proxy_5: boolean | null;
  is_mirror: boolean | null;
  is_mirror_2: boolean | null;
  is_mirror_3: boolean | null;
  is_mirror_4: boolean | null;
  is_mirror_5: boolean | null;
  source_referer?: string | null;
  source_referer_2?: string | null;
  source_referer_3?: string | null;
  source_referer_4?: string | null;
  source_referer_5?: string | null;
  created_at: string;
  updated_at: string;
}

export interface EpisodeWriteInput {
  anime_name?: string | null;
  episode_number?: string | null;
  opening_start_seconds?: number | null;
  opening_end_seconds?: number | null;
  title: string;
  poster_url: string;
  video_url: string;
  video_url_2?: string | null;
  video_url_3?: string | null;
  video_url_4?: string | null;
  video_url_5?: string | null;
  video_url_480p?: string | null;
  video_url_720p?: string | null;
  video_url_1080p?: string | null;
  audio_url?: string | null;
  audio_url_2?: string | null;
  audio_url_3?: string | null;
  audio_url_4?: string | null;
  audio_url_5?: string | null;
  source_kind?: ExplicitSourceKind | '' | null;
  source_kind_2?: ExplicitSourceKind | '' | null;
  source_kind_3?: ExplicitSourceKind | '' | null;
  source_kind_4?: ExplicitSourceKind | '' | null;
  source_kind_5?: ExplicitSourceKind | '' | null;
  force_proxy?: boolean | null;
  force_proxy_2?: boolean | null;
  force_proxy_3?: boolean | null;
  force_proxy_4?: boolean | null;
  force_proxy_5?: boolean | null;
  source_referer?: string | null;
  source_referer_2?: string | null;
  source_referer_3?: string | null;
  source_referer_4?: string | null;
  source_referer_5?: string | null;
}

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super('DATABASE_URL do Neon não está configurada no ambiente do servidor.');
    this.name = 'DatabaseNotConfiguredError';
  }
}

export function isDatabaseConfigured(): boolean {
  const url = process.env.DATABASE_URL?.trim();
  return Boolean(url && /^postgres(?:ql)?:\/\//i.test(url));
}

export function getSql() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new DatabaseNotConfiguredError();
  }
  return neon(databaseUrl);
}

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export function generateEpisodeId(length = 21): string {
  const bytes = crypto.randomBytes(length);
  let id = '';
  for (let i = 0; i < length; i++) {
    id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return id;
}

export interface SanitizeEpisodeOptions {
  hasPersistedFallbackSources?: boolean;
  allowEmptyAllSources?: boolean;
}

export function sanitizeEpisodeInput(
  input: EpisodeWriteInput,
  options: SanitizeEpisodeOptions = {}
): EpisodeWriteInput {
  const animeName = sanitizeAnimeName(input.anime_name);
  if (animeName && animeName.length > 160) {
    throw new Error('O nome do anime deve ter no máximo 160 caracteres.');
  }

  const episodeNumber = sanitizeEpisodeNumber(input.episode_number);
  if (episodeNumber && episodeNumber.length > 32) {
    throw new Error('O número do episódio deve ter no máximo 32 caracteres.');
  }

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title.length > 200) {
    throw new Error('O título do episódio deve ter no máximo 200 caracteres.');
  }
  if (!title && !animeName) {
    throw new Error('Informe o nome do anime ou o título do episódio.');
  }

  const openingRange = validateOpeningSecondsPair(
    input.opening_start_seconds,
    input.opening_end_seconds
  );

  const posterCheck = validateHttpUrl(input.poster_url ?? '');
  if (!posterCheck.valid || !posterCheck.normalizedUrl) {
    throw new Error(`Imagem de capa inválida: ${posterCheck.error}`);
  }

  const optionalSlots: Array<[keyof EpisodeWriteInput, string]> = [
    ['video_url_2', 'Player 2'],
    ['video_url_3', 'Player 3'],
    ['video_url_4', 'Player 4'],
    ['video_url_5', 'Player 5'],
  ];

  const sanitizedOptional: Record<string, string | null | undefined> = {};
  for (const [key, label] of optionalSlots) {
    const raw = input[key];
    if (raw === undefined) {
      sanitizedOptional[key] = undefined;
      continue;
    }
    if (!raw || typeof raw !== 'string' || !raw.trim()) {
      sanitizedOptional[key] = null;
      continue;
    }
    const check = validateVideoSourceUrl(raw, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(`${label} inválido: ${check.error}`);
    }
    sanitizedOptional[key] = check.normalizedUrl;
  }

  const qualitySlots: Array<
    ['video_url_480p' | 'video_url_720p' | 'video_url_1080p', string]
  > = [
    ['video_url_480p', 'Qualidade 480p'],
    ['video_url_720p', 'Qualidade 720p'],
    ['video_url_1080p', 'Qualidade 1080p'],
  ];

  const sanitizedQualities: Record<
    'video_url_480p' | 'video_url_720p' | 'video_url_1080p',
    string | null | undefined
  > = {
    video_url_480p: undefined,
    video_url_720p: undefined,
    video_url_1080p: undefined,
  };
  for (const [key, label] of qualitySlots) {
    const raw = input[key];
    if (raw === undefined) {
      sanitizedQualities[key] = undefined;
      continue;
    }
    if (raw === null || typeof raw !== 'string' || !raw.trim()) {
      sanitizedQualities[key] = null;
      continue;
    }
    const check = validateVideoSourceUrl(raw, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(`${label} inválida: ${check.error}`);
    }
    sanitizedQualities[key] = check.normalizedUrl;
  }

  const hasQualityInputSources = Boolean(
    sanitizedQualities.video_url_480p ||
      sanitizedQualities.video_url_720p ||
      sanitizedQualities.video_url_1080p
  );
  const hasOtherInputSources = Boolean(
    sanitizedOptional.video_url_2 ||
      sanitizedOptional.video_url_3 ||
      sanitizedOptional.video_url_4 ||
      sanitizedOptional.video_url_5 ||
      hasQualityInputSources
  );
  const allowEmptyPrimary =
    hasOtherInputSources ||
    Boolean(options.hasPersistedFallbackSources) ||
    Boolean(options.allowEmptyAllSources);

  const rawPrimaryUrl = typeof input.video_url === 'string' ? input.video_url.trim() : '';
  let normalizedPrimaryUrl = '';
  let primaryCleared = false;

  if (!rawPrimaryUrl) {
    if (!allowEmptyPrimary) {
      throw new Error('Player 1 inválido: URL vazia. Informe ao menos uma fonte de vídeo.');
    }
    normalizedPrimaryUrl = '';
    primaryCleared = true;
  } else {
    const primaryCheck = validateVideoSourceUrl(rawPrimaryUrl, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (!primaryCheck.valid || !primaryCheck.normalizedUrl) {
      throw new Error(`Player 1 inválido: ${primaryCheck.error}`);
    }
    normalizedPrimaryUrl = primaryCheck.normalizedUrl;
  }

  const resolveSlotKind = (
    url: string | null | undefined,
    rawKind: ExplicitSourceKind | '' | null | undefined
  ): ExplicitSourceKind | null | undefined => {
    if (url && (isDirectMediaUrl(url) || isBlockedBlobUrl(url))) {
      return deriveKindFromExtension(url);
    }
    return rawKind === undefined ? undefined : normalizeExplicitSourceKind(rawKind);
  };

  const resolveSlotForceProxy = (
    url: string | null | undefined,
    rawForceProxy: boolean | null | undefined
  ): boolean | undefined => {
    if (url && (isDirectMediaUrl(url) || isBlockedBlobUrl(url))) {
      return false;
    }
    return rawForceProxy === undefined
      ? undefined
      : typeof rawForceProxy === 'boolean'
        ? rawForceProxy
        : true;
  };

  const resolveSlotReferer = (
    url: string | null | undefined,
    rawReferer: string | null | undefined
  ): string | null | undefined => {
    if (url && (isDirectMediaUrl(url) || isBlockedBlobUrl(url))) {
      return null;
    }
    if (rawReferer === undefined) return undefined;
    if (rawReferer === null) return null;
    const trimmed = typeof rawReferer === 'string' ? rawReferer.trim() : '';
    if (!trimmed) return null;
    const check = validateHttpUrl(trimmed);
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(`Referer da fonte inválido: ${check.error}`);
    }
    return check.normalizedUrl;
  };

  const sanitizeAudioUrl = (raw: unknown, label: string): string | null | undefined => {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const check = validateVideoSourceUrl(raw, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (!check.valid || !check.normalizedUrl) {
      throw new Error(`${label} inválido: ${check.error}`);
    }
    return check.normalizedUrl;
  };

  return {
    anime_name: animeName,
    episode_number: episodeNumber,
    opening_start_seconds: openingRange.opening_start_seconds,
    opening_end_seconds: openingRange.opening_end_seconds,
    title,
    poster_url: posterCheck.normalizedUrl,
    video_url: normalizedPrimaryUrl,
    video_url_2: sanitizedOptional.video_url_2,
    video_url_3: sanitizedOptional.video_url_3,
    video_url_4: sanitizedOptional.video_url_4,
    video_url_5: sanitizedOptional.video_url_5,
    video_url_480p: sanitizedQualities.video_url_480p,
    video_url_720p: sanitizedQualities.video_url_720p,
    video_url_1080p: sanitizedQualities.video_url_1080p,
    audio_url:
      input.audio_url === undefined
        ? undefined
        : primaryCleared
          ? null
          : sanitizeAudioUrl(input.audio_url, 'URL do áudio'),
    audio_url_2: sanitizeAudioUrl(input.audio_url_2, 'URL do áudio 2'),
    audio_url_3: sanitizeAudioUrl(input.audio_url_3, 'URL do áudio 3'),
    audio_url_4: sanitizeAudioUrl(input.audio_url_4, 'URL do áudio 4'),
    audio_url_5: sanitizeAudioUrl(input.audio_url_5, 'URL do áudio 5'),
    source_kind: primaryCleared
      ? null
      : (resolveSlotKind(normalizedPrimaryUrl, input.source_kind) ?? null),
    source_kind_2: resolveSlotKind(sanitizedOptional.video_url_2, input.source_kind_2),
    source_kind_3: resolveSlotKind(sanitizedOptional.video_url_3, input.source_kind_3),
    source_kind_4: resolveSlotKind(sanitizedOptional.video_url_4, input.source_kind_4),
    source_kind_5: resolveSlotKind(sanitizedOptional.video_url_5, input.source_kind_5),
    force_proxy: primaryCleared
      ? typeof input.force_proxy === 'boolean'
        ? input.force_proxy
        : true
      : (resolveSlotForceProxy(normalizedPrimaryUrl, input.force_proxy ?? true) ?? true),
    force_proxy_2: resolveSlotForceProxy(sanitizedOptional.video_url_2, input.force_proxy_2),
    force_proxy_3: resolveSlotForceProxy(sanitizedOptional.video_url_3, input.force_proxy_3),
    force_proxy_4: resolveSlotForceProxy(sanitizedOptional.video_url_4, input.force_proxy_4),
    force_proxy_5: resolveSlotForceProxy(sanitizedOptional.video_url_5, input.force_proxy_5),
    source_referer: primaryCleared
      ? null
      : (resolveSlotReferer(normalizedPrimaryUrl, input.source_referer) ?? null),
    source_referer_2: resolveSlotReferer(sanitizedOptional.video_url_2, input.source_referer_2),
    source_referer_3: resolveSlotReferer(sanitizedOptional.video_url_3, input.source_referer_3),
    source_referer_4: resolveSlotReferer(sanitizedOptional.video_url_4, input.source_referer_4),
    source_referer_5: resolveSlotReferer(sanitizedOptional.video_url_5, input.source_referer_5),
  };
}

function normalizeOptionalSeconds(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

function normalizeOptionalText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapEpisodeRow(row: Record<string, unknown>): PlayerEpisode {
  return {
    id: String(row.id),
    anime_name: sanitizeAnimeName(row.anime_name),
    episode_number: sanitizeEpisodeNumber(row.episode_number),
    opening_start_seconds: normalizeOptionalSeconds(row.opening_start_seconds),
    opening_end_seconds: normalizeOptionalSeconds(row.opening_end_seconds),
    title: typeof row.title === 'string' ? row.title : String(row.title ?? ''),
    poster_url: String(row.poster_url),
    video_url: String(row.video_url),
    video_url_2: row.video_url_2 ? String(row.video_url_2) : null,
    video_url_3: row.video_url_3 ? String(row.video_url_3) : null,
    video_url_4: row.video_url_4 ? String(row.video_url_4) : null,
    video_url_5: row.video_url_5 ? String(row.video_url_5) : null,
    video_url_480p: normalizeOptionalText(row.video_url_480p),
    video_url_720p: normalizeOptionalText(row.video_url_720p),
    video_url_1080p: normalizeOptionalText(row.video_url_1080p),
    audio_url: row.audio_url ? String(row.audio_url) : null,
    audio_url_2: row.audio_url_2 ? String(row.audio_url_2) : null,
    audio_url_3: row.audio_url_3 ? String(row.audio_url_3) : null,
    audio_url_4: row.audio_url_4 ? String(row.audio_url_4) : null,
    audio_url_5: row.audio_url_5 ? String(row.audio_url_5) : null,
    source_kind: normalizeExplicitSourceKind(row.source_kind),
    source_kind_2: normalizeExplicitSourceKind(row.source_kind_2),
    source_kind_3: normalizeExplicitSourceKind(row.source_kind_3),
    source_kind_4: normalizeExplicitSourceKind(row.source_kind_4),
    source_kind_5: normalizeExplicitSourceKind(row.source_kind_5),
    force_proxy: row.force_proxy === false ? false : true,
    force_proxy_2: row.force_proxy_2 === false ? false : true,
    force_proxy_3: row.force_proxy_3 === false ? false : true,
    force_proxy_4: row.force_proxy_4 === false ? false : true,
    force_proxy_5: row.force_proxy_5 === false ? false : true,
    is_mirror: Boolean(row.is_mirror),
    is_mirror_2: Boolean(row.is_mirror_2),
    is_mirror_3: Boolean(row.is_mirror_3),
    is_mirror_4: Boolean(row.is_mirror_4),
    is_mirror_5: Boolean(row.is_mirror_5),
    source_referer: normalizeOptionalText(row.source_referer),
    source_referer_2: normalizeOptionalText(row.source_referer_2),
    source_referer_3: normalizeOptionalText(row.source_referer_3),
    source_referer_4: normalizeOptionalText(row.source_referer_4),
    source_referer_5: normalizeOptionalText(row.source_referer_5),
    created_at: new Date(String(row.created_at)).toISOString(),
    updated_at: new Date(String(row.updated_at)).toISOString(),
  };
}

export async function listEpisodes(): Promise<PlayerEpisode[]> {
  const sql = getSql();
  try {
    const rows = await sql`
      SELECT id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
             title, poster_url,
             video_url, video_url_2, video_url_3, video_url_4, video_url_5,
             video_url_480p, video_url_720p, video_url_1080p,
             audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
             source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
             COALESCE(force_proxy, true) AS force_proxy,
             COALESCE(force_proxy_2, true) AS force_proxy_2,
             COALESCE(force_proxy_3, true) AS force_proxy_3,
             COALESCE(force_proxy_4, true) AS force_proxy_4,
             COALESCE(force_proxy_5, true) AS force_proxy_5,
             COALESCE(is_mirror, false) AS is_mirror,
             COALESCE(is_mirror_2, false) AS is_mirror_2,
             COALESCE(is_mirror_3, false) AS is_mirror_3,
             COALESCE(is_mirror_4, false) AS is_mirror_4,
             COALESCE(is_mirror_5, false) AS is_mirror_5,
             source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
             created_at, updated_at
      FROM public.player_episodes
      ORDER BY created_at DESC
    `;
    if (!Array.isArray(rows)) {
      throw new Error('Formato inesperado de resposta retornado pelo driver Neon ao listar episódios.');
    }
    return (rows as Array<Record<string, unknown>>).map(mapEpisodeRow);
  } catch (err: any) {
    if (err?.code === '42703' || String(err?.message).includes('column')) {
      const rows = await sql`
        SELECT id, title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
               created_at, updated_at,
               to_jsonb(p) AS row_data
        FROM public.player_episodes p
        ORDER BY created_at DESC
      `;
      if (!Array.isArray(rows)) {
        throw new Error('Formato inesperado de resposta retornado pelo driver Neon ao listar episódios.');
      }
      return (rows as Array<Record<string, unknown>>).map((row) => {
        const data = (row.row_data as Record<string, unknown>) ?? row;
        return mapEpisodeRow({
          ...row,
          anime_name: data.anime_name ?? null,
          episode_number: data.episode_number ?? null,
          opening_start_seconds: data.opening_start_seconds ?? null,
          opening_end_seconds: data.opening_end_seconds ?? null,
          video_url_480p: data.video_url_480p ?? null,
          video_url_720p: data.video_url_720p ?? null,
          video_url_1080p: data.video_url_1080p ?? null,
          audio_url: data.audio_url ?? null,
          audio_url_2: data.audio_url_2 ?? null,
          audio_url_3: data.audio_url_3 ?? null,
          audio_url_4: data.audio_url_4 ?? null,
          audio_url_5: data.audio_url_5 ?? null,
          source_kind: data.source_kind ?? null,
          source_kind_2: data.source_kind_2 ?? null,
          source_kind_3: data.source_kind_3 ?? null,
          source_kind_4: data.source_kind_4 ?? null,
          source_kind_5: data.source_kind_5 ?? null,
          force_proxy: data.force_proxy === false ? false : true,
          force_proxy_2: data.force_proxy_2 === false ? false : true,
          force_proxy_3: data.force_proxy_3 === false ? false : true,
          force_proxy_4: data.force_proxy_4 === false ? false : true,
          force_proxy_5: data.force_proxy_5 === false ? false : true,
          is_mirror: Boolean(data.is_mirror),
          is_mirror_2: Boolean(data.is_mirror_2),
          is_mirror_3: Boolean(data.is_mirror_3),
          is_mirror_4: Boolean(data.is_mirror_4),
          is_mirror_5: Boolean(data.is_mirror_5),
          source_referer: data.source_referer ?? null,
          source_referer_2: data.source_referer_2 ?? null,
          source_referer_3: data.source_referer_3 ?? null,
          source_referer_4: data.source_referer_4 ?? null,
          source_referer_5: data.source_referer_5 ?? null,
        });
      });
    }
    throw err;
  }
}

export async function getEpisodeById(
  id: string,
  sqlOverride?: DiagnosticSqlTag
): Promise<PlayerEpisode | null> {
  const cleanId = id.trim();
  if (!cleanId || cleanId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(cleanId)) {
    return null;
  }

  const sql = sqlOverride ?? (getSql() as unknown as DiagnosticSqlTag);
  try {
    const rows = await sql`
      SELECT id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
             title, poster_url,
             video_url, video_url_2, video_url_3, video_url_4, video_url_5,
             video_url_480p, video_url_720p, video_url_1080p,
             audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
             source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
             COALESCE(force_proxy, true) AS force_proxy,
             COALESCE(force_proxy_2, true) AS force_proxy_2,
             COALESCE(force_proxy_3, true) AS force_proxy_3,
             COALESCE(force_proxy_4, true) AS force_proxy_4,
             COALESCE(force_proxy_5, true) AS force_proxy_5,
             COALESCE(is_mirror, false) AS is_mirror,
             COALESCE(is_mirror_2, false) AS is_mirror_2,
             COALESCE(is_mirror_3, false) AS is_mirror_3,
             COALESCE(is_mirror_4, false) AS is_mirror_4,
             COALESCE(is_mirror_5, false) AS is_mirror_5,
             source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
             created_at, updated_at
      FROM public.player_episodes
      WHERE id = ${cleanId}
      LIMIT 1
    `;
    const row = Array.isArray(rows) ? (rows as Array<Record<string, unknown>>)[0] : undefined;
    return row ? mapEpisodeRow(row) : null;
  } catch (err: any) {
    if (err?.code === '42703' || String(err?.message).includes('column')) {
      const rows = await sql`
        SELECT id, title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
               created_at, updated_at,
               to_jsonb(p) AS row_data
        FROM public.player_episodes p
        WHERE id = ${cleanId}
        LIMIT 1
      `;
      const row = Array.isArray(rows) ? (rows as Array<Record<string, unknown>>)[0] : undefined;
      if (!row) return null;
      const data = (row.row_data as Record<string, unknown>) ?? row;
      return mapEpisodeRow({
        ...row,
        anime_name: data.anime_name ?? null,
        episode_number: data.episode_number ?? null,
        opening_start_seconds: data.opening_start_seconds ?? null,
        opening_end_seconds: data.opening_end_seconds ?? null,
        video_url_480p: data.video_url_480p ?? null,
        video_url_720p: data.video_url_720p ?? null,
        video_url_1080p: data.video_url_1080p ?? null,
        audio_url: data.audio_url ?? null,
        audio_url_2: data.audio_url_2 ?? null,
        audio_url_3: data.audio_url_3 ?? null,
        audio_url_4: data.audio_url_4 ?? null,
        audio_url_5: data.audio_url_5 ?? null,
        source_kind: data.source_kind ?? null,
        source_kind_2: data.source_kind_2 ?? null,
        source_kind_3: data.source_kind_3 ?? null,
        source_kind_4: data.source_kind_4 ?? null,
        source_kind_5: data.source_kind_5 ?? null,
        force_proxy: data.force_proxy === false ? false : true,
        force_proxy_2: data.force_proxy_2 === false ? false : true,
        force_proxy_3: data.force_proxy_3 === false ? false : true,
        force_proxy_4: data.force_proxy_4 === false ? false : true,
        force_proxy_5: data.force_proxy_5 === false ? false : true,
        is_mirror: Boolean(data.is_mirror),
        is_mirror_2: Boolean(data.is_mirror_2),
        is_mirror_3: Boolean(data.is_mirror_3),
        is_mirror_4: Boolean(data.is_mirror_4),
        is_mirror_5: Boolean(data.is_mirror_5),
        source_referer: data.source_referer ?? null,
        source_referer_2: data.source_referer_2 ?? null,
        source_referer_3: data.source_referer_3 ?? null,
        source_referer_4: data.source_referer_4 ?? null,
        source_referer_5: data.source_referer_5 ?? null,
      });
    }
    throw err;
  }
}

function isUndefinedColumnError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === '42703') {
    return true;
  }
  const message = String((err as { message?: unknown } | null)?.message ?? '');
  return /column\s+.+\s+does\s+not\s+exist/i.test(message);
}

function assertOpeningFieldsPersisted(
  input: EpisodeWriteInput,
  persisted: PlayerEpisode
): void {
  const expectedStart = input.opening_start_seconds ?? null;
  const expectedEnd = input.opening_end_seconds ?? null;

  if (expectedStart !== null && persisted.opening_start_seconds !== expectedStart) {
    throw new Error(
      'Os horários da opening não foram persistidos no banco de dados (opening_start_seconds ausente).'
    );
  }

  if (expectedEnd !== null && persisted.opening_end_seconds !== expectedEnd) {
    throw new Error(
      'Os horários da opening não foram persistidos no banco de dados (opening_end_seconds ausente).'
    );
  }
}

function assertAudioFieldsPersisted(
  input: EpisodeWriteInput,
  persisted: PlayerEpisode
): void {
  const audioKeys = [
    'audio_url',
    'audio_url_2',
    'audio_url_3',
    'audio_url_4',
    'audio_url_5',
  ] as const;

  for (const key of audioKeys) {
    const expected = input[key];
    if (expected !== undefined && expected !== null && persisted[key] !== expected) {
      throw new Error(
        `A URL de áudio não foi persistida no banco de dados (${key} ausente ou divergente).`
      );
    }
    if (expected === null && persisted[key] !== null) {
      throw new Error(
        `A limpeza da URL de áudio não foi persistida no banco de dados (${key} não foi removida).`
      );
    }
  }
}

function assertQualityFieldsPersisted(
  input: EpisodeWriteInput,
  persisted: PlayerEpisode
): void {
  const qualityKeys = ['video_url_480p', 'video_url_720p', 'video_url_1080p'] as const;

  for (const key of qualityKeys) {
    const expected = input[key];
    const actual = persisted[key] ?? null;
    if (expected !== undefined && expected !== null && actual !== expected) {
      throw new Error(
        `A URL de qualidade (${key}) não foi persistida no banco de dados. Execute a migração 0015_add_quality_urls.sql.`
      );
    }
    if (expected === null && actual !== null) {
      throw new Error(
        `A limpeza da URL de qualidade (${key}) não foi persistida no banco de dados.`
      );
    }
  }
}

export class EpisodeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EpisodeConflictError';
  }
}

function isUniqueViolationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '23505';
}

async function insertEpisodeRecord(
  id: string,
  input: EpisodeWriteInput,
  sql: DiagnosticSqlTag
): Promise<PlayerEpisode> {
  const hasOpeningTimes =
    input.opening_start_seconds !== null &&
    input.opening_start_seconds !== undefined &&
    input.opening_end_seconds !== null &&
    input.opening_end_seconds !== undefined;

  const finalizeCreated = (row: Record<string, unknown> | undefined): PlayerEpisode => {
    if (!row) {
      throw new Error('Falha ao confirmar a gravação do episódio no banco de dados.');
    }
    const mapped = mapEpisodeRow(row);
    assertOpeningFieldsPersisted(input, mapped);
    assertAudioFieldsPersisted(input, mapped);
    assertQualityFieldsPersisted(input, mapped);
    return mapped;
  };

  try {
    const rows = await sql`
      INSERT INTO public.player_episodes (
        id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
        title, poster_url,
        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
        force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5,
        source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
        video_url_480p, video_url_720p, video_url_1080p
      ) VALUES (
        ${id},
        ${input.anime_name ?? null},
        ${input.episode_number ?? null},
        ${input.opening_start_seconds ?? null},
        ${input.opening_end_seconds ?? null},
        ${input.title},
        ${input.poster_url},
        ${input.video_url},
        ${input.video_url_2 ?? null},
        ${input.video_url_3 ?? null},
        ${input.video_url_4 ?? null},
        ${input.video_url_5 ?? null},
        ${input.source_kind ?? null},
        ${input.source_kind_2 ?? null},
        ${input.source_kind_3 ?? null},
        ${input.source_kind_4 ?? null},
        ${input.source_kind_5 ?? null},
        ${input.force_proxy ?? true},
        ${input.force_proxy_2 ?? true},
        ${input.force_proxy_3 ?? true},
        ${input.force_proxy_4 ?? true},
        ${input.force_proxy_5 ?? true},
        ${input.source_referer ?? null},
        ${input.source_referer_2 ?? null},
        ${input.source_referer_3 ?? null},
        ${input.source_referer_4 ?? null},
        ${input.source_referer_5 ?? null},
        ${input.audio_url ?? null},
        ${input.audio_url_2 ?? null},
        ${input.audio_url_3 ?? null},
        ${input.audio_url_4 ?? null},
        ${input.audio_url_5 ?? null},
        ${input.video_url_480p ?? null},
        ${input.video_url_720p ?? null},
        ${input.video_url_1080p ?? null}
      )
      RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                title, poster_url,
                video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                video_url_480p, video_url_720p, video_url_1080p,
                audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                COALESCE(force_proxy, true) AS force_proxy,
                COALESCE(force_proxy_2, true) AS force_proxy_2,
                COALESCE(force_proxy_3, true) AS force_proxy_3,
                COALESCE(force_proxy_4, true) AS force_proxy_4,
                COALESCE(force_proxy_5, true) AS force_proxy_5,
                source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                created_at, updated_at
    `;
    return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
  } catch (err: unknown) {
    if (!isUndefinedColumnError(err)) {
      throw err;
    }

    const hasQualityUrls = Boolean(
      input.video_url_480p || input.video_url_720p || input.video_url_1080p
    );
    const errMsg = String((err as { message?: unknown } | null)?.message ?? '');
    if (hasQualityUrls && /video_url_(480|720|1080)p/i.test(errMsg)) {
      throw new Error(
        'Não foi possível salvar as URLs de qualidade porque as colunas video_url_480p, video_url_720p e video_url_1080p ainda não existem no banco de dados. Execute a migração 0015_add_quality_urls.sql.'
      );
    }

    // Legacy compatibility: if no quality URLs were provided and only 0015 is pending, retry without quality columns
    if (!hasQualityUrls && /video_url_(480|720|1080)p/i.test(errMsg)) {
      try {
        const rows = await sql`
          INSERT INTO public.player_episodes (
            id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
            title, poster_url,
            video_url, video_url_2, video_url_3, video_url_4, video_url_5,
            source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
            force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5,
            source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
            audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5
          ) VALUES (
            ${id},
            ${input.anime_name ?? null},
            ${input.episode_number ?? null},
            ${input.opening_start_seconds ?? null},
            ${input.opening_end_seconds ?? null},
            ${input.title},
            ${input.poster_url},
            ${input.video_url},
            ${input.video_url_2 ?? null},
            ${input.video_url_3 ?? null},
            ${input.video_url_4 ?? null},
            ${input.video_url_5 ?? null},
            ${input.source_kind ?? null},
            ${input.source_kind_2 ?? null},
            ${input.source_kind_3 ?? null},
            ${input.source_kind_4 ?? null},
            ${input.source_kind_5 ?? null},
            ${input.force_proxy ?? true},
            ${input.force_proxy_2 ?? true},
            ${input.force_proxy_3 ?? true},
            ${input.force_proxy_4 ?? true},
            ${input.force_proxy_5 ?? true},
            ${input.source_referer ?? null},
            ${input.source_referer_2 ?? null},
            ${input.source_referer_3 ?? null},
            ${input.source_referer_4 ?? null},
            ${input.source_referer_5 ?? null},
            ${input.audio_url ?? null},
            ${input.audio_url_2 ?? null},
            ${input.audio_url_3 ?? null},
            ${input.audio_url_4 ?? null},
            ${input.audio_url_5 ?? null}
          )
          RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                    title, poster_url,
                    video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                    source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                    COALESCE(force_proxy, true) AS force_proxy,
                    COALESCE(force_proxy_2, true) AS force_proxy_2,
                    COALESCE(force_proxy_3, true) AS force_proxy_3,
                    COALESCE(force_proxy_4, true) AS force_proxy_4,
                    COALESCE(force_proxy_5, true) AS force_proxy_5,
                    source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                    created_at, updated_at
        `;
        return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
      } catch (legacyErr: unknown) {
        if (!isUndefinedColumnError(legacyErr)) {
          throw legacyErr;
        }
      }
    }

    const hasAudioUrls = Boolean(
      input.audio_url ||
        input.audio_url_2 ||
        input.audio_url_3 ||
        input.audio_url_4 ||
        input.audio_url_5
    );
    if (hasAudioUrls) {
      let lastAudioErrMessage = String((err as { message?: unknown } | null)?.message ?? '');
      const handleAudioFallbackError = (fallbackErr: unknown): void => {
        if (!isUndefinedColumnError(fallbackErr)) {
          throw fallbackErr;
        }
        const msg = String((fallbackErr as { message?: unknown } | null)?.message ?? '');
        if (/audio_url/i.test(msg)) {
          throw new Error(
            'Não foi possível salvar a URL de áudio porque as colunas audio_url ainda não existem no banco de dados. Execute as migrações.'
          );
        }
        if (msg) {
          lastAudioErrMessage = msg;
        }
      };

      if (/audio_url/i.test(lastAudioErrMessage)) {
        throw new Error(
          'Não foi possível salvar a URL de áudio porque as colunas audio_url ainda não existem no banco de dados. Execute as migrações.'
        );
      }

      // Audio Fallback A: migration 0004 (anime_name/episode_number) pendente, mas 0002/0003/0005/0008/0014 presentes
      try {
        const rows = await sql`
          INSERT INTO public.player_episodes (
            id, opening_start_seconds, opening_end_seconds,
            title, poster_url,
            video_url, video_url_2, video_url_3, video_url_4, video_url_5,
            source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
            force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5,
            source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
            audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5
          ) VALUES (
            ${id},
            ${input.opening_start_seconds ?? null},
            ${input.opening_end_seconds ?? null},
            ${input.title},
            ${input.poster_url},
            ${input.video_url},
            ${input.video_url_2 ?? null},
            ${input.video_url_3 ?? null},
            ${input.video_url_4 ?? null},
            ${input.video_url_5 ?? null},
            ${input.source_kind ?? null},
            ${input.source_kind_2 ?? null},
            ${input.source_kind_3 ?? null},
            ${input.source_kind_4 ?? null},
            ${input.source_kind_5 ?? null},
            ${input.force_proxy ?? true},
            ${input.force_proxy_2 ?? true},
            ${input.force_proxy_3 ?? true},
            ${input.force_proxy_4 ?? true},
            ${input.force_proxy_5 ?? true},
            ${input.source_referer ?? null},
            ${input.source_referer_2 ?? null},
            ${input.source_referer_3 ?? null},
            ${input.source_referer_4 ?? null},
            ${input.source_referer_5 ?? null},
            ${input.audio_url ?? null},
            ${input.audio_url_2 ?? null},
            ${input.audio_url_3 ?? null},
            ${input.audio_url_4 ?? null},
            ${input.audio_url_5 ?? null}
          )
          RETURNING id, opening_start_seconds, opening_end_seconds,
                    title, poster_url,
                    video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                    source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                    COALESCE(force_proxy, true) AS force_proxy,
                    COALESCE(force_proxy_2, true) AS force_proxy_2,
                    COALESCE(force_proxy_3, true) AS force_proxy_3,
                    COALESCE(force_proxy_4, true) AS force_proxy_4,
                    COALESCE(force_proxy_5, true) AS force_proxy_5,
                    source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                    created_at, updated_at
        `;
        return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
      } catch (audioErrA: unknown) {
        handleAudioFallbackError(audioErrA);
      }

      // Audio Fallback B: migrations 0004 e 0008 pendentes, mas 0002/0003/0005/0014 presentes
      try {
        const rows = await sql`
          INSERT INTO public.player_episodes (
            id, opening_start_seconds, opening_end_seconds,
            title, poster_url,
            video_url, video_url_2, video_url_3, video_url_4, video_url_5,
            source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
            force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5,
            audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5
          ) VALUES (
            ${id},
            ${input.opening_start_seconds ?? null},
            ${input.opening_end_seconds ?? null},
            ${input.title},
            ${input.poster_url},
            ${input.video_url},
            ${input.video_url_2 ?? null},
            ${input.video_url_3 ?? null},
            ${input.video_url_4 ?? null},
            ${input.video_url_5 ?? null},
            ${input.source_kind ?? null},
            ${input.source_kind_2 ?? null},
            ${input.source_kind_3 ?? null},
            ${input.source_kind_4 ?? null},
            ${input.source_kind_5 ?? null},
            ${input.force_proxy ?? true},
            ${input.force_proxy_2 ?? true},
            ${input.force_proxy_3 ?? true},
            ${input.force_proxy_4 ?? true},
            ${input.force_proxy_5 ?? true},
            ${input.audio_url ?? null},
            ${input.audio_url_2 ?? null},
            ${input.audio_url_3 ?? null},
            ${input.audio_url_4 ?? null},
            ${input.audio_url_5 ?? null}
          )
          RETURNING id, opening_start_seconds, opening_end_seconds,
                    title, poster_url,
                    video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                    source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                    COALESCE(force_proxy, true) AS force_proxy,
                    COALESCE(force_proxy_2, true) AS force_proxy_2,
                    COALESCE(force_proxy_3, true) AS force_proxy_3,
                    COALESCE(force_proxy_4, true) AS force_proxy_4,
                    COALESCE(force_proxy_5, true) AS force_proxy_5,
                    created_at, updated_at
        `;
        return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
      } catch (audioErrB: unknown) {
        handleAudioFallbackError(audioErrB);
      }

      // Audio Fallback C: migration 0008 (source_referer) pendente, mas 0002/0003/0004/0005/0014 presentes
      try {
        const rows = await sql`
          INSERT INTO public.player_episodes (
            id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
            title, poster_url,
            video_url, video_url_2, video_url_3, video_url_4, video_url_5,
            source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
            force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5,
            audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5
          ) VALUES (
            ${id},
            ${input.anime_name ?? null},
            ${input.episode_number ?? null},
            ${input.opening_start_seconds ?? null},
            ${input.opening_end_seconds ?? null},
            ${input.title},
            ${input.poster_url},
            ${input.video_url},
            ${input.video_url_2 ?? null},
            ${input.video_url_3 ?? null},
            ${input.video_url_4 ?? null},
            ${input.video_url_5 ?? null},
            ${input.source_kind ?? null},
            ${input.source_kind_2 ?? null},
            ${input.source_kind_3 ?? null},
            ${input.source_kind_4 ?? null},
            ${input.source_kind_5 ?? null},
            ${input.force_proxy ?? true},
            ${input.force_proxy_2 ?? true},
            ${input.force_proxy_3 ?? true},
            ${input.force_proxy_4 ?? true},
            ${input.force_proxy_5 ?? true},
            ${input.audio_url ?? null},
            ${input.audio_url_2 ?? null},
            ${input.audio_url_3 ?? null},
            ${input.audio_url_4 ?? null},
            ${input.audio_url_5 ?? null}
          )
          RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                    title, poster_url,
                    video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                    source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                    COALESCE(force_proxy, true) AS force_proxy,
                    COALESCE(force_proxy_2, true) AS force_proxy_2,
                    COALESCE(force_proxy_3, true) AS force_proxy_3,
                    COALESCE(force_proxy_4, true) AS force_proxy_4,
                    COALESCE(force_proxy_5, true) AS force_proxy_5,
                    created_at, updated_at
        `;
        return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
      } catch (audioErrC: unknown) {
        handleAudioFallbackError(audioErrC);
      }

      throw new Error(
        `Não foi possível salvar a URL de áudio devido a colunas ausentes no banco de dados (${lastAudioErrMessage || '42703'}). Execute as migrações.`
      );
    }

    // Fallback 0a: migration 0014 (audio_url) pendente, mas 0008 (source_referer) presente
    try {
      const rows = await sql`
        INSERT INTO public.player_episodes (
          id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
          title, poster_url,
          video_url, video_url_2, video_url_3, video_url_4, video_url_5,
          source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
          force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5,
          source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5
        ) VALUES (
          ${id},
          ${input.anime_name ?? null},
          ${input.episode_number ?? null},
          ${input.opening_start_seconds ?? null},
          ${input.opening_end_seconds ?? null},
          ${input.title},
          ${input.poster_url},
          ${input.video_url},
          ${input.video_url_2 ?? null},
          ${input.video_url_3 ?? null},
          ${input.video_url_4 ?? null},
          ${input.video_url_5 ?? null},
          ${input.source_kind ?? null},
          ${input.source_kind_2 ?? null},
          ${input.source_kind_3 ?? null},
          ${input.source_kind_4 ?? null},
          ${input.source_kind_5 ?? null},
          ${input.force_proxy ?? true},
          ${input.force_proxy_2 ?? true},
          ${input.force_proxy_3 ?? true},
          ${input.force_proxy_4 ?? true},
          ${input.force_proxy_5 ?? true},
          ${input.source_referer ?? null},
          ${input.source_referer_2 ?? null},
          ${input.source_referer_3 ?? null},
          ${input.source_referer_4 ?? null},
          ${input.source_referer_5 ?? null}
        )
        RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                  title, poster_url,
                  video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                  source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                  COALESCE(force_proxy, true) AS force_proxy,
                  COALESCE(force_proxy_2, true) AS force_proxy_2,
                  COALESCE(force_proxy_3, true) AS force_proxy_3,
                  COALESCE(force_proxy_4, true) AS force_proxy_4,
                  COALESCE(force_proxy_5, true) AS force_proxy_5,
                  source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                  created_at, updated_at
      `;
      return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err0a: unknown) {
      if (!isUndefinedColumnError(err0a)) {
        throw err0a;
      }
    }

    // Fallback 0: migration 0008 (source_referer) pendente, mas 0004/0005 presentes
    try {
      const rows = await sql`
        INSERT INTO public.player_episodes (
          id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
          title, poster_url,
          video_url, video_url_2, video_url_3, video_url_4, video_url_5,
          source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
          force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5
        ) VALUES (
          ${id},
          ${input.anime_name ?? null},
          ${input.episode_number ?? null},
          ${input.opening_start_seconds ?? null},
          ${input.opening_end_seconds ?? null},
          ${input.title},
          ${input.poster_url},
          ${input.video_url},
          ${input.video_url_2 ?? null},
          ${input.video_url_3 ?? null},
          ${input.video_url_4 ?? null},
          ${input.video_url_5 ?? null},
          ${input.source_kind ?? null},
          ${input.source_kind_2 ?? null},
          ${input.source_kind_3 ?? null},
          ${input.source_kind_4 ?? null},
          ${input.source_kind_5 ?? null},
          ${input.force_proxy ?? true},
          ${input.force_proxy_2 ?? true},
          ${input.force_proxy_3 ?? true},
          ${input.force_proxy_4 ?? true},
          ${input.force_proxy_5 ?? true}
        )
        RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                  title, poster_url,
                  video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                  source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                  COALESCE(force_proxy, true) AS force_proxy,
                  COALESCE(force_proxy_2, true) AS force_proxy_2,
                  COALESCE(force_proxy_3, true) AS force_proxy_3,
                  COALESCE(force_proxy_4, true) AS force_proxy_4,
                  COALESCE(force_proxy_5, true) AS force_proxy_5,
                  created_at, updated_at
      `;
      return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err0: unknown) {
      if (!isUndefinedColumnError(err0)) {
        throw err0;
      }
    }

    // Fallback 0b: schema com anime_name/episode_number (0004) e opening (0005), sem source_kind/force_proxy/referer
    try {
      const rows = await sql`
        INSERT INTO public.player_episodes (
          id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
          title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5
        ) VALUES (
          ${id},
          ${input.anime_name ?? null},
          ${input.episode_number ?? null},
          ${input.opening_start_seconds ?? null},
          ${input.opening_end_seconds ?? null},
          ${input.title},
          ${input.poster_url},
          ${input.video_url},
          ${input.video_url_2 ?? null},
          ${input.video_url_3 ?? null},
          ${input.video_url_4 ?? null},
          ${input.video_url_5 ?? null}
        )
        RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                  title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                  created_at, updated_at
      `;
      return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err0b: unknown) {
      if (!isUndefinedColumnError(err0b)) {
        throw err0b;
      }
    }

    // Fallback 1: schema sem anime_name / episode_number (migration 0004 pendente), mas com 0002, 0003 e 0005
    try {
      const rows = await sql`
        INSERT INTO public.player_episodes (
          id, opening_start_seconds, opening_end_seconds,
          title, poster_url,
          video_url, video_url_2, video_url_3, video_url_4, video_url_5,
          source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
          force_proxy, force_proxy_2, force_proxy_3, force_proxy_4, force_proxy_5
        ) VALUES (
          ${id},
          ${input.opening_start_seconds ?? null},
          ${input.opening_end_seconds ?? null},
          ${input.title},
          ${input.poster_url},
          ${input.video_url},
          ${input.video_url_2 ?? null},
          ${input.video_url_3 ?? null},
          ${input.video_url_4 ?? null},
          ${input.video_url_5 ?? null},
          ${input.source_kind ?? null},
          ${input.source_kind_2 ?? null},
          ${input.source_kind_3 ?? null},
          ${input.source_kind_4 ?? null},
          ${input.source_kind_5 ?? null},
          ${input.force_proxy ?? true},
          ${input.force_proxy_2 ?? true},
          ${input.force_proxy_3 ?? true},
          ${input.force_proxy_4 ?? true},
          ${input.force_proxy_5 ?? true}
        )
        RETURNING id, opening_start_seconds, opening_end_seconds,
                  title, poster_url,
                  video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                  source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                  COALESCE(force_proxy, true) AS force_proxy,
                  COALESCE(force_proxy_2, true) AS force_proxy_2,
                  COALESCE(force_proxy_3, true) AS force_proxy_3,
                  COALESCE(force_proxy_4, true) AS force_proxy_4,
                  COALESCE(force_proxy_5, true) AS force_proxy_5,
                  created_at, updated_at
      `;
      return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err2: unknown) {
      if (!isUndefinedColumnError(err2)) {
        throw err2;
      }

      // Fallback 2: schema básico (0001) + colunas de opening (0005), sem force_proxy/source_kind/anime_name
      try {
        const rows = await sql`
          INSERT INTO public.player_episodes (
            id, opening_start_seconds, opening_end_seconds,
            title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5
          ) VALUES (
            ${id},
            ${input.opening_start_seconds ?? null},
            ${input.opening_end_seconds ?? null},
            ${input.title},
            ${input.poster_url},
            ${input.video_url},
            ${input.video_url_2 ?? null},
            ${input.video_url_3 ?? null},
            ${input.video_url_4 ?? null},
            ${input.video_url_5 ?? null}
          )
          RETURNING id, opening_start_seconds, opening_end_seconds,
                    title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    created_at, updated_at
        `;
        return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
      } catch (err3: unknown) {
        if (!isUndefinedColumnError(err3)) {
          throw err3;
        }
        if (hasOpeningTimes) {
          throw new Error(
            'Não foi possível salvar os horários da opening porque as colunas opening_start_seconds/opening_end_seconds ainda não existem no banco de dados.'
          );
        }

        // Fallback 0c: schema com anime_name/episode_number (0004), sem opening/force_proxy/source_kind
        try {
          const rows = await sql`
            INSERT INTO public.player_episodes (
              id, anime_name, episode_number,
              title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5
            ) VALUES (
              ${id},
              ${input.anime_name ?? null},
              ${input.episode_number ?? null},
              ${input.title},
              ${input.poster_url},
              ${input.video_url},
              ${input.video_url_2 ?? null},
              ${input.video_url_3 ?? null},
              ${input.video_url_4 ?? null},
              ${input.video_url_5 ?? null}
            )
            RETURNING id, anime_name, episode_number,
                      title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      created_at, updated_at
          `;
          return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
        } catch (err4: unknown) {
          if (!isUndefinedColumnError(err4)) {
            throw err4;
          }
        }

        // Fallback 3: schema legado mínimo (0001) apenas quando não há horários de opening para gravar
        const rows = await sql`
          INSERT INTO public.player_episodes (
            id, title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5
          ) VALUES (
            ${id},
            ${input.title},
            ${input.poster_url},
            ${input.video_url},
            ${input.video_url_2 ?? null},
            ${input.video_url_3 ?? null},
            ${input.video_url_4 ?? null},
            ${input.video_url_5 ?? null}
          )
          RETURNING id, title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    created_at, updated_at
        `;
        return finalizeCreated((rows as Array<Record<string, unknown>>)[0]);
      }
    }
  }
}

export interface CreateEpisodeOptions {
  reservedId?: string | null;
}

export function matchesReservedCreatePayload(
  existing: PlayerEpisode,
  sanitizedInput: EpisodeWriteInput
): boolean {
  return (
    (existing.anime_name ?? null) === (sanitizedInput.anime_name ?? null) &&
    (existing.episode_number ?? null) === (sanitizedInput.episode_number ?? null) &&
    (existing.opening_start_seconds ?? null) === (sanitizedInput.opening_start_seconds ?? null) &&
    (existing.opening_end_seconds ?? null) === (sanitizedInput.opening_end_seconds ?? null) &&
    existing.title === sanitizedInput.title &&
    existing.poster_url === sanitizedInput.poster_url &&
    existing.video_url === sanitizedInput.video_url &&
    (existing.video_url_2 ?? null) === (sanitizedInput.video_url_2 ?? null) &&
    (existing.video_url_3 ?? null) === (sanitizedInput.video_url_3 ?? null) &&
    (existing.video_url_4 ?? null) === (sanitizedInput.video_url_4 ?? null) &&
    (existing.video_url_5 ?? null) === (sanitizedInput.video_url_5 ?? null) &&
    (existing.video_url_480p ?? null) === (sanitizedInput.video_url_480p ?? null) &&
    (existing.video_url_720p ?? null) === (sanitizedInput.video_url_720p ?? null) &&
    (existing.video_url_1080p ?? null) === (sanitizedInput.video_url_1080p ?? null) &&
    (existing.audio_url ?? null) === (sanitizedInput.audio_url ?? null) &&
    (existing.audio_url_2 ?? null) === (sanitizedInput.audio_url_2 ?? null) &&
    (existing.audio_url_3 ?? null) === (sanitizedInput.audio_url_3 ?? null) &&
    (existing.audio_url_4 ?? null) === (sanitizedInput.audio_url_4 ?? null) &&
    (existing.audio_url_5 ?? null) === (sanitizedInput.audio_url_5 ?? null) &&
    (existing.source_kind ?? null) === (sanitizedInput.source_kind ?? null) &&
    (existing.force_proxy !== false) === (sanitizedInput.force_proxy !== false) &&
    (existing.source_referer ?? null) === (sanitizedInput.source_referer ?? null)
  );
}

export async function createEpisode(
  rawInput: EpisodeWriteInput,
  sqlOverride?: DiagnosticSqlTag,
  options: CreateEpisodeOptions = {}
): Promise<PlayerEpisode> {
  const resolvedRaw = await resolveEpisodeInputUrls(rawInput);
  const input = sanitizeEpisodeInput(resolvedRaw);
  const sql = sqlOverride ?? (getSql() as unknown as DiagnosticSqlTag);

  const rawReservedId =
    typeof options.reservedId === 'string' ? options.reservedId.trim() : '';
  if (options.reservedId !== undefined && options.reservedId !== null) {
    if (!rawReservedId || rawReservedId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(rawReservedId)) {
      throw new Error('ID reservado inválido para criação do episódio.');
    }

    const existing = await getEpisodeById(rawReservedId, sql);
    if (existing) {
      if (matchesReservedCreatePayload(existing, input)) {
        return existing;
      }
      throw new EpisodeConflictError(
        'Conflito: já existe um episódio registrado com este ID e dados incompatíveis.'
      );
    }

    try {
      return await insertEpisodeRecord(rawReservedId, input, sql);
    } catch (err) {
      if (isUniqueViolationError(err)) {
        const racedExisting = await getEpisodeById(rawReservedId, sql);
        if (racedExisting && matchesReservedCreatePayload(racedExisting, input)) {
          return racedExisting;
        }
        throw new EpisodeConflictError(
          'Conflito: já existe um episódio registrado com este ID e dados incompatíveis.'
        );
      }
      throw err;
    }
  }

  const id = generateEpisodeId();
  return await insertEpisodeRecord(id, input, sql);
}

export function buildDubbedEpisodeInput(original: PlayerEpisode): EpisodeWriteInput {
  const animeName = sanitizeAnimeName(original.anime_name);
  const episodeNumber = sanitizeEpisodeNumber(original.episode_number);
  const title = buildDubbedEpisodeTitle({
    anime_name: animeName,
    episode_number: episodeNumber,
    title: original.title,
  });
  const openingRange = validateOpeningSecondsPair(
    original.opening_start_seconds,
    original.opening_end_seconds
  );

  return {
    anime_name: animeName,
    episode_number: episodeNumber,
    opening_start_seconds: openingRange.opening_start_seconds,
    opening_end_seconds: openingRange.opening_end_seconds,
    title,
    poster_url: original.poster_url,
    video_url: '',
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    video_url_480p: null,
    video_url_720p: null,
    video_url_1080p: null,
    audio_url: null,
    audio_url_2: null,
    audio_url_3: null,
    audio_url_4: null,
    audio_url_5: null,
    source_kind: null,
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
    force_proxy: original.force_proxy !== false,
    force_proxy_2: true,
    force_proxy_3: true,
    force_proxy_4: true,
    force_proxy_5: true,
    source_referer: null,
    source_referer_2: null,
    source_referer_3: null,
    source_referer_4: null,
    source_referer_5: null,
  };
}

async function generateUniqueEpisodeId(
  excludedIds: ReadonlySet<string>,
  sql: DiagnosticSqlTag
): Promise<string> {
  const maxAttempts = 10;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidateId = generateEpisodeId();
    if (excludedIds.has(candidateId)) {
      continue;
    }
    const existing = await getEpisodeById(candidateId, sql);
    if (!existing) {
      return candidateId;
    }
  }
  throw new Error('Não foi possível gerar um ID exclusivo para o episódio duplicado.');
}

export async function duplicateEpisodeToDubbed(
  sourceId: string,
  sqlOverride?: DiagnosticSqlTag
): Promise<PlayerEpisode> {
  const cleanSourceId = typeof sourceId === 'string' ? sourceId.trim() : '';
  if (!cleanSourceId || cleanSourceId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(cleanSourceId)) {
    throw new Error('ID do episódio original inválido.');
  }

  const sql = sqlOverride ?? (getSql() as unknown as DiagnosticSqlTag);
  const original = await getEpisodeById(cleanSourceId, sql);
  if (!original) {
    throw new Error('Episódio original não encontrado.');
  }

  const dubbedRaw = buildDubbedEpisodeInput(original);
  const sanitizedInput = sanitizeEpisodeInput(dubbedRaw, {
    allowEmptyAllSources: true,
  });

  const excludedIds = new Set<string>([original.id]);
  const maxInsertAttempts = 3;

  for (let attempt = 0; attempt < maxInsertAttempts; attempt++) {
    const newId = await generateUniqueEpisodeId(excludedIds, sql);
    excludedIds.add(newId);

    try {
      return await insertEpisodeRecord(newId, sanitizedInput, sql);
    } catch (err) {
      if (isUniqueViolationError(err) && attempt < maxInsertAttempts - 1) {
        continue;
      }
      throw err;
    }
  }

  throw new Error('Não foi possível criar a versão dublada com um ID exclusivo.');
}

async function resolveEpisodeInputUrls(rawInput: EpisodeWriteInput): Promise<EpisodeWriteInput> {
  const videoUrl = rawInput.video_url?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url)).finalUrl
    : (rawInput.video_url ?? '');
  const videoUrl2 = rawInput.video_url_2?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_2)).finalUrl
    : rawInput.video_url_2;
  const videoUrl3 = rawInput.video_url_3?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_3)).finalUrl
    : rawInput.video_url_3;
  const videoUrl4 = rawInput.video_url_4?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_4)).finalUrl
    : rawInput.video_url_4;
  const videoUrl5 = rawInput.video_url_5?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_5)).finalUrl
    : rawInput.video_url_5;
  const videoUrl480p = rawInput.video_url_480p?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_480p)).finalUrl
    : rawInput.video_url_480p;
  const videoUrl720p = rawInput.video_url_720p?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_720p)).finalUrl
    : rawInput.video_url_720p;
  const videoUrl1080p = rawInput.video_url_1080p?.trim()
    ? (await resolveVideoInputUrl(rawInput.video_url_1080p)).finalUrl
    : rawInput.video_url_1080p;

  return {
    ...rawInput,
    video_url: videoUrl,
    video_url_2: videoUrl2,
    video_url_3: videoUrl3,
    video_url_4: videoUrl4,
    video_url_5: videoUrl5,
    video_url_480p: videoUrl480p,
    video_url_720p: videoUrl720p,
    video_url_1080p: videoUrl1080p,
  };
}

export async function updateEpisode(
  id: string,
  rawInput: EpisodeWriteInput,
  sqlOverride?: DiagnosticSqlTag
): Promise<PlayerEpisode | null> {
  const cleanId = id.trim();
  if (!cleanId || !/^[A-Za-z0-9_-]+$/.test(cleanId)) {
    return null;
  }

  const resolvedRaw = await resolveEpisodeInputUrls(rawInput);
  const sql = sqlOverride ?? (getSql() as unknown as DiagnosticSqlTag);
  const preserveAdditionalSources =
    rawInput.video_url_2 === undefined &&
    rawInput.video_url_3 === undefined &&
    rawInput.video_url_4 === undefined &&
    rawInput.video_url_5 === undefined &&
    rawInput.audio_url_2 === undefined &&
    rawInput.audio_url_3 === undefined &&
    rawInput.audio_url_4 === undefined &&
    rawInput.audio_url_5 === undefined &&
    rawInput.source_kind_2 === undefined &&
    rawInput.source_kind_3 === undefined &&
    rawInput.source_kind_4 === undefined &&
    rawInput.source_kind_5 === undefined &&
    rawInput.force_proxy_2 === undefined &&
    rawInput.force_proxy_3 === undefined &&
    rawInput.force_proxy_4 === undefined &&
    rawInput.force_proxy_5 === undefined &&
    rawInput.source_referer_2 === undefined &&
    rawInput.source_referer_3 === undefined &&
    rawInput.source_referer_4 === undefined &&
    rawInput.source_referer_5 === undefined;

  let hasPersistedFallbackSources = false;
  let existingEpisode: PlayerEpisode | null = null;
  const primaryTrimmed = typeof resolvedRaw.video_url === 'string' ? resolvedRaw.video_url.trim() : '';
  const hasOmittedQualityField =
    resolvedRaw.video_url_480p === undefined ||
    resolvedRaw.video_url_720p === undefined ||
    resolvedRaw.video_url_1080p === undefined;
  const hasOmittedAdditionalField =
    !preserveAdditionalSources &&
    (resolvedRaw.video_url_2 === undefined ||
      resolvedRaw.video_url_3 === undefined ||
      resolvedRaw.video_url_4 === undefined ||
      resolvedRaw.video_url_5 === undefined ||
      resolvedRaw.source_kind_2 === undefined ||
      resolvedRaw.source_kind_3 === undefined ||
      resolvedRaw.source_kind_4 === undefined ||
      resolvedRaw.source_kind_5 === undefined ||
      resolvedRaw.force_proxy_2 === undefined ||
      resolvedRaw.force_proxy_3 === undefined ||
      resolvedRaw.force_proxy_4 === undefined ||
      resolvedRaw.force_proxy_5 === undefined ||
      resolvedRaw.source_referer_2 === undefined ||
      resolvedRaw.source_referer_3 === undefined ||
      resolvedRaw.source_referer_4 === undefined ||
      resolvedRaw.source_referer_5 === undefined ||
      resolvedRaw.audio_url_2 === undefined ||
      resolvedRaw.audio_url_3 === undefined ||
      resolvedRaw.audio_url_4 === undefined ||
      resolvedRaw.audio_url_5 === undefined);
  if (!primaryTrimmed && preserveAdditionalSources) {
    existingEpisode = await getEpisodeById(cleanId, sql);
    if (!existingEpisode) {
      return null;
    }
    hasPersistedFallbackSources = Boolean(
      existingEpisode.video_url_2?.trim() ||
        existingEpisode.video_url_3?.trim() ||
        existingEpisode.video_url_4?.trim() ||
        existingEpisode.video_url_5?.trim() ||
        (resolvedRaw.video_url_480p === undefined && existingEpisode.video_url_480p?.trim()) ||
        (resolvedRaw.video_url_720p === undefined && existingEpisode.video_url_720p?.trim()) ||
        (resolvedRaw.video_url_1080p === undefined && existingEpisode.video_url_1080p?.trim())
    );
  } else if (
    resolvedRaw.audio_url === undefined ||
    hasOmittedQualityField ||
    hasOmittedAdditionalField
  ) {
    existingEpisode = await getEpisodeById(cleanId, sql);
    if (!existingEpisode) {
      return null;
    }
  }

  const input = sanitizeEpisodeInput(resolvedRaw, { hasPersistedFallbackSources });
  if (existingEpisode) {
    if (input.audio_url === undefined) {
      input.audio_url = existingEpisode.audio_url ?? null;
    }
    if (input.video_url_480p === undefined) {
      input.video_url_480p = existingEpisode.video_url_480p ?? null;
    }
    if (input.video_url_720p === undefined) {
      input.video_url_720p = existingEpisode.video_url_720p ?? null;
    }
    if (input.video_url_1080p === undefined) {
      input.video_url_1080p = existingEpisode.video_url_1080p ?? null;
    }
    if (!preserveAdditionalSources) {
      const slot2Cleared = input.video_url_2 === null;
      if (input.video_url_2 === undefined) input.video_url_2 = existingEpisode.video_url_2 ?? null;
      if (input.source_kind_2 === undefined) {
        input.source_kind_2 = slot2Cleared ? null : (existingEpisode.source_kind_2 ?? null);
      }
      if (input.force_proxy_2 === undefined) {
        input.force_proxy_2 = slot2Cleared ? true : (existingEpisode.force_proxy_2 ?? true);
      }
      if (input.source_referer_2 === undefined) {
        input.source_referer_2 = slot2Cleared ? null : (existingEpisode.source_referer_2 ?? null);
      }
      if (input.audio_url_2 === undefined) {
        input.audio_url_2 = slot2Cleared ? null : (existingEpisode.audio_url_2 ?? null);
      }

      if (input.video_url_3 === undefined) input.video_url_3 = existingEpisode.video_url_3 ?? null;
      if (input.source_kind_3 === undefined) input.source_kind_3 = existingEpisode.source_kind_3 ?? null;
      if (input.force_proxy_3 === undefined) input.force_proxy_3 = existingEpisode.force_proxy_3 ?? true;
      if (input.source_referer_3 === undefined) input.source_referer_3 = existingEpisode.source_referer_3 ?? null;
      if (input.audio_url_3 === undefined) input.audio_url_3 = existingEpisode.audio_url_3 ?? null;

      if (input.video_url_4 === undefined) input.video_url_4 = existingEpisode.video_url_4 ?? null;
      if (input.source_kind_4 === undefined) input.source_kind_4 = existingEpisode.source_kind_4 ?? null;
      if (input.force_proxy_4 === undefined) input.force_proxy_4 = existingEpisode.force_proxy_4 ?? true;
      if (input.source_referer_4 === undefined) input.source_referer_4 = existingEpisode.source_referer_4 ?? null;
      if (input.audio_url_4 === undefined) input.audio_url_4 = existingEpisode.audio_url_4 ?? null;

      if (input.video_url_5 === undefined) input.video_url_5 = existingEpisode.video_url_5 ?? null;
      if (input.source_kind_5 === undefined) input.source_kind_5 = existingEpisode.source_kind_5 ?? null;
      if (input.force_proxy_5 === undefined) input.force_proxy_5 = existingEpisode.force_proxy_5 ?? true;
      if (input.source_referer_5 === undefined) input.source_referer_5 = existingEpisode.source_referer_5 ?? null;
      if (input.audio_url_5 === undefined) input.audio_url_5 = existingEpisode.audio_url_5 ?? null;
    }
  }
  const hasOpeningTimes =
    input.opening_start_seconds !== null &&
    input.opening_start_seconds !== undefined &&
    input.opening_end_seconds !== null &&
    input.opening_end_seconds !== undefined;

  const finalizeUpdated = (row: Record<string, unknown> | undefined): PlayerEpisode | null => {
    if (!row) return null;
    const mapped = mapEpisodeRow(row);
    assertOpeningFieldsPersisted(input, mapped);
    assertAudioFieldsPersisted(input, mapped);
    assertQualityFieldsPersisted(input, mapped);
    return mapped;
  };

  try {
    const rows = preserveAdditionalSources
      ? await sql`
          UPDATE public.player_episodes
          SET
            anime_name = ${input.anime_name ?? null},
            episode_number = ${input.episode_number ?? null},
            opening_start_seconds = ${input.opening_start_seconds ?? null},
            opening_end_seconds = ${input.opening_end_seconds ?? null},
            title = ${input.title},
            poster_url = ${input.poster_url},
            video_url = ${input.video_url},
            source_kind = ${input.source_kind ?? null},
            force_proxy = ${input.force_proxy ?? true},
            source_referer = ${input.source_referer ?? null},
            audio_url = ${input.audio_url ?? null},
            video_url_480p = ${input.video_url_480p ?? null},
            video_url_720p = ${input.video_url_720p ?? null},
            video_url_1080p = ${input.video_url_1080p ?? null},
            updated_at = NOW()
          WHERE id = ${cleanId}
          RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                    title, poster_url,
                    video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    video_url_480p, video_url_720p, video_url_1080p,
                    audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                    source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                    COALESCE(force_proxy, true) AS force_proxy,
                    COALESCE(force_proxy_2, true) AS force_proxy_2,
                    COALESCE(force_proxy_3, true) AS force_proxy_3,
                    COALESCE(force_proxy_4, true) AS force_proxy_4,
                    COALESCE(force_proxy_5, true) AS force_proxy_5,
                    source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                    created_at, updated_at
        `
      : await sql`
          UPDATE public.player_episodes
          SET
            anime_name = ${input.anime_name ?? null},
            episode_number = ${input.episode_number ?? null},
            opening_start_seconds = ${input.opening_start_seconds ?? null},
            opening_end_seconds = ${input.opening_end_seconds ?? null},
            title = ${input.title},
            poster_url = ${input.poster_url},
            video_url = ${input.video_url},
            video_url_2 = ${input.video_url_2 ?? null},
            video_url_3 = ${input.video_url_3 ?? null},
            video_url_4 = ${input.video_url_4 ?? null},
            video_url_5 = ${input.video_url_5 ?? null},
            source_kind = ${input.source_kind ?? null},
            source_kind_2 = ${input.source_kind_2 ?? null},
            source_kind_3 = ${input.source_kind_3 ?? null},
            source_kind_4 = ${input.source_kind_4 ?? null},
            source_kind_5 = ${input.source_kind_5 ?? null},
            force_proxy = ${input.force_proxy ?? true},
            force_proxy_2 = ${input.force_proxy_2 ?? true},
            force_proxy_3 = ${input.force_proxy_3 ?? true},
            force_proxy_4 = ${input.force_proxy_4 ?? true},
            force_proxy_5 = ${input.force_proxy_5 ?? true},
            source_referer = ${input.source_referer ?? null},
            source_referer_2 = ${input.source_referer_2 ?? null},
            source_referer_3 = ${input.source_referer_3 ?? null},
            source_referer_4 = ${input.source_referer_4 ?? null},
            source_referer_5 = ${input.source_referer_5 ?? null},
            audio_url = ${input.audio_url ?? null},
            audio_url_2 = ${input.audio_url_2 ?? null},
            audio_url_3 = ${input.audio_url_3 ?? null},
            audio_url_4 = ${input.audio_url_4 ?? null},
            audio_url_5 = ${input.audio_url_5 ?? null},
            video_url_480p = ${input.video_url_480p ?? null},
            video_url_720p = ${input.video_url_720p ?? null},
            video_url_1080p = ${input.video_url_1080p ?? null},
            updated_at = NOW()
          WHERE id = ${cleanId}
          RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                    title, poster_url,
                    video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                    video_url_480p, video_url_720p, video_url_1080p,
                    audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                    source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                    COALESCE(force_proxy, true) AS force_proxy,
                    COALESCE(force_proxy_2, true) AS force_proxy_2,
                    COALESCE(force_proxy_3, true) AS force_proxy_3,
                    COALESCE(force_proxy_4, true) AS force_proxy_4,
                    COALESCE(force_proxy_5, true) AS force_proxy_5,
                    source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                    created_at, updated_at
        `;
    return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
  } catch (err: unknown) {
    if (!isUndefinedColumnError(err)) {
      throw err;
    }

    const isExplicitlyCleared = (value: string | null | undefined): boolean =>
      value === null || (typeof value === 'string' && !value.trim());
    const hasQualityUrls = Boolean(
      input.video_url_480p || input.video_url_720p || input.video_url_1080p
    );
    const hasExplicitQualityClear =
      isExplicitlyCleared(rawInput.video_url_480p) ||
      isExplicitlyCleared(rawInput.video_url_720p) ||
      isExplicitlyCleared(rawInput.video_url_1080p);
    const qualityErrMsg = String((err as { message?: unknown } | null)?.message ?? '');
    if (
      (hasQualityUrls || hasExplicitQualityClear) &&
      /video_url_(480|720|1080)p/i.test(qualityErrMsg)
    ) {
      throw new Error(
        'Não foi possível salvar as URLs de qualidade porque as colunas video_url_480p, video_url_720p e video_url_1080p ainda não existem no banco de dados. Execute a migração 0015_add_quality_urls.sql.'
      );
    }

    // Legacy compatibility: if no quality URLs are being saved or cleared and only 0015 is pending
    if (
      !hasQualityUrls &&
      !hasExplicitQualityClear &&
      /video_url_(480|720|1080)p/i.test(qualityErrMsg)
    ) {
      try {
        const rows = preserveAdditionalSources
          ? await sql`
              UPDATE public.player_episodes
              SET
                anime_name = ${input.anime_name ?? null},
                episode_number = ${input.episode_number ?? null},
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                source_kind = ${input.source_kind ?? null},
                force_proxy = ${input.force_proxy ?? true},
                source_referer = ${input.source_referer ?? null},
                audio_url = ${input.audio_url ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                        created_at, updated_at
            `
          : await sql`
              UPDATE public.player_episodes
              SET
                anime_name = ${input.anime_name ?? null},
                episode_number = ${input.episode_number ?? null},
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                video_url_2 = ${input.video_url_2 ?? null},
                video_url_3 = ${input.video_url_3 ?? null},
                video_url_4 = ${input.video_url_4 ?? null},
                video_url_5 = ${input.video_url_5 ?? null},
                source_kind = ${input.source_kind ?? null},
                source_kind_2 = ${input.source_kind_2 ?? null},
                source_kind_3 = ${input.source_kind_3 ?? null},
                source_kind_4 = ${input.source_kind_4 ?? null},
                source_kind_5 = ${input.source_kind_5 ?? null},
                force_proxy = ${input.force_proxy ?? true},
                force_proxy_2 = ${input.force_proxy_2 ?? true},
                force_proxy_3 = ${input.force_proxy_3 ?? true},
                force_proxy_4 = ${input.force_proxy_4 ?? true},
                force_proxy_5 = ${input.force_proxy_5 ?? true},
                source_referer = ${input.source_referer ?? null},
                source_referer_2 = ${input.source_referer_2 ?? null},
                source_referer_3 = ${input.source_referer_3 ?? null},
                source_referer_4 = ${input.source_referer_4 ?? null},
                source_referer_5 = ${input.source_referer_5 ?? null},
                audio_url = ${input.audio_url ?? null},
                audio_url_2 = ${input.audio_url_2 ?? null},
                audio_url_3 = ${input.audio_url_3 ?? null},
                audio_url_4 = ${input.audio_url_4 ?? null},
                audio_url_5 = ${input.audio_url_5 ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                        created_at, updated_at
            `;
        return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
      } catch (legacyErr: unknown) {
        if (!isUndefinedColumnError(legacyErr)) {
          throw legacyErr;
        }
      }
    }

    const hasAudioUrls = Boolean(
      input.audio_url ||
        input.audio_url_2 ||
        input.audio_url_3 ||
        input.audio_url_4 ||
        input.audio_url_5
    );
    const hasExplicitAudioClear =
      isExplicitlyCleared(rawInput.audio_url) ||
      (!preserveAdditionalSources &&
        (isExplicitlyCleared(rawInput.audio_url_2) ||
          isExplicitlyCleared(rawInput.audio_url_3) ||
          isExplicitlyCleared(rawInput.audio_url_4) ||
          isExplicitlyCleared(rawInput.audio_url_5)));

    if (hasAudioUrls || hasExplicitAudioClear) {
      let lastAudioErrMessage = String((err as { message?: unknown } | null)?.message ?? '');
      const handleAudioFallbackError = (fallbackErr: unknown): void => {
        if (!isUndefinedColumnError(fallbackErr)) {
          throw fallbackErr;
        }
        const msg = String((fallbackErr as { message?: unknown } | null)?.message ?? '');
        if (/audio_url/i.test(msg)) {
          throw new Error(
            'Não foi possível salvar a URL de áudio porque as colunas audio_url ainda não existem no banco de dados. Execute as migrações.'
          );
        }
        if (msg) {
          lastAudioErrMessage = msg;
        }
      };

      if (/audio_url/i.test(lastAudioErrMessage)) {
        throw new Error(
          'Não foi possível salvar a URL de áudio porque as colunas audio_url ainda não existem no banco de dados. Execute as migrações.'
        );
      }

      // Audio Fallback A: migration 0004 (anime_name/episode_number) pendente, mas 0002/0003/0005/0008/0014 presentes
      try {
        const rows = preserveAdditionalSources
          ? await sql`
              UPDATE public.player_episodes
              SET
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                source_kind = ${input.source_kind ?? null},
                force_proxy = ${input.force_proxy ?? true},
                source_referer = ${input.source_referer ?? null},
                audio_url = ${input.audio_url ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                        created_at, updated_at
            `
          : await sql`
              UPDATE public.player_episodes
              SET
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                video_url_2 = ${input.video_url_2 ?? null},
                video_url_3 = ${input.video_url_3 ?? null},
                video_url_4 = ${input.video_url_4 ?? null},
                video_url_5 = ${input.video_url_5 ?? null},
                source_kind = ${input.source_kind ?? null},
                source_kind_2 = ${input.source_kind_2 ?? null},
                source_kind_3 = ${input.source_kind_3 ?? null},
                source_kind_4 = ${input.source_kind_4 ?? null},
                source_kind_5 = ${input.source_kind_5 ?? null},
                force_proxy = ${input.force_proxy ?? true},
                force_proxy_2 = ${input.force_proxy_2 ?? true},
                force_proxy_3 = ${input.force_proxy_3 ?? true},
                force_proxy_4 = ${input.force_proxy_4 ?? true},
                force_proxy_5 = ${input.force_proxy_5 ?? true},
                source_referer = ${input.source_referer ?? null},
                source_referer_2 = ${input.source_referer_2 ?? null},
                source_referer_3 = ${input.source_referer_3 ?? null},
                source_referer_4 = ${input.source_referer_4 ?? null},
                source_referer_5 = ${input.source_referer_5 ?? null},
                audio_url = ${input.audio_url ?? null},
                audio_url_2 = ${input.audio_url_2 ?? null},
                audio_url_3 = ${input.audio_url_3 ?? null},
                audio_url_4 = ${input.audio_url_4 ?? null},
                audio_url_5 = ${input.audio_url_5 ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                        created_at, updated_at
            `;
        return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
      } catch (audioErrA: unknown) {
        handleAudioFallbackError(audioErrA);
      }

      // Audio Fallback B: migrations 0004 e 0008 pendentes, mas 0002/0003/0005/0014 presentes
      try {
        const rows = preserveAdditionalSources
          ? await sql`
              UPDATE public.player_episodes
              SET
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                source_kind = ${input.source_kind ?? null},
                force_proxy = ${input.force_proxy ?? true},
                audio_url = ${input.audio_url ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        created_at, updated_at
            `
          : await sql`
              UPDATE public.player_episodes
              SET
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                video_url_2 = ${input.video_url_2 ?? null},
                video_url_3 = ${input.video_url_3 ?? null},
                video_url_4 = ${input.video_url_4 ?? null},
                video_url_5 = ${input.video_url_5 ?? null},
                source_kind = ${input.source_kind ?? null},
                source_kind_2 = ${input.source_kind_2 ?? null},
                source_kind_3 = ${input.source_kind_3 ?? null},
                source_kind_4 = ${input.source_kind_4 ?? null},
                source_kind_5 = ${input.source_kind_5 ?? null},
                force_proxy = ${input.force_proxy ?? true},
                force_proxy_2 = ${input.force_proxy_2 ?? true},
                force_proxy_3 = ${input.force_proxy_3 ?? true},
                force_proxy_4 = ${input.force_proxy_4 ?? true},
                force_proxy_5 = ${input.force_proxy_5 ?? true},
                audio_url = ${input.audio_url ?? null},
                audio_url_2 = ${input.audio_url_2 ?? null},
                audio_url_3 = ${input.audio_url_3 ?? null},
                audio_url_4 = ${input.audio_url_4 ?? null},
                audio_url_5 = ${input.audio_url_5 ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        created_at, updated_at
            `;
        return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
      } catch (audioErrB: unknown) {
        handleAudioFallbackError(audioErrB);
      }

      // Audio Fallback C: migration 0008 (source_referer) pendente, mas 0002/0003/0004/0005/0014 presentes
      try {
        const rows = preserveAdditionalSources
          ? await sql`
              UPDATE public.player_episodes
              SET
                anime_name = ${input.anime_name ?? null},
                episode_number = ${input.episode_number ?? null},
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                source_kind = ${input.source_kind ?? null},
                force_proxy = ${input.force_proxy ?? true},
                audio_url = ${input.audio_url ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        created_at, updated_at
            `
          : await sql`
              UPDATE public.player_episodes
              SET
                anime_name = ${input.anime_name ?? null},
                episode_number = ${input.episode_number ?? null},
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                video_url_2 = ${input.video_url_2 ?? null},
                video_url_3 = ${input.video_url_3 ?? null},
                video_url_4 = ${input.video_url_4 ?? null},
                video_url_5 = ${input.video_url_5 ?? null},
                source_kind = ${input.source_kind ?? null},
                source_kind_2 = ${input.source_kind_2 ?? null},
                source_kind_3 = ${input.source_kind_3 ?? null},
                source_kind_4 = ${input.source_kind_4 ?? null},
                source_kind_5 = ${input.source_kind_5 ?? null},
                force_proxy = ${input.force_proxy ?? true},
                force_proxy_2 = ${input.force_proxy_2 ?? true},
                force_proxy_3 = ${input.force_proxy_3 ?? true},
                force_proxy_4 = ${input.force_proxy_4 ?? true},
                force_proxy_5 = ${input.force_proxy_5 ?? true},
                audio_url = ${input.audio_url ?? null},
                audio_url_2 = ${input.audio_url_2 ?? null},
                audio_url_3 = ${input.audio_url_3 ?? null},
                audio_url_4 = ${input.audio_url_4 ?? null},
                audio_url_5 = ${input.audio_url_5 ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                        title, poster_url,
                        video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        audio_url, audio_url_2, audio_url_3, audio_url_4, audio_url_5,
                        source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                        COALESCE(force_proxy, true) AS force_proxy,
                        COALESCE(force_proxy_2, true) AS force_proxy_2,
                        COALESCE(force_proxy_3, true) AS force_proxy_3,
                        COALESCE(force_proxy_4, true) AS force_proxy_4,
                        COALESCE(force_proxy_5, true) AS force_proxy_5,
                        created_at, updated_at
            `;
        return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
      } catch (audioErrC: unknown) {
        handleAudioFallbackError(audioErrC);
      }

      throw new Error(
        `Não foi possível salvar a URL de áudio devido a colunas ausentes no banco de dados (${lastAudioErrMessage || '42703'}). Execute as migrações.`
      );
    }

    // Fallback 0a: migration 0014 (audio_url) pendente, mas 0008 (source_referer) presente
    try {
      const rows = preserveAdditionalSources
        ? await sql`
            UPDATE public.player_episodes
            SET
              anime_name = ${input.anime_name ?? null},
              episode_number = ${input.episode_number ?? null},
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              source_kind = ${input.source_kind ?? null},
              force_proxy = ${input.force_proxy ?? true},
              source_referer = ${input.source_referer ?? null},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                      title, poster_url,
                      video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                      COALESCE(force_proxy, true) AS force_proxy,
                      COALESCE(force_proxy_2, true) AS force_proxy_2,
                      COALESCE(force_proxy_3, true) AS force_proxy_3,
                      COALESCE(force_proxy_4, true) AS force_proxy_4,
                      COALESCE(force_proxy_5, true) AS force_proxy_5,
                      source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                      created_at, updated_at
          `
        : await sql`
            UPDATE public.player_episodes
            SET
              anime_name = ${input.anime_name ?? null},
              episode_number = ${input.episode_number ?? null},
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              video_url_2 = ${input.video_url_2 ?? null},
              video_url_3 = ${input.video_url_3 ?? null},
              video_url_4 = ${input.video_url_4 ?? null},
              video_url_5 = ${input.video_url_5 ?? null},
              source_kind = ${input.source_kind ?? null},
              source_kind_2 = ${input.source_kind_2 ?? null},
              source_kind_3 = ${input.source_kind_3 ?? null},
              source_kind_4 = ${input.source_kind_4 ?? null},
              source_kind_5 = ${input.source_kind_5 ?? null},
              force_proxy = ${input.force_proxy ?? true},
              force_proxy_2 = ${input.force_proxy_2 ?? true},
              force_proxy_3 = ${input.force_proxy_3 ?? true},
              force_proxy_4 = ${input.force_proxy_4 ?? true},
              force_proxy_5 = ${input.force_proxy_5 ?? true},
              source_referer = ${input.source_referer ?? null},
              source_referer_2 = ${input.source_referer_2 ?? null},
              source_referer_3 = ${input.source_referer_3 ?? null},
              source_referer_4 = ${input.source_referer_4 ?? null},
              source_referer_5 = ${input.source_referer_5 ?? null},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                      title, poster_url,
                      video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                      COALESCE(force_proxy, true) AS force_proxy,
                      COALESCE(force_proxy_2, true) AS force_proxy_2,
                      COALESCE(force_proxy_3, true) AS force_proxy_3,
                      COALESCE(force_proxy_4, true) AS force_proxy_4,
                      COALESCE(force_proxy_5, true) AS force_proxy_5,
                      source_referer, source_referer_2, source_referer_3, source_referer_4, source_referer_5,
                      created_at, updated_at
          `;
      return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err0a: unknown) {
      if (!isUndefinedColumnError(err0a)) {
        throw err0a;
      }
    }

    // Fallback 0: migration 0008 (source_referer) pendente
    try {
      const rows = preserveAdditionalSources
        ? await sql`
            UPDATE public.player_episodes
            SET
              anime_name = ${input.anime_name ?? null},
              episode_number = ${input.episode_number ?? null},
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              source_kind = ${input.source_kind ?? null},
              force_proxy = ${input.force_proxy ?? true},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                      title, poster_url,
                      video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                      COALESCE(force_proxy, true) AS force_proxy,
                      COALESCE(force_proxy_2, true) AS force_proxy_2,
                      COALESCE(force_proxy_3, true) AS force_proxy_3,
                      COALESCE(force_proxy_4, true) AS force_proxy_4,
                      COALESCE(force_proxy_5, true) AS force_proxy_5,
                      created_at, updated_at
          `
        : await sql`
            UPDATE public.player_episodes
            SET
              anime_name = ${input.anime_name ?? null},
              episode_number = ${input.episode_number ?? null},
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              video_url_2 = ${input.video_url_2 ?? null},
              video_url_3 = ${input.video_url_3 ?? null},
              video_url_4 = ${input.video_url_4 ?? null},
              video_url_5 = ${input.video_url_5 ?? null},
              source_kind = ${input.source_kind ?? null},
              source_kind_2 = ${input.source_kind_2 ?? null},
              source_kind_3 = ${input.source_kind_3 ?? null},
              source_kind_4 = ${input.source_kind_4 ?? null},
              source_kind_5 = ${input.source_kind_5 ?? null},
              force_proxy = ${input.force_proxy ?? true},
              force_proxy_2 = ${input.force_proxy_2 ?? true},
              force_proxy_3 = ${input.force_proxy_3 ?? true},
              force_proxy_4 = ${input.force_proxy_4 ?? true},
              force_proxy_5 = ${input.force_proxy_5 ?? true},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                      title, poster_url,
                      video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                      COALESCE(force_proxy, true) AS force_proxy,
                      COALESCE(force_proxy_2, true) AS force_proxy_2,
                      COALESCE(force_proxy_3, true) AS force_proxy_3,
                      COALESCE(force_proxy_4, true) AS force_proxy_4,
                      COALESCE(force_proxy_5, true) AS force_proxy_5,
                      created_at, updated_at
          `;
      return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err0: unknown) {
      if (!isUndefinedColumnError(err0)) {
        throw err0;
      }
    }

    // Fallback 0b: schema com anime_name/episode_number (0004) e opening (0005), sem source_kind/force_proxy/referer
    try {
      const rows = preserveAdditionalSources
        ? await sql`
            UPDATE public.player_episodes
            SET
              anime_name = ${input.anime_name ?? null},
              episode_number = ${input.episode_number ?? null},
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                      title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      created_at, updated_at
          `
        : await sql`
            UPDATE public.player_episodes
            SET
              anime_name = ${input.anime_name ?? null},
              episode_number = ${input.episode_number ?? null},
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              video_url_2 = ${input.video_url_2 ?? null},
              video_url_3 = ${input.video_url_3 ?? null},
              video_url_4 = ${input.video_url_4 ?? null},
              video_url_5 = ${input.video_url_5 ?? null},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, anime_name, episode_number, opening_start_seconds, opening_end_seconds,
                      title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      created_at, updated_at
          `;
      return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err0b: unknown) {
      if (!isUndefinedColumnError(err0b)) {
        throw err0b;
      }
    }

    // Fallback 1: schema sem anime_name / episode_number (migration 0004 pendente), mas com 0002, 0003 e 0005
    try {
      const rows = preserveAdditionalSources
        ? await sql`
            UPDATE public.player_episodes
            SET
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              source_kind = ${input.source_kind ?? null},
              force_proxy = ${input.force_proxy ?? true},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, opening_start_seconds, opening_end_seconds,
                      title, poster_url,
                      video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                      COALESCE(force_proxy, true) AS force_proxy,
                      COALESCE(force_proxy_2, true) AS force_proxy_2,
                      COALESCE(force_proxy_3, true) AS force_proxy_3,
                      COALESCE(force_proxy_4, true) AS force_proxy_4,
                      COALESCE(force_proxy_5, true) AS force_proxy_5,
                      created_at, updated_at
          `
        : await sql`
            UPDATE public.player_episodes
            SET
              opening_start_seconds = ${input.opening_start_seconds ?? null},
              opening_end_seconds = ${input.opening_end_seconds ?? null},
              title = ${input.title},
              poster_url = ${input.poster_url},
              video_url = ${input.video_url},
              video_url_2 = ${input.video_url_2 ?? null},
              video_url_3 = ${input.video_url_3 ?? null},
              video_url_4 = ${input.video_url_4 ?? null},
              video_url_5 = ${input.video_url_5 ?? null},
              source_kind = ${input.source_kind ?? null},
              source_kind_2 = ${input.source_kind_2 ?? null},
              source_kind_3 = ${input.source_kind_3 ?? null},
              source_kind_4 = ${input.source_kind_4 ?? null},
              source_kind_5 = ${input.source_kind_5 ?? null},
              force_proxy = ${input.force_proxy ?? true},
              force_proxy_2 = ${input.force_proxy_2 ?? true},
              force_proxy_3 = ${input.force_proxy_3 ?? true},
              force_proxy_4 = ${input.force_proxy_4 ?? true},
              force_proxy_5 = ${input.force_proxy_5 ?? true},
              updated_at = NOW()
            WHERE id = ${cleanId}
            RETURNING id, opening_start_seconds, opening_end_seconds,
                      title, poster_url,
                      video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                      source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
                      COALESCE(force_proxy, true) AS force_proxy,
                      COALESCE(force_proxy_2, true) AS force_proxy_2,
                      COALESCE(force_proxy_3, true) AS force_proxy_3,
                      COALESCE(force_proxy_4, true) AS force_proxy_4,
                      COALESCE(force_proxy_5, true) AS force_proxy_5,
                      created_at, updated_at
          `;
      return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
    } catch (err2: unknown) {
      if (!isUndefinedColumnError(err2)) {
        throw err2;
      }

      // Fallback 2: schema básico (0001) + colunas de opening (0005)
      try {
        const rows = preserveAdditionalSources
          ? await sql`
              UPDATE public.player_episodes
              SET
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, opening_start_seconds, opening_end_seconds,
                        title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        created_at, updated_at
            `
          : await sql`
              UPDATE public.player_episodes
              SET
                opening_start_seconds = ${input.opening_start_seconds ?? null},
                opening_end_seconds = ${input.opening_end_seconds ?? null},
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                video_url_2 = ${input.video_url_2 ?? null},
                video_url_3 = ${input.video_url_3 ?? null},
                video_url_4 = ${input.video_url_4 ?? null},
                video_url_5 = ${input.video_url_5 ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, opening_start_seconds, opening_end_seconds,
                        title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        created_at, updated_at
            `;
        return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
      } catch (err3: unknown) {
        if (!isUndefinedColumnError(err3)) {
          throw err3;
        }
        if (hasOpeningTimes) {
          throw new Error(
            'Não foi possível salvar os horários da opening porque as colunas opening_start_seconds/opening_end_seconds ainda não existem no banco de dados.'
          );
        }

        // Fallback 0c: schema com anime_name/episode_number (0004), sem opening/force_proxy/source_kind
        try {
          const rows = preserveAdditionalSources
            ? await sql`
                UPDATE public.player_episodes
                SET
                  anime_name = ${input.anime_name ?? null},
                  episode_number = ${input.episode_number ?? null},
                  title = ${input.title},
                  poster_url = ${input.poster_url},
                  video_url = ${input.video_url},
                  updated_at = NOW()
                WHERE id = ${cleanId}
                RETURNING id, anime_name, episode_number,
                          title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                          created_at, updated_at
              `
            : await sql`
                UPDATE public.player_episodes
                SET
                  anime_name = ${input.anime_name ?? null},
                  episode_number = ${input.episode_number ?? null},
                  title = ${input.title},
                  poster_url = ${input.poster_url},
                  video_url = ${input.video_url},
                  video_url_2 = ${input.video_url_2 ?? null},
                  video_url_3 = ${input.video_url_3 ?? null},
                  video_url_4 = ${input.video_url_4 ?? null},
                  video_url_5 = ${input.video_url_5 ?? null},
                  updated_at = NOW()
                WHERE id = ${cleanId}
                RETURNING id, anime_name, episode_number,
                          title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                          created_at, updated_at
              `;
          return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
        } catch (err4: unknown) {
          if (!isUndefinedColumnError(err4)) {
            throw err4;
          }
        }

        // Fallback 3: schema legado mínimo (0001) apenas quando não há horários de opening para gravar
        const rows = preserveAdditionalSources
          ? await sql`
              UPDATE public.player_episodes
              SET
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        created_at, updated_at
            `
          : await sql`
              UPDATE public.player_episodes
              SET
                title = ${input.title},
                poster_url = ${input.poster_url},
                video_url = ${input.video_url},
                video_url_2 = ${input.video_url_2 ?? null},
                video_url_3 = ${input.video_url_3 ?? null},
                video_url_4 = ${input.video_url_4 ?? null},
                video_url_5 = ${input.video_url_5 ?? null},
                updated_at = NOW()
              WHERE id = ${cleanId}
              RETURNING id, title, poster_url, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
                        created_at, updated_at
            `;
        return finalizeUpdated((rows as Array<Record<string, unknown>>)[0]);
      }
    }
  }
}

export async function appendEpisodeIframeSource(
  episodeId: string,
  normalizedUrl: string,
  sqlOverride?: DiagnosticSqlTag
): Promise<{
  saved: boolean;
  slot: 1 | 2 | 3 | 4 | 5 | null;
  reason: string;
}> {
  const episode = await getEpisodeById(episodeId);
  if (!episode) {
    return {
      saved: false,
      slot: null,
      reason: 'Episódio não encontrado no banco de dados.',
    };
  }

  const plan = planEpisodeSlotInsertion(episode, normalizedUrl, 'iframe');
  if (plan.action === 'skip') {
    return {
      saved: false,
      slot: null,
      reason: plan.reason,
    };
  }

  const updated = await updateEpisode(
    episode.id,
    {
      anime_name: episode.anime_name,
      episode_number: episode.episode_number,
      opening_start_seconds: episode.opening_start_seconds,
      opening_end_seconds: episode.opening_end_seconds,
      title: episode.title,
      poster_url: episode.poster_url,
      video_url: plan.patch.video_url ?? episode.video_url,
      video_url_2: plan.patch.video_url_2 !== undefined ? plan.patch.video_url_2 : episode.video_url_2,
      video_url_3: plan.patch.video_url_3 !== undefined ? plan.patch.video_url_3 : episode.video_url_3,
      video_url_4: plan.patch.video_url_4 !== undefined ? plan.patch.video_url_4 : episode.video_url_4,
      video_url_5: plan.patch.video_url_5 !== undefined ? plan.patch.video_url_5 : episode.video_url_5,
      audio_url: episode.audio_url,
      audio_url_2: episode.audio_url_2,
      audio_url_3: episode.audio_url_3,
      audio_url_4: episode.audio_url_4,
      audio_url_5: episode.audio_url_5,
      source_kind: plan.patch.source_kind !== undefined ? plan.patch.source_kind : episode.source_kind,
      source_kind_2: plan.patch.source_kind_2 !== undefined ? plan.patch.source_kind_2 : episode.source_kind_2,
      source_kind_3: plan.patch.source_kind_3 !== undefined ? plan.patch.source_kind_3 : episode.source_kind_3,
      source_kind_4: plan.patch.source_kind_4 !== undefined ? plan.patch.source_kind_4 : episode.source_kind_4,
      source_kind_5: plan.patch.source_kind_5 !== undefined ? plan.patch.source_kind_5 : episode.source_kind_5,
      force_proxy: episode.force_proxy,
      force_proxy_2: episode.force_proxy_2,
      force_proxy_3: episode.force_proxy_3,
      force_proxy_4: episode.force_proxy_4,
      force_proxy_5: episode.force_proxy_5,
      source_referer: episode.source_referer,
      source_referer_2: episode.source_referer_2,
      source_referer_3: episode.source_referer_3,
      source_referer_4: episode.source_referer_4,
      source_referer_5: episode.source_referer_5,
    },
    sqlOverride
  );

  if (!updated) {
    return {
      saved: false,
      slot: null,
      reason: 'Episódio não encontrado ao confirmar gravação.',
    };
  }

  return {
    saved: true,
    slot: plan.slot,
    reason: plan.reason,
  };
}

export function findEpisodeMirrorSlot(episode: Pick<
  PlayerEpisode,
  | 'video_url'
  | 'video_url_2'
  | 'video_url_3'
  | 'video_url_4'
  | 'video_url_5'
  | 'is_mirror'
  | 'is_mirror_2'
  | 'is_mirror_3'
  | 'is_mirror_4'
  | 'is_mirror_5'
>): 1 | 2 | 3 | 4 | 5 | null {
  const slots: Array<{ slot: 1 | 2 | 3 | 4 | 5; url: string | null; flag: boolean | null | undefined }> = [
    { slot: 1, url: episode.video_url, flag: episode.is_mirror },
    { slot: 2, url: episode.video_url_2, flag: episode.is_mirror_2 },
    { slot: 3, url: episode.video_url_3, flag: episode.is_mirror_3 },
    { slot: 4, url: episode.video_url_4, flag: episode.is_mirror_4 },
    { slot: 5, url: episode.video_url_5, flag: episode.is_mirror_5 },
  ];

  for (const item of slots) {
    if (!item.url?.trim() || isBlockedBlobUrl(item.url)) continue;
    if (item.flag === true) {
      return item.slot;
    }
  }
  return null;
}

export function findNextFreeMirrorSlot(episode: Pick<
  PlayerEpisode,
  'video_url' | 'video_url_2' | 'video_url_3' | 'video_url_4' | 'video_url_5'
>): 1 | 2 | 3 | 4 | 5 | null {
  if (!episode.video_url?.trim()) return 1;
  if (!episode.video_url_2?.trim()) return 2;
  if (!episode.video_url_3?.trim()) return 3;
  if (!episode.video_url_4?.trim()) return 4;
  if (!episode.video_url_5?.trim()) return 5;
  return null;
}

export async function saveEpisodeMirrorSource(
  episodeId: string,
  blobUrl: string,
  options: {
    force?: boolean;
    kind?: ExplicitSourceKind;
    forceProxy?: boolean;
    sqlOverride?: DiagnosticSqlTag;
  } = {}
): Promise<{
  episode: PlayerEpisode;
  slot: 1 | 2 | 3 | 4 | 5;
}> {
  const urlCheck = validateHttpUrl(blobUrl);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) {
    throw new Error(`URL do espelho inválida: ${urlCheck.error ?? 'URL malformada'}`);
  }
  const normalizedBlobUrl = urlCheck.normalizedUrl;
  const derivedKind =
    normalizeExplicitSourceKind(options.kind) ?? deriveKindFromExtension(normalizedBlobUrl);
  const sql = options.sqlOverride ?? (getSql() as unknown as DiagnosticSqlTag);
  const episode = await getEpisodeById(episodeId, options.sqlOverride);

  if (!episode) {
    throw new Error('Episódio não encontrado.');
  }

  const existingMirrorSlot = findEpisodeMirrorSlot(episode);
  if (existingMirrorSlot && !options.force) {
    throw new Error('Este episódio já possui um espelho salvo. Marque "forçar refazer" para substituir.');
  }

  const targetSlot = existingMirrorSlot ?? findNextFreeMirrorSlot(episode);
  if (!targetSlot) {
    throw new Error('Todos os 5 slots de fontes deste episódio já estão preenchidos.');
  }

  const runSlotUpdate = async (withMirrorColumn: boolean): Promise<Record<string, unknown> | undefined> => {
    if (targetSlot === 1) {
      const rows = withMirrorColumn
        ? await sql`
            UPDATE public.player_episodes
            SET video_url = ${normalizedBlobUrl}, source_kind = ${derivedKind}, force_proxy = false, is_mirror = true, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `
        : await sql`
            UPDATE public.player_episodes
            SET video_url = ${normalizedBlobUrl}, source_kind = ${derivedKind}, force_proxy = false, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `;
      return (rows as Array<Record<string, unknown>>)[0];
    }
    if (targetSlot === 2) {
      const rows = withMirrorColumn
        ? await sql`
            UPDATE public.player_episodes
            SET video_url_2 = ${normalizedBlobUrl}, source_kind_2 = ${derivedKind}, force_proxy_2 = false, is_mirror_2 = true, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `
        : await sql`
            UPDATE public.player_episodes
            SET video_url_2 = ${normalizedBlobUrl}, source_kind_2 = ${derivedKind}, force_proxy_2 = false, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `;
      return (rows as Array<Record<string, unknown>>)[0];
    }
    if (targetSlot === 3) {
      const rows = withMirrorColumn
        ? await sql`
            UPDATE public.player_episodes
            SET video_url_3 = ${normalizedBlobUrl}, source_kind_3 = ${derivedKind}, force_proxy_3 = false, is_mirror_3 = true, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `
        : await sql`
            UPDATE public.player_episodes
            SET video_url_3 = ${normalizedBlobUrl}, source_kind_3 = ${derivedKind}, force_proxy_3 = false, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `;
      return (rows as Array<Record<string, unknown>>)[0];
    }
    if (targetSlot === 4) {
      const rows = withMirrorColumn
        ? await sql`
            UPDATE public.player_episodes
            SET video_url_4 = ${normalizedBlobUrl}, source_kind_4 = ${derivedKind}, force_proxy_4 = false, is_mirror_4 = true, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `
        : await sql`
            UPDATE public.player_episodes
            SET video_url_4 = ${normalizedBlobUrl}, source_kind_4 = ${derivedKind}, force_proxy_4 = false, updated_at = NOW()
            WHERE id = ${episode.id}
            RETURNING *
          `;
      return (rows as Array<Record<string, unknown>>)[0];
    }
    const rows = withMirrorColumn
      ? await sql`
          UPDATE public.player_episodes
          SET video_url_5 = ${normalizedBlobUrl}, source_kind_5 = ${derivedKind}, force_proxy_5 = false, is_mirror_5 = true, updated_at = NOW()
          WHERE id = ${episode.id}
          RETURNING *
        `
      : await sql`
          UPDATE public.player_episodes
          SET video_url_5 = ${normalizedBlobUrl}, source_kind_5 = ${derivedKind}, force_proxy_5 = false, updated_at = NOW()
          WHERE id = ${episode.id}
          RETURNING *
        `;
    return (rows as Array<Record<string, unknown>>)[0];
  };

  let row: Record<string, unknown> | undefined;
  try {
    row = await runSlotUpdate(true);
  } catch (err) {
    if (!isUndefinedColumnError(err)) {
      throw err;
    }
    row = await runSlotUpdate(false);
  }

  if (!row) {
    throw new Error('Episódio não encontrado ao gravar espelho.');
  }

  const mapped = mapEpisodeRow(row);
  if (targetSlot === 1) mapped.is_mirror = true;
  if (targetSlot === 2) mapped.is_mirror_2 = true;
  if (targetSlot === 3) mapped.is_mirror_3 = true;
  if (targetSlot === 4) mapped.is_mirror_4 = true;
  if (targetSlot === 5) mapped.is_mirror_5 = true;

  return {
    episode: mapped,
    slot: targetSlot,
  };
}

export async function deleteEpisode(id: string): Promise<boolean> {
  const cleanId = id.trim();
  if (!cleanId || !/^[A-Za-z0-9_-]+$/.test(cleanId)) {
    return false;
  }

  const sql = getSql();
  const rows = await sql`
    DELETE FROM public.player_episodes
    WHERE id = ${cleanId}
    RETURNING id
  `;
  return (rows as Array<Record<string, unknown>>).length > 0;
}

export function inspectDatabaseUrlSafely(rawUrl = process.env.DATABASE_URL): DatabaseEnvDiagnostic {
  const trimmed = rawUrl?.trim() ?? '';
  const vercelEnv = process.env.VERCEL_ENV?.trim() || null;
  const nodeEnv = process.env.NODE_ENV?.trim() || null;

  if (!trimmed) {
    return {
      configured: false,
      validUrl: false,
      parseError: 'DATABASE_URL não definida no ambiente do servidor.',
      hostname: null,
      database: null,
      hasUserInUrl: false,
      hasPasswordInUrl: false,
      hasPooling: false,
      vercelEnv,
      nodeEnv,
    };
  }

  let parsed: URL;
  let scheme: string;
  try {
    const rawParsed = new URL(trimmed);
    scheme = rawParsed.protocol.toLowerCase();
    // Parse with http: mirror just like @neondatabase/serverless so special-scheme rules apply consistently.
    parsed = new URL(`http:${trimmed.slice(rawParsed.protocol.length)}`);
  } catch {
    return {
      configured: true,
      validUrl: false,
      parseError:
        'DATABASE_URL não possui formato de URL válido (verifique se não há aspas extras, prefixo "psql" ou caracteres não escapados).',
      hostname: null,
      database: null,
      hasUserInUrl: false,
      hasPasswordInUrl: false,
      hasPooling: false,
      vercelEnv,
      nodeEnv,
    };
  }

  const isPostgres = scheme === 'postgres:' || scheme === 'postgresql:';
  if (!isPostgres) {
    return {
      configured: true,
      validUrl: false,
      parseError: `Esquema inválido na DATABASE_URL (${scheme}); esperado postgres:// ou postgresql://.`,
      hostname: null,
      database: null,
      hasUserInUrl: false,
      hasPasswordInUrl: false,
      hasPooling: false,
      vercelEnv,
      nodeEnv,
    };
  }

  const hostname = parsed.hostname && parsed.hostname !== '-' ? parsed.hostname : null;
  const dbName = parsed.pathname.replace(/^\/+/, '') || null;
  const hasUserInUrl = Boolean(parsed.username);
  const hasPasswordInUrl = Boolean(parsed.password);
  const hasPooling =
    Boolean(hostname?.includes('-pooler')) ||
    parsed.searchParams.has('pgbouncer') ||
    parsed.searchParams.has('pooler');

  const missingParts: string[] = [];
  if (!hostname) missingParts.push('hostname');
  if (!hasUserInUrl) missingParts.push('usuário');
  if (!dbName) missingParts.push('nome do banco (/neondb)');

  const validUrl = missingParts.length === 0;
  const parseError = validUrl
    ? null
    : `DATABASE_URL incompleta: ausente ${missingParts.join(', ')}.`;

  return {
    configured: true,
    validUrl,
    parseError,
    hostname,
    database: dbName,
    hasUserInUrl,
    hasPasswordInUrl,
    hasPooling,
    vercelEnv,
    nodeEnv,
  };
}

export function sanitizeDiagnosticError(
  err: unknown,
  rawUrl = process.env.DATABASE_URL
): SanitizedDbError {
  const name =
    err instanceof Error && err.name ? err.name : 'DatabaseError';
  let message =
    err instanceof Error && err.message
      ? err.message
      : 'Erro desconhecido ao consultar o Neon.';
  const trimmed = rawUrl?.trim();

  if (trimmed) {
    message = message.split(trimmed).join('[REDACTED_URL]');
    try {
      const rawParsed = new URL(trimmed);
      const parsed = new URL(`http:${trimmed.slice(rawParsed.protocol.length)}`);

      if (parsed.password) {
        message = message.split(parsed.password).join('[REDACTED]');
        try {
          const decodedPassword = decodeURIComponent(parsed.password);
          if (decodedPassword) {
            message = message.split(decodedPassword).join('[REDACTED]');
          }
        } catch {
          // Ignore invalid percent-encoding
        }
      }

      if (parsed.username) {
        message = message.split(parsed.username).join('[REDACTED_USER]');
        try {
          const decodedUser = decodeURIComponent(parsed.username);
          if (decodedUser) {
            message = message.split(decodedUser).join('[REDACTED_USER]');
          }
        } catch {
          // Ignore invalid percent-encoding
        }
      }
    } catch {
      // Ignore malformed URL during redaction
    }
  }

  message = message.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_POSTGRES_URL]');

  const rawCode =
    err && typeof err === 'object' && 'code' in err
      ? (err as { code?: unknown }).code
      : null;
  const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : null;

  return { name, code, message };
}

export type DiagnosticSqlTag = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown>;

function describeDriverShape(rows: unknown): string {
  if (Array.isArray(rows)) {
    const first = rows[0];
    const keys =
      first && typeof first === 'object' ? Object.keys(first as Record<string, unknown>) : [];
    return `array(${rows.length})${keys.length ? ` [${keys.join(', ')}]` : ''}`;
  }
  if (rows && typeof rows === 'object') {
    return `object(${Object.keys(rows as Record<string, unknown>).join(', ')})`;
  }
  return typeof rows;
}

export async function runDiagnosticWithSql(
  sql: DiagnosticSqlTag | null,
  env: DatabaseEnvDiagnostic,
  checkedAt = new Date().toISOString(),
  rawUrl = process.env.DATABASE_URL
): Promise<DatabaseDiagnosticResult> {
  if (!env.configured) {
    return {
      checkedAt,
      diagnosisCode: 'env_missing',
      diagnosisSummary: 'DATABASE_URL não está configurada no ambiente do servidor.',
      env,
      connectionEstablished: false,
      diagnosticQueryExecuted: false,
      rawResultShape: null,
      connectionError: {
        name: 'DatabaseNotConfiguredError',
        code: null,
        message: 'DATABASE_URL do Neon não está configurada no ambiente do servidor.',
      },
      connection: null,
      diagnosticQueryError: null,
      tableReadExecuted: false,
      episodeCount: null,
      tableReadError: null,
      unqualifiedTableReadOk: null,
      unqualifiedTableReadError: null,
      expectedColumns: [],
      missingColumns: [],
      forceProxyColumnsCount: 0,
      forceProxyColumnsTotal: 5,
      correctionSql: null,
    };
  }

  if (!env.validUrl || !sql) {
    return {
      checkedAt,
      diagnosisCode: 'env_invalid',
      diagnosisSummary:
        env.parseError ?? 'DATABASE_URL está configurada, mas não pôde ser interpretada.',
      env,
      connectionEstablished: false,
      diagnosticQueryExecuted: false,
      rawResultShape: null,
      connectionError: {
        name: 'InvalidDatabaseUrlError',
        code: null,
        message: env.parseError ?? 'Formato inválido de DATABASE_URL.',
      },
      connection: null,
      diagnosticQueryError: null,
      tableReadExecuted: false,
      episodeCount: null,
      tableReadError: null,
      unqualifiedTableReadOk: null,
      unqualifiedTableReadError: null,
      expectedColumns: [],
      missingColumns: [],
      forceProxyColumnsCount: 0,
      forceProxyColumnsTotal: 5,
      correctionSql: null,
    };
  }

  let currentDb: string | null = null;
  let currentSchema: string | null = null;
  let currentUser: string | null = null;
  let searchPath: string | null = null;
  let rawResultShape: string | null = null;

  // Etapa 2: Validar conexão e contexto da sessão no Neon
  try {
    const sessionRows = await sql`
      SELECT
        current_database() AS current_database,
        current_schema() AS current_schema,
        current_user AS current_user,
        current_setting('search_path') AS search_path
    `;
    rawResultShape = describeDriverShape(sessionRows);

    if (!Array.isArray(sessionRows) || sessionRows.length === 0 || typeof sessionRows[0] !== 'object' || sessionRows[0] === null) {
      return {
        checkedAt,
        diagnosisCode: 'result_interpretation_error',
        diagnosisSummary: `Conexão respondeu, mas o driver Neon retornou um formato inesperado (${rawResultShape}).`,
        env,
        connectionEstablished: true,
        diagnosticQueryExecuted: true,
        rawResultShape,
        connectionError: null,
        connection: null,
        diagnosticQueryError: {
          name: 'UnexpectedDriverResultError',
          code: null,
          message: `Esperado array não vazio de linhas do Neon; recebido: ${rawResultShape}.`,
        },
        tableReadExecuted: false,
        episodeCount: null,
        tableReadError: null,
        unqualifiedTableReadOk: null,
        unqualifiedTableReadError: null,
        expectedColumns: [],
        missingColumns: [],
        forceProxyColumnsCount: 0,
        forceProxyColumnsTotal: 5,
        correctionSql: null,
      };
    }

    const row = sessionRows[0] as Record<string, unknown>;
    currentDb = row.current_database !== null && row.current_database !== undefined ? String(row.current_database) : null;
    currentSchema = row.current_schema !== null && row.current_schema !== undefined ? String(row.current_schema) : null;
    currentUser = row.current_user !== null && row.current_user !== undefined ? String(row.current_user) : null;
    searchPath = row.search_path !== null && row.search_path !== undefined ? String(row.search_path) : null;
  } catch (err) {
    const connectionError = sanitizeDiagnosticError(err, rawUrl);
    return {
      checkedAt,
      diagnosisCode: 'connection_failed',
      diagnosisSummary: `DATABASE_URL está configurada (host ${env.hostname ?? 'desconhecido'}), mas a conexão/consulta inicial ao Neon falhou: ${connectionError.message}`,
      env,
      connectionEstablished: false,
      diagnosticQueryExecuted: false,
      rawResultShape,
      connectionError,
      connection: null,
      diagnosticQueryError: null,
      tableReadExecuted: false,
      episodeCount: null,
      tableReadError: null,
      unqualifiedTableReadOk: null,
      unqualifiedTableReadError: null,
      expectedColumns: [],
      missingColumns: [],
      forceProxyColumnsCount: 0,
      forceProxyColumnsTotal: 5,
      correctionSql: null,
    };
  }

  // Etapa 3: Verificar existência da tabela em public e no search_path
  let publicTable: string | null = null;
  let resolvedTable: string | null = null;
  let diagnosticQueryExecuted = false;
  let diagnosticQueryError: SanitizedDbError | null = null;

  try {
    const regRows = await sql`
      SELECT
        to_regclass('public.player_episodes')::text AS public_table,
        to_regclass('player_episodes')::text AS resolved_table
    `;
    diagnosticQueryExecuted = true;
    if (Array.isArray(regRows) && regRows[0] && typeof regRows[0] === 'object') {
      const regRow = regRows[0] as Record<string, unknown>;
      publicTable =
        regRow.public_table !== null && regRow.public_table !== undefined
          ? String(regRow.public_table)
          : null;
      resolvedTable =
        regRow.resolved_table !== null && regRow.resolved_table !== undefined
          ? String(regRow.resolved_table)
          : null;
    }
  } catch (err) {
    diagnosticQueryError = sanitizeDiagnosticError(err, rawUrl);
  }

  const connection: DatabaseQueryDiagnostic = {
    current_database: currentDb,
    current_schema: currentSchema,
    current_user: currentUser,
    search_path: searchPath,
    public_table: publicTable,
    resolved_table: resolvedTable,
  };

  // Etapa 4: Consulta simples somente leitura à tabela public.player_episodes e player_episodes
  let tableReadExecuted = false;
  let episodeCount: number | null = null;
  let tableReadError: SanitizedDbError | null = null;

  try {
    const countRows = await sql`
      SELECT COUNT(*)::int AS episode_count
      FROM public.player_episodes
    `;
    tableReadExecuted = true;
    if (Array.isArray(countRows) && countRows[0] && typeof countRows[0] === 'object') {
      const val = (countRows[0] as Record<string, unknown>).episode_count;
      episodeCount = val !== null && val !== undefined && !Number.isNaN(Number(val)) ? Number(val) : null;
    }
  } catch (err) {
    tableReadError = sanitizeDiagnosticError(err, rawUrl);
  }

  let unqualifiedTableReadOk: boolean | null = null;
  let unqualifiedTableReadError: SanitizedDbError | null = null;

  try {
    await sql`
      SELECT COUNT(*)::int AS episode_count
      FROM player_episodes
    `;
    unqualifiedTableReadOk = true;
  } catch (err) {
    unqualifiedTableReadOk = false;
    unqualifiedTableReadError = sanitizeDiagnosticError(err, rawUrl);
  }

  let diagnosisCode: DatabaseDiagnosisCode = 'ok';
  let diagnosisSummary = `Conexão ativa no banco "${currentDb ?? '?'}" (schema "${currentSchema ?? '?'}") e leitura de public.player_episodes bem-sucedida (${episodeCount ?? 0} registro(s)).`;

  const expectedColumns = [
    'id',
    'title',
    'poster_url',
    'video_url',
    'video_url_2',
    'video_url_3',
    'video_url_4',
    'video_url_5',
    'force_proxy',
    'force_proxy_2',
    'force_proxy_3',
    'force_proxy_4',
    'force_proxy_5',
    'created_at',
    'updated_at',
  ];
  let existingColumns: string[] = [];
  try {
    const colRows = await sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'player_episodes'
    `;
    if (Array.isArray(colRows)) {
      existingColumns = colRows.map((r: any) => String(r.column_name));
    }
  } catch {}

  const expectedProxyColumns = [
    'force_proxy',
    'force_proxy_2',
    'force_proxy_3',
    'force_proxy_4',
    'force_proxy_5',
  ];
  const forceProxyColumnsCount = expectedProxyColumns.filter((c) => existingColumns.includes(c)).length;
  const forceProxyColumnsTotal = 5;

  const missingColumns = expectedColumns.filter((c) => !existingColumns.includes(c));
  const correctionSql = missingColumns.length > 0
    ? missingColumns.map((c) => `ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS ${c} ${c.startsWith('force_proxy') ? 'boolean DEFAULT true' : 'TEXT'};`).join('\n')
    : null;

  if (missingColumns.length > 0 && diagnosisCode === 'ok') {
    diagnosisCode = 'query_failed';
    diagnosisSummary = `Tabela public.player_episodes encontrada, mas faltam colunas essenciais: ${missingColumns.join(', ')}. Aplique o SQL de correção abaixo.`;
  }

  if (diagnosticQueryError) {
    diagnosisCode = 'query_failed';
    diagnosisSummary = `Conexão estabelecida no banco "${currentDb ?? '?'}", mas a consulta de metadados falhou: ${diagnosticQueryError.message}`;
  } else if (!publicTable) {
    diagnosisCode = 'table_missing_in_public';
    diagnosisSummary = `Conexão estabelecida no banco "${currentDb ?? '?'}" (host "${env.hostname ?? '?'}"), mas public.player_episodes retornou NULL. Isso indica que o ambiente está conectado a outro banco, projeto ou branch do Neon onde a migration não foi aplicada.`;
  } else if (tableReadError) {
    diagnosisCode = 'query_failed';
    diagnosisSummary = `Tabela public.player_episodes encontrada (${publicTable}), mas SELECT COUNT(*) falhou: ${tableReadError.message}`;
  } else if (unqualifiedTableReadOk === false || !resolvedTable) {
    diagnosisCode = 'search_path_mismatch';
    diagnosisSummary = `Tabela public.player_episodes acessível (${episodeCount ?? 0} registro(s)), porém a consulta sem schema ("player_episodes") falhou com search_path="${searchPath ?? 'desconhecido'}".`;
  }

  return {
    checkedAt,
    diagnosisCode,
    diagnosisSummary,
    env,
    connectionEstablished: true,
    diagnosticQueryExecuted,
    rawResultShape,
    connectionError: null,
    connection,
    diagnosticQueryError,
    tableReadExecuted,
    episodeCount,
    tableReadError,
    unqualifiedTableReadOk,
    unqualifiedTableReadError,
    expectedColumns,
    missingColumns,
    forceProxyColumnsCount,
    forceProxyColumnsTotal,
    correctionSql,
  };
}

export async function diagnoseDatabaseConnection(): Promise<DatabaseDiagnosticResult> {
  const checkedAt = new Date().toISOString();
  const env = inspectDatabaseUrlSafely();

  if (!env.configured || !env.validUrl) {
    return runDiagnosticWithSql(null, env, checkedAt);
  }

  let sql: DiagnosticSqlTag;
  try {
    sql = getSql() as unknown as DiagnosticSqlTag;
  } catch (err) {
    const connectionError = sanitizeDiagnosticError(err);
    return {
      checkedAt,
      diagnosisCode: env.configured ? 'connection_failed' : 'env_missing',
      diagnosisSummary: connectionError.message,
      env,
      connectionEstablished: false,
      diagnosticQueryExecuted: false,
      rawResultShape: null,
      connectionError,
      connection: null,
      diagnosticQueryError: null,
      tableReadExecuted: false,
      episodeCount: null,
      tableReadError: null,
      unqualifiedTableReadOk: null,
      unqualifiedTableReadError: null,
      expectedColumns: [],
      missingColumns: [],
      forceProxyColumnsCount: 0,
      forceProxyColumnsTotal: 5,
      correctionSql: null,
    };
  }

  return runDiagnosticWithSql(sql, env, checkedAt);
}

export const EXPECTED_PROXY_COLUMNS = [
  'force_proxy',
  'force_proxy_2',
  'force_proxy_3',
  'force_proxy_4',
  'force_proxy_5',
] as const;

export async function verifySchemaOnBoot(): Promise<{
  existingColumns: string[];
  missingColumns: string[];
  forceProxyColumnsCount: number;
  correctionSql: string | null;
}> {
  if (!isDatabaseConfigured()) {
    return {
      existingColumns: [],
      missingColumns: [],
      forceProxyColumnsCount: 0,
      correctionSql: null,
    };
  }

  try {
    const sql = getSql();
    const colRows = await sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'player_episodes'
    `;
    const existing = Array.isArray(colRows) ? colRows.map((r: any) => String(r.column_name)) : [];
    const missing = EXPECTED_PROXY_COLUMNS.filter((c) => !existing.includes(c));
    const forceProxyColumnsCount = EXPECTED_PROXY_COLUMNS.filter((c) => existing.includes(c)).length;

    const correctionSql = missing.length > 0
      ? missing
          .map((c) => `ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS ${c} boolean DEFAULT true;`)
          .join('\n')
      : null;

    if (missing.length > 0) {
      console.warn(
        `[BOOT SCHEMA WARNING] Colunas force_proxy ausentes (${forceProxyColumnsCount}/5 presentes): ${missing.join(', ')}\n` +
        `SQL pronto para aplicar no Neon:\n${correctionSql}`
      );
    } else {
      console.log(`[BOOT SCHEMA OK] 5/5 colunas force_proxy verificadas em player_episodes.`);
    }

    return {
      existingColumns: existing,
      missingColumns: missing,
      forceProxyColumnsCount,
      correctionSql,
    };
  } catch (err: any) {
    console.warn('[BOOT SCHEMA ERROR] Não foi possível verificar colunas no boot:', err?.message || err);
    return {
      existingColumns: [],
      missingColumns: [],
      forceProxyColumnsCount: 0,
      correctionSql: null,
    };
  }
}

// Inicia verificação no boot do servidor caso esteja em ambiente Node/Server
if (typeof window === 'undefined' && isDatabaseConfigured()) {
  void verifySchemaOnBoot();
}

export async function createMuxMirrorJobDb(
  episodeId1: string,
  episodeId2: string,
  sourceUrl1: string,
  sourceUrl2: string,
  options?: {
    sqlOverride?: any;
    requireAllowedMediaHost?: boolean;
    extraAllowedHosts?: readonly string[];
  }
): Promise<{
  jobId: string;
  isExisting: boolean;
  jobStatus: string;
  preservedUrls: { sourceUrl1: string; sourceUrl2: string };
}> {
  let e1 = episodeId1.trim();
  let e2 = episodeId2.trim();
  let u1 = assertValidMuxJobSourceUrl(sourceUrl1, 'source_url_1', {
    requireAllowedMediaHost: options?.requireAllowedMediaHost,
    extraAllowedHosts: options?.extraAllowedHosts,
  });
  let u2 = assertValidMuxJobSourceUrl(sourceUrl2, 'source_url_2', {
    requireAllowedMediaHost: options?.requireAllowedMediaHost,
    extraAllowedHosts: options?.extraAllowedHosts,
  });

  // Stable pair identity regardless of order
  if (e1 > e2) {
    const tmpE = e1; e1 = e2; e2 = tmpE;
    const tmpU = u1; u1 = u2; u2 = tmpU;
  }

  const sql = options?.sqlOverride ?? getSql();

  const idempotencyKey = crypto
    .createHash('sha256')
    .update(`${e1}:${e2}:${u1}:${u2}`)
    .digest('hex');

  // Check for active job for this canonical pair
  const activeRows = await sql`
    SELECT id, status
    FROM public.mux_mirror_jobs
    WHERE episode_id_1 = ${e1} AND episode_id_2 = ${e2}
      AND status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading')
    LIMIT 1
  `;

  if (Array.isArray(activeRows) && activeRows.length > 0) {
    return {
      jobId: String(activeRows[0].id),
      isExisting: true,
      jobStatus: String(activeRows[0].status),
      preservedUrls: { sourceUrl1: u1, sourceUrl2: u2 },
    };
  }

  const rows = await sql`
    INSERT INTO public.mux_mirror_jobs (
      episode_id_1, episode_id_2, source_url_1, source_url_2, idempotency_key, status, attempt_count, error_message, updated_at
    ) VALUES (
      ${e1}, ${e2}, ${u1}, ${u2}, ${idempotencyKey}, 'pending', 0, NULL, now()
    )
    ON CONFLICT (idempotency_key) DO UPDATE
    SET status = 'pending',
        error_message = NULL,
        attempt_count = 0,
        updated_at = now()
    RETURNING id, status
  `;

  const jobId = String((rows[0] as any).id);
  const jobStatus = String((rows[0] as any).status);
  return {
    jobId,
    isExisting: false,
    jobStatus,
    preservedUrls: { sourceUrl1: u1, sourceUrl2: u2 },
  };
}

export async function updateJobStatusToFailedDb(jobId: string, errorMessage: string): Promise<void> {
  const sql = getSql();
  await sql`
    UPDATE public.mux_mirror_jobs
    SET status = 'failed',
        error_message = ${errorMessage},
        updated_at = now()
    WHERE id = ${jobId} AND status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading')
  `;
}

export async function getMuxMirrorJobByIdDb(
  jobId: string,
  sqlOverride?: any
): Promise<MuxJobStatusView | null> {
  const sql = sqlOverride ?? getSql();
  const rows = await sql`
    SELECT id, status, episode_id_1, episode_id_2, source_url_1, source_url_2,
           attempt_count, max_attempts, error_message, progress_percent,
           video_1_duration, video_2_duration,
           mux_asset_id, mux_playback_id, created_at, updated_at, completed_at
    FROM public.mux_mirror_jobs
    WHERE id = ${jobId}
    LIMIT 1
  `;
  const job = Array.isArray(rows) ? (rows[0] ?? null) : null;
  if (!job) return null;

  let assetDurationSeconds: unknown = null;
  let clipRows: Array<{ player_episode_id: string; clip_start_seconds: unknown; clip_end_seconds: unknown }> = [];
  if (job.mux_asset_id) {
    const assetRows = await sql`
      SELECT duration_seconds
      FROM public.mux_assets
      WHERE mux_asset_id = ${String(job.mux_asset_id)}
      LIMIT 1
    `;
    if (Array.isArray(assetRows) && assetRows.length > 0) {
      assetDurationSeconds = (assetRows[0] as any).duration_seconds;
    }

    const fetchedClips = await sql`
      SELECT player_episode_id, clip_start_seconds, clip_end_seconds
      FROM public.mux_asset_episodes
      WHERE mux_asset_id = ${String(job.mux_asset_id)}
        AND player_episode_id IN (${String(job.episode_id_1)}, ${String(job.episode_id_2)})
    `;
    if (Array.isArray(fetchedClips)) {
      clipRows = fetchedClips as any[];
    }
  }

  const fetchedEpisodes = await sql`
    SELECT id, title, video_url
    FROM public.player_episodes
    WHERE id IN (${String(job.episode_id_1)}, ${String(job.episode_id_2)})
  `;
  const episodeRows = Array.isArray(fetchedEpisodes) ? (fetchedEpisodes as any[]) : [];

  return buildValidatedMuxJobView({
    job,
    assetDurationSeconds,
    clipRows,
    episodeRows,
  });
}

export interface GumletMirrorAsset {
  id?: string;
  episode_id: string;
  asset_id: string;
  source_url: string;
  status: string;
  playback_url?: string | null;
  error_message?: string | null;
  progress_percent?: number;
  created_at?: string;
  updated_at?: string;
}

const gumletMirrorAssetMemory = new Map<string, GumletMirrorAsset>();

export async function saveGumletMirrorAssetDb(asset: {
  episodeId: string;
  assetId: string;
  sourceUrl: string;
  status: string;
  playbackUrl?: string | null;
  errorMessage?: string | null;
  progressPercent?: number;
}): Promise<void> {
  const memoryRecord: GumletMirrorAsset = {
    episode_id: asset.episodeId,
    asset_id: asset.assetId,
    source_url: asset.sourceUrl,
    status: asset.status,
    playback_url: asset.playbackUrl ?? null,
    error_message: asset.errorMessage ?? null,
    progress_percent: asset.progressPercent ?? 0,
    updated_at: new Date().toISOString(),
  };
  gumletMirrorAssetMemory.set(asset.episodeId, memoryRecord);

  if (!isDatabaseConfigured()) return;
  try {
    const sql = getSql();
    await sql`
      INSERT INTO public.gumlet_mirror_assets (
        episode_id, asset_id, source_url, status, playback_url, error_message, progress_percent
      ) VALUES (
        ${asset.episodeId},
        ${asset.assetId},
        ${asset.sourceUrl},
        ${asset.status},
        ${asset.playbackUrl ?? null},
        ${asset.errorMessage ?? null},
        ${asset.progressPercent ?? 0}
      )
      ON CONFLICT (asset_id) DO UPDATE SET
        status = EXCLUDED.status,
        playback_url = COALESCE(EXCLUDED.playback_url, public.gumlet_mirror_assets.playback_url),
        error_message = EXCLUDED.error_message,
        progress_percent = EXCLUDED.progress_percent,
        updated_at = NOW()
    `;
  } catch (err) {
    // Fail-soft if migration 0013 is not yet applied
    console.warn('[Gumlet DB] Falha ao persistir gumlet_mirror_asset:', err);
  }
}

export async function getGumletMirrorAssetByEpisodeIdDb(
  episodeId: string
): Promise<GumletMirrorAsset | null> {
  if (isDatabaseConfigured()) {
    try {
      const sql = getSql();
      const rows = await sql`
        SELECT id, episode_id, asset_id, source_url, status, playback_url, error_message, progress_percent, created_at, updated_at
        FROM public.gumlet_mirror_assets
        WHERE episode_id = ${episodeId}
        ORDER BY created_at DESC
        LIMIT 1
      `;
      if (Array.isArray(rows) && rows.length > 0) {
        const row = rows[0] as Record<string, unknown>;
        return {
          id: String(row.id),
          episode_id: String(row.episode_id),
          asset_id: String(row.asset_id),
          source_url: String(row.source_url),
          status: String(row.status),
          playback_url: row.playback_url ? String(row.playback_url) : null,
          error_message: row.error_message ? String(row.error_message) : null,
          progress_percent: Number(row.progress_percent ?? 0),
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
        };
      }
    } catch {
      // Fallback para memória
    }
  }
  return gumletMirrorAssetMemory.get(episodeId) ?? null;
}

export async function saveGumletMirrorToEpisodeDb(
  episodeId: string,
  playbackUrl: string
): Promise<{ episode: PlayerEpisode; slot: 1 | 2 | 3 | 4 | 5 }> {
  const episode = await getEpisodeById(episodeId);
  if (!episode) {
    throw new Error('Episódio não encontrado.');
  }

  const slots: Array<{ slot: 1 | 2 | 3 | 4 | 5; url: string | null; isMirror: boolean | null }> = [
    { slot: 1, url: episode.video_url, isMirror: episode.is_mirror },
    { slot: 2, url: episode.video_url_2, isMirror: episode.is_mirror_2 },
    { slot: 3, url: episode.video_url_3, isMirror: episode.is_mirror_3 },
    { slot: 4, url: episode.video_url_4, isMirror: episode.is_mirror_4 },
    { slot: 5, url: episode.video_url_5, isMirror: episode.is_mirror_5 },
  ];

  // 1. Se algum slot já contiver Gumlet, atualiza esse slot
  let targetSlot: 1 | 2 | 3 | 4 | 5 | null = null;
  for (const s of slots) {
    if (s.url && (s.url.includes('gumlet.io') || s.url.includes('gumlet.com'))) {
      targetSlot = s.slot;
      break;
    }
  }

  // 2. Senão, encontra o primeiro slot livre entre 2, 3, 4, 5
  if (!targetSlot) {
    for (const s of [2, 3, 4, 5] as const) {
      const match = slots.find((x) => x.slot === s);
      if (!match?.url || !match.url.trim()) {
        targetSlot = s;
        break;
      }
    }
  }

  // 3. Fallback: se todos estiverem ocupados
  if (!targetSlot) {
    targetSlot = !slots[0].url?.trim() ? 1 : 5;
  }

  const sql = getSql();
  const runUpdate = async (withMirror: boolean) => {
    if (targetSlot === 1) {
      return withMirror
        ? await sql`UPDATE public.player_episodes SET video_url = ${playbackUrl}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`
        : await sql`UPDATE public.player_episodes SET video_url = ${playbackUrl}, source_kind = 'hls', force_proxy = false, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`;
    }
    if (targetSlot === 2) {
      return withMirror
        ? await sql`UPDATE public.player_episodes SET video_url_2 = ${playbackUrl}, source_kind_2 = 'hls', force_proxy_2 = false, is_mirror_2 = true, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`
        : await sql`UPDATE public.player_episodes SET video_url_2 = ${playbackUrl}, source_kind_2 = 'hls', force_proxy_2 = false, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`;
    }
    if (targetSlot === 3) {
      return withMirror
        ? await sql`UPDATE public.player_episodes SET video_url_3 = ${playbackUrl}, source_kind_3 = 'hls', force_proxy_3 = false, is_mirror_3 = true, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`
        : await sql`UPDATE public.player_episodes SET video_url_3 = ${playbackUrl}, source_kind_3 = 'hls', force_proxy_3 = false, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`;
    }
    if (targetSlot === 4) {
      return withMirror
        ? await sql`UPDATE public.player_episodes SET video_url_4 = ${playbackUrl}, source_kind_4 = 'hls', force_proxy_4 = false, is_mirror_4 = true, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`
        : await sql`UPDATE public.player_episodes SET video_url_4 = ${playbackUrl}, source_kind_4 = 'hls', force_proxy_4 = false, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`;
    }
    return withMirror
      ? await sql`UPDATE public.player_episodes SET video_url_5 = ${playbackUrl}, source_kind_5 = 'hls', force_proxy_5 = false, is_mirror_5 = true, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`
      : await sql`UPDATE public.player_episodes SET video_url_5 = ${playbackUrl}, source_kind_5 = 'hls', force_proxy_5 = false, updated_at = NOW() WHERE id = ${episode.id} RETURNING *`;
  };

  let rows: any;
  try {
    rows = await runUpdate(true);
  } catch {
    rows = await runUpdate(false);
  }

  const updatedEpisode = mapEpisodeRow((rows as any[])[0]);
  return { episode: updatedEpisode, slot: targetSlot };
}

export interface EpisodeSubtitleMeta {
  id: string;
  episode_id: string;
  lang: string;
  label: string;
  source_type: 'upload' | 'external_url';
  external_url: string | null;
  size_bytes: number;
  is_default: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface EpisodeSubtitleRecord {
  id: string;
  episode_id: string;
  lang: string;
  label: string;
  vtt_content: string;
  size_bytes: number;
  is_default: boolean;
  sort_order: number;
  updated_at: string;
}

export function generateSubtitleId(): string {
  return `sub_${crypto.randomBytes(12).toString('base64url')}`;
}

function mapSubtitleMetaRow(row: any): EpisodeSubtitleMeta {
  return {
    id: String(row.id),
    episode_id: String(row.episode_id),
    lang: String(row.lang),
    label: String(row.label),
    source_type: row.source_type === 'external_url' ? 'external_url' : 'upload',
    external_url: row.external_url ? String(row.external_url) : null,
    size_bytes: Number(row.size_bytes ?? 0),
    is_default: Boolean(row.is_default),
    sort_order: Number(row.sort_order ?? 0),
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ''),
  };
}

export async function listEpisodeSubtitles(episodeId: string): Promise<EpisodeSubtitleMeta[]> {
  const cleanEpisodeId = String(episodeId ?? '').trim();
  if (!cleanEpisodeId) return [];
  const sql = getSql();
  const rows = await sql`
    SELECT
      id,
      episode_id,
      lang,
      label,
      source_type,
      external_url,
      size_bytes,
      is_default,
      sort_order,
      created_at,
      updated_at
    FROM public.player_episode_subtitles
    WHERE episode_id = ${cleanEpisodeId}
    ORDER BY sort_order ASC, created_at ASC
  `;
  return (Array.isArray(rows) ? rows : []).map(mapSubtitleMetaRow);
}

export async function getEpisodeSubtitleMetaById(
  subtitleId: string
): Promise<EpisodeSubtitleMeta | null> {
  const cleanId = String(subtitleId ?? '').trim();
  if (!cleanId) return null;
  const sql = getSql();
  const rows = await sql`
    SELECT
      id,
      episode_id,
      lang,
      label,
      source_type,
      external_url,
      size_bytes,
      is_default,
      sort_order,
      created_at,
      updated_at
    FROM public.player_episode_subtitles
    WHERE id = ${cleanId}
    LIMIT 1
  `;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return mapSubtitleMetaRow(rows[0]);
}

export async function getSubtitleById(subtitleId: string): Promise<EpisodeSubtitleRecord | null> {
  const cleanId = String(subtitleId ?? '').trim();
  if (!cleanId) return null;
  const sql = getSql();
  const rows = await sql`
    SELECT
      id,
      episode_id,
      lang,
      label,
      vtt_content,
      size_bytes,
      is_default,
      sort_order,
      updated_at
    FROM public.player_episode_subtitles
    WHERE id = ${cleanId}
    LIMIT 1
  `;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0] as any;
  return {
    id: String(row.id),
    episode_id: String(row.episode_id),
    lang: String(row.lang),
    label: String(row.label),
    vtt_content: String(row.vtt_content),
    size_bytes: Number(row.size_bytes ?? 0),
    is_default: Boolean(row.is_default),
    sort_order: Number(row.sort_order ?? 0),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ''),
  };
}

export async function createEpisodeSubtitle(input: {
  id?: string;
  episode_id: string;
  lang: string;
  label: string;
  source_type: 'upload' | 'external_url';
  external_url?: string | null;
  vtt_content: string;
  size_bytes: number;
  is_default?: boolean;
  sort_order?: number;
}): Promise<EpisodeSubtitleMeta> {
  const sql = getSql() as ReturnType<typeof getSql> & {
    transaction?: (queries: any[]) => Promise<any[]>;
  };
  const id = input.id?.trim() || generateSubtitleId();
  const isDefault = Boolean(input.is_default);
  const externalUrl = input.source_type === 'external_url' ? (input.external_url?.trim() || null) : null;

  let sortOrder = typeof input.sort_order === 'number' && Number.isFinite(input.sort_order)
    ? Math.max(0, Math.floor(input.sort_order))
    : -1;

  if (sortOrder < 0) {
    const orderRows = await sql`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order
      FROM public.player_episode_subtitles
      WHERE episode_id = ${input.episode_id}
    `;
    const nextOrder = Number((orderRows as any[])?.[0]?.next_order ?? 0);
    sortOrder = Number.isFinite(nextOrder) && nextOrder >= 0 ? Math.floor(nextOrder) : 0;
  }

  if (isDefault && typeof sql.transaction === 'function') {
    const results = await sql.transaction([
      sql`
        UPDATE public.player_episode_subtitles
        SET is_default = false, updated_at = NOW()
        WHERE episode_id = ${input.episode_id} AND is_default = true
      `,
      sql`
        INSERT INTO public.player_episode_subtitles (
          id, episode_id, lang, label, source_type, external_url,
          vtt_content, size_bytes, is_default, sort_order, created_at, updated_at
        ) VALUES (
          ${id},
          ${input.episode_id},
          ${input.lang},
          ${input.label},
          ${input.source_type},
          ${externalUrl},
          ${input.vtt_content},
          ${input.size_bytes},
          true,
          ${sortOrder},
          NOW(),
          NOW()
        )
        RETURNING
          id, episode_id, lang, label, source_type, external_url,
          size_bytes, is_default, sort_order, created_at, updated_at
      `,
    ]);
    const insertedRows = results?.[1];
    return mapSubtitleMetaRow((insertedRows as any[])[0]);
  }

  if (isDefault) {
    await sql`
      UPDATE public.player_episode_subtitles
      SET is_default = false, updated_at = NOW()
      WHERE episode_id = ${input.episode_id} AND is_default = true
    `;
  }

  const rows = await sql`
    INSERT INTO public.player_episode_subtitles (
      id, episode_id, lang, label, source_type, external_url,
      vtt_content, size_bytes, is_default, sort_order, created_at, updated_at
    ) VALUES (
      ${id},
      ${input.episode_id},
      ${input.lang},
      ${input.label},
      ${input.source_type},
      ${externalUrl},
      ${input.vtt_content},
      ${input.size_bytes},
      ${isDefault},
      ${sortOrder},
      NOW(),
      NOW()
    )
    RETURNING
      id, episode_id, lang, label, source_type, external_url,
      size_bytes, is_default, sort_order, created_at, updated_at
  `;

  return mapSubtitleMetaRow((rows as any[])[0]);
}

export async function updateEpisodeSubtitle(
  subtitleId: string,
  patch: {
    lang?: string;
    label?: string;
    is_default?: boolean;
    sort_order?: number;
    source_type?: 'upload' | 'external_url';
    external_url?: string | null;
    vtt_content?: string;
    size_bytes?: number;
  }
): Promise<EpisodeSubtitleMeta | null> {
  const existing = await getEpisodeSubtitleMetaById(subtitleId);
  if (!existing) return null;

  const sql = getSql() as ReturnType<typeof getSql> & {
    transaction?: (queries: any[]) => Promise<any[]>;
  };

  const nextLang = patch.lang ?? existing.lang;
  const nextLabel = patch.label ?? existing.label;
  const nextIsDefault = patch.is_default !== undefined ? Boolean(patch.is_default) : existing.is_default;
  const nextSortOrder =
    typeof patch.sort_order === 'number' && Number.isFinite(patch.sort_order)
      ? Math.max(0, Math.floor(patch.sort_order))
      : existing.sort_order;
  const nextSourceType = patch.source_type ?? existing.source_type;
  const nextExternalUrl =
    patch.external_url !== undefined
      ? nextSourceType === 'external_url'
        ? patch.external_url?.trim() || null
        : null
      : existing.external_url;

  const replaceContent = typeof patch.vtt_content === 'string' && typeof patch.size_bytes === 'number';

  if (nextIsDefault && !existing.is_default && typeof sql.transaction === 'function') {
    const updateQuery = replaceContent
      ? sql`
          UPDATE public.player_episode_subtitles
          SET
            lang = ${nextLang},
            label = ${nextLabel},
            is_default = true,
            sort_order = ${nextSortOrder},
            source_type = ${nextSourceType},
            external_url = ${nextExternalUrl},
            vtt_content = ${patch.vtt_content!},
            size_bytes = ${patch.size_bytes!},
            updated_at = NOW()
          WHERE id = ${subtitleId}
          RETURNING
            id, episode_id, lang, label, source_type, external_url,
            size_bytes, is_default, sort_order, created_at, updated_at
        `
      : sql`
          UPDATE public.player_episode_subtitles
          SET
            lang = ${nextLang},
            label = ${nextLabel},
            is_default = true,
            sort_order = ${nextSortOrder},
            updated_at = NOW()
          WHERE id = ${subtitleId}
          RETURNING
            id, episode_id, lang, label, source_type, external_url,
            size_bytes, is_default, sort_order, created_at, updated_at
        `;
    const results = await sql.transaction([
      sql`
        UPDATE public.player_episode_subtitles
        SET is_default = false, updated_at = NOW()
        WHERE episode_id = ${existing.episode_id} AND id <> ${subtitleId} AND is_default = true
      `,
      updateQuery,
    ]);
    const updatedRows = results?.[1];
    if (!Array.isArray(updatedRows) || updatedRows.length === 0) return null;
    return mapSubtitleMetaRow(updatedRows[0]);
  }

  if (nextIsDefault && !existing.is_default) {
    await sql`
      UPDATE public.player_episode_subtitles
      SET is_default = false, updated_at = NOW()
      WHERE episode_id = ${existing.episode_id} AND id <> ${subtitleId} AND is_default = true
    `;
  }

  const rows = replaceContent
    ? await sql`
        UPDATE public.player_episode_subtitles
        SET
          lang = ${nextLang},
          label = ${nextLabel},
          is_default = ${nextIsDefault},
          sort_order = ${nextSortOrder},
          source_type = ${nextSourceType},
          external_url = ${nextExternalUrl},
          vtt_content = ${patch.vtt_content!},
          size_bytes = ${patch.size_bytes!},
          updated_at = NOW()
        WHERE id = ${subtitleId}
        RETURNING
          id, episode_id, lang, label, source_type, external_url,
          size_bytes, is_default, sort_order, created_at, updated_at
      `
    : await sql`
        UPDATE public.player_episode_subtitles
        SET
          lang = ${nextLang},
          label = ${nextLabel},
          is_default = ${nextIsDefault},
          sort_order = ${nextSortOrder},
          updated_at = NOW()
        WHERE id = ${subtitleId}
        RETURNING
          id, episode_id, lang, label, source_type, external_url,
          size_bytes, is_default, sort_order, created_at, updated_at
      `;

  if (!Array.isArray(rows) || rows.length === 0) return null;
  return mapSubtitleMetaRow(rows[0]);
}

export async function deleteEpisodeSubtitle(subtitleId: string): Promise<boolean> {
  const cleanId = String(subtitleId ?? '').trim();
  if (!cleanId) return false;
  const sql = getSql();
  const rows = await sql`
    DELETE FROM public.player_episode_subtitles
    WHERE id = ${cleanId}
    RETURNING id
  `;
  return Array.isArray(rows) && rows.length > 0;
}

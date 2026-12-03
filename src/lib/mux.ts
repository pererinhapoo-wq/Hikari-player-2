import fs from 'node:fs';
import { inspectMuxSourceUrl } from './mux-source-url';
import { assertSafeExternalUrl } from './ssrf';
import {
  buildMuxHlsUrl,
  buildValidatedMuxJobView,
  buildValidatedMuxMirrorClips,
  computeDurationToleranceSeconds,
  computeMuxEpisodeClipIntervals,
  parseMuxHlsClipParams,
  parseStrictPositiveDuration,
  validateConcatenatedDuration,
  type BuildMuxJobStatusInput,
  type MuxEpisodeClipIntervals,
  type MuxJobEpisodeClipInfo,
  type MuxJobStatusView,
  type ValidatedMuxMirrorClips,
} from './mux-clipping';

export {
  buildMuxHlsUrl,
  buildValidatedMuxJobView,
  buildValidatedMuxMirrorClips,
  computeDurationToleranceSeconds,
  computeMuxEpisodeClipIntervals,
  parseMuxHlsClipParams,
  parseStrictPositiveDuration,
  validateConcatenatedDuration,
  type BuildMuxJobStatusInput,
  type MuxEpisodeClipIntervals,
  type MuxJobEpisodeClipInfo,
  type MuxJobStatusView,
  type ValidatedMuxMirrorClips,
};

export const DEFAULT_MUX_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB (múltiplo exato de 256 KiB exigido pelo GCS/Mux)
export const DEFAULT_MUX_UPLOAD_TIMEOUT_SECONDS = 3600; // 1 hora

export interface MuxDirectUploadResponse {
  ok: boolean;
  uploadId?: string;
  uploadUrl?: string;
  error?: string;
}

export interface MuxAssetStatusResponse {
  ok: boolean;
  status?: string; // preparing, ready, errored
  assetId?: string;
  playbackId?: string;
  duration?: number;
  passthrough?: string;
  error?: string;
}

export interface MuxUploadStatusResponse {
  ok: boolean;
  status?: string; // waiting, asset_created, errored, cancelled, timed_out
  assetId?: string;
  uploadUrl?: string;
  passthrough?: string;
  httpStatus?: number;
  error?: string;
}

export interface MuxUploadOffsetResult {
  completed: boolean;
  offset: number;
}

export interface MuxOffsetQueryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface UploadToMuxResumableOptions {
  filePath: string;
  uploadUrl: string;
  jobId: string;
  leaseToken: string;
  sql: any;
  isFreshUpload?: boolean;
  chunkSize?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  offsetTimeoutMs?: number;
  chunkTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface UploadToMuxResumableResult {
  totalSize: number;
  confirmedOffset: number;
  alreadyCompleted: boolean;
}

export class MuxInconclusiveResponseError extends Error {
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'MuxInconclusiveResponseError';
    this.httpStatus = httpStatus;
  }
}

export class MuxInvalidOffsetError extends Error {
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'MuxInvalidOffsetError';
    this.httpStatus = httpStatus;
  }
}

export class MuxUploadUrlExpiredError extends Error {
  readonly httpStatus: number;
  constructor(message: string, httpStatus: number) {
    super(message);
    this.name = 'MuxUploadUrlExpiredError';
    this.httpStatus = httpStatus;
  }
}

export class MuxFencingTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MuxFencingTokenError';
  }
}

export function getMuxAuthHeaders(): Record<string, string> {
  const tokenId = (process.env.MUX_TOKEN_ID || '').trim();
  const tokenSecret = (process.env.MUX_TOKEN_SECRET || '').trim();
  if (!tokenId || !tokenSecret) {
    throw new Error('Credenciais do Mux (MUX_TOKEN_ID e MUX_TOKEN_SECRET) não configuradas no servidor.');
  }
  const credentials = Buffer.from(`${tokenId}:${tokenSecret}`).toString('base64');
  return {
    Authorization: `Basic ${credentials}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

export async function createMuxDirectUpload(
  jobId?: string,
  options?: { timeoutSeconds?: number }
): Promise<MuxDirectUploadResponse> {
  try {
    const headers = getMuxAuthHeaders();
    const timeoutSeconds = Math.min(604800, Math.max(60, options?.timeoutSeconds ?? DEFAULT_MUX_UPLOAD_TIMEOUT_SECONDS));
    const payload: Record<string, unknown> = {
      timeout: timeoutSeconds,
      new_asset_settings: {
        playback_policy: ['public'],
        mp4_support: 'none',
      },
      cors_origin: '*',
    };
    if (jobId) {
      (payload.new_asset_settings as Record<string, unknown>).passthrough = `hikari_job_${jobId}`;
      payload.passthrough = `hikari_job_${jobId}`;
    }

    const res = await fetch('https://api.mux.com/video/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, error: `Mux API (Direct Uploads) retornou HTTP ${res.status}: ${errText}` };
    }

    const json = (await res.json()) as { data?: { id?: string; url?: string } };
    const uploadId = json.data?.id;
    const uploadUrl = json.data?.url;

    if (!uploadId || !uploadUrl) {
      return { ok: false, error: 'Mux não retornou ID ou URL de upload direto válidos.' };
    }

    return { ok: true, uploadId, uploadUrl };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao criar Direct Upload no Mux.',
    };
  }
}

export async function checkMuxUploadStatus(uploadId: string): Promise<MuxUploadStatusResponse> {
  try {
    const headers = getMuxAuthHeaders();
    const res = await fetch(`https://api.mux.com/video/v1/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'GET',
      headers,
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        ok: false,
        httpStatus: res.status,
        error: `Mux API (Get Upload) retornou HTTP ${res.status}: ${errText}`,
      };
    }

    const json = (await res.json()) as {
      data?: {
        status?: string;
        asset_id?: string;
        url?: string;
        passthrough?: string;
        error?: { type?: string; message?: string };
      };
    };

    const data = json.data;
    if (!data) {
      return { ok: false, httpStatus: res.status, error: 'Dados do upload não encontrados na resposta do Mux.' };
    }

    return {
      ok: true,
      httpStatus: res.status,
      status: data.status,
      assetId: data.asset_id,
      uploadUrl: data.url,
      passthrough: data.passthrough,
      error: data.error?.message,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao consultar status do upload no Mux.',
    };
  }
}

export async function checkMuxAssetStatus(
  assetId: string,
  options?: { fetchFn?: typeof fetch }
): Promise<MuxAssetStatusResponse> {
  try {
    const fetchFn = options?.fetchFn ?? globalThis.fetch;
    const headers = getMuxAuthHeaders();
    const res = await fetchFn(`https://api.mux.com/video/v1/assets/${encodeURIComponent(assetId)}`, {
      method: 'GET',
      headers,
    });

    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, error: `Mux API (Get Asset) retornou HTTP ${res.status}: ${errText}` };
    }

    const json = (await res.json()) as {
      data?: {
        status?: string;
        id?: string;
        duration?: number;
        passthrough?: string;
        playback_ids?: Array<{ id: string; policy: string }>;
        errors?: { type?: string; messages?: string[] };
      };
    };

    const data = json.data;
    if (!data) {
      return { ok: false, error: 'Dados do asset não encontrados na resposta do Mux.' };
    }

    const status = data.status ?? 'unknown';
    const playbackId = data.playback_ids?.find((p) => p.policy === 'public')?.id || data.playback_ids?.[0]?.id;
    const duration = typeof data.duration === 'number' ? data.duration : undefined;
    const passthrough = typeof data.passthrough === 'string' && data.passthrough.trim() ? data.passthrough.trim() : undefined;
    const errorMsg = data.errors?.messages?.join('; ');

    return {
      ok: true,
      status,
      assetId: data.id,
      playbackId,
      duration,
      passthrough,
      error: errorMsg,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao consultar status do asset no Mux.',
    };
  }
}

export async function getMuxAssetByPlaybackId(
  playbackId: string,
  options?: { fetchFn?: typeof fetch }
): Promise<MuxAssetStatusResponse> {
  const cleanId = typeof playbackId === 'string' ? playbackId.trim() : '';
  if (!cleanId || !/^[A-Za-z0-9_-]+$/.test(cleanId)) {
    return { ok: false, error: `Playback ID inválido: "${String(playbackId)}"` };
  }

  try {
    const fetchFn = options?.fetchFn ?? globalThis.fetch;
    const headers = getMuxAuthHeaders();
    const res = await fetchFn(
      `https://api.mux.com/video/v1/playback-ids/${encodeURIComponent(cleanId)}`,
      {
        method: 'GET',
        headers,
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      return {
        ok: false,
        error: `Mux API (Get Playback ID) retornou HTTP ${res.status}: ${errText}`,
      };
    }

    const json = (await res.json()) as {
      data?: {
        id?: string;
        policy?: string;
        object?: { type?: string; id?: string };
      };
    };

    const objType = json.data?.object?.type;
    const assetId = json.data?.object?.id;
    if (objType !== 'asset' || !assetId) {
      return {
        ok: false,
        error: `Playback ID "${cleanId}" não aponta para um asset Mux válido (object.type=${String(objType)}).`,
      };
    }

    const assetStatus = await checkMuxAssetStatus(assetId, { fetchFn });
    if (!assetStatus.ok) {
      return assetStatus;
    }

    return {
      ...assetStatus,
      playbackId: assetStatus.playbackId || cleanId,
      assetId: assetStatus.assetId || assetId,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao consultar Playback ID no Mux.',
    };
  }
}

export interface CommitMuxMirrorCompletionOptions {
  sql: any;
  jobId: string;
  episodeId1: string;
  episodeId2: string;
  leaseToken: string;
  muxAssetId: string;
  playbackId: string;
  assetStatus: string;
  duration1: number;
  duration2: number;
  combinedDuration: number;
  assetDuration?: number;
  toleranceSeconds?: number;
  requireAssetDuration?: boolean;
}

export async function commitMuxMirrorCompletion(
  options: CommitMuxMirrorCompletionOptions
): Promise<ValidatedMuxMirrorClips> {
  const {
    sql,
    jobId,
    episodeId1,
    episodeId2,
    leaseToken,
    muxAssetId,
    playbackId,
    assetStatus,
    duration1,
    duration2,
    combinedDuration,
    assetDuration,
    toleranceSeconds,
    requireAssetDuration = true,
  } = options;

  if (!muxAssetId || !muxAssetId.trim()) {
    throw new Error('mux_asset_id ausente ao concluir espelhamento.');
  }
  if (!episodeId1 || !episodeId2 || episodeId1 === episodeId2) {
    throw new Error('IDs dos dois episódios inválidos ou duplicados ao concluir espelhamento.');
  }

  // Validação completa ANTES de abrir transação ou tocar nos registros de episódios/job no Neon
  const validated = buildValidatedMuxMirrorClips({
    playbackId,
    assetStatus,
    duration1,
    duration2,
    combinedDuration,
    assetDuration,
    toleranceSeconds,
  });

  if (
    requireAssetDuration &&
    (typeof assetDuration !== 'number' || !Number.isFinite(assetDuration) || assetDuration <= 0)
  ) {
    throw new Error(`Duração real do asset Mux ausente ou inválida ao concluir espelhamento: ${String(assetDuration)}`);
  }

  const { intervals, hls1, hls2 } = validated;

  const txResults = await sql.transaction((sqlTx: any) => [
    sqlTx`
      INSERT INTO public.mux_assets (mux_asset_id, mux_playback_id, status, duration_seconds)
      SELECT ${muxAssetId}, ${playbackId}, 'ready', ${assetDuration ?? intervals.totalDuration}
      WHERE EXISTS (
        SELECT 1
        FROM public.mux_mirror_jobs cur
        WHERE cur.id = ${jobId}
          AND cur.worker_lease_token = ${leaseToken}
          AND NOT EXISTS (
            SELECT 1
            FROM public.mux_mirror_jobs newer
            WHERE newer.id <> cur.id
              AND (newer.episode_id_1 IN (${episodeId1}, ${episodeId2}) OR newer.episode_id_2 IN (${episodeId1}, ${episodeId2}))
              AND newer.created_at > cur.created_at
              AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
          )
      )
      ON CONFLICT (mux_asset_id) DO UPDATE SET status = 'ready', mux_playback_id = ${playbackId}, duration_seconds = ${assetDuration ?? intervals.totalDuration}, updated_at = now()
    `,
    sqlTx`
      INSERT INTO public.mux_asset_episodes (mux_asset_id, player_episode_id, clip_start_seconds, clip_end_seconds)
      SELECT ${muxAssetId}, ${episodeId1}, ${intervals.episode1Start}, ${intervals.episode1End}
      WHERE EXISTS (
        SELECT 1
        FROM public.mux_mirror_jobs cur
        WHERE cur.id = ${jobId}
          AND cur.worker_lease_token = ${leaseToken}
          AND NOT EXISTS (
            SELECT 1
            FROM public.mux_mirror_jobs newer
            WHERE newer.id <> cur.id
              AND (newer.episode_id_1 IN (${episodeId1}, ${episodeId2}) OR newer.episode_id_2 IN (${episodeId1}, ${episodeId2}))
              AND newer.created_at > cur.created_at
              AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
          )
      )
      ON CONFLICT (mux_asset_id, player_episode_id) DO UPDATE SET clip_start_seconds = ${intervals.episode1Start}, clip_end_seconds = ${intervals.episode1End}
    `,
    sqlTx`
      INSERT INTO public.mux_asset_episodes (mux_asset_id, player_episode_id, clip_start_seconds, clip_end_seconds)
      SELECT ${muxAssetId}, ${episodeId2}, ${intervals.episode2Start}, ${intervals.episode2End}
      WHERE EXISTS (
        SELECT 1
        FROM public.mux_mirror_jobs cur
        WHERE cur.id = ${jobId}
          AND cur.worker_lease_token = ${leaseToken}
          AND NOT EXISTS (
            SELECT 1
            FROM public.mux_mirror_jobs newer
            WHERE newer.id <> cur.id
              AND (newer.episode_id_1 IN (${episodeId1}, ${episodeId2}) OR newer.episode_id_2 IN (${episodeId1}, ${episodeId2}))
              AND newer.created_at > cur.created_at
              AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
          )
      )
      ON CONFLICT (mux_asset_id, player_episode_id) DO UPDATE SET clip_start_seconds = ${intervals.episode2Start}, clip_end_seconds = ${intervals.episode2End}
    `,
    sqlTx`
      UPDATE public.player_episodes
      SET video_url = ${hls1}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = now()
      WHERE id = ${episodeId1}
        AND EXISTS (
          SELECT 1
          FROM public.mux_mirror_jobs cur
          WHERE cur.id = ${jobId}
            AND cur.worker_lease_token = ${leaseToken}
            AND NOT EXISTS (
              SELECT 1
              FROM public.mux_mirror_jobs newer
              WHERE newer.id <> cur.id
                AND (newer.episode_id_1 IN (${episodeId1}, ${episodeId2}) OR newer.episode_id_2 IN (${episodeId1}, ${episodeId2}))
                AND newer.created_at > cur.created_at
                AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
            )
        )
    `,
    sqlTx`
      UPDATE public.player_episodes
      SET video_url = ${hls2}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = now()
      WHERE id = ${episodeId2}
        AND EXISTS (
          SELECT 1
          FROM public.mux_mirror_jobs cur
          WHERE cur.id = ${jobId}
            AND cur.worker_lease_token = ${leaseToken}
            AND NOT EXISTS (
              SELECT 1
              FROM public.mux_mirror_jobs newer
              WHERE newer.id <> cur.id
                AND (newer.episode_id_1 IN (${episodeId1}, ${episodeId2}) OR newer.episode_id_2 IN (${episodeId1}, ${episodeId2}))
                AND newer.created_at > cur.created_at
                AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
            )
        )
    `,
    sqlTx`
      UPDATE public.mux_mirror_jobs
      SET status = 'ready',
          progress_percent = 100,
          video_1_duration = ${intervals.duration1},
          video_2_duration = ${intervals.duration2},
          mux_asset_id = ${muxAssetId},
          mux_playback_id = ${playbackId},
          error_message = NULL,
          completed_at = COALESCE(completed_at, now()),
          updated_at = now()
      WHERE id = ${jobId}
        AND worker_lease_token = ${leaseToken}
        AND NOT EXISTS (
          SELECT 1
          FROM public.mux_mirror_jobs newer
          WHERE newer.id <> ${jobId}
            AND (newer.episode_id_1 IN (${episodeId1}, ${episodeId2}) OR newer.episode_id_2 IN (${episodeId1}, ${episodeId2}))
            AND newer.created_at > mux_mirror_jobs.created_at
            AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
        )
      RETURNING id
    `,
  ]);

  const compRes = txResults[5];
  if (!Array.isArray(compRes) || compRes.length === 0) {
    throw new MuxFencingTokenError(
      'Fencing token violation ou job mais recente já existente ao concluir espelhamento.'
    );
  }

  return validated;
}

export interface RecoverExistingMuxAssetOptions {
  sql: any;
  playbackId?: string;
  jobId?: string;
  dryRun?: boolean;
  toleranceSeconds?: number;
  requireAllowedMediaHost?: boolean;
  extraAllowedHosts?: readonly string[];
  getAssetByPlaybackIdFn?: (playbackId: string) => Promise<MuxAssetStatusResponse>;
  getAssetStatusFn?: (assetId: string) => Promise<MuxAssetStatusResponse>;
  probeSourceDurationFn?: (sourceUrl: string) => Promise<number>;
}

export type RecoverDurationSource =
  | 'neon_job_durations'
  | 'neon_asset_episodes'
  | 'neon_historical_job'
  | 'neon_player_episodes'
  | 'source_probe';

export interface RecoverExistingMuxAssetResult {
  ok: boolean;
  persisted: boolean;
  dryRun: boolean;
  jobId?: string;
  muxAssetId?: string;
  playbackId?: string;
  assetStatus?: string;
  assetDuration?: number;
  duration1?: number;
  duration2?: number;
  hls1?: string;
  hls2?: string;
  intervals?: MuxEpisodeClipIntervals;
  durationSource?: RecoverDurationSource;
  avoidedSourceDownload?: boolean;
  missingData?: string[];
  error?: string;
}

export async function recoverExistingMuxAssetMirror(
  options: RecoverExistingMuxAssetOptions
): Promise<RecoverExistingMuxAssetResult> {
  const {
    sql,
    playbackId: inputPlaybackId,
    jobId: inputJobId,
    dryRun = false,
    toleranceSeconds,
    requireAllowedMediaHost = false,
    extraAllowedHosts,
    getAssetByPlaybackIdFn = getMuxAssetByPlaybackId,
    getAssetStatusFn = checkMuxAssetStatus,
    probeSourceDurationFn,
  } = options;

  const cleanPlaybackId = typeof inputPlaybackId === 'string' ? inputPlaybackId.trim() : '';
  const cleanJobId = typeof inputJobId === 'string' ? inputJobId.trim() : '';

  if (!cleanPlaybackId && !cleanJobId) {
    return {
      ok: false,
      persisted: false,
      dryRun,
      missingData: ['playbackId ou jobId'],
      error: 'Informe playbackId ou jobId para recuperar o asset existente.',
    };
  }

  // 1. Buscar job correspondente no Neon sem criar/modificar nenhum asset
  let jobRows = cleanJobId
    ? await sql`
        SELECT id, status, episode_id_1, episode_id_2, source_url_1, source_url_2,
               worker_lease_token, video_1_duration, video_2_duration, mux_asset_id, mux_playback_id
        FROM public.mux_mirror_jobs
        WHERE id = ${cleanJobId}
        LIMIT 1
      `
    : await sql`
        SELECT id, status, episode_id_1, episode_id_2, source_url_1, source_url_2,
               worker_lease_token, video_1_duration, video_2_duration, mux_asset_id, mux_playback_id
        FROM public.mux_mirror_jobs
        WHERE mux_playback_id = ${cleanPlaybackId}
        ORDER BY created_at DESC
        LIMIT 1
      `;

  let job = Array.isArray(jobRows) && jobRows.length > 0 ? (jobRows[0] as any) : null;
  let prefetchedAssetInfo: MuxAssetStatusResponse | null = null;

  // Fallback de localização caso mux_playback_id ainda não tenha sido gravado no job
  if (!job && cleanPlaybackId) {
    const neonAssetRows = await sql`
      SELECT mux_asset_id
      FROM public.mux_assets
      WHERE mux_playback_id = ${cleanPlaybackId}
      LIMIT 1
    `;
    const neonAssetId =
      Array.isArray(neonAssetRows) && neonAssetRows[0]?.mux_asset_id
        ? String(neonAssetRows[0].mux_asset_id).trim()
        : '';

    if (neonAssetId) {
      jobRows = await sql`
        SELECT id, status, episode_id_1, episode_id_2, source_url_1, source_url_2,
               worker_lease_token, video_1_duration, video_2_duration, mux_asset_id, mux_playback_id
        FROM public.mux_mirror_jobs
        WHERE mux_asset_id = ${neonAssetId}
        ORDER BY created_at DESC
        LIMIT 1
      `;
      job = Array.isArray(jobRows) && jobRows.length > 0 ? (jobRows[0] as any) : null;
    }

    if (!job) {
      prefetchedAssetInfo = await getAssetByPlaybackIdFn(cleanPlaybackId);
      if (prefetchedAssetInfo.ok && prefetchedAssetInfo.assetId) {
        const passthroughMatch =
          typeof prefetchedAssetInfo.passthrough === 'string'
            ? prefetchedAssetInfo.passthrough.match(/^hikari_job_(.+)$/)
            : null;
        const passthroughJobId = passthroughMatch?.[1]?.trim() || '';

        jobRows = passthroughJobId
          ? await sql`
              SELECT id, status, episode_id_1, episode_id_2, source_url_1, source_url_2,
                     worker_lease_token, video_1_duration, video_2_duration, mux_asset_id, mux_playback_id
              FROM public.mux_mirror_jobs
              WHERE mux_asset_id = ${prefetchedAssetInfo.assetId} OR id = ${passthroughJobId}
              ORDER BY created_at DESC
              LIMIT 1
            `
          : await sql`
              SELECT id, status, episode_id_1, episode_id_2, source_url_1, source_url_2,
                     worker_lease_token, video_1_duration, video_2_duration, mux_asset_id, mux_playback_id
              FROM public.mux_mirror_jobs
              WHERE mux_asset_id = ${prefetchedAssetInfo.assetId}
              ORDER BY created_at DESC
              LIMIT 1
            `;
        job = Array.isArray(jobRows) && jobRows.length > 0 ? (jobRows[0] as any) : null;
      }
    }
  }

  if (!job) {
    return {
      ok: false,
      persisted: false,
      dryRun,
      muxAssetId: prefetchedAssetInfo?.assetId,
      playbackId: cleanPlaybackId || undefined,
      missingData: ['registro correspondente em public.mux_mirror_jobs'],
      error: `Nenhum job encontrado em public.mux_mirror_jobs para ${cleanJobId ? `jobId=${cleanJobId}` : `playbackId=${cleanPlaybackId}`}.`,
    };
  }

  const effectivePlaybackId =
    cleanPlaybackId || (typeof job.mux_playback_id === 'string' ? job.mux_playback_id.trim() : '');
  const existingAssetId = typeof job.mux_asset_id === 'string' ? job.mux_asset_id.trim() : '';

  // 2. Consultar estado real do asset no Mux (sem criar/apagar/substituir/re-enviar)
  const assetInfo =
    prefetchedAssetInfo && prefetchedAssetInfo.ok
      ? prefetchedAssetInfo
      : existingAssetId
        ? await getAssetStatusFn(existingAssetId)
        : effectivePlaybackId
          ? await getAssetByPlaybackIdFn(effectivePlaybackId)
          : { ok: false, error: 'Nem mux_asset_id nem mux_playback_id disponíveis no job.' };

  if (!assetInfo.ok || !assetInfo.assetId) {
    return {
      ok: false,
      persisted: false,
      dryRun,
      jobId: String(job.id),
      playbackId: effectivePlaybackId || undefined,
      missingData: ['resposta válida da API Mux para o asset existente'],
      error: assetInfo.error || 'Não foi possível localizar o asset existente na API do Mux.',
    };
  }

  const resolvedPlaybackId = assetInfo.playbackId || effectivePlaybackId;
  if (!resolvedPlaybackId) {
    return {
      ok: false,
      persisted: false,
      dryRun,
      jobId: String(job.id),
      muxAssetId: assetInfo.assetId,
      assetStatus: assetInfo.status,
      missingData: ['playback_id público no asset Mux'],
      error: 'Asset Mux localizado, mas sem Playback ID disponível.',
    };
  }

  if (assetInfo.status !== 'ready') {
    return {
      ok: false,
      persisted: false,
      dryRun,
      jobId: String(job.id),
      muxAssetId: assetInfo.assetId,
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      missingData: [`asset Mux em estado ready (atual=${String(assetInfo.status)})`],
      error: `Asset Mux (${assetInfo.assetId}) não está pronto (status="${String(assetInfo.status)}").`,
    };
  }

  const assetDuration = parseStrictPositiveDuration(assetInfo.duration, 'mux_asset.duration');
  if (assetDuration === null) {
    return {
      ok: false,
      persisted: false,
      dryRun,
      jobId: String(job.id),
      muxAssetId: assetInfo.assetId,
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      missingData: ['duração real positiva do asset na API Mux'],
      error: `Asset Mux (${assetInfo.assetId}) retornou duração inválida: ${String(assetInfo.duration)}.`,
    };
  }

  // 3. Prioridade estrita para obter durações reais sem downloads desnecessários:
  //    Prioridade 1 (Neon): video_1_duration/video_2_duration no job -> mux_asset_episodes -> histórico de jobs -> player_episodes
  //    Prioridade 3 (Fontes originais): apenas para durações ainda ausentes após esgotar o Neon.
  let duration1 = parseStrictPositiveDuration(job.video_1_duration, 'video_1_duration');
  let duration2 = parseStrictPositiveDuration(job.video_2_duration, 'video_2_duration');
  let durationSource: RecoverDurationSource | undefined =
    duration1 !== null && duration2 !== null ? 'neon_job_durations' : undefined;

  if (duration1 === null || duration2 === null) {
    const clipRows = await sql`
      SELECT player_episode_id, clip_start_seconds, clip_end_seconds
      FROM public.mux_asset_episodes
      WHERE mux_asset_id = ${assetInfo.assetId}
    `;
    if (Array.isArray(clipRows)) {
      const c1 = clipRows.find((r: any) => String(r.player_episode_id) === String(job.episode_id_1));
      const c2 = clipRows.find((r: any) => String(r.player_episode_id) === String(job.episode_id_2));
      if (c1 && c2) {
        const s1 = Number(c1.clip_start_seconds);
        const e1 = Number(c1.clip_end_seconds);
        const s2 = Number(c2.clip_start_seconds);
        const e2 = Number(c2.clip_end_seconds);
        if (
          Number.isFinite(s1) &&
          Number.isFinite(e1) &&
          Number.isFinite(s2) &&
          Number.isFinite(e2) &&
          s1 === 0 &&
          e1 > 0 &&
          s2 === e1 &&
          e2 > s2
        ) {
          duration1 = e1;
          duration2 = Number((e2 - s2).toFixed(6));
          durationSource = 'neon_asset_episodes';
        }
      }
    }
  }

  if (duration1 === null || duration2 === null) {
    const historicalRows = await sql`
      SELECT id, video_1_duration, video_2_duration
      FROM public.mux_mirror_jobs
      WHERE id <> ${String(job.id)}
        AND video_1_duration IS NOT NULL
        AND video_2_duration IS NOT NULL
        AND (
          mux_asset_id = ${assetInfo.assetId}
          OR mux_playback_id = ${resolvedPlaybackId}
          OR (episode_id_1 = ${String(job.episode_id_1)} AND episode_id_2 = ${String(job.episode_id_2)})
        )
      ORDER BY created_at DESC
      LIMIT 5
    `;
    if (Array.isArray(historicalRows)) {
      for (const hist of historicalRows) {
        if (!hist || String(hist.id) === String(job.id)) continue;
        const hd1 = parseStrictPositiveDuration(hist.video_1_duration, 'hist_video_1_duration');
        const hd2 = parseStrictPositiveDuration(hist.video_2_duration, 'hist_video_2_duration');
        if (hd1 !== null && hd2 !== null) {
          duration1 = hd1;
          duration2 = hd2;
          durationSource = 'neon_historical_job';
          break;
        }
      }
    }
  }

  if (duration1 === null || duration2 === null) {
    const episodeUrlRows = await sql`
      SELECT id, video_url
      FROM public.player_episodes
      WHERE id IN (${String(job.episode_id_1)}, ${String(job.episode_id_2)})
    `;
    if (Array.isArray(episodeUrlRows)) {
      const ep1Row = episodeUrlRows.find((r: any) => String(r.id) === String(job.episode_id_1));
      const ep2Row = episodeUrlRows.find((r: any) => String(r.id) === String(job.episode_id_2));
      const p1 = ep1Row?.video_url ? parseMuxHlsClipParams(String(ep1Row.video_url)) : null;
      const p2 = ep2Row?.video_url ? parseMuxHlsClipParams(String(ep2Row.video_url)) : null;
      if (
        p1 &&
        p2 &&
        p1.playbackId === resolvedPlaybackId &&
        p2.playbackId === resolvedPlaybackId &&
        p1.startTime === 0 &&
        p1.endTime > 0 &&
        p2.startTime === p1.endTime &&
        p2.endTime > p2.startTime
      ) {
        duration1 = p1.endTime;
        duration2 = Number((p2.endTime - p2.startTime).toFixed(6));
        durationSource = 'neon_player_episodes';
      }
    }
  }

  if (duration1 === null || duration2 === null) {
    const u1 = typeof job.source_url_1 === 'string' ? job.source_url_1.trim() : '';
    const u2 = typeof job.source_url_2 === 'string' ? job.source_url_2.trim() : '';

    const checkUrl1 =
      duration1 === null && u1
        ? inspectMuxSourceUrl(u1, { requireAllowedMediaHost, extraAllowedHosts })
        : null;
    const checkUrl2 =
      duration2 === null && u2
        ? inspectMuxSourceUrl(u2, { requireAllowedMediaHost, extraAllowedHosts })
        : null;

    const wrapperOrInvalidErrors: string[] = [];
    if (checkUrl1 && !checkUrl1.ok) {
      wrapperOrInvalidErrors.push(`source_url_1: ${checkUrl1.error}`);
    }
    if (checkUrl2 && !checkUrl2.ok) {
      wrapperOrInvalidErrors.push(`source_url_2: ${checkUrl2.error}`);
    }

    if (wrapperOrInvalidErrors.length > 0) {
      return {
        ok: false,
        persisted: false,
        dryRun,
        jobId: String(job.id),
        muxAssetId: assetInfo.assetId,
        playbackId: resolvedPlaybackId,
        assetStatus: assetInfo.status,
        assetDuration,
        missingData: ['fontes diretas válidas de mídia'],
        error: `Durações ausentes no Neon e são necessárias fontes diretas válidas para prosseguir sem re-upload (${wrapperOrInvalidErrors.join(' | ')}).`,
      };
    }

    if (probeSourceDurationFn) {
      const missingUrls: string[] = [];
      if (duration1 === null && !u1) missingUrls.push('source_url_1');
      if (duration2 === null && !u2) missingUrls.push('source_url_2');

      if (missingUrls.length > 0) {
        return {
          ok: false,
          persisted: false,
          dryRun,
          jobId: String(job.id),
          muxAssetId: assetInfo.assetId,
          playbackId: resolvedPlaybackId,
          assetStatus: assetInfo.status,
          assetDuration,
          missingData: missingUrls,
          error: `Dados insuficientes para recuperar intervalos com segurança: ausente(s) ${missingUrls.join(', ')}. São necessárias fontes diretas válidas.`,
        };
      }

      try {
        if (duration1 === null) {
          assertSafeExternalUrl(u1);
          const probed1 = await probeSourceDurationFn(u1);
          duration1 = parseStrictPositiveDuration(probed1, 'probed_duration_1');
        }
        if (duration2 === null) {
          assertSafeExternalUrl(u2);
          const probed2 = await probeSourceDurationFn(u2);
          duration2 = parseStrictPositiveDuration(probed2, 'probed_duration_2');
        }
        if (duration1 !== null && duration2 !== null) {
          durationSource = 'source_probe';
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          persisted: false,
          dryRun,
          jobId: String(job.id),
          muxAssetId: assetInfo.assetId,
          playbackId: resolvedPlaybackId,
          assetStatus: assetInfo.status,
          assetDuration,
          missingData: ['probe de mídia válido das fontes originais'],
          error: msg,
        };
      }
    }
  }

  const missingData: string[] = [];
  if (duration1 === null) missingData.push('duration1 (duração real do episódio 1)');
  if (duration2 === null) missingData.push('duration2 (duração real do episódio 2)');

  if (missingData.length > 0 || duration1 === null || duration2 === null) {
    return {
      ok: false,
      persisted: false,
      dryRun,
      jobId: String(job.id),
      muxAssetId: assetInfo.assetId,
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      assetDuration,
      missingData,
      error: `Não há metadados suficientes para reconstruir os dois intervalos com segurança (faltando: ${missingData.join(', ')}).`,
    };
  }

  const avoidedSourceDownload = durationSource !== 'source_probe';

  // 4. Validar compatibilidade com assetDuration e gerar os dois links distintos
  let validated: ValidatedMuxMirrorClips;
  try {
    validated = buildValidatedMuxMirrorClips({
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      duration1,
      duration2,
      combinedDuration: Number((duration1 + duration2).toFixed(6)),
      assetDuration,
      toleranceSeconds,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      persisted: false,
      dryRun,
      jobId: String(job.id),
      muxAssetId: assetInfo.assetId,
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      assetDuration,
      duration1,
      duration2,
      durationSource,
      avoidedSourceDownload,
      missingData: ['compatibilidade entre durações dos episódios e duração real do asset Mux'],
      error: msg,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      persisted: false,
      dryRun: true,
      jobId: String(job.id),
      muxAssetId: assetInfo.assetId,
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      assetDuration,
      duration1: validated.intervals.duration1,
      duration2: validated.intervals.duration2,
      hls1: validated.hls1,
      hls2: validated.hls2,
      intervals: validated.intervals,
      durationSource,
      avoidedSourceDownload,
    };
  }

  // 5. Persistência atômica (protegida contra sobrescrita por job mais recente)
  const recoveryLeaseToken =
    typeof job.worker_lease_token === 'string' && job.worker_lease_token.trim()
      ? job.worker_lease_token.trim()
      : null;
  const ep1Id = String(job.episode_id_1);
  const ep2Id = String(job.episode_id_2);

  if (recoveryLeaseToken) {
    await commitMuxMirrorCompletion({
      sql,
      jobId: String(job.id),
      episodeId1: ep1Id,
      episodeId2: ep2Id,
      leaseToken: recoveryLeaseToken,
      muxAssetId: assetInfo.assetId,
      playbackId: resolvedPlaybackId,
      assetStatus: assetInfo.status,
      duration1: validated.intervals.duration1,
      duration2: validated.intervals.duration2,
      combinedDuration: validated.intervals.totalDuration,
      assetDuration,
      toleranceSeconds,
    });
  } else {
    const txResults = await sql.transaction((sqlTx: any) => [
      sqlTx`
        INSERT INTO public.mux_assets (mux_asset_id, mux_playback_id, status, duration_seconds)
        SELECT ${assetInfo.assetId}, ${resolvedPlaybackId}, 'ready', ${assetDuration}
        WHERE EXISTS (
          SELECT 1
          FROM public.mux_mirror_jobs cur
          WHERE cur.id = ${String(job.id)}
            AND cur.worker_lease_token IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM public.mux_mirror_jobs newer
              WHERE newer.id <> cur.id
                AND (newer.episode_id_1 IN (${ep1Id}, ${ep2Id}) OR newer.episode_id_2 IN (${ep1Id}, ${ep2Id}))
                AND newer.created_at > cur.created_at
                AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
            )
        )
        ON CONFLICT (mux_asset_id) DO UPDATE SET status = 'ready', mux_playback_id = ${resolvedPlaybackId}, duration_seconds = ${assetDuration}, updated_at = now()
      `,
      sqlTx`
        INSERT INTO public.mux_asset_episodes (mux_asset_id, player_episode_id, clip_start_seconds, clip_end_seconds)
        SELECT ${assetInfo.assetId}, ${ep1Id}, ${validated.intervals.episode1Start}, ${validated.intervals.episode1End}
        WHERE EXISTS (
          SELECT 1
          FROM public.mux_mirror_jobs cur
          WHERE cur.id = ${String(job.id)}
            AND cur.worker_lease_token IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM public.mux_mirror_jobs newer
              WHERE newer.id <> cur.id
                AND (newer.episode_id_1 IN (${ep1Id}, ${ep2Id}) OR newer.episode_id_2 IN (${ep1Id}, ${ep2Id}))
                AND newer.created_at > cur.created_at
                AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
            )
        )
        ON CONFLICT (mux_asset_id, player_episode_id) DO UPDATE SET clip_start_seconds = ${validated.intervals.episode1Start}, clip_end_seconds = ${validated.intervals.episode1End}
      `,
      sqlTx`
        INSERT INTO public.mux_asset_episodes (mux_asset_id, player_episode_id, clip_start_seconds, clip_end_seconds)
        SELECT ${assetInfo.assetId}, ${ep2Id}, ${validated.intervals.episode2Start}, ${validated.intervals.episode2End}
        WHERE EXISTS (
          SELECT 1
          FROM public.mux_mirror_jobs cur
          WHERE cur.id = ${String(job.id)}
            AND cur.worker_lease_token IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM public.mux_mirror_jobs newer
              WHERE newer.id <> cur.id
                AND (newer.episode_id_1 IN (${ep1Id}, ${ep2Id}) OR newer.episode_id_2 IN (${ep1Id}, ${ep2Id}))
                AND newer.created_at > cur.created_at
                AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
            )
        )
        ON CONFLICT (mux_asset_id, player_episode_id) DO UPDATE SET clip_start_seconds = ${validated.intervals.episode2Start}, clip_end_seconds = ${validated.intervals.episode2End}
      `,
      sqlTx`
        UPDATE public.player_episodes
        SET video_url = ${validated.hls1}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = now()
        WHERE id = ${ep1Id}
          AND EXISTS (
            SELECT 1
            FROM public.mux_mirror_jobs cur
            WHERE cur.id = ${String(job.id)}
              AND cur.worker_lease_token IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM public.mux_mirror_jobs newer
                WHERE newer.id <> cur.id
                  AND (newer.episode_id_1 IN (${ep1Id}, ${ep2Id}) OR newer.episode_id_2 IN (${ep1Id}, ${ep2Id}))
                  AND newer.created_at > cur.created_at
                  AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
              )
          )
      `,
      sqlTx`
        UPDATE public.player_episodes
        SET video_url = ${validated.hls2}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = now()
        WHERE id = ${ep2Id}
          AND EXISTS (
            SELECT 1
            FROM public.mux_mirror_jobs cur
            WHERE cur.id = ${String(job.id)}
              AND cur.worker_lease_token IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM public.mux_mirror_jobs newer
                WHERE newer.id <> cur.id
                  AND (newer.episode_id_1 IN (${ep1Id}, ${ep2Id}) OR newer.episode_id_2 IN (${ep1Id}, ${ep2Id}))
                  AND newer.created_at > cur.created_at
                  AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
              )
          )
      `,
      sqlTx`
        UPDATE public.mux_mirror_jobs
        SET status = 'ready',
            progress_percent = 100,
            video_1_duration = ${validated.intervals.duration1},
            video_2_duration = ${validated.intervals.duration2},
            mux_asset_id = ${assetInfo.assetId},
            mux_playback_id = ${resolvedPlaybackId},
            error_message = NULL,
            completed_at = COALESCE(completed_at, now()),
            updated_at = now()
        WHERE id = ${String(job.id)}
          AND worker_lease_token IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM public.mux_mirror_jobs newer
            WHERE newer.id <> ${String(job.id)}
              AND (newer.episode_id_1 IN (${ep1Id}, ${ep2Id}) OR newer.episode_id_2 IN (${ep1Id}, ${ep2Id}))
              AND newer.created_at > mux_mirror_jobs.created_at
              AND newer.status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading', 'ready')
          )
        RETURNING id
      `,
    ]);
    const compRes = txResults[5];
    if (!Array.isArray(compRes) || compRes.length === 0) {
      throw new MuxFencingTokenError('Recuperação bloqueada por job mais recente ou alteração concorrente.');
    }
  }

  return {
    ok: true,
    persisted: true,
    dryRun: false,
    jobId: String(job.id),
    muxAssetId: assetInfo.assetId,
    playbackId: resolvedPlaybackId,
    assetStatus: assetInfo.status,
    assetDuration,
    duration1: validated.intervals.duration1,
    duration2: validated.intervals.duration2,
    hls1: validated.hls1,
    hls2: validated.hls2,
    intervals: validated.intervals,
    durationSource,
    avoidedSourceDownload,
  };
}

/**
 * Faz o parsing estrito do cabeçalho Range retornado pelo Mux/GCS em respostas HTTP 308.
 * - Rejeita ausência de cabeçalho Range (nunca assume offset 0 sem confirmação do servidor).
 * - Aceita `bytes=0--1` ou `bytes=0-` apenas como confirmação explícita de 0 bytes recebidos.
 * - Aceita `bytes=0-<lastByte>` com `0 <= offset <= totalSize`.
 */
export function parseMuxUploadRangeHeader(
  rangeHeader: string | null | undefined,
  totalSize: number
): number {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new MuxInvalidOffsetError(`Tamanho total do arquivo inválido para upload resumível: ${totalSize}.`);
  }

  const trimmed = typeof rangeHeader === 'string' ? rangeHeader.trim() : '';
  if (!trimmed) {
    throw new MuxInconclusiveResponseError(
      'Resposta HTTP 308 recebida do Mux sem cabeçalho Range válido para determinar o offset.',
      308
    );
  }

  // Confirmação explícita de 0 bytes recebidos
  if (/^bytes=0--1$/i.test(trimmed) || /^bytes=0-$/i.test(trimmed)) {
    return 0;
  }

  const match = trimmed.match(/^bytes=0-(\d+)$/i);
  if (!match || !match[1]) {
    throw new MuxInvalidOffsetError(
      `Cabeçalho Range inválido ou malformado recebido do Mux: "${trimmed}".`,
      308
    );
  }

  const lastReceivedByte = Number(match[1]);
  const offset = lastReceivedByte + 1;

  if (!Number.isSafeInteger(lastReceivedByte) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new MuxInvalidOffsetError(`Offset retornado pelo Mux (${offset}) é inválido.`, 308);
  }

  if (offset > totalSize) {
    throw new MuxInvalidOffsetError(
      `Offset retornado pelo Mux (${offset}) excede o tamanho total (${totalSize}).`,
      308
    );
  }

  return offset;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isNonRetryableProtocolError(err: unknown): boolean {
  return (
    err instanceof MuxInconclusiveResponseError ||
    err instanceof MuxInvalidOffsetError ||
    err instanceof MuxUploadUrlExpiredError ||
    err instanceof MuxFencingTokenError
  );
}

async function readResponseTextSafely(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/**
 * Consulta o progresso atual de um Direct Upload do Mux/GCS usando:
 * `PUT <uploadUrl>` com `Content-Range: bytes * /<totalSize>` e `Content-Length: 0`.
 */
export async function getMuxUploadOffset(
  uploadUrl: string,
  totalSize: number,
  options: MuxOffsetQueryOptions = {}
): Promise<MuxUploadOffsetResult> {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new MuxInvalidOffsetError(`Tamanho total do arquivo inválido para consulta de offset: ${totalSize}.`);
  }

  const safeUrl = assertSafeExternalUrl(uploadUrl).toString();
  const maxRetries = Math.max(1, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 1000);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 30000);
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  let attempt = 0;
  let delay = baseDelayMs;

  while (attempt < maxRetries) {
    attempt++;
    try {
      const res = await fetchFn(safeUrl, {
        method: 'PUT',
        headers: {
          'Content-Range': `bytes */${totalSize}`,
          'Content-Length': '0',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 200 || res.status === 201) {
        return { completed: true, offset: totalSize };
      }

      if (res.status === 308) {
        const rangeHeader = res.headers.get('Range') || res.headers.get('range');
        const offset = parseMuxUploadRangeHeader(rangeHeader, totalSize);
        return { completed: offset === totalSize, offset };
      }

      if (res.status === 403 || res.status === 404 || res.status === 410) {
        throw new MuxUploadUrlExpiredError(
          `URL de upload do Mux expirada ou inválida (HTTP ${res.status}).`,
          res.status
        );
      }

      const errText = await readResponseTextSafely(res);

      if (isTransientHttpStatus(res.status)) {
        throw new Error(`Consulta de offset retornou erro transitório HTTP ${res.status}${errText ? `: ${errText}` : ''}`);
      }

      throw new MuxInconclusiveResponseError(
        `Resposta inconclusiva da API Mux ao consultar offset (HTTP ${res.status})${errText ? `: ${errText}` : ''}.`,
        res.status
      );
    } catch (err) {
      if (isNonRetryableProtocolError(err)) {
        throw err;
      }

      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Mux Resumable] Tentativa ${attempt}/${maxRetries} de consultar offset falhou: ${msg}`);

      if (attempt >= maxRetries) {
        throw new Error(`Falha temporária ao consultar offset no Mux após ${maxRetries} tentativas: ${msg}`);
      }

      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
      }
    }
  }

  throw new Error('Não foi possível determinar o offset do upload no Mux devido a falhas persistentes.');
}

async function assertFencingLease(sql: any, jobId: string, leaseToken: string, context: string): Promise<void> {
  const leaseCheck = await sql`
    SELECT id FROM public.mux_mirror_jobs
    WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
  `;
  if (!Array.isArray(leaseCheck) || leaseCheck.length === 0) {
    throw new MuxFencingTokenError(`Fencing token violation: lease perdida ${context}.`);
  }
}

async function persistConfirmedOffset(
  sql: any,
  jobId: string,
  leaseToken: string,
  confirmedOffset: number,
  totalSize: number,
  includeTotalBytes = false
): Promise<void> {
  const progress = Math.min(80, Math.floor(60 + (confirmedOffset / totalSize) * 20));
  const res = includeTotalBytes
    ? await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_upload_offset = ${confirmedOffset},
            mux_upload_total_bytes = ${totalSize},
            progress_percent = ${progress},
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `
    : await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_upload_offset = ${confirmedOffset},
            progress_percent = ${progress},
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `;

  if (!Array.isArray(res) || res.length === 0) {
    throw new MuxFencingTokenError('Fencing token violation ao persistir offset confirmado no Neon.');
  }
}

/**
 * Executa upload retomável em blocos (Content-Range) para uma URL de Direct Upload do Mux/GCS.
 * - Para uploads recém-criados (`isFreshUpload: true`), inicia no byte 0 sem consulta prévia
 *   (pois o GCS omite o cabeçalho Range no 308 quando 0 bytes foram persistidos).
 * - Para retomadas (`isFreshUpload: false`), consulta e valida o offset no servidor antes de enviar blocos.
 * - Nunca avança o offset ou persiste progresso no Neon sem confirmação explícita do servidor.
 */
export async function uploadToMuxResumable(
  options: UploadToMuxResumableOptions
): Promise<UploadToMuxResumableResult> {
  const {
    filePath,
    uploadUrl,
    jobId,
    leaseToken,
    sql,
    isFreshUpload = false,
    chunkSize = DEFAULT_MUX_CHUNK_SIZE,
    maxRetries = 3,
    baseDelayMs = 1000,
    offsetTimeoutMs = 30000,
    chunkTimeoutMs = 120000,
    fetchFn = globalThis.fetch,
  } = options;

  const safeUrl = assertSafeExternalUrl(uploadUrl).toString();
  const stats = fs.statSync(filePath);
  const totalSize = stats.size;

  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new MuxInvalidOffsetError(`Arquivo inválido ou vazio para upload no Mux (${totalSize} bytes).`);
  }

  let currentOffset = 0;

  if (isFreshUpload) {
    console.info(`[Mux Resumable] Upload recém-criado (${totalSize} bytes). Iniciando envio a partir do byte 0.`);
    await persistConfirmedOffset(sql, jobId, leaseToken, 0, totalSize, true);
  } else {
    const status = await getMuxUploadOffset(safeUrl, totalSize, {
      maxRetries,
      baseDelayMs,
      timeoutMs: offsetTimeoutMs,
      fetchFn,
    });
    currentOffset = status.offset;
    console.info(`[Mux Resumable] Offset confirmado pelo servidor Mux: ${currentOffset} / ${totalSize} bytes.`);

    await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize, true);

    if (status.completed || currentOffset >= totalSize) {
      return { totalSize, confirmedOffset: totalSize, alreadyCompleted: true };
    }
  }

  const effectiveChunkSize = Math.max(256 * 1024, chunkSize);
  const maxAttempts = Math.max(1, maxRetries);
  const fileDescriptor = fs.openSync(filePath, 'r');

  try {
    while (currentOffset < totalSize) {
      await assertFencingLease(sql, jobId, leaseToken, 'durante upload retomável');

      const end = Math.min(totalSize - 1, currentOffset + effectiveChunkSize - 1);
      const chunkLength = end - currentOffset + 1;
      const buffer = Buffer.alloc(chunkLength);
      fs.readSync(fileDescriptor, buffer, 0, chunkLength, currentOffset);

      let chunkAttempt = 0;
      let chunkDelay = baseDelayMs;
      let chunkDone = false;

      while (chunkAttempt < maxAttempts && !chunkDone) {
        chunkAttempt++;
        try {
          const res = await fetchFn(safeUrl, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Range': `bytes ${currentOffset}-${end}/${totalSize}`,
              'Content-Length': String(chunkLength),
            },
            body: buffer,
            duplex: 'half',
            redirect: 'manual',
            signal: AbortSignal.timeout(chunkTimeoutMs),
          } as any);

          if (res.status === 200 || res.status === 201) {
            currentOffset = totalSize;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }

          if (res.status === 308) {
            const rangeHeader = res.headers.get('Range') || res.headers.get('range');
            const confirmedOffset = parseMuxUploadRangeHeader(rangeHeader, totalSize);

            if (confirmedOffset < currentOffset) {
              throw new MuxInvalidOffsetError(
                `Servidor Mux retornou offset (${confirmedOffset}) menor que o offset atual (${currentOffset}).`,
                308
              );
            }

            if (confirmedOffset === currentOffset) {
              throw new MuxInconclusiveResponseError(
                `Servidor Mux retornou HTTP 308 sem avanço de bytes no bloco (${currentOffset}-${end}/${totalSize}).`,
                308
              );
            }

            currentOffset = confirmedOffset;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }

          if (res.status === 403 || res.status === 404 || res.status === 410) {
            throw new MuxUploadUrlExpiredError(
              `URL de upload do Mux expirada ou inválida durante envio de bloco (HTTP ${res.status}).`,
              res.status
            );
          }

          const errText = await readResponseTextSafely(res);

          if (isTransientHttpStatus(res.status)) {
            throw new Error(`Envio de bloco retornou erro transitório HTTP ${res.status}${errText ? `: ${errText}` : ''}`);
          }

          throw new MuxInconclusiveResponseError(
            `Resposta inesperada no upload retomável (HTTP ${res.status})${errText ? `: ${errText}` : ''}.`,
            res.status
          );
        } catch (err) {
          if (isNonRetryableProtocolError(err)) {
            throw err;
          }

          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[Mux Resumable] Falha transitória no bloco ${currentOffset}-${end} (tentativa ${chunkAttempt}/${maxAttempts}): ${msg}`
          );

          if (chunkAttempt >= maxAttempts) {
            throw new Error(`Falha permanente no envio de bloco após ${maxAttempts} tentativas: ${msg}`);
          }

          if (chunkDelay > 0) {
            await new Promise((r) => setTimeout(r, chunkDelay));
            chunkDelay *= 2;
          }

          await assertFencingLease(sql, jobId, leaseToken, 'durante recuperação de bloco');

          // Reconciliar com o servidor antes de reenviar para evitar duplicação caso o bloco tenha sido persistido parcialmente ou totalmente
          const reconciled = await getMuxUploadOffset(safeUrl, totalSize, {
            maxRetries: maxAttempts,
            baseDelayMs,
            timeoutMs: offsetTimeoutMs,
            fetchFn,
          });

          if (reconciled.offset < currentOffset) {
            throw new MuxInvalidOffsetError(
              `Offset reconciliado (${reconciled.offset}) é menor que o offset atual (${currentOffset}).`
            );
          }

          if (reconciled.completed || reconciled.offset >= totalSize) {
            currentOffset = totalSize;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }

          if (reconciled.offset > currentOffset) {
            currentOffset = reconciled.offset;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }
        }
      }
    }
  } finally {
    fs.closeSync(fileDescriptor);
  }

  return {
    totalSize,
    confirmedOffset: currentOffset,
    alreadyCompleted: false,
  };
}


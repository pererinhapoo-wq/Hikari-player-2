export interface MuxEpisodeClipIntervals {
  duration1: number;
  duration2: number;
  totalDuration: number;
  episode1Start: number;
  episode1End: number;
  episode2Start: number;
  episode2End: number;
}

export interface ValidatedMuxMirrorClips {
  intervals: MuxEpisodeClipIntervals;
  hls1: string;
  hls2: string;
}

export interface MuxJobEpisodeClipInfo {
  episodeId: string;
  title?: string | null;
  hlsUrl: string;
  startSeconds: number;
  endSeconds: number;
}

export interface MuxJobStatusView {
  id: string;
  status: string;
  episode_id_1: string;
  episode_id_2: string;
  source_url_1: string;
  source_url_2: string;
  attempt_count: number;
  max_attempts: number;
  error_message: string | null;
  progress_percent: number;
  mux_asset_id: string | null;
  mux_playback_id: string | null;
  video_1_duration: number | null;
  video_2_duration: number | null;
  hls_url_1: string | null;
  hls_url_2: string | null;
  episode_1_clip_start: number | null;
  episode_1_clip_end: number | null;
  episode_2_clip_start: number | null;
  episode_2_clip_end: number | null;
  episodes_clips: MuxJobEpisodeClipInfo[];
  intervals_valid: boolean;
  validation_error: string | null;
  created_at?: unknown;
  updated_at?: unknown;
  completed_at?: unknown;
}

export function parseStrictPositiveDuration(raw: unknown, label = 'duração'): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return parsed;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw;
  }
  return null;
}

export function computeDurationToleranceSeconds(
  expectedTotalDuration: number,
  customToleranceSeconds?: number
): number {
  if (customToleranceSeconds !== undefined) {
    if (!Number.isFinite(customToleranceSeconds) || customToleranceSeconds < 0) {
      throw new Error(`Tolerância de duração inválida: ${customToleranceSeconds}`);
    }
    return customToleranceSeconds;
  }
  return Math.max(2.0, Math.min(15.0, expectedTotalDuration * 0.02));
}

export function validateConcatenatedDuration(
  duration1: number,
  duration2: number,
  combinedDuration: number,
  toleranceSeconds?: number
): { expectedTotal: number; combinedDuration: number; diffSeconds: number; toleranceSeconds: number } {
  if (typeof duration1 !== 'number' || !Number.isFinite(duration1) || duration1 <= 0) {
    throw new Error(`Duração inválida para o episódio 1: ${String(duration1)}`);
  }
  if (typeof duration2 !== 'number' || !Number.isFinite(duration2) || duration2 <= 0) {
    throw new Error(`Duração inválida para o episódio 2: ${String(duration2)}`);
  }
  if (typeof combinedDuration !== 'number' || !Number.isFinite(combinedDuration) || combinedDuration <= 0) {
    throw new Error(`Duração inválida para o vídeo concatenado: ${String(combinedDuration)}`);
  }

  const expectedTotal = Number((duration1 + duration2).toFixed(6));
  const effectiveTolerance = computeDurationToleranceSeconds(expectedTotal, toleranceSeconds);
  const diffSeconds = Math.abs(combinedDuration - expectedTotal);

  if (diffSeconds > effectiveTolerance) {
    throw new Error(
      `Divergência significativa na duração concatenada: esperado ${expectedTotal}s (${duration1}s + ${duration2}s), obtido ${combinedDuration}s (diferença ${diffSeconds.toFixed(3)}s > tolerância ${effectiveTolerance.toFixed(3)}s).`
    );
  }

  return {
    expectedTotal,
    combinedDuration,
    diffSeconds,
    toleranceSeconds: effectiveTolerance,
  };
}

export function computeMuxEpisodeClipIntervals(
  duration1: number,
  duration2: number,
  assetDuration?: number,
  toleranceSeconds?: number
): MuxEpisodeClipIntervals {
  if (typeof duration1 !== 'number' || !Number.isFinite(duration1) || duration1 <= 0) {
    throw new Error(`Duração inválida para o episódio 1 ao calcular intervalos: ${String(duration1)}`);
  }
  if (typeof duration2 !== 'number' || !Number.isFinite(duration2) || duration2 <= 0) {
    throw new Error(`Duração inválida para o episódio 2 ao calcular intervalos: ${String(duration2)}`);
  }

  const episode1Start = 0;
  const episode1End = duration1;
  const episode2Start = duration1;
  const episode2End = Number((duration1 + duration2).toFixed(6));

  if (!(episode1End > episode1Start)) {
    throw new Error(`Intervalo inválido para o episódio 1: [${episode1Start}, ${episode1End}]`);
  }
  if (!(episode2End > episode2Start)) {
    throw new Error(`Intervalo inválido para o episódio 2: [${episode2Start}, ${episode2End}]`);
  }
  if (episode2Start !== episode1End) {
    throw new Error(`Inconsistência de fronteira entre episódios: ep1End=${episode1End}, ep2Start=${episode2Start}`);
  }

  if (assetDuration !== undefined) {
    if (typeof assetDuration !== 'number' || !Number.isFinite(assetDuration) || assetDuration <= 0) {
      throw new Error(`Duração real do asset inválida ao validar intervalos: ${String(assetDuration)}`);
    }
    const effectiveTolerance = computeDurationToleranceSeconds(episode2End, toleranceSeconds);
    if (episode2End - assetDuration > effectiveTolerance) {
      throw new Error(
        `Intervalo do episódio 2 (${episode2End}s) ultrapassa a duração real do asset (${assetDuration}s) além da tolerância (${effectiveTolerance.toFixed(3)}s).`
      );
    }
    if (Math.abs(assetDuration - episode2End) > effectiveTolerance) {
      throw new Error(
        `Duração real do asset (${assetDuration}s) diverge da soma esperada dos episódios (${episode2End}s) além da tolerância (${effectiveTolerance.toFixed(3)}s).`
      );
    }
  }

  return {
    duration1,
    duration2,
    totalDuration: episode2End,
    episode1Start,
    episode1End,
    episode2Start,
    episode2End,
  };
}

export function buildMuxHlsUrl(playbackId: string, startTime: number, endTime: number): string {
  if (typeof playbackId !== 'string') {
    throw new Error('Playback ID do Mux inválido (não é string).');
  }
  const cleanId = playbackId.trim();
  if (!cleanId || !/^[A-Za-z0-9_-]+$/.test(cleanId)) {
    throw new Error(`Playback ID do Mux vazio ou inválido: "${playbackId}"`);
  }

  if (typeof startTime !== 'number' || !Number.isFinite(startTime)) {
    throw new Error(`asset_start_time inválido (não numérico/finito): ${String(startTime)}`);
  }
  if (typeof endTime !== 'number' || !Number.isFinite(endTime)) {
    throw new Error(`asset_end_time inválido (não numérico/finito): ${String(endTime)}`);
  }
  if (startTime < 0) {
    throw new Error(`asset_start_time não pode ser negativo: ${startTime}`);
  }
  if (endTime <= 0) {
    throw new Error(`asset_end_time deve ser maior que zero: ${endTime}`);
  }
  if (endTime <= startTime) {
    throw new Error(
      `Intervalo inválido para Instant Clipping Mux: asset_end_time (${endTime}) deve ser maior que asset_start_time (${startTime}).`
    );
  }

  return `https://stream.mux.com/${cleanId}.m3u8?asset_start_time=${startTime}&asset_end_time=${endTime}`;
}

export function parseMuxHlsClipParams(
  hlsUrl: unknown
): { playbackId: string; startTime: number; endTime: number } | null {
  if (typeof hlsUrl !== 'string' || !hlsUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(hlsUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'stream.mux.com') {
    return null;
  }
  const match = parsed.pathname.match(/^\/([A-Za-z0-9_-]+)\.m3u8$/);
  if (!match || !match[1]) return null;

  const rawStart = parsed.searchParams.get('asset_start_time');
  const rawEnd = parsed.searchParams.get('asset_end_time');
  if (rawStart === null || rawEnd === null || rawStart.trim() === '' || rawEnd.trim() === '') {
    return null;
  }

  const startTime = Number(rawStart);
  const endTime = Number(rawEnd);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return null;
  if (startTime < 0 || endTime <= 0 || endTime <= startTime) return null;

  return {
    playbackId: match[1],
    startTime,
    endTime,
  };
}

export function buildValidatedMuxMirrorClips(params: {
  playbackId: string;
  assetStatus: string;
  duration1: number;
  duration2: number;
  combinedDuration: number;
  assetDuration?: number;
  toleranceSeconds?: number;
}): ValidatedMuxMirrorClips {
  if (params.assetStatus !== 'ready') {
    throw new Error(`Asset Mux não está pronto para publicação (status="${params.assetStatus}").`);
  }

  validateConcatenatedDuration(
    params.duration1,
    params.duration2,
    params.combinedDuration,
    params.toleranceSeconds
  );

  if (
    params.assetDuration !== undefined &&
    (typeof params.assetDuration !== 'number' ||
      !Number.isFinite(params.assetDuration) ||
      params.assetDuration <= 0)
  ) {
    throw new Error(`Duração real do asset Mux inválida ou ausente: ${String(params.assetDuration)}`);
  }

  const referenceAssetDuration = params.assetDuration ?? params.combinedDuration;
  const intervals = computeMuxEpisodeClipIntervals(
    params.duration1,
    params.duration2,
    referenceAssetDuration,
    params.toleranceSeconds
  );

  const hls1 = buildMuxHlsUrl(params.playbackId, intervals.episode1Start, intervals.episode1End);
  const hls2 = buildMuxHlsUrl(params.playbackId, intervals.episode2Start, intervals.episode2End);

  if (hls1 === hls2) {
    throw new Error('Falha de validação: os dois episódios geraram exatamente o mesmo link HLS.');
  }

  return { intervals, hls1, hls2 };
}

export interface BuildMuxJobStatusInput {
  job: Record<string, any>;
  assetDurationSeconds?: unknown;
  clipRows?: Array<{
    player_episode_id: string;
    clip_start_seconds: unknown;
    clip_end_seconds: unknown;
  }>;
  episodeRows?: Array<{
    id: string;
    title?: string | null;
    video_url?: string | null;
  }>;
}

export function buildValidatedMuxJobView(input: BuildMuxJobStatusInput): MuxJobStatusView {
  const { job, assetDurationSeconds, clipRows = [], episodeRows = [] } = input;
  const status = String(job.status ?? 'pending');
  const episodeId1 = String(job.episode_id_1 ?? '').trim();
  const episodeId2 = String(job.episode_id_2 ?? '').trim();
  const playbackId = typeof job.mux_playback_id === 'string' && job.mux_playback_id.trim()
    ? job.mux_playback_id.trim()
    : null;
  const muxAssetId = typeof job.mux_asset_id === 'string' && job.mux_asset_id.trim()
    ? job.mux_asset_id.trim()
    : null;

  const clipMap = new Map<string, { start: number; end: number }>();
  for (const row of clipRows) {
    const start = Number(row.clip_start_seconds);
    const end = Number(row.clip_end_seconds);
    if (
      row.player_episode_id &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      start >= 0 &&
      end > start
    ) {
      clipMap.set(String(row.player_episode_id), { start, end });
    }
  }

  const epMap = new Map<string, { title: string | null; videoUrl: string | null }>();
  for (const row of episodeRows) {
    if (row.id) {
      epMap.set(String(row.id), {
        title: row.title ?? null,
        videoUrl: typeof row.video_url === 'string' ? row.video_url.trim() : null,
      });
    }
  }

  // Preferir durações explícitas do job; se ausentes no registro antigo, tentar reconstruir de mux_asset_episodes quando válidos e contíguos
  let duration1 = parseStrictPositiveDuration(job.video_1_duration, 'video_1_duration');
  let duration2 = parseStrictPositiveDuration(job.video_2_duration, 'video_2_duration');

  if (duration1 === null || duration2 === null) {
    const c1 = clipMap.get(episodeId1);
    const c2 = clipMap.get(episodeId2);
    if (c1 && c2 && c1.start === 0 && c2.start === c1.end && c2.end > c2.start) {
      duration1 = c1.end;
      duration2 = Number((c2.end - c2.start).toFixed(6));
    }
  }

  let hls1: string | null = null;
  let hls2: string | null = null;
  let ep1Start: number | null = null;
  let ep1End: number | null = null;
  let ep2Start: number | null = null;
  let ep2End: number | null = null;
  let intervalsValid = false;
  let validationError: string | null = null;

  if (status === 'ready') {
    if (!playbackId) {
      validationError = 'Job marcado como concluído sem Playback ID do Mux.';
    } else if (duration1 === null || duration2 === null) {
      validationError =
        'Durações reais (video_1_duration / video_2_duration) ausentes ou zeradas; links Instant Clipping não podem ser considerados válidos.';
    } else {
      try {
        const parsedAssetDuration = parseStrictPositiveDuration(assetDurationSeconds, 'mux_assets.duration_seconds');
        const totalCombined = Number((duration1 + duration2).toFixed(6));
        const clips = buildValidatedMuxMirrorClips({
          playbackId,
          assetStatus: 'ready',
          duration1,
          duration2,
          combinedDuration: totalCombined,
          assetDuration: parsedAssetDuration ?? totalCombined,
        });

        // Se player_episodes já possui URLs persistidas, garantir que nenhuma tem intervalo zero ou inconsistente
        const persisted1 = epMap.get(episodeId1)?.videoUrl ?? null;
        const persisted2 = epMap.get(episodeId2)?.videoUrl ?? null;

        if (persisted1 !== null) {
          const parsedP1 = parseMuxHlsClipParams(persisted1);
          if (!parsedP1 || parsedP1.playbackId !== playbackId) {
            throw new Error(
              `Link HLS persistido no episódio 1 (${episodeId1}) possui intervalo inválido/zerado ou Playback ID divergente.`
            );
          }
        }
        if (persisted2 !== null) {
          const parsedP2 = parseMuxHlsClipParams(persisted2);
          if (!parsedP2 || parsedP2.playbackId !== playbackId) {
            throw new Error(
              `Link HLS persistido no episódio 2 (${episodeId2}) possui intervalo inválido/zerado ou Playback ID divergente.`
            );
          }
        }
        if (persisted1 && persisted2 && persisted1 === persisted2) {
          throw new Error('Links HLS persistidos nos dois episódios são idênticos.');
        }

        hls1 = persisted1 ?? clips.hls1;
        hls2 = persisted2 ?? clips.hls2;
        ep1Start = clips.intervals.episode1Start;
        ep1End = clips.intervals.episode1End;
        ep2Start = clips.intervals.episode2Start;
        ep2End = clips.intervals.episode2End;
        intervalsValid = true;
      } catch (err) {
        validationError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const episodesClips: MuxJobEpisodeClipInfo[] = [];
  if (intervalsValid && hls1 && hls2 && ep1Start !== null && ep1End !== null && ep2Start !== null && ep2End !== null) {
    episodesClips.push(
      {
        episodeId: episodeId1,
        title: epMap.get(episodeId1)?.title ?? null,
        hlsUrl: hls1,
        startSeconds: ep1Start,
        endSeconds: ep1End,
      },
      {
        episodeId: episodeId2,
        title: epMap.get(episodeId2)?.title ?? null,
        hlsUrl: hls2,
        startSeconds: ep2Start,
        endSeconds: ep2End,
      }
    );
  }

  return {
    id: String(job.id ?? ''),
    status,
    episode_id_1: episodeId1,
    episode_id_2: episodeId2,
    source_url_1: String(job.source_url_1 ?? ''),
    source_url_2: String(job.source_url_2 ?? ''),
    attempt_count: Number(job.attempt_count ?? 0),
    max_attempts: Number(job.max_attempts ?? 3),
    error_message: job.error_message ? String(job.error_message) : null,
    progress_percent: Number(job.progress_percent ?? 0),
    mux_asset_id: muxAssetId,
    mux_playback_id: playbackId,
    video_1_duration: duration1,
    video_2_duration: duration2,
    hls_url_1: hls1,
    hls_url_2: hls2,
    episode_1_clip_start: ep1Start,
    episode_1_clip_end: ep1End,
    episode_2_clip_start: ep2Start,
    episode_2_clip_end: ep2End,
    episodes_clips: episodesClips,
    intervals_valid: intervalsValid,
    validation_error: validationError,
    created_at: job.created_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at,
  };
}

import { detectEpisodeLanguageVariant, sanitizeAnimeName } from '@/lib/anime-library';
import type { DashboardPeriod } from '@/lib/dashboard-navigation';
import { getSql, isDatabaseConfigured, sanitizeDiagnosticError } from '@/lib/db';
import {
  computePlaybackDiagnosticsSummary,
  isErrorDiagnosticEventType,
  PLAYBACK_SOURCE_CATEGORY_LABELS,
  type PlaybackDeliveryMode,
  type PlaybackDiagnosticEvent,
  type PlaybackDiagnosticsSummary,
  type PlaybackSourceCategory,
} from '@/lib/playback-diagnostics';
import {
  getRetainedDiagnosticEvents,
  MAX_SERVER_DIAGNOSTIC_EVENTS,
} from '@/lib/playback-diagnostics-store';
import { detectSourceKind } from '@/lib/video-sources';

export interface TelemetryUnavailableMetric {
  available: false;
  reason: string;
  requiredTelemetry: string;
}

export interface TelemetryTimeBucket {
  key: string;
  label: string;
  playsStarted: number;
  playsCompleted: number;
  errors: number;
  buffering: number;
}

export interface DeliveryModeBreakdownItem {
  mode: PlaybackDeliveryMode;
  label: string;
  eventsCount: number;
  playsStarted: number;
  errorsCount: number;
}

export interface SlotBreakdownItem {
  slot: 1 | 2 | 3 | 4 | 5;
  label: string;
  playsStarted: number;
  errorsCount: number;
  failoverCount: number;
}

export interface CatalogLanguageBreakdown {
  totalEpisodes: number;
  dublado: number;
  legendado: number;
  unspecified: number;
}

export interface CatalogSourceBreakdown {
  hls: number;
  mp4: number;
  iframe: number;
  mirrorSlots: number;
  episodesWithFallback: number;
  episodesWithOpening: number;
}

export interface CatalogAnimeSummary {
  name: string;
  episodeCount: number;
  dubladoCount: number;
  legendadoCount: number;
}

export interface MuxCatalogSummary {
  available: boolean;
  totalAssets: number;
  readyAssets: number;
  totalJobs: number;
  readyJobs: number;
  activeJobs: number;
  failedJobs: number;
}

export interface CatalogStatsSnapshot {
  databaseConfigured: boolean;
  loadedAt: string;
  cached: boolean;
  errorMessage?: string;
  totalEpisodes: number;
  totalAnimes: number;
  episodesAddedInPeriod: number;
  languageBreakdown: CatalogLanguageBreakdown;
  sourceBreakdown: CatalogSourceBreakdown;
  topCatalogAnimes: CatalogAnimeSummary[];
  mux: MuxCatalogSummary;
}

export interface LiveSessionView {
  sessionId: string;
  animeName: string;
  episodeLabel: string;
  playerLabel: string;
  language: string;
  device: string;
  playbackSeconds: number;
  lastHeartbeatAt: string;
}

export interface PlaybackPeriodTelemetry {
  period: DashboardPeriod;
  storageMode: 'in_memory';
  maxRetainedEvents: number;
  retainedEventsTotal: number;
  periodEventsCount: number;
  ephemeralDiagnosticSessions: number;
  playClicks: number;
  initialLoads: number;
  summary: PlaybackDiagnosticsSummary;
  timeSeries: TelemetryTimeBucket[];
  deliveryBreakdown: DeliveryModeBreakdownItem[];
  slotBreakdown: SlotBreakdownItem[];
  recentEvents: PlaybackDiagnosticEvent[];
}

export interface PremiumDashboardPayload {
  authenticated: boolean;
  authConfigured: boolean;
  passwordConfigured: boolean;
  secretConfigured: boolean;
  databaseConfigured: boolean;
  period: DashboardPeriod;
  generatedAt: string;
  telemetry: PlaybackPeriodTelemetry | null;
  catalog: CatalogStatsSnapshot | null;
  unavailableMetrics: {
    liveViewers: TelemetryUnavailableMetric;
    uniqueViewersToday: TelemetryUnavailableMetric;
    watchHours: TelemetryUnavailableMetric;
    topEpisodes: TelemetryUnavailableMetric;
    topAnimes: TelemetryUnavailableMetric;
    audienceLanguageSplit: TelemetryUnavailableMetric;
    liveSessions: TelemetryUnavailableMetric;
  };
}

export const PERIOD_WINDOW_MS: Record<DashboardPeriod, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

const DELIVERY_MODE_LABELS: Record<PlaybackDeliveryMode, string> = {
  direct: 'Direto (CDN / Origem)',
  proxy: 'Proxy Hikari (/api/proxy)',
  iframe: 'Embed Iframe',
};

const UNAVAILABLE_METRICS_DEFINITIONS: PremiumDashboardPayload['unavailableMetrics'] = {
  liveViewers: {
    available: false,
    reason: 'Sem fonte de sessões ativas em tempo real.',
    requiredTelemetry:
      'Requer heartbeat periódico do player com sessionId consistente, episodeId e TTL de sessão ativa.',
  },
  uniqueViewersToday: {
    available: false,
    reason: 'Sem identificador persistente ou tabela diária de audiência.',
    requiredTelemetry:
      'Os eventos atuais de /api/playback-diagnostics usam IDs efêmeros por carregamento e ficam apenas em buffer de 500 eventos em memória.',
  },
  watchHours: {
    available: false,
    reason: 'O player ainda não reporta tempo assistido contínuo.',
    requiredTelemetry:
      'Requer envio de deltas/heartbeats de tempo reproduzido e tabela/agregação persistente.',
  },
  topEpisodes: {
    available: false,
    reason: 'Eventos atuais de diagnóstico não incluem episodeId.',
    requiredTelemetry:
      'Por privacidade/escopo atual, PlaybackDiagnosticEvent registra apenas categoria de fonte e slot sem vínculo ao episódio.',
  },
  topAnimes: {
    available: false,
    reason: 'Sem vínculo de reprodução por anime na telemetria atual.',
    requiredTelemetry:
      'Requer associação entre eventos de reprodução e episodeId/anime_name persistidos em banco.',
  },
  audienceLanguageSplit: {
    available: false,
    reason: 'Audiência por idioma (Dublado vs Legendado) indisponível.',
    requiredTelemetry:
      'Sem episodeId nos eventos de reprodução, não é possível medir reproduções por idioma; abaixo exibimos a distribuição real do catálogo cadastrado.',
  },
  liveSessions: {
    available: false,
    reason: 'Nenhuma fonte de sessões ao vivo conectada.',
    requiredTelemetry:
      'Requer aprovação para adicionar endpoint de heartbeat no player e armazenamento de sessões ativas (anime, episódio, player, idioma, dispositivo e tempo).',
  },
};

export function getPeriodLabelPtBr(period: DashboardPeriod): string {
  switch (period) {
    case '24h':
      return 'Últimas 24 horas';
    case '7d':
      return 'Últimos 7 dias';
    case '30d':
      return 'Últimos 30 dias';
  }
}

export function filterDiagnosticEventsByPeriod(
  events: readonly PlaybackDiagnosticEvent[],
  period: DashboardPeriod,
  nowMs = Date.now()
): PlaybackDiagnosticEvent[] {
  const cutoff = nowMs - PERIOD_WINDOW_MS[period];
  return events.filter((ev) => ev.timestamp >= cutoff && ev.timestamp <= nowMs + 60_000);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function buildTimeSeriesBuckets(
  events: readonly PlaybackDiagnosticEvent[],
  period: DashboardPeriod,
  nowMs = Date.now()
): TelemetryTimeBucket[] {
  const buckets: TelemetryTimeBucket[] = [];
  const bucketMap = new Map<string, TelemetryTimeBucket>();

  if (period === '24h') {
    const hourMs = 60 * 60 * 1000;
    const currentHourStart = Math.floor(nowMs / hourMs) * hourMs;
    for (let i = 23; i >= 0; i -= 1) {
      const ts = currentHourStart - i * hourMs;
      const d = new Date(ts);
      const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}-${pad2(d.getUTCHours())}`;
      const label = `${pad2(d.getHours())}h`;
      const bucket: TelemetryTimeBucket = {
        key,
        label,
        playsStarted: 0,
        playsCompleted: 0,
        errors: 0,
        buffering: 0,
      };
      buckets.push(bucket);
      bucketMap.set(key, bucket);
    }

    for (const ev of events) {
      const d = new Date(ev.timestamp);
      const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}-${pad2(d.getUTCHours())}`;
      const bucket = bucketMap.get(key);
      if (!bucket) continue;
      if (ev.type === 'playback_started') bucket.playsStarted += 1;
      else if (ev.type === 'playback_completed') bucket.playsCompleted += 1;
      else if (ev.type === 'buffering') bucket.buffering += 1;
      else if (isErrorDiagnosticEventType(ev.type)) bucket.errors += 1;
    }

    return buckets;
  }

  const days = period === '7d' ? 7 : 30;
  const dayMs = 24 * 60 * 60 * 1000;
  const currentDayStart = Math.floor(nowMs / dayMs) * dayMs;

  for (let i = days - 1; i >= 0; i -= 1) {
    const ts = currentDayStart - i * dayMs;
    const d = new Date(ts);
    const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const label = `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}`;
    const bucket: TelemetryTimeBucket = {
      key,
      label,
      playsStarted: 0,
      playsCompleted: 0,
      errors: 0,
      buffering: 0,
    };
    buckets.push(bucket);
    bucketMap.set(key, bucket);
  }

  for (const ev of events) {
    const d = new Date(ev.timestamp);
    const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
    const bucket = bucketMap.get(key);
    if (!bucket) continue;
    if (ev.type === 'playback_started') bucket.playsStarted += 1;
    else if (ev.type === 'playback_completed') bucket.playsCompleted += 1;
    else if (ev.type === 'buffering') bucket.buffering += 1;
    else if (isErrorDiagnosticEventType(ev.type)) bucket.errors += 1;
  }

  return buckets;
}

export function computePeriodTelemetry(
  allEvents: readonly PlaybackDiagnosticEvent[],
  period: DashboardPeriod,
  nowMs = Date.now(),
  recentLimit = 40
): PlaybackPeriodTelemetry {
  const periodEvents = filterDiagnosticEventsByPeriod(allEvents, period, nowMs);
  const summary = computePlaybackDiagnosticsSummary(periodEvents);
  const sessionIds = new Set<string>();

  let playClicks = 0;
  let initialLoads = 0;

  const deliveryMap = new Map<PlaybackDeliveryMode, DeliveryModeBreakdownItem>([
    ['direct', { mode: 'direct', label: DELIVERY_MODE_LABELS.direct, eventsCount: 0, playsStarted: 0, errorsCount: 0 }],
    ['proxy', { mode: 'proxy', label: DELIVERY_MODE_LABELS.proxy, eventsCount: 0, playsStarted: 0, errorsCount: 0 }],
    ['iframe', { mode: 'iframe', label: DELIVERY_MODE_LABELS.iframe, eventsCount: 0, playsStarted: 0, errorsCount: 0 }],
  ]);

  const slotMap = new Map<1 | 2 | 3 | 4 | 5, SlotBreakdownItem>([
    [1, { slot: 1, label: 'Player 1', playsStarted: 0, errorsCount: 0, failoverCount: 0 }],
    [2, { slot: 2, label: 'Player 2', playsStarted: 0, errorsCount: 0, failoverCount: 0 }],
    [3, { slot: 3, label: 'Player 3', playsStarted: 0, errorsCount: 0, failoverCount: 0 }],
    [4, { slot: 4, label: 'Player 4', playsStarted: 0, errorsCount: 0, failoverCount: 0 }],
    [5, { slot: 5, label: 'Player 5', playsStarted: 0, errorsCount: 0, failoverCount: 0 }],
  ]);

  for (const ev of periodEvents) {
    sessionIds.add(ev.sessionId);
    if (ev.type === 'play_clicked') playClicks += 1;
    if (ev.type === 'initial_loaded') initialLoads += 1;

    const delivery = deliveryMap.get(ev.deliveryMode);
    if (delivery) {
      delivery.eventsCount += 1;
      if (ev.type === 'playback_started') delivery.playsStarted += 1;
      if (isErrorDiagnosticEventType(ev.type)) delivery.errorsCount += 1;
    }

    const slotEntry = slotMap.get(ev.slot);
    if (slotEntry) {
      if (ev.type === 'playback_started') slotEntry.playsStarted += 1;
      if (ev.type === 'failover') slotEntry.failoverCount += 1;
      if (isErrorDiagnosticEventType(ev.type)) slotEntry.errorsCount += 1;
    }
  }

  return {
    period,
    storageMode: 'in_memory',
    maxRetainedEvents: MAX_SERVER_DIAGNOSTIC_EVENTS,
    retainedEventsTotal: allEvents.length,
    periodEventsCount: periodEvents.length,
    ephemeralDiagnosticSessions: sessionIds.size,
    playClicks,
    initialLoads,
    summary,
    timeSeries: buildTimeSeriesBuckets(periodEvents, period, nowMs),
    deliveryBreakdown: Array.from(deliveryMap.values()).sort(
      (a, b) => b.playsStarted - a.playsStarted || b.eventsCount - a.eventsCount
    ),
    slotBreakdown: Array.from(slotMap.values()),
    recentEvents: periodEvents.slice(-recentLimit).reverse(),
  };
}

export interface MinimalEpisodeStatsRow {
  id: string;
  anime_name: string | null;
  episode_number: string | null;
  title: string;
  opening_start_seconds: number | null;
  opening_end_seconds: number | null;
  video_url: string;
  video_url_2: string | null;
  video_url_3: string | null;
  video_url_4: string | null;
  video_url_5: string | null;
  source_kind: string | null;
  source_kind_2: string | null;
  source_kind_3: string | null;
  source_kind_4: string | null;
  source_kind_5: string | null;
  is_mirror: boolean | null;
  is_mirror_2: boolean | null;
  is_mirror_3: boolean | null;
  is_mirror_4: boolean | null;
  is_mirror_5: boolean | null;
  created_at: string;
}

export function aggregateCatalogRows(
  rows: readonly MinimalEpisodeStatsRow[],
  period: DashboardPeriod,
  mux: MuxCatalogSummary,
  nowMs = Date.now(),
  loadedAt = new Date(nowMs).toISOString(),
  cached = false
): CatalogStatsSnapshot {
  const cutoff = nowMs - PERIOD_WINDOW_MS[period];
  let episodesAddedInPeriod = 0;

  const languageBreakdown: CatalogLanguageBreakdown = {
    totalEpisodes: rows.length,
    dublado: 0,
    legendado: 0,
    unspecified: 0,
  };

  const sourceBreakdown: CatalogSourceBreakdown = {
    hls: 0,
    mp4: 0,
    iframe: 0,
    mirrorSlots: 0,
    episodesWithFallback: 0,
    episodesWithOpening: 0,
  };

  const animeBuckets = new Map<
    string,
    { name: string; episodeCount: number; dubladoCount: number; legendadoCount: number }
  >();

  for (const row of rows) {
    const createdTs = Date.parse(String(row.created_at ?? ''));
    if (Number.isFinite(createdTs) && createdTs >= cutoff) {
      episodesAddedInPeriod += 1;
    }

    const lang = detectEpisodeLanguageVariant({
      title: row.title,
      episode_number: row.episode_number,
    });
    if (lang === 'dublado') languageBreakdown.dublado += 1;
    else if (lang === 'legendado') languageBreakdown.legendado += 1;
    else languageBreakdown.unspecified += 1;

    if (
      typeof row.opening_start_seconds === 'number' &&
      typeof row.opening_end_seconds === 'number' &&
      row.opening_end_seconds > row.opening_start_seconds
    ) {
      sourceBreakdown.episodesWithOpening += 1;
    }

    const slots: Array<{ url: string | null; kind: string | null; mirror: boolean | null }> = [
      { url: row.video_url, kind: row.source_kind, mirror: row.is_mirror },
      { url: row.video_url_2, kind: row.source_kind_2, mirror: row.is_mirror_2 },
      { url: row.video_url_3, kind: row.source_kind_3, mirror: row.is_mirror_3 },
      { url: row.video_url_4, kind: row.source_kind_4, mirror: row.is_mirror_4 },
      { url: row.video_url_5, kind: row.source_kind_5, mirror: row.is_mirror_5 },
    ];

    let activeSlots = 0;
    for (const slot of slots) {
      const cleanUrl = typeof slot.url === 'string' ? slot.url.trim() : '';
      if (!cleanUrl) continue;
      activeSlots += 1;
      if (slot.mirror) sourceBreakdown.mirrorSlots += 1;

      const explicit =
        slot.kind === 'iframe' || slot.kind === 'hls' || slot.kind === 'mp4'
          ? slot.kind
          : null;
      const detected = detectSourceKind(cleanUrl, explicit);
      if (detected === 'hls') sourceBreakdown.hls += 1;
      else if (detected === 'mp4' || detected === 'webm') sourceBreakdown.mp4 += 1;
      else sourceBreakdown.iframe += 1;
    }

    if (activeSlots > 1) {
      sourceBreakdown.episodesWithFallback += 1;
    }

    const cleanAnime = sanitizeAnimeName(row.anime_name);
    if (cleanAnime) {
      const key = cleanAnime.toLocaleLowerCase('pt-BR');
      const existing = animeBuckets.get(key);
      if (!existing) {
        animeBuckets.set(key, {
          name: cleanAnime,
          episodeCount: 1,
          dubladoCount: lang === 'dublado' ? 1 : 0,
          legendadoCount: lang === 'legendado' ? 1 : 0,
        });
      } else {
        existing.episodeCount += 1;
        if (lang === 'dublado') existing.dubladoCount += 1;
        if (lang === 'legendado') existing.legendadoCount += 1;
      }
    }
  }

  const topCatalogAnimes = Array.from(animeBuckets.values())
    .sort((a, b) => b.episodeCount - a.episodeCount || a.name.localeCompare(b.name, 'pt-BR'))
    .slice(0, 8);

  return {
    databaseConfigured: true,
    loadedAt,
    cached,
    totalEpisodes: rows.length,
    totalAnimes: animeBuckets.size,
    episodesAddedInPeriod,
    languageBreakdown,
    sourceBreakdown,
    topCatalogAnimes,
    mux,
  };
}

const CATALOG_CACHE_TTL_MS = 60_000;

let cachedCatalogData: {
  fetchedAtMs: number;
  rows: MinimalEpisodeStatsRow[];
  mux: MuxCatalogSummary;
} | null = null;

export function clearAdminAnalyticsCache(): void {
  cachedCatalogData = null;
}

async function fetchCatalogRowsFromDb(): Promise<{
  rows: MinimalEpisodeStatsRow[];
  mux: MuxCatalogSummary;
}> {
  const sql = getSql();

  let rows: MinimalEpisodeStatsRow[] = [];
  try {
    const result = await sql`
      SELECT id, anime_name, episode_number, title,
             opening_start_seconds, opening_end_seconds,
             video_url, video_url_2, video_url_3, video_url_4, video_url_5,
             source_kind, source_kind_2, source_kind_3, source_kind_4, source_kind_5,
             COALESCE(is_mirror, false) AS is_mirror,
             COALESCE(is_mirror_2, false) AS is_mirror_2,
             COALESCE(is_mirror_3, false) AS is_mirror_3,
             COALESCE(is_mirror_4, false) AS is_mirror_4,
             COALESCE(is_mirror_5, false) AS is_mirror_5,
             created_at
      FROM public.player_episodes
    `;
    rows = Array.isArray(result) ? (result as MinimalEpisodeStatsRow[]) : [];
  } catch (err: any) {
    if (err?.code === '42703' || String(err?.message).includes('column')) {
      const fallbackResult = await sql`
        SELECT id, title, video_url, video_url_2, video_url_3, video_url_4, video_url_5,
               created_at, to_jsonb(p) AS row_data
        FROM public.player_episodes p
      `;
      rows = (Array.isArray(fallbackResult) ? fallbackResult : []).map((raw: any) => {
        const data = (raw.row_data as Record<string, unknown>) ?? raw;
        return {
          id: String(raw.id),
          anime_name: typeof data.anime_name === 'string' ? data.anime_name : null,
          episode_number: typeof data.episode_number === 'string' ? data.episode_number : null,
          title: String(raw.title ?? ''),
          opening_start_seconds:
            typeof data.opening_start_seconds === 'number' ? data.opening_start_seconds : null,
          opening_end_seconds:
            typeof data.opening_end_seconds === 'number' ? data.opening_end_seconds : null,
          video_url: String(raw.video_url ?? ''),
          video_url_2: raw.video_url_2 ? String(raw.video_url_2) : null,
          video_url_3: raw.video_url_3 ? String(raw.video_url_3) : null,
          video_url_4: raw.video_url_4 ? String(raw.video_url_4) : null,
          video_url_5: raw.video_url_5 ? String(raw.video_url_5) : null,
          source_kind: typeof data.source_kind === 'string' ? data.source_kind : null,
          source_kind_2: typeof data.source_kind_2 === 'string' ? data.source_kind_2 : null,
          source_kind_3: typeof data.source_kind_3 === 'string' ? data.source_kind_3 : null,
          source_kind_4: typeof data.source_kind_4 === 'string' ? data.source_kind_4 : null,
          source_kind_5: typeof data.source_kind_5 === 'string' ? data.source_kind_5 : null,
          is_mirror: Boolean(data.is_mirror),
          is_mirror_2: Boolean(data.is_mirror_2),
          is_mirror_3: Boolean(data.is_mirror_3),
          is_mirror_4: Boolean(data.is_mirror_4),
          is_mirror_5: Boolean(data.is_mirror_5),
          created_at: String(raw.created_at ?? ''),
        };
      });
    } else {
      throw err;
    }
  }

  let mux: MuxCatalogSummary = {
    available: false,
    totalAssets: 0,
    readyAssets: 0,
    totalJobs: 0,
    readyJobs: 0,
    activeJobs: 0,
    failedJobs: 0,
  };

  try {
    const [assetRows, jobRows] = await Promise.all([
      sql`
        SELECT
          COUNT(*)::int AS total_assets,
          COUNT(*) FILTER (WHERE status = 'ready')::int AS ready_assets
        FROM public.mux_assets
      `,
      sql`
        SELECT
          COUNT(*)::int AS total_jobs,
          COUNT(*) FILTER (WHERE status = 'ready')::int AS ready_jobs,
          COUNT(*) FILTER (WHERE status IN ('pending', 'locked', 'downloading', 'concatenating', 'uploading'))::int AS active_jobs,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_jobs
        FROM public.mux_mirror_jobs
      `,
    ]);
    const a = Array.isArray(assetRows) ? (assetRows[0] as Record<string, unknown>) : null;
    const j = Array.isArray(jobRows) ? (jobRows[0] as Record<string, unknown>) : null;
    mux = {
      available: true,
      totalAssets: Number(a?.total_assets ?? 0) || 0,
      readyAssets: Number(a?.ready_assets ?? 0) || 0,
      totalJobs: Number(j?.total_jobs ?? 0) || 0,
      readyJobs: Number(j?.ready_jobs ?? 0) || 0,
      activeJobs: Number(j?.active_jobs ?? 0) || 0,
      failedJobs: Number(j?.failed_jobs ?? 0) || 0,
    };
  } catch {
    // Mux tables may not exist in older schemas; fail gracefully without blocking dashboard
  }

  return { rows, mux };
}

export async function getCachedCatalogStats(
  period: DashboardPeriod,
  options: { forceRefresh?: boolean; nowMs?: number } = {}
): Promise<CatalogStatsSnapshot> {
  const nowMs = options.nowMs ?? Date.now();

  if (!isDatabaseConfigured()) {
    return {
      databaseConfigured: false,
      loadedAt: new Date(nowMs).toISOString(),
      cached: false,
      totalEpisodes: 0,
      totalAnimes: 0,
      episodesAddedInPeriod: 0,
      languageBreakdown: { totalEpisodes: 0, dublado: 0, legendado: 0, unspecified: 0 },
      sourceBreakdown: {
        hls: 0,
        mp4: 0,
        iframe: 0,
        mirrorSlots: 0,
        episodesWithFallback: 0,
        episodesWithOpening: 0,
      },
      topCatalogAnimes: [],
      mux: {
        available: false,
        totalAssets: 0,
        readyAssets: 0,
        totalJobs: 0,
        readyJobs: 0,
        activeJobs: 0,
        failedJobs: 0,
      },
    };
  }

  const isCacheValid =
    !options.forceRefresh &&
    cachedCatalogData !== null &&
    nowMs - cachedCatalogData.fetchedAtMs < CATALOG_CACHE_TTL_MS;

  if (isCacheValid && cachedCatalogData) {
    return aggregateCatalogRows(
      cachedCatalogData.rows,
      period,
      cachedCatalogData.mux,
      nowMs,
      new Date(cachedCatalogData.fetchedAtMs).toISOString(),
      true
    );
  }

  try {
    const fresh = await fetchCatalogRowsFromDb();
    cachedCatalogData = {
      fetchedAtMs: nowMs,
      rows: fresh.rows,
      mux: fresh.mux,
    };
    return aggregateCatalogRows(
      fresh.rows,
      period,
      fresh.mux,
      nowMs,
      new Date(nowMs).toISOString(),
      false
    );
  } catch (err) {
    const sanitized = sanitizeDiagnosticError(err);
    const codeTag = sanitized.code ? ` [${sanitized.code}]` : '';
    return {
      databaseConfigured: true,
      loadedAt: new Date(nowMs).toISOString(),
      cached: false,
      errorMessage: `Erro ao consultar agregações do catálogo (${sanitized.name}${codeTag}): ${sanitized.message}`,
      totalEpisodes: 0,
      totalAnimes: 0,
      episodesAddedInPeriod: 0,
      languageBreakdown: { totalEpisodes: 0, dublado: 0, legendado: 0, unspecified: 0 },
      sourceBreakdown: {
        hls: 0,
        mp4: 0,
        iframe: 0,
        mirrorSlots: 0,
        episodesWithFallback: 0,
        episodesWithOpening: 0,
      },
      topCatalogAnimes: [],
      mux: {
        available: false,
        totalAssets: 0,
        readyAssets: 0,
        totalJobs: 0,
        readyJobs: 0,
        activeJobs: 0,
        failedJobs: 0,
      },
    };
  }
}

export async function buildPremiumDashboardData(options: {
  authenticated: boolean;
  authConfigured: boolean;
  passwordConfigured: boolean;
  secretConfigured: boolean;
  period: DashboardPeriod;
  forceRefresh?: boolean;
}): Promise<PremiumDashboardPayload> {
  const nowMs = Date.now();
  const databaseConfigured = isDatabaseConfigured();

  if (!options.authenticated) {
    return {
      authenticated: false,
      authConfigured: options.authConfigured,
      passwordConfigured: options.passwordConfigured,
      secretConfigured: options.secretConfigured,
      databaseConfigured,
      period: options.period,
      generatedAt: new Date(nowMs).toISOString(),
      telemetry: null,
      catalog: null,
      unavailableMetrics: UNAVAILABLE_METRICS_DEFINITIONS,
    };
  }

  const allEvents = getRetainedDiagnosticEvents();
  const telemetry = computePeriodTelemetry(allEvents, options.period, nowMs);
  const catalog = await getCachedCatalogStats(options.period, {
    forceRefresh: options.forceRefresh,
    nowMs,
  });

  return {
    authenticated: true,
    authConfigured: options.authConfigured,
    passwordConfigured: options.passwordConfigured,
    secretConfigured: options.secretConfigured,
    databaseConfigured,
    period: options.period,
    generatedAt: new Date(nowMs).toISOString(),
    telemetry,
    catalog,
    unavailableMetrics: UNAVAILABLE_METRICS_DEFINITIONS,
  };
}

export function getCategoryLabel(category: PlaybackSourceCategory): string {
  return PLAYBACK_SOURCE_CATEGORY_LABELS[category] ?? category;
}

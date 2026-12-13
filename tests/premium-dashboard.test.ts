import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  aggregateCatalogRows,
  buildPremiumDashboardData,
  clearAdminAnalyticsCache,
  computePeriodTelemetry,
  filterDiagnosticEventsByPeriod,
  type MinimalEpisodeStatsRow,
} from '@/lib/admin-analytics';
import {
  getActiveDashboardPeriod,
  getActiveDashboardSection,
  parseDashboardSearch,
} from '@/lib/dashboard-navigation';
import type { PlaybackDiagnosticEvent } from '@/lib/playback-diagnostics';
import {
  clearPlaybackDiagnosticsStore,
  recordDiagnosticEventsBatch,
} from '@/lib/playback-diagnostics-store';

describe('Hikari Player — Nova Área Administrativa Premium (/dashboard)', () => {
  beforeEach(() => {
    clearPlaybackDiagnosticsStore();
    clearAdminAnalyticsCache();
  });

  it('mantém /dashboard completamente independente de /admin e preserva arquivos originais', () => {
    const dashboardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/dashboard.tsx'),
      'utf8'
    );
    const adminSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );

    expect(dashboardSrc).toContain("createFileRoute('/dashboard')");
    expect(dashboardSrc).toContain('#a855f7');
    expect(dashboardSrc).not.toContain("'/admin'");
    expect(dashboardSrc).not.toContain('"/admin"');
    expect(dashboardSrc).not.toContain('adminCreateEpisodeFn');
    expect(dashboardSrc).not.toContain('adminStartMuxMirrorFn');

    // A administração de episódios possui o botão de Analytics apontando para /dashboard
    expect(adminSrc).toContain("createFileRoute('/admin')");
    expect(adminSrc).toContain('href="/dashboard"');
    expect(adminSrc).toContain('Analytics');
    expect(adminSrc).toContain('BarChart3');
  });

  it('valida parâmetros de seção e período na rota /dashboard com defaults seguros', () => {
    expect(parseDashboardSearch(undefined)).toEqual({});
    expect(parseDashboardSearch({ secao: 'dashboard', periodo: '24h' })).toEqual({});
    expect(parseDashboardSearch({ secao: 'ao-vivo', periodo: '7d' })).toEqual({
      secao: 'ao-vivo',
      periodo: '7d',
    });
    expect(parseDashboardSearch({ secao: 'invalido', periodo: '999d' })).toEqual({});

    expect(getActiveDashboardSection({})).toBe('dashboard');
    expect(getActiveDashboardSection({ secao: 'integridade' })).toBe('integridade');
    expect(getActiveDashboardPeriod({})).toBe('24h');
    expect(getActiveDashboardPeriod({ periodo: '30d' })).toBe('30d');
  });

  it('bloqueia dados sensíveis quando não autenticado e exige requireAdminSession() nas mutações', async () => {
    const unauthPayload = await buildPremiumDashboardData({
      authenticated: false,
      authConfigured: true,
      passwordConfigured: true,
      secretConfigured: true,
      period: '24h',
    });

    expect(unauthPayload.authenticated).toBe(false);
    expect(unauthPayload.telemetry).toBeNull();
    expect(unauthPayload.catalog).toBeNull();

    const serverFnsSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/lib/server-fns.ts'),
      'utf8'
    );
    expect(serverFnsSource).toMatch(
      /adminGetPremiumDashboardFn[\s\S]*?verifySessionToken\(token\)/
    );
    expect(serverFnsSource).toMatch(
      /adminRefreshPremiumDashboardFn[\s\S]*?requireAdminSession\(\)/
    );
  });

  it('filtra telemetria real por período (24h/7d/30d) sem fabricar dados de métricas indisponíveis', async () => {
    const now = 1_800_000_000_000;
    const events: PlaybackDiagnosticEvent[] = [
      {
        type: 'playback_started',
        timestamp: now - 2 * 60 * 60 * 1000, // 2h atrás
        sessionId: 's_recent_1',
        slot: 1,
        sourceCategory: 'hls_m3u8',
        deliveryMode: 'direct',
        durationMs: 280,
      },
      {
        type: 'playback_completed',
        timestamp: now - 1 * 60 * 60 * 1000, // 1h atrás
        sessionId: 's_recent_1',
        slot: 1,
        sourceCategory: 'hls_m3u8',
        deliveryMode: 'direct',
      },
      {
        type: 'http_error',
        timestamp: now - 3 * 24 * 60 * 60 * 1000, // 3 dias atrás
        sessionId: 's_week_1',
        slot: 2,
        sourceCategory: 'maximaimg',
        deliveryMode: 'proxy',
        httpStatus: 403,
        errorCode: 'http_403',
      },
      {
        type: 'playback_started',
        timestamp: now - 12 * 24 * 60 * 60 * 1000, // 12 dias atrás
        sessionId: 's_month_1',
        slot: 1,
        sourceCategory: 'mp4_direct',
        deliveryMode: 'direct',
        durationMs: 190,
      },
    ];

    expect(filterDiagnosticEventsByPeriod(events, '24h', now)).toHaveLength(2);
    expect(filterDiagnosticEventsByPeriod(events, '7d', now)).toHaveLength(3);
    expect(filterDiagnosticEventsByPeriod(events, '30d', now)).toHaveLength(4);

    const t24 = computePeriodTelemetry(events, '24h', now);
    expect(t24.summary.playsStarted).toBe(1);
    expect(t24.summary.playsCompleted).toBe(1);
    expect(t24.timeSeries).toHaveLength(24);
    expect(t24.deliveryBreakdown.find((d) => d.mode === 'direct')?.playsStarted).toBe(1);

    const t7 = computePeriodTelemetry(events, '7d', now);
    expect(t7.timeSeries).toHaveLength(7);
    expect(t7.summary.httpErrorsByCode[403]).toBe(1);

    const t30 = computePeriodTelemetry(events, '30d', now);
    expect(t30.timeSeries).toHaveLength(30);
    expect(t30.summary.playsStarted).toBe(2);

    recordDiagnosticEventsBatch(events);
    const authPayload = await buildPremiumDashboardData({
      authenticated: true,
      authConfigured: true,
      passwordConfigured: true,
      secretConfigured: true,
      period: '24h',
    });

    // Métricas sem fonte real permanecem explicitamente indisponíveis
    expect(authPayload.unavailableMetrics.liveViewers.available).toBe(false);
    expect(authPayload.unavailableMetrics.uniqueViewersToday.available).toBe(false);
    expect(authPayload.unavailableMetrics.watchHours.available).toBe(false);
    expect(authPayload.unavailableMetrics.topEpisodes.available).toBe(false);
    expect(authPayload.unavailableMetrics.topAnimes.available).toBe(false);
    expect(authPayload.unavailableMetrics.audienceLanguageSplit.available).toBe(false);
    expect(authPayload.unavailableMetrics.liveSessions.available).toBe(false);
  });

  it('agrega corretamente dados reais do catálogo Neon (Dublado/Legendado, fontes e fallback)', () => {
    const now = 1_800_000_000_000;
    const rows: MinimalEpisodeStatsRow[] = [
      {
        id: 'ep1',
        anime_name: 'Frieren',
        episode_number: '1',
        title: 'Frieren Episódio 1 Legendado',
        opening_start_seconds: 90,
        opening_end_seconds: 180,
        video_url: 'https://cdn.example.com/frieren-1.m3u8',
        video_url_2: 'https://cdn.example.com/frieren-1.mp4',
        video_url_3: null,
        video_url_4: null,
        video_url_5: null,
        source_kind: 'hls',
        source_kind_2: 'mp4',
        source_kind_3: null,
        source_kind_4: null,
        source_kind_5: null,
        is_mirror: false,
        is_mirror_2: true,
        is_mirror_3: false,
        is_mirror_4: false,
        is_mirror_5: false,
        created_at: new Date(now - 2 * 60 * 60 * 1000).toISOString(),
      },
      {
        id: 'ep2',
        anime_name: 'Frieren',
        episode_number: '1',
        title: 'Frieren Episódio 1 Dublado',
        opening_start_seconds: null,
        opening_end_seconds: null,
        video_url: 'https://embed.example.com/player?id=1',
        video_url_2: null,
        video_url_3: null,
        video_url_4: null,
        video_url_5: null,
        source_kind: 'iframe',
        source_kind_2: null,
        source_kind_3: null,
        source_kind_4: null,
        source_kind_5: null,
        is_mirror: false,
        is_mirror_2: false,
        is_mirror_3: false,
        is_mirror_4: false,
        is_mirror_5: false,
        created_at: new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString(),
      },
    ];

    const stats = aggregateCatalogRows(
      rows,
      '24h',
      {
        available: true,
        totalAssets: 1,
        readyAssets: 1,
        totalJobs: 1,
        readyJobs: 1,
        activeJobs: 0,
        failedJobs: 0,
      },
      now
    );

    expect(stats.totalEpisodes).toBe(2);
    expect(stats.totalAnimes).toBe(1);
    expect(stats.episodesAddedInPeriod).toBe(1);
    expect(stats.languageBreakdown).toEqual({
      totalEpisodes: 2,
      dublado: 1,
      legendado: 1,
      unspecified: 0,
    });
    expect(stats.sourceBreakdown).toEqual({
      hls: 1,
      mp4: 1,
      iframe: 1,
      mirrorSlots: 1,
      episodesWithFallback: 1,
      episodesWithOpening: 1,
    });
    expect(stats.topCatalogAnimes[0]).toEqual({
      name: 'Frieren',
      episodeCount: 2,
      dubladoCount: 1,
      legendadoCount: 1,
    });
  });
});

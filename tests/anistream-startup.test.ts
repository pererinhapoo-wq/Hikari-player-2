import { describe, expect, it, vi } from 'vitest';
import {
  ANISTREAM_HLS_LOAD_POLICIES,
  ANISTREAM_MAX_RECOVERY_RETRIES,
  ANISTREAM_ORIGIN,
  createHlsModuleLoader,
  createHlsRecoveryController,
  createSegmentTelemetryTracker,
  doesFragmentCoverTime,
  getActiveSourcePreconnectLinks,
  getSafeRequestOrigin,
  isAniStreamHlsSource,
  isDirectAniStreamHlsSource,
  isFragmentStaleForSeek,
} from '@/lib/hls-playback';

const ANISTREAM_URL =
  'https://app.anistream.biz/videos/ep01/master.m3u8?verify=v1&token=secret-token&sig=secret-sig';

describe('AniStream startup, seek, timeout & telemetry', () => {
  it('1. emite preconnect e dns-prefetch sem duplicatas apenas quando a fonte ativa é AniStream HLS direto', () => {
    const links = getActiveSourcePreconnectLinks([
      {
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: ANISTREAM_URL,
        rawUrl: ANISTREAM_URL,
        resolvedUrl: ANISTREAM_URL,
      },
      {
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz/videos/ep01-alt/master.m3u8',
      },
    ]);

    expect(links).toEqual([
      { rel: 'preconnect', href: ANISTREAM_ORIGIN, crossOrigin: 'anonymous' },
      { rel: 'dns-prefetch', href: ANISTREAM_ORIGIN },
    ]);
  });

  it('1b. não adiciona hints quando AniStream passa por proxy, está inativo ou não é HLS direto HTTPS', () => {
    expect(
      getActiveSourcePreconnectLinks([
        {
          provider: 'anistream',
          kind: 'hls',
          needsProxy: true,
          requiresServerResolve: false,
          playUrl: '/api/proxy/stream?url=https%3A%2F%2Fapp.anistream.biz%2Fmaster.m3u8',
        },
      ])
    ).toEqual([]);

    expect(
      getActiveSourcePreconnectLinks([
        {
          provider: 'latencywriter',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: 'https://cdn.latencywriter-uplink.com/hls/master.m3u8',
        },
        {
          provider: 'anistream',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: ANISTREAM_URL,
        },
      ])
    ).toEqual([]);

    expect(
      isDirectAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz.evil.com/videos/ep01/master.m3u8',
      })
    ).toBe(false);

    expect(
      isDirectAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'http://app.anistream.biz/videos/ep01/master.m3u8',
      })
    ).toBe(false);
  });

  it('1c. permite preload de hls.js para AniStream HLS (direto ou proxy), excluindo mp4/iframe/vazio', () => {
    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: ANISTREAM_URL,
      })
    ).toBe(true);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: true,
        requiresServerResolve: false,
        playUrl: '/api/proxy/stream?url=https%3A%2F%2Fapp.anistream.biz%2Fmaster.m3u8',
      })
    ).toBe(true);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'mp4',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz/videos/ep01.mp4',
      })
    ).toBe(false);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'iframe',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz/embed/ep01',
      })
    ).toBe(false);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: '   ',
      })
    ).toBe(false);
  });

  it('2. define LoadPolicies explícitas do HLS.js v1.7.4 evitando cascata de 5×10s por segmento', () => {
    expect(ANISTREAM_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxTimeToFirstByteMs).toBe(6000);
    expect(ANISTREAM_HLS_LOAD_POLICIES.manifestLoadPolicy.default.timeoutRetry.maxNumRetry).toBe(1);
    expect(ANISTREAM_HLS_LOAD_POLICIES.playlistLoadPolicy.default.maxTimeToFirstByteMs).toBe(6000);
    expect(ANISTREAM_HLS_LOAD_POLICIES.playlistLoadPolicy.default.timeoutRetry.maxNumRetry).toBe(1);
    expect(ANISTREAM_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxTimeToFirstByteMs).toBe(6000);
    expect(ANISTREAM_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxLoadTimeMs).toBe(25000);
    expect(ANISTREAM_HLS_LOAD_POLICIES.fragLoadPolicy.default.timeoutRetry.maxNumRetry).toBe(1);
    expect(ANISTREAM_HLS_LOAD_POLICIES.fragLoadPolicy.default.errorRetry.maxNumRetry).toBe(2);
    expect(ANISTREAM_MAX_RECOVERY_RETRIES).toBe(1);
  });

  it('3 e 4. descarta erros de fragmentos obsoletos em seek para frente e para trás e reconhece cobertura do alvo', () => {
    // Seek para frente: 10s -> 180s (fragmento 6s–12s é obsoleto)
    expect(isFragmentStaleForSeek({ start: 6, end: 12 }, 180)).toBe(true);
    expect(isFragmentStaleForSeek({ start: 178, end: 184 }, 180)).toBe(false);
    expect(doesFragmentCoverTime({ start: 178, end: 184 }, 180)).toBe(true);
    expect(doesFragmentCoverTime({ start: 6, end: 12 }, 180)).toBe(false);

    // Seek para trás: 240s -> 60s (fragmento 236s–242s é obsoleto)
    expect(isFragmentStaleForSeek({ start: 236, end: 242 }, 60)).toBe(true);
    expect(isFragmentStaleForSeek({ start: 58, end: 64 }, 60)).toBe(false);
    expect(doesFragmentCoverTime({ start: 58, end: 64 }, 60)).toBe(true);

    // Fragmento logo após o alvo (prefetch normal) não deve ser tratado como obsoleto
    expect(isFragmentStaleForSeek({ start: 70, end: 76 }, 60)).toBe(false);
  });

  it('5, 6 e 8. cancela retry pendente no seek e usa posição atual no startLoad() sem loops', () => {
    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const recoverMediaError = vi.fn();
      const onFailover = vi.fn();
      let currentPos = 120;

      const controller = createHlsRecoveryController({
        source: {
          slot: 1,
          label: 'Player 1',
          provider: 'anistream',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: ANISTREAM_URL,
          rawUrl: ANISTREAM_URL,
          resolvedUrl: ANISTREAM_URL,
          fallbackIframeUrl: '',
          formatLabel: 'AniStream · HLS',
        },
        strategy: 'direct',
        alreadyAttemptedDirect: false,
        maxNetworkRetries: ANISTREAM_MAX_RECOVERY_RETRIES,
        getRetryStartPosition: () => currentPos,
        hls: { startLoad, recoverMediaError },
        onFallbackDirect: vi.fn(),
        onFailover,
      });

      // Timeout fatal na posição 120 agenda retry único
      const firstDecision = controller.handleFatalError({
        type: 'networkError',
        details: 'fragLoadTimeOut',
      });
      expect(firstDecision?.action).toBe('retry_load');
      expect(controller.hasPendingRetry()).toBe(true);

      // Seek repetido antes do timer disparar cancela retry obsoleto
      currentPos = 240;
      expect(controller.cancelPendingRetry()).toBe(true);
      expect(controller.hasPendingRetry()).toBe(false);
      vi.advanceTimersByTime(2000);
      expect(startLoad).not.toHaveBeenCalled();

      // Próximo timeout fatal esgota o único retry permitido e aciona failover (sem loop)
      const secondDecision = controller.handleFatalError({
        type: 'networkError',
        details: 'fragLoadTimeOut',
      });
      expect(secondDecision?.action).toBe('failover');
      expect(onFailover).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('8b. retry executado após timeout retoma usando getRetryStartPosition() com skipSeek=true', () => {
    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const controller = createHlsRecoveryController({
        source: {
          slot: 1,
          label: 'Player 1',
          provider: 'anistream',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: ANISTREAM_URL,
          rawUrl: ANISTREAM_URL,
          resolvedUrl: ANISTREAM_URL,
          fallbackIframeUrl: '',
          formatLabel: 'AniStream · HLS',
        },
        strategy: 'direct',
        alreadyAttemptedDirect: false,
        maxNetworkRetries: ANISTREAM_MAX_RECOVERY_RETRIES,
        getRetryStartPosition: () => 185.5,
        hls: { startLoad, recoverMediaError: vi.fn() },
        onFallbackDirect: vi.fn(),
        onFailover: vi.fn(),
      });

      controller.handleFatalError({
        type: 'networkError',
        details: 'fragLoadTimeOut',
      });
      vi.advanceTimersByTime(600);
      expect(startLoad).toHaveBeenCalledTimes(1);
      expect(startLoad).toHaveBeenCalledWith(185.5, true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('7, 9 e 12. telemetria mede primeiro segmento, duplicatas, retries e timeouts sem vazar tokens', () => {
    const tracker = createSegmentTelemetryTracker({
      playStartedAtMs: 1000,
      deliveryMode: 'direct',
    });

    const first = tracker.onFragLoading({
      nowMs: 1320,
      frag: { type: 'main', level: 0, sn: 0, stats: { retry: 0 } },
      url: 'https://app.anistream.biz/videos/ep01/seg0.ts?token=SUPER_SECRET&sig=ABC',
    });
    expect(first.origin).toBe('https://app.anistream.biz');
    expect(first.origin).not.toContain('SUPER_SECRET');
    expect(first.isDuplicate).toBe(false);
    expect(first.isRetry).toBe(false);

    // Mesma chave em andamento sem erro => duplicata
    const dup = tracker.onFragLoading({
      nowMs: 1400,
      frag: { type: 'main', level: 0, sn: 0, stats: { retry: 0 } },
      url: 'https://app.anistream.biz/videos/ep01/seg0.ts?token=SUPER_SECRET',
    });
    expect(dup.isDuplicate).toBe(true);

    // Timeout no segmento 0
    const err = tracker.onFragError({
      nowMs: 7320,
      frag: { type: 'main', level: 0, sn: 0 },
      url: 'https://app.anistream.biz/videos/ep01/seg0.ts?token=SUPER_SECRET',
      isTimeout: true,
      httpStatus: null,
    });
    expect(err.status).toBe('timeout');
    expect(err.durationMs).toBe(5920);
    expect(err.origin).toBe('https://app.anistream.biz');

    // Nova tentativa após erro => retry (não duplicata)
    const retry = tracker.onFragLoading({
      nowMs: 7600,
      frag: { type: 'main', level: 0, sn: 0, stats: { retry: 1 } },
      url: 'https://app.anistream.biz/videos/ep01/seg0.ts?token=SUPER_SECRET',
    });
    expect(retry.isRetry).toBe(true);
    expect(retry.isDuplicate).toBe(false);

    const loaded = tracker.onFragLoaded({
      nowMs: 8100,
      frag: { type: 'main', level: 0, sn: 0 },
      url: 'https://app.anistream.biz/videos/ep01/seg0.ts?token=SUPER_SECRET',
    });
    expect(loaded.status).toBe('loaded');
    expect(loaded.durationMs).toBe(500);

    const snap = tracker.getSnapshot();
    expect(snap.playToFirstFragMs).toBe(320);
    expect(snap.duplicateCount).toBe(1);
    expect(snap.retryCount).toBe(1);
    expect(snap.timeoutCount).toBe(1);
    expect(snap.errorCount).toBe(1);

    // Proxy origin sanitizado sem token/sig/headers
    expect(
      getSafeRequestOrigin(
        '/api/proxy/stream?url=https%3A%2F%2Fapp.anistream.biz%2Fvideos%2Fseg1.ts%3Ftoken%3DXYZ&sig=HMAC'
      )
    ).toBe('proxy:https://app.anistream.biz');
  });

  it('9b. reutiliza a mesma Promise/import entre preload() e load() sem baixar hls.js duas vezes', async () => {
    const fakeModule = { default: class FakeHls {} };
    let resolveImport!: (value: typeof fakeModule) => void;
    const importer = vi.fn(
      () =>
        new Promise<typeof fakeModule>((resolve) => {
          resolveImport = resolve;
        })
    );

    const loader = createHlsModuleLoader(importer);
    loader.preload();
    loader.preload();
    const p1 = loader.load();
    const p2 = loader.load();

    expect(importer).toHaveBeenCalledTimes(1);
    expect(p1).toBe(p2);

    resolveImport(fakeModule);
    await expect(p1).resolves.toBe(fakeModule);
    await expect(loader.load()).resolves.toBe(fakeModule);
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('9c. trata falha no preload sem quebrar e permite nova tentativa em load()', async () => {
    const fakeModule = { default: class FakeHls {} };
    const importer = vi
      .fn<() => Promise<typeof fakeModule>>()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(fakeModule);

    const loader = createHlsModuleLoader(importer);
    loader.preload();
    await Promise.resolve();
    await Promise.resolve();

    await expect(loader.load()).resolves.toBe(fakeModule);
    expect(importer).toHaveBeenCalledTimes(2);
  });
});

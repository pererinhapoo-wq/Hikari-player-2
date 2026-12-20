import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANISTREAM_HLS_LOAD_POLICIES,
  BCDN_HLS_CONFIG,
  BCDN_HLS_LOAD_POLICIES,
  DEFAULT_HLS_LOAD_POLICIES,
  DEFAULT_SEEK_STALL_DELAYS_MS,
  MYWALLPAPER_HLS_CONFIG,
  MYWALLPAPER_HLS_LOAD_POLICIES,
  MYWALLPAPER_MAX_RECOVERY_RETRIES,
  classifyHlsError,
  createHlsRecoveryController,
  createHlsStartupTracker,
  createSeekStallRecoveryController,
  createSegmentTelemetryTracker,
  doesFragmentCoverTime,
  getActiveSourcePreconnectLinks,
  getHlsConfigForProvider,
  isFragmentStaleForSeek,
  isMywallpaperHlsSource,
  sanitizeUrlForConsole,
  shouldRestartHlsLoadOnSeek,
} from '@/lib/hls-playback';
import { buildSignedProxyPath } from '@/lib/proxy-signing';
import { handleProxyStreamRequest } from '@/lib/stream-proxy';
import {
  isMywallpaperHost,
  isMywallpaperUrl,
  normalizeVideoSource,
} from '@/lib/video-sources';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';

const AO_ASHI_URL =
  'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/01.mp4/index.m3u8';
const OTHER_ANIME_URL =
  'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/seitokai-ni-mo-ana-wa-aru/05.mp4/index.m3u8';
const OTHER_SUBDOMAIN_URL =
  'https://cdn-s03.mywallpaper-4k-image.net/stream/sv/d/dragon-ball-super-beerus/10.mp4/index.m3u8';
const SIGNED_MYW_URL =
  'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/01.mp4/index.m3u8?token=super-secret-token&expires=1999999999';
const PIPED_MYW_URL =
  'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/02.mp4/index.m3u8|Referer=https://custom-player.example/watch|Origin=https://custom-player.example|User-Agent=CustomAgent/2.0';

describe('Otimização HLS específica para mywallpaper-4k-image.net', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
  });

  it('1. identifica automaticamente qualquer anime, episódio, caminho ou subdomínio de mywallpaper-4k-image.net preservando assinatura, headers e UI limpa', () => {
    expect(isMywallpaperHost('cdn-s01.mywallpaper-4k-image.net')).toBe(true);
    expect(isMywallpaperHost('cdn-s03.mywallpaper-4k-image.net')).toBe(true);
    expect(isMywallpaperHost('edge02.mywallpaper-4k-image.net')).toBe(true);
    expect(isMywallpaperHost('mywallpaper-4k-image.net')).toBe(true);
    expect(isMywallpaperHost('fake-mywallpaper-4k-image.net')).toBe(false);
    expect(isMywallpaperHost('cdn.example.com')).toBe(false);

    expect(isMywallpaperUrl(AO_ASHI_URL)).toBe(true);
    expect(isMywallpaperUrl(OTHER_ANIME_URL)).toBe(true);
    expect(isMywallpaperUrl(OTHER_SUBDOMAIN_URL)).toBe(true);
    expect(isMywallpaperUrl(PIPED_MYW_URL)).toBe(true);

    for (const url of [AO_ASHI_URL, OTHER_ANIME_URL, OTHER_SUBDOMAIN_URL]) {
      const normalized = normalizeVideoSource(url, 1);
      expect(normalized?.provider).toBe('mywallpaper');
      expect(normalized?.kind).toBe('hls');
      expect(normalized?.needsProxy).toBe(true);
      expect(normalized?.requiresServerResolve).toBe(false);
      // Mantém label oculta abaixo do player conforme requisito anterior
      expect(normalized?.formatLabel).toBe('Stream · HLS');
    }

    const signed = normalizeVideoSource(SIGNED_MYW_URL, 1);
    expect(signed?.provider).toBe('mywallpaper');
    expect(signed?.isExpirable).toBe(true);
    expect(signed?.resolvedUrl).toContain('token=super-secret-token');
    expect(signed?.resolvedUrl).toContain('expires=1999999999');

    const piped = normalizeVideoSource(PIPED_MYW_URL, 1);
    expect(piped?.provider).toBe('mywallpaper');
    expect(piped?.customReferer).toBe('https://custom-player.example/watch');
    expect(piped?.customOrigin).toBe('https://custom-player.example');
    expect(piped?.customUserAgent).toBe('CustomAgent/2.0');

    // Outros provedores não são afetados
    expect(normalizeVideoSource('https://vz-123.b-cdn.net/ep/playlist.m3u8', 1)?.provider).toBe('bcdn');
    expect(normalizeVideoSource('https://cdn-sv1.maximaimg.online/ep/index.m3u8', 1)?.provider).toBe('maximaimg');
  });

  it('2. aplica MYWALLPAPER_HLS_CONFIG e MYWALLPAPER_HLS_LOAD_POLICIES sem duplicar configs nem quebrar outros provedores', () => {
    const config = getHlsConfigForProvider('mywallpaper', -1);

    expect(config.manifestLoadPolicy).toEqual(MYWALLPAPER_HLS_LOAD_POLICIES.manifestLoadPolicy);
    expect(config.playlistLoadPolicy).toEqual(MYWALLPAPER_HLS_LOAD_POLICIES.playlistLoadPolicy);
    expect(config.fragLoadPolicy).toEqual(MYWALLPAPER_HLS_LOAD_POLICIES.fragLoadPolicy);

    // Latência menor que o perfil genérico
    expect(config.manifestLoadPolicy.default.maxTimeToFirstByteMs).toBeLessThan(
      DEFAULT_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxTimeToFirstByteMs
    );
    expect(config.fragLoadPolicy.default.maxTimeToFirstByteMs).toBeLessThan(
      DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxTimeToFirstByteMs
    );
    expect(config.fragLoadPolicy.default.maxLoadTimeMs).toBeLessThan(
      DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxLoadTimeMs
    );

    expect(config.testBandwidth).toBe(false);
    expect(config.startFragPrefetch).toBe(true);
    expect(config.progressive).toBe(true);
    expect(config.capLevelToPlayerSize).toBe(true);
    expect(config.maxBufferLength).toBe(MYWALLPAPER_HLS_CONFIG.maxBufferLength);
    expect(config.maxMaxBufferLength).toBe(MYWALLPAPER_HLS_CONFIG.maxMaxBufferLength);
    expect(config.backBufferLength).toBe(MYWALLPAPER_HLS_CONFIG.backBufferLength);
    expect(config.highBufferWatchdogPeriod).toBe(2);
    expect(config.nudgeMaxRetry).toBe(5);
    expect('manifestLoadingTimeOut' in config).toBe(false);
    expect('levelLoadingTimeOut' in config).toBe(false);
    expect('fragLoadingTimeOut' in config).toBe(false);
    expect('startPosition' in config).toBe(false);

    // Mudança de qualidade preserva startPosition
    const qualitySwitchConfig = getHlsConfigForProvider('mywallpaper', 142.5);
    expect(qualitySwitchConfig.startPosition).toBe(142.5);

    // Preserva perfis de AniStream e B-CDN intactos
    expect(getHlsConfigForProvider('anistream', -1).manifestLoadPolicy).toEqual(
      ANISTREAM_HLS_LOAD_POLICIES.manifestLoadPolicy
    );
    expect(getHlsConfigForProvider('bcdn', -1).maxBufferLength).toBe(
      BCDN_HLS_CONFIG.maxBufferLength
    );
    expect(getHlsConfigForProvider('bcdn', -1).fragLoadPolicy).toEqual(
      BCDN_HLS_LOAD_POLICIES.fragLoadPolicy
    );

    // Preconnect emitido apenas para mywallpaper em modo direto
    expect(
      isMywallpaperHlsSource({
        provider: 'mywallpaper',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: AO_ASHI_URL,
      })
    ).toBe(true);
    expect(
      getActiveSourcePreconnectLinks([
        {
          provider: 'mywallpaper',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: AO_ASHI_URL,
        },
      ])
    ).toEqual([
      {
        rel: 'preconnect',
        href: 'https://cdn-s01.mywallpaper-4k-image.net',
        crossOrigin: 'anonymous',
      },
      {
        rel: 'dns-prefetch',
        href: 'https://cdn-s01.mywallpaper-4k-image.net',
      },
    ]);
  });

  it('3. mede métricas completas de início, primeiro segmento, primeiro frame, seek e cancelamentos sem expor tokens', () => {
    const startup = createHlsStartupTracker(1000);
    startup.markFirstRequest(1020);
    startup.markManifestLoaded(1140);
    startup.markPlaylistLoaded(1210);
    startup.markFirstFragLoading(1220);
    startup.markFirstFragLoaded(1480);
    startup.markFirstFragBuffered(1505);
    startup.markFirstFrame(1530);
    startup.markPlaybackStarted(1545);

    expect(startup.getSnapshot()).toEqual({
      playToFirstRequestMs: 20,
      manifestLoadMs: 140,
      playlistLoadMs: 210,
      playToFirstFragMs: 220,
      firstFragLoadMs: 260,
      firstFragBufferedMs: 505,
      firstFrameMs: 530,
      playbackStartMs: 545,
    });

    const telemetry = createSegmentTelemetryTracker({
      playStartedAtMs: 1000,
      deliveryMode: 'proxy',
    });

    const signedSeg = `/api/proxy/stream?url=${encodeURIComponent(SIGNED_MYW_URL)}&sig=secret-sig&exp=1999999999`;
    const first = telemetry.onFragLoading({
      nowMs: 1220,
      frag: { type: 'main', level: 0, sn: 0 },
      url: signedSeg,
    });
    expect(first.origin).toBe('proxy:https://cdn-s01.mywallpaper-4k-image.net');
    expect(first.origin).not.toContain('secret-sig');
    expect(first.origin).not.toContain('super-secret-token');

    // Seek 01:00 -> 04:00 cancela segmento em voo e marca novo carregamento
    telemetry.onSeek();
    expect(isFragmentStaleForSeek({ start: 60, end: 66 }, 240)).toBe(true);
    expect(isFragmentStaleForSeek({ start: 238, end: 244 }, 240)).toBe(false);
    expect(doesFragmentCoverTime({ start: 238, end: 244 }, 240)).toBe(true);

    telemetry.onFragLoading({
      nowMs: 2100,
      frag: { type: 'main', level: 0, sn: 40 },
      url: signedSeg,
    });
    telemetry.onFragLoaded({
      nowMs: 2350,
      frag: { type: 'main', level: 0, sn: 40 },
      url: signedSeg,
      bytes: 512_000,
    });
    telemetry.onFragError({
      nowMs: 2600,
      frag: { type: 'main', level: 0, sn: 41 },
      url: signedSeg,
      isTimeout: true,
      httpStatus: null,
    });

    // Seek reverso 04:00 -> 01:00
    expect(isFragmentStaleForSeek({ start: 240, end: 246 }, 60)).toBe(true);
    expect(doesFragmentCoverTime({ start: 58, end: 64 }, 60)).toBe(true);

    const snap = telemetry.getSnapshot();
    expect(snap.playToFirstFragMs).toBe(220);
    expect(snap.canceledCount).toBe(1);
    expect(snap.loadedAfterSeekCount).toBe(1);
    expect(snap.timeoutCount).toBe(1);
    expect(snap.errorCount).toBe(1);
  });

  it('4. classifica HTTP 429 como rate_limited retryável, recupera erros transitórios e sanitiza URLs assinadas', () => {
    const diag429 = classifyHlsError({
      type: 'networkError',
      details: 'fragLoadError',
      httpCode: 429,
      url: SIGNED_MYW_URL,
      provider: 'mywallpaper',
    });
    expect(diag429.category).toBe('rate_limited');
    expect(diag429.errorCode).toBe('http_429');
    expect(diag429.url).toBe(
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/01.mp4/index.m3u8'
    );
    expect(diag429.url).not.toContain('super-secret-token');
    expect(sanitizeUrlForConsole(SIGNED_MYW_URL)).not.toContain('super-secret-token');

    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const recoverMediaError = vi.fn();
      const onFailover = vi.fn();
      let currentPos = 240;

      const controller = createHlsRecoveryController({
        source: { provider: 'mywallpaper', kind: 'hls', playUrl: AO_ASHI_URL },
        strategy: 'proxy',
        alreadyAttemptedDirect: false,
        maxNetworkRetries: MYWALLPAPER_MAX_RECOVERY_RETRIES,
        getRetryStartPosition: () => currentPos,
        hls: { startLoad, recoverMediaError },
        onFallbackDirect: vi.fn(),
        onFailover,
      });

      // Retry 1: HTTP 429
      expect(
        controller.handleFatalError({ type: 'networkError', details: 'fragLoadError', httpCode: 429 })
          ?.action
      ).toBe('retry_load');
      vi.advanceTimersByTime(600);
      expect(startLoad).toHaveBeenCalledTimes(1);
      expect(startLoad).toHaveBeenCalledWith(240, true);

      // Retry 2: HTTP 503
      currentPos = 60;
      expect(
        controller.handleFatalError({ type: 'networkError', details: 'fragLoadError', httpCode: 503 })
          ?.action
      ).toBe('retry_load');
      vi.advanceTimersByTime(1200);
      expect(startLoad).toHaveBeenCalledTimes(2);
      expect(startLoad).toHaveBeenCalledWith(60, true);

      // Erro de decodificação recupera via recoverMediaError sem failover
      expect(
        controller.handleFatalError({ type: 'mediaError', details: 'bufferAppendError' })?.action
      ).toBe('recover_media');
      expect(recoverMediaError).toHaveBeenCalledTimes(1);

      // Limite atingido -> failover (nunca loop infinito)
      expect(
        controller.handleFatalError({ type: 'networkError', details: 'fragLoadTimeOut' })?.action
      ).toBe('failover');
      expect(onFailover).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('5. recupera seek/buffer travado de forma limitada, sem stopLoad redundante, protegendo downloads ativos e cancelando no playback', () => {
    vi.useFakeTimers();
    try {
      const stopLoad = vi.fn();
      const startLoad = vi.fn();
      const onRecovery = vi.fn();
      let paused = false;
      let activeTargetLoading = false;

      expect(DEFAULT_SEEK_STALL_DELAYS_MS).toEqual([4500, 7500]);

      const watchdog = createSeekStallRecoveryController({
        hls: { stopLoad, startLoad },
        getCurrentTime: () => 240,
        isPaused: () => paused,
        hasActiveTargetLoad: () => activeTargetLoading,
        onRecovery,
      });

      watchdog.arm('seek', 240);
      expect(watchdog.isArmed()).toBe(true);
      const firstSeekId = watchdog.getSeekId();

      // Não aborta em 1500ms (antes mesmo do TTFB do provedor)
      vi.advanceTimersByTime(1500);
      expect(startLoad).not.toHaveBeenCalled();

      // Eventos waiting repetidos não resetam timer nem abortam o seek
      watchdog.arm('waiting', 240);
      watchdog.arm('waiting', 240);
      vi.advanceTimersByTime(2900);
      expect(startLoad).not.toHaveBeenCalled();

      // Primeira recuperação em 4500ms — sem stopLoad() redundante antes de startLoad()
      vi.advanceTimersByTime(100);
      expect(stopLoad).not.toHaveBeenCalled();
      expect(startLoad).toHaveBeenCalledTimes(1);
      expect(startLoad).toHaveBeenCalledWith(240, true);
      expect(watchdog.getAttempts()).toBe(1);
      expect(onRecovery).toHaveBeenLastCalledWith(
        expect.objectContaining({ attempt: 1, seekId: firstSeekId, targetTime: 240 })
      );

      // Segunda recuperação em 7500ms
      vi.advanceTimersByTime(7500);
      expect(startLoad).toHaveBeenCalledTimes(2);
      expect(watchdog.getAttempts()).toBe(2);

      // Sem terceira tentativa (limite respeitado)
      vi.advanceTimersByTime(15_000);
      expect(startLoad).toHaveBeenCalledTimes(2);
      expect(onRecovery).toHaveBeenCalledTimes(2);

      // Novo seek invalida o anterior (seekId cresce) e adia se o segmento do destino está ativo
      activeTargetLoading = true;
      watchdog.arm('seek', 120);
      expect(watchdog.getSeekId()).toBeGreaterThan(firstSeekId);
      expect(watchdog.getAttempts()).toBe(0);
      vi.advanceTimersByTime(4500);
      expect(startLoad).toHaveBeenCalledTimes(2); // adiado pois download ativo cobre 120s
      expect(watchdog.getAttempts()).toBe(0);

      // markProgress estende a janela sem abortar o download saudável
      watchdog.markProgress(120);
      vi.advanceTimersByTime(4000);
      expect(startLoad).toHaveBeenCalledTimes(2);

      // Playing / reset cancela antes de disparar
      watchdog.reset();
      expect(watchdog.isArmed()).toBe(false);
      vi.advanceTimersByTime(15_000);
      expect(startLoad).toHaveBeenCalledTimes(2);

      // Pausado não dispara recuperação
      paused = true;
      watchdog.arm('waiting', 60);
      expect(watchdog.isArmed()).toBe(false);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('6. proxy aplica timeout de 12s, encaminha AbortSignal e preserva 206/200 sem bufferização integral para mywallpaper', async () => {
    const now = Math.floor(Date.now() / 1000);
    const disguisedSegUrl =
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/01.mp4/seg-12-v1-a1.webp';
    const segProxyPath = buildSignedProxyPath(disguisedSegUrl, undefined, now, 1);

    let seenInit: (RequestInit & { timeoutMs?: number }) | undefined;
    const ac = new AbortController();
    const res206 = await handleProxyStreamRequest(
      new Request(`http://localhost${segProxyPath}`, {
        signal: ac.signal,
        headers: { Range: 'bytes=1024-2047' },
      }),
      {
        fetchWithRedirects: async (url, init) => {
          seenInit = init;
          return {
            finalUrl: url,
            response: new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
              status: 206,
              headers: {
                'content-type': 'video/mp2t',
                'content-range': 'bytes 1024-2047/8192',
                'content-length': '1024',
                'accept-ranges': 'bytes',
              },
            }),
          };
        },
      }
    );

    expect(res206.status).toBe(206);
    expect(res206.headers.get('content-range')).toBe('bytes 1024-2047/8192');
    expect(res206.headers.get('content-length')).toBe('1024');
    expect(res206.headers.get('accept-ranges')).toBe('bytes');
    expect(res206.headers.get('content-type')).toBe('video/mp2t');
    expect(seenInit?.timeoutMs).toBe(12000);
    expect(seenInit?.signal).toBeDefined();

    // Resposta 200 de segmento também usa timeout de 12s e streaming direto
    const genericHostUrl = 'https://cdn-other.example.org/hls/seg-01.ts';
    const genericPath = buildSignedProxyPath(genericHostUrl, undefined, now, 1);
    let genericInit: (RequestInit & { timeoutMs?: number }) | undefined;
    const resGeneric = await handleProxyStreamRequest(
      new Request(`http://localhost${genericPath}`),
      {
        fetchWithRedirects: async (url, init) => {
          genericInit = init;
          return {
            finalUrl: url,
            response: new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
              status: 200,
              headers: { 'content-type': 'video/mp2t' },
            }),
          };
        },
      }
    );
    expect(resGeneric.status).toBe(200);
    expect(genericInit?.timeoutMs).toBe(30000);

    // AbortSignal também é encaminhado para segmento .mp4 de mywallpaper mesmo com fromPlaylist=false
    const mp4SegUrl =
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/01.mp4/init.mp4';
    const mp4SegPath = buildSignedProxyPath(mp4SegUrl, undefined, now, 0);
    const abortedAc = new AbortController();
    abortedAc.abort();
    const fetchMock = vi.fn();
    const abortedRes = await handleProxyStreamRequest(
      new Request(`http://localhost${mp4SegPath}`, { signal: abortedAc.signal }),
      { fetchWithRedirects: fetchMock }
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(abortedRes.status).toBe(502);
  });

  it('7. confirma integração limpa em EpisodePlayer.tsx sem alterar controles, Player 1/Player 2 ou badge oculto', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain("activeSourceRef.current?.provider === 'mywallpaper'");
    expect(playerSource).toContain('MYWALLPAPER_MAX_RECOVERY_RETRIES');
    expect(playerSource).toContain('createSeekStallRecoveryController');
    expect(playerSource).toContain("seekStallRecoveryRef.current?.arm('seek', clamped)");
    expect(playerSource).toContain('seekStallRecoveryRef.current?.reset()');
    expect(playerSource).toContain("activeSource.formatLabel !== 'Stream · HLS'");
    expect(playerSource).toContain("resolvedRuntime.mode === 'iframe'");
    expect(playerSource).toContain('sources.length > 1');
    expect(playerSource).toContain('{src.label}');
    expect(playerSource).toContain('shouldRestartHlsLoadOnSeek');
    expect(playerSource).toContain('isErrorStale');
    expect(playerSource).toContain('hasActiveTargetLoad');
  });

  it('8. prioriza seeks 01:00->02:00, 01:00->04:00, reverso e seeks rápidos consecutivos sem reiniciar segmento válido', () => {
    // Seek 01:00 -> 02:00 enquanto segmento de 01:00 ainda está carregando: DEVE reiniciar direto em 120s
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: false,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 58, end: 64, duration: 6 },
        targetTime: 120,
      })
    ).toBe(true);

    // Seek 01:00 -> 04:00 enquanto segmento de 02:00 carrega: DEVE reiniciar direto em 240s
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: false,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 118, end: 124, duration: 6 },
        targetTime: 240,
      })
    ).toBe(true);

    // Seek reverso 04:00 -> 01:00 enquanto segmento de 04:00 carrega: DEVE reiniciar direto em 60s
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: false,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 238, end: 244, duration: 6 },
        targetTime: 60,
      })
    ).toBe(true);

    // Seek para 02:01 enquanto o segmento que cobre 02:00..02:06 JÁ está carregando: NÃO aborta nem reinicia
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: false,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 120, end: 126, duration: 6 },
        targetTime: 121,
      })
    ).toBe(false);

    // Seek para posição já bufferizada: NÃO reinicia carga
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: true,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 58, end: 64, duration: 6 },
        targetTime: 120,
      })
    ).toBe(false);

    // Seeks rápidos consecutivos (01:00 -> 02:00 -> 03:00 -> 01:30): apenas o último alvo pode disparar recuperação
    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const watchdog = createSeekStallRecoveryController({
        hls: { startLoad },
        getCurrentTime: () => 90,
        delaysMs: [4500, 7500],
      });

      watchdog.arm('seek', 120);
      vi.advanceTimersByTime(1000);
      watchdog.arm('seek', 180);
      vi.advanceTimersByTime(1000);
      watchdog.arm('seek', 90);
      vi.advanceTimersByTime(4499);
      expect(startLoad).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(startLoad).toHaveBeenCalledTimes(1);
      expect(startLoad).toHaveBeenCalledWith(90, true);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('9. ignora erros obsoletos de segmento anterior (01:00) e recupera HTTP 429/5xx no novo alvo (02:00) sem reiniciar player', () => {
    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const onFailover = vi.fn();
      const onFallbackDirect = vi.fn();
      const targetTime = 120;

      const recovery = createHlsRecoveryController({
        source: { provider: 'mywallpaper', kind: 'hls', playUrl: AO_ASHI_URL },
        strategy: 'proxy',
        alreadyAttemptedDirect: false,
        maxNetworkRetries: MYWALLPAPER_MAX_RECOVERY_RETRIES,
        getRetryStartPosition: () => targetTime,
        isErrorStale: (input) => {
          const frag = (input as { frag?: { start?: number; end?: number } }).frag;
          return Boolean(frag && isFragmentStaleForSeek(frag, targetTime));
        },
        hls: { startLoad, recoverMediaError: vi.fn() },
        onFallbackDirect,
        onFailover,
      });

      // Erro atrasado do segmento de 01:00 após seek para 02:00 deve ser totalmente ignorado
      expect(
        recovery.handleFatalError({
          type: 'networkError',
          details: 'fragLoadTimeOut',
          frag: { start: 58, end: 64 },
        } as Parameters<typeof recovery.handleFatalError>[0])
      ).toBeNull();
      expect(recovery.getState().networkRetriesUsed).toBe(0);
      expect(startLoad).not.toHaveBeenCalled();

      // Erro 429 no segmento de 02:00 -> retry direcionado para 120s
      expect(
        recovery.handleFatalError({
          type: 'networkError',
          details: 'fragLoadError',
          httpCode: 429,
          frag: { start: 118, end: 124 },
        } as Parameters<typeof recovery.handleFatalError>[0])?.action
      ).toBe('retry_load');
      vi.advanceTimersByTime(600);
      expect(startLoad).toHaveBeenCalledTimes(1);
      expect(startLoad).toHaveBeenCalledWith(120, true);
      expect(onFailover).not.toHaveBeenCalled();
      expect(onFallbackDirect).not.toHaveBeenCalled();

      // Erro 502 no segmento de 02:00 -> segundo retry limitado para 120s
      expect(
        recovery.handleFatalError({
          type: 'networkError',
          details: 'fragLoadError',
          httpCode: 502,
          frag: { start: 118, end: 124 },
        } as Parameters<typeof recovery.handleFatalError>[0])?.action
      ).toBe('retry_load');
      vi.advanceTimersByTime(1200);
      expect(startLoad).toHaveBeenCalledTimes(2);
      expect(startLoad).toHaveBeenCalledWith(120, true);

      // Terceiro erro consecutivo -> failover (não entra em loop infinito)
      expect(
        recovery.handleFatalError({
          type: 'networkError',
          details: 'fragLoadError',
          httpCode: 503,
          frag: { start: 118, end: 124 },
        } as Parameters<typeof recovery.handleFatalError>[0])?.action
      ).toBe('failover');
      expect(onFailover).toHaveBeenCalledTimes(1);
      recovery.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('10. passthroughStream do proxy cancela reader upstream imediatamente quando o cliente aborta no seek', async () => {
    const now = Math.floor(Date.now() / 1000);
    const segUrl =
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/01.mp4/seg-10-chunk.bin';
    const segPath = buildSignedProxyPath(segUrl, undefined, now, 1);
    const ac = new AbortController();
    let readerCanceled = false;

    const res = await handleProxyStreamRequest(
      new Request(`http://localhost${segPath}`, { signal: ac.signal }),
      {
        fetchWithRedirects: async (url) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Chunk binário com byte 0x47 (MPEG-TS) disfarçado como text/plain para acionar passthroughStream
              controller.enqueue(new Uint8Array([0x47, 0x40, 0x00, 0x10, 0x00, 0x01, 0x02, 0x03]));
            },
            pull() {
              // Permanece aberto simulando segmento lento
              return new Promise(() => {});
            },
            cancel() {
              readerCanceled = true;
            },
          });
          return {
            finalUrl: url,
            response: new Response(stream, {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            }),
          };
        },
      }
    );

    expect(res.status).toBe(200);
    expect(res.body).not.toBeNull();
    ac.abort();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(readerCanceled).toBe(true);
  });
});

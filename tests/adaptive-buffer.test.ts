import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeAdaptiveBufferLimits,
  createAdaptiveBufferManager,
  type DeviceBufferEnvironment,
  type HlsAdaptiveTarget,
} from '@/lib/adaptive-buffer';
import {
  areBufferedSegmentsEqual,
  extractBufferedSegments,
  isTimeInBufferedRanges,
  type TimeRangesLike,
} from '@/lib/buffer-indicator';
import {
  classifyHlsError,
  createSeekStallRecoveryController,
  getHlsConfigForProvider,
  isFragmentStaleForSeek,
  shouldRestartHlsLoadOnSeek,
} from '@/lib/hls-playback';
import { buildSignedProxyPath } from '@/lib/proxy-signing';
import { handleProxyStreamRequest } from '@/lib/stream-proxy';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';

function makeRanges(ranges: Array<[number, number]>): TimeRangesLike {
  return {
    length: ranges.length,
    start: (index: number) => ranges[index][0],
    end: (index: number) => ranges[index][1],
  };
}

function makeFakeHls(): {
  hls: HlsAdaptiveTarget;
  startLoad: ReturnType<typeof vi.fn>;
  resumeBuffering: ReturnType<typeof vi.fn>;
} {
  const startLoad = vi.fn();
  const resumeBuffering = vi.fn();
  const hls: HlsAdaptiveTarget = {
    config: {
      maxBufferLength: 20,
      maxMaxBufferLength: 45,
      maxBufferSize: 30 * 1000 * 1000,
      backBufferLength: 20,
      autoStartLoad: true,
    },
    startLoad,
    resumeBuffering,
    autoLevelEnabled: true,
    loadLevel: -1,
    currentLevel: 0,
  };
  return { hls, startLoad, resumeBuffering };
}

const DESKTOP_FAST: DeviceBufferEnvironment = {
  isMobile: false,
  saveData: false,
  effectiveType: '4g',
  downlinkMbps: 25,
  deviceMemoryGb: 8,
};

const DESKTOP_SLOW: DeviceBufferEnvironment = {
  isMobile: false,
  saveData: false,
  effectiveType: '3g',
  downlinkMbps: 2.2,
  deviceMemoryGb: 8,
};

const MOBILE_ENV: DeviceBufferEnvironment = {
  isMobile: true,
  saveData: false,
  effectiveType: '4g',
  downlinkMbps: 10,
  deviceMemoryGb: 4,
};

const LOW_MEM_DESKTOP: DeviceBufferEnvironment = {
  isMobile: false,
  saveData: false,
  effectiveType: '4g',
  downlinkMbps: 15,
  deviceMemoryGb: 2,
};

const SAVE_DATA_ENV: DeviceBufferEnvironment = {
  isMobile: true,
  saveData: true,
  effectiveType: '3g',
  downlinkMbps: 1.5,
  deviceMemoryGb: 2,
};

describe('Sistema global de buffer adaptativo e reprodução contínua', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
  });

  it('1. calcula limites adaptativos por dispositivo/conexão com tetos rígidos de memória e tempo', () => {
    const desktop = computeAdaptiveBufferLimits({ env: DESKTOP_FAST, stallLevel: 0 });
    const desktopSlow = computeAdaptiveBufferLimits({ env: DESKTOP_SLOW, stallLevel: 0 });
    const mobile = computeAdaptiveBufferLimits({ env: MOBILE_ENV, stallLevel: 0 });
    const lowMem = computeAdaptiveBufferLimits({ env: LOW_MEM_DESKTOP, stallLevel: 0 });
    const saveData = computeAdaptiveBufferLimits({ env: SAVE_DATA_ENV, stallLevel: 0 });

    // Desktop amplia reserva saudável para prevenir travamento por volta de ~4s
    expect(desktop.maxBufferLength).toBeGreaterThanOrEqual(34);
    expect(desktop.maxMaxBufferLength).toBe(80);
    expect(desktop.maxBufferSize).toBe(55 * 1000 * 1000);
    expect(desktop.pauseTargetBufferSec).toBe(65);

    // Conexão lenta usa teto mais conservador sem perder reserva mínima
    expect(desktopSlow.maxBufferLength).toBeGreaterThanOrEqual(28);
    expect(desktopSlow.maxBufferLength).toBeLessThanOrEqual(desktop.maxBufferLength);
    expect(desktopSlow.maxMaxBufferLength).toBe(60);

    // Mobile e baixa memória respeitam teto menor de RAM/tempo
    expect(mobile.maxMaxBufferLength).toBeLessThanOrEqual(60);
    expect(mobile.maxBufferSize).toBeLessThanOrEqual(35 * 1000 * 1000);
    expect(mobile.pauseTargetBufferSec).toBeLessThanOrEqual(42);
    expect(lowMem.maxMaxBufferLength).toBeLessThanOrEqual(60);
    expect(lowMem.maxBufferSize).toBeLessThanOrEqual(35 * 1000 * 1000);

    // Economia de dados respeita limite mais restrito
    expect(saveData.maxBufferLength).toBeLessThanOrEqual(18);
    expect(saveData.maxMaxBufferLength).toBeLessThanOrEqual(36);
    expect(saveData.maxBufferSize).toBeLessThanOrEqual(20 * 1000 * 1000);
    expect(saveData.pauseTargetBufferSec).toBeLessThanOrEqual(25);

    // Mesmo após stallLevel extremo (> 3), nunca ultrapassa os tetos absolutos
    const extremeDesktop = computeAdaptiveBufferLimits({ env: DESKTOP_FAST, stallLevel: 99 });
    expect(extremeDesktop.maxBufferLength).toBeLessThanOrEqual(85);
    expect(extremeDesktop.maxMaxBufferLength).toBeLessThanOrEqual(95);
    expect(extremeDesktop.maxBufferSize).toBeLessThanOrEqual(65 * 1000 * 1000);

    const extremeMobile = computeAdaptiveBufferLimits({ env: MOBILE_ENV, stallLevel: 99 });
    expect(extremeMobile.maxMaxBufferLength).toBeLessThanOrEqual(60);
    expect(extremeMobile.maxBufferSize).toBeLessThanOrEqual(35 * 1000 * 1000);

    const extremeSaveData = computeAdaptiveBufferLimits({ env: SAVE_DATA_ENV, stallLevel: 99 });
    expect(extremeSaveData.maxMaxBufferLength).toBeLessThanOrEqual(40);
    expect(extremeSaveData.maxBufferSize).toBeLessThanOrEqual(20 * 1000 * 1000);
  });

  it('2. mantém buffer crescendo em reprodução multi-minuto sem travar após 4s', () => {
    let now = 0;
    const { hls, startLoad } = makeFakeHls();
    const manager = createAdaptiveBufferManager({
      mode: 'hlsjs',
      hls,
      baseConfig: getHlsConfigForProvider('mywallpaper', -1),
      env: DESKTOP_FAST,
      getDuration: () => 1440,
      nowMs: () => now,
    });

    // Aplica imediatamente limites saudáveis no init
    expect(hls.config.maxBufferLength).toBeGreaterThanOrEqual(34);
    expect(hls.config.maxMaxBufferLength).toBeGreaterThanOrEqual(80);
    expect(hls.config.backBufferLength).toBeGreaterThanOrEqual(20);

    // Simula 4 minutos de reprodução contínua (t = 0s..240s) com buffer sempre à frente
    for (let t = 0; t <= 240; t += 4) {
      now = t * 1000;
      const bufferedEnd = Math.min(1440, t + 28);
      const snap = manager.onTick(t, makeRanges([[Math.max(0, t - 20), bufferedEnd]]), false, 4);
      expect(snap.lowBuffer).toBe(false);
      expect(snap.forwardBufferSec).toBeGreaterThanOrEqual(28);
    }

    // Não disparou restart desnecessário durante reprodução saudável
    expect(startLoad).not.toHaveBeenCalled();

    // Em t = 4s se o buffer cair abaixo de 4s (risco de stall ~4s), aciona refill
    now = 300_000;
    const criticalSnap = manager.onTick(4, makeRanges([[0, 6]]), false, 2);
    expect(criticalSnap.lowBuffer).toBe(true);
    expect(startLoad).toHaveBeenCalledTimes(1);
    expect(startLoad).toHaveBeenCalledWith(5.75, true);

    manager.dispose();
  });

  it('3. preenche continuamente o buffer durante pausa em 00:04 até o limite e reutiliza no Play sem resetar', () => {
    let now = 1000;
    let activeLoadTarget: number | null = null;
    const { hls, startLoad, resumeBuffering } = makeFakeHls();
    const reasons: string[] = [];

    const manager = createAdaptiveBufferManager({
      mode: 'hlsjs',
      hls,
      env: DESKTOP_FAST,
      getDuration: () => 1440,
      hasActiveLoad: (t) => activeLoadTarget !== null && Math.abs(t - activeLoadTarget) < 6,
      onEnsureLoading: (_t, reason) => reasons.push(reason),
      nowMs: () => now,
    });

    // Usuário pausa em 00:04 com apenas 8s de vídeo carregado
    manager.onPause(4, makeRanges([[0, 8]]));
    expect(resumeBuffering).toHaveBeenCalled();
    expect(startLoad).toHaveBeenCalledTimes(1);
    expect(startLoad).toHaveBeenCalledWith(7.75, true);
    expect(reasons).toContain('pause_continue');

    // Enquanto segmento está em voo, NÃO interrompe carregamento saudável
    now += 4000;
    activeLoadTarget = 12;
    const duringActive = manager.onTick(4, makeRanges([[0, 12]]), true, 4);
    expect(duringActive.reachedCap).toBe(false);
    expect(startLoad).toHaveBeenCalledTimes(1);

    // Motor ficou ocioso ainda abaixo do teto de pausa (65s) -> continua carregando
    activeLoadTarget = null;
    now += 4000;
    manager.onTick(4, makeRanges([[0, 28]]), true, 4);
    expect(startLoad).toHaveBeenCalledTimes(2);
    expect(startLoad).toHaveBeenLastCalledWith(27.75, true);

    // Atingiu pauseTargetBufferSec (65s à frente de 4s = 69s) -> PARA de carregar
    now += 5000;
    const atCap = manager.onTick(4, makeRanges([[0, 69]]), true, 4);
    expect(atCap.reachedCap).toBe(true);
    expect(startLoad).toHaveBeenCalledTimes(2);

    // Mais ticks no teto não disparam novas requisições
    now += 10_000;
    manager.onTick(4, makeRanges([[0, 70]]), true, 4);
    expect(startLoad).toHaveBeenCalledTimes(2);

    // Perto do fim do episódio também para cleanly
    now += 10_000;
    const nearEnd = manager.onTick(1430, makeRanges([[1410, 1439.5]]), true, 4);
    expect(nearEnd.reachedCap).toBe(true);
    expect(startLoad).toHaveBeenCalledTimes(2);

    // Usuário aperta Play em 00:04 com 65s acumulados -> reutiliza imediatamente sem novo startLoad
    manager.onPlay(4, makeRanges([[0, 69]]));
    expect(startLoad).toHaveBeenCalledTimes(2);

    manager.dispose();
  });

  it('4. barra branca reflete apenas intervalos reais de video.buffered (crescendo no play, pausa e após seek)', () => {
    const duration = 200;

    // Início em 00:04 com 10s reais bufferizados (download em voo de 10..20 NÃO entra)
    const seg1 = extractBufferedSegments(makeRanges([[0, 10]]), duration);
    expect(seg1).toEqual([
      { startSeconds: 0, endSeconds: 10, leftPct: 0, widthPct: 5 },
    ]);

    // Durante a pausa, buffer avança de 10s -> 30s -> 60s
    const seg2 = extractBufferedSegments(makeRanges([[0, 30]]), duration);
    const seg3 = extractBufferedSegments(makeRanges([[0, 60]]), duration);
    expect(areBufferedSegmentsEqual(seg1, seg2)).toBe(false);
    expect(seg2[0].widthPct).toBeCloseTo(15, 2);
    expect(seg3[0].widthPct).toBeCloseTo(30, 2);

    // Após seek para 120s, mostra tanto faixa antiga quanto nova faixa real (sem inventar trecho no meio)
    const afterSeek = extractBufferedSegments(
      makeRanges([
        [0, 60],
        [120, 140],
      ]),
      duration
    );
    expect(afterSeek).toHaveLength(2);
    expect(afterSeek[0]).toMatchObject({ startSeconds: 0, endSeconds: 60, leftPct: 0, widthPct: 30 });
    expect(afterSeek[1]).toMatchObject({ startSeconds: 120, endSeconds: 140, leftPct: 60, widthPct: 10 });
    expect(isTimeInBufferedRanges(makeRanges([[0, 60], [120, 140]]), 90, duration)).toBe(false);
    expect(isTimeInBufferedRanges(makeRanges([[0, 60], [120, 140]]), 125, duration)).toBe(true);

    // Faixas vazias/inválidas retornam array vazio
    expect(extractBufferedSegments(makeRanges([]), duration)).toEqual([]);
    expect(extractBufferedSegments(null, duration)).toEqual([]);
    expect(extractBufferedSegments(makeRanges([[0, 10]]), 0)).toEqual([]);
  });

  it('5. adapta buffer em conexão lenta/oscilante, dreno rápido, stall de ~4s e relaxa após 45s estáveis', () => {
    let now = 0;
    const { hls, startLoad } = makeFakeHls();
    const reasons: string[] = [];

    const manager = createAdaptiveBufferManager({
      mode: 'hlsjs',
      hls,
      env: DESKTOP_FAST,
      getDuration: () => 1440,
      onLimitsUpdated: (_limits, reason) => reasons.push(reason),
      nowMs: () => now,
    });

    const initialMax = manager.getLimits().maxBufferLength;

    // Dreno rápido: em 2s o buffer cai de 12s -> 5s (drainRate < -0.6)
    manager.onTick(4, makeRanges([[0, 16]]), false, 4);
    now += 2000;
    const drainSnap = manager.onTick(6, makeRanges([[0, 11]]), false, 4);
    expect(drainSnap.drainRateSecPerSec).toBeLessThan(-0.6);
    expect(manager.getLimits().maxBufferLength).toBeGreaterThan(initialMax);
    expect(reasons).toContain('fast_drain');

    // Evento waiting em ~4s com buffer quase vazio -> expande mais e retoma load
    now += 4000;
    manager.onWaiting(6, makeRanges([[0, 7]]));
    expect(manager.getSnapshot().stallCount).toBe(1);
    expect(reasons).toContain('waiting_stall');
    expect(startLoad).toHaveBeenCalled();

    // Erro de rede/decodificação também sobe um nível (com teto)
    const afterWaitMax = manager.getLimits().maxBufferLength;
    manager.onError();
    expect(manager.getLimits().maxBufferLength).toBeGreaterThanOrEqual(afterWaitMax);
    expect(reasons).toContain('network_or_decode_error');

    // Mudança dinâmica de conexão para economia de dados reduz imediatamente os limites
    manager.onConnectionChange(SAVE_DATA_ENV);
    expect(manager.getLimits().maxBufferSize).toBeLessThanOrEqual(20 * 1000 * 1000);
    expect(reasons).toContain('connection_change');

    // Volta para desktop e mantém reprodução estável por > 45s -> relaxa gradualmente
    manager.onConnectionChange(DESKTOP_FAST);
    const boostedMax = manager.getLimits().maxBufferLength;
    now += 2000;
    manager.onTick(50, makeRanges([[30, 80]]), false, 4);
    now += 46_000;
    manager.onTick(96, makeRanges([[76, 126]]), false, 4);
    expect(reasons).toContain('stable_recovery');
    expect(manager.getLimits().maxBufferLength).toBeLessThan(boostedMax);

    manager.dispose();
  });

  it('6. unifica seek rápido para frente/trás, seek em pausa e reconstrução de buffer em qualquer provedor HLS', () => {
    let now = 10_000;
    const { hls, startLoad, resumeBuffering } = makeFakeHls();

    const manager = createAdaptiveBufferManager({
      mode: 'hlsjs',
      hls,
      env: DESKTOP_FAST,
      getDuration: () => 1440,
      nowMs: () => now,
    });

    // Seek em pausa reseta throttle de ensureBackgroundLoading e chama resumeBuffering
    manager.onPause(10, makeRanges([[0, 20]]));
    expect(startLoad).toHaveBeenCalledTimes(1);

    manager.onSeek(180);
    expect(resumeBuffering).toHaveBeenCalled();
    // Mesmo apenas 100ms depois do último load, seek permite reconstruir buffer imediatamente
    now += 100;
    manager.onTick(180, makeRanges([[0, 20]]), true, 1);
    expect(startLoad).toHaveBeenCalledTimes(2);
    expect(startLoad).toHaveBeenLastCalledWith(180, true);

    // Seek para frente enquanto segmento antigo carrega deve reiniciar direto no alvo
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: false,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 10, end: 16, duration: 6 },
        targetTime: 180,
      })
    ).toBe(true);

    // Seek para trás enquanto segmento futuro carrega deve reiniciar direto no alvo
    expect(
      shouldRestartHlsLoadOnSeek({
        alreadyBuffered: false,
        isRedundantRapidSeek: false,
        currentLoadingFrag: { start: 180, end: 186, duration: 6 },
        targetTime: 30,
      })
    ).toBe(true);

    // Segmento obsoleto de 180s após seek para 30s é descartado
    expect(isFragmentStaleForSeek({ start: 180, end: 186 }, 30)).toBe(true);

    // Watchdog de seek cancela tentativas anteriores em seeks rápidos consecutivos sem stopLoad duplo
    vi.useFakeTimers();
    try {
      const stopLoad = vi.fn();
      const recoverStartLoad = vi.fn();
      const watchdog = createSeekStallRecoveryController({
        hls: { stopLoad, startLoad: recoverStartLoad },
        getCurrentTime: () => 30,
        delaysMs: [4500, 7500],
      });

      watchdog.arm('seek', 120);
      vi.advanceTimersByTime(1000);
      watchdog.arm('seek', 240);
      vi.advanceTimersByTime(1000);
      watchdog.arm('seek', 30);
      vi.advanceTimersByTime(4500);

      expect(stopLoad).not.toHaveBeenCalled();
      expect(recoverStartLoad).toHaveBeenCalledTimes(1);
      expect(recoverStartLoad).toHaveBeenCalledWith(30, true);
      watchdog.dispose();
    } finally {
      vi.useRealTimers();
    }

    manager.dispose();
  });

  it('7. respeita compatibilidade por tipo de fonte: native_hls, video (MP4/WebM) e iframe', () => {
    const { hls, startLoad, resumeBuffering } = makeFakeHls();

    // HLS nativo: monitora buffer sem tocar em loaders internos
    const nativeMgr = createAdaptiveBufferManager({
      mode: 'native_hls',
      hls,
      env: DESKTOP_FAST,
    });
    nativeMgr.onPause(4, makeRanges([[0, 10]]));
    const nativeSnap = nativeMgr.onTick(4, makeRanges([[0, 10]]), true, 4);
    expect(nativeSnap.mode).toBe('native_hls');
    expect(nativeSnap.forwardBufferSec).toBe(6);
    expect(startLoad).not.toHaveBeenCalled();
    expect(resumeBuffering).not.toHaveBeenCalled();
    nativeMgr.dispose();

    // MP4/WebM: monitora buffer e stalls sem acionar HLS
    const videoMgr = createAdaptiveBufferManager({
      mode: 'video',
      hls: null,
      env: DESKTOP_FAST,
    });
    videoMgr.onPause(12, makeRanges([[0, 22]]));
    const videoSnap = videoMgr.onTick(12, makeRanges([[0, 22]]), true, 4);
    expect(videoSnap.mode).toBe('video');
    expect(videoSnap.forwardBufferSec).toBe(10);
    videoMgr.onWaiting(12, makeRanges([[0, 13]]));
    expect(videoMgr.getSnapshot().stallCount).toBe(1);
    videoMgr.dispose();

    // Iframe: no-op seguro (não promete controlar buffer interno de terceiros)
    const iframeMgr = createAdaptiveBufferManager({
      mode: 'iframe',
      hls,
      env: DESKTOP_FAST,
    });
    iframeMgr.onPause(0, makeRanges([]));
    iframeMgr.onSeek(60);
    const iframeSnap = iframeMgr.onTick(0, makeRanges([]), true, 0);
    expect(iframeSnap.mode).toBe('iframe');
    expect(startLoad).not.toHaveBeenCalled();
    expect(resumeBuffering).not.toHaveBeenCalled();
    iframeMgr.dispose();
  });

  it('8. suporta múltiplos provedores e códigos HTTP 200/206/429/5xx preservando streaming progressivo no proxy', async () => {
    const providers = ['mywallpaper', 'bcdn', 'maximaimg', 'anistream', 'generic'] as const;
    for (const provider of providers) {
      const cfg = getHlsConfigForProvider(provider, -1);
      if (provider === 'mywallpaper') {
        expect(cfg.progressive).toBe(true);
      }
      expect(cfg.startFragPrefetch).toBe(true);
      expect(cfg.testBandwidth).toBe(false);

      const err429 = classifyHlsError({
        type: 'networkError',
        details: 'fragLoadError',
        httpCode: 429,
        url: `https://${provider}.example.net/ep/seg-01.ts`,
        provider,
      });
      expect(err429.category).toBe('rate_limited');
      expect(err429.errorCode).toBe('http_429');

      const err503 = classifyHlsError({
        type: 'networkError',
        details: 'fragLoadError',
        httpCode: 503,
        url: `https://${provider}.example.net/ep/seg-01.ts`,
        provider,
      });
      expect(err503.category).toBe('server_error');
      expect(err503.errorCode).toBe('http_5xx');
    }

    const now = Math.floor(Date.now() / 1000);
    const proxyPath206 = buildSignedProxyPath(
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/a/ao-ashi-season-2/02.mp4/seg-01.ts',
      undefined,
      now,
      1
    );
    const res206 = await handleProxyStreamRequest(
      new Request(`http://localhost${proxyPath206}`, {
        headers: { Range: 'bytes=0-1023' },
      }),
      {
        fetchWithRedirects: async (url) => ({
          finalUrl: url,
          response: new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: 206,
            headers: {
              'content-type': 'video/mp2t',
              'content-range': 'bytes 0-1023/4096',
              'accept-ranges': 'bytes',
            },
          }),
        }),
      }
    );
    expect(res206.status).toBe(206);
    expect(res206.headers.get('content-range')).toBe('bytes 0-1023/4096');

    const proxyPath200 = buildSignedProxyPath(
      'https://cdn-generic.example.org/hls/seg-01.ts',
      undefined,
      now,
      1
    );
    const res200 = await handleProxyStreamRequest(
      new Request(`http://localhost${proxyPath200}`),
      {
        fetchWithRedirects: async (url) => ({
          finalUrl: url,
          response: new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: 200,
            headers: { 'content-type': 'video/mp2t' },
          }),
        }),
      }
    );
    expect(res200.status).toBe(200);

    // Status 429 e 502 são propagados sem travar stream
    for (const status of [429, 502]) {
      const resErr = await handleProxyStreamRequest(
        new Request(`http://localhost${proxyPath200}`),
        {
          fetchWithRedirects: async (url) => ({
            finalUrl: url,
            response: new Response('upstream error', { status }),
          }),
        }
      );
      expect(resErr.status).toBe(status);
    }
  });

  it('9. confirma integração no EpisodePlayer.tsx sem alterar UI, controles, Player 1/Player 2 ou badge oculto', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );

    expect(playerSource).toContain('createAdaptiveBufferManager');
    expect(playerSource).toContain('detectDeviceBufferEnvironment');
    expect(playerSource).toContain('adaptiveBufferRef.current?.onPause');
    expect(playerSource).toContain('adaptiveBufferRef.current?.onPlay');
    expect(playerSource).toContain('adaptiveBufferRef.current?.onTick');
    expect(playerSource).toContain('adaptiveBufferRef.current?.onWaiting');
    expect(playerSource).toContain('adaptiveBufferRef.current?.onSeek');
    expect(playerSource).toContain('adaptiveBufferRef.current?.onError');
    expect(playerSource).toContain('adaptiveBufferRef.current.dispose()');
    expect(playerSource).toContain(
      "preload={pendingQualityRestoreRef.current ? 'metadata' : 'none'}"
    );
    expect(playerSource).toContain('setInterval');
    expect(playerSource).toContain('syncBufferedSegments');

    // UI e requisitos anteriores preservados
    expect(playerSource).toContain("activeSource.formatLabel !== 'Stream · HLS'");
    expect(playerSource).toContain("resolvedRuntime.mode === 'iframe'");
    expect(playerSource).toContain('sources.length > 1');
    expect(playerSource).toContain('{src.label}');
  });
});

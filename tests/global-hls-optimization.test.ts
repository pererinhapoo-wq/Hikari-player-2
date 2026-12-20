import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANISTREAM_HLS_LOAD_POLICIES,
  BCDN_HLS_CONFIG,
  BCDN_HLS_LOAD_POLICIES,
  DEFAULT_HLS_CONFIG,
  DEFAULT_HLS_LOAD_POLICIES,
  MAX_HLS_NETWORK_RETRIES,
  createHlsRecoveryController,
  doesFragmentCoverTime,
  getHlsConfigForProvider,
  isFragmentStaleForSeek,
  isPreloadableHlsSource,
} from '@/lib/hls-playback';
import { buildSignedProxyPath } from '@/lib/proxy-signing';
import { safeFetchWithRedirects } from '@/lib/ssrf';
import { handleProxyStreamRequest } from '@/lib/stream-proxy';
import {
  clearWorkerLearnedRefererCache,
  handleWorkerProxyRequest,
  type WorkerEnv,
} from '../worker/src/index';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';
const REF_HLS_URL =
  'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/d/dragon-ball-super-beerus/01.mp4/index.m3u8';
const REF_SEG_URL =
  'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/d/dragon-ball-super-beerus/01.mp4/seg-25-v1-a1.webp';
const SIGNED_EXPIRABLE_HLS_URL =
  'https://cdn.example-hls.test/vod/ep01/index.m3u8?token=secret-token&expires=1999999999';
const ANIDRIVE_HLS_URL =
  'https://static.anidrive.click/hls/sample/01/720-abc.m3u8';
const BCDN_HLS_URL =
  'https://vz-123.b-cdn.net/abc/seg40.ts?token=tok&expires=1999999999';

const workerEnv: WorkerEnv = {
  PLAYER_SESSION_SECRET: TEST_SECRET,
};

describe('Otimização global de carregamento HLS e seek', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
    clearWorkerLearnedRefererCache();
  });

  it('1. aplica LoadPolicies explícitas do HLS.js v1.7.x e remove opções legadas ignoradas globalmente', () => {
    expect(DEFAULT_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxTimeToFirstByteMs).toBe(6000);
    expect(DEFAULT_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxLoadTimeMs).toBe(12000);
    expect(DEFAULT_HLS_LOAD_POLICIES.manifestLoadPolicy.default.timeoutRetry.maxNumRetry).toBe(1);
    expect(DEFAULT_HLS_LOAD_POLICIES.playlistLoadPolicy.default.maxTimeToFirstByteMs).toBe(6000);
    expect(DEFAULT_HLS_LOAD_POLICIES.playlistLoadPolicy.default.maxLoadTimeMs).toBe(12000);
    expect(DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxTimeToFirstByteMs).toBe(8000);
    expect(DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxLoadTimeMs).toBe(25000);
    expect(DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy.default.timeoutRetry.maxNumRetry).toBe(1);
    expect(DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy.default.errorRetry.maxNumRetry).toBe(2);

    expect(DEFAULT_HLS_CONFIG.enableWorker).toBe(true);
    expect(DEFAULT_HLS_CONFIG.lowLatencyMode).toBe(false);
    expect(DEFAULT_HLS_CONFIG.startLevel).toBe(-1);
    expect(DEFAULT_HLS_CONFIG.testBandwidth).toBe(false);
    expect(DEFAULT_HLS_CONFIG.capLevelToPlayerSize).toBe(true);
    expect(DEFAULT_HLS_CONFIG.startFragPrefetch).toBe(true);
    expect(DEFAULT_HLS_CONFIG.maxBufferLength).toBe(20);
    expect(DEFAULT_HLS_CONFIG.maxMaxBufferLength).toBe(45);
    expect(DEFAULT_HLS_CONFIG.maxBufferSize).toBe(30 * 1000 * 1000);
    expect(DEFAULT_HLS_CONFIG.backBufferLength).toBe(25);
    expect(DEFAULT_HLS_CONFIG.maxBufferHole).toBe(0.5);
    expect(DEFAULT_HLS_CONFIG.maxFragLookUpTolerance).toBe(0.25);
    expect(DEFAULT_HLS_CONFIG.maxLoadingDelay).toBe(3);
    expect(DEFAULT_HLS_CONFIG.maxStarvationDelay).toBe(3);
    expect(DEFAULT_HLS_CONFIG.abrEwmaDefaultEstimate).toBe(5e5);
    expect(DEFAULT_HLS_CONFIG.nudgeOffset).toBe(0.1);
    expect(DEFAULT_HLS_CONFIG.nudgeMaxRetry).toBe(3);

    const genericConfig = getHlsConfigForProvider('maximaimg', -1);
    expect(genericConfig.manifestLoadPolicy).toEqual(DEFAULT_HLS_LOAD_POLICIES.manifestLoadPolicy);
    expect(genericConfig.playlistLoadPolicy).toEqual(DEFAULT_HLS_LOAD_POLICIES.playlistLoadPolicy);
    expect(genericConfig.fragLoadPolicy).toEqual(DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy);
    expect(genericConfig.testBandwidth).toBe(false);
    expect(genericConfig.capLevelToPlayerSize).toBe(true);
    expect('fragLoadingTimeOut' in genericConfig).toBe(false);
    expect('manifestLoadingTimeOut' in genericConfig).toBe(false);
    expect('levelLoadingTimeOut' in genericConfig).toBe(false);
    expect('startPosition' in genericConfig).toBe(false);

    const resumeConfig = getHlsConfigForProvider('direct', 142.5);
    expect(resumeConfig.startPosition).toBe(142.5);
  });

  it('2. preserva perfis específicos de AniStream e B-CDN como exceções explícitas', () => {
    const aniConfig = getHlsConfigForProvider('anistream', -1);
    expect(aniConfig.manifestLoadPolicy).toEqual(ANISTREAM_HLS_LOAD_POLICIES.manifestLoadPolicy);
    expect(aniConfig.fragLoadPolicy).toEqual(ANISTREAM_HLS_LOAD_POLICIES.fragLoadPolicy);
    expect(aniConfig.maxBufferLength).toBe(15);
    expect(aniConfig.backBufferLength).toBe(30);
    expect(aniConfig.maxFragLookUpTolerance).toBe(0.4);
    expect(aniConfig.testBandwidth).toBe(false);

    const bcdnConfig = getHlsConfigForProvider('bcdn', 60);
    expect(bcdnConfig.manifestLoadPolicy).toEqual(BCDN_HLS_LOAD_POLICIES.manifestLoadPolicy);
    expect(bcdnConfig.fragLoadPolicy).toEqual(BCDN_HLS_LOAD_POLICIES.fragLoadPolicy);
    expect(bcdnConfig.maxBufferLength).toBe(BCDN_HLS_CONFIG.maxBufferLength);
    expect(bcdnConfig.maxMaxBufferLength).toBe(BCDN_HLS_CONFIG.maxMaxBufferLength);
    expect(bcdnConfig.maxBufferSize).toBe(BCDN_HLS_CONFIG.maxBufferSize);
    expect(bcdnConfig.backBufferLength).toBe(BCDN_HLS_CONFIG.backBufferLength);
    expect(bcdnConfig.startPosition).toBe(60);
  });

  it('3. habilita preload de hls.js globalmente para qualquer fonte HLS, excluindo MP4/iframe/vazio', () => {
    expect(isPreloadableHlsSource({ kind: 'hls', playUrl: REF_HLS_URL })).toBe(true);
    expect(isPreloadableHlsSource({ kind: 'hls', playUrl: '/api/proxy/stream?url=abc' })).toBe(true);
    expect(isPreloadableHlsSource({ kind: 'hls', playUrl: ANIDRIVE_HLS_URL })).toBe(true);
    expect(isPreloadableHlsSource({ kind: 'mp4', playUrl: 'https://cdn.test/ep01.mp4' })).toBe(false);
    expect(isPreloadableHlsSource({ kind: 'iframe', playUrl: 'https://embed.test/ep01' })).toBe(false);
    expect(isPreloadableHlsSource({ kind: 'hls', playUrl: '   ' })).toBe(false);
    expect(isPreloadableHlsSource(null)).toBe(false);
  });

  it('4. lida com seek para frente, para trás e repetido cancelando retries obsoletos e recuperando erros de segmento', () => {
    // 1:00 -> 4:00 (segmento em 60s–70s é obsoleto; segmento em 238s–248s cobre o alvo)
    expect(isFragmentStaleForSeek({ start: 60, end: 70 }, 240)).toBe(true);
    expect(isFragmentStaleForSeek({ start: 238, end: 248 }, 240)).toBe(false);
    expect(doesFragmentCoverTime({ start: 238, end: 248 }, 240)).toBe(true);

    // 4:00 -> 1:00 (segmento em 238s–248s é obsoleto)
    expect(isFragmentStaleForSeek({ start: 238, end: 248 }, 60)).toBe(true);
    expect(doesFragmentCoverTime({ start: 58, end: 68 }, 60)).toBe(true);

    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const onFailover = vi.fn();
      let currentPos = 60;
      const controller = createHlsRecoveryController({
        source: { provider: 'maximaimg', kind: 'hls', playUrl: REF_HLS_URL },
        strategy: 'proxy',
        alreadyAttemptedDirect: false,
        maxNetworkRetries: MAX_HLS_NETWORK_RETRIES,
        getRetryStartPosition: () => currentPos,
        hls: { startLoad, recoverMediaError: vi.fn() },
        onFallbackDirect: vi.fn(),
        onFailover,
      });

      expect(
        controller.handleFatalError({ type: 'networkError', details: 'fragLoadTimeOut' })?.action
      ).toBe('retry_load');
      expect(controller.hasPendingRetry()).toBe(true);

      // Seek repetido antes do timer cancela retry anterior
      currentPos = 240;
      expect(controller.cancelPendingRetry()).toBe(true);
      vi.advanceTimersByTime(3000);
      expect(startLoad).not.toHaveBeenCalled();

      // Novo erro após seek retoma diretamente em 240s com skipSeek=true
      expect(
        controller.handleFatalError({ type: 'networkError', details: 'fragLoadError' })?.action
      ).toBe('retry_load');
      vi.advanceTimersByTime(1500);
      expect(startLoad).toHaveBeenCalledTimes(1);
      expect(startLoad).toHaveBeenCalledWith(240, true);
      expect(onFailover).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('5. proxy Node propaga AbortSignal globalmente para qualquer HLS, transmite em streaming e preserva Range/no-store', async () => {
    const now = Math.floor(Date.now() / 1000);
    const segProxyPath = buildSignedProxyPath(REF_SEG_URL, undefined, now, 1);

    // AbortSignal encaminhado para host não-B-CDN (mywallpaper-4k-image.net) com timeout otimizado de 12s
    const activeAc = new AbortController();
    let seenInit: (RequestInit & { timeoutMs?: number }) | undefined;
    const chunk1 = new Uint8Array([0x47, 0x40, 0x00, 0x10]);
    const chunk2 = new Uint8Array([0x47, 0x41, 0x00, 0x11]);
    let releaseSecond!: () => void;

    const segRes = await handleProxyStreamRequest(
      new Request(`http://localhost${segProxyPath}`, {
        signal: activeAc.signal,
        headers: { Range: 'bytes=0-7' },
      }),
      {
        fetchWithRedirects: async (url, init) => {
          seenInit = init;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk1);
              releaseSecond = () => {
                controller.enqueue(chunk2);
                controller.close();
              };
            },
          });
          return {
            finalUrl: url,
            response: new Response(body, {
              status: 206,
              headers: {
                'content-type': 'video/MP2T',
                'content-range': 'bytes 0-7/1024',
                'accept-ranges': 'bytes',
              },
            }),
          };
        },
      }
    );

    expect(segRes.status).toBe(206);
    expect(segRes.headers.get('content-range')).toBe('bytes 0-7/1024');
    expect(seenInit?.timeoutMs).toBe(12000);
    expect(seenInit?.signal).toBeDefined();

    // Streaming progressivo: primeiro chunk chega antes do segundo ser liberado
    const reader = segRes.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(chunk1);
    releaseSecond();
    const second = await reader.read();
    expect(second.value).toEqual(chunk2);
    expect((await reader.read()).done).toBe(true);

    // Requisição já abortada antes do fetch upstream não dispara I/O (nem para AniDrive nem para HLS genérico)
    const abortedAc = new AbortController();
    abortedAc.abort();
    const mockFetch = vi.fn();
    const abortedGeneric = await handleProxyStreamRequest(
      new Request(`http://localhost${segProxyPath}`, { signal: abortedAc.signal }),
      { fetchWithRedirects: mockFetch }
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(abortedGeneric.status).toBe(502);

    const aniProxyPath = buildSignedProxyPath(ANIDRIVE_HLS_URL, undefined, now, 0);
    const abortedAni = await handleProxyStreamRequest(
      new Request(`http://localhost${aniProxyPath}`, { signal: abortedAc.signal }),
      { fetchWithRedirects: mockFetch }
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(abortedAni.status).toBe(502);

    // Manifesto expirável/autenticado continua estritamente no-store
    const signedPath = buildSignedProxyPath(SIGNED_EXPIRABLE_HLS_URL, undefined, now, 0);
    const signedRes = await handleProxyStreamRequest(
      new Request(`http://localhost${signedPath}`),
      {
        fetchWithRedirects: async (url) => ({
          finalUrl: url,
          response: new Response('#EXTM3U\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST', {
            status: 200,
            headers: {
              'content-type': 'application/vnd.apple.mpegurl',
              'cache-control': 'public, max-age=86400',
            },
          }),
        }),
      }
    );
    expect(signedRes.status).toBe(200);
    expect(signedRes.headers.get('cache-control')).toBe('no-store');
    expect(signedRes.headers.get('x-hikari-source-expirable')).toBe('1');
  });

  it('6. Worker propaga AbortSignal globalmente para HLS (incluindo B-CDN e genérico) e mantém cache seguro', async () => {
    const now = Math.floor(Date.now() / 1000);
    const bcdnProxyPath = buildSignedProxyPath(BCDN_HLS_URL, undefined, now, 1);

    let seenSignal: AbortSignal | null | undefined;
    const ac = new AbortController();
    const res = await handleWorkerProxyRequest(
      new Request(`https://worker.example${bcdnProxyPath}`, {
        signal: ac.signal,
        headers: { Range: 'bytes=0-3' },
      }),
      workerEnv,
      undefined,
      {
        fetcher: async (_url, init) => {
          seenSignal = init?.signal;
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: 206,
            headers: {
              'content-type': 'video/mp2t',
              'content-range': 'bytes 0-3/100',
              'accept-ranges': 'bytes',
            },
          });
        },
      }
    );
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-3/100');
    expect(res.headers.get('cdn-cache-control')).toBe('no-store');
    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(false);

    // Abortada antes do upstream: não chama fetcher
    const abortedAc = new AbortController();
    abortedAc.abort();
    const abortedFetcher = vi.fn();
    const abortedRes = await handleWorkerProxyRequest(
      new Request(`https://worker.example${bcdnProxyPath}`, { signal: abortedAc.signal }),
      workerEnv,
      undefined,
      { fetcher: abortedFetcher }
    );
    expect(abortedFetcher).not.toHaveBeenCalled();
    expect(abortedRes.status).toBe(502);

    // Segmento genérico via Worker também recebe AbortSignal
    const refSegPath = buildSignedProxyPath(REF_SEG_URL, undefined, now, 1);
    let refSeenSignal: AbortSignal | null | undefined;
    const refRes = await handleWorkerProxyRequest(
      new Request(`https://worker.example${refSegPath}`, { signal: new AbortController().signal }),
      workerEnv,
      undefined,
      {
        fetcher: async (_url, init) => {
          refSeenSignal = init?.signal;
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: 200,
            headers: { 'content-type': 'video/MP2T' },
          });
        },
      }
    );
    expect(refRes.status).toBe(200);
    expect(refSeenSignal).toBeDefined();
  });

  it('7. safeFetchWithRedirects mantém abort ativo em streaming e remove listener em caso de erro', async () => {
    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('simulated network failure');
    }) as typeof fetch;
    try {
      await expect(
        safeFetchWithRedirects('https://cdn.example.test/seg.ts', {
          timeoutMs: 5000,
          signal: ac.signal,
        })
      ).rejects.toThrow('simulated network failure');
      expect(addSpy).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
      expect(removeSpy).toHaveBeenCalledWith('abort', addSpy.mock.calls[0][1]);
    } finally {
      globalThis.fetch = origFetch;
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('8. EpisodePlayer usa configuração global explícita, preload global e ignora fragmentos obsoletos pós-seek sem tocar MP4/iframe', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('getHlsConfigForProvider(activeSourceRef.current?.provider, pendingStartTime)');
    expect(playerSource).toContain('isPreloadableHlsSource(activeSource)');
    expect(playerSource).not.toContain('fragLoadingTimeOut: 10000');
    expect(playerSource).not.toContain('manifestLoadingTimeOut: 8000');
    expect(playerSource).not.toContain('levelLoadingTimeOut: 8000');
    expect(playerSource).toContain(
      'isFragmentStaleForSeek(data.frag, activeSeekTargetRef.current.targetTime)'
    );
    expect(playerSource).not.toMatch(
      /isFastStartupSource\s*&&\s*data\.frag\s*&&\s*activeSeekTargetRef\.current\s*&&\s*isFragmentStaleForSeek/
    );
    // Confirma que remote_control e iframe continuam intactos
    expect(playerSource).toContain("activeSourceRef.current?.provider === 'remote_control'");
    expect(playerSource).toContain("resolvedRuntime.mode === 'iframe'");
  });
});

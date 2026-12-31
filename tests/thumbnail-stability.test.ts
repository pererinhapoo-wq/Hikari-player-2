import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildThumbnailHlsConfig,
  CanvasTaintedError,
  captureVideoFrameBlob,
  extractVideoThumbnails,
  seekVideoTo,
  ThumbnailCaptureError,
  waitForDecodedFrame,
  waitForFrameData,
} from '@/lib/client-thumbnail-extractor';
import { DEFAULT_HLS_LOAD_POLICIES } from '@/lib/hls-playback';
import {
  classifyHlsThumbnailError,
  isTransientThumbnailError,
  pickBestThumbnailCandidate,
  type GeneratedThumbnailCandidate,
  type ThumbnailSourcePlan,
} from '@/lib/thumbnail-utils';
import {
  resolveProxyUrlWithOptionalWorker,
  resolveThumbnailSourceForAdmin,
} from '@/lib/thumbnails';
import type { PlayerEpisode } from '@/lib/db';

function makeCandidate(id = 'c1', ts = 10): GeneratedThumbnailCandidate {
  return {
    id,
    timestampSeconds: ts,
    timestampLabel: '00:10',
    blob: new Blob(['img'], { type: 'image/webp' }),
    previewUrl: `blob:mock-${id}`,
    width: 640,
    height: 360,
  };
}

function makeFakeVideo(overrides: {
  currentTime?: number;
  readyState?: number;
  videoWidth?: number;
  videoHeight?: number;
  seeking?: boolean;
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
} = {}) {
  const target = new EventTarget();
  let _currentTime = overrides.currentTime ?? 0;
  let _readyState = overrides.readyState ?? 2;
  let _videoWidth = overrides.videoWidth ?? 1280;
  let _videoHeight = overrides.videoHeight ?? 720;
  let _seeking = overrides.seeking ?? false;
  const assignedTimes: number[] = [];

  Object.defineProperties(target, {
    currentTime: {
      get: () => _currentTime,
      set: (val: number) => {
        assignedTimes.push(val);
        _currentTime = val;
      },
      configurable: true,
      enumerable: true,
    },
    setCurrentTimeRaw: {
      value: (val: number) => {
        _currentTime = val;
      },
      configurable: true,
    },
    readyState: {
      get: () => _readyState,
      set: (val: number) => {
        _readyState = val;
      },
      configurable: true,
      enumerable: true,
    },
    videoWidth: {
      get: () => _videoWidth,
      set: (val: number) => {
        _videoWidth = val;
      },
      configurable: true,
      enumerable: true,
    },
    videoHeight: {
      get: () => _videoHeight,
      set: (val: number) => {
        _videoHeight = val;
      },
      configurable: true,
      enumerable: true,
    },
    seeking: {
      get: () => _seeking,
      set: (val: boolean) => {
        _seeking = val;
      },
      configurable: true,
      enumerable: true,
    },
    assignedTimes: {
      value: assignedTimes,
      configurable: true,
    },
    ...(overrides.requestVideoFrameCallback
      ? {
          requestVideoFrameCallback: {
            value: overrides.requestVideoFrameCallback,
            configurable: true,
          },
        }
      : {}),
    ...(overrides.cancelVideoFrameCallback
      ? {
          cancelVideoFrameCallback: {
            value: overrides.cancelVideoFrameCallback,
            configurable: true,
          },
        }
      : {}),
  });

  return target as unknown as HTMLVideoElement & {
    readyState: number;
    videoWidth: number;
    videoHeight: number;
    seeking: boolean;
    assignedTimes: number[];
    setCurrentTimeRaw: (val: number) => void;
  };
}

function makeBaseEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  return {
    id: 'ep-1',
    title: 'Episódio 05',
    anime_name: 'Seitokai ni mo Ana wa Aru!',
    episode_number: 5,
    video_url: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/seitokai-ni-mo-ana-wa-aru/05.mp4/index.m3u8',
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    thumbnail_url: null,
    description: null,
    source_kind: 'hls',
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
    is_mirror: false,
    is_mirror_2: false,
    is_mirror_3: false,
    is_mirror_4: false,
    is_mirror_5: false,
    force_proxy: true,
    force_proxy_2: null,
    force_proxy_3: null,
    force_proxy_4: null,
    force_proxy_5: null,
    source_referer: null,
    source_referer_2: null,
    source_referer_3: null,
    source_referer_4: null,
    source_referer_5: null,
    opening_start: null,
    opening_end: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  } as PlayerEpisode;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('thumbnail stability — HLS config, proxy signing & resilience', () => {
  // 1. Políticas válidas do HLS.js v1.7.4 sem opções depreciadas *LoadingTimeOut
  it('1. builds valid HLS.js load policies and omits deprecated *LoadingTimeOut keys', () => {
    const config = buildThumbnailHlsConfig(-1) as Record<string, unknown>;

    expect(config.manifestLoadPolicy).toEqual(DEFAULT_HLS_LOAD_POLICIES.manifestLoadPolicy);
    expect(config.playlistLoadPolicy).toEqual(DEFAULT_HLS_LOAD_POLICIES.playlistLoadPolicy);
    expect(config.fragLoadPolicy).toEqual(DEFAULT_HLS_LOAD_POLICIES.fragLoadPolicy);

    expect(config).not.toHaveProperty('manifestLoadingTimeOut');
    expect(config).not.toHaveProperty('levelLoadingTimeOut');
    expect(config).not.toHaveProperty('fragLoadingTimeOut');

    expect(config.maxBufferLength).toBe(10);
    expect(config.maxMaxBufferLength).toBe(20);
    expect(config.maxBufferSize).toBe(30 * 1000 * 1000);
  });

  // 2. testBandwidth: false e flags de carregamento seguro em <video> detached
  it('2. sets testBandwidth: false, startFragPrefetch: true, autoStartLoad: false and capLevelToPlayerSize: false', () => {
    const config = buildThumbnailHlsConfig(2);
    expect(config.testBandwidth).toBe(false);
    expect(config.startFragPrefetch).toBe(true);
    expect(config.autoStartLoad).toBe(false);
    expect(config.capLevelToPlayerSize).toBe(false);
    expect(config.startLevel).toBe(2);
  });

  // 3. Helper de assinatura preservado, mas resolução de thumbnails desacoplada de force_proxy e sem proxy
  it('3. preserves proxy signing helper while forcing direct-only thumbnail plans decoupled from force_proxy', async () => {
    const customUrl =
      'https://cdn.example.org/videos/ep05.m3u8?token=abc&expires=9999999999|Referer=https://custom-ref.example/watch&Origin=https://custom-ref.example&User-Agent=CustomUA/1.0';

    const picked = pickBestThumbnailCandidate([
      { slot: 1, url: customUrl, kind: 'hls', forceProxy: true, isFormSource: true },
    ]);
    expect(picked).not.toBeNull();
    expect(picked?.customReferer).toBe('https://custom-ref.example/watch');
    expect(picked?.customOrigin).toBe('https://custom-ref.example');
    expect(picked?.customUserAgent).toBe('CustomUA/1.0');
    expect(picked?.forceProxy).toBe(true);

    // Helper de assinatura continua disponível e preservado para o fluxo de proxy existente
    const signedByHelper = resolveProxyUrlWithOptionalWorker(
      customUrl,
      'https://worker.hikari.test',
      1_700_000_000,
      {
        customReferer: 'https://custom-ref.example/watch',
        customOrigin: 'https://custom-ref.example',
        customUserAgent: 'CustomUA/1.0',
        expirable: true,
      }
    );
    const parsedProxy = new URL(signedByHelper);
    expect(signedByHelper).toContain('https://worker.hikari.test/api/proxy/stream?');
    expect(parsedProxy.searchParams.get('ref')).toBe('https://custom-ref.example/watch');
    expect(parsedProxy.searchParams.get('rsig')).toBeTruthy();
    expect(parsedProxy.searchParams.get('orig')).toBe('https://custom-ref.example');
    expect(parsedProxy.searchParams.get('osig')).toBeTruthy();
    expect(parsedProxy.searchParams.get('ua')).toBe('CustomUA/1.0');
    expect(parsedProxy.searchParams.get('uasig')).toBeTruthy();
    expect(parsedProxy.searchParams.get('ex')).toBe('1');
    expect(parsedProxy.searchParams.get('xsig')).toBeTruthy();

    const signSpy = vi.fn((url: string, opts?: Record<string, unknown>) =>
      resolveProxyUrlWithOptionalWorker(url, 'https://worker.hikari.test', 1_700_000_000, opts)
    );

    // Fonte com headers personalizados é rejeitada sem acionar proxy e orienta cadastro manual
    const customHeadersPlan = await resolveThumbnailSourceForAdmin(
      {
        videoUrl: customUrl,
        sourceKind: 'hls',
        forceProxy: true,
      },
      {
        isDbConfigured: () => false,
        signProxyUrl: signSpy,
      }
    );
    expect(customHeadersPlan.ok).toBe(false);
    expect(customHeadersPlan.mode).toBe('incompatible');
    expect(customHeadersPlan.proxyUrl).toBeNull();
    expect(customHeadersPlan.reason).toMatch(/manualmente/i);
    expect(signSpy).not.toHaveBeenCalled();

    // Fonte HLS padrão com force_proxy=true continua usando captura direta (desacoplada do player)
    const ep = makeBaseEpisode({
      force_proxy: true,
    });
    const epPlan = await resolveThumbnailSourceForAdmin(
      { episodeId: ep.id, videoUrl: ep.video_url, sourceKind: 'hls', forceProxy: true },
      {
        isDbConfigured: () => true,
        getEpisodeById: async () => ep,
        signProxyUrl: signSpy,
      }
    );
    expect(epPlan.ok).toBe(true);
    expect(epPlan.mode).toBe('hls');
    expect(epPlan.preferDirect).toBe(true);
    expect(epPlan.directUrl).toBe(ep.video_url);
    expect(epPlan.proxyUrl).toBeNull();
    expect(signSpy).not.toHaveBeenCalled();

    // Gumlet sem headers personalizados é elegível para captura direta
    const gumletUrl = 'https://video.gumlet.io/65ab1234/65ab5678/main.m3u8';
    const gumletPlan = await resolveThumbnailSourceForAdmin(
      { videoUrl: gumletUrl, sourceKind: 'hls', forceProxy: true },
      {
        isDbConfigured: () => false,
        signProxyUrl: signSpy,
      }
    );
    expect(gumletPlan.ok).toBe(true);
    expect(gumletPlan.mode).toBe('hls');
    expect(gumletPlan.preferDirect).toBe(true);
    expect(gumletPlan.directUrl).toBe(gumletUrl);
    expect(gumletPlan.proxyUrl).toBeNull();
    expect(signSpy).not.toHaveBeenCalled();

    // Gumlet com headers personalizados não usa proxy e orienta cadastro manual
    const gumletCustomPlan = await resolveThumbnailSourceForAdmin(
      {
        videoUrl: `${gumletUrl}|Referer=https://blocked-ref.example/`,
        sourceKind: 'hls',
        forceProxy: true,
      },
      {
        isDbConfigured: () => false,
        signProxyUrl: signSpy,
      }
    );
    expect(gumletCustomPlan.ok).toBe(false);
    expect(gumletCustomPlan.mode).toBe('incompatible');
    expect(gumletCustomPlan.proxyUrl).toBeNull();
    expect(gumletCustomPlan.reason).toMatch(/manualmente/i);
    expect(signSpy).not.toHaveBeenCalled();

    // Bunny server-side resolve continua funcionando e retorna HLS direto sem proxy
    const bunnyPlan = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://player.mediadelivery.net/embed/12345/abcdef' },
      {
        isDbConfigured: () => false,
        resolveBunny: async () => ({
          ok: true,
          hlsUrl: 'https://vz-abc.b-cdn.net/abcdef/playlist.m3u8',
        }),
        signProxyUrl: signSpy,
      }
    );
    expect(bunnyPlan.ok).toBe(true);
    expect(bunnyPlan.mode).toBe('hls');
    expect(bunnyPlan.directUrl).toBe('https://vz-abc.b-cdn.net/abcdef/playlist.m3u8');
    expect(bunnyPlan.proxyUrl).toBeNull();
    expect(bunnyPlan.preferDirect).toBe(true);
    expect(signSpy).not.toHaveBeenCalled();
  });

  // 4. MyWallpaper HLS usa o endpoint para obter uma URL assinada do proxy.
  it('4. captures MyWallpaper HLS through the signed proxy URL', async () => {
    const plan: ThumbnailSourcePlan = {
      ok: true,
      mode: 'hls',
      sourceKind: 'hls',
      sourceLabel: 'M3U8 externo',
      sourceUrl: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/ep/05.mp4/index.m3u8',
      directUrl: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/ep/05.mp4/index.m3u8',
      proxyUrl: '/api/proxy/stream?url=mock&sig=abc',
      blobPreferred: false,
      preferDirect: false,
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ proxyUrl: 'https://hikariplayer.cc.cd/api/proxy/stream?url=mock&sig=abc' })));
    const calls: Array<{ url: string; viaProxy: boolean }> = [];
    const sleeps: number[] = [];

    const result = await extractVideoThumbnails(
      { plan, count: 6 },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        runAttempt: async (params) => {
          calls.push({ url: params.sourceUrl, viaProxy: params.viaProxy });
          return [makeCandidate('ok-1', 10)];
        },
      }
    );

    expect(result.ok).toBe(true);
    expect(result.usedProxy).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(calls).toEqual([{ url: 'https://hikariplayer.cc.cd/api/proxy/stream?url=mock&sig=abc', viaProxy: true }]);
    expect(sleeps).toEqual([]);
  });

  // 5. Falhas durante captura via proxy não fazem fallback inseguro para a CDN direta.
  it('5. reports proxy capture failures and instructs manual thumbnail entry', async () => {
    const plan: ThumbnailSourcePlan = {
      ok: true,
      mode: 'hls',
      sourceKind: 'hls',
      sourceLabel: 'M3U8 externo',
      sourceUrl: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/ep/05.mp4/index.m3u8',
      directUrl: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/ep/05.mp4/index.m3u8',
      proxyUrl: '/api/proxy/stream?url=mock&sig=abc',
      blobPreferred: false,
      preferDirect: false,
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ proxyUrl: 'https://hikariplayer.cc.cd/api/proxy/stream?url=mock&sig=abc' })));
    const corsCalls: Array<{ url: string; viaProxy: boolean }> = [];
    const resCors = await extractVideoThumbnails(
      { plan },
      {
        sleep: async () => {},
        runAttempt: async ({ sourceUrl, viaProxy }) => {
          corsCalls.push({ url: sourceUrl, viaProxy });
          throw new CanvasTaintedError(false);
        },
      }
    );

    expect(resCors.ok).toBe(false);
    expect(resCors.usedProxy).toBe(true);
    expect(corsCalls).toEqual([{ url: 'https://hikariplayer.cc.cd/api/proxy/stream?url=mock&sig=abc', viaProxy: true }]);
    expect(resCors.error).toMatch(/manualmente/i);
    expect(resCors.diagnostic?.viaProxy).toBe(true);
    expect(resCors.diagnostic?.category).toBe('cors');

    const calls403: Array<{ url: string; viaProxy: boolean }> = [];
    const res403 = await extractVideoThumbnails(
      { plan },
      {
        sleep: async () => {},
        runAttempt: async ({ sourceUrl, viaProxy }) => {
          calls403.push({ url: sourceUrl, viaProxy });
          throw new ThumbnailCaptureError('Acesso negado (HTTP 403).', {
            stage: 'manifest',
            viaProxy: true,
            category: 'http',
            httpCode: 403,
            retryable: false,
          });
        },
      }
    );

    expect(res403.ok).toBe(false);
    expect(res403.usedProxy).toBe(true);
    expect(calls403).toEqual([{ url: 'https://hikariplayer.cc.cd/api/proxy/stream?url=mock&sig=abc', viaProxy: true }]);
    expect(res403.error).toMatch(/403/);
    expect(res403.error).toMatch(/manualmente/i);
    expect(res403.diagnostic?.viaProxy).toBe(true);
    expect(res403.diagnostic?.httpCode).toBe(403);
  });

  // 6. Tratamento de HTTP 429, 5xx e timeout como transitórios vs 401/403/404/410/451 e parsing como não transitórios
  it('6. classifies HTTP 429, 5xx and timeouts as transient and 401/403/404/410/451/parse as non-transient', () => {
    expect(isTransientThumbnailError({ httpCode: 429 })).toBe(true);
    expect(isTransientThumbnailError({ httpCode: 500 })).toBe(true);
    expect(isTransientThumbnailError({ httpCode: 502 })).toBe(true);
    expect(isTransientThumbnailError({ httpCode: 504 })).toBe(true);
    expect(isTransientThumbnailError({ details: 'fragLoadTimeOut' })).toBe(true);
    expect(isTransientThumbnailError({ details: 'manifestLoadTimeOut' })).toBe(true);
    expect(isTransientThumbnailError({ category: 'network' })).toBe(true);

    expect(isTransientThumbnailError({ httpCode: 401 })).toBe(false);
    expect(isTransientThumbnailError({ httpCode: 403 })).toBe(false);
    expect(isTransientThumbnailError({ httpCode: 404 })).toBe(false);
    expect(isTransientThumbnailError({ httpCode: 410 })).toBe(false);
    expect(isTransientThumbnailError({ httpCode: 451 })).toBe(false);
    expect(isTransientThumbnailError({ details: 'manifestParsingError' })).toBe(false);
    expect(isTransientThumbnailError({ details: 'levelParsingError' })).toBe(false);
    expect(isTransientThumbnailError({ category: 'cors' })).toBe(false);

    expect(classifyHlsThumbnailError({ details: 'manifestLoadError', httpCode: 429 })).toContain('429');
    expect(classifyHlsThumbnailError({ details: 'fragLoadError', httpCode: 429 })).toContain('429');
    expect(classifyHlsThumbnailError({ details: 'fragLoadError', httpCode: 503 })).toContain('503');
  });

  // 7. Proteção contra evento seeked atrasado de seek anterior
  it('7. ignores stale seeked events closer to previousTargetTime than to the new targetTime', async () => {
    const video = makeFakeVideo({ currentTime: 10, readyState: 2 });
    let resolved = false;

    const seekPromise = seekVideoTo(video, 60, 5000, undefined, undefined, 10).then(() => {
      resolved = true;
    });

    // Evento atrasado do seek anterior (tempo 10, muito longe de 60)
    video.setCurrentTimeRaw(10);
    video.dispatchEvent(new Event('seeked'));
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Evento correto próximo ao novo target (keyframe em 59.4)
    video.setCurrentTimeRaw(59.4);
    video.dispatchEvent(new Event('seeked'));
    await seekPromise;
    expect(resolved).toBe(true);
  });

  // 8. Aguardar frame efetivamente decodificado (readyState >= 2, videoWidth/Height > 0)
  it('8. waits for readyState >= 2 and positive videoWidth/videoHeight before resolving frame data and rejects premature draw', async () => {
    const video = makeFakeVideo({ readyState: 1, videoWidth: 0, videoHeight: 0 });
    let settled = false;

    await expect(captureVideoFrameBlob(video, 640)).rejects.toMatchObject({
      stage: 'decode',
      category: 'decode',
      retryable: true,
    });

    const waitPromise = waitForFrameData(video, 5000).then(() => {
      settled = true;
    });

    // readyState avançou para 2, mas dimensões ainda são 0x0
    video.readyState = 2;
    video.dispatchEvent(new Event('loadeddata'));
    await Promise.resolve();
    expect(settled).toBe(false);

    // Agora dimensões e readyState estão válidos
    video.videoWidth = 1280;
    video.videoHeight = 720;
    video.dispatchEvent(new Event('canplay'));
    await waitPromise;
    expect(settled).toBe(true);
  });

  // 9. Funcionamento com e sem requestVideoFrameCallback
  it('9. supports waitForDecodedFrame both with and without requestVideoFrameCallback', async () => {
    vi.useFakeTimers();

    // Com requestVideoFrameCallback que dispara imediatamente
    let rvfcCb: (() => void) | null = null;
    const cancelSpy = vi.fn();
    const videoWithRvfc = makeFakeVideo({
      requestVideoFrameCallback: (cb) => {
        rvfcCb = cb;
        return 42;
      },
      cancelVideoFrameCallback: cancelSpy,
    });

    const p1 = waitForDecodedFrame(videoWithRvfc, 1500);
    expect(rvfcCb).not.toBeNull();
    rvfcCb!();
    await p1;
    expect(cancelSpy).toHaveBeenCalledWith(42);

    // Com requestVideoFrameCallback que nunca dispara (vídeo detached) — deve cair no fallback limitado
    const cancelStuckSpy = vi.fn();
    const stuckVideo = makeFakeVideo({
      requestVideoFrameCallback: () => 99,
      cancelVideoFrameCallback: cancelStuckSpy,
    });
    const p2 = waitForDecodedFrame(stuckVideo, 1500);
    await vi.advanceTimersByTimeAsync(300);
    await p2;
    expect(cancelStuckSpy).toHaveBeenCalledWith(99);

    // Sem requestVideoFrameCallback — usa fallback rAF/timeout
    const videoWithoutRvfc = makeFakeVideo();
    const p3 = waitForDecodedFrame(videoWithoutRvfc, 1500);
    await vi.advanceTimersByTimeAsync(20);
    await p3;
  });

  // 10. Recuperação quando um único timestamp falha (não mata o loop / captura os demais)
  it('10. isolates single-timestamp failures and keeps capturing remaining timestamps via HLS.js loop', async () => {
    const fakeVideos: Array<ReturnType<typeof makeFakeVideo>> = [];
    const createdBlobUrls: string[] = [];

    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    URL.createObjectURL = vi.fn(() => {
      const u = `blob:test-${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn();

    const makeMockCanvas = () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: vi.fn(),
      }),
      toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['webp'], { type: 'image/webp' })),
    });

    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'canvas') return makeMockCanvas();
        const v = makeFakeVideo({ currentTime: 0, readyState: 0, videoWidth: 0, videoHeight: 0 });
        Object.assign(v, {
          muted: false,
          playsInline: false,
          preload: 'metadata',
          duration: 120,
          pause: vi.fn(),
          removeAttribute: vi.fn(),
          load: vi.fn(),
          canPlayType: () => '',
        });
        // Simula falha de seek no primeiro timestamp (12s) e sucesso nos demais
        let firstSeekFailed = false;
        const origDesc = Object.getOwnPropertyDescriptor(v, 'currentTime')!;
        Object.defineProperty(v, 'currentTime', {
          get: () => origDesc.get!.call(v),
          set: (val: number) => {
            origDesc.set!.call(v, val);
            queueMicrotask(() => {
              if (!firstSeekFailed && val === 12) {
                firstSeekFailed = true;
                v.dispatchEvent(new Event('error'));
                return;
              }
              v.readyState = 2;
              v.videoWidth = 1280;
              v.videoHeight = 720;
              v.dispatchEvent(new Event('seeked'));
            });
          },
          configurable: true,
        });
        fakeVideos.push(v);
        return v;
      },
    });

    const startLoadSpy = vi.fn();
    const destroySpy = vi.fn();
    let capturedHlsConfig: Record<string, unknown> | null = null;
    const levelAssignments: string[] = [];

    class FakeHls {
      static isSupported() {
        return true;
      }
      static Events = {
        MEDIA_ATTACHED: 'MEDIA_ATTACHED',
        MANIFEST_PARSED: 'MANIFEST_PARSED',
        LEVEL_LOADED: 'LEVEL_LOADED',
        ERROR: 'ERROR',
      };
      static ErrorTypes = {
        MEDIA_ERROR: 'mediaError',
        NETWORK_ERROR: 'networkError',
      };
      static ErrorDetails = {
        FRAG_LOAD_ERROR: 'fragLoadError',
        FRAG_LOAD_TIMEOUT: 'fragLoadTimeOut',
      };

      private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      private _startLevel = -1;
      private _loadLevel = -1;
      private _currentLevel = -1;

      constructor(config: Record<string, unknown>) {
        capturedHlsConfig = config;
      }
      set startLevel(v: number) {
        this._startLevel = v;
        levelAssignments.push(`startLevel=${v}`);
      }
      set loadLevel(v: number) {
        this._loadLevel = v;
        levelAssignments.push(`loadLevel=${v}`);
      }
      set currentLevel(v: number) {
        this._currentLevel = v;
        levelAssignments.push(`currentLevel=${v}`);
      }
      get startLevel() {
        return this._startLevel;
      }
      get loadLevel() {
        return this._loadLevel;
      }
      get currentLevel() {
        return this._currentLevel;
      }
      on(evt: string, cb: (...args: unknown[]) => void) {
        const list = this.handlers.get(evt) ?? [];
        list.push(cb);
        this.handlers.set(evt, list);
      }
      off(evt: string, cb: (...args: unknown[]) => void) {
        const list = (this.handlers.get(evt) ?? []).filter((fn) => fn !== cb);
        this.handlers.set(evt, list);
      }
      emit(evt: string, ...args: unknown[]) {
        for (const fn of [...(this.handlers.get(evt) ?? [])]) {
          fn(evt, ...args);
        }
      }
      attachMedia() {
        queueMicrotask(() => this.emit(FakeHls.Events.MEDIA_ATTACHED));
      }
      loadSource() {
        queueMicrotask(() => {
          this.emit(FakeHls.Events.MANIFEST_PARSED, {
            levels: [
              { height: 1080, bitrate: 3_000_000, videoCodec: 'avc1.640028' },
              { height: 480, bitrate: 800_000, videoCodec: 'avc1.4d401f' },
            ],
          });
          // Simula metadados prontos
          const v = fakeVideos[fakeVideos.length - 1];
          v.readyState = 2;
          v.videoWidth = 1280;
          v.videoHeight = 720;
          v.dispatchEvent(new Event('loadedmetadata'));
        });
      }
      startLoad() {
        levelAssignments.push('startLoad()');
        startLoadSpy();
      }
      recoverMediaError() {}
      destroy() {
        destroySpy();
      }
    }

    vi.resetModules();
    vi.doMock('hls.js', () => ({ default: FakeHls }));

    try {
      const { extractVideoThumbnails: isolatedExtract } = await import(
        '@/lib/client-thumbnail-extractor'
      );
      const plan: ThumbnailSourcePlan = {
        ok: true,
        mode: 'hls',
        sourceKind: 'hls',
        sourceLabel: 'M3U8 externo',
        sourceUrl: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/ep/05.mp4/index.m3u8',
        directUrl: 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/s/ep/05.mp4/index.m3u8',
        proxyUrl: '/api/proxy/stream?url=mock&sig=abc',
        blobPreferred: false,
        preferDirect: false,
      };

      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ proxyUrl: 'https://hikariplayer.cc.cd/api/proxy/stream?url=mock&sig=abc' })));
      const res = await isolatedExtract({ plan, count: 6 });
      expect(res.ok).toBe(true);
      expect(res.candidates).toHaveLength(6);
      expect(capturedHlsConfig?.autoStartLoad).toBe(false);
      expect(capturedHlsConfig?.testBandwidth).toBe(false);
      // Selecionou o nível 480p (índice 1) ANTES de chamar startLoad()
      expect(levelAssignments).toEqual([
        'startLevel=1',
        'loadLevel=1',
        'currentLevel=1',
        'startLoad()',
      ]);
      expect(startLoadSpy).toHaveBeenCalledTimes(1);
      expect(destroySpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('hls.js');
      vi.resetModules();
      vi.stubGlobal('document', origDocument);
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // 11. Múltiplas capturas consecutivas com teardown limpo e sem contaminação entre tentativas
  it('11. isolates state cleanly across multiple consecutive captures', async () => {
    const plan: ThumbnailSourcePlan = {
      ok: true,
      mode: 'hls',
      sourceKind: 'hls',
      sourceLabel: 'M3U8 externo',
      sourceUrl: 'https://cdn.example.org/ep1.m3u8',
      directUrl: 'https://cdn.example.org/ep1.m3u8',
      proxyUrl: '/api/proxy/stream?url=ep1&sig=1',
      blobPreferred: false,
      preferDirect: false,
    };

    const failResult = await extractVideoThumbnails(
      { plan },
      {
        sleep: async () => {},
        runAttempt: async () => {
          throw new ThumbnailCaptureError('Falha HTTP 404', {
            stage: 'manifest',
            viaProxy: false,
            category: 'http',
            httpCode: 404,
            retryable: false,
          });
        },
      }
    );
    expect(failResult.ok).toBe(false);
    expect(failResult.usedProxy).toBe(false);
    expect(failResult.diagnostic?.httpCode).toBe(404);
    expect(failResult.diagnostic?.viaProxy).toBe(false);

    const okResult = await extractVideoThumbnails(
      { plan },
      {
        sleep: async () => {},
        runAttempt: async () => [makeCandidate('fresh-1', 15), makeCandidate('fresh-2', 30)],
      }
    );
    expect(okResult.ok).toBe(true);
    expect(okResult.usedProxy).toBe(false);
    expect(okResult.candidates.map((c) => c.id)).toEqual(['fresh-1', 'fresh-2']);
    expect(okResult.diagnostic).toBeUndefined();
  });

  // 12. Compatibilidade preservada para MP4 e WebM (captura direta sem proxy)
  it('12. preserves MP4 and WebM resolution using direct capture without proxy', async () => {
    const signProxy = vi.fn((url: string) => `/api/proxy/stream?url=${encodeURIComponent(url)}&sig=ok`);

    const mp4Plan = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.org/video.mp4', sourceKind: 'mp4', forceProxy: true },
      { isDbConfigured: () => false, signProxyUrl: signProxy }
    );
    expect(mp4Plan.ok).toBe(true);
    expect(mp4Plan.mode).toBe('direct');
    expect(mp4Plan.sourceKind).toBe('mp4');
    expect(mp4Plan.proxyUrl).toBeNull();
    expect(mp4Plan.preferDirect).toBe(true);

    const webmPlan = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.org/video.webm', sourceKind: 'webm', forceProxy: true },
      { isDbConfigured: () => false, signProxyUrl: signProxy }
    );
    expect(webmPlan.ok).toBe(true);
    expect(webmPlan.mode).toBe('direct');
    expect(webmPlan.sourceKind).toBe('webm');
    expect(webmPlan.proxyUrl).toBeNull();
    expect(webmPlan.preferDirect).toBe(true);
    expect(signProxy).not.toHaveBeenCalled();

    const seenModes: Array<{ mode: string; viaProxy: boolean }> = [];
    const mp4Res = await extractVideoThumbnails(
      { plan: mp4Plan },
      {
        sleep: async () => {},
        runAttempt: async (p) => {
          seenModes.push({ mode: p.mode, viaProxy: p.viaProxy });
          return [makeCandidate('mp4-1', 5)];
        },
      }
    );
    expect(mp4Res.ok).toBe(true);
    expect(mp4Res.usedProxy).toBe(false);
    expect(seenModes).toEqual([{ mode: 'direct', viaProxy: false }]);
  });
});

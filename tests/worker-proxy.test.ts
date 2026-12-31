import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProxyDepthSignature,
  createProxyExpirableSignature,
  createProxyRefererSignature,
  createProxySignature,
  verifyProxySignature,
} from '@/lib/proxy-signing';
import { resolveProxyPlayUrl } from '@/lib/server-fns';
import {
  type CfRequestInit,
  clearWorkerLearnedRefererCache,
  createWorkerDepthSignature,
  createWorkerExpirableSignature,
  createWorkerProxySignature,
  createWorkerRefererSignature,
  getStableSegmentExpiry,
  handleWorkerProxyRequest,
  hasExpirableHlsTokens,
  isGoogleVideoHost,
  isGoogleVideoUrl,
  LEARNED_REFERER_TTL_SECONDS,
  resolveUpstreamReferer,
  resolveUpstreamRefererCandidates,
  verifyWorkerProxyExpirable,
  verifyWorkerProxyReferer,
  verifyWorkerProxySignature,
  type WorkerEnv,
  type WorkerExecutionContext,
  type WorkerLearnedRefererStore,
} from '../worker/src/index';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';

function createMemoryEdgeCache(): Cache {
  const store = new Map<string, Response>();
  return {
    async match(request: RequestInfo | URL) {
      const key = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      const found = store.get(key);
      return found ? found.clone() : undefined;
    },
    async put(request: RequestInfo | URL, response: Response) {
      const key = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      store.set(key, response.clone());
    },
    async delete(request: RequestInfo | URL) {
      const key = typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      return store.delete(key);
    },
    async add() {},
    async addAll() {},
    async keys() {
      return [];
    },
    async matchAll() {
      return [];
    },
  } as Cache;
}

describe('WORKER_BASE e rollback em server-fns.ts', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
  });

  it('mantém /api/proxy/stream na Vercel quando WORKER_BASE está ausente ou vazia', () => {
    const target = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8';
    expect(resolveProxyPlayUrl(target, undefined)).toMatch(/^\/api\/proxy\/stream\?url=/);
    expect(resolveProxyPlayUrl(target, '')).toMatch(/^\/api\/proxy\/stream\?url=/);
    expect(resolveProxyPlayUrl(target, '   ')).toMatch(/^\/api\/proxy\/stream\?url=/);
  });

  it('aponta playUrl para o Worker quando WORKER_BASE está definida e normaliza barras/sufixo', () => {
    const target = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8';
    const url1 = resolveProxyPlayUrl(target, 'https://hikari-media-proxy.example.workers.dev');
    const url2 = resolveProxyPlayUrl(target, 'https://hikari-media-proxy.example.workers.dev/');
    const url3 = resolveProxyPlayUrl(
      target,
      'https://hikari-media-proxy.example.workers.dev/api/proxy/stream'
    );

    expect(url1).toMatch(/^https:\/\/hikari-media-proxy\.example\.workers\.dev\/api\/proxy\/stream\?url=/);
    expect(url2).toBe(url1);
    expect(url3).toBe(url1);
  });

  it('faz fallback automático para /api/proxy/stream se WORKER_BASE for inválida', () => {
    const target = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8';
    expect(resolveProxyPlayUrl(target, 'not-a-valid-url')).toMatch(/^\/api\/proxy\/stream\?url=/);
  });
});

describe('Cloudflare Worker Edge Proxy', () => {
  const env: WorkerEnv = {
    PLAYER_SESSION_SECRET: TEST_SECRET,
    PLAYER_MAXIMAIMG_REFERER: 'https://api.anivideo.net/',
  };

  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
    clearWorkerLearnedRefererCache();
  });

  it('mantém interoperabilidade total de HMAC entre Vercel (Node crypto) e Worker (Web Crypto)', async () => {
    const target = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8';
    const exp = 2_000_000_000;

    const nodeSig = createProxySignature(target, exp);
    const workerSig = await createWorkerProxySignature(target, exp, TEST_SECRET);

    expect(workerSig).toBe(nodeSig);
    expect(await verifyWorkerProxySignature(target, String(exp), nodeSig, TEST_SECRET, 1_900_000_000)).toBe(true);
    expect(verifyProxySignature(target, String(exp), workerSig)).toBe(true);
  });

  it('aplica Referer/Origin SBT e preserva token apenas nos recursos relativos do host B-CDN autorizado', async () => {
    const manifestUrl =
      'https://doce-de-leite-vegano.b-cdn.net/sbt/f-cdn/google/node/playready/a-3/id/283938/1/09/cdn_stream.m3u8?token=unit-test-token';
    const exp = 2_000_000_000;
    const sig = createProxySignature(manifestUrl, exp);
    const requestUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(manifestUrl)}&exp=${exp}&sig=${sig}`;
    let capturedInit: CfRequestInit | undefined;
    const fakePlaylist = '#EXTM3U\\n#EXTINF:4.0,\\nsegment-001.ts\\n#EXTINF:4.0,\\nhttps://segments.other-cdn.example/segment-002.ts\\n#EXT-X-ENDLIST';
    const fetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      capturedInit = init;
      return new Response(fakePlaylist, {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    });

    const response = await handleWorkerProxyRequest(new Request(requestUrl), env, undefined, {
      fetcher,
      edgeCache: null,
      nowSeconds: () => 1_795_000_100,
    });
    expect(response.status).toBe(200);
    const sentHeaders = new Headers(capturedInit?.headers);
    expect(sentHeaders.get('referer')).toBe('https://www.sbt.com.br/');
    expect(sentHeaders.get('origin')).toBe('https://www.sbt.com.br');
    expect(sentHeaders.get('user-agent')).toContain('Chrome/');

    const rewritten = await response.text();
    const segmentProxyPath = rewritten.split('\\n').find((line) => line.startsWith('/api/proxy/stream?'));
    expect(segmentProxyPath).toBeTruthy();
    const segmentProxyUrl = new URL(segmentProxyPath!, 'https://hikari-media-proxy.workers.dev');
    const signedSegmentTarget = segmentProxyUrl.searchParams.get('url');
    expect(signedSegmentTarget).toBeTruthy();
    expect(new URL(signedSegmentTarget!).searchParams.get('token')).toBe('unit-test-token');

    // Um destino externo não recebe o token da origem B-CDN.
    const externalProxyPath = rewritten.split('\\n').find((line) =>
      line.includes('segments.other-cdn.example')
    );
    expect(externalProxyPath).toBeTruthy();
    const externalProxyUrl = new URL(externalProxyPath!, 'https://hikari-media-proxy.workers.dev');
    const externalTarget = externalProxyUrl.searchParams.get('url');
    expect(externalTarget).toBe('https://segments.other-cdn.example/segment-002.ts');
  });

  it('remove header Origin, envia Referer do provedor + UA Chrome, usa cf.cacheEverything e reescreve M3U8 com assinatura estável', async () => {
    const manifestUrl = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8';
    const exp = 2_000_000_000;
    const sig = createProxySignature(manifestUrl, exp);
    const requestUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(manifestUrl)}&exp=${exp}&sig=${sig}`;

    let capturedInit: CfRequestInit | undefined;
    const fakePlaylist = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:10',
      '#EXTINF:10.0,',
      'seg-001.ts',
      '#EXTINF:10.0,',
      'seg-002.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const fetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      capturedInit = init;
      return new Response(fakePlaylist, {
        status: 200,
        headers: {
          'content-type': 'application/vnd.apple.mpegurl',
        },
      });
    });

    const req1 = new Request(requestUrl, {
      headers: {
        Origin: 'https://hikari-player-2.vercel.app',
        Referer: 'https://hikari-player-2.vercel.app/',
      },
    });
    const res1 = await handleWorkerProxyRequest(req1, env, undefined, {
      fetcher,
      edgeCache: null,
      nowSeconds: () => 1_795_000_100,
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get('access-control-allow-origin')).toBe('*');
    expect(res1.headers.get('cache-control')).toBe('public, max-age=5');

    const sentHeaders = new Headers(capturedInit?.headers);
    expect(sentHeaders.has('origin')).toBe(false);
    expect(sentHeaders.get('referer')).toBe('https://api.anivideo.net/');
    expect(sentHeaders.get('user-agent')).toContain('Chrome/');
    expect(capturedInit?.cf).toEqual({ cacheEverything: true, cacheTtl: 5 });

    const body1 = await res1.text();

    // Segunda requisição 30 segundos depois com outra assinatura de entrada: segmentos mantêm assinatura idêntica
    const exp2 = exp + 30;
    const sig2 = createProxySignature(manifestUrl, exp2);
    const req2 = new Request(
      `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(manifestUrl)}&exp=${exp2}&sig=${sig2}`
    );
    const res2 = await handleWorkerProxyRequest(req2, env, undefined, {
      fetcher,
      edgeCache: null,
      nowSeconds: () => 1_795_000_130,
    });
    const body2 = await res2.text();

    expect(body2).toBe(body1);
    const stableExp = getStableSegmentExpiry(1_795_000_100);
    expect(body1).toContain(`exp=${stableExp}`);
    expect(body1).not.toContain(`exp=${exp}`);
  });

  it('serve segmentos com Cache-Control imutável, cf.cacheTtl=31536000, ACAO * e HIT na segunda requisição', async () => {
    const segUrl = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/seg-001.ts';
    const exp = 2_000_000_000;
    const sig = await createWorkerProxySignature(segUrl, exp, TEST_SECRET);
    const workerUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segUrl)}&exp=${exp}&sig=${sig}`;

    const rawBytes = new Uint8Array([0x47, 0x40, 0x00, 0xff, 0xfe, 0x80, 0x11, 0x22]);
    let capturedCf: CfRequestInit['cf'];
    const fetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      capturedCf = init?.cf;
      return new Response(rawBytes, {
        status: 200,
        headers: {
          'content-type': 'video/mp2t',
          'content-length': String(rawBytes.byteLength),
          'cf-cache-status': 'MISS',
        },
      });
    });

    const edgeCache = createMemoryEdgeCache();
    const pending: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil(p) {
        pending.push(p);
      },
    };

    // 1ª requisição -> MISS (vai à origem com cf.cacheEverything=true e cacheTtl=31536000)
    const res1 = await handleWorkerProxyRequest(
      new Request(workerUrl, { headers: { Origin: 'https://hikari-player-2.vercel.app' } }),
      env,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => 1_795_000_000 }
    );
    await Promise.all(pending);

    expect(res1.status).toBe(200);
    expect(res1.headers.get('access-control-allow-origin')).toBe('*');
    expect(res1.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res1.headers.get('cf-cache-status')).toBe('MISS');
    expect(capturedCf).toEqual({ cacheEverything: true, cacheTtl: 31536000 });
    expect(Array.from(new Uint8Array(await res1.arrayBuffer()))).toEqual(Array.from(rawBytes));
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 2ª requisição -> HIT na borda sem chamar a origem
    const res2 = await handleWorkerProxyRequest(
      new Request(workerUrl, { headers: { Origin: 'https://hikari-player-2.vercel.app' } }),
      env,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => 1_795_000_005 }
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get('access-control-allow-origin')).toBe('*');
    expect(res2.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res2.headers.get('cf-cache-status')).toBe('HIT');
    expect(Array.from(new Uint8Array(await res2.arrayBuffer()))).toEqual(Array.from(rawBytes));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('repassa Range, responde 206 Partial Content com Content-Range e bloqueia SSRF/assinatura inválida', async () => {
    const mp4Url = 'https://cdn-sv01.maximaimg.online/files/ep01.mp4';
    const exp = 2_000_000_000;
    const sig = await createWorkerProxySignature(mp4Url, exp, TEST_SECRET);
    const workerUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(mp4Url)}&exp=${exp}&sig=${sig}`;

    const chunk = new Uint8Array([0x00, 0x00, 0x00, 0x18]);
    let capturedRange: string | null = null;

    const fetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      capturedRange = new Headers(init?.headers).get('range');
      return new Response(chunk, {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-length': '4',
          'content-range': 'bytes 0-3/1024',
          'accept-ranges': 'bytes',
        },
      });
    });

    const res = await handleWorkerProxyRequest(
      new Request(workerUrl, { headers: { Range: 'bytes=0-3' } }),
      env,
      undefined,
      { fetcher, edgeCache: createMemoryEdgeCache(), nowSeconds: () => 1_795_000_000 }
    );

    expect(capturedRange).toBe('bytes=0-3');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-3/1024');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');

    // Assinatura adulterada -> 403
    const badRes = await handleWorkerProxyRequest(
      new Request(`${workerUrl.replace(sig, 'assinatura_invalida')}`),
      env
    );
    expect(badRes.status).toBe(403);

    // SSRF -> 502
    const internalUrl = 'http://127.0.0.1:8080/internal.ts';
    const internalSig = await createWorkerProxySignature(internalUrl, exp, TEST_SECRET);
    const ssrfRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(internalUrl)}&exp=${exp}&sig=${internalSig}`
      ),
      env,
      undefined,
      { nowSeconds: () => 1_795_000_000 }
    );
    expect(ssrfRes.status).toBe(502);
  });

  it('resolve Referer por mapa em vars (PLAYER_REFERER_MAP) com preferência para host mais específico e fallback', () => {
    const mappedEnv: WorkerEnv = {
      PLAYER_SESSION_SECRET: TEST_SECRET,
      PLAYER_MAXIMAIMG_REFERER: 'https://api.anivideo.net/',
      PLAYER_REFERER_MAP: JSON.stringify({
        'maximaimg.online': 'https://api.anivideo.net/',
        'cdn-sv02.maximaimg.online': 'https://player.provedor2.net/',
        'cdn.outroprovedor.com': 'https://site.outroprovedor.com/',
      }),
    };

    expect(
      resolveUpstreamReferer(new URL('https://cdn-sv01.maximaimg.online/ep1/index.m3u8'), mappedEnv)
    ).toBe('https://api.anivideo.net/');
    expect(
      resolveUpstreamReferer(new URL('https://cdn-sv02.maximaimg.online/ep1/index.m3u8'), mappedEnv)
    ).toBe('https://player.provedor2.net/');
    expect(
      resolveUpstreamReferer(new URL('https://cdn.outroprovedor.com/video.ts'), mappedEnv)
    ).toBe('https://site.outroprovedor.com/');

    // Fallback quando PLAYER_REFERER_MAP ausente ou inválido
    const fallbackEnv: WorkerEnv = {
      PLAYER_SESSION_SECRET: TEST_SECRET,
      PLAYER_MAXIMAIMG_REFERER: 'https://api.anivideo.net/',
      PLAYER_REFERER_MAP: '{json-invalido',
    };
    expect(
      resolveUpstreamReferer(new URL('https://cdn-sv01.maximaimg.online/ep1/index.m3u8'), fallbackEnv)
    ).toBe('https://api.anivideo.net/');
    expect(
      resolveUpstreamReferer(new URL('https://cdn.generico.com/video.mp4'), fallbackEnv)
    ).toBe('https://cdn.generico.com/');

    // Subdomínio cdn-* qualquer usa https://www.anitube.biz/ como principal e antigos como fallback
    const cdnGenericUrl = new URL('https://cdn-s04.outrohost.net/video/index.m3u8');
    expect(resolveUpstreamReferer(cdnGenericUrl, fallbackEnv)).toBe('https://www.anitube.biz/');
    expect(resolveUpstreamRefererCandidates(cdnGenericUrl, fallbackEnv)).toEqual([
      'https://www.anitube.biz/',
      'https://api.anivideo.net/',
      'https://www.coempregos.com.br/',
      'https://cdn-s04.outrohost.net/',
      '',
    ]);
  });

  it('envia Referer https://www.anitube.biz/ para mywallpaper-4k-image.net (e faz pass-through binário video/mp2t de segmentos .webp)', async () => {
    const segUrl = 'https://cdn-s01.mywallpaper-4k-image.net/stream/ep01/seg-001.webp';
    const exp = 2_000_000_000;
    const sig = await createWorkerProxySignature(segUrl, exp, TEST_SECRET);
    const workerUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segUrl)}&exp=${exp}&sig=${sig}`;

    const tsBytes = new Uint8Array([0x47, 0x40, 0x00, 0x10, 0xaa, 0xbb]);
    let capturedHeaders: Headers | null = null;

    const fetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response(tsBytes, {
        status: 200,
        headers: {
          'content-type': 'image/webp',
          'content-length': String(tsBytes.byteLength),
        },
      });
    });

    const res = await handleWorkerProxyRequest(
      new Request(workerUrl, { headers: { Origin: 'https://hikari-player-2.vercel.app' } }),
      env,
      undefined,
      { fetcher, edgeCache: createMemoryEdgeCache(), nowSeconds: () => 1_795_000_000 }
    );

    expect(capturedHeaders).not.toBeNull();
    expect(capturedHeaders!.get('referer')).toBe('https://www.anitube.biz/');
    expect(capturedHeaders!.has('origin')).toBe(false);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp2t');
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(tsBytes));
  });

  it('suporta reescrita recursiva até profundidade 3, retry 403 com fallback de Referer e sinaliza M3U8 expirável no Worker', async () => {
    const masterUrl = 'https://host-a.example.com/master.m3u8';
    const variantUrl = 'https://host-b.example.com/var/stream';
    const subVariantUrl = 'https://host-c.example.com/sub/index.m3u8';
    const leafVariantUrl = 'https://host-c2.example.com/leaf/index.m3u8';
    const segUrl = 'https://host-d.example.com/seg.ts?token=tmp123';
    const tooDeepUrl = 'https://host-e.example.com/deep.m3u8';

    const exp = 2_000_000_000;
    const nodeDepthSig = createProxyDepthSignature(variantUrl, exp, 1);
    const workerDepthSig = await createWorkerDepthSignature(variantUrl, exp, 1, TEST_SECRET);
    expect(workerDepthSig).toBe(nodeDepthSig);

    const seenReferersByUrl = new Map<string, Array<string | null>>();
    const fetcher = vi.fn(async (input: string, init?: CfRequestInit) => {
      const ref = new Headers(init?.headers).get('referer');
      const arr = seenReferersByUrl.get(input) ?? [];
      arr.push(ref);
      seenReferersByUrl.set(input, arr);

      if (input === masterUrl) {
        return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n${variantUrl}`, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      if (input === variantUrl) {
        return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500\n${subVariantUrl}`, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      if (input === subVariantUrl) {
        return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300\n${leafVariantUrl}`, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      if (input === leafVariantUrl) {
        return new Response(
          `#EXTM3U\n#EXTINF:5.0,\n${segUrl}\n#EXT-X-STREAM-INF:BANDWIDTH=100\n${tooDeepUrl}`,
          { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
        );
      }
      if (input === segUrl) {
        // Retorna 403 com Referer do host, sucesso sem Referer
        if (ref !== null) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x55]), {
          status: 200,
          headers: { 'content-type': 'video/mp2t' },
        });
      }
      return new Response('#EXTM3U\n#EXTINF:5.0,\nend.ts', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    });

    const masterSig = await createWorkerProxySignature(masterUrl, exp, TEST_SECRET);
    const res0 = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(masterUrl)}&exp=${exp}&sig=${masterSig}`
      ),
      env,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(res0.status).toBe(200);
    const body0 = await res0.text();
    const path1 = body0.split('\n').find((l) => l.includes(encodeURIComponent(variantUrl)))!.trim();

    const res1 = await handleWorkerProxyRequest(
      new Request(`https://hikari-media-proxy.workers.dev${path1}`),
      env,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(res1.status).toBe(200);
    const body1 = await res1.text();
    const path2 = body1.split('\n').find((l) => l.includes(encodeURIComponent(subVariantUrl)))!.trim();

    const res2 = await handleWorkerProxyRequest(
      new Request(`https://hikari-media-proxy.workers.dev${path2}`),
      env,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(res2.status).toBe(200);
    const body2 = await res2.text();
    const path3 = body2.split('\n').find((l) => l.includes(encodeURIComponent(leafVariantUrl)))!.trim();

    const res3 = await handleWorkerProxyRequest(
      new Request(`https://hikari-media-proxy.workers.dev${path3}`),
      env,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(res3.status).toBe(200);
    expect(res3.headers.get('x-hikari-source-expirable')).toBe('1');
    const body3 = await res3.text();

    const segPath = body3.split('\n').find((l) => l.includes(encodeURIComponent(segUrl)))!.trim();
    const resSeg = await handleWorkerProxyRequest(
      new Request(`https://hikari-media-proxy.workers.dev${segPath}`),
      env,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(resSeg.status).toBe(200);
    expect(resSeg.headers.get('cache-control')).not.toContain('immutable');
    expect(seenReferersByUrl.get(segUrl)).toEqual(['https://host-d.example.com/', null]);

    const deepPath = body3.split('\n').find((l) => l.includes(encodeURIComponent(tooDeepUrl)))!.trim();
    const resDeep = await handleWorkerProxyRequest(
      new Request(`https://hikari-media-proxy.workers.dev${deepPath}`),
      env,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(resDeep.status).toBe(502);
  });

  it('mantém interoperabilidade de rsig entre Node e Worker e rejeita Referer adulterado ou sem assinatura', async () => {
    const target = 'https://cdn-s01.mywallpaper-4k-image.net/stream/ep21/seg-001.webp';
    const exp = 2_000_000_000;
    const now = 1_795_000_000;
    const referer = 'https://api.anivideo.net/';

    const nodeRsig = createProxyRefererSignature(target, exp, referer);
    const workerRsig = await createWorkerRefererSignature(target, exp, referer, TEST_SECRET);
    expect(workerRsig).toBe(nodeRsig);

    expect(
      await verifyWorkerProxyReferer(target, String(exp), referer, nodeRsig, TEST_SECRET, now)
    ).toEqual({ valid: true, referer });

    // Adulterado / sem rsig / expirado / protocolo inválido
    expect(
      await verifyWorkerProxyReferer(target, String(exp), 'https://evil.example/', workerRsig, TEST_SECRET, now)
    ).toEqual({ valid: false, referer: null });
    expect(
      await verifyWorkerProxyReferer(target, String(exp), referer, null, TEST_SECRET, now)
    ).toEqual({ valid: false, referer: null });
    expect(
      await verifyWorkerProxyReferer(target, String(exp), referer, workerRsig, TEST_SECRET, exp + 10)
    ).toEqual({ valid: false, referer: null });

    const sig = await createWorkerProxySignature(target, exp, TEST_SECRET);
    const fetcher = vi.fn();
    const tamperedReq = new Request(
      `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(target)}&exp=${exp}&sig=${sig}&ref=${encodeURIComponent('https://evil.example/')}&rsig=${encodeURIComponent(workerRsig)}`
    );
    const resTampered = await handleWorkerProxyRequest(tamperedReq, env, undefined, {
      fetcher,
      edgeCache: null,
      nowSeconds: () => now,
    });
    expect(resTampered.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('propaga no Worker o Referer vencedor após fallback 403 para variante, segmentos, EXT-X-KEY e EXT-X-MAP e preserva comportamento padrão sem fallback', async () => {
    const masterUrl = 'https://cdn-s01.mywallpaper-4k-image.net/redirect/master.m3u8';
    const redirectedMasterUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/master.m3u8';
    const variantUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/720p/index.m3u8';
    const keyUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/720p/keys/enc.key';
    const mapUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/720p/init.mp4';
    const relSegUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/720p/seg-001.webp';
    const absSegUrl = 'https://cdn-backup.outrohost.net/chunks/seg-002.ts?tok=xyz';

    const workerEnv: WorkerEnv = {
      PLAYER_SESSION_SECRET: TEST_SECRET,
    };
    const seenReferersByUrl = new Map<string, Array<string | null>>();

    const fetcher = vi.fn(async (input: string, init?: CfRequestInit) => {
      const ref = new Headers(init?.headers).get('referer');
      const arr = seenReferersByUrl.get(input) ?? [];
      arr.push(ref);
      seenReferersByUrl.set(input, arr);

      if (ref !== 'https://api.anivideo.net/') {
        return new Response('Forbidden', { status: 403 });
      }

      if (input === masterUrl) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n720p/index.m3u8', {
          status: 302,
          headers: { location: redirectedMasterUrl },
        });
      }
      if (input === redirectedMasterUrl) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n720p/index.m3u8', {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      if (input === variantUrl) {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
            '#EXT-X-MAP:URI="init.mp4"',
            '#EXTINF:6.0,',
            'seg-001.webp',
            '#EXTINF:6.0,',
            absSegUrl,
            '#EXT-X-ENDLIST',
          ].join('\n'),
          {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }
        );
      }
      if (input === keyUrl || input === mapUrl) {
        return new Response(new Uint8Array([0x01, 0x02, 0x03]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      });
    });

    const exp = 2_000_000_000;
    const now = 1_795_000_000;
    const masterSig = await createWorkerProxySignature(masterUrl, exp, TEST_SECRET);
    const resMaster = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(masterUrl)}&exp=${exp}&sig=${masterSig}`
      ),
      workerEnv,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => now }
    );

    expect(resMaster.status).toBe(200);
    expect(seenReferersByUrl.get(masterUrl)).toEqual([
      'https://www.anitube.biz/',
      'https://api.anivideo.net/',
    ]);

    const masterBody = await resMaster.text();
    const variantPath = masterBody.split('\n').find((l) => l.includes(encodeURIComponent(variantUrl)))!.trim();
    const variantParsed = new URL(`https://hikari-media-proxy.workers.dev${variantPath}`);
    expect(variantParsed.searchParams.get('ref')).toBe('https://api.anivideo.net/');
    expect(variantParsed.searchParams.get('rsig')).toBeTruthy();

    const resVariant = await handleWorkerProxyRequest(new Request(variantParsed.toString()), workerEnv, undefined, {
      fetcher,
      edgeCache: null,
      nowSeconds: () => now,
    });
    expect(resVariant.status).toBe(200);
    expect(seenReferersByUrl.get(variantUrl)).toEqual(['https://api.anivideo.net/']);

    const variantBody = await resVariant.text();
    const childUrls = (variantBody.match(/\/api\/proxy\/stream\?[^\s"']+/g) ?? []).map(
      (p) => new URL(`https://hikari-media-proxy.workers.dev${p}`)
    );

    for (const target of [keyUrl, mapUrl, relSegUrl, absSegUrl]) {
      const child = childUrls.find((u) => u.searchParams.get('url') === target);
      expect(child, `URL filha ausente no Worker: ${target}`).toBeDefined();
      expect(child!.searchParams.get('ref')).toBe('https://api.anivideo.net/');
      expect(child!.searchParams.get('rsig')).toBeTruthy();

      const childRes = await handleWorkerProxyRequest(new Request(child!.toString()), workerEnv, undefined, {
        fetcher,
        edgeCache: null,
        nowSeconds: () => now,
      });
      expect(childRes.status).toBe(200);
      expect(seenReferersByUrl.get(target)).toEqual(['https://api.anivideo.net/']);
    }

    // Sem necessidade de fallback (200 de primeira): não adiciona ref/rsig
    const stdUrl = 'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8';
    const stdSig = await createWorkerProxySignature(stdUrl, exp, TEST_SECRET);
    const stdFetcher = vi.fn(async () =>
      new Response('#EXTM3U\n#EXTINF:6.0,\nseg-001.ts\n#EXT-X-ENDLIST', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      })
    );
    const stdRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(stdUrl)}&exp=${exp}&sig=${stdSig}`
      ),
      workerEnv,
      undefined,
      { fetcher: stdFetcher, edgeCache: null, nowSeconds: () => now }
    );
    expect(stdRes.status).toBe(200);
    const stdBody = await stdRes.text();
    const stdChild = new URL(
      `https://hikari-media-proxy.workers.dev${stdBody.split('\n').find((l) => l.includes('seg-001.ts'))!.trim()}`
    );
    expect(stdChild.searchParams.has('ref')).toBe(false);
    expect(stdChild.searchParams.has('rsig')).toBe(false);
  });

  it('mantém paridade no Worker: aprende Referer no edgeCache por host/ambiente com TTL 15m, isola Preview vs Production, invalida 403 e opera fail-open', async () => {
    expect(LEARNED_REFERER_TTL_SECONDS).toBe(15 * 60);
    const edgeCache = createMemoryEdgeCache();
    let nowSec = 1_795_000_000;
    const exp = 2_000_000_000;

    const previewEnv: WorkerEnv = {
      PLAYER_SESSION_SECRET: TEST_SECRET,
      ENVIRONMENT: 'preview',
    };
    const prodEnv: WorkerEnv = {
      PLAYER_SESSION_SECRET: TEST_SECRET,
      ENVIRONMENT: 'production',
    };

    const seg1 = 'https://cdn-s03.mywallpaper-4k-image.net/stream/ep10/seg-001.webp';
    const playlist2 = 'https://cdn-s03.mywallpaper-4k-image.net/stream/ep10/variant.m3u8';
    const segOtherHost = 'https://cdn-other.mywallpaper-4k-image.net/stream/ep10/seg-001.webp';
    const childUrl = 'https://edge-external.example.net/ep10/chunk.ts';

    // Mywallpaper no Worker também inclui coempregos.com.br e alinha regras com stream-proxy
    expect(resolveUpstreamRefererCandidates(new URL(seg1), previewEnv)).toEqual([
      'https://www.anitube.biz/',
      'https://api.anivideo.net/',
      'https://www.coempregos.com.br/',
      '',
      'https://cdn-s03.mywallpaper-4k-image.net/',
    ]);
    expect(
      resolveUpstreamReferer(new URL('https://hinatasoul.com/ep/1.m3u8'), previewEnv)
    ).toBe('https://www.coempregos.com.br/');

    const seenByUrl = new Map<string, Array<string | null>>();
    const pendingWaitUntil: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil(p) {
        pendingWaitUntil.push(p);
      },
    };

    let coempregosAllowed = true;
    const fetcher = vi.fn(async (input: string, init?: CfRequestInit) => {
      const ref = new Headers(init?.headers).get('referer');
      const arr = seenByUrl.get(input) ?? [];
      arr.push(ref);
      seenByUrl.set(input, arr);

      if (input === seg1 || input === playlist2) {
        if (coempregosAllowed && ref === 'https://www.coempregos.com.br/') {
          if (input === playlist2) {
            return new Response(`#EXTM3U\n#EXTINF:5.0,\n${childUrl}\n#EXT-X-ENDLIST`, {
              status: 200,
              headers: { 'content-type': 'application/vnd.apple.mpegurl' },
            });
          }
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: 200,
            headers: { 'content-type': 'image/webp' },
          });
        }
        if (!coempregosAllowed && ref === 'https://www.anitube.biz/') {
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x11]), {
            status: 200,
            headers: { 'content-type': 'image/webp' },
          });
        }
        return new Response('Forbidden', { status: 403 });
      }

      return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x20]), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      });
    });

    // 1. Primeira requisição em Preview descobre coempregos.com.br
    const sig1 = await createWorkerProxySignature(seg1, exp, TEST_SECRET);
    const r1 = await handleWorkerProxyRequest(
      new Request(
        `https://preview-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(seg1)}&exp=${exp}&sig=${sig1}`
      ),
      previewEnv,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => nowSec }
    );
    await Promise.all(pendingWaitUntil.splice(0));
    expect(r1.status).toBe(200);
    expect(seenByUrl.get(seg1)).toEqual([
      'https://www.anitube.biz/',
      'https://api.anivideo.net/',
      'https://www.coempregos.com.br/',
    ]);

    // 2. Segunda requisição no mesmo host em Preview reutiliza coempregos sem 403 prévio e propaga ref/rsig
    const sigPl2 = await createWorkerProxySignature(playlist2, exp, TEST_SECRET);
    const r2 = await handleWorkerProxyRequest(
      new Request(
        `https://preview-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(playlist2)}&exp=${exp}&sig=${sigPl2}`
      ),
      previewEnv,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => nowSec }
    );
    expect(r2.status).toBe(200);
    expect(seenByUrl.get(playlist2)).toEqual(['https://www.coempregos.com.br/']);
    const pl2Body = await r2.text();
    const childPath = pl2Body.split('\n').find((l) => l.includes(encodeURIComponent(childUrl)))!.trim();
    const parsedChild = new URL(`https://preview-proxy.workers.dev${childPath}`);
    expect(parsedChild.searchParams.get('ref')).toBe('https://www.coempregos.com.br/');
    expect(parsedChild.searchParams.get('rsig')).toBeTruthy();

    // 3. Outro host NÃO herda Referer aprendido
    const sigOther = await createWorkerProxySignature(segOtherHost, exp, TEST_SECRET);
    await handleWorkerProxyRequest(
      new Request(
        `https://preview-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segOtherHost)}&exp=${exp}&sig=${sigOther}`
      ),
      previewEnv,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => nowSec }
    );
    expect(seenByUrl.get(segOtherHost)).toEqual(['https://www.anitube.biz/']);

    // 4. Ambiente Production NÃO herda Referer aprendido no Preview para o mesmo host
    const segProdSameHost = 'https://cdn-s03.mywallpaper-4k-image.net/stream/ep10/seg-prod-check.webp';
    const sigProdSameHost = await createWorkerProxySignature(segProdSameHost, exp, TEST_SECRET);
    const prodFetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      const ref = new Headers(init?.headers).get('referer');
      const arr = seenByUrl.get(segProdSameHost) ?? [];
      arr.push(ref);
      seenByUrl.set(segProdSameHost, arr);
      return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x15]), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      });
    });
    const rProd = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segProdSameHost)}&exp=${exp}&sig=${sigProdSameHost}`
      ),
      prodEnv,
      ctx,
      { fetcher: prodFetcher, edgeCache, nowSeconds: () => nowSec }
    );
    expect(rProd.status).toBe(200);
    expect(seenByUrl.get(segProdSameHost)).toEqual(['https://www.anitube.biz/']);

    // 5. Após TTL expirar (15m + 1s), Preview volta à ordem padrão no mesmo host
    nowSec += LEARNED_REFERER_TTL_SECONDS + 1;
    const segAfterExpiry = 'https://cdn-s03.mywallpaper-4k-image.net/stream/ep10/seg-after-expiry.webp';
    const sigAfterExpiry = await createWorkerProxySignature(segAfterExpiry, exp, TEST_SECRET);
    coempregosAllowed = false;
    const expiryFetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      const ref = new Headers(init?.headers).get('referer');
      const arr = seenByUrl.get(segAfterExpiry) ?? [];
      arr.push(ref);
      seenByUrl.set(segAfterExpiry, arr);
      if (ref === 'https://www.anitube.biz/') {
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x16]), {
          status: 200,
          headers: { 'content-type': 'image/webp' },
        });
      }
      return new Response('Forbidden', { status: 403 });
    });
    const rExpired = await handleWorkerProxyRequest(
      new Request(
        `https://preview-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segAfterExpiry)}&exp=${exp}&sig=${sigAfterExpiry}`
      ),
      previewEnv,
      ctx,
      { fetcher: expiryFetcher, edgeCache, nowSeconds: () => nowSec }
    );
    await Promise.all(pendingWaitUntil.splice(0));
    expect(rExpired.status).toBe(200);
    expect(seenByUrl.get(segAfterExpiry)).toEqual(['https://www.anitube.biz/']);

    // 6. Store com erro em get/set/delete opera fail-open
    const brokenStore: WorkerLearnedRefererStore = {
      async get() {
        throw new Error('kv read failed');
      },
      async set() {
        throw new Error('kv write failed');
      },
      async delete() {
        throw new Error('kv delete failed');
      },
    };
    const rFailOpen = await handleWorkerProxyRequest(
      new Request(
        `https://preview-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(seg1)}&exp=${exp}&sig=${sig1}`
      ),
      previewEnv,
      ctx,
      { fetcher, edgeCache: null, learnedRefererStore: brokenStore, nowSeconds: () => nowSec }
    );
    expect(rFailOpen.status).toBe(200);
  });

  it('mantém paridade no Worker para detecção de tokens e interoperabilidade/rejeição de xsig', async () => {
    const target = 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/t/tsuihou-sareta/21v2.mp4/index.m3u8';
    const exp = 2_000_000_000;
    const now = 1_795_000_000;

    // Sem falsos positivos em /t/ e #t=, mas detecta tokens variados
    expect(hasExpirableHlsTokens(target)).toBe(false);
    expect(hasExpirableHlsTokens('https://cdn.example.com/index.m3u8#t=10')).toBe(false);
    expect(hasExpirableHlsTokens('https://cdn.example.com/index.m3u8?e=1795003600&t=1795003600&hmac=123')).toBe(true);
    expect(hasExpirableHlsTokens('https://cdn.example.com/token/abcd1234/index.m3u8')).toBe(true);

    const nodeXsig = createProxyExpirableSignature(target, exp);
    const workerXsig = await createWorkerExpirableSignature(target, exp, TEST_SECRET);
    expect(workerXsig).toBe(nodeXsig);

    expect(
      await verifyWorkerProxyExpirable(target, String(exp), '1', nodeXsig, TEST_SECRET, now)
    ).toEqual({ valid: true, expirable: true });
    expect(
      await verifyWorkerProxyExpirable(target, String(exp), '1', 'adulterada', TEST_SECRET, now)
    ).toEqual({ valid: false, expirable: false });
    expect(
      await verifyWorkerProxyExpirable(target, String(exp), '1', null, TEST_SECRET, now)
    ).toEqual({ valid: false, expirable: false });

    const sig = await createWorkerProxySignature(target, exp, TEST_SECRET);
    const fetcher = vi.fn();
    const tamperedReq = new Request(
      `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(target)}&exp=${exp}&sig=${sig}&ex=1&xsig=forjada`
    );
    const tamperedRes = await handleWorkerProxyRequest(tamperedReq, env, undefined, {
      fetcher,
      edgeCache: null,
      nowSeconds: () => now,
    });
    expect(tamperedRes.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('não armazena HLS expirável no edgeCache nem cf.cacheEverything, protege manifestos com tokens no corpo/redirect e respeita TTL/origem no Worker', async () => {
    const now = 1_795_000_000;
    const exp = 2_000_000_000;
    const edgeCache = createMemoryEdgeCache();
    const pending: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil(p) {
        pending.push(p);
      },
    };

    // 1. Manifesto assinado na URL: cf.cacheEverything=false, cacheTtl=0, no-store, não entra no edgeCache e propaga ex=1&xsig
    const signedManifestUrl = `https://cdn.signed.example.com/ep01/master.m3u8?token=tok123&expires=${now + 600}`;
    const signedSig = await createWorkerProxySignature(signedManifestUrl, exp, TEST_SECRET);
    const signedReqUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(signedManifestUrl)}&exp=${exp}&sig=${signedSig}`;
    const capturedCfList: Array<CfRequestInit['cf']> = [];

    const signedFetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      capturedCfList.push(init?.cf);
      return new Response(
        [
          '#EXTM3U',
          '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
          '#EXT-X-MAP:URI="init.mp4"',
          '#EXTINF:5.0,',
          'seg-001.ts',
        ].join('\n'),
        {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        }
      );
    });

    const signedRes1 = await handleWorkerProxyRequest(new Request(signedReqUrl), env, ctx, {
      fetcher: signedFetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));

    expect(signedRes1.status).toBe(200);
    expect(signedRes1.headers.get('cache-control')).toBe('no-store');
    expect(signedRes1.headers.get('cdn-cache-control')).toBe('no-store');
    expect(signedRes1.headers.get('x-hikari-source-expirable')).toBe('1');
    expect(capturedCfList[0]).toEqual({ cacheEverything: false, cacheTtl: 0 });

    const signedRes2 = await handleWorkerProxyRequest(new Request(signedReqUrl), env, ctx, {
      fetcher: signedFetcher,
      edgeCache,
      nowSeconds: () => now + 2,
    });
    expect(signedRes2.status).toBe(200);
    // Nunca sofreu HIT do edgeCache -> chamou origem nas 2 requisições
    expect(signedFetcher).toHaveBeenCalledTimes(2);

    const signedBody = await signedRes1.text();
    const childLinks = (signedBody.match(/\/api\/proxy\/stream\?[^\s"']+/g) ?? []).map(
      (p) => new URL(`https://hikari-media-proxy.workers.dev${p}`)
    );
    expect(childLinks).toHaveLength(3);
    for (const c of childLinks) {
      expect(c.searchParams.get('ex')).toBe('1');
      expect(c.searchParams.get('xsig')).toBeTruthy();
    }

    // 2. Manifesto SEM token na URL principal, COM tokens no corpo: não armazena no edgeCache e retorna no-store + ex=1
    const cleanBodyTokenUrl = 'https://cdn.clean.example.com/hls/body-tokens/master.m3u8';
    const cleanBodySig = await createWorkerProxySignature(cleanBodyTokenUrl, exp, TEST_SECRET);
    const cleanBodyReq = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(cleanBodyTokenUrl)}&exp=${exp}&sig=${cleanBodySig}`;
    const bodyTokenFetcher = vi.fn(async () =>
      new Response('#EXTM3U\n#EXTINF:5.0,\nseg-1.ts?sig=inner99\n#EXTINF:5.0,\nseg-2.ts', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      })
    );
    const rBodyToken1 = await handleWorkerProxyRequest(new Request(cleanBodyReq), env, ctx, {
      fetcher: bodyTokenFetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));
    expect(rBodyToken1.headers.get('cache-control')).toBe('no-store');
    expect(rBodyToken1.headers.get('x-hikari-source-expirable')).toBe('1');

    // Repetição prova que não foi salvo no edgeCache
    await handleWorkerProxyRequest(new Request(cleanBodyReq), env, ctx, {
      fetcher: bodyTokenFetcher,
      edgeCache,
      nowSeconds: () => now + 1,
    });
    expect(bodyTokenFetcher).toHaveBeenCalledTimes(2);

    // 3. Manifesto SEM token na URL principal, redirecionando para URL assinada: também não entra no edgeCache
    const cleanRedirectUrl = 'https://cdn.clean.example.com/hls/redir/master.m3u8';
    const cleanRedirectSig = await createWorkerProxySignature(cleanRedirectUrl, exp, TEST_SECRET);
    const cleanRedirectReq = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(cleanRedirectUrl)}&exp=${exp}&sig=${cleanRedirectSig}`;
    const redirectFetcher = vi.fn(async (input: string) => {
      if (input === cleanRedirectUrl) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://edge.clean.example.com/hls/master.m3u8?X-Amz-Expires=120&X-Amz-Signature=abc',
          },
        });
      }
      return new Response('#EXTM3U\n#EXTINF:5.0,\nseg-clean.ts\n#EXT-X-ENDLIST', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    });
    const rRedir1 = await handleWorkerProxyRequest(new Request(cleanRedirectReq), env, ctx, {
      fetcher: redirectFetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));
    expect(rRedir1.headers.get('cache-control')).toBe('no-store');
    expect(rRedir1.headers.get('x-hikari-source-expirable')).toBe('1');
    const rRedirText = await rRedir1.text();
    const rRedirChild = new URL(
      `https://hikari-media-proxy.workers.dev${rRedirText.split('\n').find((l) => l.includes('seg-clean.ts'))!.trim()}`
    );
    expect(rRedirChild.searchParams.get('ex')).toBe('1');
    expect(rRedirChild.searchParams.get('xsig')).toBeTruthy();

    await handleWorkerProxyRequest(new Request(cleanRedirectReq), env, ctx, {
      fetcher: redirectFetcher,
      edgeCache,
      nowSeconds: () => now + 1,
    });
    expect(redirectFetcher).toHaveBeenCalledTimes(4); // 2 hops x 2 requests (sem HIT no edgeCache)

    // 4. Segmento derivado com TTL curto vs opaco e respeito ao Cache-Control da origem
    const segTtlUrl = `https://cdn.signed.example.com/ep01/seg-ttl.ts?token=abc&expires=${now + 20}`;
    const segTtlSig = await createWorkerProxySignature(segTtlUrl, exp, TEST_SECRET);
    const segTtlRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segTtlUrl)}&exp=${exp}&sig=${segTtlSig}`
      ),
      env,
      ctx,
      {
        edgeCache,
        nowSeconds: () => now,
        fetcher: async () =>
          new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: 200,
            headers: { 'content-type': 'video/mp2t' },
          }),
      }
    );
    expect(segTtlRes.headers.get('cache-control')).toBe('private, max-age=15, must-revalidate');
    expect(segTtlRes.headers.get('cdn-cache-control')).toBe('no-store');

    const segChildInherited = childLinks.find((c) => c.searchParams.get('url')?.endsWith('/seg-001.ts'))!;
    const segOpaqueRes = await handleWorkerProxyRequest(new Request(segChildInherited.toString()), env, ctx, {
      edgeCache,
      nowSeconds: () => now,
      fetcher: async () =>
        new Response(new Uint8Array([0x47, 0x40, 0x00, 0x11]), {
          status: 200,
          headers: { 'content-type': 'video/mp2t' },
        }),
    });
    expect(segOpaqueRes.headers.get('cache-control')).toBe('no-store');

    // Origem pública com Cache-Control: no-store não é cacheada no edgeCache nem ganha immutable
    const publicNoStoreUrl = 'https://cdn-sv01.maximaimg.online/stream/b/ep01/seg-nostore.ts';
    const publicNoStoreSig = await createWorkerProxySignature(publicNoStoreUrl, exp, TEST_SECRET);
    const publicNoStoreReq = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(publicNoStoreUrl)}&exp=${exp}&sig=${publicNoStoreSig}`;
    const originNoStoreFetcher = vi.fn(async () =>
      new Response(new Uint8Array([0x47, 0x40, 0x00, 0x12]), {
        status: 200,
        headers: {
          'content-type': 'video/mp2t',
          'cache-control': 'no-store',
        },
      })
    );
    const pubNs1 = await handleWorkerProxyRequest(new Request(publicNoStoreReq), env, ctx, {
      fetcher: originNoStoreFetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));
    expect(pubNs1.headers.get('cache-control')).toBe('no-store');
    await handleWorkerProxyRequest(new Request(publicNoStoreReq), env, ctx, {
      fetcher: originNoStoreFetcher,
      edgeCache,
      nowSeconds: () => now + 1,
    });
    expect(originNoStoreFetcher).toHaveBeenCalledTimes(2);

    // 5. Falha na detecção de tokens opera fail-safe sem quebrar reprodução
    const failSafeUrl = 'https://cdn.clean.example.com/hls/failsafe/seg.ts';
    const failSafeSig = await createWorkerProxySignature(failSafeUrl, exp, TEST_SECRET);
    const failSafeRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(failSafeUrl)}&exp=${exp}&sig=${failSafeSig}`
      ),
      env,
      ctx,
      {
        edgeCache,
        nowSeconds: () => now,
        detectExpirableTokens: () => {
          throw new Error('boom');
        },
        fetcher: async () =>
          new Response(new Uint8Array([0x47, 0x40, 0x00, 0x13]), {
            status: 200,
            headers: { 'content-type': 'video/mp2t' },
          }),
      }
    );
    expect(failSafeRes.status).toBe(200);
    expect(failSafeRes.headers.get('cache-control')).toBe('no-store');
    expect(failSafeRes.headers.get('x-hikari-source-expirable')).toBe('1');
  });

  it('protege URLs R2 (com ou sem X-Amz-*) contra cache imutável e edgeCache no Worker sem afetar MP4 público ou Vercel Blob', async () => {
    const now = 1_795_000_000;
    const exp = 2_000_000_000;
    const edgeCache = createMemoryEdgeCache();
    const pending: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil(p) {
        pending.push(p);
      },
    };
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    // 1. R2 sem assinatura -> no-store, cf.cacheEverything=false e nunca entra no edgeCache
    const unsignedR2 =
      'https://173fe263eae04670ecfcebf237fd6480.r2.cloudflarestorage.com/z333/229033.mp4';
    const unsignedSig = await createWorkerProxySignature(unsignedR2, exp, TEST_SECRET);
    const unsignedReqUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(unsignedR2)}&exp=${exp}&sig=${unsignedSig}`;
    const unsignedCfList: Array<CfRequestInit['cf']> = [];
    const unsignedFetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      unsignedCfList.push(init?.cf);
      return new Response(mp4Bytes, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'cache-control': 'public, max-age=31536000',
        },
      });
    });

    const rUnsigned1 = await handleWorkerProxyRequest(new Request(unsignedReqUrl), env, ctx, {
      fetcher: unsignedFetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));
    expect(rUnsigned1.status).toBe(200);
    expect(rUnsigned1.headers.get('cache-control')).toBe('no-store');
    expect(rUnsigned1.headers.get('cdn-cache-control')).toBe('no-store');
    expect(rUnsigned1.headers.get('cache-control')).not.toContain('immutable');
    expect(rUnsigned1.headers.get('x-hikari-source-expirable')).toBe('1');
    expect(unsignedCfList[0]).toEqual({ cacheEverything: false, cacheTtl: 0 });

    await handleWorkerProxyRequest(new Request(unsignedReqUrl), env, ctx, {
      fetcher: unsignedFetcher,
      edgeCache,
      nowSeconds: () => now + 2,
    });
    expect(unsignedFetcher).toHaveBeenCalledTimes(2);

    // 2. R2 com X-Amz-* -> nunca immutable nem public, nunca entra no edgeCache e respeita cabeçalho restritivo
    const signedR2 =
      'https://173fe263eae04670ecfcebf237fd6480.r2.cloudflarestorage.com/z333/229033.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20261125T180000Z&X-Amz-Expires=7200&X-Amz-Signature=deadbeef';
    const signedSig = await createWorkerProxySignature(signedR2, exp, TEST_SECRET);
    const signedReqUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(signedR2)}&exp=${exp}&sig=${signedSig}`;
    const signedCfList: Array<CfRequestInit['cf']> = [];
    const signedFetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
      signedCfList.push(init?.cf);
      return new Response(mp4Bytes, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    });

    const rSigned = await handleWorkerProxyRequest(new Request(signedReqUrl), env, ctx, {
      fetcher: signedFetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));
    expect(rSigned.status).toBe(200);
    expect(rSigned.headers.get('cache-control')).toBe('private, max-age=30, must-revalidate');
    expect(rSigned.headers.get('cdn-cache-control')).toBe('no-store');
    expect(rSigned.headers.get('cache-control')).not.toContain('immutable');
    expect(rSigned.headers.get('x-hikari-source-expirable')).toBe('1');
    expect(signedCfList[0]).toEqual({ cacheEverything: false, cacheTtl: 0 });

    const rSignedRestrictive = await handleWorkerProxyRequest(new Request(signedReqUrl), env, ctx, {
      fetcher: async () =>
        new Response(mp4Bytes, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'cache-control': 'private',
          },
        }),
      edgeCache,
      nowSeconds: () => now,
    });
    expect(rSignedRestrictive.headers.get('cache-control')).toBe('no-store');
    expect(rSignedRestrictive.headers.get('cdn-cache-control')).toBe('no-store');

    // 3. MP4 público comum e MP4 permanente do Vercel Blob mantêm cache imutável existente no Worker
    for (const permanentMp4 of [
      'https://cdn.example.com/anime/ep01.mp4',
      'https://abc123.public.blob.vercel-storage.com/mirrors/anime/ep01.mp4',
    ]) {
      const permSig = await createWorkerProxySignature(permanentMp4, exp, TEST_SECRET);
      const permReqUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(permanentMp4)}&exp=${exp}&sig=${permSig}`;
      const permCfList: Array<CfRequestInit['cf']> = [];
      const permFetcher = vi.fn(async (_input: string, init?: CfRequestInit) => {
        permCfList.push(init?.cf);
        return new Response(mp4Bytes, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      });

      const rPerm1 = await handleWorkerProxyRequest(new Request(permReqUrl), env, ctx, {
        fetcher: permFetcher,
        edgeCache,
        nowSeconds: () => now,
      });
      await Promise.all(pending.splice(0));
      expect(rPerm1.status).toBe(200);
      expect(rPerm1.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(rPerm1.headers.get('cdn-cache-control')).toBe('public, max-age=31536000, immutable');
      expect(rPerm1.headers.get('x-hikari-source-expirable')).toBeNull();
      expect(permCfList[0]).toEqual({ cacheEverything: true, cacheTtl: 31536000 });

      const rPerm2 = await handleWorkerProxyRequest(new Request(permReqUrl), env, ctx, {
        fetcher: permFetcher,
        edgeCache,
        nowSeconds: () => now + 5,
      });
      expect(rPerm2.headers.get('cf-cache-status')).toBe('HIT');
      expect(permFetcher).toHaveBeenCalledTimes(1);
    }
  });

  it('protege URLs Google Video (/videoplayback) acima de 2.048 chars contra cache e edgeCache no Worker preservando query params e Range', async () => {
    const now = 1_800_000_000;
    const exp = 2_000_000_000;
    const edgeCache = createMemoryEdgeCache();
    const pending: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil(p) {
        pending.push(p);
      },
    };
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    // Anti-spoofing no Worker e detecção de expire=/lsig= sem falsos positivos
    expect(isGoogleVideoHost('rr4---sn-example.googlevideo.com')).toBe(true);
    expect(isGoogleVideoHost('googlevideo.com.exemplo.com')).toBe(false);
    expect(
      isGoogleVideoUrl('https://googlevideo.com.exemplo.com/videoplayback?mime=video%2Fmp4')
    ).toBe(false);
    expect(
      hasExpirableHlsTokens('https://cdn.example.com/v.mp4?id=1&ip=198.51.100.1&itag=18&ei=abc')
    ).toBe(false);
    expect(
      hasExpirableHlsTokens('https://cdn.example.com/v.mp4?expire=1900000000&lsig=FAKE_LSIG')
    ).toBe(true);

    const googleVideoUrl = `https://rr4---sn-example-003.googlevideo.com/videoplayback?expire=${now + 7200}&ei=fake_ei&ip=198.51.100.1&id=o-FAKEID789&itag=18&source=blogger&mime=video%2Fmp4&sparams=expire%2Cei%2Cip%2Cid%2Citag%2Csource%2Cmime&sig=FAKE_SIG_${'B'.repeat(2400)}&lsig=FAKE_LSIG_777`;
    expect(googleVideoUrl.length).toBeGreaterThan(2048);
    expect(googleVideoUrl.length).toBeLessThan(8192);

    const sig = await createWorkerProxySignature(googleVideoUrl, exp, TEST_SECRET);
    const xsig = await createWorkerExpirableSignature(googleVideoUrl, exp, TEST_SECRET);
    const workerReqUrl = `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(googleVideoUrl)}&exp=${exp}&sig=${sig}&ex=1&xsig=${xsig}`;

    const capturedUrls: string[] = [];
    const capturedCfList: Array<CfRequestInit['cf']> = [];
    const capturedRanges: Array<string | null> = [];

    const fetcher = vi.fn(async (input: string, init?: CfRequestInit) => {
      capturedUrls.push(input);
      capturedCfList.push(init?.cf);
      const range = new Headers(init?.headers).get('range');
      capturedRanges.push(range);
      if (range) {
        return new Response(mp4Bytes, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(mp4Bytes.byteLength),
            'content-range': 'bytes 0-7/1024',
            'accept-ranges': 'bytes',
          },
        });
      }
      return new Response(mp4Bytes, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'cache-control': 'public, max-age=31536000',
        },
      });
    });

    // GET completo -> não entra no edgeCache, cf.cacheEverything=false e Cache-Control: no-store
    const res1 = await handleWorkerProxyRequest(new Request(workerReqUrl), env, ctx, {
      fetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));

    expect(res1.status).toBe(200);
    expect(capturedUrls[0]).toBe(googleVideoUrl);
    expect(res1.headers.get('cache-control')).toBe('no-store');
    expect(res1.headers.get('cdn-cache-control')).toBe('no-store');
    expect(res1.headers.get('cache-control')).not.toContain('immutable');
    expect(res1.headers.get('x-hikari-source-expirable')).toBe('1');
    expect(capturedCfList[0]).toEqual({ cacheEverything: false, cacheTtl: 0 });

    // Segunda requisição GET confirma que nunca houve HIT no edgeCache
    const res2 = await handleWorkerProxyRequest(new Request(workerReqUrl), env, ctx, {
      fetcher,
      edgeCache,
      nowSeconds: () => now + 5,
    });
    expect(res2.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Requisição com Range -> preserva query params, Range e responde 206 com no-store
    const resRange = await handleWorkerProxyRequest(
      new Request(workerReqUrl, { headers: { Range: 'bytes=0-7' } }),
      env,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => now + 10 }
    );
    expect(resRange.status).toBe(206);
    expect(capturedRanges[2]).toBe('bytes=0-7');
    expect(capturedUrls[2]).toBe(googleVideoUrl);
    expect(resRange.headers.get('content-range')).toBe('bytes 0-7/1024');
    expect(resRange.headers.get('cache-control')).toBe('no-store');
    expect(resRange.headers.get('cdn-cache-control')).toBe('no-store');
    expect(resRange.headers.get('x-hikari-source-expirable')).toBe('1');
  });
});

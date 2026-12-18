import { describe, expect, it, vi } from 'vitest';
import {
  buildSignedProxyPath,
  MAX_HLS_REWRITE_DEPTH,
  rewriteM3u8Playlist,
} from '@/lib/proxy-signing';
import { isTrustedMediaHost } from '@/lib/ssrf';
import {
  ANIDRIVE_ORIGIN,
  ANIDRIVE_REFERER,
  BROWSER_UA,
  getUpstreamHeaders,
  handleProxyStreamRequest,
  isAnidriveHost,
  resolveUpstreamReferer,
} from '@/lib/stream-proxy';
import {
  createWorkerProxySignature,
  handleWorkerProxyRequest,
  type WorkerEnv,
} from '../worker/src/index';

const TEST_SECRET = 'hikari-anidrive-test-secret-key-2026';
process.env.PLAYER_SESSION_SECRET = TEST_SECRET;

const WORKER_ENV: WorkerEnv = {
  PLAYER_SESSION_SECRET: TEST_SECRET,
};

const EXAMPLE_ANIDRIVE_URL_720 =
  'https://static.anidrive.click/hls/hyouken-no-majutsushi-ga-sekai-wo-suberu-ii-dublado/08/048202cbca2cb60d640133a8a2a1ce39-720-5dbb7d58aa633009bfd2affd1b86ffaea832394522f2cd279ced76a439a22878.m3u8';
const EXAMPLE_ANIDRIVE_URL_1080 =
  'https://static.anidrive.click/hls/hyouken-no-majutsushi-ga-sekai-wo-suberu-ii-dublado/08/048202cbca2cb60d640133a8a2a1ce39-1080-5dbb7d58aa633009bfd2affd1b86ffaea832394522f2cd279ced76a439a22878.m3u8';

const WAF_HTML_403 = `<!DOCTYPE html>
<html lang="en-US">
<head><title>Attention Required! | Cloudflare</title></head>
<body>
  <h1>Sorry, you have been blocked</h1>
  <p>You are unable to access anidrive.click</p>
</body>
</html>`;

describe('Anidrive HLS proxy support (static.anidrive.click)', () => {
  it('1. inclui anidrive.click e static.anidrive.click explicitamente em TRUSTED_MEDIA_HOSTS', () => {
    expect(isTrustedMediaHost('anidrive.click')).toBe(true);
    expect(isTrustedMediaHost('static.anidrive.click')).toBe(true);
    expect(isAnidriveHost('static.anidrive.click')).toBe(true);
    expect(isAnidriveHost('anidrive.click')).toBe(true);
    expect(isAnidriveHost('other-cdn.example.com')).toBe(false);
  });

  it('2. envia Referer = URL completa do manifest e Origin = https://anidrive.click sem afetar outros hosts', () => {
    const req = new Request('http://localhost/api/proxy/stream');
    const anidriveUrl = new URL(EXAMPLE_ANIDRIVE_URL_720);
    expect(resolveUpstreamReferer(anidriveUrl)).toBe(EXAMPLE_ANIDRIVE_URL_720);

    const anidriveHeaders = getUpstreamHeaders(anidriveUrl, req);
    expect(anidriveHeaders['Referer']).toBe(EXAMPLE_ANIDRIVE_URL_720);
    expect(anidriveHeaders['Origin']).toBe(ANIDRIVE_ORIGIN);
    expect(anidriveHeaders['User-Agent']).toBe(BROWSER_UA);

    // Outros hosts continuam exatamente com o comportamento anterior
    const maximaUrl = new URL('https://cdn-sv01.maximaimg.online/stream/b/ep01/index.m3u8');
    const maximaHeaders = getUpstreamHeaders(maximaUrl, req);
    expect(maximaHeaders['Referer']).toBe('https://www.anitube.biz/');
    expect(maximaHeaders['Origin']).toBeUndefined();

    const genericUrl = new URL('https://cdn.example.com/hls/ep01/master.m3u8');
    const genericHeaders = getUpstreamHeaders(genericUrl, req);
    expect(genericHeaders['Referer']).toBe('https://cdn.example.com/');
    expect(genericHeaders['Origin']).toBeUndefined();
  });

  it('3. reescreve manifest preservando tags #EXT-X-*, #EXT-X-KEY, #EXT-X-MAP, query strings, CORS e cache curto; segmentos preservam Range 206', async () => {
    const manifestBody = [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key?kid=1"',
      '#EXT-X-MAP:URI="720/init.mp4?v=2"',
      '#EXTINF:6.000,',
      '720/seg-0001.ts?part=1',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const seenManifestHeaders: Record<string, string>[] = [];
    const seenSegHeaders: Record<string, string>[] = [];

    const mockFetch = vi.fn(async (url: string, init?: RequestInit & { headers?: Record<string, string> }) => {
      const headers = init?.headers ?? {};
      if (url === EXAMPLE_ANIDRIVE_URL_1080) {
        seenManifestHeaders.push({ ...headers });
        // Mesmo que origem devolva text/html para #EXTM3U, proxy deve forçar application/vnd.apple.mpegurl
        return {
          finalUrl: url,
          response: new Response(manifestBody, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        };
      }
      if (url.includes('720/seg-0001.ts?part=1')) {
        seenSegHeaders.push({ ...headers });
        const slice = new Uint8Array([0x47, 0x40, 0x00, 0x10]);
        return {
          finalUrl: url,
          response: new Response(slice, {
            status: 206,
            headers: {
              'content-type': 'video/mp2t',
              'content-range': 'bytes 0-3/1024',
              'content-length': '4',
              'accept-ranges': 'bytes',
            },
          }),
        };
      }
      return {
        finalUrl: url,
        response: new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
      };
    });

    const res = await handleProxyStreamRequest(
      new Request(`http://localhost${buildSignedProxyPath(EXAMPLE_ANIDRIVE_URL_1080)}`),
      { fetchWithRedirects: mockFetch }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/vnd.apple.mpegurl');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toContain('max-age=5');

    expect(seenManifestHeaders[0]['Referer']).toBe(EXAMPLE_ANIDRIVE_URL_1080);
    expect(seenManifestHeaders[0]['Origin']).toBe(ANIDRIVE_ORIGIN);

    const rewritten = await res.text();
    const lines = rewritten.split('\n');
    expect(lines[0]).toBe('#EXTM3U');
    expect(lines[1]).toBe('#EXT-X-VERSION:6');
    expect(lines[2]).toBe('#EXT-X-TARGETDURATION:6');
    expect(lines[3]).toContain('#EXT-X-KEY:METHOD=AES-128,URI="/api/proxy/stream?');
    expect(lines[3]).toContain(
      encodeURIComponent(
        'https://static.anidrive.click/hls/hyouken-no-majutsushi-ga-sekai-wo-suberu-ii-dublado/08/keys/enc.key?kid=1'
      )
    );
    expect(lines[4]).toContain('#EXT-X-MAP:URI="/api/proxy/stream?');
    expect(lines[4]).toContain(
      encodeURIComponent(
        'https://static.anidrive.click/hls/hyouken-no-majutsushi-ga-sekai-wo-suberu-ii-dublado/08/720/init.mp4?v=2'
      )
    );
    expect(lines[5]).toBe('#EXTINF:6.000,');
    expect(lines[6]).toContain('/api/proxy/stream?');
    expect(lines[6]).toContain(
      encodeURIComponent(
        'https://static.anidrive.click/hls/hyouken-no-majutsushi-ga-sekai-wo-suberu-ii-dublado/08/720/seg-0001.ts?part=1'
      )
    );
    expect(lines[7]).toBe('#EXT-X-ENDLIST');

    // Requisição de segmento com Range deve devolver 206, Content-Range, CORS e propagar Referer/Origin
    const segRes = await handleProxyStreamRequest(
      new Request(`http://localhost${lines[6].trim()}`, {
        headers: { Range: 'bytes=0-3' },
      }),
      { fetchWithRedirects: mockFetch }
    );
    expect(segRes.status).toBe(206);
    expect(segRes.headers.get('content-range')).toBe('bytes 0-3/1024');
    expect(segRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(segRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(seenSegHeaders[0]['Range']).toBe('bytes=0-3');
    expect(seenSegHeaders[0]['Referer']).toBe(EXAMPLE_ANIDRIVE_URL_1080);
    expect(seenSegHeaders[0]['Origin']).toBe(ANIDRIVE_ORIGIN);
  });

  it('4. executa a escada de 5 tentativas no 403 em ordem (Node e Worker) parando no primeiro 2xx', async () => {
    const observedNodeAttempts: Array<{
      referer: string | null;
      origin: string | null;
      ua: string | null;
    }> = [];

    const customUa = 'CustomPlayer/1.0';
    const signedCustomUa = buildSignedProxyPath(
      EXAMPLE_ANIDRIVE_URL_720,
      undefined,
      undefined,
      0,
      undefined,
      false,
      undefined,
      customUa
    );

    const mockFetchNode = vi.fn(async (url: string, init?: RequestInit & { headers?: Record<string, string> }) => {
      const h = init?.headers ?? {};
      observedNodeAttempts.push({
        referer: h['Referer'] ?? null,
        origin: h['Origin'] ?? null,
        ua: h['User-Agent'] ?? null,
      });
      if (observedNodeAttempts.length < 5) {
        return { finalUrl: url, response: new Response('Forbidden', { status: 403 }) };
      }
      return {
        finalUrl: url,
        response: new Response('#EXTM3U\n#EXTINF:5.0,\n720/seg-0001.ts\n#EXT-X-ENDLIST', {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        }),
      };
    });

    const nodeRes = await handleProxyStreamRequest(new Request(`http://localhost${signedCustomUa}`), {
      fetchWithRedirects: mockFetchNode,
    });
    expect(nodeRes.status).toBe(200);
    expect(observedNodeAttempts).toEqual([
      { referer: EXAMPLE_ANIDRIVE_URL_720, origin: ANIDRIVE_ORIGIN, ua: customUa },
      { referer: ANIDRIVE_REFERER, origin: ANIDRIVE_ORIGIN, ua: customUa },
      { referer: ANIDRIVE_REFERER, origin: null, ua: customUa },
      { referer: null, origin: null, ua: customUa },
      { referer: null, origin: null, ua: BROWSER_UA },
    ]);

    // Mesmo comportamento no Worker (sem UA customizado -> 4 passos sem repetir BROWSER_UA)
    const observedWorkerAttempts: Array<{
      referer: string | null;
      origin: string | null;
      ua: string | null;
    }> = [];
    const exp = 2_000_000_000;
    const sig = await createWorkerProxySignature(EXAMPLE_ANIDRIVE_URL_720, exp, TEST_SECRET);
    const workerFetcher = vi.fn(async (_input: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      observedWorkerAttempts.push({
        referer: h.get('referer'),
        origin: h.get('origin'),
        ua: h.get('user-agent'),
      });
      if (observedWorkerAttempts.length < 3) {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response('#EXTM3U\n#EXTINF:5.0,\n720/seg-0001.ts\n#EXT-X-ENDLIST', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      });
    });

    const workerRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(EXAMPLE_ANIDRIVE_URL_720)}&exp=${exp}&sig=${sig}`
      ),
      WORKER_ENV,
      undefined,
      { fetcher: workerFetcher, edgeCache: null, nowSeconds: () => 1_795_000_000 }
    );
    expect(workerRes.status).toBe(200);
    expect(observedWorkerAttempts).toEqual([
      { referer: EXAMPLE_ANIDRIVE_URL_720, origin: ANIDRIVE_ORIGIN, ua: BROWSER_UA },
      { referer: ANIDRIVE_REFERER, origin: ANIDRIVE_ORIGIN, ua: BROWSER_UA },
      { referer: ANIDRIVE_REFERER, origin: null, ua: BROWSER_UA },
    ]);
  });

  it('5. classifica 403 WAF do Cloudflare com JSON waf_blocked + Cache-Control: no-store (Node e Worker) e rejeita HTML/texto não-#EXTM3U', async () => {
    const mockWafNode = vi.fn(async (url: string) => ({
      finalUrl: url,
      response: new Response(WAF_HTML_403, {
        status: 403,
        headers: { 'content-type': 'text/html; charset=UTF-8' },
      }),
    }));

    const wafNodeRes = await handleProxyStreamRequest(
      new Request(`http://localhost${buildSignedProxyPath(EXAMPLE_ANIDRIVE_URL_720)}`),
      { fetchWithRedirects: mockWafNode }
    );
    expect(wafNodeRes.status).toBe(403);
    expect(wafNodeRes.headers.get('cache-control')).toBe('no-store');
    expect(wafNodeRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(wafNodeRes.headers.get('content-type')).toContain('application/json');
    expect(await wafNodeRes.json()).toEqual({ error: 'waf_blocked', upstreamStatus: 403 });

    const exp = 2_000_000_000;
    const sig = await createWorkerProxySignature(EXAMPLE_ANIDRIVE_URL_720, exp, TEST_SECRET);
    const wafWorkerRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(EXAMPLE_ANIDRIVE_URL_720)}&exp=${exp}&sig=${sig}`
      ),
      WORKER_ENV,
      undefined,
      {
        fetcher: vi.fn(async () =>
          new Response(WAF_HTML_403, {
            status: 403,
            headers: { 'content-type': 'text/html; charset=UTF-8' },
          })
        ),
        edgeCache: null,
        nowSeconds: () => 1_795_000_000,
      }
    );
    expect(wafWorkerRes.status).toBe(403);
    expect(wafWorkerRes.headers.get('cache-control')).toBe('no-store');
    expect(wafWorkerRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(await wafWorkerRes.json()).toEqual({ error: 'waf_blocked', upstreamStatus: 403 });

    // 200 com texto inválido / HTML num .m3u8 não pode ser servido ao player
    const badTextRes = await handleProxyStreamRequest(
      new Request(`http://localhost${buildSignedProxyPath(EXAMPLE_ANIDRIVE_URL_720)}`),
      {
        fetchWithRedirects: vi.fn(async (url: string) => ({
          finalUrl: url,
          response: new Response('not a playlist', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        })),
      }
    );
    expect(badTextRes.status).toBe(502);
    expect(badTextRes.headers.get('cache-control')).toBe('no-store');
  });

  it('6. mantém MAX_HLS_REWRITE_DEPTH === 3 e evita laço infinito quando variante aponta para o próprio manifest', () => {
    expect(MAX_HLS_REWRITE_DEPTH).toBe(3);
    const selfUrl = 'https://static.anidrive.click/hls/anime/01/master.m3u8';
    const playlist = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
      'master.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=500000',
      '480/index.m3u8',
    ].join('\n');

    const rewritten = rewriteM3u8Playlist(playlist, selfUrl, (resolved) => `/api/proxy/stream?url=${encodeURIComponent(resolved)}`);
    const lines = rewritten.split('\n');
    // Self-referencing loop URI não é re-proxiada em recursão
    expect(lines[2]).toBe(selfUrl);
    // Variante válida é proxiada normalmente
    expect(lines[4]).toBe(`/api/proxy/stream?url=${encodeURIComponent('https://static.anidrive.click/hls/anime/01/480/index.m3u8')}`);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeEpisodeInput } from '@/lib/db';
import {
  buildSignedProxyPath,
  createProxyOriginSignature,
  createProxyRefererSignature,
  createProxyUserAgentSignature,
  verifyProxyOrigin,
  verifyProxyUserAgent,
} from '@/lib/proxy-signing';
import { buildPublicEpisodeResult, resolveProxyPlayUrl } from '@/lib/server-fns';
import { diagnoseVideoSource } from '@/lib/source-diagnostics';
import {
  BROWSER_UA,
  clearLearnedRefererCache,
  handleProxyStreamRequest,
} from '@/lib/stream-proxy';
import type { PlayerEpisode } from '@/lib/types';
import {
  detectSourceKind,
  normalizeVideoSource,
  parseSourceUrlWithPipes,
  validateVideoSourceUrl,
} from '@/lib/video-sources';
import {
  type CfRequestInit,
  clearWorkerLearnedRefererCache,
  createWorkerOriginSignature,
  createWorkerProxySignature,
  createWorkerUserAgentSignature,
  handleWorkerProxyRequest,
  verifyWorkerProxyOrigin,
  verifyWorkerProxyUserAgent,
  type WorkerEnv,
  type WorkerExecutionContext,
} from '../worker/src/index';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';
const ANIMESDIGITAL_REFERER = 'https://animesdigital.org/';
const ANIMESDIGITAL_ORIGIN = 'https://animesdigital.org';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function createMemoryEdgeCache(): Cache {
  const store = new Map<string, Response>();
  return {
    async match(request: RequestInfo | URL) {
      const key =
        typeof request === 'string'
          ? request
          : request instanceof URL
            ? request.toString()
            : request.url;
      const found = store.get(key);
      return found ? found.clone() : undefined;
    },
    async put(request: RequestInfo | URL, response: Response) {
      const key =
        typeof request === 'string'
          ? request
          : request instanceof URL
            ? request.toString()
            : request.url;
      store.set(key, response.clone());
    },
    async delete(request: RequestInfo | URL) {
      const key =
        typeof request === 'string'
          ? request
          : request instanceof URL
            ? request.toString()
            : request.url;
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

function makeEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  const now = '2026-12-01T00:00:00.000Z';
  return {
    id: 'ep-pipe-test',
    anime_name: 'Anime Teste',
    episode_number: '01',
    title: 'Episódio 01',
    poster_url: 'https://cdn.example.com/poster.jpg',
    video_url: 'https://cdn.example.com/hls/ep01/master.m3u8',
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    force_proxy: true,
    force_proxy_2: true,
    force_proxy_3: true,
    force_proxy_4: true,
    force_proxy_5: true,
    source_kind: null,
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
    is_mirror: false,
    is_mirror_2: false,
    is_mirror_3: false,
    is_mirror_4: false,
    is_mirror_5: false,
    source_referer: null,
    source_referer_2: null,
    source_referer_3: null,
    source_referer_4: null,
    source_referer_5: null,
    opening_start_seconds: null,
    opening_end_seconds: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('Parser de URL com pipe (|) e preservação no cadastro', () => {
  it('mantém URLs comuns sem parâmetros funcionando exatamente como antes', () => {
    const plain = 'https://cdn.example.com/hls/ep01/index.m3u8?token=abc';
    expect(parseSourceUrlWithPipes(plain)).toEqual({
      cleanUrl: plain,
      customReferer: null,
      customOrigin: null,
      customUserAgent: null,
      invalidHeadersError: null,
    });
    expect(validateVideoSourceUrl(plain)).toEqual({
      valid: true,
      normalizedUrl: plain,
    });
    expect(detectSourceKind(plain)).toBe('hls');
  });

  it('interpreta sintaxe key=value separada por pipe ou & e ignora Host, Range e Accept-Encoding', () => {
    const raw =
      `https://cdn.hotlink.example.com/ep01/master.m3u8` +
      `|Referer=${ANIMESDIGITAL_REFERER}` +
      `|Origin=${ANIMESDIGITAL_ORIGIN}/watch` +
      `|User-Agent=${encodeURIComponent(DESKTOP_CHROME_UA)}` +
      `|Host=evil.example.com|Range=bytes=0-10|Accept-Encoding=br`;

    const parsed = parseSourceUrlWithPipes(raw);
    expect(parsed.invalidHeadersError).toBeNull();
    expect(parsed.cleanUrl).toBe('https://cdn.hotlink.example.com/ep01/master.m3u8');
    expect(parsed.customReferer).toBe(ANIMESDIGITAL_REFERER);
    expect(parsed.customOrigin).toBe(ANIMESDIGITAL_ORIGIN);
    expect(parsed.customUserAgent).toBe(DESKTOP_CHROME_UA);

    // Também suporta parâmetros concatenados por & após o primeiro |
    const ampersandPipe =
      `https://cdn.hotlink.example.com/ep01/master.m3u8|Referer=${ANIMESDIGITAL_REFERER}&Origin=${ANIMESDIGITAL_ORIGIN}&User-Agent=${DESKTOP_CHROME_UA}&Host=bad.local&Range=bytes=0-1&Accept-Encoding=gzip`;
    const parsedAmp = parseSourceUrlWithPipes(ampersandPipe);
    expect(parsedAmp.invalidHeadersError).toBeNull();
    expect(parsedAmp.customReferer).toBe(ANIMESDIGITAL_REFERER);
    expect(parsedAmp.customOrigin).toBe(ANIMESDIGITAL_ORIGIN);
    expect(parsedAmp.customUserAgent).toBe(DESKTOP_CHROME_UA);
  });

  it('suporta sintaxe posicional (url|referer|origin|userAgent) e rejeita esquemas inseguros', () => {
    const positional = `https://cdn.hotlink.example.com/ep02/index.m3u8|${ANIMESDIGITAL_REFERER}|${ANIMESDIGITAL_ORIGIN}|${DESKTOP_CHROME_UA}`;
    const parsed = parseSourceUrlWithPipes(positional);
    expect(parsed.cleanUrl).toBe('https://cdn.hotlink.example.com/ep02/index.m3u8');
    expect(parsed.customReferer).toBe(ANIMESDIGITAL_REFERER);
    expect(parsed.customOrigin).toBe(ANIMESDIGITAL_ORIGIN);
    expect(parsed.customUserAgent).toBe(DESKTOP_CHROME_UA);
    expect(parsed.invalidHeadersError).toBeNull();

    const badReferer = validateVideoSourceUrl(
      'https://cdn.hotlink.example.com/ep02/index.m3u8|Referer=javascript:alert(1)'
    );
    expect(badReferer.valid).toBe(false);
    expect(badReferer.error).toMatch(/Referer/i);
  });

  it('preserva pipes ao sanitizar episódio para o banco sem codificar | como %7C e classifica como HLS', () => {
    const pipeUrl = `https://cdn.hotlink.example.com/stream/ep05/master.m3u8|Referer=${ANIMESDIGITAL_REFERER}|Origin=${ANIMESDIGITAL_ORIGIN}|User-Agent=${DESKTOP_CHROME_UA}`;
    const sanitized = sanitizeEpisodeInput({
      anime_name: 'Anime Hotlink',
      episode_number: '05',
      title: 'Episódio 05',
      poster_url: 'https://cdn.example.com/poster.jpg',
      video_url: pipeUrl,
      video_url_2: 'https://cdn.example.com/plain/ep05/index.m3u8',
    });

    expect(sanitized.video_url).toBe(pipeUrl);
    expect(sanitized.video_url).not.toContain('%7C');
    expect(sanitized.video_url_2).toBe('https://cdn.example.com/plain/ep05/index.m3u8');
    expect(detectSourceKind(sanitized.video_url)).toBe('hls');

    const normalized = normalizeVideoSource(pipeUrl, 1);
    expect(normalized?.kind).toBe('hls');
    expect(normalized?.resolvedUrl).toBe('https://cdn.hotlink.example.com/stream/ep05/master.m3u8');
    expect(normalized?.customReferer).toBe(ANIMESDIGITAL_REFERER);
    expect(normalized?.customOrigin).toBe(ANIMESDIGITAL_ORIGIN);
    expect(normalized?.customUserAgent).toBe(DESKTOP_CHROME_UA);
  });
});

describe('Assinatura HMAC e isolamento de cabeçalhos em buildPublicEpisodeResult', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('gera assinatura interoperável entre Node e Worker para orig/osig e ua/uasig e rejeita adulteração', async () => {
    const target = 'https://cdn.hotlink.example.com/ep01/seg-001.ts';
    const exp = 2_000_000_000;
    const now = 1_795_000_000;

    const nodeOsig = createProxyOriginSignature(target, exp, ANIMESDIGITAL_ORIGIN);
    const workerOsig = await createWorkerOriginSignature(target, exp, ANIMESDIGITAL_ORIGIN, TEST_SECRET);
    expect(workerOsig).toBe(nodeOsig);

    const nodeUasig = createProxyUserAgentSignature(target, exp, DESKTOP_CHROME_UA);
    const workerUasig = await createWorkerUserAgentSignature(target, exp, DESKTOP_CHROME_UA, TEST_SECRET);
    expect(workerUasig).toBe(nodeUasig);

    expect(verifyProxyOrigin(target, String(exp), ANIMESDIGITAL_ORIGIN, workerOsig, now)).toEqual({
      valid: true,
      origin: ANIMESDIGITAL_ORIGIN,
    });
    expect(
      await verifyWorkerProxyOrigin(target, String(exp), ANIMESDIGITAL_ORIGIN, nodeOsig, TEST_SECRET, now)
    ).toEqual({
      valid: true,
      origin: ANIMESDIGITAL_ORIGIN,
    });

    expect(verifyProxyUserAgent(target, String(exp), DESKTOP_CHROME_UA, workerUasig, now)).toEqual({
      valid: true,
      userAgent: DESKTOP_CHROME_UA,
    });
    expect(
      await verifyWorkerProxyUserAgent(target, String(exp), DESKTOP_CHROME_UA, nodeUasig, TEST_SECRET, now)
    ).toEqual({
      valid: true,
      userAgent: DESKTOP_CHROME_UA,
    });

    // Adulteração falha em ambos
    expect(
      verifyProxyOrigin(target, String(exp), 'https://evil.example', workerOsig, now)
    ).toEqual({ valid: false, origin: null });
    expect(
      await verifyWorkerProxyUserAgent(target, String(exp), 'EvilBot/1.0', nodeUasig, TEST_SECRET, now)
    ).toEqual({ valid: false, userAgent: null });
  });

  it('emite ref/orig/ua assinados apenas para a fonte configurada e não vaza cabeçalhos no JSON público', () => {
    const pipeSource = `https://cdn.hotlink.example.com/ep01/master.m3u8|Referer=${ANIMESDIGITAL_REFERER}|Origin=${ANIMESDIGITAL_ORIGIN}|User-Agent=${DESKTOP_CHROME_UA}`;
    const plainSource = 'https://cdn.plain.example.com/ep01/index.m3u8';

    const result = buildPublicEpisodeResult(
      makeEpisode({
        video_url: pipeSource,
        video_url_2: plainSource,
      })
    );

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    const src1 = result.episode.sources[0];
    const src2 = result.episode.sources[1];

    // Metadados sensíveis nunca vazam no JSON público
    expect('customReferer' in src1).toBe(false);
    expect('customOrigin' in src1).toBe(false);
    expect('customUserAgent' in src1).toBe(false);
    expect('rawUrl' in src1).toBe(false);
    expect('resolvedUrl' in src1).toBe(false);

    const play1 = new URL(`https://local.test${src1.playUrl}`);
    expect(play1.searchParams.get('url')).toBe('https://cdn.hotlink.example.com/ep01/master.m3u8');
    expect(play1.searchParams.get('ref')).toBe(ANIMESDIGITAL_REFERER);
    expect(play1.searchParams.get('rsig')).toBeTruthy();
    expect(play1.searchParams.get('orig')).toBe(ANIMESDIGITAL_ORIGIN);
    expect(play1.searchParams.get('osig')).toBeTruthy();
    expect(play1.searchParams.get('ua')).toBe(DESKTOP_CHROME_UA);
    expect(play1.searchParams.get('uasig')).toBeTruthy();

    // Fonte 2 sem parâmetros não recebe cabeçalhos da fonte 1
    const play2 = new URL(`https://local.test${src2.playUrl}`);
    expect(play2.searchParams.get('url')).toBe(plainSource);
    expect(play2.searchParams.has('ref')).toBe(false);
    expect(play2.searchParams.has('orig')).toBe(false);
    expect(play2.searchParams.has('ua')).toBe(false);

    // WORKER_BASE também recebe orig/ua assinados
    const workerPlay = resolveProxyPlayUrl(
      'https://cdn.hotlink.example.com/ep01/master.m3u8',
      'https://hikari-proxy.workers.dev',
      1_795_000_000,
      ANIMESDIGITAL_REFERER,
      false,
      ANIMESDIGITAL_ORIGIN,
      DESKTOP_CHROME_UA
    );
    const parsedWorker = new URL(workerPlay);
    expect(parsedWorker.origin).toBe('https://hikari-proxy.workers.dev');
    expect(parsedWorker.searchParams.get('ref')).toBe(ANIMESDIGITAL_REFERER);
    expect(parsedWorker.searchParams.get('orig')).toBe(ANIMESDIGITAL_ORIGIN);
    expect(parsedWorker.searchParams.get('osig')).toBeTruthy();
    expect(parsedWorker.searchParams.get('ua')).toBe(DESKTOP_CHROME_UA);
    expect(parsedWorker.searchParams.get('uasig')).toBeTruthy();
  });
});

describe('Proxy HLS (Node /api/proxy/stream e Cloudflare Worker): propagação, isolamento e erros HTTP', () => {
  const originalEnv = { ...process.env };
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 60 * 60 * 24;

  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
    clearLearnedRefererCache();
    clearWorkerLearnedRefererCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('Node proxy: fonte sem custom headers mantém fluxo normal; fonte com pipe headers envia Referer/Origin/User-Agent no master, variante e segmentos (.ts/.m4s/key/map) sem Host/Accept-Encoding e sem vazamento global', async () => {
    const hotlinkMaster = 'https://cdn.animesdigital.org/hls/ep10/master.m3u8';
    const hotlinkVariant = 'https://cdn.animesdigital.org/hls/ep10/1080p/index.m3u8';
    const hotlinkKey = 'https://cdn.animesdigital.org/hls/ep10/1080p/enc.key';
    const hotlinkMap = 'https://cdn.animesdigital.org/hls/ep10/1080p/init.mp4';
    const hotlinkTs = 'https://cdn.animesdigital.org/hls/ep10/1080p/seg-001.ts';
    const hotlinkM4s = 'https://cdn.animesdigital.org/hls/ep10/1080p/seg-002.m4s';

    const plainOtherEpisodeMaster = 'https://cdn.animesdigital.org/hls/ep09/master.m3u8';
    const plainOtherEpisodeSeg = 'https://cdn.animesdigital.org/hls/ep09/seg-001.ts';

    const recordedRequests = new Map<string, Record<string, string>>();

    const fetchWithRedirects = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const snapshot: Record<string, string> = {};
      headers.forEach((value, key) => {
        snapshot[key.toLowerCase()] = value;
      });
      recordedRequests.set(url, snapshot);

      // Valida cabeçalhos proibidos nunca enviados manualmente
      expect(headers.has('host')).toBe(false);
      expect(headers.has('accept-encoding')).toBe(false);

      if (url === hotlinkMaster) {
        expect(headers.get('referer')).toBe(ANIMESDIGITAL_REFERER);
        expect(headers.get('origin')).toBe(ANIMESDIGITAL_ORIGIN);
        expect(headers.get('user-agent')).toBe(DESKTOP_CHROME_UA);
        return {
          response: new Response(
            '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\n1080p/index.m3u8',
            { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
          ),
          finalUrl: url,
        };
      }

      if (url === hotlinkVariant) {
        return {
          response: new Response(
            [
              '#EXTM3U',
              '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
              '#EXT-X-MAP:URI="init.mp4"',
              '#EXTINF:5.0,',
              'seg-001.ts',
              '#EXTINF:5.0,',
              'seg-002.m4s',
              '#EXT-X-ENDLIST',
            ].join('\n'),
            { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
          ),
          finalUrl: url,
        };
      }

      if (url === hotlinkKey || url === hotlinkMap || url === hotlinkTs || url === hotlinkM4s) {
        return {
          response: new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            status: headers.has('range') ? 206 : 200,
            headers: {
              'content-type': url.endsWith('.m4s') ? 'video/iso.segment' : 'video/mp2t',
              ...(headers.has('range') ? { 'content-range': 'bytes 0-3/4' } : {}),
            },
          }),
          finalUrl: url,
        };
      }

      if (url === plainOtherEpisodeMaster) {
        return {
          response: new Response('#EXTM3U\n#EXTINF:5.0,\nseg-001.ts\n#EXT-X-ENDLIST', {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
          finalUrl: url,
        };
      }

      return {
        response: new Response(new Uint8Array([0x47, 0x40, 0x00, 0x22]), {
          status: 200,
          headers: { 'content-type': 'video/mp2t' },
        }),
        finalUrl: url,
      };
    });

    // 1) Episódio com cabeçalhos personalizados
    const signedMasterPath = buildSignedProxyPath(
      hotlinkMaster,
      undefined,
      now,
      0,
      ANIMESDIGITAL_REFERER,
      false,
      ANIMESDIGITAL_ORIGIN,
      DESKTOP_CHROME_UA
    );

    const masterRes = await handleProxyStreamRequest(
      new Request(`https://hikari.local${signedMasterPath}`, {
        headers: {
          Origin: 'https://hikari.local',
          Referer: 'https://hikari.local/e/ep10',
        },
      }),
      { fetchWithRedirects, nowSeconds: () => now }
    );
    expect(masterRes.status).toBe(200);
    const masterBody = await masterRes.text();
    const variantPath = masterBody.split('\n').find((l) => l.includes('1080p'))!.trim();

    const variantUrlObj = new URL(`https://hikari.local${variantPath}`);
    expect(variantUrlObj.searchParams.get('ref')).toBe(ANIMESDIGITAL_REFERER);
    expect(variantUrlObj.searchParams.get('orig')).toBe(ANIMESDIGITAL_ORIGIN);
    expect(variantUrlObj.searchParams.get('ua')).toBe(DESKTOP_CHROME_UA);

    const variantRes = await handleProxyStreamRequest(new Request(variantUrlObj.toString()), {
      fetchWithRedirects,
      nowSeconds: () => now,
    });
    expect(variantRes.status).toBe(200);
    const variantBody = await variantRes.text();
    const childPaths = variantBody.match(/\/api\/proxy\/stream\?[^\s"']+/g) ?? [];
    expect(childPaths).toHaveLength(4);

    for (const childPath of childPaths) {
      const childRes = await handleProxyStreamRequest(
        new Request(`https://hikari.local${childPath}`, {
          headers: childPath.includes('seg-002.m4s') ? { Range: 'bytes=0-3' } : {},
        }),
        { fetchWithRedirects, nowSeconds: () => now }
      );
      expect([200, 206]).toContain(childRes.status);
    }

    for (const target of [hotlinkMaster, hotlinkVariant, hotlinkKey, hotlinkMap, hotlinkTs, hotlinkM4s]) {
      const sent = recordedRequests.get(target);
      expect(sent, `Cabeçalhos ausentes para ${target}`).toBeDefined();
      expect(sent!['referer']).toBe(ANIMESDIGITAL_REFERER);
      expect(sent!['origin']).toBe(ANIMESDIGITAL_ORIGIN);
      expect(sent!['user-agent']).toBe(DESKTOP_CHROME_UA);
      expect(sent!['host']).toBeUndefined();
      expect(sent!['accept-encoding']).toBeUndefined();
    }
    expect(recordedRequests.get(hotlinkM4s)!['range']).toBe('bytes=0-3');

    // 2) Episódio sem cabeçalhos personalizados no MESMO host não herda Referer/Origin/UA anteriores
    const signedPlainPath = buildSignedProxyPath(plainOtherEpisodeMaster, undefined, now);
    const plainRes = await handleProxyStreamRequest(
      new Request(`https://hikari.local${signedPlainPath}`, {
        headers: {
          Origin: 'https://hikari.local',
          Referer: 'https://hikari.local/e/ep09',
        },
      }),
      { fetchWithRedirects, nowSeconds: () => now }
    );
    expect(plainRes.status).toBe(200);
    const plainBody = await plainRes.text();
    const plainSegPath = plainBody.split('\n').find((l) => l.includes('seg-001.ts'))!.trim();
    const plainSegParsed = new URL(`https://hikari.local${plainSegPath}`);
    expect(plainSegParsed.searchParams.has('ref')).toBe(false);
    expect(plainSegParsed.searchParams.has('orig')).toBe(false);
    expect(plainSegParsed.searchParams.has('ua')).toBe(false);

    const plainSegRes = await handleProxyStreamRequest(new Request(plainSegParsed.toString()), {
      fetchWithRedirects,
      nowSeconds: () => now,
    });
    expect(plainSegRes.status).toBe(200);

    for (const target of [plainOtherEpisodeMaster, plainOtherEpisodeSeg]) {
      const sent = recordedRequests.get(target)!;
      expect(sent['origin']).toBeUndefined();
      expect(sent['user-agent']).toBe(BROWSER_UA);
      expect(sent['referer']).toBe('https://cdn.animesdigital.org/');
    }
  });

  it('Worker proxy: encaminha orig/ua/ref assinados na playlist e segmentos, isola edgeCache e preserva erros 403/520 sem mascarar', async () => {
    const workerEnv: WorkerEnv = {
      PLAYER_SESSION_SECRET: TEST_SECRET,
      ENVIRONMENT: 'production',
    };
    const edgeCache = createMemoryEdgeCache();
    const pending: Promise<unknown>[] = [];
    const ctx: WorkerExecutionContext = {
      waitUntil(p) {
        pending.push(p);
      },
    };

    const masterUrl = 'https://cdn.animesdigital.org/stream/ep20/master.m3u8';
    const segUrl = 'https://cdn.animesdigital.org/stream/ep20/seg-001.ts';
    const seen = new Map<string, Headers>();

    const fetcher = vi.fn(async (input: string, init?: CfRequestInit) => {
      const headers = new Headers(init?.headers);
      seen.set(input, headers);
      expect(headers.has('host')).toBe(false);
      expect(headers.has('accept-encoding')).toBe(false);

      if (input === masterUrl) {
        return new Response('#EXTM3U\n#EXTINF:5.0,\nseg-001.ts\n#EXT-X-ENDLIST', {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        });
      }
      if (input === segUrl) {
        if (
          headers.get('referer') !== ANIMESDIGITAL_REFERER ||
          headers.get('origin') !== ANIMESDIGITAL_ORIGIN ||
          headers.get('user-agent') !== DESKTOP_CHROME_UA
        ) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x99]), {
          status: 200,
          headers: { 'content-type': 'video/mp2t' },
        });
      }
      return new Response('Upstream error', { status: 520 });
    });

    const sig = await createWorkerProxySignature(masterUrl, exp, TEST_SECRET);
    const rsig = createProxyRefererSignature(masterUrl, exp, ANIMESDIGITAL_REFERER);
    const osig = await createWorkerOriginSignature(masterUrl, exp, ANIMESDIGITAL_ORIGIN, TEST_SECRET);
    const uasig = await createWorkerUserAgentSignature(masterUrl, exp, DESKTOP_CHROME_UA, TEST_SECRET);

    const masterReqUrl =
      `https://hikari-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(masterUrl)}` +
      `&exp=${exp}&sig=${sig}` +
      `&ref=${encodeURIComponent(ANIMESDIGITAL_REFERER)}&rsig=${encodeURIComponent(rsig)}` +
      `&orig=${encodeURIComponent(ANIMESDIGITAL_ORIGIN)}&osig=${encodeURIComponent(osig)}` +
      `&ua=${encodeURIComponent(DESKTOP_CHROME_UA)}&uasig=${encodeURIComponent(uasig)}`;

    const resMaster = await handleWorkerProxyRequest(new Request(masterReqUrl), workerEnv, ctx, {
      fetcher,
      edgeCache,
      nowSeconds: () => now,
    });
    await Promise.all(pending.splice(0));
    expect(resMaster.status).toBe(200);
    expect(seen.get(masterUrl)!.get('referer')).toBe(ANIMESDIGITAL_REFERER);
    expect(seen.get(masterUrl)!.get('origin')).toBe(ANIMESDIGITAL_ORIGIN);
    expect(seen.get(masterUrl)!.get('user-agent')).toBe(DESKTOP_CHROME_UA);

    const masterBody = await resMaster.text();
    const segPath = masterBody.split('\n').find((l) => l.includes('seg-001.ts'))!.trim();
    const resSeg = await handleWorkerProxyRequest(
      new Request(`https://hikari-proxy.workers.dev${segPath}`),
      workerEnv,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => now }
    );
    await Promise.all(pending.splice(0));
    expect(resSeg.status).toBe(200);
    expect(seen.get(segUrl)!.get('referer')).toBe(ANIMESDIGITAL_REFERER);
    expect(seen.get(segUrl)!.get('origin')).toBe(ANIMESDIGITAL_ORIGIN);
    expect(seen.get(segUrl)!.get('user-agent')).toBe(DESKTOP_CHROME_UA);

    // Mesma URL de segmento SEM headers personalizados não recebe HIT do edgeCache nem herda headers
    const plainSegSig = await createWorkerProxySignature(segUrl, exp, TEST_SECRET);
    const resPlainSeg = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(segUrl)}&exp=${exp}&sig=${plainSegSig}`
      ),
      workerEnv,
      ctx,
      { fetcher, edgeCache, nowSeconds: () => now }
    );
    expect(resPlainSeg.status).toBe(403);
    expect(seen.get(segUrl)!.has('origin')).toBe(false);

    // HTTP 520 do servidor de origem é preservado fielmente tanto no Node quanto no Worker
    const failing520Url = 'https://cdn.animesdigital.org/stream/ep520/master.m3u8';
    const sig520 = await createWorkerProxySignature(failing520Url, exp, TEST_SECRET);
    const worker520 = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(failing520Url)}&exp=${exp}&sig=${sig520}`
      ),
      workerEnv,
      undefined,
      { fetcher, edgeCache: null, nowSeconds: () => now }
    );
    expect(worker520.status).toBe(520);
    expect(await worker520.text()).toContain('520');

    const node520Path = buildSignedProxyPath(failing520Url, undefined, now);
    const node520 = await handleProxyStreamRequest(
      new Request(`https://hikari.local${node520Path}`),
      {
        fetchWithRedirects: async (u) => ({
          response: new Response('Origin error 520', { status: 520 }),
          finalUrl: u,
        }),
        nowSeconds: () => now,
      }
    );
    expect(node520.status).toBe(520);
    expect(await node520.text()).toContain('520');

    // Assinatura de orig ou ua adulterada retorna 403 antes de chamar upstream
    const upstreamSpy = vi.fn();
    const tamperedNode = await handleProxyStreamRequest(
      new Request(
        `https://hikari.local${signedProxyWithTamperedOrigin(masterUrl, now)}`
      ),
      { fetchWithRedirects: upstreamSpy, nowSeconds: () => now }
    );
    expect(tamperedNode.status).toBe(403);
    expect(upstreamSpy).not.toHaveBeenCalled();

    const tamperedWorker = await handleWorkerProxyRequest(
      new Request(masterReqUrl.replace(`osig=${encodeURIComponent(osig)}`, 'osig=tampered')),
      workerEnv,
      undefined,
      { fetcher: upstreamSpy, edgeCache: null, nowSeconds: () => now }
    );
    expect(tamperedWorker.status).toBe(403);
    expect(upstreamSpy).not.toHaveBeenCalled();
  });
});

function signedProxyWithTamperedOrigin(targetUrl: string, nowSeconds: number): string {
  const validPath = buildSignedProxyPath(
    targetUrl,
    undefined,
    nowSeconds,
    0,
    ANIMESDIGITAL_REFERER,
    false,
    ANIMESDIGITAL_ORIGIN,
    DESKTOP_CHROME_UA
  );
  const parsed = new URL(`https://hikari.local${validPath}`);
  parsed.searchParams.set('osig', 'invalid-osig');
  return `${parsed.pathname}${parsed.search}`;
}

describe('Diagnóstico de fontes (diagnoseVideoSource) com parâmetros pipe', () => {
  it('remove pipes antes de sondar a origem e envia Referer, Origin e User-Agent corretos', async () => {
    const cleanManifest = 'https://cdn.animesdigital.org/hls/ep30/master.m3u8';
    const rawPipeUrl = `${cleanManifest}|Referer=${ANIMESDIGITAL_REFERER}|Origin=${ANIMESDIGITAL_ORIGIN}|User-Agent=${DESKTOP_CHROME_UA}`;

    const attempts: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchWithRedirects = vi.fn(async (url: string, init?: RequestInit) => {
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      attempts.push({ url, headers: hdrs });

      if (
        hdrs['referer'] === ANIMESDIGITAL_REFERER &&
        hdrs['origin'] === ANIMESDIGITAL_ORIGIN &&
        hdrs['user-agent'] === DESKTOP_CHROME_UA
      ) {
        return {
          response: new Response('#EXTM3U\n#EXTINF:5.0,\nseg-001.ts\n#EXT-X-ENDLIST', {
            status: 200,
            headers: {
              'content-type': 'application/vnd.apple.mpegurl',
              'access-control-allow-origin': '*',
            },
          }),
          finalUrl: url,
        };
      }
      return {
        response: new Response('Forbidden', { status: 403 }),
        finalUrl: url,
      };
    });

    const report = await diagnoseVideoSource(
      { slot: 1, url: rawPipeUrl },
      { fetchWithRedirects }
    );

    expect(report.detectedKind).toBe('hls');
    expect(report.noHeaders.status).toBe(403);
    expect(report.withHeaders.status).toBe(200);
    expect(report.withHeaders.ok).toBe(true);
    expect(report.withHeaders.sentReferer).toBe(ANIMESDIGITAL_REFERER);
    expect(report.verdict).toBe('proxy_necessario');
    expect(attempts.every((a) => a.url === cleanManifest)).toBe(true);
    expect(attempts.every((a) => !('host' in a.headers) && !('accept-encoding' in a.headers))).toBe(true);
  });
});

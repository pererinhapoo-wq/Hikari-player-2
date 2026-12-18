import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyHlsError, decideHlsErrorAction } from '@/lib/hls-playback';
import {
  buildSignedProxyPath,
  rewriteM3u8Playlist,
  verifyProxySignature,
} from '@/lib/proxy-signing';
import { resolveProxyPlayUrl } from '@/lib/server-fns';
import { isTrustedMediaHost } from '@/lib/ssrf';
import {
  clearLearnedRefererCache,
  getUpstreamHeaders,
  handleProxyStreamRequest,
  resolveUpstreamReferer,
  resolveUpstreamRefererCandidates,
} from '@/lib/stream-proxy';
import type { PlayableSource } from '@/lib/types';
import {
  detectSourceKind,
  hasExpirableHlsTokens,
  isLatencywriterUplinkHost,
  isLatencywriterUplinkUrl,
  normalizeVideoSource,
} from '@/lib/video-sources';
import {
  createWorkerProxySignature,
  handleWorkerProxyRequest,
  type WorkerEnv,
} from '../worker/src/index';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';
const WORKER_ENV: WorkerEnv = { PLAYER_SESSION_SECRET: TEST_SECRET };

const LW_HOST_1 = 'usercontent-media-cdn-01.latencywriter-uplink.com';
const LW_HOST_2 = 'usercontent-media-cdn-edge2.latencywriter-uplink.com';
const LW_SIGNED_QUERY =
  't=abc123Token&s=Sig_Plus%2BComma,Val&e=1893456000&f=42&node=edge-br-01&i=198.51.100.77&sp=4096&asn=26599&q=1080p&rq=ReqCase_99&CustomCamel=KeepExact';
const LW_MASTER_URL = `https://${LW_HOST_1}/engine/hls2/01/04512/abcdef/index-v1.m3u8?${LW_SIGNED_QUERY}`;

const EXPECTED_LW_PARAMS: Array<[string, string]> = [
  ['t', 'abc123Token'],
  ['s', 'Sig_Plus+Comma,Val'],
  ['e', '1893456000'],
  ['f', '42'],
  ['node', 'edge-br-01'],
  ['i', '198.51.100.77'],
  ['sp', '4096'],
  ['asn', '26599'],
  ['q', '1080p'],
  ['rq', 'ReqCase_99'],
  ['CustomCamel', 'KeepExact'],
];

function extractProxiedTargets(playlistText: string): URL[] {
  const matches = playlistText.match(/\/api\/proxy\/stream\?[^\s"'<>]+/g) ?? [];
  return matches.map((proxyPath) => {
    const reqUrl = new URL(`http://localhost${proxyPath}`);
    return new URL(reqUrl.searchParams.get('url')!);
  });
}

function toPlayable(rawUrl: string, slot: 1 | 2 | 3 | 4 | 5 = 1): PlayableSource {
  const norm = normalizeVideoSource(rawUrl, slot);
  if (!norm) throw new Error(`Fonte inválida: ${rawUrl}`);
  return {
    ...norm,
    playUrl: norm.needsProxy ? buildSignedProxyPath(norm.resolvedUrl) : norm.resolvedUrl,
  };
}

describe('CDN HLS latencywriter-uplink.com — preservação de assinatura, proxy, Worker, cache e regressões', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = TEST_SECRET;
    clearLearnedRefererCache();
  });

  it('1. reconhece apenas subdomínios legítimos usercontent-media-cdn-*.latencywriter-uplink.com e rejeita domínios falsificados', () => {
    expect(isLatencywriterUplinkHost(LW_HOST_1)).toBe(true);
    expect(isLatencywriterUplinkHost(`${LW_HOST_2}.`)).toBe(true);
    expect(isLatencywriterUplinkHost('latencywriter-uplink.com')).toBe(true);
    expect(isLatencywriterUplinkUrl(LW_MASTER_URL)).toBe(true);
    expect(isTrustedMediaHost(LW_HOST_1)).toBe(true);

    // Domínios falsificados contendo o mesmo texto não devem ser aceitos
    expect(isLatencywriterUplinkHost('latencywriter-uplink.com.evil.com')).toBe(false);
    expect(isLatencywriterUplinkHost('fake-latencywriter-uplink.com')).toBe(false);
    expect(isLatencywriterUplinkHost('notlatencywriter-uplink.com')).toBe(false);
    expect(isLatencywriterUplinkHost('usercontent-media-cdn-01.latencywriter-uplink.net')).toBe(false);
    expect(isLatencywriterUplinkUrl('https://latencywriter-uplink.com.evil.com/engine/hls2/a/index-v1.m3u8')).toBe(false);
    expect(isTrustedMediaHost('latencywriter-uplink.com.evil.com')).toBe(false);
  });

  it('2. classifica corretamente caminho /engine/hls2/ e index-v1.m3u8 como HLS com proxy e marcadores expirables', () => {
    expect(detectSourceKind(LW_MASTER_URL)).toBe('hls');
    expect(detectSourceKind(`https://${LW_HOST_1}/engine/hls2/01/04512/stream?${LW_SIGNED_QUERY}`)).toBe('hls');
    expect(hasExpirableHlsTokens(LW_MASTER_URL)).toBe(true);

    const normalized = normalizeVideoSource(LW_MASTER_URL, 1);
    expect(normalized).not.toBeNull();
    expect(normalized?.kind).toBe('hls');
    expect(normalized?.needsProxy).toBe(true);
    expect(normalized?.isExpirable).toBe(true);

    const signedPath = buildSignedProxyPath(LW_MASTER_URL);
    const signedUrl = new URL(`http://localhost${signedPath}`);
    expect(signedUrl.searchParams.get('ex')).toBe('1');
    expect(signedUrl.searchParams.get('xsig')).toBeTruthy();

    const workerPlayUrl = resolveProxyPlayUrl(LW_MASTER_URL, 'https://hikari-proxy.workers.dev');
    const workerSigned = new URL(workerPlayUrl);
    expect(workerSigned.searchParams.get('ex')).toBe('1');
    expect(workerSigned.searchParams.get('xsig')).toBeTruthy();
    expect(workerSigned.searchParams.get('url')).toBe(LW_MASTER_URL);
  });

  it('3. preserva todos os parâmetros assinados (t, s, e, f, node, i, sp, asn, q, rq + extras), casing exato e sem duplicação/sobrescrita', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:4',
      '#EXTINF:6.000,',
      'seg-0001.ts',
      '#EXTINF:6.000,',
      'seg-0002.ts?part=2&T=DestOverride&node=dest-node',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const rewritten = rewriteM3u8Playlist(playlist, LW_MASTER_URL, (resolved) =>
      buildSignedProxyPath(resolved, undefined, Math.floor(Date.now() / 1000), 1)
    );
    const targets = extractProxiedTargets(rewritten);
    expect(targets).toHaveLength(2);

    // Segmento 1 sem query própria herda exatamente a query bruta original
    expect(targets[0].toString()).toBe(
      `https://${LW_HOST_1}/engine/hls2/01/04512/abcdef/seg-0001.ts?${LW_SIGNED_QUERY}`
    );

    // Segmento 2 mantém T=DestOverride e node=dest-node sem duplicar t/node nem sobrescrever valores do destino
    expect(targets[1].searchParams.get('part')).toBe('2');
    expect(targets[1].searchParams.get('T')).toBe('DestOverride');
    expect(targets[1].searchParams.getAll('t')).toHaveLength(0);
    expect(targets[1].searchParams.getAll('T')).toHaveLength(1);
    expect(targets[1].searchParams.getAll('node')).toEqual(['dest-node']);
    expect(targets[1].searchParams.get('s')).toBe('Sig_Plus+Comma,Val');
    expect(targets[1].searchParams.get('e')).toBe('1893456000');
    expect(targets[1].searchParams.get('f')).toBe('42');
    expect(targets[1].searchParams.get('i')).toBe('198.51.100.77');
    expect(targets[1].searchParams.get('sp')).toBe('4096');
    expect(targets[1].searchParams.get('asn')).toBe('26599');
    expect(targets[1].searchParams.get('q')).toBe('1080p');
    expect(targets[1].searchParams.get('rq')).toBe('ReqCase_99');
    expect(targets[1].searchParams.get('CustomCamel')).toBe('KeepExact');
    expect(targets[1].toString()).toContain('s=Sig_Plus%2BComma,Val');
  });

  it('4. preserva assinatura em sub-playlists, segmentos .ts/.m4s, áudio, #EXT-X-KEY, #EXT-X-MAP e #EXT-X-PREFETCH', () => {
    const masterPlaylist = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="PT-BR",URI="audio/index-a1.m3u8"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=120000,URI="iframes/index-i1.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2800000,AUDIO="aud"',
      '1080/index-v1-a1.m3u8',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const masterRewritten = rewriteM3u8Playlist(masterPlaylist, LW_MASTER_URL, (resolved) =>
      buildSignedProxyPath(resolved, undefined, Math.floor(Date.now() / 1000), 1)
    );
    const masterTargets = extractProxiedTargets(masterRewritten);
    expect(masterTargets).toHaveLength(3);
    expect(masterTargets.map((u) => u.pathname)).toEqual([
      '/engine/hls2/01/04512/abcdef/audio/index-a1.m3u8',
      '/engine/hls2/01/04512/abcdef/iframes/index-i1.m3u8',
      '/engine/hls2/01/04512/abcdef/1080/index-v1-a1.m3u8',
    ]);
    for (const target of masterTargets) {
      for (const [k, v] of EXPECTED_LW_PARAMS) {
        expect(target.searchParams.get(k)).toBe(v);
      }
    }

    const mediaPlaylist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/key-01.bin"',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-PART:DURATION=1.0,URI="part-1.m4s"',
      '#EXT-X-PREFETCH:prefetch-2.ts',
      '#EXTINF:6.000,',
      'seg-0001.ts',
      '#EXTINF:6.000,',
      'seg-0002.m4s',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const subBaseUrl = `https://${LW_HOST_1}/engine/hls2/01/04512/abcdef/1080/index-v1-a1.m3u8?${LW_SIGNED_QUERY}`;
    const mediaRewritten = rewriteM3u8Playlist(mediaPlaylist, subBaseUrl, (resolved) =>
      buildSignedProxyPath(resolved, undefined, Math.floor(Date.now() / 1000), 2)
    );
    const mediaTargets = extractProxiedTargets(mediaRewritten);
    expect(mediaTargets).toHaveLength(6);
    expect(mediaTargets.map((u) => u.pathname)).toEqual([
      '/engine/hls2/01/04512/abcdef/1080/keys/key-01.bin',
      '/engine/hls2/01/04512/abcdef/1080/init.mp4',
      '/engine/hls2/01/04512/abcdef/1080/part-1.m4s',
      '/engine/hls2/01/04512/abcdef/1080/prefetch-2.ts',
      '/engine/hls2/01/04512/abcdef/1080/seg-0001.ts',
      '/engine/hls2/01/04512/abcdef/1080/seg-0002.m4s',
    ]);
    for (const target of mediaTargets) {
      for (const [k, v] of EXPECTED_LW_PARAMS) {
        expect(target.searchParams.get(k)).toBe(v);
      }
    }
  });

  it('5. resolve corretamente URLs relativas, root-relative, protocol-relative e absolutas entre subdomínios legítimos respeitando protocolo e porta', () => {
    const baseWithPort = `https://${LW_HOST_1}:8443/engine/hls2/01/04512/abcdef/index-v1.m3u8?${LW_SIGNED_QUERY}`;
    const playlist = [
      '#EXTM3U',
      '#EXTINF:4.0,',
      'seg-rel.ts',
      '#EXTINF:4.0,',
      './sub/seg-dot.ts',
      '#EXTINF:4.0,',
      '../shared/seg-parent.ts',
      '#EXTINF:4.0,',
      '/engine/hls2/root/seg-root.ts',
      '#EXTINF:4.0,',
      `//${LW_HOST_2}:8443/engine/hls2/proto/seg-proto.m4s`,
      '#EXTINF:4.0,',
      `https://${LW_HOST_2}:8443/engine/hls2/abs/seg-abs.ts`,
      '#EXT-X-ENDLIST',
    ].join('\n');

    const rewritten = rewriteM3u8Playlist(playlist, baseWithPort, (resolved) =>
      buildSignedProxyPath(resolved)
    );
    const targets = extractProxiedTargets(rewritten);
    expect(targets).toHaveLength(6);
    expect(targets[0].href).toBe(
      `https://${LW_HOST_1}:8443/engine/hls2/01/04512/abcdef/seg-rel.ts?${LW_SIGNED_QUERY}`
    );
    expect(targets[1].pathname).toBe('/engine/hls2/01/04512/abcdef/sub/seg-dot.ts');
    expect(targets[2].pathname).toBe('/engine/hls2/01/04512/shared/seg-parent.ts');
    expect(targets[3].pathname).toBe('/engine/hls2/root/seg-root.ts');
    expect(targets[4].host).toBe(`${LW_HOST_2}:8443`);
    expect(targets[4].protocol).toBe('https:');
    expect(targets[5].host).toBe(`${LW_HOST_2}:8443`);
    for (const target of targets) {
      for (const [k, v] of EXPECTED_LW_PARAMS) {
        expect(target.searchParams.get(k)).toBe(v);
      }
    }
  });

  it('6. não vaza parâmetros assinados para destinos externos, hosts falsificados, downgrade HTTP ou porta diferente', () => {
    const baseWithPort = `https://${LW_HOST_1}:8443/engine/hls2/01/04512/abcdef/index-v1.m3u8?${LW_SIGNED_QUERY}`;
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.external-attacker.com/enc.key"',
      '#EXTINF:4.0,',
      'https://latencywriter-uplink.com.evil.com/seg-spoof.ts',
      '#EXTINF:4.0,',
      `http://${LW_HOST_1}:8443/engine/hls2/downgrade.ts`,
      '#EXTINF:4.0,',
      `https://${LW_HOST_1}:9443/engine/hls2/other-port.ts`,
      '#EXTINF:4.0,',
      `https://user:pass@${LW_HOST_1}:8443/engine/hls2/creds.ts`,
      '#EXT-X-ENDLIST',
    ].join('\n');

    const rewritten = rewriteM3u8Playlist(playlist, baseWithPort, (resolved) =>
      buildSignedProxyPath(resolved)
    );
    const targets = extractProxiedTargets(rewritten);
    expect(targets).toHaveLength(5);
    for (const target of targets) {
      for (const [k] of EXPECTED_LW_PARAMS) {
        expect(target.searchParams.has(k)).toBe(false);
      }
    }
  });

  it('7. acompanha redirecionamentos HTTP 302 e 307 usando URL final sem vazar assinatura em redirecionamento externo', async () => {
    const redirectedSubHost = `https://${LW_HOST_2}/engine/hls2/99/mirror/index-v1.m3u8?${LW_SIGNED_QUERY}`;
    const masterBody = ['#EXTM3U', '#EXTINF:6.0,', 'seg-redirected.ts', '#EXT-X-ENDLIST'].join('\n');

    const signedMaster = buildSignedProxyPath(LW_MASTER_URL);
    const mockFetch302 = vi.fn(async (url: string) => {
      expect(url).toBe(LW_MASTER_URL);
      return {
        finalUrl: redirectedSubHost,
        response: new Response(masterBody, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        }),
      };
    });

    const res302 = await handleProxyStreamRequest(new Request(`http://localhost${signedMaster}`), {
      fetchWithRedirects: mockFetch302,
    });
    expect(res302.status).toBe(200);
    expect(res302.headers.get('cache-control')).toBe('no-store');
    expect(res302.headers.get('cdn-cache-control')).toBe('no-store');
    const targets302 = extractProxiedTargets(await res302.text());
    expect(targets302).toHaveLength(1);
    expect(targets302[0].href).toBe(
      `https://${LW_HOST_2}/engine/hls2/99/mirror/seg-redirected.ts?${LW_SIGNED_QUERY}`
    );

    // Redirect 307 para domínio externo: sub-recursos relativos ao destino externo NÃO recebem parâmetros do latencywriter
    const externalFinal = 'https://external-cdn.example.org/hls/master.m3u8';
    const res307External = await handleProxyStreamRequest(
      new Request(`http://localhost${signedMaster}`),
      {
        fetchWithRedirects: async () => ({
          finalUrl: externalFinal,
          response: new Response('#EXTM3U\n#EXTINF:5.0,\nchunk-1.ts\n#EXT-X-ENDLIST', {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
        }),
      }
    );
    expect(res307External.status).toBe(200);
    expect(res307External.headers.get('cache-control')).toBe('no-store');
    const externalTargets = extractProxiedTargets(await res307External.text());
    expect(externalTargets[0].href).toBe('https://external-cdn.example.org/hls/chunk-1.ts');
  });

  it('8. preserva erros HTTP 401, 403, 404 e WAF, valida HMAC antes de alterar a URL e classifica 401/403 como Fonte indisponível por restrição de acesso', async () => {
    const signedMaster = buildSignedProxyPath(LW_MASTER_URL);
    const signedUrl = new URL(`http://localhost${signedMaster}`);

    // Assinatura HMAC deve ser validada contra a URL original intacta; qualquer alteração retorna 403
    const tamperedUrl = new URL(signedUrl.toString());
    tamperedUrl.searchParams.set(
      'url',
      LW_MASTER_URL.replace('ReqCase_99', 'reqcase_99')
    );
    const fetchSpy = vi.fn();
    const tamperedRes = await handleProxyStreamRequest(new Request(tamperedUrl.toString()), {
      fetchWithRedirects: fetchSpy,
    });
    expect(tamperedRes.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 401 e 403 e 404 vindos do upstream são repassados sem mascarar erro
    for (const status of [401, 403, 404] as const) {
      const upstreamErrRes = await handleProxyStreamRequest(new Request(signedUrl.toString()), {
        fetchWithRedirects: async () => ({
          finalUrl: LW_MASTER_URL,
          response: new Response(`upstream-${status}`, { status }),
        }),
      });
      expect(upstreamErrRes.status).toBe(status);
      expect(upstreamErrRes.headers.get('cache-control')).toBe('no-store');
    }

    // Classificação no player exibe exatamente "Fonte indisponível por restrição de acesso."
    const source = toPlayable(LW_MASTER_URL, 1);
    for (const httpCode of [401, 403] as const) {
      const diag = classifyHlsError({
        type: 'networkError',
        details: 'fragLoadError',
        httpCode,
        url: source.playUrl,
      });
      expect(diag.category).toBe('auth_forbidden');
      expect(diag.userMessage).toBe('Fonte indisponível por restrição de acesso.');
      const decision = decideHlsErrorAction({
        source,
        strategy: 'proxy',
        alreadyAttemptedDirect: false,
        networkRetriesUsed: 0,
        mediaRecoveriesUsed: 0,
        diagnostic: diag,
      });
      expect(decision.action).toBe('failover');
    }
  });

  it('9. garante fluxo completo no proxy interno e no Worker com Referer adequado e cache de borda desativado (no-store)', async () => {
    const targetUrlObj = new URL(LW_MASTER_URL);
    expect(resolveUpstreamReferer(targetUrlObj)).toBe('');
    expect(resolveUpstreamRefererCandidates(targetUrlObj)).toEqual([
      '',
      `https://${LW_HOST_1}/`,
    ]);
    const upstreamHeaders = getUpstreamHeaders(
      targetUrlObj,
      new Request('http://localhost/api/proxy/stream')
    );
    expect(upstreamHeaders['Referer']).toBeUndefined();
    expect(upstreamHeaders['Origin']).toBeUndefined();

    const masterM3u8 = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1500000', '720/index.m3u8'].join('\n');
    const subM3u8 = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:6.000,',
      'seg-01.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const requestedUrls: string[] = [];
    const proxyFetcher = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      if (url === LW_MASTER_URL) {
        return {
          finalUrl: url,
          response: new Response(masterM3u8, {
            status: 200,
            headers: {
              'content-type': 'application/vnd.apple.mpegurl',
              'cache-control': 'public, max-age=3600',
            },
          }),
        };
      }
      return {
        finalUrl: url,
        response: new Response(subM3u8, {
          status: 200,
          headers: {
            'content-type': 'application/vnd.apple.mpegurl',
            'cache-control': 'public, max-age=3600',
          },
        }),
      };
    });

    const signedMaster = buildSignedProxyPath(LW_MASTER_URL);
    const nodeMasterRes = await handleProxyStreamRequest(
      new Request(`http://localhost${signedMaster}`),
      { fetchWithRedirects: proxyFetcher }
    );
    expect(nodeMasterRes.status).toBe(200);
    expect(nodeMasterRes.headers.get('cache-control')).toBe('no-store');
    expect(nodeMasterRes.headers.get('cdn-cache-control')).toBe('no-store');
    const nodeMasterBody = await nodeMasterRes.text();
    const nodeSubProxyPath = nodeMasterBody.split('\n').find((l) => l.startsWith('/api/proxy/stream'))!;

    const nodeSubRes = await handleProxyStreamRequest(
      new Request(`http://localhost${nodeSubProxyPath}`),
      { fetchWithRedirects: proxyFetcher }
    );
    expect(nodeSubRes.status).toBe(200);
    expect(nodeSubRes.headers.get('cache-control')).toBe('no-store');
    expect(nodeSubRes.headers.get('cdn-cache-control')).toBe('no-store');
    const subTargets = extractProxiedTargets(await nodeSubRes.text());
    expect(subTargets).toHaveLength(3);
    expect(requestedUrls[1]).toBe(
      `https://${LW_HOST_1}/engine/hls2/01/04512/abcdef/720/index.m3u8?${LW_SIGNED_QUERY}`
    );

    // Worker: garante edgeCache não utilizado (match/put nunca chamados) e cfProps cacheEverything: false, cacheTtl: 0
    const mockEdgeCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => undefined),
      delete: vi.fn(async () => true),
    } as unknown as Cache;
    let workerCfProps: { cacheEverything?: boolean; cacheTtl?: number } | undefined;
    let workerSeenReferer: string | null = 'unset';

    const nowSec = Math.floor(Date.now() / 1000);
    const workerExp = nowSec + 3600;
    const workerSig = await createWorkerProxySignature(LW_MASTER_URL, workerExp, TEST_SECRET);
    const workerMasterReqUrl = `https://hikari-worker.example.workers.dev/api/proxy/stream?url=${encodeURIComponent(
      LW_MASTER_URL
    )}&exp=${workerExp}&sig=${workerSig}`;

    const workerMasterRes = await handleWorkerProxyRequest(
      new Request(workerMasterReqUrl),
      WORKER_ENV,
      undefined,
      {
        edgeCache: mockEdgeCache,
        nowSeconds: () => nowSec,
        fetcher: async (_input, init) => {
          workerCfProps = init?.cf;
          workerSeenReferer = new Headers(init?.headers).get('referer');
          return new Response(masterM3u8, {
            status: 200,
            headers: {
              'content-type': 'application/vnd.apple.mpegurl',
              'cache-control': 'public, max-age=86400',
            },
          });
        },
      }
    );

    expect(workerMasterRes.status).toBe(200);
    expect(workerCfProps).toEqual({ cacheEverything: false, cacheTtl: 0 });
    expect(workerSeenReferer).toBeNull();
    expect(workerMasterRes.headers.get('cache-control')).toBe('no-store');
    expect(workerMasterRes.headers.get('cdn-cache-control')).toBe('no-store');
    const matchCalls = (mockEdgeCache.match as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => (call[0] instanceof Request ? call[0].url : String(call[0]))
    );
    expect(matchCalls.some((u) => u.includes('hikari-edge-cache.internal'))).toBe(false);
    expect((mockEdgeCache.put as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

    const workerSubProxyPath = (await workerMasterRes.text())
      .split('\n')
      .find((l) => l.startsWith('/api/proxy/stream'))!;
    const workerSubTarget = new URL(
      `https://hikari-worker.example.workers.dev${workerSubProxyPath}`
    ).searchParams.get('url')!;
    expect(workerSubTarget).toBe(
      `https://${LW_HOST_1}/engine/hls2/01/04512/abcdef/720/index.m3u8?${LW_SIGNED_QUERY}`
    );
  });

  it('10. preserva Range e resposta HTTP 206 Partial Content com no-store no proxy interno e no Worker', async () => {
    const segUrl = `https://${LW_HOST_1}/engine/hls2/01/04512/abcdef/1080/seg-0005.ts?${LW_SIGNED_QUERY}`;
    const slice = new Uint8Array([0x47, 0x40, 0x11, 0x22, 0x33, 0x44]);

    let nodeForwardedRange: string | undefined;
    const nodeRes = await handleProxyStreamRequest(
      new Request(`http://localhost${buildSignedProxyPath(segUrl, undefined, undefined, 2)}`, {
        headers: { Range: 'bytes=0-5' },
      }),
      {
        fetchWithRedirects: async (_url, init) => {
          nodeForwardedRange = init?.headers?.['Range'];
          return {
            finalUrl: segUrl,
            response: new Response(slice, {
              status: 206,
              headers: {
                'content-type': 'video/mp2t',
                'content-length': '6',
                'content-range': 'bytes 0-5/10240',
                'accept-ranges': 'bytes',
                'cache-control': 'public, max-age=31536000',
              },
            }),
          };
        },
      }
    );

    expect(nodeForwardedRange).toBe('bytes=0-5');
    expect(nodeRes.status).toBe(206);
    expect(nodeRes.headers.get('content-range')).toBe('bytes 0-5/10240');
    expect(nodeRes.headers.get('accept-ranges')).toBe('bytes');
    expect(nodeRes.headers.get('cache-control')).toBe('no-store');
    expect(nodeRes.headers.get('cdn-cache-control')).toBe('no-store');
    expect(Array.from(new Uint8Array(await nodeRes.arrayBuffer()))).toEqual(Array.from(slice));

    const nowSec = Math.floor(Date.now() / 1000);
    const workerExp = nowSec + 3600;
    const workerSig = await createWorkerProxySignature(segUrl, workerExp, TEST_SECRET);
    let workerForwardedRange: string | null = null;

    const workerRes = await handleWorkerProxyRequest(
      new Request(
        `https://hikari-worker.example.workers.dev/api/proxy/stream?url=${encodeURIComponent(
          segUrl
        )}&exp=${workerExp}&sig=${workerSig}`,
        { headers: { Range: 'bytes=0-5' } }
      ),
      WORKER_ENV,
      undefined,
      {
        edgeCache: null,
        nowSeconds: () => nowSec,
        fetcher: async (_input, init) => {
          workerForwardedRange = new Headers(init?.headers).get('range');
          return new Response(slice, {
            status: 206,
            headers: {
              'content-type': 'video/mp2t',
              'content-length': '6',
              'content-range': 'bytes 0-5/10240',
              'accept-ranges': 'bytes',
              'cache-control': 'public, max-age=31536000',
            },
          });
        },
      }
    );

    expect(workerForwardedRange).toBe('bytes=0-5');
    expect(workerRes.status).toBe(206);
    expect(workerRes.headers.get('content-range')).toBe('bytes 0-5/10240');
    expect(workerRes.headers.get('accept-ranges')).toBe('bytes');
    expect(workerRes.headers.get('cache-control')).toBe('no-store');
    expect(workerRes.headers.get('cdn-cache-control')).toBe('no-store');
  });

  it('11. regressão dos demais provedores M3U8 (Maximaimg, Bunny, Mux, R2, Anidrive) sem alterações de comportamento', () => {
    const req = new Request('http://localhost/api/proxy/stream');
    const maximaHeaders = getUpstreamHeaders(
      new URL('https://cdn-sv01.maximaimg.online/stream/b/ep01/index.m3u8'),
      req
    );
    expect(maximaHeaders['Referer']).toBe('https://www.anitube.biz/');

    const anidriveHeaders = getUpstreamHeaders(
      new URL('https://static.anidrive.click/hls/ep01/720.m3u8'),
      req
    );
    expect(anidriveHeaders['Origin']).toBe('https://anidrive.click');

    const bunnyRewritten = rewriteM3u8Playlist(
      '#EXTM3U\n#EXTINF:4.0,\n720p/seg0.ts\n#EXT-X-ENDLIST',
      'https://vz-123.b-cdn.net/abc/playlist.m3u8?token=bunnytok&expires=1999999999&extra=ignored',
      (resolved) => `/api/proxy/stream?url=${encodeURIComponent(resolved)}`
    );
    const bunnyTarget = extractProxiedTargets(bunnyRewritten)[0];
    expect(bunnyTarget.searchParams.get('token')).toBe('bunnytok');
    expect(bunnyTarget.searchParams.get('expires')).toBe('1999999999');
    expect(bunnyTarget.searchParams.has('extra')).toBe(false);

    const r2Rewritten = rewriteM3u8Playlist(
      '#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST',
      'https://abc.r2.cloudflarestorage.com/ep/master.m3u8?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=sig1',
      (resolved) => `/api/proxy/stream?url=${encodeURIComponent(resolved)}`
    );
    const r2Target = extractProxiedTargets(r2Rewritten)[0];
    expect(r2Target.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(r2Target.searchParams.get('X-Amz-Signature')).toBe('sig1');
  });

  it('12. regressão do AniStream (app.anistream.biz): propagação completa e isolamento externo preservados', () => {
    const aniMaster =
      'https://app.anistream.biz/videos/media123/index.m3u8?verify=v1&token=t1&device_id=d1&resolution=1080p&lang=pt';
    const rewritten = rewriteM3u8Playlist(
      [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
        'hls1/main/index.m3u8',
        '#EXTINF:4.0,',
        'https://external.example.com/ad.ts',
        '#EXT-X-ENDLIST',
      ].join('\n'),
      aniMaster,
      (resolved) => `/api/proxy/stream?url=${encodeURIComponent(resolved)}`
    );
    const targets = extractProxiedTargets(rewritten);
    expect(targets).toHaveLength(2);
    expect(targets[0].searchParams.get('verify')).toBe('v1');
    expect(targets[0].searchParams.get('device_id')).toBe('d1');
    expect(targets[0].searchParams.get('resolution')).toBe('1080p');
    expect(targets[1].hostname).toBe('external.example.com');
    expect(targets[1].searchParams.has('verify')).toBe(false);
    expect(targets[1].searchParams.has('token')).toBe(false);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BCDN_HLS_CONFIG,
  BCDN_HLS_LOAD_POLICIES,
  BCDN_MAX_RECOVERY_RETRIES,
  canUseProxyFallback,
  createBCdnStartupTracker,
  createHlsRecoveryController,
  createSegmentTelemetryTracker,
  decideHlsErrorAction,
  doesFragmentCoverTime,
  getActiveSourcePreconnectLinks,
  getForwardBufferSeconds,
  getSafeRequestOrigin,
  isBCdnHlsSource,
  isDirectBCdnHlsSource,
  isFragmentStaleForSeek,
} from '@/lib/hls-playback';
import { buildSignedProxyPath, rewriteM3u8Playlist, verifyProxySignature } from '@/lib/proxy-signing';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import { getUpstreamHeaders, handleProxyStreamRequest, resolveUpstreamReferer, shouldInspectForHlsManifest } from '@/lib/stream-proxy';
import { detectSourceKind, isBCdnHost, isBCdnUrl, normalizeVideoSource } from '@/lib/video-sources';

const BCDN_SAMPLE_URL =
  'https://doce-de-leite-vegano.b-cdn.net/sbt/f-cdn/google/node/playready/a-3/id/73223/2/04-dub/cdn_stream.m3u8';
const BCDN_CUSTOM_MANIFEST_URL =
  'https://doce-de-leite-vegano.b-cdn.net/sbt/f-cdn/google/node/playready/fast/da46fc1c-cd8a-4fac-a5ae-78ffdef43331/cdn_stream.m';
const BCDN_PLAYREADY_DECODE_URL =
  'https://doce-de-leite-vegano.b-cdn.net/sbt/f-cdn/google/node/playready/a-3/id/283938/1/09/cdn_stream.m3u8?token=test-token';
const BCDN_SIGNED_URL =
  'https://vz-123.b-cdn.net/abc/playlist.m3u8?token=secret-bunny-token&expires=1999999999&bcdn_token=secret-bcdn-tok';
const ANISTREAM_URL = 'https://app.anistream.biz/videos/ep01/master.m3u8?token=tok';
const LW_URL = 'https://cdn-01.latencywriter-uplink.com/engine/hls2/01/ep/index-v1.m3u8?t=tok';
const REMOTE_CONTROL_URL =
  'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=a&cv2=b&file=%2Fep01.mp4&cv3=c&cv4=d';

function makeEpisodeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ep-bcdn-1',
    title: 'Ep 4 Dub',
    anime_name: 'Anime Teste',
    episode_number: '04',
    episode_title: 'Episódio 4',
    poster_url: 'https://images.example.test/poster.jpg',
    video_url: BCDN_SAMPLE_URL,
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    audio_url: null,
    audio_url_2: null,
    audio_url_3: null,
    audio_url_4: null,
    audio_url_5: null,
    source_kind: null,
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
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
    is_mirror: false,
    is_mirror_2: false,
    is_mirror_3: false,
    is_mirror_4: false,
    is_mirror_5: false,
    quality_480p_url: null,
    quality_720p_url: null,
    quality_1080p_url: null,
    opening_start_seconds: null,
    opening_end_seconds: null,
    ...overrides,
  };
}

describe('B-CDN (*.b-cdn.net) restauração de reprodução, headers/proxy, fallback controlado e otimizações', () => {
  it('usa Referer e Origin SBT apenas para o pull zone específico', () => {
    const target = new URL(BCDN_PLAYREADY_DECODE_URL);
    expect(resolveUpstreamReferer(target)).toBe('https://www.sbt.com.br/');
    const headers = getUpstreamHeaders(target, new Request('https://player.example/'));
    expect(headers.Referer).toBe('https://www.sbt.com.br/');
    expect(headers.Origin).toBe('https://www.sbt.com.br');

    const other = new URL('https://vz-123.b-cdn.net/abc/playlist.m3u8?token=keep');
    expect(resolveUpstreamReferer(other)).not.toBe('https://www.sbt.com.br/');
    const otherHeaders = getUpstreamHeaders(other, new Request('https://player.example/'));
    expect(otherHeaders.Origin).toBeUndefined();
  });


  it('1. reproduz *.b-cdn.net HLS direto sem headers customizados e gera proxyPlayUrl assinado quando force_proxy !== false', () => {
    expect(isBCdnHost('doce-de-leite-vegano.b-cdn.net')).toBe(true);
    expect(isBCdnHost('VZ-123.B-CDN.NET.')).toBe(true);
    expect(isBCdnHost('b-cdn.net')).toBe(false);
    expect(isBCdnHost('doce-de-leite-vegano.b-cdn.net.evil.com')).toBe(false);
    expect(isBCdnHost('fakeb-cdn.net')).toBe(false);
    expect(isBCdnUrl(BCDN_SAMPLE_URL)).toBe(true);
    expect(isBCdnUrl('ftp://doce-de-leite-vegano.b-cdn.net/stream.m3u8')).toBe(false);

    const direct = normalizeVideoSource(BCDN_SAMPLE_URL, 1);
    expect(direct?.provider).toBe('bcdn');
    expect(direct?.kind).toBe('hls');
    expect(direct?.needsProxy).toBe(false);

    // Somente o endpoint .m confirmado deve ser tratado como manifesto HLS.
    expect(detectSourceKind(BCDN_CUSTOM_MANIFEST_URL)).toBe('hls');
    const customManifest = normalizeVideoSource(BCDN_CUSTOM_MANIFEST_URL, 1);
    expect(customManifest?.provider).toBe('bcdn');
    expect(customManifest?.kind).toBe('hls');
    expect(customManifest?.needsProxy).toBe(false);

    // Somente o endpoint PlayReady que apresentou erro de decodificação é testado via proxy.
    const playReadyDecode = normalizeVideoSource(BCDN_PLAYREADY_DECODE_URL, 1);
    expect(playReadyDecode?.provider).toBe('bcdn');
    expect(playReadyDecode?.kind).toBe('hls');
    expect(playReadyDecode?.needsProxy).toBe(true);
    const playReadyEpisode = buildPublicEpisodeResult(
      makeEpisodeRow({ video_url: BCDN_PLAYREADY_DECODE_URL, force_proxy: true }) as any
    );
    expect(playReadyEpisode.status).toBe('ok');
    if (playReadyEpisode.status === 'ok') {
      expect(playReadyEpisode.episode.sources[0].needsProxy).toBe(true);
      expect(playReadyEpisode.episode.sources[0].playUrl).toMatch(/^\/api\/proxy\/stream\?/);
    }

    // Outros caminhos B-CDN continuam diretos.
    expect(normalizeVideoSource('https://doce-de-leite-vegano.b-cdn.net/sbt/other/playlist.m3u8', 1)?.needsProxy).toBe(false);
    expect(detectSourceKind('https://other.example.test/cdn_stream.m')).toBe('iframe');
    // O proxy inspeciona apenas este manifesto .m; outros endpoints .m continuam fora do fluxo HLS.
    expect(shouldInspectForHlsManifest('application/octet-stream', new URL(BCDN_CUSTOM_MANIFEST_URL))).toBe(true);
    expect(shouldInspectForHlsManifest('application/octet-stream', new URL('https://other.example.test/cdn_stream.m'))).toBe(false);

    // Sem source_referer e force_proxy padrão (true/null): começa direto e expõe proxyPlayUrl assinado para fallback único
    const epDefault = buildPublicEpisodeResult(makeEpisodeRow({ video_url: BCDN_SIGNED_URL }) as any);
    expect(epDefault.status).toBe('ok');
    if (epDefault.status !== 'ok') return;
    const srcDefault = epDefault.episode.sources[0];
    expect(srcDefault.provider).toBe('bcdn');
    expect(srcDefault.needsProxy).toBe(false);
    expect(srcDefault.playUrl).toBe(BCDN_SIGNED_URL);
    expect(srcDefault.proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);

    const parsedFallback = new URL(`http://localhost${srcDefault.proxyPlayUrl}`);
    expect(parsedFallback.searchParams.get('url')).toBe(BCDN_SIGNED_URL);
    expect(
      verifyProxySignature(
        parsedFallback.searchParams.get('url') ?? '',
        parsedFallback.searchParams.get('exp'),
        parsedFallback.searchParams.get('sig')
      )
    ).toBe(true);

    // force_proxy=false explícito: estritamente direto, sem proxyPlayUrl
    const epDirectOnly = buildPublicEpisodeResult(
      makeEpisodeRow({ video_url: BCDN_SIGNED_URL, force_proxy: false }) as any
    );
    expect(epDirectOnly.status).toBe('ok');
    if (epDirectOnly.status !== 'ok') return;
    const srcDirectOnly = epDirectOnly.episode.sources[0];
    expect(srcDirectOnly.needsProxy).toBe(false);
    expect(srcDirectOnly.proxyPlayUrl).toBeUndefined();
    expect(canUseProxyFallback(srcDirectOnly, 'direct', false)).toBe(false);

    // MP4 em *.b-cdn.net não é alterado pelo fluxo HLS
    const bcdnMp4 = normalizeVideoSource('https://cdn.b-cdn.net/video.mp4', 1);
    expect(bcdnMp4?.kind).toBe('mp4');
    expect(bcdnMp4?.provider).toBe('direct');
    expect(bcdnMp4?.needsProxy).toBe(true);
  });

  it('2. envia imediatamente via proxy assinado quando há source_referer no episódio ou headers via pipe', () => {
    // source_referer salvo no banco (necessário para hotlink/referer protection na BunnyCDN)
    const epWithDbReferer = buildPublicEpisodeResult(
      makeEpisodeRow({
        video_url: BCDN_SIGNED_URL,
        force_proxy: false,
        source_referer: 'https://www.anitube.biz/',
      }) as any
    );
    expect(epWithDbReferer.status).toBe('ok');
    if (epWithDbReferer.status !== 'ok') return;
    const srcDbRef = epWithDbReferer.episode.sources[0];
    expect(srcDbRef.provider).toBe('bcdn');
    expect(srcDbRef.needsProxy).toBe(true);
    expect(srcDbRef.playUrl).toMatch(/^\/api\/proxy\/stream\?/);
    expect(srcDbRef.proxyPlayUrl).toBeUndefined();
    expect('rawUrl' in srcDbRef).toBe(false);
    const parsedDbRef = new URL(`http://localhost${srcDbRef.playUrl}`);
    expect(parsedDbRef.searchParams.get('ref')).toBe('https://www.anitube.biz/');
    expect(parsedDbRef.searchParams.get('rsig')).toBeTruthy();

    // Pipe headers explícitos (Referer, Origin, User-Agent)
    const pipedUrl = `${BCDN_SIGNED_URL}|Referer=https://player.example/&Origin=https://player.example&User-Agent=CustomUA/1.0`;
    const epWithPipe = buildPublicEpisodeResult(makeEpisodeRow({ video_url: pipedUrl }) as any);
    expect(epWithPipe.status).toBe('ok');
    if (epWithPipe.status !== 'ok') return;
    const srcPipe = epWithPipe.episode.sources[0];
    expect(srcPipe.needsProxy).toBe(true);
    const parsedPipe = new URL(`http://localhost${srcPipe.playUrl}`);
    expect(parsedPipe.searchParams.get('ref')).toBe('https://player.example/');
    expect(parsedPipe.searchParams.get('orig')).toBe('https://player.example');
    expect(parsedPipe.searchParams.get('ua')).toBe('CustomUA/1.0');
  });

  it('3. proxy preserva Referer, Origin, User-Agent, Range (206) e query assinada em manifesto, playlist e segmentos', async () => {
    const ep = buildPublicEpisodeResult(
      makeEpisodeRow({
        video_url: `${BCDN_SIGNED_URL}|Referer=https://player.example/&Origin=https://player.example&User-Agent=BunnyTestUA/1.0`,
      }) as any
    );
    expect(ep.status).toBe('ok');
    if (ep.status !== 'ok') return;
    const proxyPath = ep.episode.sources[0].playUrl;

    const seenHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    const masterPlaylist = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\n720p/index.m3u8\n';
    const mediaPlaylist = '#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n';
    const fakeTs = new Uint8Array([0x47, 0x40, 0x00, 0x10, 0x00, 0x00]);

    const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push({ url, headers: { ...headers } });
      if (url.includes('playlist.m3u8')) {
        return {
          finalUrl: url,
          response: new Response(masterPlaylist, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
        };
      }
      if (url.includes('720p/index.m3u8')) {
        return {
          finalUrl: url,
          response: new Response(mediaPlaylist, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
        };
      }
      return {
        finalUrl: url,
        response: new Response(fakeTs, {
          status: 206,
          headers: {
            'content-type': 'video/mp2t',
            'content-range': 'bytes 0-5/100',
            'accept-ranges': 'bytes',
          },
        }),
      };
    });

    // Manifesto mestre
    const masterRes = await handleProxyStreamRequest(
      new Request(`http://localhost${proxyPath}`),
      { fetchWithRedirects: fakeFetch }
    );
    expect(masterRes.status).toBe(200);
    const rewrittenMaster = await masterRes.text();
    const variantLine = rewrittenMaster.split('\n').find((l) => l.startsWith('/api/proxy/stream?'))!;
    const variantParsed = new URL(`http://localhost${variantLine}`);
    const variantTarget = new URL(variantParsed.searchParams.get('url')!);
    expect(variantTarget.searchParams.get('token')).toBe('secret-bunny-token');
    expect(variantTarget.searchParams.get('expires')).toBe('1999999999');
    expect(variantTarget.searchParams.get('bcdn_token')).toBe('secret-bcdn-tok');
    expect(variantParsed.searchParams.get('ref')).toBe('https://player.example/');
    expect(variantParsed.searchParams.get('orig')).toBe('https://player.example');
    expect(variantParsed.searchParams.get('ua')).toBe('BunnyTestUA/1.0');

    // Playlist de mídia
    const variantRes = await handleProxyStreamRequest(
      new Request(`http://localhost${variantLine}`),
      { fetchWithRedirects: fakeFetch }
    );
    expect(variantRes.status).toBe(200);
    const rewrittenMedia = await variantRes.text();
    const segLine = rewrittenMedia.split('\n').find((l) => l.startsWith('/api/proxy/stream?'))!;
    const segTarget = new URL(new URL(`http://localhost${segLine}`).searchParams.get('url')!);
    expect(segTarget.searchParams.get('token')).toBe('secret-bunny-token');
    expect(segTarget.searchParams.get('expires')).toBe('1999999999');
    expect(segTarget.searchParams.get('bcdn_token')).toBe('secret-bcdn-tok');

    // Segmento com Range -> 206 Partial Content
    const segRes = await handleProxyStreamRequest(
      new Request(`http://localhost${segLine}`, { headers: { Range: 'bytes=0-5' } }),
      { fetchWithRedirects: fakeFetch }
    );
    expect(segRes.status).toBe(206);
    expect(segRes.headers.get('content-range')).toBe('bytes 0-5/100');
    expect(seenHeaders[0].headers['Referer']).toBe('https://player.example/');
    expect(seenHeaders[0].headers['Origin']).toBe('https://player.example');
    expect(seenHeaders[0].headers['User-Agent']).toBe('BunnyTestUA/1.0');
    expect(seenHeaders[2].headers['Referer']).toBe('https://player.example/');
    expect(seenHeaders[2].headers['Range']).toBe('bytes=0-5');

    // Reescrita direta via rewriteM3u8Playlist mantém parâmetros assinados
    const rewritten = rewriteM3u8Playlist(
      '#EXTM3U\n#EXTINF:4.0,\n720p/seg0.ts\n#EXT-X-ENDLIST',
      BCDN_SIGNED_URL,
      (resolved) => `/api/proxy/stream?url=${encodeURIComponent(resolved)}`
    );
    const line = rewritten.split('\n').find((l) => l.startsWith('/api/proxy/stream?'))!;
    const target = new URL(new URL(`http://localhost${line}`).searchParams.get('url')!);
    expect(target.searchParams.get('token')).toBe('secret-bunny-token');
    expect(target.searchParams.get('expires')).toBe('1999999999');
    expect(target.searchParams.get('bcdn_token')).toBe('secret-bcdn-tok');
  });

  it('4. HTTP 401/403/451 tenta 1 fallback_proxy se houver proxyPlayUrl válido e faz failover sem loop quando esgotado', () => {
    const srcWithFallback = {
      provider: 'bcdn',
      kind: 'hls' as const,
      playUrl: BCDN_SAMPLE_URL,
      proxyPlayUrl: '/api/proxy/stream?url=mock',
    };

    for (const code of [401, 403, 451]) {
      // Direto -> 1 tentativa controlada via proxy (sem retry inútil)
      const directAction = decideHlsErrorAction({
        source: srcWithFallback,
        strategy: 'direct',
        alreadyAttemptedDirect: false,
        alreadyAttemptedProxy: false,
        networkRetriesUsed: 0,
        mediaRecoveriesUsed: 0,
        maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
        diagnostic: {
          category: 'auth_forbidden',
          type: 'networkError',
          details: 'manifestLoadError',
          httpCode: code,
          url: null,
          userMessage: 'Fonte indisponível por restrição de acesso.',
        },
      });
      expect(directAction.action).toBe('fallback_proxy');

      // Após tentar proxy (ou já em estratégia proxy) -> failover imediato, zero loop
      const afterProxyAction = decideHlsErrorAction({
        source: srcWithFallback,
        strategy: 'proxy',
        alreadyAttemptedDirect: false,
        alreadyAttemptedProxy: true,
        networkRetriesUsed: 0,
        mediaRecoveriesUsed: 0,
        maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
        diagnostic: {
          category: 'auth_forbidden',
          type: 'networkError',
          details: 'manifestLoadError',
          httpCode: code,
          url: null,
          userMessage: 'Fonte indisponível por restrição de acesso.',
        },
      });
      expect(afterProxyAction.action).toBe('failover');
    }

    // Sem proxyPlayUrl (ex.: force_proxy=false) -> failover imediato
    const noProxyAction = decideHlsErrorAction({
      source: { provider: 'bcdn', kind: 'hls', playUrl: BCDN_SAMPLE_URL },
      strategy: 'direct',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: false,
      networkRetriesUsed: 0,
      mediaRecoveriesUsed: 0,
      maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
      diagnostic: {
        category: 'auth_forbidden',
        type: 'networkError',
        details: 'manifestLoadError',
        httpCode: 403,
        url: null,
        userMessage: 'Fonte indisponível por restrição de acesso.',
      },
    });
    expect(noProxyAction.action).toBe('failover');
  });

  it('5. erro fatal de manifesto/playlist em direto com proxyPlayUrl faz 1 fallback controlado; 404 faz failover imediato', () => {
    const srcWithFallback = {
      provider: 'bcdn',
      kind: 'hls' as const,
      playUrl: BCDN_SAMPLE_URL,
      proxyPlayUrl: '/api/proxy/stream?url=mock',
    };

    const manifestTimeout = decideHlsErrorAction({
      source: srcWithFallback,
      strategy: 'direct',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: false,
      networkRetriesUsed: 0,
      mediaRecoveriesUsed: 0,
      maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
      diagnostic: {
        category: 'timeout',
        type: 'networkError',
        details: 'manifestLoadTimeOut',
        httpCode: null,
        url: null,
        userMessage: 'Tempo esgotado ao carregar o stream.',
      },
    });
    expect(manifestTimeout.action).toBe('fallback_proxy');

    const notFound = decideHlsErrorAction({
      source: srcWithFallback,
      strategy: 'direct',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: false,
      networkRetriesUsed: 0,
      mediaRecoveriesUsed: 0,
      maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
      diagnostic: {
        category: 'not_found',
        type: 'networkError',
        details: 'manifestLoadError',
        httpCode: 404,
        url: null,
        userMessage: 'Arquivo de vídeo não encontrado nesta fonte.',
      },
    });
    expect(notFound.action).toBe('failover');
  });

  it('6. mantém otimizações HLS.js v1.7.5 (preconnect sem token, LoadPolicies, seek com cancelamento de retry) e remove mensagem antiga sem quebrar fallback', () => {
    const links = getActiveSourcePreconnectLinks([
      {
        provider: 'bcdn',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: BCDN_SIGNED_URL,
      },
    ]);
    expect(links).toEqual([
      { rel: 'preconnect', href: 'https://vz-123.b-cdn.net', crossOrigin: 'anonymous' },
      { rel: 'dns-prefetch', href: 'https://vz-123.b-cdn.net' },
    ]);
    expect(JSON.stringify(links)).not.toContain('secret-bunny-token');
    expect(isBCdnHlsSource({ provider: 'bcdn', kind: 'hls', needsProxy: false, requiresServerResolve: false, playUrl: BCDN_SIGNED_URL })).toBe(true);
    expect(isDirectBCdnHlsSource({ provider: 'bcdn', kind: 'hls', needsProxy: false, requiresServerResolve: false, playUrl: 'https://vz-123.b-cdn.net.evil.com/playlist.m3u8' })).toBe(false);

    expect(BCDN_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxTimeToFirstByteMs).toBe(6000);
    expect(BCDN_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxLoadTimeMs).toBe(10000);
    expect(BCDN_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxTimeToFirstByteMs).toBe(8000);
    expect(BCDN_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxLoadTimeMs).toBe(25000);
    expect(BCDN_HLS_LOAD_POLICIES.fragLoadPolicy.default.errorRetry.maxNumRetry).toBe(2);
    expect(BCDN_HLS_CONFIG.testBandwidth).toBe(false);
    expect(BCDN_HLS_CONFIG.capLevelToPlayerSize).toBe(true);
    expect(BCDN_HLS_CONFIG.startFragPrefetch).toBe(true);
    expect(BCDN_HLS_CONFIG.maxBufferLength).toBe(24);
    expect(BCDN_HLS_CONFIG.maxMaxBufferLength).toBe(45);
    expect(BCDN_HLS_CONFIG.maxBufferSize).toBe(30 * 1000 * 1000);
    expect(BCDN_HLS_CONFIG.backBufferLength).toBe(20);
    expect(BCDN_HLS_CONFIG.maxFragLookUpTolerance).toBe(0.25);
    expect(BCDN_HLS_CONFIG.maxLoadingDelay).toBe(3);
    expect(BCDN_HLS_CONFIG.maxStarvationDelay).toBe(3);

    const tracker = createBCdnStartupTracker(1000);
    tracker.markFirstRequest(1020);
    tracker.markManifestLoaded(1140);
    tracker.markPlaylistLoaded(1210);
    tracker.markFirstFragLoading(1220);
    tracker.markFirstFragLoaded(1380);
    tracker.markFirstFragBuffered(1400);
    tracker.markFirstFrame(1430);
    tracker.markPlaybackStarted(1450);
    expect(tracker.getSnapshot().manifestLoadMs).toBe(140);
    expect(tracker.getSnapshot().playlistLoadMs).toBe(210);
    expect(tracker.getSnapshot().playbackStartMs).toBe(450);

    const segTracker = createSegmentTelemetryTracker({ playStartedAtMs: 1000, deliveryMode: 'direct' });
    const loading = segTracker.onFragLoading({
      nowMs: 1160,
      frag: { type: 'main', level: 0, sn: 0 },
      url: 'https://vz-123.b-cdn.net/abc/seg0.ts?token=SECRET&bcdn_token=HIDE',
    });
    expect(loading.origin).toBe('https://vz-123.b-cdn.net');
    expect(loading.origin).not.toContain('SECRET');
    segTracker.onSeek();
    expect(segTracker.getSnapshot().canceledCount).toBe(1);
    expect(segTracker.getSnapshot().loadedAfterSeekCount).toBe(0);

    // 3 fragmentos consecutivos após o seek com bytes, bytesPerSec e gapFromPrevMs
    for (let i = 0; i < 3; i++) {
      const start = 2000 + i * 500;
      segTracker.onFragLoading({
        nowMs: start,
        frag: { type: 'main', level: 0, sn: 40 + i },
        url: `https://vz-123.b-cdn.net/abc/seg${40 + i}.ts?token=SECRET`,
      });
      const done = segTracker.onFragLoaded({
        nowMs: start + 400,
        frag: { type: 'main', level: 0, sn: 40 + i },
        url: `https://vz-123.b-cdn.net/abc/seg${40 + i}.ts?token=SECRET`,
        bytes: 400_000,
      });
      expect(done.bytes).toBe(400_000);
      expect(done.bytesPerSec).toBe(1_000_000);
      if (i > 0) {
        expect(done.gapFromPrevMs).toBe(500);
      }
    }
    expect(segTracker.getSnapshot().loadedAfterSeekCount).toBe(3);

    const mockBuffered = {
      length: 2,
      start: (i: number) => (i === 0 ? 0 : 238),
      end: (i: number) => (i === 0 ? 64 : 256),
    };
    expect(getForwardBufferSeconds(mockBuffered, 240)).toBe(16);
    expect(getForwardBufferSeconds(mockBuffered, 100)).toBe(0);
    expect(getSafeRequestOrigin('/api/proxy/stream?url=https%3A%2F%2Fvz-123.b-cdn.net%2Fseg0.ts%3Ftoken%3DSECRET')).toBe('proxy:https://vz-123.b-cdn.net');

    expect(isFragmentStaleForSeek({ start: 56, end: 62 }, 300)).toBe(true);
    expect(isFragmentStaleForSeek({ start: 298, end: 304 }, 300)).toBe(false);
    expect(doesFragmentCoverTime({ start: 298, end: 304 }, 300)).toBe(true);

    vi.useFakeTimers();
    try {
      const startLoad = vi.fn();
      const onFailover = vi.fn();
      let currentPos = 60;
      const controller = createHlsRecoveryController({
        source: { provider: 'bcdn', kind: 'hls', playUrl: BCDN_SAMPLE_URL },
        strategy: 'direct',
        alreadyAttemptedDirect: false,
        maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
        getRetryStartPosition: () => currentPos,
        hls: { startLoad, recoverMediaError: vi.fn() },
        onFallbackDirect: vi.fn(),
        onFailover,
      });

      expect(controller.handleFatalError({ type: 'networkError', details: 'fragLoadTimeOut' })?.action).toBe('retry_load');
      currentPos = 300;
      expect(controller.cancelPendingRetry()).toBe(true);
      vi.advanceTimersByTime(2000);
      expect(startLoad).not.toHaveBeenCalled();

      expect(controller.handleFatalError({ type: 'networkError', details: 'fragLoadTimeOut' })?.action).toBe('failover');
      expect(onFailover).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).not.toContain('Tentando reprodução via proxy do servidor...');
    expect(playerSource).toContain("switchReason: 'proxy_fallback'");
    expect(playerSource).toContain('url: source.proxyPlayUrl');
    expect(playerSource).toContain('isBCdnHlsSource(activeSource)');
    expect(playerSource).toContain("strategy: activeSource.needsProxy ? 'proxy' : 'direct'");
  });

  it('7. preserva integralmente AniStream, Latencywriter e remote_control.php', () => {
    const anistream = normalizeVideoSource(ANISTREAM_URL, 1);
    expect(anistream?.provider).toBe('anistream');
    expect(anistream?.needsProxy).toBe(false);

    const lw = normalizeVideoSource(LW_URL, 2);
    expect(lw?.provider).toBe('latencywriter');
    expect(lw?.needsProxy).toBe(false);

    const rc = normalizeVideoSource(REMOTE_CONTROL_URL, 3);
    expect(rc?.provider).toBe('remote_control');
    expect(rc?.kind).toBe('mp4');
    expect(rc?.needsProxy).toBe(false);

    const lwEp = buildPublicEpisodeResult(makeEpisodeRow({ video_url: LW_URL, force_proxy: true }) as any);
    expect(lwEp.status).toBe('ok');
    if (lwEp.status !== 'ok') return;
    expect(lwEp.episode.sources[0].proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);
    expect(canUseProxyFallback(lwEp.episode.sources[0], 'direct', false)).toBe(true);
  });

  it('8. proxy encaminha AbortSignal e usa timeout de 12s exclusivamente para *.b-cdn.net sem afetar outras fontes', async () => {
    const bcdnEp = buildPublicEpisodeResult(
      makeEpisodeRow({
        video_url: `${BCDN_SIGNED_URL}|Referer=https://player.example/`,
      }) as any
    );
    expect(bcdnEp.status).toBe('ok');
    if (bcdnEp.status !== 'ok') return;
    const bcdnProxyPath = bcdnEp.episode.sources[0].playUrl;

    const controller = new AbortController();
    let seenBcdnInit: (RequestInit & { timeoutMs?: number }) | undefined;
    const bcdnRes = await handleProxyStreamRequest(
      new Request(`http://localhost${bcdnProxyPath}`, { signal: controller.signal }),
      {
        fetchWithRedirects: async (url, init) => {
          seenBcdnInit = init;
          return {
            finalUrl: url,
            response: new Response('#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST', {
              status: 200,
              headers: { 'content-type': 'application/vnd.apple.mpegurl' },
            }),
          };
        },
      }
    );
    expect(bcdnRes.status).toBe(200);
    expect(seenBcdnInit?.timeoutMs).toBe(12000);
    expect(seenBcdnInit?.signal).toBeDefined();

    // Se o cliente já abortou (ex.: seek 1m -> 4m), não dispara fetch upstream nem loop de Referer
    const abortedController = new AbortController();
    abortedController.abort();
    const fetchOnAborted = vi.fn();
    const abortedRes = await handleProxyStreamRequest(
      new Request(`http://localhost${bcdnProxyPath}`, { signal: abortedController.signal }),
      { fetchWithRedirects: fetchOnAborted }
    );
    expect(fetchOnAborted).not.toHaveBeenCalled();
    expect(abortedRes.status).toBe(502);

    // Outras fontes (ex.: Latencywriter) mantêm timeout padrão de 30s intacto
    const lwEp = buildPublicEpisodeResult(
      makeEpisodeRow({
        video_url: LW_URL,
        source_referer: 'https://player.example/',
      }) as any
    );
    expect(lwEp.status).toBe('ok');
    if (lwEp.status !== 'ok') return;
    let seenLwInit: (RequestInit & { timeoutMs?: number }) | undefined;
    await handleProxyStreamRequest(new Request(`http://localhost${lwEp.episode.sources[0].playUrl}`), {
      fetchWithRedirects: async (url, init) => {
        seenLwInit = init;
        return {
          finalUrl: url,
          response: new Response('#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST', {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
        };
      },
    });
    expect(seenLwInit?.timeoutMs).toBe(30000);
  });

  it('9. proxy transmite segmentos *.b-cdn.net progressivamente e isola AbortSignal por requisição', async () => {
    const seg2ProxyPath = buildSignedProxyPath(
      'https://vz-123.b-cdn.net/abc/seg41.ts?token=tok2&expires=1999999999',
      undefined,
      Math.floor(Date.now() / 1000),
      1,
      'https://player.example/'
    );

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let emitSecondChunk: (() => void) | null = null;
    const chunk1 = new Uint8Array([0x47, 0x40, 0x00, 0x10]);
    const chunk2 = new Uint8Array([0x47, 0x41, 0x00, 0x11]);

    const progressiveRes = await handleProxyStreamRequest(
      new Request(`http://localhost${seg2ProxyPath}`, { signal: ac2.signal }),
      {
        fetchWithRedirects: async (url) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk1);
              emitSecondChunk = () => {
                controller.enqueue(chunk2);
                controller.close();
              };
            },
          });
          return {
            finalUrl: url,
            response: new Response(stream, {
              status: 200,
              headers: { 'content-type': 'video/mp2t' },
            }),
          };
        },
      }
    );
    expect(progressiveRes.status).toBe(200);
    const reader = progressiveRes.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(chunk1);

    // Abortar uma requisição obsoleta (seg40) NÃO interrompe a leitura progressiva de seg41
    ac1.abort();
    expect(ac2.signal.aborted).toBe(false);
    emitSecondChunk!();
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(second.value).toEqual(chunk2);
    const end = await reader.read();
    expect(end.done).toBe(true);
  });

  it('10. EpisodePlayer registra telemetria sanitizada de stall, erros não fatais e estabilidade 15s pós-seek para B-CDN', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('[Hikari Player Telemetry][B-CDN] Erro não fatal HLS.js');
    expect(playerSource).toContain('[Hikari Player Telemetry][B-CDN] Waiting/Stall');
    expect(playerSource).toContain('[Hikari Player Telemetry][B-CDN] Buffer pós-seek');
    expect(playerSource).toContain('[Hikari Player Telemetry][B-CDN] Post-seek 15s');
    expect(playerSource).toContain('bytesPerSec: rec.bytesPerSec');
    expect(playerSource).toContain('gapFromPrevMs: rec.gapFromPrevMs');
  });
});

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
  getSafeRequestOrigin,
  isBCdnHlsSource,
  isDirectBCdnHlsSource,
  isFragmentStaleForSeek,
} from '@/lib/hls-playback';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import { rewriteM3u8Playlist } from '@/lib/proxy-signing';
import { isBCdnHost, isBCdnUrl, normalizeVideoSource } from '@/lib/video-sources';

const BCDN_SAMPLE_URL =
  'https://doce-de-leite-vegano.b-cdn.net/sbt/f-cdn/google/node/playready/a-3/id/73223/2/04-dub/cdn_stream.m3u8';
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

describe('B-CDN (*.b-cdn.net) HLS direto, sem fallback indevido, startup e seek', () => {
  it('1. classifica exclusivamente subdomínios válidos *.b-cdn.net HLS como provider bcdn direto', () => {
    expect(isBCdnHost('doce-de-leite-vegano.b-cdn.net')).toBe(true);
    expect(isBCdnHost('VZ-123.B-CDN.NET.')).toBe(true);
    expect(isBCdnHost('b-cdn.net')).toBe(false);
    expect(isBCdnHost('doce-de-leite-vegano.b-cdn.net.evil.com')).toBe(false);
    expect(isBCdnHost('fakeb-cdn.net')).toBe(false);
    expect(isBCdnUrl(BCDN_SAMPLE_URL)).toBe(true);
    expect(isBCdnUrl('ftp://doce-de-leite-vegano.b-cdn.net/stream.m3u8')).toBe(false);

    const direct = normalizeVideoSource(BCDN_SAMPLE_URL, 1);
    expect(direct?.kind).toBe('hls');
    expect(direct?.provider).toBe('bcdn');
    expect(direct?.needsProxy).toBe(false);
    expect(direct?.requiresServerResolve).toBe(false);
    expect(direct?.formatLabel).toBe('B-CDN · HLS');

    // URL com headers customizados explícitos via pipe continua utilizando proxy
    const piped = normalizeVideoSource(`${BCDN_SAMPLE_URL}|Referer=https://site.example/`, 1);
    expect(piped?.provider).toBe('bcdn');
    expect(piped?.needsProxy).toBe(true);

    // MP4 em *.b-cdn.net não é alterado pelo fluxo exclusivo HLS
    const bcdnMp4 = normalizeVideoSource('https://cdn.b-cdn.net/video.mp4', 1);
    expect(bcdnMp4?.kind).toBe('mp4');
    expect(bcdnMp4?.provider).toBe('direct');
    expect(bcdnMp4?.needsProxy).toBe(true);
  });

  it('2. entrega *.b-cdn.net HLS direto sem proxyPlayUrl automático mesmo com force_proxy=true ou source_referer genérico', () => {
    const publicEp = buildPublicEpisodeResult(
      makeEpisodeRow({
        video_url: BCDN_SIGNED_URL,
        force_proxy: true,
        source_referer: 'https://legacy-referer.example/',
      }) as any
    );
    expect(publicEp.status).toBe('ok');
    if (publicEp.status !== 'ok') return;

    const src = publicEp.episode.sources[0];
    expect(src.provider).toBe('bcdn');
    expect(src.kind).toBe('hls');
    expect(src.needsProxy).toBe(false);
    expect(src.playUrl).toBe(BCDN_SIGNED_URL);
    expect(src.proxyPlayUrl).toBeUndefined();

    // Sem proxyPlayUrl automático, não há redirecionamento indevido para /api/proxy/stream
    expect(canUseProxyFallback(src, 'direct', false)).toBe(false);
  });

  it('3. preserva tokens e parâmetros assinados (token, expires, bcdn_token) no modo direto e na reescrita M3U8', () => {
    const publicEp = buildPublicEpisodeResult(makeEpisodeRow({ video_url: BCDN_SIGNED_URL }) as any);
    expect(publicEp.status).toBe('ok');
    if (publicEp.status !== 'ok') return;
    const directUrl = new URL(publicEp.episode.sources[0].playUrl);
    expect(directUrl.searchParams.get('token')).toBe('secret-bunny-token');
    expect(directUrl.searchParams.get('expires')).toBe('1999999999');
    expect(directUrl.searchParams.get('bcdn_token')).toBe('secret-bcdn-tok');

    const rewritten = rewriteM3u8Playlist(
      '#EXTM3U\n#EXTINF:4.0,\n720p/seg0.ts\n#EXT-X-ENDLIST',
      BCDN_SIGNED_URL,
      (resolved) => `/api/proxy/stream?url=${encodeURIComponent(resolved)}`
    );
    const line = rewritten.split('\n').find((l) => l.startsWith('/api/proxy/stream?'))!;
    const targetParam = new URL(`http://localhost${line}`).searchParams.get('url')!;
    const target = new URL(targetParam);
    expect(target.searchParams.get('token')).toBe('secret-bunny-token');
    expect(target.searchParams.get('expires')).toBe('1999999999');
    expect(target.searchParams.get('bcdn_token')).toBe('secret-bcdn-tok');
  });

  it('4. quando proxyPlayUrl é explicitamente fornecido e há falha não-403 persistente, permite no máximo 1 fallback controlado sem loop', () => {
    const explicitFallbackSrc = {
      provider: 'bcdn',
      kind: 'hls' as const,
      playUrl: BCDN_SAMPLE_URL,
      proxyPlayUrl: '/api/proxy/stream?url=mock',
    };

    expect(canUseProxyFallback(explicitFallbackSrc, 'direct', false)).toBe(true);
    expect(canUseProxyFallback(explicitFallbackSrc, 'direct', true)).toBe(false);
    expect(canUseProxyFallback(explicitFallbackSrc, 'proxy', false)).toBe(false);

    // Timeout de manifesto em bcdn tenta 1 retry direto antes de fallback_proxy
    const firstTimeout = decideHlsErrorAction({
      source: explicitFallbackSrc,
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
    expect(firstTimeout.action).toBe('retry_load');

    // Após esgotar o retry direto, realiza 1 tentativa controlada via proxy
    const afterExhausted = decideHlsErrorAction({
      source: explicitFallbackSrc,
      strategy: 'direct',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: false,
      networkRetriesUsed: 1,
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
    expect(afterExhausted.action).toBe('fallback_proxy');

    // Após tentativa única via proxy, vai direto para failover (sem loop)
    const afterProxy = decideHlsErrorAction({
      source: explicitFallbackSrc,
      strategy: 'proxy',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: true,
      networkRetriesUsed: 1,
      mediaRecoveriesUsed: 0,
      maxNetworkRetries: BCDN_MAX_RECOVERY_RETRIES,
      diagnostic: {
        category: 'network',
        type: 'networkError',
        details: 'manifestLoadError',
        httpCode: null,
        url: null,
        userMessage: 'Falha de rede ao carregar a transmissão HLS.',
      },
    });
    expect(afterProxy.action).toBe('failover');
  });

  it('5. HTTP 401/403/451 em *.b-cdn.net faz failover imediato sem retries e sem acionar fallback_proxy', () => {
    for (const code of [401, 403, 451]) {
      const action = decideHlsErrorAction({
        source: {
          provider: 'bcdn',
          kind: 'hls',
          playUrl: BCDN_SAMPLE_URL,
          proxyPlayUrl: '/api/proxy/stream?url=mock',
        },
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
      expect(action.action).toBe('failover');
    }
  });

  it('6. mantém preconnect/dns-prefetch sem tokens, LoadPolicies v1.7.5, telemetria sanitizada e seek com descarte de fragmentos obsoletos', () => {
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

    expect(BCDN_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxTimeToFirstByteMs).toBe(5000);
    expect(BCDN_HLS_LOAD_POLICIES.manifestLoadPolicy.default.maxLoadTimeMs).toBe(8000);
    expect(BCDN_HLS_LOAD_POLICIES.fragLoadPolicy.default.maxLoadTimeMs).toBe(18000);
    expect(BCDN_HLS_CONFIG.maxLoadingDelay).toBe(2);
    expect(BCDN_HLS_CONFIG.maxStarvationDelay).toBe(2);

    const tracker = createBCdnStartupTracker(1000);
    tracker.markFirstRequest(1020);
    tracker.markManifestLoaded(1140);
    tracker.markFirstFragLoading(1160);
    tracker.markFirstFragLoaded(1380);
    tracker.markFirstFragBuffered(1400);
    tracker.markFirstFrame(1430);
    tracker.markPlaybackStarted(1450);
    expect(tracker.getSnapshot().playbackStartMs).toBe(450);

    const segTracker = createSegmentTelemetryTracker({ playStartedAtMs: 1000, deliveryMode: 'direct' });
    const loading = segTracker.onFragLoading({
      nowMs: 1160,
      frag: { type: 'main', level: 0, sn: 0 },
      url: 'https://vz-123.b-cdn.net/abc/seg0.ts?token=SECRET&bcdn_token=HIDE',
    });
    expect(loading.origin).toBe('https://vz-123.b-cdn.net');
    expect(loading.origin).not.toContain('SECRET');
    expect(getSafeRequestOrigin('/api/proxy/stream?url=https%3A%2F%2Fvz-123.b-cdn.net%2Fseg0.ts%3Ftoken%3DSECRET')).toBe('proxy:https://vz-123.b-cdn.net');

    // Seek 1m -> 5m: descarta fragmentos antigos e cancela retry pendente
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
  });

  it('7. remove a mensagem visível "Tentando reprodução via proxy do servidor..." do EpisodePlayer', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).not.toContain('Tentando reprodução via proxy do servidor...');
  });

  it('8. preserva integralmente AniStream, Latencywriter e remote_control.php', () => {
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

    // Latencywriter mantém fallback_proxy automático via force_proxy quando direto falha com 403
    const lwEp = buildPublicEpisodeResult(makeEpisodeRow({ video_url: LW_URL, force_proxy: true }) as any);
    expect(lwEp.status).toBe('ok');
    if (lwEp.status !== 'ok') return;
    expect(lwEp.episode.sources[0].proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);
    expect(canUseProxyFallback(lwEp.episode.sources[0], 'direct', false)).toBe(true);
  });
});

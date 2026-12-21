import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlayerEpisode } from '@/lib/db';
import {
  canUseDirectMaximaimgFallback,
  canUseProxyFallback,
  createHlsRecoveryController,
} from '@/lib/hls-playback';
import {
  buildPublicEpisodeResult,
  requiresKnownUpstreamReferer,
} from '@/lib/server-fns';
import { normalizeVideoSource } from '@/lib/video-sources';

const ORIGINAL_SESSION_SECRET = process.env.PLAYER_SESSION_SECRET;
const ORIGINAL_REFERER_MAP = process.env.PLAYER_REFERER_MAP;

function makeEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  return {
    id: 'ep_direct_opt_01',
    title: 'Episódio Teste Direto',
    anime_name: 'Anime Teste',
    episode_number: '1',
    episode_title: 'Episódio 1',
    poster_url: null,
    video_url: null,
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
    source_referer: null,
    source_referer_2: null,
    source_referer_3: null,
    source_referer_4: null,
    source_referer_5: null,
    force_proxy: null,
    force_proxy_2: null,
    force_proxy_3: null,
    force_proxy_4: null,
    force_proxy_5: null,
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
    is_active: true,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  } as PlayerEpisode;
}

afterEach(() => {
  if (ORIGINAL_SESSION_SECRET === undefined) {
    delete process.env.PLAYER_SESSION_SECRET;
  } else {
    process.env.PLAYER_SESSION_SECRET = ORIGINAL_SESSION_SECRET;
  }
  if (ORIGINAL_REFERER_MAP === undefined) {
    delete process.env.PLAYER_REFERER_MAP;
  } else {
    process.env.PLAYER_REFERER_MAP = ORIGINAL_REFERER_MAP;
  }
});

describe('Etapa 4 — Otimização de fontes diretas (MP4/WebM/HLS)', () => {
  it('1. MP4 genérico sem headers personalizados usa URL direta com proxyPlayUrl para fallback único', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    const mp4Url = 'https://media.example.org/videos/ep01.mp4';
    const result = buildPublicEpisodeResult(makeEpisode({ video_url: mp4Url }));

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    const src = result.episode.sources[0];
    expect(src?.provider).toBe('direct');
    expect(src?.kind).toBe('mp4');
    expect(src?.needsProxy).toBe(false);
    expect(src?.playUrl).toBe(mp4Url);
    if (src && !src.needsProxy) {
      expect(src.proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);
    }
  });

  it('2. WebM genérico sem headers personalizados usa URL direta com proxyPlayUrl para fallback único', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    const webmUrl = 'https://media.example.org/videos/ep01.webm';
    const result = buildPublicEpisodeResult(makeEpisode({ video_url: webmUrl }));

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    const src = result.episode.sources[0];
    expect(src?.provider).toBe('direct');
    expect(src?.kind).toBe('webm');
    expect(src?.needsProxy).toBe(false);
    expect(src?.playUrl).toBe(webmUrl);
    if (src && !src.needsProxy) {
      expect(src.proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);
    }
  });

  it('3. HLS genérico permanece no proxy por padrão (CORS desconhecido) e usa direta apenas com force_proxy=false', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    const hlsUrl = 'https://unknown-hls.example.org/stream/master.m3u8';

    const defaultRes = buildPublicEpisodeResult(
      makeEpisode({ video_url: hlsUrl, force_proxy: null })
    );
    expect(defaultRes.status).toBe('ok');
    if (defaultRes.status === 'ok') {
      const src = defaultRes.episode.sources[0];
      expect(src?.provider).toBe('hls');
      expect(src?.needsProxy).toBe(true);
      expect(src?.playUrl).toMatch(/^\/api\/proxy\/stream\?/);
    }

    const explicitDirectRes = buildPublicEpisodeResult(
      makeEpisode({ video_url: hlsUrl, force_proxy: false })
    );
    expect(explicitDirectRes.status).toBe('ok');
    if (explicitDirectRes.status === 'ok') {
      const src = explicitDirectRes.episode.sources[0];
      expect(src?.provider).toBe('hls');
      expect(src?.needsProxy).toBe(false);
      expect(src?.playUrl).toBe(hlsUrl);
    }
  });

  it('4. fontes que exigem proxy continuam usando proxy (headers, force_proxy=true, hosts com regra de Referer, R2 e Google Video)', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    process.env.PLAYER_REFERER_MAP = JSON.stringify({
      'custom-ref.example.net': 'https://origin.example.net/',
    });

    const cases: Array<Partial<PlayerEpisode>> = [
      { video_url: 'https://media.example.org/ep01.mp4', force_proxy: true },
      {
        video_url: 'https://media.example.org/ep01.mp4',
        source_referer: 'https://media.example.org/',
      },
      { video_url: 'https://media.example.org/ep01.mp4|Referer=https://site.example.org/' },
      { video_url: 'https://cdn-s02.example.org/ep01.mp4' },
      { video_url: 'https://static.anidrive.click/ep01.mp4' },
      { video_url: 'https://custom-ref.example.net/ep01.mp4' },
      {
        video_url:
          'https://acct123.r2.cloudflarestorage.com/private/ep01.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef',
      },
      {
        video_url:
          'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1999999999&sig=abc',
      },
    ];

    for (const override of cases) {
      const res = buildPublicEpisodeResult(makeEpisode(override));
      expect(res.status).toBe('ok');
      if (res.status !== 'ok') continue;
      const src = res.episode.sources[0];
      expect(src?.needsProxy).toBe(true);
      expect(src?.playUrl).toMatch(/^\/api\/proxy\/stream\?/);
    }

    expect(requiresKnownUpstreamReferer('https://media.example.org/ep01.mp4')).toBe(false);
    expect(requiresKnownUpstreamReferer('https://cdn-s01.example.org/ep01.mp4')).toBe(true);
    expect(requiresKnownUpstreamReferer('https://custom-ref.example.net/ep01.mp4')).toBe(true);
  });

  it('5. Mywallpaper e Maximaimg permanecem inalterados no proxy', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';

    const mywallpaperUrl =
      'https://cdn-s01.mywallpaper-4k-image.net/stream/anime/01/index.m3u8';
    const maximaimgUrl = 'https://cdn.maximaimg.online/stream/anime/01/index.m3u8';

    const res = buildPublicEpisodeResult(
      makeEpisode({
        video_url: mywallpaperUrl,
        video_url_2: maximaimgUrl,
      })
    );
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;

    const [mw, mx] = res.episode.sources;
    expect(mw?.provider).toBe('mywallpaper');
    expect(mw?.needsProxy).toBe(true);
    expect(mw?.playUrl).toMatch(/^\/api\/proxy\/stream\?/);

    expect(mx?.provider).toBe('maximaimg');
    expect(mx?.needsProxy).toBe(true);
    expect(mx?.playUrl).toMatch(/^\/api\/proxy\/stream\?/);
  });

  it('6. Latencywriter com headers personalizados continua usando proxy e sem headers usa direto com fallback', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    const lwUrl =
      'https://s1.latencywriter-uplink.com/engine/hls2/01/index-v1.m3u8?token=abc';

    const withHeaders = buildPublicEpisodeResult(
      makeEpisode({
        video_url: `${lwUrl}|Referer=https://origin.example.org/`,
      })
    );
    expect(withHeaders.status).toBe('ok');
    if (withHeaders.status === 'ok') {
      const src = withHeaders.episode.sources[0];
      expect(src?.provider).toBe('latencywriter');
      expect(src?.needsProxy).toBe(true);
      expect(src?.playUrl).toMatch(/^\/api\/proxy\/stream\?/);
    }

    const withoutHeaders = buildPublicEpisodeResult(makeEpisode({ video_url: lwUrl }));
    expect(withoutHeaders.status).toBe('ok');
    if (withoutHeaders.status === 'ok') {
      const src = withoutHeaders.episode.sources[0];
      expect(src?.provider).toBe('latencywriter');
      expect(src?.needsProxy).toBe(false);
      expect(src?.playUrl).toBe(lwUrl);
      if (src && !src.needsProxy) {
        expect(src.proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);
      }
    }
  });

  it('7. Bunny mantém resolução server-side sem usar proxy de stream', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    const bunnyUrl = 'https://player.mediadelivery.net/embed/12345/video-abc';

    const res = buildPublicEpisodeResult(makeEpisode({ video_url: bunnyUrl }));
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;

    const src = res.episode.sources[0];
    expect(src?.provider).toBe('bunny');
    expect(src?.kind).toBe('bunny');
    expect(src?.requiresServerResolve).toBe(true);
    expect(src?.needsProxy).toBe(false);
    expect(normalizeVideoSource(bunnyUrl, 1)?.requiresServerResolve).toBe(true);
  });

  it('8. falha de fonte direta respeita fallback único (sem emitir proxyPlayUrl quando force_proxy=false)', () => {
    process.env.PLAYER_SESSION_SECRET = 'test-session-secret-direct-opt';
    const mp4Url = 'https://media.example.org/videos/ep02.mp4';

    const disabledProxyRes = buildPublicEpisodeResult(
      makeEpisode({ video_url: mp4Url, force_proxy: false })
    );
    expect(disabledProxyRes.status).toBe('ok');
    if (disabledProxyRes.status === 'ok') {
      const src = disabledProxyRes.episode.sources[0];
      expect(src?.needsProxy).toBe(false);
      if (src && !src.needsProxy) {
        expect(src.proxyPlayUrl).toBeUndefined();
      }
    }

    expect(
      canUseProxyFallback(
        {
          provider: 'latencywriter',
          kind: 'hls',
          playUrl: 'https://s1.latencywriter-uplink.com/engine/hls2/01/master.m3u8',
          proxyPlayUrl: '/api/proxy/stream?url=test&sig=abc',
        },
        'direct',
        false
      )
    ).toBe(true);

    expect(
      canUseDirectMaximaimgFallback(
        {
          provider: 'maximaimg',
          kind: 'hls',
          resolvedUrl: 'https://cdn.maximaimg.online/stream/master.m3u8',
          playUrl: '/api/proxy/stream?url=test&sig=abc',
        },
        'proxy',
        false
      )
    ).toBe(true);
  });

  it('9. não ocorre fallback infinito nem duplicação de tentativas (MP4 direto e HLS)', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );

    expect(playerSource).toContain("activeSource.provider === 'direct'");
    expect(playerSource).toContain(
      "resolvedRuntime?.mode === 'video' &&\n                  resolvedRuntime.strategy === 'direct' &&\n                  !attemptedProxySlotsRef.current.has(activeSource.slot)"
    );

    let proxyFallbacks = 0;
    let failovers = 0;
    const hlsSource = {
      provider: 'latencywriter',
      kind: 'hls' as const,
      resolvedUrl: 'https://s1.latencywriter-uplink.com/engine/hls2/01/master.m3u8',
      playUrl: 'https://s1.latencywriter-uplink.com/engine/hls2/01/master.m3u8',
      proxyPlayUrl: '/api/proxy/stream?url=test&sig=abc',
    };

    const firstAttempt = createHlsRecoveryController({
      source: hlsSource,
      strategy: 'direct',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: false,
      hls: { startLoad: () => {}, recoverMediaError: () => {} },
      onFallbackDirect: () => {},
      onFallbackProxy: () => {
        proxyFallbacks += 1;
      },
      onFailover: () => {
        failovers += 1;
      },
    });
    firstAttempt.handleFatalError({
      type: 'networkError',
      details: 'manifestLoadError',
      fatal: true,
      response: { code: 403 },
    });
    expect(proxyFallbacks).toBe(1);
    expect(failovers).toBe(0);

    const secondAttempt = createHlsRecoveryController({
      source: hlsSource,
      strategy: 'proxy',
      alreadyAttemptedDirect: false,
      alreadyAttemptedProxy: true,
      maxNetworkRetries: 0,
      hls: { startLoad: () => {}, recoverMediaError: () => {} },
      onFallbackDirect: () => {},
      onFallbackProxy: () => {
        proxyFallbacks += 1;
      },
      onFailover: () => {
        failovers += 1;
      },
    });
    const secondDecision = secondAttempt.handleFatalError({
      type: 'networkError',
      details: 'manifestLoadError',
      fatal: true,
      response: { code: 403 },
    });
    expect(secondDecision?.action).toBe('failover');
    expect(proxyFallbacks).toBe(1);
    expect(failovers).toBe(1);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { extractBunnyHlsFromHtml } from '@/lib/bunny';
import {
  BUNNY_CACHE_MAX_TTL_MS,
  BUNNY_EXPIRY_SAFETY_MARGIN_MS,
  buildBunnyResolutionCacheKey,
  computeBunnyCacheTtlMs,
  createBunnyResolutionCache,
  type BunnyResolutionPayload,
} from '@/lib/bunny-resolution-cache';
import { normalizeVideoSource } from '@/lib/video-sources';

const BUNNY_EMBED_A = 'https://player.mediadelivery.net/embed/12345/video-aaa';
const BUNNY_EMBED_B = 'https://player.mediadelivery.net/embed/12345/video-bbb';
const BUNNY_HLS_A = 'https://vz-abc123.b-cdn.net/video-aaa/playlist.m3u8';
const BUNNY_HLS_B = 'https://vz-abc123.b-cdn.net/video-bbb/playlist.m3u8';

describe('Etapa 5 — Cache client-side de resolução Bunny', () => {
  it('1. mesma fonte e mesmos parâmetros reutilizam cache e deduplicam chamadas em voo', async () => {
    let now = 1_700_000_000_000;
    const cache = createBunnyResolutionCache({ nowMs: () => now });
    const fetcher = vi.fn(async (): Promise<BunnyResolutionPayload> => {
      await Promise.resolve();
      return { ok: true, hlsUrl: BUNNY_HLS_A, embedUrl: BUNNY_EMBED_A };
    });
    const key = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      quality: '720p',
      url: BUNNY_EMBED_A,
    });

    const [r1, r2] = await Promise.all([
      cache.resolve(key, fetcher, { requestUrl: BUNNY_EMBED_A }),
      cache.resolve(key, fetcher, { requestUrl: BUNNY_EMBED_A }),
    ]);
    const r3 = await cache.resolve(key, fetcher, { requestUrl: BUNNY_EMBED_A });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(r2);
    expect(r3.hlsUrl).toBe(BUNNY_HLS_A);
  });

  it('2. fontes diferentes (URL ou slot) não compartilham cache', async () => {
    const cache = createBunnyResolutionCache();
    let calls = 0;
    const fetcherA = async (): Promise<BunnyResolutionPayload> => {
      calls += 1;
      return { ok: true, hlsUrl: BUNNY_HLS_A, embedUrl: BUNNY_EMBED_A };
    };
    const fetcherB = async (): Promise<BunnyResolutionPayload> => {
      calls += 1;
      return { ok: true, hlsUrl: BUNNY_HLS_B, embedUrl: BUNNY_EMBED_B };
    };

    const keySlot1UrlA = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_A,
    });
    const keySlot2UrlA = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 2,
      url: BUNNY_EMBED_A,
    });
    const keySlot1UrlB = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_B,
    });

    await cache.resolve(keySlot1UrlA, fetcherA);
    await cache.resolve(keySlot2UrlA, fetcherA);
    const resB = await cache.resolve(keySlot1UrlB, fetcherB);

    expect(calls).toBe(3);
    expect(resB.hlsUrl).toBe(BUNNY_HLS_B);
  });

  it('3. episódios diferentes não compartilham resultados', async () => {
    const cache = createBunnyResolutionCache();
    const fetcher = vi.fn(async (): Promise<BunnyResolutionPayload> => ({
      ok: true,
      hlsUrl: BUNNY_HLS_A,
      embedUrl: BUNNY_EMBED_A,
    }));

    const keyEp1 = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_A,
    });
    const keyEp2 = buildBunnyResolutionCacheKey({
      episodeId: 'ep_02',
      slot: 1,
      url: BUNNY_EMBED_A,
    });

    await cache.resolve(keyEp1, fetcher);
    await cache.resolve(keyEp2, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(2);
  });

  it('4. qualidades diferentes não reutilizam resolução incorreta', async () => {
    const cache = createBunnyResolutionCache();
    const fetcher = vi.fn(async (): Promise<BunnyResolutionPayload> => ({
      ok: true,
      hlsUrl: BUNNY_HLS_A,
      embedUrl: BUNNY_EMBED_A,
    }));

    const key720 = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      quality: '720p',
      url: BUNNY_EMBED_A,
    });
    const key1080 = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      quality: '1080p',
      url: BUNNY_EMBED_A,
    });

    await cache.resolve(key720, fetcher);
    await cache.resolve(key1080, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('5. URLs expiradas, próximas de expirar ou com token opaco sem timestamp não são reutilizadas', async () => {
    let now = 1_700_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const cache = createBunnyResolutionCache({ nowMs: () => now });

    // Token com expiração em 180s -> TTL = 180s - 60s = 120s
    const expSoonUrl = `${BUNNY_HLS_A}?token=abc&expires=${nowSec + 180}`;
    const ttlSoon = computeBunnyCacheTtlMs(
      { ok: true, hlsUrl: expSoonUrl, embedUrl: BUNNY_EMBED_A },
      now
    );
    expect(ttlSoon).toBe(180_000 - BUNNY_EXPIRY_SAFETY_MARGIN_MS);

    // Token já dentro da margem de segurança (<= 60s) -> não armazena
    const tooCloseUrl = `${BUNNY_HLS_A}?token=abc&expires=${nowSec + 30}`;
    expect(
      computeBunnyCacheTtlMs(
        { ok: true, hlsUrl: tooCloseUrl, embedUrl: BUNNY_EMBED_A },
        now
      )
    ).toBe(0);

    // Token opaco sem timestamp numérico -> não armazena
    const opaqueTokenUrl = `${BUNNY_HLS_A}?bcdn_token=opaque123`;
    expect(
      computeBunnyCacheTtlMs(
        { ok: true, hlsUrl: opaqueTokenUrl, embedUrl: BUNNY_EMBED_A },
        now
      )
    ).toBe(0);

    // Após vencer o TTL, nova resolução é executada
    const fetcher = vi.fn(async (): Promise<BunnyResolutionPayload> => ({
      ok: true,
      hlsUrl: expSoonUrl,
      embedUrl: BUNNY_EMBED_A,
    }));
    const key = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_A,
    });
    await cache.resolve(key, fetcher);
    now += 121_000;
    await cache.resolve(key, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Sem expiração nem token -> TTL conservador de 5 min
    expect(
      computeBunnyCacheTtlMs(
        { ok: true, hlsUrl: BUNNY_HLS_A, embedUrl: BUNNY_EMBED_A },
        now
      )
    ).toBe(BUNNY_CACHE_MAX_TTL_MS);
  });

  it('6. falhas de resolução (ok: false ou exceção) nunca ficam armazenadas', async () => {
    const cache = createBunnyResolutionCache();
    const key = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_A,
    });

    const failingFetch = vi
      .fn<() => Promise<BunnyResolutionPayload>>()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        ok: false,
        embedUrl: BUNNY_EMBED_A,
        reason: 'Temporariamente indisponível',
      })
      .mockResolvedValueOnce({
        ok: true,
        hlsUrl: BUNNY_HLS_A,
        embedUrl: BUNNY_EMBED_A,
      });

    await expect(cache.resolve(key, failingFetch)).rejects.toThrow('network down');
    const second = await cache.resolve(key, failingFetch);
    expect(second.ok).toBe(false);
    expect(cache.get(key)).toBeNull();

    const third = await cache.resolve(key, failingFetch);
    expect(third.ok).toBe(true);
    expect(third.hlsUrl).toBe(BUNNY_HLS_A);
    expect(failingFetch).toHaveBeenCalledTimes(3);
  });

  it('7. Bunny mantém resolução HLS direta e endpoint /api/resolve-bunny segue com Cache-Control: no-store', () => {
    const normalized = normalizeVideoSource(BUNNY_EMBED_A, 1);
    expect(normalized?.provider).toBe('bunny');
    expect(normalized?.kind).toBe('bunny');
    expect(normalized?.requiresServerResolve).toBe(true);
    expect(normalized?.needsProxy).toBe(false);

    const extracted = extractBunnyHlsFromHtml(
      `<script>var src = "${BUNNY_HLS_A}";</script>`,
      'video-aaa'
    );
    expect(extracted).toBe(BUNNY_HLS_A);

    const routeSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/api/resolve-bunny.ts'),
      'utf8'
    );
    expect(routeSource).toContain("'Cache-Control': 'no-store'");
  });

  it('8. fallback iframe permanece funcional quando ok: false e não é gravado em cache', async () => {
    const cache = createBunnyResolutionCache();
    const key = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_A,
    });
    const payload = await cache.resolve(key, async () => ({
      ok: false,
      embedUrl: 'https://iframe.mediadelivery.net/embed/12345/video-aaa',
      reason: 'Playlist protegida',
    }));

    expect(payload.ok).toBe(false);
    expect(payload.embedUrl).toContain('iframe.mediadelivery.net');
    expect(cache.size()).toBe(0);
  });

  it('9. troca de episódio e bypass manual (reload/retry) não reutilizam resolução anterior indevidamente', async () => {
    const cache = createBunnyResolutionCache();
    const fetcher = vi
      .fn<() => Promise<BunnyResolutionPayload>>()
      .mockResolvedValueOnce({ ok: true, hlsUrl: BUNNY_HLS_A, embedUrl: BUNNY_EMBED_A })
      .mockResolvedValueOnce({ ok: true, hlsUrl: BUNNY_HLS_B, embedUrl: BUNNY_EMBED_B })
      .mockResolvedValueOnce({
        ok: true,
        hlsUrl: `${BUNNY_HLS_A}?v=fresh`,
        embedUrl: BUNNY_EMBED_A,
      });

    const ep1Key = buildBunnyResolutionCacheKey({
      episodeId: 'ep_01',
      slot: 1,
      url: BUNNY_EMBED_A,
    });
    const ep2Key = buildBunnyResolutionCacheKey({
      episodeId: 'ep_02',
      slot: 1,
      url: BUNNY_EMBED_B,
    });

    const ep1 = await cache.resolve(ep1Key, fetcher);
    const ep2 = await cache.resolve(ep2Key, fetcher);
    const ep1Reload = await cache.resolve(ep1Key, fetcher, { bypass: true });

    expect(ep1.hlsUrl).toBe(BUNNY_HLS_A);
    expect(ep2.hlsUrl).toBe(BUNNY_HLS_B);
    expect(ep1Reload.hlsUrl).toBe(`${BUNNY_HLS_A}?v=fresh`);
    expect(fetcher).toHaveBeenCalledTimes(3);

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('bunnyResolutionCache.resolve(');
    expect(playerSource).toContain('bunnyCacheBypassRef.current = true;');
  });
});

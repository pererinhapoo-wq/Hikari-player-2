import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEpisode, type DiagnosticSqlTag, updateEpisode } from '@/lib/db';
import { resolveVideoInputUrl } from '@/lib/r2-resolver';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import { normalizeVideoSource } from '@/lib/video-sources';

const FULL_SIGNED_R2_URL =
  'https://25b7a1dbd011b5126076ba3687aba146.r2.cloudflarestorage.com/zful/589212.mp4?response-content-type=video%2Fmp4&response-content-disposition=inline%3B%20filename%3D%22589212.mp4%22&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=871d3c7004e00c32e26966ef37249b56%2F20261217%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261217T120000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=9f8e7d6c5b4a3210fedcba9876543210abcdef0123456789abcdef0123456789&custom_extra=keep_me';

const EXPIRED_SIGNED_R2_URL =
  'https://25b7a1dbd011b5126076ba3687aba146.r2.cloudflarestorage.com/zful/589212.mp4?response-content-type=video%2Fmp4&response-content-disposition=inline&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=871d3c7004e00c32e26966ef37249b56%2F20250101%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20250101T000000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=expiredsig0123456789abcdef0123456789abcdef0123456789abcdef01234567';

function createInMemoryEpisodeStore() {
  const rows = new Map<string, Record<string, unknown>>();

  const sqlTag: DiagnosticSqlTag = async (strings, ...values) => {
    const query = strings.join(' ');

    if (query.includes('INSERT INTO public.player_episodes')) {
      const id = String(values[0]);
      const now = '2026-12-17T12:00:00.000Z';
      const row: Record<string, unknown> = {
        id,
        anime_name: values[1] ?? null,
        episode_number: values[2] ?? null,
        opening_start_seconds: values[3] ?? null,
        opening_end_seconds: values[4] ?? null,
        title: values[5],
        poster_url: values[6],
        video_url: values[7],
        video_url_2: values[8] ?? null,
        video_url_3: values[9] ?? null,
        video_url_4: values[10] ?? null,
        video_url_5: values[11] ?? null,
        source_kind: values[12] ?? null,
        source_kind_2: values[13] ?? null,
        source_kind_3: values[14] ?? null,
        source_kind_4: values[15] ?? null,
        source_kind_5: values[16] ?? null,
        force_proxy: values[17] ?? true,
        force_proxy_2: values[18] ?? true,
        force_proxy_3: values[19] ?? true,
        force_proxy_4: values[20] ?? true,
        force_proxy_5: values[21] ?? true,
        source_referer: values[22] ?? null,
        source_referer_2: values[23] ?? null,
        source_referer_3: values[24] ?? null,
        source_referer_4: values[25] ?? null,
        source_referer_5: values[26] ?? null,
        is_mirror: false,
        is_mirror_2: false,
        is_mirror_3: false,
        is_mirror_4: false,
        is_mirror_5: false,
        created_at: now,
        updated_at: now,
      };
      rows.set(id, row);
      return [row];
    }

    if (query.includes('UPDATE public.player_episodes')) {
      const isPreserveMode = !query.includes('video_url_2 =');
      const id = String(values[values.length - 1]);
      const existing = rows.get(id);
      if (!existing) return [];

      const updated: Record<string, unknown> = isPreserveMode
        ? {
            ...existing,
            anime_name: values[0] ?? null,
            episode_number: values[1] ?? null,
            opening_start_seconds: values[2] ?? null,
            opening_end_seconds: values[3] ?? null,
            title: values[4],
            poster_url: values[5],
            video_url: values[6],
            source_kind: values[7] ?? null,
            force_proxy: values[8] ?? true,
            source_referer: values[9] ?? null,
            updated_at: '2026-12-17T12:05:00.000Z',
          }
        : {
            ...existing,
            anime_name: values[0] ?? null,
            episode_number: values[1] ?? null,
            opening_start_seconds: values[2] ?? null,
            opening_end_seconds: values[3] ?? null,
            title: values[4],
            poster_url: values[5],
            video_url: values[6],
            video_url_2: values[7] ?? null,
            video_url_3: values[8] ?? null,
            video_url_4: values[9] ?? null,
            video_url_5: values[10] ?? null,
            source_kind: values[11] ?? null,
            source_kind_2: values[12] ?? null,
            source_kind_3: values[13] ?? null,
            source_kind_4: values[14] ?? null,
            source_kind_5: values[15] ?? null,
            force_proxy: values[16] ?? true,
            force_proxy_2: values[17] ?? true,
            force_proxy_3: values[18] ?? true,
            force_proxy_4: values[19] ?? true,
            force_proxy_5: values[20] ?? true,
            source_referer: values[21] ?? null,
            source_referer_2: values[22] ?? null,
            source_referer_3: values[23] ?? null,
            source_referer_4: values[24] ?? null,
            source_referer_5: values[25] ?? null,
            updated_at: '2026-12-17T12:05:00.000Z',
          };

      rows.set(id, updated);
      return [updated];
    }

    if (query.includes('WHERE id =')) {
      const id = String(values[0]);
      const found = rows.get(id);
      return found ? [{ ...found }] : [];
    }

    return Array.from(rows.values()).map((r) => ({ ...r }));
  };

  return { rows, sqlTag };
}

describe('Preservação integral de URLs assinadas do Cloudflare R2', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = '0123456789abcdef0123456789abcdef';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('1, 2, 3, 4 e 5. preserva integralmente a URL R2 assinada e todos os parâmetros quando playerricas.php retorna 403 nos 6 prefixos', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));

    const result = await resolveVideoInputUrl(FULL_SIGNED_R2_URL, fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(result.isConfirmed).toBe(false);
    expect(result.prefix).toBeNull();
    expect(result.finalUrl).toBe(FULL_SIGNED_R2_URL);

    const parsed = new URL(result.finalUrl);
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-Credential')).toBe(
      '871d3c7004e00c32e26966ef37249b56/20261217/auto/s3/aws4_request'
    );
    expect(parsed.searchParams.get('X-Amz-Date')).toBe('20261217T120000Z');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(parsed.searchParams.get('X-Amz-Signature')).toBe(
      '9f8e7d6c5b4a3210fedcba9876543210abcdef0123456789abcdef0123456789'
    );
    expect(parsed.searchParams.get('response-content-type')).toBe('video/mp4');
    expect(parsed.searchParams.get('response-content-disposition')).toBe(
      'inline; filename="589212.mp4"'
    );
    expect(parsed.searchParams.get('custom_extra')).toBe('keep_me');
  });

  it('não substitui URL original por resposta HTTP 400 ou HTTP 200 Cloudflare block, nem remove assinatura de URL expirada', async () => {
    let callIdx = 0;
    const fetchMock = vi.fn(async () => {
      callIdx++;
      if (callIdx <= 3) {
        return new Response('Bad Request', { status: 400 });
      }
      if (callIdx === 4) {
        return new Response(
          '<html><body>Attention Required! | Cloudflare — player blocked</body></html>',
          { status: 200 }
        );
      }
      return new Response('Forbidden', { status: 403 });
    });

    const result = await resolveVideoInputUrl(EXPIRED_SIGNED_R2_URL, fetchMock);

    expect(result.isConfirmed).toBe(false);
    expect(result.prefix).toBeNull();
    expect(result.finalUrl).toBe(EXPIRED_SIGNED_R2_URL);
    expect(result.finalUrl).toContain('X-Amz-Signature=expiredsig');
    expect(result.finalUrl).toContain('X-Amz-Expires=3600');
  });

  it('6. createEpisode() preserva integralmente a URL R2 assinada no PostgreSQL Neon (Player 1 e slots extras)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    const store = createInMemoryEpisodeStore();
    const created = await createEpisode(
      {
        anime_name: 'Anime Teste R2',
        episode_number: '1',
        title: 'Episódio 589212',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: FULL_SIGNED_R2_URL,
        video_url_2: EXPIRED_SIGNED_R2_URL,
        source_kind: 'mp4',
        source_kind_2: 'mp4',
      },
      store.sqlTag
    );

    expect(created.video_url).toBe(FULL_SIGNED_R2_URL);
    expect(created.video_url_2).toBe(EXPIRED_SIGNED_R2_URL);

    const persistedRow = store.rows.get(created.id);
    expect(persistedRow?.video_url).toBe(FULL_SIGNED_R2_URL);
    expect(persistedRow?.video_url_2).toBe(EXPIRED_SIGNED_R2_URL);
  });

  it('7. updateEpisode() preserva integralmente a URL R2 assinada no PostgreSQL Neon', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    const store = createInMemoryEpisodeStore();
    const created = await createEpisode(
      {
        anime_name: 'Anime Teste R2',
        episode_number: '2',
        title: 'Episódio 2',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/initial.mp4',
        source_kind: 'mp4',
      },
      store.sqlTag
    );

    const updated = await updateEpisode(
      created.id,
      {
        anime_name: 'Anime Teste R2',
        episode_number: '2',
        title: 'Episódio 2',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: FULL_SIGNED_R2_URL,
        source_kind: 'mp4',
      },
      store.sqlTag
    );

    expect(updated?.video_url).toBe(FULL_SIGNED_R2_URL);
    expect(store.rows.get(created.id)?.video_url).toBe(FULL_SIGNED_R2_URL);
  });

  it('8. URLs M3U8 mantêm comportamento exatamente igual ao anterior', async () => {
    const hlsUrl =
      'https://cdn-sv01.maximaimg.online/stream/b/bakemonogatari/01.mp4/index.m3u8?token=abc123&expires=1999999999';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveVideoInputUrl(hlsUrl, fetchMock);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolved.finalUrl).toBe(hlsUrl);
    expect(resolved.isAttempt).toBe(false);
    expect(resolved.isConfirmed).toBe(true);

    const store = createInMemoryEpisodeStore();
    const created = await createEpisode(
      {
        anime_name: 'Bakemonogatari',
        episode_number: '1',
        title: 'Bakemonogatari - Episódio 1',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: hlsUrl,
        source_kind: 'hls',
      },
      store.sqlTag
    );

    expect(created.video_url).toBe(hlsUrl);
    expect(created.source_kind).toBe('hls');

    const normalized = normalizeVideoSource(hlsUrl, 1, 'hls');
    expect(normalized?.kind).toBe('hls');
    expect(normalized?.needsProxy).toBe(true);
    expect(normalized?.resolvedUrl).toBe(hlsUrl);

    const pub = buildPublicEpisodeResult(created);
    expect(pub.status).toBe('ok');
    if (pub.status === 'ok') {
      expect(pub.episode.sources[0]?.kind).toBe('hls');
      expect(pub.episode.sources[0]?.needsProxy).toBe(true);
      expect(pub.episode.sources[0]?.playUrl).toContain('/api/proxy/stream');
    }
  });
});

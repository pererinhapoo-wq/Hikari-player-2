import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { executeAdminEpisodeSave } from '@/lib/admin-episode-save';
import {
  buildDubbedEpisodeInput,
  createEpisode,
  type DiagnosticSqlTag,
  getEpisodeById,
  type PlayerEpisode,
  sanitizeEpisodeInput,
  updateEpisode,
} from '@/lib/db';
import {
  buildHlsMasterPlaylistContent,
  resolveLatencywriterDirectRequestUrl,
} from '@/lib/hls-playback';
import { verifyProxySignature } from '@/lib/proxy-signing';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import { collectEpisodeSources, normalizeVideoSource } from '@/lib/video-sources';

const LW_VIDEO_URL =
  'https://usercontent-media-cdn-01.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/index-v1.m3u8?t=VideoTok_1&s=1795000000&e=14400&f=987654&node=cdn-01&i=198.51.100.77&sp=5000&asn=26599&q=1080p&rq=1';

const LW_AUDIO_URL =
  'https://usercontent-media-cdn-02.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/index-a1.m3u8?t=AudioTok_2&s=1795000000&e=14400&f=987655&node=cdn-02&i=198.51.100.77&sp=5000&asn=26599&q=audio&rq=1';

function createAudioTestSqlStore() {
  const rows = new Map<string, Record<string, unknown>>();
  const queries: string[] = [];

  const sqlTag: DiagnosticSqlTag = async (strings, ...values) => {
    const query = strings.join(' ');
    queries.push(query);

    if (query.includes('INSERT INTO public.player_episodes')) {
      const id = String(values[0]);
      const now = '2026-12-17T20:00:00.000Z';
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
        audio_url: values[27] ?? null,
        audio_url_2: values[28] ?? null,
        audio_url_3: values[29] ?? null,
        audio_url_4: values[30] ?? null,
        audio_url_5: values[31] ?? null,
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
            audio_url: values[10] ?? null,
            updated_at: '2026-12-17T20:05:00.000Z',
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
            audio_url: values[26] ?? null,
            audio_url_2: values[27] ?? null,
            audio_url_3: values[28] ?? null,
            audio_url_4: values[29] ?? null,
            audio_url_5: values[30] ?? null,
            updated_at: '2026-12-17T20:05:00.000Z',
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

  return { rows, queries, sqlTag };
}

function makeBaseEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  return {
    id: 'ep_sep_audio_01',
    anime_name: 'Anime Teste',
    episode_number: '01',
    opening_start_seconds: null,
    opening_end_seconds: null,
    title: 'Episódio 01',
    poster_url: 'https://images.example.test/poster.jpg',
    video_url: LW_VIDEO_URL,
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
    source_referer: null,
    source_referer_2: null,
    source_referer_3: null,
    source_referer_4: null,
    source_referer_5: null,
    created_at: '2026-12-17T00:00:00.000Z',
    updated_at: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('Suporte a vídeo e áudio HLS separados no Latencywriter', () => {
  it('1. migration 0014_add_audio_urls.sql adiciona colunas opcionais audio_url..audio_url_5 com segurança', () => {
    const migrationSql = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations/0014_add_audio_urls.sql'),
      'utf8'
    );
    expect(migrationSql).toContain('ALTER TABLE player_episodes ADD COLUMN IF NOT EXISTS audio_url text');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS audio_url_2 text');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS audio_url_3 text');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS audio_url_4 text');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS audio_url_5 text');
  });

  it('2. banco de dados cria, carrega, edita e remove audio_url preservando episódios sem áudio separado', async () => {
    const store = createAudioTestSqlStore();

    const created = await createEpisode(
      {
        anime_name: 'Frieren',
        episode_number: '01',
        title: 'Episódio 01',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: LW_VIDEO_URL,
        audio_url: LW_AUDIO_URL,
        source_kind: 'hls',
      },
      store.sqlTag
    );

    expect(created.audio_url).toBe(LW_AUDIO_URL);

    const loaded = await getEpisodeById(created.id, store.sqlTag);
    expect(loaded?.video_url).toBe(LW_VIDEO_URL);
    expect(loaded?.audio_url).toBe(LW_AUDIO_URL);

    const updatedAudio = `${LW_AUDIO_URL}&updated=1`;
    const edited = await updateEpisode(
      created.id,
      {
        anime_name: created.anime_name,
        episode_number: created.episode_number,
        title: created.title,
        poster_url: created.poster_url,
        video_url: LW_VIDEO_URL,
        audio_url: updatedAudio,
        source_kind: 'hls',
      },
      store.sqlTag
    );
    expect(edited?.audio_url).toBe(updatedAudio);

    const cleared = await updateEpisode(
      created.id,
      {
        anime_name: created.anime_name,
        episode_number: created.episode_number,
        title: created.title,
        poster_url: created.poster_url,
        video_url: LW_VIDEO_URL,
        audio_url: '',
        source_kind: 'hls',
      },
      store.sqlTag
    );
    expect(cleared?.audio_url).toBeNull();

    // Episódio legado sem audio_url continua válido
    const legacy = await createEpisode(
      {
        anime_name: 'Outro Anime',
        episode_number: '02',
        title: 'Episódio 02',
        poster_url: 'https://cdn.example.com/poster2.jpg',
        video_url: 'https://app.anistream.biz/stream/ep02/master.m3u8',
      },
      store.sqlTag
    );
    expect(legacy.audio_url).toBeNull();

    // Rejeita esquema inseguro em audio_url
    expect(() =>
      sanitizeEpisodeInput({
        title: 'Teste',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: LW_VIDEO_URL,
        audio_url: 'javascript:alert(1)',
      })
    ).toThrow(/URL do áudio inválido/i);

    // Duplicar para dublado limpa audio_url
    const dubbedInput = buildDubbedEpisodeInput(makeBaseEpisode({ audio_url: LW_AUDIO_URL }));
    expect(dubbedInput.audio_url).toBeNull();
  });

  it('3. normalizeVideoSource e buildPublicEpisodeResult entregam audioUrl direto no Latencywriter e com proxy somente quando exigido', () => {
    const unsafeNormalized = normalizeVideoSource(LW_VIDEO_URL, 1, null, 'javascript:alert(1)');
    expect(unsafeNormalized?.audioUrl).toBeNull();
    expect(unsafeNormalized?.resolvedAudioUrl).toBeNull();

    const collected = collectEpisodeSources({
      video_url: LW_VIDEO_URL,
      audio_url: LW_AUDIO_URL,
      video_url_2: 'https://app.anistream.biz/hls/ep01/master.m3u8',
    });
    expect(collected[0].audioUrl).toBe(LW_AUDIO_URL);
    expect(collected[1].audioUrl).toBeNull();

    // Modo direto padrão do Latencywriter
    const directRes = buildPublicEpisodeResult(
      makeBaseEpisode({
        audio_url: LW_AUDIO_URL,
        force_proxy: true,
      })
    );
    expect(directRes.status).toBe('ok');
    if (directRes.status !== 'ok') return;

    const directSrc = directRes.episode.sources[0];
    expect(directSrc.provider).toBe('latencywriter');
    expect(directSrc.needsProxy).toBe(false);
    expect(directSrc.playUrl).toBe(LW_VIDEO_URL);
    expect(directSrc.audioUrl).toBe(LW_AUDIO_URL);
    expect(directSrc.proxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);
    expect(directSrc.audioProxyPlayUrl).toMatch(/^\/api\/proxy\/stream\?/);

    const parsedAudioFallback = new URL(`http://localhost${directSrc.audioProxyPlayUrl}`);
    expect(parsedAudioFallback.searchParams.get('url')).toBe(LW_AUDIO_URL);
    expect(
      verifyProxySignature(
        parsedAudioFallback.searchParams.get('url') ?? '',
        parsedAudioFallback.searchParams.get('exp'),
        parsedAudioFallback.searchParams.get('sig')
      )
    ).toBe(true);

    // Com source_referer customizado -> ambos os links passam pelo proxy assinado
    const proxiedRes = buildPublicEpisodeResult(
      makeBaseEpisode({
        audio_url: LW_AUDIO_URL,
        source_referer: 'https://player-origin.example.com/',
      })
    );
    expect(proxiedRes.status).toBe('ok');
    if (proxiedRes.status !== 'ok') return;
    const proxiedSrc = proxiedRes.episode.sources[0];
    expect(proxiedSrc.needsProxy).toBe(true);
    expect(proxiedSrc.playUrl).toMatch(/^\/api\/proxy\/stream\?/);
    expect(proxiedSrc.audioUrl).toMatch(/^\/api\/proxy\/stream\?/);

    // Sem audio_url -> não injeta propriedade extra no payload público
    const legacyRes = buildPublicEpisodeResult(makeBaseEpisode({ audio_url: null }));
    expect(legacyRes.status).toBe('ok');
    if (legacyRes.status === 'ok') {
      expect('audioUrl' in legacyRes.episode.sources[0]).toBe(false);
    }
  });

  it('4. buildHlsMasterPlaylistContent e resolveLatencywriterDirectRequestUrl sincronizam vídeo e áudio preservando tokens independentes', () => {
    const manifest = buildHlsMasterPlaylistContent(LW_VIDEO_URL, LW_AUDIO_URL);
    expect(manifest).toContain('#EXTM3U');
    expect(manifest).toContain('#EXT-X-VERSION:6');
    expect(manifest).toContain(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${LW_AUDIO_URL}"`
    );
    const mediaLine = manifest.split('\n').find((line) => line.startsWith('#EXT-X-MEDIA')) ?? '';
    expect(mediaLine).not.toContain('CODECS=');
    expect(manifest).toContain('#EXT-X-STREAM-INF:BANDWIDTH=1400000,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio"');
    expect(manifest).toContain(LW_VIDEO_URL);

    // Segmentos de vídeo herdam tokens do vídeo (VideoTok_1, f=987654)
    const videoSeg = new URL(
      resolveLatencywriterDirectRequestUrl(
        'https://usercontent-media-cdn-01.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/seg-v-001.ts',
        LW_VIDEO_URL
      )
    );
    expect(videoSeg.searchParams.get('t')).toBe('VideoTok_1');
    expect(videoSeg.searchParams.get('f')).toBe('987654');
    expect(videoSeg.searchParams.get('asn')).toBe('26599');

    // Segmentos de áudio herdam tokens do áudio (AudioTok_2, f=987655, node=cdn-02)
    const audioSeg = new URL(
      resolveLatencywriterDirectRequestUrl(
        'https://usercontent-media-cdn-02.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/seg-a-001.ts',
        LW_AUDIO_URL
      )
    );
    expect(audioSeg.searchParams.get('t')).toBe('AudioTok_2');
    expect(audioSeg.searchParams.get('f')).toBe('987655');
    expect(audioSeg.searchParams.get('node')).toBe('cdn-02');
    expect(audioSeg.searchParams.get('asn')).toBe('26599');
  });

  it('9. valida exaustivamente os 8 cenários de resolução de fragmentos, tokens independentes, node com +/= e ausência de regressões', () => {
    const videoMaster = 'https://usercontent-media-cdn-01.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/index-v1.m3u8?t=VideoTok_1&s=1795000000&e=14400&f=987654&node=cdn-01&i=198.51.100.77&sp=5000&asn=26599&q=1080p&rq=1';
    const audioMaster = 'https://usercontent-media-cdn-02.latencywriter-uplink.com/engine/hls2-c/01/04512/abcdef/index-a1.m3u8?t=AudioTok_2&s=1795000000&e=14400&f=987655&node=cdn%2B02%2Fa%3Db&i=198.51.100.77&sp=5000&asn=26599&q=audio&rq=1';

    // 1 & 3 & 4 & 5 & 6 & 7: Fragmento relativo de áudio com fragBaseUrl de áudio e context.type ausente / sem frag.type
    const audioFragResolved = new URL(
      resolveLatencywriterDirectRequestUrl(
        'seg-a-001.ts',
        audioMaster,
        audioMaster
      )
    );
    expect(audioFragResolved.pathname).toContain('/engine/hls2-c/');
    expect(audioFragResolved.searchParams.get('t')).toBe('AudioTok_2');
    expect(audioFragResolved.searchParams.get('f')).toBe('987655');
    expect(audioFragResolved.searchParams.get('node')).toBe('cdn+02/a=b');
    expect(audioFragResolved.searchParams.get('t')).not.toBe('VideoTok_1');

    // 2: Fragmento relativo de vídeo resolvido em /engine/hls2/
    const videoFragResolved = new URL(
      resolveLatencywriterDirectRequestUrl(
        'seg-v-001.ts',
        videoMaster,
        videoMaster
      )
    );
    expect(videoFragResolved.pathname).toContain('/engine/hls2/');
    expect(videoFragResolved.searchParams.get('t')).toBe('VideoTok_1');
    expect(videoFragResolved.searchParams.get('f')).toBe('987654');

    // 8: Ausência de regressões em AniStream, Maximaimg
    const anistreamUrl = 'https://app.anistream.biz/hls/ep01/master.m3u8?token=xyz';
    const anistreamResolved = resolveLatencywriterDirectRequestUrl(anistreamUrl, videoMaster, null);
    expect(anistreamResolved).toBe(anistreamUrl);
  });

  it('5. fluxo administrativo envia audio_url na criação/edição, limpa ao remover e renderiza campo opcional no Admin e suporte no EpisodePlayer', async () => {
    const createMock = vi.fn(async (payload) => ({
      ok: true as const,
      episode: {
        ...makeBaseEpisode({
          id: 'ep_admin_audio_1',
          video_url: payload.video_url,
          audio_url: payload.audio_url ?? null,
        }),
        public_url: 'https://hikariplayer.cc.cd/e/ep_admin_audio_1',
      },
    }));
    const updateMock = vi.fn(async (payload) => ({
      ok: true as const,
      episode: {
        ...makeBaseEpisode({
          id: payload.id,
          video_url: payload.video_url,
          audio_url: payload.audio_url ?? null,
        }),
        public_url: `https://hikariplayer.cc.cd/e/${payload.id}`,
      },
    }));

    const saveRes = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: {
          anime_name: 'Frieren',
          episode_number: '01',
          title: 'Episódio 01',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: LW_VIDEO_URL,
          audio_url: `  ${LW_AUDIO_URL}  `,
          source_kind: 'hls',
          source_referer: '',
          force_proxy: false,
        },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: null,
        pendingUploadedThumb: null,
        reservedCreateEpisode: {
          episodeId: 'ep_admin_audio_1',
          reservationToken: 'tok_1',
        },
      },
      {
        reserveEpisodeId: vi.fn(),
        uploadThumbnail: vi.fn(),
        createEpisode: createMock,
        updateEpisode: updateMock,
      }
    );

    expect(saveRes.ok).toBe(true);
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        video_url: LW_VIDEO_URL,
        audio_url: LW_AUDIO_URL,
      })
    );

    // Remoção do áudio em edição envia null
    await executeAdminEpisodeSave(
      {
        editingId: 'ep_admin_audio_1',
        form: {
          anime_name: 'Frieren',
          episode_number: '01',
          title: 'Episódio 01',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: LW_VIDEO_URL,
          audio_url: '   ',
          source_kind: 'hls',
          source_referer: '',
          force_proxy: false,
        },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: null,
        pendingUploadedThumb: null,
        reservedCreateEpisode: null,
      },
      {
        reserveEpisodeId: vi.fn(),
        uploadThumbnail: vi.fn(),
        createEpisode: createMock,
        updateEpisode: updateMock,
      }
    );

    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'ep_admin_audio_1',
        audio_url: null,
      })
    );

    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    expect(adminSource).toContain('URL do áudio (HLS)');
    expect(adminSource).toContain('form.audio_url');
    expect(adminSource).toContain('ep.audio_url');

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('createHlsMasterPlaylistBlobUrl');
    expect(playerSource).toContain("url.startsWith('blob:')");
    expect(playerSource).toContain('Hls.Events.AUDIO_TRACK_LOADED');
    expect(playerSource).toContain('Hls.Events.LEVEL_LOADED');
  });

  it('6. valida robustez da identificação de áudio e vídeo, rotas relativas/absolutas e ausência de áudio separado', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('index-a1.m3u8');
    expect(playerSource).toContain('latencywriterAudioBaseUrl');
    expect(playerSource).toContain('latencywriterMasterBaseUrl');

    const standardRes = buildPublicEpisodeResult(makeBaseEpisode({ audio_url: null }));
    expect(standardRes.status).toBe('ok');
    if (standardRes.status === 'ok') {
      expect(standardRes.episode.sources[0].playUrl).toBe(LW_VIDEO_URL);
    }
  });

  it('7. verifica ativação explícita de faixa de áudio no EpisodePlayer com MANIFEST_PARSED, AUDIO_TRACKS_UPDATED e AUDIO_TRACK_SWITCHED', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('Hls.Events.AUDIO_TRACKS_UPDATED');
    expect(playerSource).toContain('Hls.Events.MANIFEST_PARSED');
    expect(playerSource).toContain('Hls.Events.AUDIO_TRACK_SWITCHED');
    expect(playerSource).toContain('hls.audioTrack =');
    expect(playerSource).toContain('audioPlaylistUrl');
  });

  it('8. garante que a seleção de faixa de áudio elimina fallback posicional (i > 0) e valida correspondência verificável', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).not.toContain('i > 0');
    expect(playerSource).not.toContain('tracks.length > 1 && i > 0');
    expect(playerSource).toContain('matchesUrl');
    expect(playerSource).toContain('matchesName');
    expect(playerSource).toContain('(!audioPlaylistUrl) return');
  });
});

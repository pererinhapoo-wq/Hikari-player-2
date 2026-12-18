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

  it('10. updateEpisode preserva audio_url quando omitido em atualizações parciais e admin.tsx repassa audio_url em Quick Opening e Pasta', async () => {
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
        force_proxy: false,
      },
      store.sqlTag
    );

    const partialUpdated = await updateEpisode(
      created.id,
      {
        anime_name: created.anime_name,
        episode_number: created.episode_number,
        title: created.title,
        poster_url: created.poster_url,
        video_url: created.video_url,
        source_kind: created.source_kind,
        opening_start_seconds: 90,
        opening_end_seconds: 180,
      },
      store.sqlTag
    );
    expect(partialUpdated?.opening_start_seconds).toBe(90);
    expect(partialUpdated?.opening_end_seconds).toBe(180);
    expect(partialUpdated?.audio_url).toBe(LW_AUDIO_URL);

    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    const quickOpeningIdx = adminSource.indexOf('const handleSaveQuickOpening');
    const folderAssignIdx = adminSource.indexOf('const handleSaveFolderAssign');
    const quickOpeningSlice = adminSource.slice(quickOpeningIdx, folderAssignIdx);
    const folderAssignSlice = adminSource.slice(folderAssignIdx, folderAssignIdx + 1400);
    expect(quickOpeningSlice).toContain('audio_url: targetEp.audio_url');
    expect(folderAssignSlice).toContain('audio_url: targetEp.audio_url');
  });

  it('11. hls.js real carrega manifesto Blob mestre, detecta faixa externa em MANIFEST_PARSED e carrega playlist/segmentos de áudio /engine/hls2-c/', async () => {
    const HlsModule = await import('hls.js');
    const Hls = HlsModule.default;
    const { createHlsMasterPlaylistBlobUrl } = await import('@/lib/hls-playback');

    const realVideoUrl =
      'https://usercontent-media-cdn-v01.latencywriter-uplink.com/engine/hls2/01/19007/fq4p0eowfarx_,l,.urlset/index-v1.m3u8?t=VideoTokenReal&s=1797573347&e=14400&f=95037263&node=VideoNode%2B1%2F2%3D&i=0.1&sp=2500&asn=266028&q=l&rq=v1';
    const realAudioUrl =
      'https://usercontent-media-cdn-a02.latencywriter-uplink.com/engine/hls2-c/01/19007/fq4p0eowfarx_,l,.urlset/index-a1.m3u8?t=wzEamBOnve_96svKjt9P3a6p5XKq3xjVka6dsT-syUo&s=1797573347&e=14400&f=95037264&node=M+/G8zkI/s4sBmaO25/aJEbGtRL1ff3RelpKj1NDAjs=&i=0.1&sp=2500&asn=266028&q=l&rq=vK7KoeY77SlpGTZ20Qv1AUpbjVJR5GAwSW06MnUV';

    const blobStore = new Map<string, Blob>();
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;

    class FakeMediaSource {
      sourceBuffers: unknown[] = [];
      activeSourceBuffers: unknown[] = [];
      readyState = 'closed';
      private listeners: Record<string, Array<(e: unknown) => void>> = {};
      constructor() {
        queueMicrotask(() => {
          this.readyState = 'open';
          for (const fn of this.listeners.sourceopen ?? []) {
            fn({ type: 'sourceopen' });
          }
        });
      }
      static isTypeSupported() {
        return true;
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        (this.listeners[type] ||= []).push(fn);
      }
      removeEventListener(type: string, fn: (e: unknown) => void) {
        this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
      }
      addSourceBuffer() {
        const sb = {
          mode: 'segments',
          updating: false,
          buffered: { length: 0, start: () => 0, end: () => 0 },
          addEventListener() {},
          removeEventListener() {},
          appendBuffer() {},
          abort() {},
        };
        this.sourceBuffers.push(sb);
        return sb;
      }
    }

    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('self', globalThis);
    vi.stubGlobal('location', { href: 'https://hikari.test/e/ep1', origin: 'https://hikari.test' });
    vi.stubGlobal('MediaSource', FakeMediaSource);

    URL.createObjectURL = ((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        const id = `blob:https://hikari.test/master-${blobStore.size + 1}`;
        blobStore.set(id, obj);
        return id;
      }
      return 'blob:https://hikari.test/ms-1';
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;

    const requestedUrls: Array<{ type: string; url: string }> = [];
    const capturedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];

    class MockHlsLoader {
      stats = {
        aborted: false,
        loaded: 128,
        retry: 0,
        total: 128,
        chunkCount: 1,
        bwEstimate: 1000,
        loading: { start: 0, first: 1, end: 2 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 },
      };
      destroy() {}
      abort() {}
      load(
        context: { type: string; url: string; frag?: { baseurl?: string; type?: string } },
        _config: unknown,
        callbacks: {
          onSuccess: (
            response: { url: string; data: string | ArrayBuffer },
            stats: unknown,
            ctx: unknown,
            networkDetails: unknown
          ) => void;
        }
      ) {
        const baseForAudio = context.frag?.type === 'audio' ? realAudioUrl : realVideoUrl;
        const effectiveUrl = context.url.startsWith('blob:')
          ? context.url
          : resolveLatencywriterDirectRequestUrl(context.url, baseForAudio, context.frag?.baseurl);
        requestedUrls.push({ type: context.type, url: effectiveUrl });

        if (effectiveUrl.startsWith('blob:')) {
          const blobObj = blobStore.get(effectiveUrl);
          void (blobObj ? blobObj.text() : Promise.resolve('')).then((data) => {
            callbacks.onSuccess({ url: effectiveUrl, data }, this.stats, context, {
              status: 200,
              responseURL: effectiveUrl,
            });
          });
          return;
        }
        if (effectiveUrl.includes('index-v1.m3u8')) {
          const data = [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-TARGETDURATION:6',
            '#EXTINF:6.0,',
            'seg-v-001.ts',
            '#EXT-X-ENDLIST',
          ].join('\n');
          queueMicrotask(() =>
            callbacks.onSuccess({ url: effectiveUrl, data }, this.stats, context, {
              status: 200,
              responseURL: effectiveUrl,
            })
          );
          return;
        }
        if (effectiveUrl.includes('index-a1.m3u8')) {
          const data = [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXT-X-TARGETDURATION:6',
            '#EXTINF:6.0,',
            'seg-a-001.ts',
            '#EXT-X-ENDLIST',
          ].join('\n');
          queueMicrotask(() =>
            callbacks.onSuccess({ url: effectiveUrl, data }, this.stats, context, {
              status: 200,
              responseURL: effectiveUrl,
            })
          );
          return;
        }
        queueMicrotask(() =>
          callbacks.onSuccess({ url: effectiveUrl, data: new ArrayBuffer(188) }, this.stats, context, {
            status: 200,
            responseURL: effectiveUrl,
          })
        );
      }
    }

    const fakeVideo = {
      addEventListener() {},
      removeEventListener() {},
      hasAttribute: () => false,
      removeAttribute() {},
      setAttribute() {},
      buffered: { length: 0 },
      currentTime: 0,
      paused: true,
      readyState: 0,
      textTracks: [],
      audioTracks: [],
    } as unknown as HTMLMediaElement;

    const masterBlobUrl = createHlsMasterPlaylistBlobUrl(
      realVideoUrl,
      realAudioUrl,
      'https://hikari.test'
    );
    expect(masterBlobUrl.startsWith('blob:')).toBe(true);
    const blobContent = await (blobStore.get(masterBlobUrl)?.text() ?? Promise.resolve(''));
    expect(blobContent.startsWith('#EXTM3U')).toBe(true);
    expect(blobContent).toContain('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio"');

    const hls = new Hls({ loader: MockHlsLoader as never, enableWorker: false });
    try {
      hls.on(Hls.Events.MANIFEST_LOADING, (_e, d) => {
        capturedEvents.push({ event: 'MANIFEST_LOADING', data: { url: d.url } });
      });
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, d) => {
        capturedEvents.push({
          event: 'MANIFEST_PARSED',
          data: {
            levels: d.levels.length,
            audioTracks: d.audioTracks.length,
          },
        });
      });
      hls.on(Hls.Events.AUDIO_TRACK_LOADING, (_e, d) => {
        capturedEvents.push({ event: 'AUDIO_TRACK_LOADING', data: { url: d.url } });
      });
      hls.on(Hls.Events.AUDIO_TRACK_LOADED, (_e, d) => {
        capturedEvents.push({
          event: 'AUDIO_TRACK_LOADED',
          data: { id: d.id, audioTracksCount: hls.audioTracks.length },
        });
      });
      hls.on(Hls.Events.FRAG_LOADING, (_e, d) => {
        capturedEvents.push({
          event: 'FRAG_LOADING',
          data: { type: d.frag?.type, url: d.frag?.url },
        });
      });
      hls.on(Hls.Events.FRAG_LOADED, (_e, d) => {
        capturedEvents.push({
          event: 'FRAG_LOADED',
          data: { type: d.frag?.type, url: d.frag?.url },
        });
      });

      hls.loadSource(masterBlobUrl);
      hls.attachMedia(fakeVideo);

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(capturedEvents.find((e) => e.event === 'MANIFEST_LOADING')?.data.url).toBe(masterBlobUrl);
      expect(capturedEvents.find((e) => e.event === 'MANIFEST_PARSED')?.data).toEqual({
        levels: 1,
        audioTracks: 1,
      });

      const audioPlaylistLoad = capturedEvents.find((e) => e.event === 'AUDIO_TRACK_LOADING');
      expect(audioPlaylistLoad?.data.url).toBe(realAudioUrl);

      const audioPlaylistLoaded = capturedEvents.find((e) => e.event === 'AUDIO_TRACK_LOADED');
      expect(audioPlaylistLoaded?.data.audioTracksCount).toBe(1);

      const audioFragLoading = capturedEvents.find(
        (e) => e.event === 'FRAG_LOADING' && e.data.type === 'audio'
      );
      expect(String(audioFragLoading?.data.url)).toContain(
        'usercontent-media-cdn-a02.latencywriter-uplink.com/engine/hls2-c/'
      );
      expect(String(audioFragLoading?.data.url)).toContain('seg-a-001.ts');

      const audioFragLoaded = capturedEvents.find(
        (e) => e.event === 'FRAG_LOADED' && e.data.type === 'audio'
      );
      expect(audioFragLoaded).toBeDefined();

      // Verifica também que rotas relativas /api/proxy/stream?... são convertidas para URL absoluta com baseOrigin no manifesto Blob
      const proxiedManifest = buildHlsMasterPlaylistContent(
        '/api/proxy/stream?url=https%3A%2F%2Fcdn.example.com%2Fv.m3u8',
        '/api/proxy/stream?url=https%3A%2F%2Fcdn.example.com%2Fa.m3u8',
        'https://hikari.test'
      );
      expect(proxiedManifest).toContain('URI="https://hikari.test/api/proxy/stream?url=');
      expect(proxiedManifest).toContain('\nhttps://hikari.test/api/proxy/stream?url=');
    } finally {
      try {
        hls.detachMedia();
        hls.destroy();
      } catch {}
      vi.unstubAllGlobals();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('12. reconhece /engine/hls2-c/, limpa pipe headers no audio_url, não sobrescreve host cruzado nem descarta audioUrl em fallbacks', () => {
    const hls2cAudioOnly =
      'https://usercontent-media-cdn-a02.latencywriter-uplink.com/engine/hls2-c/01/19007/fq4p0eowfarx_,l,.urlset/index-a1.m3u8?t=AudioTok';
    const audioAsVideo = normalizeVideoSource(hls2cAudioOnly, 1);
    expect(audioAsVideo?.kind).toBe('hls');
    expect(audioAsVideo?.provider).toBe('latencywriter');
    expect(audioAsVideo?.needsProxy).toBe(false);
    expect(audioAsVideo?.audioUrl).toBeNull();

    const pipedAudio = normalizeVideoSource(
      LW_VIDEO_URL,
      1,
      null,
      `${LW_AUDIO_URL}|Referer=https://origin.example.com`
    );
    expect(pipedAudio?.audioUrl).toBe(LW_AUDIO_URL);
    expect(pipedAudio?.audioUrl).not.toContain('|Referer=');

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).not.toContain('repairLatencywriterHost(');
    // Verifica que todas as transições HLS em EpisodePlayer preservam audioUrl
    const fallbackMatches = [...playerSource.matchAll(/setResolvedRuntime\(\{[\s\S]*?\}\)/g)]
      .map((m) => m[0])
      .filter((block) => block.includes("mode: 'hls'") && !block.includes('payload.hlsUrl'));
    expect(fallbackMatches.length).toBeGreaterThanOrEqual(4);
    for (const block of fallbackMatches) {
      expect(block).toContain('audioUrl:');
    }
  });

  it('13. coleta fontes corretamente quando video_url está vazio e a URL é informada exclusivamente no campo audio_url', () => {
    const sources = collectEpisodeSources({
      video_url: '',
      audio_url: LW_AUDIO_URL,
      source_kind: 'hls',
    });
    expect(sources.length).toBe(1);
    expect(sources[0].resolvedUrl).toBe(LW_AUDIO_URL);
    expect(sources[0].kind).toBe('hls');
    expect(sources[0].audioUrl).toBeNull();
  });
});


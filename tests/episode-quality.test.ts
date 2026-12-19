import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { executeAdminEpisodeSave } from '@/lib/admin-episode-save';
import {
  createEpisode,
  getEpisodeById,
  sanitizeEpisodeInput,
  updateEpisode,
  type DiagnosticSqlTag,
  type PlayerEpisode,
} from '@/lib/db';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import type { PublicPlayableSource } from '@/lib/types';
import {
  computeRestoredPlaybackTime,
  extractFilledQualityUrls,
  getSelectableQualities,
  resolveInitialQualityKey,
  shouldShowQualitySelector,
  type PublicQualitySource,
} from '@/lib/video-qualities';

function makeBaseEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  const now = new Date().toISOString();
  return {
    id: 'ep_quality_test_1',
    anime_name: 'Frieren',
    episode_number: '1',
    opening_start_seconds: null,
    opening_end_seconds: null,
    title: 'A Jornada Começa',
    poster_url: 'https://cdn.example.com/poster.jpg',
    video_url: 'https://cdn.example.com/ep1.mp4',
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    video_url_480p: null,
    video_url_720p: null,
    video_url_1080p: null,
    audio_url: null,
    audio_url_2: null,
    audio_url_3: null,
    audio_url_4: null,
    audio_url_5: null,
    source_kind: 'mp4',
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
    force_proxy: false,
    force_proxy_2: true,
    force_proxy_3: true,
    force_proxy_4: true,
    force_proxy_5: true,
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
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeMockQuality(
  quality: '480p' | '720p' | '1080p',
  playUrl: string
): PublicQualitySource {
  const source: PublicPlayableSource = {
    slot: 1,
    label: 'Player 1',
    kind: 'mp4',
    formatLabel: 'MP4',
    provider: 'generic',
    needsProxy: false,
    playUrl,
    rawUrl: playUrl,
    resolvedUrl: playUrl,
  };
  return { quality, label: quality, source };
}

function createInMemoryEpisodeSql(initialRows: Record<string, unknown>[] = []) {
  const rows = new Map<string, Record<string, unknown>>();
  for (const r of initialRows) {
    rows.set(String(r.id), { ...r });
  }
  const executedSql: string[] = [];

  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?').replace(/\s+/g, ' ').trim();
    executedSql.push(query);

    if (query.startsWith('SELECT') && query.includes('WHERE id = ?')) {
      const id = String(values[0]);
      const found = rows.get(id);
      return found ? [{ ...found }] : [];
    }

    if (query.startsWith('INSERT INTO public.player_episodes')) {
      const hasQualities = query.includes('video_url_480p');
      const now = new Date().toISOString();
      const id = String(values[0]);
      const record: Record<string, unknown> = {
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
        ...(hasQualities
          ? {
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
              video_url_480p: values[32] ?? null,
              video_url_720p: values[33] ?? null,
              video_url_1080p: values[34] ?? null,
            }
          : {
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
            }),
        created_at: now,
        updated_at: now,
      };
      rows.set(id, record);
      return [{ ...record }];
    }

    if (query.startsWith('UPDATE public.player_episodes')) {
      const id = String(values[values.length - 1]);
      const existing = rows.get(id);
      if (!existing) return [];
      const preserveAdditional = !query.includes('video_url_2 =');
      const now = new Date().toISOString();
      const updated: Record<string, unknown> = { ...existing, updated_at: now };

      if (preserveAdditional) {
        updated.anime_name = values[0] ?? null;
        updated.episode_number = values[1] ?? null;
        updated.opening_start_seconds = values[2] ?? null;
        updated.opening_end_seconds = values[3] ?? null;
        updated.title = values[4];
        updated.poster_url = values[5];
        updated.video_url = values[6];
        updated.source_kind = values[7] ?? null;
        updated.force_proxy = values[8] ?? true;
        updated.source_referer = values[9] ?? null;
        updated.audio_url = values[10] ?? null;
        updated.video_url_480p = values[11] ?? null;
        updated.video_url_720p = values[12] ?? null;
        updated.video_url_1080p = values[13] ?? null;
      } else {
        updated.anime_name = values[0] ?? null;
        updated.episode_number = values[1] ?? null;
        updated.opening_start_seconds = values[2] ?? null;
        updated.opening_end_seconds = values[3] ?? null;
        updated.title = values[4];
        updated.poster_url = values[5];
        updated.video_url = values[6];
        updated.video_url_2 = values[7] ?? null;
        updated.video_url_3 = values[8] ?? null;
        updated.video_url_4 = values[9] ?? null;
        updated.video_url_5 = values[10] ?? null;
        updated.source_kind = values[11] ?? null;
        updated.source_kind_2 = values[12] ?? null;
        updated.source_kind_3 = values[13] ?? null;
        updated.source_kind_4 = values[14] ?? null;
        updated.source_kind_5 = values[15] ?? null;
        updated.force_proxy = values[16] ?? true;
        updated.force_proxy_2 = values[17] ?? true;
        updated.force_proxy_3 = values[18] ?? true;
        updated.force_proxy_4 = values[19] ?? true;
        updated.force_proxy_5 = values[20] ?? true;
        updated.source_referer = values[21] ?? null;
        updated.source_referer_2 = values[22] ?? null;
        updated.source_referer_3 = values[23] ?? null;
        updated.source_referer_4 = values[24] ?? null;
        updated.source_referer_5 = values[25] ?? null;
        updated.audio_url = values[26] ?? null;
        updated.audio_url_2 = values[27] ?? null;
        updated.audio_url_3 = values[28] ?? null;
        updated.audio_url_4 = values[29] ?? null;
        updated.audio_url_5 = values[30] ?? null;
        updated.video_url_480p = values[31] ?? null;
        updated.video_url_720p = values[32] ?? null;
        updated.video_url_1080p = values[33] ?? null;
      }

      rows.set(id, updated);
      return [{ ...updated }];
    }

    throw new Error(`Unexpected query in mock SQL: ${query}`);
  }) as unknown as DiagnosticSqlTag;

  return { sql, rows, executedSql };
}

describe('Seleção de qualidade por episódio', () => {
  it('1. ativa seletor apenas quando 2 ou mais qualidades válidas existem', () => {
    expect(shouldShowQualitySelector([])).toBe(false);
    expect(
      shouldShowQualitySelector([makeMockQuality('720p', 'https://cdn.example.com/720.mp4')])
    ).toBe(false);

    const twoQualities = [
      makeMockQuality('480p', 'https://cdn.example.com/480.mp4'),
      makeMockQuality('1080p', 'https://cdn.example.com/1080.mp4'),
    ];
    expect(shouldShowQualitySelector(twoQualities)).toBe(true);
    expect(getSelectableQualities(twoQualities).map((q) => q.quality)).toEqual([
      '1080p',
      '480p',
    ]);

    const threeQualities = [
      makeMockQuality('1080p', 'https://cdn.example.com/1080.mp4'),
      makeMockQuality('480p', 'https://cdn.example.com/480.mp4'),
      makeMockQuality('720p', 'https://cdn.example.com/720.mp4'),
    ];
    expect(shouldShowQualitySelector(threeQualities)).toBe(true);
    expect(getSelectableQualities(threeQualities).map((q) => q.quality)).toEqual([
      '1080p',
      '720p',
      '480p',
    ]);
  });

  it('2. ignora campos vazios e apenas espaços ao montar opções', () => {
    const filled = extractFilledQualityUrls({
      video_url_480p: '   ',
      video_url_720p: 'https://cdn.example.com/720.mp4',
      video_url_1080p: '',
    });
    expect(filled).toEqual([
      {
        quality: '720p',
        label: '720p',
        url: 'https://cdn.example.com/720.mp4',
      },
    ]);

    const filtered = getSelectableQualities([
      makeMockQuality('480p', '   '),
      makeMockQuality('720p', 'https://cdn.example.com/720.mp4'),
      makeMockQuality('1080p', ''),
    ]);
    expect(filtered.map((q) => q.quality)).toEqual(['720p']);
    expect(shouldShowQualitySelector(filtered)).toBe(false);
  });

  it('3. valida URLs de qualidade e permite video_url vazio quando qualidade está preenchida', () => {
    const valid = sanitizeEpisodeInput({
      title: 'Episódio 1',
      poster_url: 'https://cdn.example.com/poster.jpg',
      video_url: '',
      video_url_480p: 'https://cdn.example.com/ep1-480.mp4',
      video_url_720p: '  ',
      video_url_1080p: 'https://cdn.example.com/ep1-1080.mp4',
    });

    expect(valid.video_url_480p).toBe('https://cdn.example.com/ep1-480.mp4');
    expect(valid.video_url_720p).toBeNull();
    expect(valid.video_url_1080p).toBe('https://cdn.example.com/ep1-1080.mp4');

    expect(() =>
      sanitizeEpisodeInput({
        title: 'Episódio 1',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/ep1.mp4',
        video_url_720p: 'javascript:alert(1)',
      })
    ).toThrow(/Qualidade 720p inválida/i);
  });

  it('4. persiste, reabre, preserva em update parcial e limpa explicitamente no banco', async () => {
    const db = createInMemoryEpisodeSql();

    const created = await createEpisode(
      {
        title: 'Episódio com qualidades',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/ep-main.mp4',
        video_url_480p: 'https://cdn.example.com/ep-480.mp4',
        video_url_720p: 'https://cdn.example.com/ep-720.mp4',
        video_url_1080p: '',
      },
      db.sql
    );

    expect(created.video_url_480p).toBe('https://cdn.example.com/ep-480.mp4');
    expect(created.video_url_720p).toBe('https://cdn.example.com/ep-720.mp4');
    expect(created.video_url_1080p).toBeNull();

    const reopened = await getEpisodeById(created.id, db.sql);
    expect(reopened?.video_url_480p).toBe('https://cdn.example.com/ep-480.mp4');
    expect(reopened?.video_url_720p).toBe('https://cdn.example.com/ep-720.mp4');
    expect(reopened?.video_url_1080p).toBeNull();

    // Update parcial omitindo campos de qualidade (como opening rápido / atribuição de pasta)
    const afterPartial = await updateEpisode(
      created.id,
      {
        title: 'Episódio renomeado',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/ep-main.mp4',
      },
      db.sql
    );
    expect(afterPartial?.video_url_480p).toBe('https://cdn.example.com/ep-480.mp4');
    expect(afterPartial?.video_url_720p).toBe('https://cdn.example.com/ep-720.mp4');

    // Limpeza explícita de 720p e adição de 1080p
    const afterClear = await updateEpisode(
      created.id,
      {
        title: 'Episódio renomeado',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/ep-main.mp4',
        video_url_480p: 'https://cdn.example.com/ep-480.mp4',
        video_url_720p: null,
        video_url_1080p: 'https://cdn.example.com/ep-1080.mp4',
      },
      db.sql
    );
    expect(afterClear?.video_url_480p).toBe('https://cdn.example.com/ep-480.mp4');
    expect(afterClear?.video_url_720p).toBeNull();
    expect(afterClear?.video_url_1080p).toBe('https://cdn.example.com/ep-1080.mp4');
  });

  it('5. falha com mensagem clara de migração 0015 quando colunas de qualidade faltam ao salvar', async () => {
    const missingColumnSql = (async () => {
      const err = new Error('column "video_url_480p" of relation "player_episodes" does not exist') as Error & {
        code: string;
      };
      err.code = '42703';
      throw err;
    }) as unknown as DiagnosticSqlTag;

    await expect(
      createEpisode(
        {
          title: 'Sem migração',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: 'https://cdn.example.com/main.mp4',
          video_url_480p: 'https://cdn.example.com/480.mp4',
        },
        missingColumnSql
      )
    ).rejects.toThrow(/0015_add_quality_urls\.sql/i);
  });

  it('6. faz fallback seguro em episódios legados quando 0015 ainda não foi aplicada e nenhuma qualidade foi enviada', async () => {
    const calls: string[] = [];
    const legacySql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join('?').replace(/\s+/g, ' ').trim();
      calls.push(query);
      if (query.includes('video_url_480p')) {
        const err = new Error('column "video_url_480p" of relation "player_episodes" does not exist') as Error & {
          code: string;
        };
        err.code = '42703';
        throw err;
      }
      const now = new Date().toISOString();
      return [
        {
          id: String(values[0]),
          anime_name: null,
          episode_number: null,
          opening_start_seconds: null,
          opening_end_seconds: null,
          title: String(values[5]),
          poster_url: String(values[6]),
          video_url: String(values[7]),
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
          force_proxy_2: true,
          force_proxy_3: true,
          force_proxy_4: true,
          force_proxy_5: true,
          source_referer: null,
          source_referer_2: null,
          source_referer_3: null,
          source_referer_4: null,
          source_referer_5: null,
          created_at: now,
          updated_at: now,
        },
      ];
    }) as unknown as DiagnosticSqlTag;

    const created = await createEpisode(
      {
        title: 'Legado sem qualidade',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/legacy.mp4',
      },
      legacySql
    );
    expect(created.video_url).toBe('https://cdn.example.com/legacy.mp4');
    expect(created.video_url_480p).toBeNull();
    expect(calls.length).toBe(2);
  });

  it('7. envia qualidades (ou null quando limpas) no executeAdminEpisodeSave', async () => {
    const createEpisodeMock = vi.fn(async (payload) => ({
      ok: true as const,
      episode: {
        ...makeBaseEpisode({
          video_url_480p: payload.video_url_480p ?? null,
          video_url_720p: payload.video_url_720p ?? null,
          video_url_1080p: payload.video_url_1080p ?? null,
        }),
        public_url: 'https://hikari.example/e/ep_quality_test_1',
      },
    }));

    const res = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: {
          anime_name: 'Frieren',
          episode_number: '1',
          title: 'Ep 1',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: 'https://cdn.example.com/main.mp4',
          video_url_480p: 'https://cdn.example.com/480.mp4',
          video_url_720p: '   ',
          video_url_1080p: 'https://cdn.example.com/1080.mp4',
          audio_url: '',
          source_kind: '',
          source_referer: '',
          force_proxy: true,
        },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: null,
        pendingUploadedThumb: null,
        reservedCreateEpisode: { episodeId: 'ep_1', reservationToken: 'tok_1' },
      },
      {
        reserveEpisodeId: vi.fn(),
        uploadThumbnail: vi.fn(),
        createEpisode: createEpisodeMock,
        updateEpisode: vi.fn(),
      }
    );

    expect(res.ok).toBe(true);
    expect(createEpisodeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        video_url_480p: 'https://cdn.example.com/480.mp4',
        video_url_720p: null,
        video_url_1080p: 'https://cdn.example.com/1080.mp4',
      })
    );
  });

  it('8. resolve cada qualidade com seu próprio protocolo (MP4, remote_control, AniStream, Latencywriter) sem regressão em episódios legados', () => {
    // Legado sem qualidades
    const legacy = buildPublicEpisodeResult(makeBaseEpisode());
    expect(legacy.status).toBe('ok');
    if (legacy.status === 'ok') {
      expect(legacy.episode.qualities).toEqual([]);
      expect(legacy.episode.sources.length).toBe(1);
    }

    // Misto: MP4 + remote_control + AniStream HLS
    const mixed = buildPublicEpisodeResult(
      makeBaseEpisode({
        video_url: 'https://cdn.example.com/default.mp4',
        video_url_480p:
          'https://a72.filevideo1.com/remote_control.php?time=1&cv=a&lr=0&cv2=b&file=%2Fvideos%2Fep1.mp4&cv3=c&cv4=d',
        video_url_720p: 'https://app.anistream.biz/stream/ep1-720/playlist.m3u8',
        video_url_1080p:
          'https://usercontent-media-cdn-01.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/index-v1.m3u8?t=VideoTok_1&s=1795000000&e=14400',
        source_referer: 'https://other-host.example/',
        force_proxy: true,
      })
    );
    expect(mixed.status).toBe('ok');
    if (mixed.status === 'ok') {
      const q = mixed.episode.qualities ?? [];
      expect(q.map((item) => item.quality)).toEqual(['1080p', '720p', '480p']);
      // Latencywriter permanece direto HLS com fallback proxy disponível
      expect(q[0].source.provider).toBe('latencywriter');
      expect(q[0].source.kind).toBe('hls');
      expect(q[0].source.needsProxy).toBe(false);
      // AniStream permanece direto HLS
      expect(q[1].source.provider).toBe('anistream');
      expect(q[1].source.kind).toBe('hls');
      expect(q[1].source.needsProxy).toBe(false);
      // remote_control não deve receber referer de outro host e deve permanecer direto
      expect(q[2].source.provider).toBe('remote_control');
      expect(q[2].source.kind).toBe('mp4');
      expect(q[2].source.needsProxy).toBe(false);
    }

    // Apenas qualidades preenchidas (video_url vazio)
    const onlyQualities = buildPublicEpisodeResult(
      makeBaseEpisode({
        video_url: '',
        video_url_720p: 'https://cdn.example.com/ep1-720.mp4',
        video_url_1080p: 'https://cdn.example.com/ep1-1080.mp4',
      })
    );
    expect(onlyQualities.status).toBe('ok');
    if (onlyQualities.status === 'ok') {
      expect(onlyQualities.episode.sources.length).toBe(1);
      expect(onlyQualities.episode.sources[0].playUrl).toBe(
        'https://cdn.example.com/ep1-1080.mp4'
      );
      expect(onlyQualities.episode.qualities?.map((i) => i.quality)).toEqual([
        '1080p',
        '720p',
      ]);
      expect(onlyQualities.episode.qualities?.map((i) => i.source.playUrl)).toEqual([
        'https://cdn.example.com/ep1-1080.mp4',
        'https://cdn.example.com/ep1-720.mp4',
      ]);
    }
  });

  it('9. calcula corretamente restauração de posição e seleção inicial de qualidade', () => {
    expect(computeRestoredPlaybackTime(125.4, 1400)).toBe(125.4);
    expect(computeRestoredPlaybackTime(1400, 1400)).toBe(1399.75);
    expect(computeRestoredPlaybackTime(0, 1400)).toBe(0);
    expect(computeRestoredPlaybackTime(120, Number.NaN)).toBe(120);

    const qualities = [
      makeMockQuality('720p', 'https://cdn.example.com/720.mp4'),
      makeMockQuality('1080p', 'https://cdn.example.com/1080.mp4'),
    ];
    expect(resolveInitialQualityKey(qualities, qualities[1].source)).toBe('1080p');
    expect(
      resolveInitialQualityKey(
        qualities,
        makeMockQuality('480p', 'https://cdn.example.com/other.mp4').source
      )
    ).toBeNull();
  });

  it('10. mantém contratos de UI no admin, rota /e/$id e EpisodePlayer', () => {
    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    expect(adminSource).toContain('id="admin-video-url-480p"');
    expect(adminSource).toContain('id="admin-video-url-720p"');
    expect(adminSource).toContain('id="admin-video-url-1080p"');

    const routeSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/e/$id.tsx'),
      'utf8'
    );
    expect(routeSource).toContain('qualities={episode.qualities}');
    expect(routeSource).toContain('hasInQualities');
    expect(routeSource).toContain("'Referrer-Policy': 'no-referrer'");

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain('data-settings-control');
    expect(playerSource).toContain('showQualitySelector');
    expect(playerSource).toContain('pendingQualityRestoreRef');
    expect(playerSource).toContain('startPosition: pendingStartTime');
    expect(playerSource).toContain("runtimeSource?.provider === 'remote_control' ? 'no-referrer' : undefined");
    expect(playerSource).toContain("emitRemoteControlVideoDiagnostic('loadedmetadata'");
  });
});

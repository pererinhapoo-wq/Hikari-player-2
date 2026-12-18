import { describe, expect, it, vi } from 'vitest';
import { executeAdminEpisodeSave } from '@/lib/admin-episode-save';
import {
  createEpisode,
  type DiagnosticSqlTag,
  getEpisodeById,
  sanitizeEpisodeInput,
  updateEpisode,
} from '@/lib/db';

const VIDEO_URL =
  'https://usercontent-media-cdn-01.latencywriter-uplink.com/engine/hls2/01/04512/abcdef/index-v1.m3u8?t=VideoTok_1&s=1795000000&e=14400';
const AUDIO_URL =
  'https://usercontent-media-cdn-02.latencywriter-uplink.com/engine/hls2-c/01/04512/abcdef/index-a1.m3u8?t=AudioTok_2&s=1795000000&e=14400';
const FALLBACK_VIDEO_URL = 'https://cdn.example.com/fallback-ep01.m3u8';

function createPersistenceSqlStore() {
  const rows = new Map<string, Record<string, unknown>>();
  const updateCalls: string[] = [];

  const sqlTag: DiagnosticSqlTag = async (strings, ...values) => {
    const query = strings.join(' ');

    if (query.includes('INSERT INTO public.player_episodes')) {
      const id = String(values[0]);
      const now = '2026-12-18T10:00:00.000Z';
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
      return [{ ...row }];
    }

    if (query.includes('UPDATE public.player_episodes')) {
      updateCalls.push(query);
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
            updated_at: '2026-12-18T10:05:00.000Z',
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
            updated_at: '2026-12-18T10:05:00.000Z',
          };

      rows.set(id, updated);
      return [{ ...updated }];
    }

    if (query.includes('WHERE id =')) {
      const id = String(values[0]);
      const found = rows.get(id);
      return found ? [{ ...found }] : [];
    }

    return Array.from(rows.values()).map((r) => ({ ...r }));
  };

  return { rows, updateCalls, sqlTag };
}

describe('Persistência do campo audio_url', () => {
  it('1-5. ciclo completo: salvar URL de áudio, reabrir, atualizar outro campo, limpar e reabrir vazio', async () => {
    const store = createPersistenceSqlStore();
    let createdId = '';

    // 1. Inserir URL no campo Áudio e salvar via executeAdminEpisodeSave -> createEpisode
    const createOutcome = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: {
          anime_name: 'Frieren',
          episode_number: '01',
          title: 'Episódio 01',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: VIDEO_URL,
          audio_url: `  ${AUDIO_URL}  `,
          source_kind: 'hls',
          source_referer: '',
          force_proxy: false,
        },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: null,
        pendingUploadedThumb: null,
        reservedCreateEpisode: {
          episodeId: 'ep_audio_persist_1',
          reservationToken: 'tok_test',
        },
      },
      {
        reserveEpisodeId: vi.fn(),
        uploadThumbnail: vi.fn(),
        createEpisode: async (payload) => {
          const ep = await createEpisode(payload, store.sqlTag);
          return {
            ok: true,
            episode: { ...ep, public_url: `https://hikari.test/e/${ep.id}` },
          };
        },
        updateEpisode: vi.fn(),
      }
    );

    expect(createOutcome.ok).toBe(true);
    if (!createOutcome.ok) return;
    createdId = createOutcome.episode.id;
    expect(createOutcome.episode.audio_url).toBe(AUDIO_URL);
    expect(store.rows.get(createdId)?.audio_url).toBe(AUDIO_URL);

    // 2. Reabrir o episódio e verificar se a URL continua presente
    const reopened1 = await getEpisodeById(createdId, store.sqlTag);
    expect(reopened1?.audio_url).toBe(AUDIO_URL);
    const formValueAfterReopen1 = reopened1?.audio_url ?? '';
    expect(formValueAfterReopen1).toBe(AUDIO_URL);

    // 3. Atualizar outro campo omitindo audio_url e verificar se a URL permanece
    const partialUpdated = await updateEpisode(
      createdId,
      {
        anime_name: reopened1!.anime_name,
        episode_number: reopened1!.episode_number,
        title: 'Episódio 01 - Título Atualizado',
        poster_url: reopened1!.poster_url,
        video_url: reopened1!.video_url,
        source_kind: reopened1!.source_kind,
      },
      store.sqlTag
    );
    expect(partialUpdated?.title).toBe('Episódio 01 - Título Atualizado');
    expect(partialUpdated?.audio_url).toBe(AUDIO_URL);
    expect((await getEpisodeById(createdId, store.sqlTag))?.audio_url).toBe(AUDIO_URL);

    // 4. Limpar o campo intencionalmente e salvar
    const clearOutcome = await executeAdminEpisodeSave(
      {
        editingId: createdId,
        form: {
          anime_name: 'Frieren',
          episode_number: '01',
          title: 'Episódio 01 - Título Atualizado',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: VIDEO_URL,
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
        createEpisode: vi.fn(),
        updateEpisode: async ({ id, ...payload }) => {
          const ep = await updateEpisode(id, payload, store.sqlTag);
          if (!ep) return { ok: false, error: 'Episódio não encontrado.' };
          return {
            ok: true,
            episode: { ...ep, public_url: `https://hikari.test/e/${ep.id}` },
          };
        },
      }
    );

    expect(clearOutcome.ok).toBe(true);
    if (!clearOutcome.ok) return;
    expect(clearOutcome.episode.audio_url).toBeNull();
    expect(store.rows.get(createdId)?.audio_url).toBeNull();

    // 5. Reabrir e confirmar que continua vazio
    const reopened2 = await getEpisodeById(createdId, store.sqlTag);
    expect(reopened2?.audio_url).toBeNull();
    const formValueAfterReopen2 = reopened2?.audio_url ?? '';
    expect(formValueAfterReopen2).toBe('');
  });

  it('preserva audio_url quando omitido em atualização parcial mesmo com video_url vazio e fallback persistido', async () => {
    const store = createPersistenceSqlStore();
    const created = await createEpisode(
      {
        anime_name: 'Frieren',
        episode_number: '02',
        title: 'Episódio 02',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: VIDEO_URL,
        video_url_2: FALLBACK_VIDEO_URL,
        audio_url: AUDIO_URL,
        source_kind: 'hls',
      },
      store.sqlTag
    );

    const sanitizedOmitted = sanitizeEpisodeInput(
      {
        title: 'Episódio 02',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: '',
      },
      { hasPersistedFallbackSources: true }
    );
    expect(sanitizedOmitted.audio_url).toBeUndefined();

    const updated = await updateEpisode(
      created.id,
      {
        anime_name: created.anime_name,
        episode_number: created.episode_number,
        title: 'Episódio 02 - Editado',
        poster_url: created.poster_url,
        video_url: '',
      },
      store.sqlTag
    );
    expect(updated?.audio_url).toBe(AUDIO_URL);
    expect((await getEpisodeById(created.id, store.sqlTag))?.audio_url).toBe(AUDIO_URL);
  });

  it('falha ao consultar o registro existente não apaga silenciosamente o áudio', async () => {
    const store = createPersistenceSqlStore();
    const created = await createEpisode(
      {
        anime_name: 'Frieren',
        episode_number: '03',
        title: 'Episódio 03',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: VIDEO_URL,
        audio_url: AUDIO_URL,
        source_kind: 'hls',
      },
      store.sqlTag
    );

    const failingSelectSql: DiagnosticSqlTag = async (strings, ...values) => {
      const query = strings.join(' ');
      if (query.includes('SELECT') && query.includes('WHERE id =')) {
        throw new Error('Falha transitória de leitura no Neon');
      }
      return store.sqlTag(strings, ...values);
    };

    const updatesBefore = store.updateCalls.length;
    await expect(
      updateEpisode(
        created.id,
        {
          anime_name: created.anime_name,
          episode_number: created.episode_number,
          title: 'Tentativa parcial',
          poster_url: created.poster_url,
          video_url: created.video_url,
        },
        failingSelectSql
      )
    ).rejects.toThrow(/Falha transitória de leitura no Neon/);

    expect(store.updateCalls.length).toBe(updatesBefore);
    expect(store.rows.get(created.id)?.audio_url).toBe(AUDIO_URL);
  });

  it('não faz fallback silencioso que descarta audio_url quando outra coluna está ausente e verifica retorno persistido', async () => {
    const missingOtherColSql: DiagnosticSqlTag = async (strings) => {
      const query = strings.join(' ');
      if (query.includes('INSERT INTO public.player_episodes')) {
        const err = new Error('column "source_referer" does not exist') as Error & { code?: string };
        err.code = '42703';
        throw err;
      }
      return [];
    };

    await expect(
      createEpisode(
        {
          title: 'Episódio com áudio',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: VIDEO_URL,
          audio_url: AUDIO_URL,
        },
        missingOtherColSql
      )
    ).rejects.toThrow(/Não foi possível salvar a URL de áudio/);

    const droppedAudioReturnSql: DiagnosticSqlTag = async (strings, ...values) => {
      const query = strings.join(' ');
      if (query.includes('INSERT INTO public.player_episodes')) {
        return [
          {
            id: String(values[0]),
            anime_name: values[1] ?? null,
            episode_number: values[2] ?? null,
            opening_start_seconds: values[3] ?? null,
            opening_end_seconds: values[4] ?? null,
            title: values[5],
            poster_url: values[6],
            video_url: values[7],
            audio_url: null,
            created_at: '2026-12-18T10:00:00.000Z',
            updated_at: '2026-12-18T10:00:00.000Z',
          },
        ];
      }
      return [];
    };

    await expect(
      createEpisode(
        {
          title: 'Episódio retorno divergente',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: VIDEO_URL,
          audio_url: AUDIO_URL,
        },
        droppedAudioReturnSql
      )
    ).rejects.toThrow(/A URL de áudio não foi persistida no banco de dados \(audio_url/);

    const store = createPersistenceSqlStore();
    const created = await createEpisode(
      {
        title: 'Episódio limpar falhando',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: VIDEO_URL,
        audio_url: AUDIO_URL,
      },
      store.sqlTag
    );

    const ignoreClearSql: DiagnosticSqlTag = async (strings, ...values) => {
      const query = strings.join(' ');
      if (query.includes('UPDATE public.player_episodes')) {
        return [
          {
            ...store.rows.get(created.id),
            audio_url: AUDIO_URL,
          },
        ];
      }
      return store.sqlTag(strings, ...values);
    };

    await expect(
      updateEpisode(
        created.id,
        {
          title: created.title,
          poster_url: created.poster_url,
          video_url: created.video_url,
          audio_url: '',
        },
        ignoreClearSql
      )
    ).rejects.toThrow(/A limpeza da URL de áudio não foi persistida no banco de dados \(audio_url/);
  });

  it('salva, recupera, preserva e limpa audio_url quando anime_name (0004) e source_referer (0008) não existem no Neon', async () => {
    const createSchemaMock = (missingColumns: Set<string>) => {
      const rows = new Map<string, Record<string, unknown>>();
      const sqlErrors: string[] = [];

      const assertNoMissingColumns = (query: string) => {
        for (const col of missingColumns) {
          const pattern = new RegExp(`\\b${col}\\b`);
          if (pattern.test(query)) {
            const err = new Error(`column "${col}" does not exist`) as Error & { code?: string };
            err.code = '42703';
            sqlErrors.push(err.message);
            throw err;
          }
        }
      };

      const parseColumnsFromInsert = (query: string): string[] => {
        const match = query.match(/INSERT INTO public\.player_episodes\s*\(([\s\S]*?)\)\s*VALUES/i);
        if (!match) return [];
        return match[1]
          .split(',')
          .map((col) => col.trim())
          .filter(Boolean);
      };

      const parseAssignmentsFromUpdate = (query: string): string[] => {
        const match = query.match(/SET\s+([\s\S]*?)\s+WHERE id =/i);
        if (!match) return [];
        return match[1]
          .split(',')
          .map((part) => part.trim().split('=')[0].trim())
          .filter((col) => col && col !== 'updated_at');
      };

      const sqlTag: DiagnosticSqlTag = async (strings, ...values) => {
        const query = strings.join(' ');

        if (query.includes('to_jsonb(p) AS row_data')) {
          const id = String(values[0]);
          const existing = rows.get(id);
          if (!existing) return [];
          return [
            {
              id: existing.id,
              title: existing.title,
              poster_url: existing.poster_url,
              video_url: existing.video_url,
              video_url_2: existing.video_url_2 ?? null,
              video_url_3: existing.video_url_3 ?? null,
              video_url_4: existing.video_url_4 ?? null,
              video_url_5: existing.video_url_5 ?? null,
              created_at: existing.created_at,
              updated_at: existing.updated_at,
              row_data: { ...existing },
            },
          ];
        }

        assertNoMissingColumns(query);

        if (query.includes('INSERT INTO public.player_episodes')) {
          const cols = parseColumnsFromInsert(query);
          const now = '2026-12-18T11:00:00.000Z';
          const row: Record<string, unknown> = {
            video_url_2: null,
            video_url_3: null,
            video_url_4: null,
            video_url_5: null,
            audio_url: null,
            audio_url_2: null,
            audio_url_3: null,
            audio_url_4: null,
            audio_url_5: null,
            is_mirror: false,
            is_mirror_2: false,
            is_mirror_3: false,
            is_mirror_4: false,
            is_mirror_5: false,
            created_at: now,
            updated_at: now,
          };
          cols.forEach((col, index) => {
            row[col] = values[index] ?? null;
          });
          rows.set(String(row.id), row);
          return [{ ...row }];
        }

        if (query.includes('UPDATE public.player_episodes')) {
          const cols = parseAssignmentsFromUpdate(query);
          const id = String(values[values.length - 1]);
          const existing = rows.get(id);
          if (!existing) return [];
          const updated: Record<string, unknown> = {
            ...existing,
            updated_at: '2026-12-18T11:05:00.000Z',
          };
          cols.forEach((col, index) => {
            updated[col] = values[index] ?? null;
          });
          rows.set(id, updated);
          return [{ ...updated }];
        }

        if (query.includes('WHERE id =')) {
          const id = String(values[0]);
          const found = rows.get(id);
          return found ? [{ ...found }] : [];
        }

        return Array.from(rows.values()).map((r) => ({ ...r }));
      };

      return { rows, sqlErrors, sqlTag };
    };

    // Cenário A: somente migration 0004 (anime_name/episode_number) ausente
    const missing0004 = createSchemaMock(new Set(['anime_name', 'episode_number']));
    const createdA = await createEpisode(
      {
        anime_name: 'Frieren',
        episode_number: '04',
        title: 'Episódio 04',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: VIDEO_URL,
        audio_url: AUDIO_URL,
        source_kind: 'hls',
        source_referer: 'https://referer.example.com/',
      },
      missing0004.sqlTag
    );
    expect(createdA.audio_url).toBe(AUDIO_URL);
    expect(createdA.source_referer).toBe('https://referer.example.com/');
    expect((await getEpisodeById(createdA.id, missing0004.sqlTag))?.audio_url).toBe(AUDIO_URL);

    // Atualização parcial (preserveAdditionalSources = true) sem enviar audio_url
    const updatedPartialA = await updateEpisode(
      createdA.id,
      {
        anime_name: 'Frieren',
        episode_number: '04',
        title: 'Episódio 04 - Atualizado',
        poster_url: createdA.poster_url,
        video_url: createdA.video_url,
        source_kind: 'hls',
      },
      missing0004.sqlTag
    );
    expect(updatedPartialA?.title).toBe('Episódio 04 - Atualizado');
    expect(updatedPartialA?.audio_url).toBe(AUDIO_URL);

    // Atualização completa (preserveAdditionalSources = false) com nova URL de áudio
    const updatedFullA = await updateEpisode(
      createdA.id,
      {
        anime_name: 'Frieren',
        episode_number: '04',
        title: 'Episódio 04 - Full',
        poster_url: createdA.poster_url,
        video_url: createdA.video_url,
        video_url_2: FALLBACK_VIDEO_URL,
        audio_url: AUDIO_URL,
        audio_url_2: null,
        source_kind: 'hls',
      },
      missing0004.sqlTag
    );
    expect(updatedFullA?.video_url_2).toBe(FALLBACK_VIDEO_URL);
    expect(updatedFullA?.audio_url).toBe(AUDIO_URL);

    // Limpeza explícita de audio_url com 0004 ausente
    const clearedA = await updateEpisode(
      createdA.id,
      {
        anime_name: 'Frieren',
        episode_number: '04',
        title: 'Episódio 04 - Sem Áudio',
        poster_url: createdA.poster_url,
        video_url: createdA.video_url,
        audio_url: '',
      },
      missing0004.sqlTag
    );
    expect(clearedA?.audio_url).toBeNull();
    expect((await getEpisodeById(createdA.id, missing0004.sqlTag))?.audio_url).toBeNull();

    // Cenário B: migrations 0004 (anime_name/episode_number) e 0008 (source_referer) ausentes
    const missing0004And0008 = createSchemaMock(
      new Set([
        'anime_name',
        'episode_number',
        'source_referer',
        'source_referer_2',
        'source_referer_3',
        'source_referer_4',
        'source_referer_5',
      ])
    );
    const createdB = await createEpisode(
      {
        anime_name: 'Frieren',
        episode_number: '05',
        title: 'Episódio 05',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: VIDEO_URL,
        audio_url: AUDIO_URL,
        source_kind: 'hls',
      },
      missing0004And0008.sqlTag
    );
    expect(createdB.audio_url).toBe(AUDIO_URL);
    expect(missing0004And0008.rows.get(createdB.id)?.audio_url).toBe(AUDIO_URL);

    // Cenário C: migration 0014 (audio_url) ausente continua falhando explicitamente
    const missing0014 = createSchemaMock(new Set(['audio_url']));
    await expect(
      createEpisode(
        {
          anime_name: 'Frieren',
          episode_number: '06',
          title: 'Episódio 06',
          poster_url: 'https://cdn.example.com/poster.jpg',
          video_url: VIDEO_URL,
          audio_url: AUDIO_URL,
        },
        missing0014.sqlTag
      )
    ).rejects.toThrow(/colunas audio_url ainda não existem/);
  });
});

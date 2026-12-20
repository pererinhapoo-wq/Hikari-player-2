import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { EpisodePlayer } from '@/components/EpisodePlayer';
import { executeAdminEpisodeSave } from '@/lib/admin-episode-save';
import { createEpisode, updateEpisode, type PlayerEpisode } from '@/lib/db';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import type { EpisodeDto, PlayableSource } from '@/lib/types';
import { collectEpisodeSources } from '@/lib/video-sources';

function makeBaseEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  const now = '2026-12-19T12:00:00.000Z';
  return {
    id: 'ep_p2_test_01',
    anime_name: 'Frieren',
    episode_number: '01',
    opening_start_seconds: null,
    opening_end_seconds: null,
    title: 'A Jornada',
    poster_url: 'https://cdn.example.com/poster.jpg',
    video_url: 'https://cdn.example.com/ep01-p1.mp4',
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

function makeInMemorySql(initialRows: PlayerEpisode[] = []) {
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of initialRows) {
    rows.set(row.id, { ...row });
  }
  const queries: string[] = [];

  const mockSql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?');
    queries.push(query);

    if (query.includes('SELECT') && query.includes('WHERE id =')) {
      const id = String(values[0]);
      const found = rows.get(id);
      return found ? [{ ...found }] : [];
    }

    if (query.includes('INSERT INTO public.player_episodes')) {
      const id = String(values[0]);
      const now = '2026-12-19T12:00:00.000Z';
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
        video_url_480p: values[32] ?? null,
        video_url_720p: values[33] ?? null,
        video_url_1080p: values[34] ?? null,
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
      const id = String(values[values.length - 1]);
      const existing = rows.get(id);
      if (!existing) return [];
      const isPreserveMode = !query.includes('video_url_2 =');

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
            video_url_480p: values[11] ?? null,
            video_url_720p: values[12] ?? null,
            video_url_1080p: values[13] ?? null,
            updated_at: '2026-12-19T12:10:00.000Z',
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
            video_url_480p: values[31] ?? null,
            video_url_720p: values[32] ?? null,
            video_url_1080p: values[33] ?? null,
            updated_at: '2026-12-19T12:10:00.000Z',
          };
      rows.set(id, updated);
      return [{ ...updated }];
    }

    return [];
  };

  return { mockSql, rows, queries };
}

function toDto(ep: PlayerEpisode): EpisodeDto {
  return { ...ep, public_url: `https://hikari.example.com/e/${ep.id}` };
}

describe('Hikari Player — Segunda fonte opcional (Player 2)', () => {
  const playerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
    'utf8'
  );
  const adminSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/routes/admin.tsx'),
    'utf8'
  );

  it('1 & 2. episódio antigo ou novo com apenas Player 1 não renderiza seletor nem rótulo "Player 1"', () => {
    const ep = makeBaseEpisode({ video_url_2: null, source_kind_2: null });
    const result = buildPublicEpisodeResult(ep);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    expect(result.episode.sources).toHaveLength(1);
    const html = renderToStaticMarkup(
      React.createElement(EpisodePlayer, {
        title: result.episode.title,
        posterUrl: result.episode.poster_url,
        sources: result.episode.sources as PlayableSource[],
      })
    );

    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain('Fontes de vídeo disponíveis');
    expect(html).not.toContain('>Player 1<');
    expect(html).not.toContain('>Player 2<');
    expect(html).toContain('Clique para reproduzir');
  });

  it('3 & 4. episódio com Player 1 e Player 2 renderiza dois botões acima do vídeo com Player 1 selecionado inicialmente', () => {
    const ep = makeBaseEpisode({
      video_url_2: 'https://cdn.example.com/ep01-p2.m3u8',
      source_kind_2: 'hls',
    });
    const result = buildPublicEpisodeResult(ep);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    expect(result.episode.sources).toHaveLength(2);
    expect(result.episode.sources[0].label).toBe('Player 1');
    expect(result.episode.sources[1].label).toBe('Player 2');

    const html = renderToStaticMarkup(
      React.createElement(EpisodePlayer, {
        title: result.episode.title,
        posterUrl: result.episode.poster_url,
        sources: result.episode.sources as PlayableSource[],
      })
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Fontes de vídeo disponíveis"');
    expect(html).toContain('>Player 1<');
    expect(html).toContain('>Player 2<');

    const player1Tab = html.match(/<button[^>]*>Player 1<\/button>/)?.[0] ?? '';
    const player2Tab = html.match(/<button[^>]*>Player 2<\/button>/)?.[0] ?? '';
    expect(player1Tab).toContain('aria-selected="true"');
    expect(player2Tab).toContain('aria-selected="false"');
  });

  it('5 & 9. alternância Player 1 <-> Player 2 faz limpeza completa e ignora eventos atrasados da fonte anterior', () => {
    expect(playerSource).toContain('const selectSourceManually = (index: number, preserveNotice = false) => {');
    const switchStart = playerSource.indexOf('const selectSourceManually =');
    const switchEnd = playerSource.indexOf('const reloadIframeSource =');
    expect(switchStart).toBeGreaterThan(-1);
    expect(switchEnd).toBeGreaterThan(switchStart);
    const switchBody = playerSource.slice(switchStart, switchEnd);

    expect(switchBody).toContain('clearIframeLoadTimer();');
    expect(switchBody).toContain('cleanupHls();');
    expect(switchBody).toContain('currentVideo.pause();');
    expect(switchBody).toContain('setFatalError(null);');
    expect(switchBody).toContain('setFatalErrorKind(null);');
    expect(switchBody).toContain('setCurrentTime(0);');
    expect(switchBody).toContain('setDuration(0);');
    expect(switchBody).toContain('setIsPlaying(false);');
    expect(switchBody).toContain('setIsLoadingSource(true);');
    expect(switchBody).toContain('setResolvedRuntime(null);');
    expect(switchBody).toContain("setIframeLoadStatus('loading');");
    expect(switchBody).toContain('setIframeReloadKey((prev) => prev + 1);');
    expect(switchBody).toContain('setActiveIndex(index);');

    // Proteção contra eventos atrasados da fonte anterior
    expect(playerSource).toContain(
      'activeSourceRef.current?.slot !== resolvedRuntime.slot ||\n                    iframeLoadingControllerRef.current?.getUrl() !== enhancedIframe.url'
    );
    expect(playerSource).toContain('if (activeSourceRef.current?.slot !== resolvedRuntime.slot) return;');
  });

  it('6. remover Player 2 limpa o slot 2 no banco sem alterar Player 1 nem slots 3-5 e remove o seletor', async () => {
    const existing = makeBaseEpisode({
      video_url: 'https://cdn.example.com/ep01-p1.mp4',
      video_url_2: 'https://cdn.example.com/ep01-p2.m3u8',
      source_kind_2: 'hls',
      video_url_3: 'https://cdn.example.com/ep01-p3.mp4',
      source_kind_3: 'mp4',
      audio_url_3: 'https://cdn.example.com/ep01-p3-audio.m3u8',
    });
    const { mockSql } = makeInMemorySql([existing]);

    const updated = await updateEpisode(
      existing.id,
      {
        anime_name: 'Frieren',
        episode_number: '01',
        title: 'A Jornada',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/ep01-p1.mp4',
        source_kind: 'mp4',
        video_url_2: null,
        source_kind_2: null,
      },
      mockSql
    );

    expect(updated?.video_url).toBe('https://cdn.example.com/ep01-p1.mp4');
    expect(updated?.video_url_2).toBeNull();
    expect(updated?.source_kind_2).toBeNull();
    // Slot 3 preservado integralmente
    expect(updated?.video_url_3).toBe('https://cdn.example.com/ep01-p3.mp4');
    expect(updated?.source_kind_3).toBe('mp4');
    expect(updated?.audio_url_3).toBe('https://cdn.example.com/ep01-p3-audio.m3u8');

    // Quando só resta Player 1 (sem slot 3), seletor desaparece completamente
    const singleOnly = makeBaseEpisode({
      video_url_2: updated?.video_url_2 ?? null,
      source_kind_2: updated?.source_kind_2 ?? null,
    });
    const html = renderToStaticMarkup(
      React.createElement(EpisodePlayer, {
        title: 'Frieren - Episódio 01',
        posterUrl: singleOnly.poster_url,
        sources: buildPublicEpisodeResult(singleOnly).status === 'ok'
          ? ((buildPublicEpisodeResult(singleOnly) as { status: 'ok'; episode: { sources: PlayableSource[] } }).episode.sources)
          : [],
      })
    );
    expect(html).not.toContain('role="tablist"');
  });

  it('7. suporta Player 2 HLS ou MP4 mantendo controles principais', () => {
    const epHls = makeBaseEpisode({
      video_url_2: 'https://cdn.example.com/ep01-p2/master.m3u8',
      source_kind_2: 'hls',
    });
    const hlsSources = collectEpisodeSources(epHls);
    expect(hlsSources).toHaveLength(2);
    expect(hlsSources[1]).toMatchObject({ slot: 2, label: 'Player 2', kind: 'hls' });

    const epMp4 = makeBaseEpisode({
      video_url_2: 'https://cdn.example.com/ep01-p2.mp4',
      source_kind_2: 'mp4',
    });
    const mp4Sources = collectEpisodeSources(epMp4);
    expect(mp4Sources).toHaveLength(2);
    expect(mp4Sources[1]).toMatchObject({ slot: 2, label: 'Player 2', kind: 'mp4' });
  });

  it('8. suporta Player 2 iframe mantendo controles especiais de iframe e carregamento inteligente', () => {
    const epIframe = makeBaseEpisode({
      video_url_2: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
      source_kind_2: 'iframe',
    });
    const sources = collectEpisodeSources(epIframe);
    expect(sources).toHaveLength(2);
    expect(sources[1]).toMatchObject({
      slot: 2,
      label: 'Player 2',
      kind: 'iframe',
      needsProxy: false,
    });

    expect(playerSource).toContain('<IframePlayerControls');
    expect(playerSource).toContain('createIframeLoadingController');
  });

  it('10. persiste Player 2 na criação, edição e recarga via executeAdminEpisodeSave + db.ts sem sobrescrever Player 1', async () => {
    const { mockSql, rows } = makeInMemorySql([]);
    const createEpisodeMock = vi.fn(async (payload) => {
      const created = await createEpisode(payload, mockSql, { reservedId: 'ep_p2_saved_01' });
      return { ok: true as const, episode: toDto(created) };
    });
    const updateEpisodeMock = vi.fn(async ({ id, ...payload }) => {
      const updated = await updateEpisode(id, payload, mockSql);
      if (!updated) return { ok: false as const, error: 'Not found' };
      return { ok: true as const, episode: toDto(updated) };
    });

    // Criação com Player 1 + Player 2
    const createdOutcome = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: {
          anime_name: 'Frieren',
          episode_number: '02',
          title: 'Magia',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster-2.jpg',
          video_url: 'https://cdn.example.com/ep02-p1.mp4',
          video_url_2: 'https://cdn.example.com/ep02-p2.m3u8',
          source_kind: 'mp4',
          source_kind_2: 'hls',
          source_referer: '',
          force_proxy: false,
        },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: null,
        pendingUploadedThumb: null,
        reservedCreateEpisode: { episodeId: 'ep_p2_saved_01', reservationToken: 'tok_1' },
      },
      {
        reserveEpisodeId: vi.fn(),
        uploadThumbnail: vi.fn(),
        createEpisode: createEpisodeMock,
        updateEpisode: updateEpisodeMock,
      }
    );

    expect(createdOutcome.ok).toBe(true);
    const savedAfterCreate = rows.get('ep_p2_saved_01');
    expect(savedAfterCreate?.video_url).toBe('https://cdn.example.com/ep02-p1.mp4');
    expect(savedAfterCreate?.video_url_2).toBe('https://cdn.example.com/ep02-p2.m3u8');
    expect(savedAfterCreate?.source_kind_2).toBe('hls');

    // Edição sem alterar Player 2 (campos omitidos) preserva Player 2
    const editWithoutP2Change = await executeAdminEpisodeSave(
      {
        editingId: 'ep_p2_saved_01',
        form: {
          anime_name: 'Frieren',
          episode_number: '02',
          title: 'Magia Atualizada',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster-2.jpg',
          video_url: 'https://cdn.example.com/ep02-p1.mp4',
          source_kind: 'mp4',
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
        createEpisode: createEpisodeMock,
        updateEpisode: updateEpisodeMock,
      }
    );
    expect(editWithoutP2Change.ok).toBe(true);
    expect(rows.get('ep_p2_saved_01')?.video_url_2).toBe('https://cdn.example.com/ep02-p2.m3u8');
    expect(rows.get('ep_p2_saved_01')?.title).toBe('Magia Atualizada');

    // Remoção explícita do Player 2 limpa apenas Player 2
    const clearP2Outcome = await executeAdminEpisodeSave(
      {
        editingId: 'ep_p2_saved_01',
        form: {
          anime_name: 'Frieren',
          episode_number: '02',
          title: 'Magia Atualizada',
          opening_start: '',
          opening_end: '',
          poster_url: 'https://cdn.example.com/poster-2.jpg',
          video_url: 'https://cdn.example.com/ep02-p1.mp4',
          video_url_2: '',
          source_kind: 'mp4',
          source_kind_2: '',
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
        createEpisode: createEpisodeMock,
        updateEpisode: updateEpisodeMock,
      }
    );
    expect(clearP2Outcome.ok).toBe(true);
    expect(rows.get('ep_p2_saved_01')?.video_url).toBe('https://cdn.example.com/ep02-p1.mp4');
    expect(rows.get('ep_p2_saved_01')?.video_url_2).toBeNull();
    expect(rows.get('ep_p2_saved_01')?.source_kind_2).toBeNull();

    // Admin UI contém campo opcional Player 2 separado do Player 1
    expect(adminSource).toContain('id="admin-video-url-2"');
    expect(adminSource).toContain('aria-label="Tipo de fonte do Player 2"');
    expect(adminSource).toContain('Remover Player 2');
    expect(adminSource).toContain('Deixe vazio se o episódio tiver apenas o Player 1.');
  });
});

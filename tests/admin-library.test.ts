import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  areSameAnimeFolder,
  countEpisodeSources,
  filterAndSortAnimeGroups,
  filterEpisodesInFolder,
  formatEpisodeDisplayTitle,
  groupEpisodesByAnime,
  normalizeAnimeKey,
  resolveCanonicalAnimeName,
  sortAnimeEpisodes,
  UNASSIGNED_ANIME_KEY,
  UNASSIGNED_ANIME_LABEL,
} from '@/lib/anime-library';
import {
  getActiveAdminView,
  parseAdminSearch,
  resolveAdminBackPlan,
} from '@/lib/admin-navigation';
import {
  createEpisode,
  type DiagnosticSqlTag,
  sanitizeEpisodeInput,
  updateEpisode,
} from '@/lib/db';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import type { EpisodeDto, PlayerEpisode } from '@/lib/types';

function makeEpisode(overrides: Partial<EpisodeDto> = {}): EpisodeDto {
  return {
    id: 'ep_default_01',
    anime_name: null,
    episode_number: null,
    opening_start_seconds: null,
    opening_end_seconds: null,
    title: 'Episódio sem título',
    poster_url: 'https://cdn.example.com/poster.jpg',
    video_url: 'https://cdn.example.com/ep.m3u8',
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    source_kind: null,
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
    public_url: 'https://hikari-player-2.vercel.app/e/ep_default_01',
    created_at: '2026-11-10T12:00:00.000Z',
    updated_at: '2026-11-10T12:00:00.000Z',
    ...overrides,
  };
}

describe('Biblioteca administrativa agrupada por anime', () => {
  it('1. agrupa episódios por nome do anime (ignorando caixa/espaços extras) e coloca registros antigos em "Sem anime associado"', () => {
    const episodes: EpisodeDto[] = [
      makeEpisode({
        id: 'id_1',
        anime_name: 'Frieren',
        episode_number: '2',
        title: 'Não Precisa Ser Mágica',
        poster_url: 'https://cdn.example.com/frieren-2.jpg',
        created_at: '2026-11-15T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'id_2',
        anime_name: '  frieren  ',
        episode_number: '1',
        title: 'O Fim da Jornada',
        poster_url: 'https://cdn.example.com/frieren-1.jpg',
        created_at: '2026-11-12T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'id_3',
        anime_name: 'Solo Leveling',
        episode_number: '10',
        title: '',
        poster_url: 'https://cdn.example.com/solo-10.jpg',
        created_at: '2026-11-18T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'id_4',
        anime_name: null,
        episode_number: null,
        title: 'Registro antigo sem anime',
        poster_url: 'https://cdn.example.com/old.jpg',
        created_at: '2026-11-01T12:00:00.000Z',
      }),
    ];

    const groups = groupEpisodesByAnime(episodes);
    expect(groups).toHaveLength(3);

    const frieren = groups.find((g) => g.key === 'frieren');
    expect(frieren).toBeDefined();
    expect(frieren?.episodeCount).toBe(2);
    expect(frieren?.representativePosterUrl).toBe('https://cdn.example.com/frieren-2.jpg');
    expect(frieren?.episodes.map((e) => e.episode_number)).toEqual(['1', '2']);

    const solo = groups.find((g) => g.key === 'solo leveling');
    expect(solo?.episodeCount).toBe(1);

    const unassigned = groups.find((g) => g.key === UNASSIGNED_ANIME_KEY);
    expect(unassigned).toBeDefined();
    expect(unassigned?.name).toBe(UNASSIGNED_ANIME_LABEL);
    expect(unassigned?.isUnassigned).toBe(true);
    expect(unassigned?.episodeCount).toBe(1);
    expect(unassigned?.episodes[0].id).toBe('id_4');
  });

  it('2. filtra animes na pesquisa (sem diferenciar acentos/maiúsculas) e ordena por nome ou cadastro mais recente', () => {
    const episodes: EpisodeDto[] = [
      makeEpisode({
        id: 'a1',
        anime_name: 'Attack on Titan',
        created_at: '2026-11-01T10:00:00.000Z',
      }),
      makeEpisode({
        id: 'b1',
        anime_name: 'Bocchi the Rock!',
        created_at: '2026-11-18T10:00:00.000Z',
      }),
      makeEpisode({
        id: 'c1',
        anime_name: 'Kaguya-sama: É Amor',
        created_at: '2026-11-10T10:00:00.000Z',
      }),
      makeEpisode({
        id: 'u1',
        anime_name: null,
        title: 'Antigo',
        created_at: '2026-11-19T10:00:00.000Z',
      }),
    ];

    const groups = groupEpisodesByAnime(episodes);

    const byRecent = filterAndSortAnimeGroups(groups, '', 'recent');
    expect(byRecent.map((g) => g.name)).toEqual([
      'Bocchi the Rock!',
      'Kaguya-sama: É Amor',
      'Attack on Titan',
      UNASSIGNED_ANIME_LABEL,
    ]);

    const byName = filterAndSortAnimeGroups(groups, '', 'name');
    expect(byName.map((g) => g.name)).toEqual([
      'Attack on Titan',
      'Bocchi the Rock!',
      'Kaguya-sama: É Amor',
      UNASSIGNED_ANIME_LABEL,
    ]);

    const searched = filterAndSortAnimeGroups(groups, 'e amor', 'name');
    expect(searched.map((g) => g.name)).toEqual(['Kaguya-sama: É Amor']);
  });

  it('3. ordena episódios numericamente dentro do anime (1, 2, 10, 12.5) e conta fontes preservadas', () => {
    const sorted = sortAnimeEpisodes([
      makeEpisode({ id: 'e10', episode_number: '10' }),
      makeEpisode({ id: 'e2', episode_number: '2' }),
      makeEpisode({ id: 'e12_5', episode_number: '12.5' }),
      makeEpisode({ id: 'e1', episode_number: '01' }),
      makeEpisode({ id: 'e_none', episode_number: null, created_at: '2026-11-18T00:00:00.000Z' }),
    ]);

    expect(sorted.map((e) => e.id)).toEqual(['e1', 'e2', 'e10', 'e12_5', 'e_none']);

    const legacyMultiSource = makeEpisode({
      video_url: 'https://cdn.example.com/1.m3u8',
      video_url_2: 'https://cdn.example.com/2.mp4',
      video_url_3: 'https://cdn.example.com/3.php',
    });
    expect(countEpisodeSources(legacyMultiSource)).toBe(3);
  });

  it('4. formata título público preservando títulos existentes e gerando fallback apenas quando título está vazio', () => {
    expect(
      formatEpisodeDisplayTitle({
        anime_name: 'Bleach',
        episode_number: '05',
        title: 'Título Original',
      })
    ).toBe('Título Original');

    expect(
      formatEpisodeDisplayTitle({
        anime_name: 'Bleach',
        episode_number: '05',
        title: '',
      })
    ).toBe('Bleach · Episódio 05');

    expect(
      formatEpisodeDisplayTitle({
        anime_name: 'Bleach',
        episode_number: null,
        title: '',
      })
    ).toBe('Bleach');
  });
});

describe('Persistência, Player único e preservação de registros antigos', () => {
  it('5. valida entrada permitindo título opcional quando anime_name está preenchido e rejeita quando ambos estão vazios', () => {
    const valid = sanitizeEpisodeInput({
      anime_name: '  Dandadan  ',
      episode_number: ' 01 ',
      title: '',
      poster_url: 'https://cdn.example.com/poster.jpg',
      video_url: 'https://cdn.example.com/ep1.m3u8',
      source_kind: 'hls',
    });

    expect(valid.anime_name).toBe('Dandadan');
    expect(valid.episode_number).toBe('01');
    expect(valid.title).toBe('');
    expect(valid.video_url_2).toBeUndefined();

    expect(() =>
      sanitizeEpisodeInput({
        anime_name: '',
        episode_number: '01',
        title: '',
        poster_url: 'https://cdn.example.com/poster.jpg',
        video_url: 'https://cdn.example.com/ep1.m3u8',
      })
    ).toThrow(/nome do anime ou o título/i);
  });

  it('6. cadastra novo episódio com anime_name e episode_number preservando formato do ID público', async () => {
    let capturedValues: unknown[] = [];
    const mockSql: DiagnosticSqlTag = async (_strings, ...values) => {
      capturedValues = values;
      return [
        {
          id: String(values[0]),
          anime_name: values[1],
          episode_number: values[2],
          title: values[3],
          poster_url: values[4],
          video_url: values[5],
          video_url_2: null,
          video_url_3: null,
          video_url_4: null,
          video_url_5: null,
          source_kind: values[10],
          source_kind_2: null,
          source_kind_3: null,
          source_kind_4: null,
          source_kind_5: null,
          force_proxy: true,
          force_proxy_2: true,
          force_proxy_3: true,
          force_proxy_4: true,
          force_proxy_5: true,
          created_at: '2026-11-19T12:00:00.000Z',
          updated_at: '2026-11-19T12:00:00.000Z',
        },
      ];
    };

    const created = await createEpisode(
      {
        anime_name: 'Frieren',
        episode_number: '03',
        title: 'Mágica para Matar',
        poster_url: 'https://cdn.example.com/f3.jpg',
        video_url: 'https://cdn.example.com/f3.m3u8',
        source_kind: 'hls',
      },
      mockSql
    );

    expect(created.id).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expect(created.anime_name).toBe('Frieren');
    expect(created.episode_number).toBe('03');
    expect(capturedValues[1]).toBe('Frieren');
    expect(capturedValues[2]).toBe('03');
  });

  it('7. ao editar episódio em modo Player único (sem campos 2..5), não sobrescreve fontes adicionais antigas no banco', async () => {
    let executedQuery = '';
    const mockSql: DiagnosticSqlTag = async (strings) => {
      executedQuery = strings.join(' ');
      return [
        {
          id: 'legacy_ep_1',
          anime_name: 'Bakemonogatari',
          episode_number: '01',
          title: 'Hitagi Crab - Parte 1',
          poster_url: 'https://cdn.example.com/bake-01.jpg',
          video_url: 'https://cdn.example.com/new-p1.m3u8',
          video_url_2: 'https://cdn.example.com/old-p2.mp4',
          video_url_3: 'https://cdn.example.com/old-p3.php',
          video_url_4: null,
          video_url_5: null,
          source_kind: 'hls',
          source_kind_2: 'mp4',
          source_kind_3: 'iframe',
          source_kind_4: null,
          source_kind_5: null,
          force_proxy: true,
          force_proxy_2: true,
          force_proxy_3: true,
          force_proxy_4: true,
          force_proxy_5: true,
          created_at: '2025-10-01T12:00:00.000Z',
          updated_at: '2026-11-19T12:00:00.000Z',
        },
      ];
    };

    const updated = await updateEpisode(
      'legacy_ep_1',
      {
        anime_name: 'Bakemonogatari',
        episode_number: '01',
        title: 'Hitagi Crab - Parte 1',
        poster_url: 'https://cdn.example.com/bake-01.jpg',
        video_url: 'https://cdn.example.com/new-p1.m3u8',
        source_kind: 'hls',
      },
      mockSql
    );

    expect(executedQuery).not.toContain('video_url_2 =');
    expect(executedQuery).not.toContain('source_kind_2 =');
    expect(executedQuery).not.toContain('force_proxy_2 =');
    expect(updated?.anime_name).toBe('Bakemonogatari');
    expect(updated?.episode_number).toBe('01');
    expect(updated?.video_url_2).toBe('https://cdn.example.com/old-p2.mp4');
    expect(updated?.video_url_3).toBe('https://cdn.example.com/old-p3.php');
  });

  it('8. confirma que o formulário administrativo expõe apenas Player 1 e não exibe Player 2–5 e usa navegação em pastas sem expansão vertical', () => {
    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );

    expect(adminSource).toContain('Player 1');
    expect(adminSource).not.toContain('Player 2');
    expect(adminSource).not.toContain('Player 3');
    expect(adminSource).not.toContain('Player 4');
    expect(adminSource).not.toContain('Player 5');
    expect(adminSource).toContain('Biblioteca de episódios');
    expect(adminSource).toContain('Voltar para animes');
    expect(adminSource).toContain('handleOpenAnimeFolder');
    expect(adminSource).toContain('#a855f7');
    expect(adminSource).not.toContain('Expandir todos');
    expect(adminSource).not.toContain('Recolher todos');
  });

  it('9. remove avisos grandes R2 dos cards da listagem mantendo badges compactos e aviso no formulário, sem importação de site', () => {
    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    const serverFnsSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/lib/server-fns.ts'),
      'utf8'
    );

    // 1. Cards sem aviso grande de R2
    expect(adminSource).not.toContain('r2EpisodeInspection');
    // 2. Indicadores compactos R2 e expirável preservados nos cards + aviso completo mantido no formulário
    expect(adminSource).toContain('src.r2Inspection.badgeLabel');
    expect(adminSource).toContain('expirável');
    expect(adminSource).toContain('primarySourceInfo?.r2Inspection.warningMessage');
    // 3 e 4. Ausência da seção, botão e servidor de Importar do site
    expect(adminSource).not.toContain('Importar do site');
    expect(adminSource).not.toContain('URL da página do episódio');
    expect(adminSource).not.toContain('adminImportFromSiteFn');
    expect(serverFnsSource).not.toContain('adminImportFromSiteFn');
    expect(serverFnsSource).not.toContain('processSiteImportServer');
    expect(serverFnsSource).not.toContain('site-import');
  });

  it('10. ordena numericamente variações como Ep 2/Ep 10/12.5, atualiza grupo ao editar anime e suporta busca e paginação', async () => {
    const { searchAndSortAnimeGroups, paginateItems } = await import('@/lib/anime-library');

    const mixedSorted = sortAnimeEpisodes([
      makeEpisode({ id: 'ep10', episode_number: 'Ep 10' }),
      makeEpisode({ id: 'ep2', episode_number: 'Ep 2' }),
      makeEpisode({ id: 'n1', episode_number: '1' }),
      makeEpisode({ id: 'ova', episode_number: 'OVA 1' }),
      makeEpisode({ id: 'n12_5', episode_number: '12.5' }),
    ]);
    expect(mixedSorted.map((e) => e.id)).toEqual(['n1', 'ep2', 'ep10', 'n12_5', 'ova']);

    const initialList: EpisodeDto[] = [
      makeEpisode({ id: 'e1', anime_name: 'Anime A', episode_number: '1', title: 'Início' }),
      makeEpisode({ id: 'e2', anime_name: 'Anime A', episode_number: '2', title: 'Batalha' }),
    ];
    expect(groupEpisodesByAnime(initialList)).toHaveLength(1);

    // Simula edição alterando o anime de e2 para Anime B
    const afterEdit: EpisodeDto[] = [
      initialList[0],
      { ...initialList[1], anime_name: 'Anime B' },
    ];
    const groupsAfterEdit = groupEpisodesByAnime(afterEdit);
    expect(groupsAfterEdit.map((g) => `${g.name}:${g.episodeCount}`)).toEqual([
      'Anime A:1',
      'Anime B:1',
    ]);

    const searchedByEpTitle = searchAndSortAnimeGroups(groupsAfterEdit, 'Batalha', 'name');
    expect(searchedByEpTitle).toHaveLength(1);
    expect(searchedByEpTitle[0].name).toBe('Anime B');

    const page1 = paginateItems([1, 2, 3, 4, 5], 1, 2);
    expect(page1.items).toEqual([1, 2]);
    expect(page1.totalPages).toBe(3);

    const page3 = paginateItems([1, 2, 3, 4, 5], 99, 2);
    expect(page3.page).toBe(3);
    expect(page3.items).toEqual([5]);
  });

  it('11. organiza episódios dentro da pasta por número e detecta Dublado/Legendado apenas pelos metadados existentes', async () => {
    const { detectEpisodeLanguageVariant, groupAnimeEpisodesByNumber } = await import(
      '@/lib/anime-library'
    );

    const episodes: EpisodeDto[] = [
      makeEpisode({
        id: 'ov_1_leg',
        anime_name: 'Overgeared',
        episode_number: '1',
        title: 'Overgeared - Episódio 1 Legendado',
      }),
      makeEpisode({
        id: 'ov_1_dub',
        anime_name: 'Overgeared',
        episode_number: '01',
        title: 'Overgeared - Episódio 1 Dublado',
      }),
      makeEpisode({
        id: 'ov_2_dub',
        anime_name: 'Overgeared',
        episode_number: '2',
        title: 'Overgeared - Episódio 2 Dublado',
      }),
      makeEpisode({
        id: 'ov_3_plain',
        anime_name: 'Overgeared',
        episode_number: '3',
        title: 'Overgeared - Episódio 3',
      }),
      makeEpisode({
        id: 'ov_no_num_a',
        anime_name: 'Overgeared',
        episode_number: null,
        title: 'Especial sem número A',
      }),
      makeEpisode({
        id: 'ov_no_num_b',
        anime_name: 'Overgeared',
        episode_number: null,
        title: 'Especial sem número B',
      }),
    ];

    expect(detectEpisodeLanguageVariant(episodes[0])).toBe('legendado');
    expect(detectEpisodeLanguageVariant(episodes[1])).toBe('dublado');
    expect(detectEpisodeLanguageVariant(episodes[3])).toBeNull();

    const grouped = groupAnimeEpisodesByNumber(episodes);
    expect(grouped.map((g) => g.episodeNumberLabel)).toEqual([
      'Episódio 1',
      'Episódio 2',
      'Episódio 3',
      'Especial sem número A',
      'Especial sem número B',
    ]);

    expect(grouped[0].episodes.map((e) => e.id)).toEqual(['ov_1_dub', 'ov_1_leg']);
    expect(grouped[1].episodes.map((e) => e.id)).toEqual(['ov_2_dub']);
    expect(grouped[2].episodes.map((e) => e.id)).toEqual(['ov_3_plain']);
  });

  it('12. normaliza nomes evitando pastas duplicadas por caixa, espaços extras ou acentuação e resolve nome canônico', () => {
    expect(normalizeAnimeKey('  Kaguya-sama: É   Amor  ')).toBe('kaguya-sama: e amor');
    expect(normalizeAnimeKey('kaguya-sama: e amor')).toBe('kaguya-sama: e amor');
    expect(areSameAnimeFolder('Kaguya-sama: É Amor', '  kaguya-sama:  e   amor ')).toBe(true);
    expect(areSameAnimeFolder('Frieren', 'Solo Leveling')).toBe(false);
    expect(areSameAnimeFolder(null, null)).toBe(false);

    const episodes: EpisodeDto[] = [
      makeEpisode({
        id: 'k1',
        anime_name: 'Kaguya-sama: e amor',
        episode_number: '1',
        created_at: '2026-11-10T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'k2',
        anime_name: '  Kaguya-sama:   É Amor  ',
        episode_number: '2',
        created_at: '2026-11-15T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'f1',
        anime_name: 'Frieren',
        episode_number: '1',
        created_at: '2026-11-12T12:00:00.000Z',
      }),
    ];

    const groups = groupEpisodesByAnime(episodes);
    expect(groups).toHaveLength(2);

    const kaguyaFolder = groups.find((g) => g.key === 'kaguya-sama: e amor');
    expect(kaguyaFolder).toBeDefined();
    expect(kaguyaFolder?.episodeCount).toBe(2);
    expect(kaguyaFolder?.episodes.map((e) => e.id)).toEqual(['k1', 'k2']);

    // Resolve entrada com variação de caixa/espaço/acento para o nome canônico da pasta existente
    expect(resolveCanonicalAnimeName('  kaguya-sama: e   amor ', groups)).toBe(
      kaguyaFolder?.name
    );
    expect(resolveCanonicalAnimeName('  Novo   Anime ', groups)).toBe('Novo Anime');
    expect(resolveCanonicalAnimeName('   ', groups)).toBeNull();
  });

  it('13. garante navegação dentro/fora de pastas e bloqueio automático do nome do anime ao criar episódio dentro da pasta', () => {
    const folderSearch = parseAdminSearch({ folder: 'Frieren' });
    expect(folderSearch).toEqual({ folder: 'Frieren' });
    expect(getActiveAdminView(folderSearch)).toBe('library');

    const createInsideFolder = parseAdminSearch({ view: 'create', anime: 'Frieren' });
    expect(createInsideFolder).toEqual({ view: 'create', anime: 'Frieren' });
    expect(getActiveAdminView(createInsideFolder)).toBe('create');

    const createOutsideFolder = parseAdminSearch({ view: 'create' });
    expect(createOutsideFolder).toEqual({ view: 'create' });

    const backPlan = resolveAdminBackPlan({ canGoBack: false, currentView: 'create' });
    expect(backPlan).toEqual({
      type: 'navigate_fallback',
      to: '/admin',
      search: {},
      replace: true,
    });

    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    expect(adminSource).toContain('lockedFolderAnimeName');
    expect(adminSource).toContain('Pasta fixa');
    expect(adminSource).toContain('readOnly={Boolean(lockedFolderAnimeName)}');
    expect(adminSource).toContain('aria-readonly={Boolean(lockedFolderAnimeName)}');
    expect(adminSource).toContain('resolveCanonicalAnimeName(search.anime, animeGroups)');
  });

  it('14. associa/move episódio existente individualmente preservando ID, Players 1–5, referers, proxy, capa, opening e reprodução pública /e/:id', async () => {
    let executedQuery = '';
    let capturedAnimeName: unknown = null;

    const existingEpisodeRow: PlayerEpisode = {
      id: 'ep_preserve_01',
      anime_name: null,
      episode_number: '04',
      opening_start_seconds: 85,
      opening_end_seconds: 175,
      title: 'Episódio Especial Dublado',
      poster_url: 'https://cdn.example.com/poster-04.jpg',
      video_url: 'https://cdn.example.com/p1.m3u8',
      video_url_2: 'https://cdn.example.com/p2.mp4',
      video_url_3: 'https://cdn.example.com/p3.php',
      video_url_4: 'https://cdn.example.com/p4.m3u8',
      video_url_5: 'https://cdn.example.com/p5.mp4',
      source_kind: 'hls',
      source_kind_2: 'mp4',
      source_kind_3: 'iframe',
      source_kind_4: 'hls',
      source_kind_5: 'mp4',
      source_referer: 'https://ref.example.com/p1',
      source_referer_2: 'https://ref.example.com/p2',
      source_referer_3: null,
      source_referer_4: 'https://ref.example.com/p4',
      source_referer_5: null,
      force_proxy: true,
      force_proxy_2: false,
      force_proxy_3: true,
      force_proxy_4: true,
      force_proxy_5: false,
      created_at: '2026-10-01T12:00:00.000Z',
      updated_at: '2026-11-20T12:00:00.000Z',
    };

    const mockSql: DiagnosticSqlTag = async (strings, ...values) => {
      executedQuery = strings.join(' ');
      capturedAnimeName = values[0];
      return [
        {
          ...existingEpisodeRow,
          anime_name: String(values[0]),
          updated_at: '2026-12-15T10:00:00.000Z',
        },
      ];
    };

    const updated = await updateEpisode(
      existingEpisodeRow.id,
      {
        anime_name: 'Frieren',
        episode_number: existingEpisodeRow.episode_number,
        opening_start_seconds: existingEpisodeRow.opening_start_seconds,
        opening_end_seconds: existingEpisodeRow.opening_end_seconds,
        title: existingEpisodeRow.title,
        poster_url: existingEpisodeRow.poster_url,
        video_url: existingEpisodeRow.video_url,
        source_kind: existingEpisodeRow.source_kind,
        source_referer: existingEpisodeRow.source_referer,
        force_proxy: existingEpisodeRow.force_proxy,
      },
      mockSql
    );

    expect(capturedAnimeName).toBe('Frieren');
    expect(executedQuery).not.toContain('video_url_2 =');
    expect(executedQuery).not.toContain('video_url_3 =');
    expect(executedQuery).not.toContain('video_url_4 =');
    expect(executedQuery).not.toContain('video_url_5 =');

    expect(updated?.id).toBe('ep_preserve_01');
    expect(updated?.anime_name).toBe('Frieren');
    expect(updated?.video_url).toBe('https://cdn.example.com/p1.m3u8');
    expect(updated?.video_url_2).toBe('https://cdn.example.com/p2.mp4');
    expect(updated?.video_url_3).toBe('https://cdn.example.com/p3.php');
    expect(updated?.video_url_4).toBe('https://cdn.example.com/p4.m3u8');
    expect(updated?.video_url_5).toBe('https://cdn.example.com/p5.mp4');
    expect(updated?.opening_start_seconds).toBe(85);
    expect(updated?.opening_end_seconds).toBe(175);
    expect(updated?.poster_url).toBe('https://cdn.example.com/poster-04.jpg');

    const publicResult = buildPublicEpisodeResult(updated!);
    expect(publicResult.status).toBe('ok');
    if (publicResult.status === 'ok') {
      expect(publicResult.episode.id).toBe('ep_preserve_01');
      expect(publicResult.episode.anime_name).toBe('Frieren');
      expect(publicResult.episode.opening_start_seconds).toBe(85);
      expect(publicResult.episode.opening_end_seconds).toBe(175);
      expect(publicResult.episode.sources).toHaveLength(5);
    }

    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    expect(adminSource).toContain('handleOpenFolderAssign');
    expect(adminSource).toContain('handleSaveFolderAssign');
    expect(adminSource).toContain('Associar à pasta');
    expect(adminSource).toContain('Mover para pasta');
  });

  it('15. isola pastas por anime na aba/modal Mux exibindo exclusivamente episódios do anime selecionado sem misturar animes', () => {
    const episodes: EpisodeDto[] = [
      makeEpisode({
        id: 'naruto_1_dub',
        anime_name: 'Naruto',
        episode_number: '1',
        title: 'Naruto Ep 1 Dublado',
        created_at: '2026-11-15T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'naruto_1_leg',
        anime_name: 'naruto',
        episode_number: '1',
        title: 'Naruto Ep 1 Legendado',
        created_at: '2026-11-10T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'bleach_1_leg',
        anime_name: 'Bleach',
        episode_number: '1',
        title: 'Bleach Ep 1 Legendado',
        created_at: '2026-11-12T12:00:00.000Z',
      }),
      makeEpisode({
        id: 'sem_anime_1',
        anime_name: null,
        episode_number: '1',
        title: 'Avulso',
        created_at: '2026-11-01T12:00:00.000Z',
      }),
    ];

    const folders = groupEpisodesByAnime(episodes).filter((g) => !g.isUnassigned);
    expect(folders.map((f) => `${f.name}:${f.episodeCount}`)).toEqual([
      'Naruto:2',
      'Bleach:1',
    ]);

    const narutoFolder = folders.find((f) => f.key === 'naruto');
    const bleachFolder = folders.find((f) => f.key === 'bleach');
    expect(narutoFolder).toBeDefined();
    expect(bleachFolder).toBeDefined();

    const filteredInNaruto = filterEpisodesInFolder(narutoFolder!.episodes, 'dublado');
    expect(filteredInNaruto.map((e) => e.id)).toEqual(['naruto_1_dub']);
    expect(
      narutoFolder!.episodes.every((ep) => areSameAnimeFolder(ep.anime_name, 'Naruto'))
    ).toBe(true);
    expect(
      areSameAnimeFolder(narutoFolder!.episodes[0].anime_name, bleachFolder!.episodes[0].anime_name)
    ).toBe(false);

    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    expect(adminSource).toContain('muxAnimeFolders');
    expect(adminSource).toContain('muxActiveFolder');
    expect(adminSource).toContain('muxFolderEpisodes');
    expect(adminSource).toContain('Voltar para pastas');
    expect(adminSource).toContain('areSameAnimeFolder(ep1.anime_name, ep2.anime_name)');
  });
});


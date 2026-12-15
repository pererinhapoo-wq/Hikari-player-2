import type { EpisodeDto } from '@/lib/types';

export const UNASSIGNED_ANIME_KEY = '__unassigned__';
export const UNASSIGNED_ANIME_LABEL = 'Sem anime associado';

export type AnimeSortMode = 'recent' | 'name';

export interface AnimeGroup {
  key: string;
  name: string;
  isUnassigned: boolean;
  episodes: EpisodeDto[];
  episodeCount: number;
  representativePosterUrl: string | null;
  latestCreatedAt: string;
  latestTimestamp: number;
}

export function sanitizeAnimeName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeEpisodeNumber(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizeAnimeKey(name: string | null | undefined): string {
  const cleaned = sanitizeAnimeName(name);
  if (!cleaned) return UNASSIGNED_ANIME_KEY;
  return cleaned
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR');
}

export function resolveCanonicalAnimeName(
  inputName: string | null | undefined,
  existingGroups: readonly Pick<AnimeGroup, 'key' | 'name' | 'isUnassigned'>[]
): string | null {
  const cleaned = sanitizeAnimeName(inputName);
  if (!cleaned) return null;
  const key = normalizeAnimeKey(cleaned);
  const existing = existingGroups.find((group) => !group.isUnassigned && group.key === key);
  return existing ? existing.name : cleaned;
}

export function areSameAnimeFolder(
  animeA: string | null | undefined,
  animeB: string | null | undefined
): boolean {
  const keyA = normalizeAnimeKey(animeA);
  const keyB = normalizeAnimeKey(animeB);
  return keyA !== UNASSIGNED_ANIME_KEY && keyA === keyB;
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .trim();
}

export function formatEpisodeDisplayTitle(ep: {
  anime_name?: string | null;
  episode_number?: string | null;
  title?: string | null;
}): string {
  const title = ep.title?.trim() ?? '';
  if (title) return title;

  const anime = sanitizeAnimeName(ep.anime_name);
  const epNum = sanitizeEpisodeNumber(ep.episode_number);

  if (anime && epNum) {
    return `${anime} · Episódio ${epNum}`;
  }
  if (anime) {
    return anime;
  }
  if (epNum) {
    return `Episódio ${epNum}`;
  }
  return 'Episódio';
}

export function formatEpisodeIdentification(ep: {
  anime_name?: string | null;
  episode_number?: string | null;
  title?: string | null;
}): string {
  const anime = sanitizeAnimeName(ep.anime_name);
  const epNum = sanitizeEpisodeNumber(ep.episode_number);
  const title = typeof ep.title === 'string' ? ep.title.trim() : '';

  const parts: string[] = [];
  if (anime) parts.push(anime);
  if (epNum) parts.push(`Episódio ${epNum}`);
  if (title) parts.push(title);

  return parts.length > 0 ? parts.join(' · ') : 'Episódio';
}

const DUBBED_SUFFIX = 'Dublado';
const HAS_DUBBED_WORD_RE = /\bdublado\b/i;

export function buildDubbedEpisodeTitle(ep: {
  anime_name?: string | null;
  episode_number?: string | null;
  title?: string | null;
}): string {
  const rawTitle =
    typeof ep.title === 'string' ? ep.title.trim().replace(/\s+/g, ' ') : '';
  const base = rawTitle || formatEpisodeDisplayTitle(ep);

  if (HAS_DUBBED_WORD_RE.test(base)) {
    return base.slice(0, 200).trim();
  }

  const suffix = ` ${DUBBED_SUFFIX}`;
  const maxBaseLen = 200 - suffix.length;
  const trimmedBase =
    base.length > maxBaseLen ? base.slice(0, maxBaseLen).trimEnd() : base;

  return `${trimmedBase}${suffix}`;
}

function extractEpisodeNumericValue(raw: string): number | null {
  const direct = Number(raw.replace(',', '.'));
  if (Number.isFinite(direct)) return direct;

  const match = raw.match(/^(?:ep(?:is[oó]dio)?\.?\s*|#)?(\d+(?:[.,]\d+)?)/i);
  if (!match) return null;

  const parsed = Number(match[1].replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

export function sortAnimeEpisodes(episodes: EpisodeDto[]): EpisodeDto[] {
  return [...episodes].sort((a, b) => {
    const numA = sanitizeEpisodeNumber(a.episode_number);
    const numB = sanitizeEpisodeNumber(b.episode_number);

    if (numA && numB) {
      const parsedA = extractEpisodeNumericValue(numA);
      const parsedB = extractEpisodeNumericValue(numB);
      if (parsedA !== null && parsedB !== null) {
        if (parsedA !== parsedB) {
          return parsedA - parsedB;
        }
      } else if (parsedA !== null && parsedB === null) {
        return -1;
      } else if (parsedA === null && parsedB !== null) {
        return 1;
      }

      const cmp = numA.localeCompare(numB, 'pt-BR', { numeric: true, sensitivity: 'base' });
      if (cmp !== 0) return cmp;
    } else if (numA && !numB) {
      return -1;
    } else if (!numA && numB) {
      return 1;
    }

    const timeA = Date.parse(a.created_at) || 0;
    const timeB = Date.parse(b.created_at) || 0;
    return timeB - timeA;
  });
}

export function groupEpisodesByAnime(episodes: EpisodeDto[]): AnimeGroup[] {
  const map = new Map<
    string,
    {
      name: string;
      isUnassigned: boolean;
      episodes: EpisodeDto[];
      representativePosterUrl: string | null;
      latestCreatedAt: string;
      latestTimestamp: number;
    }
  >();

  for (const ep of episodes) {
    const cleanName = sanitizeAnimeName(ep.anime_name);
    const isUnassigned = !cleanName;
    const key = isUnassigned ? UNASSIGNED_ANIME_KEY : normalizeAnimeKey(cleanName);
    const epTimestamp = Date.parse(ep.created_at) || 0;
    const posterCandidate = ep.poster_url?.trim() || null;

    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        name: cleanName ?? UNASSIGNED_ANIME_LABEL,
        isUnassigned,
        episodes: [ep],
        representativePosterUrl: posterCandidate,
        latestCreatedAt: ep.created_at,
        latestTimestamp: epTimestamp,
      });
      continue;
    }

    existing.episodes.push(ep);
    if (!existing.representativePosterUrl && posterCandidate) {
      existing.representativePosterUrl = posterCandidate;
    }
    if (epTimestamp >= existing.latestTimestamp) {
      existing.latestTimestamp = epTimestamp;
      existing.latestCreatedAt = ep.created_at;
      if (cleanName) {
        existing.name = cleanName;
      }
    }
  }

  return Array.from(map.entries()).map(([key, group]) => ({
    key,
    name: group.name,
    isUnassigned: group.isUnassigned,
    episodes: sortAnimeEpisodes(group.episodes),
    episodeCount: group.episodes.length,
    representativePosterUrl: group.representativePosterUrl,
    latestCreatedAt: group.latestCreatedAt,
    latestTimestamp: group.latestTimestamp,
  }));
}

function sortGroups(groups: AnimeGroup[], sortBy: AnimeSortMode): AnimeGroup[] {
  return [...groups].sort((a, b) => {
    if (a.isUnassigned !== b.isUnassigned) {
      return a.isUnassigned ? 1 : -1;
    }

    if (sortBy === 'name') {
      return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base', numeric: true });
    }

    if (b.latestTimestamp !== a.latestTimestamp) {
      return b.latestTimestamp - a.latestTimestamp;
    }

    return a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base', numeric: true });
  });
}

export function filterAndSortAnimeGroups(
  groups: AnimeGroup[],
  query: string,
  sortBy: AnimeSortMode
): AnimeGroup[] {
  const normalizedQuery = normalizeSearchText(query);

  const filtered = normalizedQuery
    ? groups.filter((group) => normalizeSearchText(group.name).includes(normalizedQuery))
    : [...groups];

  return sortGroups(filtered, sortBy);
}

export function searchAndSortAnimeGroups(
  groups: AnimeGroup[],
  query: string,
  sortBy: AnimeSortMode
): AnimeGroup[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return sortGroups(groups, sortBy);
  }

  const matched: AnimeGroup[] = [];
  for (const group of groups) {
    if (normalizeSearchText(group.name).includes(normalizedQuery)) {
      matched.push(group);
      continue;
    }

    const matchingEpisodes = group.episodes.filter((ep) => {
      const candidates = [
        ep.title,
        ep.episode_number,
        ep.id,
        formatEpisodeDisplayTitle(ep),
        formatEpisodeIdentification(ep),
      ];
      return candidates.some((field) =>
        field ? normalizeSearchText(field).includes(normalizedQuery) : false
      );
    });

    if (matchingEpisodes.length > 0) {
      matched.push({
        ...group,
        episodes: matchingEpisodes,
        episodeCount: matchingEpisodes.length,
      });
    }
  }

  return sortGroups(matched, sortBy);
}

export interface PaginatedResult<T> {
  items: T[];
  page: number;
  totalPages: number;
  totalItems: number;
  startIndex: number;
  endIndex: number;
}

export function paginateItems<T>(
  items: T[],
  requestedPage: number,
  pageSize: number
): PaginatedResult<T> {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
  const page = Math.min(Math.max(1, Math.floor(requestedPage) || 1), totalPages);
  const startIndex = (page - 1) * safeSize;
  const endIndex = Math.min(startIndex + safeSize, totalItems);
  return {
    items: items.slice(startIndex, endIndex),
    page,
    totalPages,
    totalItems,
    startIndex,
    endIndex,
  };
}

export function countEpisodeSources(ep: Pick<
  EpisodeDto,
  'video_url' | 'video_url_2' | 'video_url_3' | 'video_url_4' | 'video_url_5'
>): number {
  return [
    ep.video_url,
    ep.video_url_2,
    ep.video_url_3,
    ep.video_url_4,
    ep.video_url_5,
  ].filter((u) => Boolean(u && u.trim())).length;
}

export function toggleSingleMirrorPanel(
  currentOpenEpisodeId: string | null,
  targetEpisodeId: string
): string | null {
  return currentOpenEpisodeId === targetEpisodeId ? null : targetEpisodeId;
}

export function isEpisodeMirrorPanelOpen(
  currentOpenEpisodeId: string | null,
  episodeId: string
): boolean {
  return currentOpenEpisodeId === episodeId;
}

export type EpisodeLanguageVariant = 'dublado' | 'legendado' | null;

const HAS_SUBBED_WORD_RE = /\blegendado\b/i;

export function detectEpisodeLanguageVariant(ep: {
  title?: string | null;
  episode_number?: string | null;
}): EpisodeLanguageVariant {
  const candidates = [ep.title, ep.episode_number].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );

  for (const text of candidates) {
    if (HAS_DUBBED_WORD_RE.test(text)) {
      return 'dublado';
    }
  }

  for (const text of candidates) {
    if (HAS_SUBBED_WORD_RE.test(text)) {
      return 'legendado';
    }
  }

  return null;
}

export interface EpisodeNumberGroup {
  key: string;
  episodeNumberLabel: string;
  hasExplicitNumber: boolean;
  episodes: EpisodeDto[];
}

function languageSortWeight(variant: EpisodeLanguageVariant): number {
  if (variant === 'dublado') return 0;
  if (variant === 'legendado') return 1;
  return 2;
}

export function groupAnimeEpisodesByNumber(episodes: EpisodeDto[]): EpisodeNumberGroup[] {
  const sorted = sortAnimeEpisodes(episodes);
  const buckets = new Map<string, EpisodeNumberGroup>();

  for (const ep of sorted) {
    const epNum = sanitizeEpisodeNumber(ep.episode_number);
    let key: string;
    let label: string;
    let hasExplicitNumber = false;

    if (epNum) {
      hasExplicitNumber = true;
      const parsedNum = extractEpisodeNumericValue(epNum);
      if (parsedNum !== null) {
        key = `num:${parsedNum}`;
        label = `Episódio ${Number.isInteger(parsedNum) ? String(parsedNum) : epNum}`;
      } else {
        key = `text:${epNum.toLocaleLowerCase('pt-BR')}`;
        label = epNum;
      }
    } else {
      key = `unnumbered:${ep.id}`;
      label = formatEpisodeDisplayTitle(ep);
    }

    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        key,
        episodeNumberLabel: label,
        hasExplicitNumber,
        episodes: [ep],
      });
    } else {
      existing.episodes.push(ep);
    }
  }

  return Array.from(buckets.values()).map((group) => ({
    ...group,
    episodes: [...group.episodes].sort((a, b) => {
      const weightDiff =
        languageSortWeight(detectEpisodeLanguageVariant(a)) -
        languageSortWeight(detectEpisodeLanguageVariant(b));
      if (weightDiff !== 0) return weightDiff;
      return 0;
    }),
  }));
}

export function filterEpisodesInFolder(episodes: EpisodeDto[], query: string): EpisodeDto[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return episodes;

  return episodes.filter((ep) => {
    const candidates = [
      ep.title,
      ep.episode_number,
      ep.id,
      formatEpisodeDisplayTitle(ep),
      formatEpisodeIdentification(ep),
    ];
    return candidates.some((field) =>
      field ? normalizeSearchText(field).includes(normalizedQuery) : false
    );
  });
}

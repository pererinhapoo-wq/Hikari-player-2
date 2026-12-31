import { createFileRoute } from '@tanstack/react-router';
import { AlertTriangle, Film } from 'lucide-react';
import { EpisodePlayer } from '@/components/EpisodePlayer';
import { HikariPurpleReveal } from '@/components/HikariPurpleReveal';
import { getActiveSourcePreconnectLinks } from '@/lib/hls-playback';
import { resolvePlayerPosterUrl } from '@/lib/image-optimization';
import { getPublicEpisodeFn } from '@/lib/server-fns';

function hasRemoteControlSource(loaderData: unknown): boolean {
  if (!loaderData || typeof loaderData !== 'object') return false;
  const candidate = loaderData as {
    status?: string;
    episode?: {
      sources?: Array<{ provider?: string }>;
      qualities?: Array<{ source?: { provider?: string } }>;
    };
  };
  if (candidate.status !== 'ok') {
    return false;
  }
  const hasInSources =
    Array.isArray(candidate.episode?.sources) &&
    candidate.episode.sources.some((src) => src?.provider === 'remote_control');
  const hasInQualities =
    Array.isArray(candidate.episode?.qualities) &&
    candidate.episode.qualities.some(
      (entry) => entry?.source?.provider === 'remote_control'
    );
  return hasInSources || hasInQualities;
}

export const Route = createFileRoute('/e/$id')({
  loader: async ({ params }) => {
    return await getPublicEpisodeFn({ data: { id: params.id } });
  },
  headers: ({ loaderData }) => ({
    'Cache-Control': 'private, no-store',
    'CDN-Cache-Control': 'private, no-store',
    ...(hasRemoteControlSource(loaderData)
      ? { 'Referrer-Policy': 'no-referrer' }
      : {}),
  }),
  head: ({ loaderData }) => {
    const title =
      loaderData?.status === 'ok'
        ? `${loaderData.episode.title} · Player`
        : 'Episódio não encontrado · Player';
    const posterUrl =
      loaderData?.status === 'ok' && loaderData.episode.poster_url
        ? resolvePlayerPosterUrl(loaderData.episode.poster_url)
        : null;
    const ogImage = posterUrl && !posterUrl.endsWith('placeholder.svg') ? posterUrl : null;
    const preconnectLinks =
      loaderData?.status === 'ok'
        ? getActiveSourcePreconnectLinks(loaderData.episode.sources)
        : [];
    const isRemoteControl = hasRemoteControlSource(loaderData);
    return {
      meta: [
        ...(isRemoteControl ? [{ name: 'referrer', content: 'no-referrer' }] : []),
        { title },
        { property: 'og:title', content: title },
        ...(ogImage ? [{ property: 'og:image', content: ogImage }] : []),
      ],
      links: preconnectLinks,
    };
  },
  component: PublicEpisodePage,
});

function PublicEpisodePage() {
  const data = Route.useLoaderData();

  if (data.status === 'db_unconfigured') {
    return (
      <main className="min-h-screen bg-transparent flex items-center justify-center px-6 py-12">
        <div className="max-w-md w-full bg-[#11151E]/95 border border-white/10 rounded-xl p-8 text-center">
          <AlertTriangle className="w-10 h-10 text-amber-400 mx-auto mb-3" />
          <h1 className="text-lg font-semibold text-white">Banco de dados não configurado</h1>
          <p className="mt-2 text-sm text-slate-400">
            Configure a variável <code className="font-mono text-slate-300">DATABASE_URL</code>{' '}
            do Neon e aplique a migration para carregar episódios.
          </p>
        </div>
      </main>
    );
  }

  if (data.status === 'not_found') {
    return (
      <main className="min-h-screen bg-transparent flex items-center justify-center px-6 py-12">
        <div className="max-w-md w-full bg-[#11151E]/95 border border-white/10 rounded-xl p-8 text-center">
          <Film className="w-10 h-10 text-slate-500 mx-auto mb-3" />
          <h1 className="text-lg font-semibold text-white">Episódio não encontrado</h1>
          <p className="mt-2 text-sm text-slate-400">
            O link pode estar incorreto ou este episódio foi removido.
          </p>
        </div>
      </main>
    );
  }

  const { episode } = data;
  const displayTitle = (() => {
    const anime = episode.anime_name;
    const epNum = episode.episode_number;
    const epTitle = episode.episode_title;

    if (anime && epNum) {
      return `${anime} - Episódio ${epNum}${epTitle && epTitle !== `Episódio ${epNum}` && epTitle !== epNum ? ` - ${epTitle}` : ''}`;
    }
    if (anime && epTitle) {
      return `${anime} - ${epTitle}`;
    }
    return episode.title || epTitle || 'Episódio';
  })();

  return (
    <main className="min-h-screen bg-transparent flex flex-col items-center justify-center px-4 sm:px-8 py-6 sm:py-10">
      <HikariPurpleReveal />
      <div className="w-full max-w-5xl space-y-4 hikari-player-content-enter">
        <header className="hikari-header-enter flex items-center justify-between gap-3 sm:gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-xs sm:text-sm md:text-base lg:text-xl font-semibold tracking-tight text-white whitespace-nowrap">
              {displayTitle}
            </h1>
          </div>
          <span className="text-xs text-slate-500 whitespace-nowrap shrink-0">
            Player
          </span>
        </header>

        <EpisodePlayer
          episodeId={episode.id}
          title={episode.title}
          posterUrl={episode.poster_url}
          sources={episode.sources}
          qualities={episode.qualities}
          subtitles={episode.subtitles}
          openingStartSeconds={episode.opening_start_seconds}
          openingEndSeconds={episode.opening_end_seconds}
        />
      </div>
    </main>
  );
}

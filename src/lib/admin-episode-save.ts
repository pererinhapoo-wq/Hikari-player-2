import { sanitizeAnimeName, sanitizeEpisodeNumber } from '@/lib/anime-library';
import {
  type GeneratedThumbnailCandidate,
  type PendingThumbnailUpload,
  resolvePendingThumbnailUrl,
  resolveThumbnailUploadFilename,
} from '@/lib/thumbnail-utils';
import type { EpisodeDto, EpisodeFormPayload } from '@/lib/types';
import type { ExplicitSourceKind } from '@/lib/video-sources';

export interface ReservedCreateEpisodeState {
  episodeId: string;
  reservationToken: string;
}

export interface AdminEpisodeFormValues {
  anime_name: string;
  episode_number: string;
  title: string;
  opening_start: string;
  opening_end: string;
  poster_url: string;
  video_url: string;
  video_url_2?: string;
  video_url_480p?: string;
  video_url_720p?: string;
  video_url_1080p?: string;
  audio_url?: string;
  source_kind: ExplicitSourceKind | '';
  source_kind_2?: ExplicitSourceKind | '';
  source_referer: string;
  force_proxy: boolean;
}

export interface AdminEpisodeSaveInput {
  editingId: string | null;
  form: AdminEpisodeFormValues;
  openingRange: {
    opening_start_seconds: number | null;
    opening_end_seconds: number | null;
  };
  selectedThumbnail: GeneratedThumbnailCandidate | null;
  pendingUploadedThumb: PendingThumbnailUpload | null;
  reservedCreateEpisode: ReservedCreateEpisodeState | null;
}

export interface AdminEpisodeSaveDeps {
  reserveEpisodeId: () => Promise<
    { ok: true; episodeId: string; reservationToken: string } | { ok: false; error: string }
  >;
  uploadThumbnail: (params: {
    file: Blob;
    filename: string;
    animeName: string;
    episodeId: string;
    reservationToken: string | null;
  }) => Promise<{ ok: true; url: string } | { ok: false; error: string }>;
  createEpisode: (
    payload: EpisodeFormPayload
  ) => Promise<{ ok: true; episode: EpisodeDto } | { ok: false; error: string }>;
  updateEpisode: (
    payload: { id: string } & EpisodeFormPayload
  ) => Promise<{ ok: true; episode: EpisodeDto } | { ok: false; error: string }>;
  onReservationReady?: (reservation: ReservedCreateEpisodeState) => void;
  onPendingThumbReady?: (pendingThumb: PendingThumbnailUpload) => void;
}

export type AdminEpisodeSaveResult =
  | {
      ok: true;
      action: 'created' | 'updated';
      episode: EpisodeDto;
      reservedCreateEpisode: ReservedCreateEpisodeState | null;
      pendingUploadedThumb: PendingThumbnailUpload | null;
    }
  | {
      ok: false;
      error: string;
      reservedCreateEpisode: ReservedCreateEpisodeState | null;
      pendingUploadedThumb: PendingThumbnailUpload | null;
    };

export async function executeAdminEpisodeSave(
  input: AdminEpisodeSaveInput,
  deps: AdminEpisodeSaveDeps
): Promise<AdminEpisodeSaveResult> {
  const { editingId, form, openingRange, selectedThumbnail } = input;
  let activeReservation = input.reservedCreateEpisode;
  let activePendingThumb = input.pendingUploadedThumb;

  if (!editingId && !activeReservation) {
    const reserveRes = await deps.reserveEpisodeId();
    if (!reserveRes.ok) {
      return {
        ok: false,
        error: reserveRes.error,
        reservedCreateEpisode: null,
        pendingUploadedThumb: activePendingThumb,
      };
    }
    activeReservation = {
      episodeId: reserveRes.episodeId,
      reservationToken: reserveRes.reservationToken,
    };
    deps.onReservationReady?.(activeReservation);
  }

  let resolvedPosterUrl = form.poster_url.trim();

  if (selectedThumbnail) {
    const reusedPendingUrl = resolvePendingThumbnailUrl(selectedThumbnail.id, activePendingThumb);
    if (reusedPendingUrl) {
      resolvedPosterUrl = reusedPendingUrl;
    } else {
      const targetEpisodeId = editingId ?? activeReservation!.episodeId;
      const targetReservationToken = editingId ? null : activeReservation!.reservationToken;

      const uploadRes = await deps.uploadThumbnail({
        file: selectedThumbnail.blob,
        filename: resolveThumbnailUploadFilename(selectedThumbnail.blob.type),
        animeName: sanitizeAnimeName(form.anime_name) ?? '',
        episodeId: targetEpisodeId,
        reservationToken: targetReservationToken,
      });

      if (!uploadRes.ok) {
        return {
          ok: false,
          error: uploadRes.error,
          reservedCreateEpisode: activeReservation,
          pendingUploadedThumb: activePendingThumb,
        };
      }

      resolvedPosterUrl = uploadRes.url.trim();
      activePendingThumb = {
        thumbId: selectedThumbnail.id,
        url: resolvedPosterUrl,
      };
      deps.onPendingThumbReady?.(activePendingThumb);
    }
  }

  const trimmedVideoUrl2 =
    form.video_url_2 !== undefined ? form.video_url_2.trim() : undefined;

  const basePayload: EpisodeFormPayload = {
    anime_name: sanitizeAnimeName(form.anime_name),
    episode_number: sanitizeEpisodeNumber(form.episode_number),
    opening_start_seconds: openingRange.opening_start_seconds,
    opening_end_seconds: openingRange.opening_end_seconds,
    title: form.title.trim(),
    poster_url: resolvedPosterUrl,
    video_url: form.video_url.trim(),
    ...(trimmedVideoUrl2 !== undefined
      ? {
          video_url_2: trimmedVideoUrl2 || null,
          source_kind_2: trimmedVideoUrl2 ? (form.source_kind_2 ?? '') : null,
        }
      : {}),
    video_url_480p: (form.video_url_480p ?? '').trim() || null,
    video_url_720p: (form.video_url_720p ?? '').trim() || null,
    video_url_1080p: (form.video_url_1080p ?? '').trim() || null,
    audio_url: (form.audio_url ?? '').trim() || null,
    source_kind: form.source_kind,
    source_referer: form.source_referer.trim() || null,
    force_proxy: form.force_proxy,
  };

  if (editingId) {
    const updateRes = await deps.updateEpisode({
      id: editingId,
      ...basePayload,
    });
    if (!updateRes.ok) {
      return {
        ok: false,
        error: updateRes.error,
        reservedCreateEpisode: activeReservation,
        pendingUploadedThumb: activePendingThumb,
      };
    }

    return {
      ok: true,
      action: 'updated',
      episode: updateRes.episode,
      reservedCreateEpisode: activeReservation,
      pendingUploadedThumb: activePendingThumb,
    };
  }

  const createRes = await deps.createEpisode({
    ...basePayload,
    reserved_id: activeReservation!.episodeId,
    reservation_token: activeReservation!.reservationToken,
  });
  if (!createRes.ok) {
    return {
      ok: false,
      error: createRes.error,
      reservedCreateEpisode: activeReservation,
      pendingUploadedThumb: activePendingThumb,
    };
  }

  return {
    ok: true,
    action: 'created',
    episode: createRes.episode,
    reservedCreateEpisode: activeReservation,
    pendingUploadedThumb: activePendingThumb,
  };
}

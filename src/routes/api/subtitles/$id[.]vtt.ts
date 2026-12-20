import { createFileRoute } from '@tanstack/react-router';
import { handlePublicSubtitleVttRequest } from '@/lib/subtitles-server';

export const Route = createFileRoute('/api/subtitles/$id.vtt')({
  server: {
    handlers: {
      GET: async ({ params }) => handlePublicSubtitleVttRequest(params['id.vtt']),
    },
  },
});

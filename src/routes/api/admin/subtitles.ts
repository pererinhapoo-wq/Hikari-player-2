import { createFileRoute } from '@tanstack/react-router';
import { handleAdminSubtitlesRequest } from '@/lib/subtitles-server';

export const Route = createFileRoute('/api/admin/subtitles')({
  server: {
    handlers: {
      POST: async ({ request }) => handleAdminSubtitlesRequest(request),
    },
  },
});

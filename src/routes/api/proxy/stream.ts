import { createFileRoute } from '@tanstack/react-router';
import { handleProxyStreamRequest } from '@/lib/stream-proxy';
import { createUpstashLearnedRefererStore } from '@/lib/upstash-learned-referer';

// L1 em memória evita uma chamada Redis por segmento/playlist.
// As credenciais são lidas por requisição no runtime Cloudflare, nunca no bundle do cliente.
const learnedRefererStore = createUpstashLearnedRefererStore({
  getCredentials: () => ({
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
  }),
});

export const Route = createFileRoute('/api/proxy/stream')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        handleProxyStreamRequest(request, { learnedRefererStore }),
      HEAD: async ({ request }) =>
        handleProxyStreamRequest(request, { learnedRefererStore }),
      OPTIONS: async () =>
        new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'Range, Accept, Content-Type',
            'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
            'Access-Control-Max-Age': '86400',
          },
        }),
    },
  },
});

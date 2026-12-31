import { createFileRoute } from '@tanstack/react-router';
import { assertSafeExternalUrl, isTrustedMediaHost } from '@/lib/ssrf';
import { buildSignedProxyPath } from '@/lib/proxy-signing';

const MAX_SOURCE_URL_LENGTH = 8192;

export const Route = createFileRoute('/api/thumbnail-proxy-url')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const requestOrigin = new URL(request.url).origin;
        const origin = request.headers.get('origin');
        if (origin && origin !== requestOrigin) {
          return Response.json({ error: 'Origem da requisição não permitida.' }, { status: 403 });
        }

        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: 'Corpo JSON inválido.' }, { status: 400 });
        }

        const rawUrl =
          body && typeof body === 'object' && 'url' in body && typeof body.url === 'string'
            ? body.url.trim()
            : '';
        if (!rawUrl || rawUrl.length > MAX_SOURCE_URL_LENGTH) {
          return Response.json({ error: 'URL da fonte inválida.' }, { status: 400 });
        }

        try {
          const target = assertSafeExternalUrl(rawUrl);
          if (!isTrustedMediaHost(target.hostname) || !/\.(m3u8|m3u)$/i.test(target.pathname)) {
            return Response.json(
              { error: 'A fonte não pertence a um host HLS autorizado para captura.' },
              { status: 403 }
            );
          }

          const proxyPath = buildSignedProxyPath(target.toString());
          return Response.json(
            { proxyUrl: new URL(proxyPath, requestOrigin).toString() },
            {
              headers: {
                'Cache-Control': 'no-store',
                'Vary': 'Origin',
              },
            }
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Não foi possível preparar o proxy.';
          return Response.json({ error: message }, { status: 400 });
        }
      },
    },
  },
});

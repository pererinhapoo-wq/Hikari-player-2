import { createFileRoute } from '@tanstack/react-router';
import { verifyAdminRequest } from '@/lib/auth';

export async function handleDiagSecretsRequest(request: Request): Promise<Response> {
  const adminCheck = verifyAdminRequest(request);
  if (!adminCheck.authenticated) {
    return Response.json(
      { error: 'Não autorizado. Autenticação administrativa necessária.' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // 1. Process.env checks
  const processEnv = {
    databaseConfigured: Boolean(process.env.DATABASE_URL?.trim()),
    adminPasswordConfigured: Boolean(process.env.PLAYER_ADMIN_PASSWORD?.trim()),
    sessionSecretConfigured: Boolean(
      process.env.PLAYER_SESSION_SECRET?.trim() &&
        process.env.PLAYER_SESSION_SECRET.trim().length >= 16
    ),
  };

  // 2. Native Cloudflare Workers bindings (via Nitro request runtime context or globalThis.__env__)
  const cfEnv =
    (request as unknown as { runtime?: { cloudflare?: { env?: Record<string, unknown> } } })
      ?.runtime?.cloudflare?.env ??
    (globalThis as unknown as { __env__?: Record<string, unknown> }).__env__;

  const nativeEnv = cfEnv
    ? {
        databaseConfigured: Boolean(String(cfEnv.DATABASE_URL ?? '').trim()),
        adminPasswordConfigured: Boolean(String(cfEnv.PLAYER_ADMIN_PASSWORD ?? '').trim()),
        sessionSecretConfigured: Boolean(
          String(cfEnv.PLAYER_SESSION_SECRET ?? '').trim() &&
            String(cfEnv.PLAYER_SESSION_SECRET ?? '').trim().length >= 16
        ),
      }
    : null;

  return Response.json(
    {
      processEnv,
      nativeEnv,
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
      },
    }
  );
}

export const Route = createFileRoute('/api/diag-secrets')({
  server: {
    handlers: {
      GET: async ({ request }) => handleDiagSecretsRequest(request),
    },
  },
});

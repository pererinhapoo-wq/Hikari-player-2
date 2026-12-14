import { validateHttpUrl } from '@/lib/video-sources';

export interface GumletImportResult {
  ok: boolean;
  assetId?: string;
  error?: string;
}

export interface GumletStatusResult {
  ok: boolean;
  status?: string;
  playbackUrl?: string;
  error?: string;
}

export async function startGumletImport(inputUrl: string): Promise<GumletImportResult> {
  const apiKey = process.env.GUMLET_API_KEY?.trim();
  const workspaceId = process.env.GUMLET_WORKSPACE_ID?.trim();

  if (!apiKey) {
    return { ok: false, error: 'Variável de ambiente GUMLET_API_KEY não está configurada no servidor.' };
  }
  if (!workspaceId) {
    return { ok: false, error: 'Variável de ambiente GUMLET_WORKSPACE_ID não está configurada no servidor.' };
  }

  const validation = validateHttpUrl(inputUrl);
  if (!validation.valid || !validation.normalizedUrl) {
    return { ok: false, error: validation.error || 'URL M3U8 inválida para importação na Gumlet.' };
  }

  try {
    const response = await fetch('https://api.gumlet.com/v1/video/assets', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        input: validation.normalizedUrl,
        format: 'ABR',
      }),
      signal: AbortSignal.timeout(15000),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = (data as any)?.message || (data as any)?.error || `Gumlet API retornou status ${response.status}`;
      return { ok: false, error: msg };
    }

    const assetId = (data as any)?.asset_id || (data as any)?.id;
    if (!assetId) {
      return { ok: false, error: 'A Gumlet não retornou um asset_id válido.' };
    }

    return { ok: true, assetId: String(assetId) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Falha de rede ao iniciar importação na Gumlet.' };
  }
}

export async function getGumletAssetStatus(assetId: string): Promise<GumletStatusResult> {
  const apiKey = process.env.GUMLET_API_KEY?.trim();
  if (!apiKey) {
    return { ok: false, error: 'Variável de ambiente GUMLET_API_KEY não está configurada no servidor.' };
  }

  const cleanId = assetId.trim();
  if (!cleanId) {
    return { ok: false, error: 'ID do asset da Gumlet ausente.' };
  }

  try {
    const response = await fetch(`https://api.gumlet.com/v1/video/assets/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(10000),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = (data as any)?.message || (data as any)?.error || `Gumlet API retornou status ${response.status}`;
      return { ok: false, error: msg };
    }

    const status = String((data as any)?.status || 'unknown').toLowerCase();
    const output = (data as any)?.output || {};
    const playbackUrl = output?.playback_url || (data as any)?.playback_url || undefined;

    return {
      ok: true,
      status,
      playbackUrl: playbackUrl ? String(playbackUrl) : undefined,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Falha de rede ao consultar status na Gumlet.' };
  }
}

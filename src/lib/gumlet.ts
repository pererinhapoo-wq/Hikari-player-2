import { assertSafeExternalUrl } from '@/lib/ssrf';
import { validateHttpUrl } from '@/lib/video-sources';

export interface GumletImportResult {
  ok: boolean;
  assetId?: string;
  error?: string;
  status?: number;
}

export interface GumletStatusResult {
  ok: boolean;
  status?: string;
  progressPercent?: number | null;
  playbackUrl?: string;
  error?: string;
}

export async function startGumletImport(inputUrl: string): Promise<GumletImportResult> {
  const apiKey = process.env.GUMLET_API_KEY?.trim();
  const workspaceId = process.env.GUMLET_WORKSPACE_ID?.trim();

  if (!apiKey) {
    return {
      ok: false,
      error: 'Variável de ambiente GUMLET_API_KEY não configurada no servidor.',
    };
  }
  if (!workspaceId) {
    return {
      ok: false,
      error: 'Variável de ambiente GUMLET_WORKSPACE_ID não configurada no servidor.',
    };
  }

  // 1. SSRF and URL validation
  let validatedUrl: URL;
  try {
    validatedUrl = assertSafeExternalUrl(inputUrl);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'URL de entrada inválida ou insegura.',
    };
  }

  const normalizedUrl = validatedUrl.toString();

  // 2. Call official Gumlet Video Asset creation endpoint
  try {
    const response = await fetch('https://api.gumlet.com/v1/video/assets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        input: normalizedUrl,
        format: 'ABR',
      }),
      signal: AbortSignal.timeout(15000),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const serverMsg =
        (data as Record<string, unknown>)?.message ||
        (data as Record<string, unknown>)?.error ||
        (data as Record<string, unknown>)?.description ||
        '';

      let errorMessage: string;
      if (response.status === 401) {
        errorMessage = `Chave de API não autorizada (HTTP 401). Verifique se a variável GUMLET_API_KEY é válida. ${serverMsg}`.trim();
      } else if (response.status === 402) {
        errorMessage = `Limite de uso atingido ou pagamento pendente na Gumlet (HTTP 402). Verifique seu plano e saldo na Gumlet. ${serverMsg}`.trim();
      } else if (response.status === 403) {
        errorMessage = `Permissão negada pela Gumlet (HTTP 403). Verifique se a chave possui perfil Video Admin e acesso ao workspace "${workspaceId}". ${serverMsg}`.trim();
      } else if (response.status === 422) {
        errorMessage = `Parâmetros inválidos ou URL não processável pela Gumlet (HTTP 422). ${serverMsg}`.trim();
      } else {
        errorMessage =
          typeof serverMsg === 'string' && serverMsg
            ? serverMsg
            : `A API da Gumlet retornou erro com status HTTP ${response.status}.`;
      }

      return {
        ok: false,
        status: response.status,
        error: errorMessage,
      };
    }

    const assetId =
      (data as Record<string, unknown>)?.asset_id ||
      (data as Record<string, unknown>)?.id;

    if (!assetId) {
      return {
        ok: false,
        error: 'A API da Gumlet não retornou um asset_id válido na resposta.',
      };
    }

    return {
      ok: true,
      assetId: String(assetId),
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Falha de conexão com a API da Gumlet.',
    };
  }
}

export async function getGumletAssetStatus(assetId: string): Promise<GumletStatusResult> {
  const apiKey = process.env.GUMLET_API_KEY?.trim();
  if (!apiKey) {
    return {
      ok: false,
      error: 'Variável de ambiente GUMLET_API_KEY não configurada no servidor.',
    };
  }

  const cleanId = assetId.trim();
  if (!cleanId) {
    return { ok: false, error: 'ID do asset da Gumlet ausente.' };
  }

  try {
    const response = await fetch(
      `https://api.gumlet.com/v1/video/assets/${encodeURIComponent(cleanId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(10000),
      }
    );

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (!response.ok) {
      const serverMsg =
        data?.message || data?.error || data?.description || `HTTP ${response.status}`;
      return {
        ok: false,
        error: typeof serverMsg === 'string' ? serverMsg : 'Falha ao consultar asset na Gumlet.',
      };
    }

    const status = String(data?.status || 'unknown').toLowerCase();
    const output = (data?.output as Record<string, unknown>) || {};
    const playbackUrl =
      typeof output?.playback_url === 'string'
        ? output.playback_url
        : typeof data?.playback_url === 'string'
          ? data.playback_url
          : undefined;

    let progressPercent: number | null = null;
    if (typeof (data?.progress as Record<string, unknown>)?.percent === 'number') {
      progressPercent = Number((data.progress as Record<string, unknown>).percent);
    } else if (typeof data?.progress_percent === 'number') {
      progressPercent = Number(data.progress_percent);
    } else if (status === 'ready') {
      progressPercent = 100;
    }

    let errorDetail: string | undefined = undefined;
    if (status === 'errored' || status === 'failed') {
      const errObj = data?.error as Record<string, unknown> | undefined;
      errorDetail =
        typeof errObj?.message === 'string'
          ? errObj.message
          : typeof data?.error_message === 'string'
            ? data.error_message
            : 'O processamento do vídeo falhou na Gumlet.';
    }

    return {
      ok: true,
      status,
      progressPercent,
      playbackUrl,
      error: errorDetail,
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Falha de conexão ao consultar status na Gumlet.',
    };
  }
}

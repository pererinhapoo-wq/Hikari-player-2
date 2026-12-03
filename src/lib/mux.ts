export interface MuxDirectUploadResponse {
  ok: boolean;
  uploadId?: string;
  uploadUrl?: string;
  error?: string;
}

export interface MuxAssetStatusResponse {
  ok: boolean;
  status?: string; // preparing, ready, errored
  assetId?: string;
  playbackId?: string;
  duration?: number;
  error?: string;
}

function getMuxAuthHeaders(): Record<string, string> {
  const tokenId = (process.env.MUX_TOKEN_ID || '').trim();
  const tokenSecret = (process.env.MUX_TOKEN_SECRET || '').trim();
  if (!tokenId || !tokenSecret) {
    throw new Error('Credenciais do Mux (MUX_TOKEN_ID e MUX_TOKEN_SECRET) não configuradas no servidor.');
  }
  const credentials = Buffer.from(`${tokenId}:${tokenSecret}`).toString('base64');
  return {
    Authorization: `Basic ${credentials}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

export async function createMuxDirectUpload(): Promise<MuxDirectUploadResponse> {
  try {
    const headers = getMuxAuthHeaders();
    const res = await fetch('https://api.mux.com/video/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        new_asset_settings: {
          playback_policy: ['public'],
          mp4_support: 'none',
        },
        cors_origin: '*',
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, error: `Mux API (Direct Uploads) retornou HTTP ${res.status}: ${errText}` };
    }

    const json = (await res.json()) as { data?: { id?: string; url?: string } };
    const uploadId = json.data?.id;
    const uploadUrl = json.data?.url;

    if (!uploadId || !uploadUrl) {
      return { ok: false, error: 'Mux não retornou ID ou URL de upload direto válidos.' };
    }

    return { ok: true, uploadId, uploadUrl };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao criar Direct Upload no Mux.',
    };
  }
}

export async function checkMuxAssetStatus(assetId: string): Promise<MuxAssetStatusResponse> {
  try {
    const headers = getMuxAuthHeaders();
    const res = await fetch(`https://api.mux.com/video/v1/assets/${encodeURIComponent(assetId)}`, {
      method: 'GET',
      headers,
    });

    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, error: `Mux API (Get Asset) retornou HTTP ${res.status}: ${errText}` };
    }

    const json = (await res.json()) as {
      data?: {
        status?: string;
        id?: string;
        duration?: number;
        playback_ids?: Array<{ id: string; policy: string }>;
      };
    };

    const data = json.data;
    if (!data) {
      return { ok: false, error: 'Dados do asset não encontrados na resposta do Mux.' };
    }

    const status = data.status ?? 'unknown';
    const playbackId = data.playback_ids?.find((p) => p.policy === 'public')?.id || data.playback_ids?.[0]?.id;
    const duration = typeof data.duration === 'number' ? data.duration : undefined;

    return {
      ok: true,
      status,
      assetId: data.id,
      playbackId,
      duration,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao consultar status do asset no Mux.',
    };
  }
}

export function buildMuxHlsUrl(playbackId: string, startTime: number, endTime: number): string {
  const cleanId = playbackId.trim();
  const start = Math.max(0, Number(startTime) || 0);
  const end = Math.max(start, Number(endTime) || 0);
  return `https://stream.mux.com/${cleanId}.m3u8?asset_start_time=${start}&asset_end_time=${end}`;
}

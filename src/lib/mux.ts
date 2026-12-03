import fs from 'node:fs';
import { assertSafeExternalUrl } from './ssrf';

export const DEFAULT_MUX_CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB (múltiplo exato de 256 KiB exigido pelo GCS/Mux)
export const DEFAULT_MUX_UPLOAD_TIMEOUT_SECONDS = 3600; // 1 hora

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

export interface MuxUploadStatusResponse {
  ok: boolean;
  status?: string; // waiting, asset_created, errored, cancelled, timed_out
  assetId?: string;
  uploadUrl?: string;
  passthrough?: string;
  httpStatus?: number;
  error?: string;
}

export interface MuxUploadOffsetResult {
  completed: boolean;
  offset: number;
}

export interface MuxOffsetQueryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface UploadToMuxResumableOptions {
  filePath: string;
  uploadUrl: string;
  jobId: string;
  leaseToken: string;
  sql: any;
  isFreshUpload?: boolean;
  chunkSize?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  offsetTimeoutMs?: number;
  chunkTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface UploadToMuxResumableResult {
  totalSize: number;
  confirmedOffset: number;
  alreadyCompleted: boolean;
}

export class MuxInconclusiveResponseError extends Error {
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'MuxInconclusiveResponseError';
    this.httpStatus = httpStatus;
  }
}

export class MuxInvalidOffsetError extends Error {
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'MuxInvalidOffsetError';
    this.httpStatus = httpStatus;
  }
}

export class MuxUploadUrlExpiredError extends Error {
  readonly httpStatus: number;
  constructor(message: string, httpStatus: number) {
    super(message);
    this.name = 'MuxUploadUrlExpiredError';
    this.httpStatus = httpStatus;
  }
}

export class MuxFencingTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MuxFencingTokenError';
  }
}

export function getMuxAuthHeaders(): Record<string, string> {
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

export async function createMuxDirectUpload(
  jobId?: string,
  options?: { timeoutSeconds?: number }
): Promise<MuxDirectUploadResponse> {
  try {
    const headers = getMuxAuthHeaders();
    const timeoutSeconds = Math.min(604800, Math.max(60, options?.timeoutSeconds ?? DEFAULT_MUX_UPLOAD_TIMEOUT_SECONDS));
    const payload: Record<string, unknown> = {
      timeout: timeoutSeconds,
      new_asset_settings: {
        playback_policy: ['public'],
        mp4_support: 'none',
      },
      cors_origin: '*',
    };
    if (jobId) {
      (payload.new_asset_settings as Record<string, unknown>).passthrough = `hikari_job_${jobId}`;
      payload.passthrough = `hikari_job_${jobId}`;
    }

    const res = await fetch('https://api.mux.com/video/v1/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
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

export async function checkMuxUploadStatus(uploadId: string): Promise<MuxUploadStatusResponse> {
  try {
    const headers = getMuxAuthHeaders();
    const res = await fetch(`https://api.mux.com/video/v1/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'GET',
      headers,
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        ok: false,
        httpStatus: res.status,
        error: `Mux API (Get Upload) retornou HTTP ${res.status}: ${errText}`,
      };
    }

    const json = (await res.json()) as {
      data?: {
        status?: string;
        asset_id?: string;
        url?: string;
        passthrough?: string;
        error?: { type?: string; message?: string };
      };
    };

    const data = json.data;
    if (!data) {
      return { ok: false, httpStatus: res.status, error: 'Dados do upload não encontrados na resposta do Mux.' };
    }

    return {
      ok: true,
      httpStatus: res.status,
      status: data.status,
      assetId: data.asset_id,
      uploadUrl: data.url,
      passthrough: data.passthrough,
      error: data.error?.message,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao consultar status do upload no Mux.',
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
        errors?: { type?: string; messages?: string[] };
      };
    };

    const data = json.data;
    if (!data) {
      return { ok: false, error: 'Dados do asset não encontrados na resposta do Mux.' };
    }

    const status = data.status ?? 'unknown';
    const playbackId = data.playback_ids?.find((p) => p.policy === 'public')?.id || data.playback_ids?.[0]?.id;
    const duration = typeof data.duration === 'number' ? data.duration : undefined;
    const errorMsg = data.errors?.messages?.join('; ');

    return {
      ok: true,
      status,
      assetId: data.id,
      playbackId,
      duration,
      error: errorMsg,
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

/**
 * Faz o parsing estrito do cabeçalho Range retornado pelo Mux/GCS em respostas HTTP 308.
 * - Rejeita ausência de cabeçalho Range (nunca assume offset 0 sem confirmação do servidor).
 * - Aceita `bytes=0--1` ou `bytes=0-` apenas como confirmação explícita de 0 bytes recebidos.
 * - Aceita `bytes=0-<lastByte>` com `0 <= offset <= totalSize`.
 */
export function parseMuxUploadRangeHeader(
  rangeHeader: string | null | undefined,
  totalSize: number
): number {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new MuxInvalidOffsetError(`Tamanho total do arquivo inválido para upload resumível: ${totalSize}.`);
  }

  const trimmed = typeof rangeHeader === 'string' ? rangeHeader.trim() : '';
  if (!trimmed) {
    throw new MuxInconclusiveResponseError(
      'Resposta HTTP 308 recebida do Mux sem cabeçalho Range válido para determinar o offset.',
      308
    );
  }

  // Confirmação explícita de 0 bytes recebidos
  if (/^bytes=0--1$/i.test(trimmed) || /^bytes=0-$/i.test(trimmed)) {
    return 0;
  }

  const match = trimmed.match(/^bytes=0-(\d+)$/i);
  if (!match || !match[1]) {
    throw new MuxInvalidOffsetError(
      `Cabeçalho Range inválido ou malformado recebido do Mux: "${trimmed}".`,
      308
    );
  }

  const lastReceivedByte = Number(match[1]);
  const offset = lastReceivedByte + 1;

  if (!Number.isSafeInteger(lastReceivedByte) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new MuxInvalidOffsetError(`Offset retornado pelo Mux (${offset}) é inválido.`, 308);
  }

  if (offset > totalSize) {
    throw new MuxInvalidOffsetError(
      `Offset retornado pelo Mux (${offset}) excede o tamanho total (${totalSize}).`,
      308
    );
  }

  return offset;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isNonRetryableProtocolError(err: unknown): boolean {
  return (
    err instanceof MuxInconclusiveResponseError ||
    err instanceof MuxInvalidOffsetError ||
    err instanceof MuxUploadUrlExpiredError ||
    err instanceof MuxFencingTokenError
  );
}

async function readResponseTextSafely(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

/**
 * Consulta o progresso atual de um Direct Upload do Mux/GCS usando:
 * `PUT <uploadUrl>` com `Content-Range: bytes * /<totalSize>` e `Content-Length: 0`.
 */
export async function getMuxUploadOffset(
  uploadUrl: string,
  totalSize: number,
  options: MuxOffsetQueryOptions = {}
): Promise<MuxUploadOffsetResult> {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new MuxInvalidOffsetError(`Tamanho total do arquivo inválido para consulta de offset: ${totalSize}.`);
  }

  const safeUrl = assertSafeExternalUrl(uploadUrl).toString();
  const maxRetries = Math.max(1, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 1000);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 30000);
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  let attempt = 0;
  let delay = baseDelayMs;

  while (attempt < maxRetries) {
    attempt++;
    try {
      const res = await fetchFn(safeUrl, {
        method: 'PUT',
        headers: {
          'Content-Range': `bytes */${totalSize}`,
          'Content-Length': '0',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 200 || res.status === 201) {
        return { completed: true, offset: totalSize };
      }

      if (res.status === 308) {
        const rangeHeader = res.headers.get('Range') || res.headers.get('range');
        const offset = parseMuxUploadRangeHeader(rangeHeader, totalSize);
        return { completed: offset === totalSize, offset };
      }

      if (res.status === 403 || res.status === 404 || res.status === 410) {
        throw new MuxUploadUrlExpiredError(
          `URL de upload do Mux expirada ou inválida (HTTP ${res.status}).`,
          res.status
        );
      }

      const errText = await readResponseTextSafely(res);

      if (isTransientHttpStatus(res.status)) {
        throw new Error(`Consulta de offset retornou erro transitório HTTP ${res.status}${errText ? `: ${errText}` : ''}`);
      }

      throw new MuxInconclusiveResponseError(
        `Resposta inconclusiva da API Mux ao consultar offset (HTTP ${res.status})${errText ? `: ${errText}` : ''}.`,
        res.status
      );
    } catch (err) {
      if (isNonRetryableProtocolError(err)) {
        throw err;
      }

      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Mux Resumable] Tentativa ${attempt}/${maxRetries} de consultar offset falhou: ${msg}`);

      if (attempt >= maxRetries) {
        throw new Error(`Falha temporária ao consultar offset no Mux após ${maxRetries} tentativas: ${msg}`);
      }

      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
      }
    }
  }

  throw new Error('Não foi possível determinar o offset do upload no Mux devido a falhas persistentes.');
}

async function assertFencingLease(sql: any, jobId: string, leaseToken: string, context: string): Promise<void> {
  const leaseCheck = await sql`
    SELECT id FROM public.mux_mirror_jobs
    WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
  `;
  if (!Array.isArray(leaseCheck) || leaseCheck.length === 0) {
    throw new MuxFencingTokenError(`Fencing token violation: lease perdida ${context}.`);
  }
}

async function persistConfirmedOffset(
  sql: any,
  jobId: string,
  leaseToken: string,
  confirmedOffset: number,
  totalSize: number,
  includeTotalBytes = false
): Promise<void> {
  const progress = Math.min(80, Math.floor(60 + (confirmedOffset / totalSize) * 20));
  const res = includeTotalBytes
    ? await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_upload_offset = ${confirmedOffset},
            mux_upload_total_bytes = ${totalSize},
            progress_percent = ${progress},
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `
    : await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_upload_offset = ${confirmedOffset},
            progress_percent = ${progress},
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `;

  if (!Array.isArray(res) || res.length === 0) {
    throw new MuxFencingTokenError('Fencing token violation ao persistir offset confirmado no Neon.');
  }
}

/**
 * Executa upload retomável em blocos (Content-Range) para uma URL de Direct Upload do Mux/GCS.
 * - Para uploads recém-criados (`isFreshUpload: true`), inicia no byte 0 sem consulta prévia
 *   (pois o GCS omite o cabeçalho Range no 308 quando 0 bytes foram persistidos).
 * - Para retomadas (`isFreshUpload: false`), consulta e valida o offset no servidor antes de enviar blocos.
 * - Nunca avança o offset ou persiste progresso no Neon sem confirmação explícita do servidor.
 */
export async function uploadToMuxResumable(
  options: UploadToMuxResumableOptions
): Promise<UploadToMuxResumableResult> {
  const {
    filePath,
    uploadUrl,
    jobId,
    leaseToken,
    sql,
    isFreshUpload = false,
    chunkSize = DEFAULT_MUX_CHUNK_SIZE,
    maxRetries = 3,
    baseDelayMs = 1000,
    offsetTimeoutMs = 30000,
    chunkTimeoutMs = 120000,
    fetchFn = globalThis.fetch,
  } = options;

  const safeUrl = assertSafeExternalUrl(uploadUrl).toString();
  const stats = fs.statSync(filePath);
  const totalSize = stats.size;

  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new MuxInvalidOffsetError(`Arquivo inválido ou vazio para upload no Mux (${totalSize} bytes).`);
  }

  let currentOffset = 0;

  if (isFreshUpload) {
    console.info(`[Mux Resumable] Upload recém-criado (${totalSize} bytes). Iniciando envio a partir do byte 0.`);
    await persistConfirmedOffset(sql, jobId, leaseToken, 0, totalSize, true);
  } else {
    const status = await getMuxUploadOffset(safeUrl, totalSize, {
      maxRetries,
      baseDelayMs,
      timeoutMs: offsetTimeoutMs,
      fetchFn,
    });
    currentOffset = status.offset;
    console.info(`[Mux Resumable] Offset confirmado pelo servidor Mux: ${currentOffset} / ${totalSize} bytes.`);

    await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize, true);

    if (status.completed || currentOffset >= totalSize) {
      return { totalSize, confirmedOffset: totalSize, alreadyCompleted: true };
    }
  }

  const effectiveChunkSize = Math.max(256 * 1024, chunkSize);
  const maxAttempts = Math.max(1, maxRetries);
  const fileDescriptor = fs.openSync(filePath, 'r');

  try {
    while (currentOffset < totalSize) {
      await assertFencingLease(sql, jobId, leaseToken, 'durante upload retomável');

      const end = Math.min(totalSize - 1, currentOffset + effectiveChunkSize - 1);
      const chunkLength = end - currentOffset + 1;
      const buffer = Buffer.alloc(chunkLength);
      fs.readSync(fileDescriptor, buffer, 0, chunkLength, currentOffset);

      let chunkAttempt = 0;
      let chunkDelay = baseDelayMs;
      let chunkDone = false;

      while (chunkAttempt < maxAttempts && !chunkDone) {
        chunkAttempt++;
        try {
          const res = await fetchFn(safeUrl, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Range': `bytes ${currentOffset}-${end}/${totalSize}`,
              'Content-Length': String(chunkLength),
            },
            body: buffer,
            duplex: 'half',
            redirect: 'manual',
            signal: AbortSignal.timeout(chunkTimeoutMs),
          } as any);

          if (res.status === 200 || res.status === 201) {
            currentOffset = totalSize;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }

          if (res.status === 308) {
            const rangeHeader = res.headers.get('Range') || res.headers.get('range');
            const confirmedOffset = parseMuxUploadRangeHeader(rangeHeader, totalSize);

            if (confirmedOffset < currentOffset) {
              throw new MuxInvalidOffsetError(
                `Servidor Mux retornou offset (${confirmedOffset}) menor que o offset atual (${currentOffset}).`,
                308
              );
            }

            if (confirmedOffset === currentOffset) {
              throw new MuxInconclusiveResponseError(
                `Servidor Mux retornou HTTP 308 sem avanço de bytes no bloco (${currentOffset}-${end}/${totalSize}).`,
                308
              );
            }

            currentOffset = confirmedOffset;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }

          if (res.status === 403 || res.status === 404 || res.status === 410) {
            throw new MuxUploadUrlExpiredError(
              `URL de upload do Mux expirada ou inválida durante envio de bloco (HTTP ${res.status}).`,
              res.status
            );
          }

          const errText = await readResponseTextSafely(res);

          if (isTransientHttpStatus(res.status)) {
            throw new Error(`Envio de bloco retornou erro transitório HTTP ${res.status}${errText ? `: ${errText}` : ''}`);
          }

          throw new MuxInconclusiveResponseError(
            `Resposta inesperada no upload retomável (HTTP ${res.status})${errText ? `: ${errText}` : ''}.`,
            res.status
          );
        } catch (err) {
          if (isNonRetryableProtocolError(err)) {
            throw err;
          }

          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[Mux Resumable] Falha transitória no bloco ${currentOffset}-${end} (tentativa ${chunkAttempt}/${maxAttempts}): ${msg}`
          );

          if (chunkAttempt >= maxAttempts) {
            throw new Error(`Falha permanente no envio de bloco após ${maxAttempts} tentativas: ${msg}`);
          }

          if (chunkDelay > 0) {
            await new Promise((r) => setTimeout(r, chunkDelay));
            chunkDelay *= 2;
          }

          await assertFencingLease(sql, jobId, leaseToken, 'durante recuperação de bloco');

          // Reconciliar com o servidor antes de reenviar para evitar duplicação caso o bloco tenha sido persistido parcialmente ou totalmente
          const reconciled = await getMuxUploadOffset(safeUrl, totalSize, {
            maxRetries: maxAttempts,
            baseDelayMs,
            timeoutMs: offsetTimeoutMs,
            fetchFn,
          });

          if (reconciled.offset < currentOffset) {
            throw new MuxInvalidOffsetError(
              `Offset reconciliado (${reconciled.offset}) é menor que o offset atual (${currentOffset}).`
            );
          }

          if (reconciled.completed || reconciled.offset >= totalSize) {
            currentOffset = totalSize;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }

          if (reconciled.offset > currentOffset) {
            currentOffset = reconciled.offset;
            await persistConfirmedOffset(sql, jobId, leaseToken, currentOffset, totalSize);
            chunkDone = true;
            break;
          }
        }
      }
    }
  } finally {
    fs.closeSync(fileDescriptor);
  }

  return {
    totalSize,
    confirmedOffset: currentOffset,
    alreadyCompleted: false,
  };
}


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MuxFencingTokenError,
  MuxInconclusiveResponseError,
  MuxInvalidOffsetError,
  MuxUploadUrlExpiredError,
  getMuxUploadOffset,
  parseMuxUploadRangeHeader,
  uploadToMuxResumable,
} from '../src/lib/mux';

const UPLOAD_URL = 'https://storage.googleapis.com/mux-uploads-test/session-123';

function createTempFile(sizeBytes: number): { dir: string; filePath: string; content: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_resumable_test_'));
  const filePath = path.join(dir, 'video.mp4');
  const content = crypto.randomBytes(sizeBytes);
  fs.writeFileSync(filePath, content);
  return { dir, filePath, content };
}

interface MockDbState {
  leaseToken: string;
  muxUploadOffset: number | null;
  muxUploadTotalBytes: number | null;
  offsetHistory: number[];
}

function createMockSql(initialState: Partial<MockDbState> = {}) {
  const state: MockDbState = {
    leaseToken: initialState.leaseToken ?? 'lease_valid_token',
    muxUploadOffset: initialState.muxUploadOffset ?? null,
    muxUploadTotalBytes: initialState.muxUploadTotalBytes ?? null,
    offsetHistory: [],
  };

  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const query = strings.join(' ').replace(/\s+/g, ' ').trim();

    if (query.startsWith('SELECT id FROM public.mux_mirror_jobs')) {
      const token = values[1];
      return token === state.leaseToken ? [{ id: values[0] }] : [];
    }

    if (query.startsWith('UPDATE public.mux_mirror_jobs')) {
      // Últimos 2 parâmetros no WHERE são (jobId, leaseToken)
      const token = values[values.length - 1];
      if (token !== state.leaseToken) {
        return [];
      }

      if (query.includes('mux_upload_total_bytes =')) {
        state.muxUploadOffset = Number(values[0]);
        state.muxUploadTotalBytes = Number(values[1]);
      } else if (query.includes('mux_upload_offset =')) {
        state.muxUploadOffset = Number(values[0]);
      }

      if (state.muxUploadOffset !== null) {
        state.offsetHistory.push(state.muxUploadOffset);
      }

      return [{ id: values[values.length - 2] }];
    }

    return [];
  };

  return { sql, state };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mux Resumable Upload Protocol (HTTP 308 / Content-Range / Offset Recovery)', () => {
  it('1. HTTP 308 com progresso confirmado retorna offset exato (end + 1)', async () => {
    const totalSize = 10_000_000;
    const fetchMock = vi.fn(async () => {
      return new Response(null, {
        status: 308,
        headers: { Range: 'bytes=0-5242879' },
      });
    });

    const result = await getMuxUploadOffset(UPLOAD_URL, totalSize, {
      fetchFn: fetchMock as unknown as typeof fetch,
      baseDelayMs: 0,
    });

    expect(result).toEqual({ completed: false, offset: 5_242_880 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('PUT');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>)['Content-Range']).toBe(`bytes */${totalSize}`);
    expect((init.headers as Record<string, string>)['Content-Length']).toBe('0');
  });

  it('2. HTTP 308 sem cabeçalho Range lança MuxInconclusiveResponseError e NÃO assume offset 0', async () => {
    const totalSize = 10_000_000;
    const fetchMock = vi.fn(async () => {
      return new Response(null, { status: 308 });
    });

    await expect(
      getMuxUploadOffset(UPLOAD_URL, totalSize, {
        fetchFn: fetchMock as unknown as typeof fetch,
        baseDelayMs: 0,
        maxRetries: 3,
      })
    ).rejects.toThrow(MuxInconclusiveResponseError);

    // Erro não-transitório de protocolo não deve mascarar resposta inconclusiva como falha de rede
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('3. HTTP 308 com Range malformado lança MuxInvalidOffsetError', async () => {
    const totalSize = 10_000;
    for (const malformed of ['bytes=abc-def', 'bytes=100-500', 'bytes=0-10, 20-30', 'items=0-50', 'bytes=0-5.5']) {
      const fetchMock = vi.fn(async () => {
        return new Response(null, {
          status: 308,
          headers: { Range: malformed },
        });
      });

      await expect(
        getMuxUploadOffset(UPLOAD_URL, totalSize, {
          fetchFn: fetchMock as unknown as typeof fetch,
          baseDelayMs: 0,
        })
      ).rejects.toThrow(MuxInvalidOffsetError);
    }
  });

  it('4. HTTP 308 com confirmação explícita de zero (bytes=0--1 e bytes=0-) retorna offset 0', async () => {
    const totalSize = 10_000;

    for (const zeroHeader of ['bytes=0--1', 'bytes=0-']) {
      const fetchMock = vi.fn(async () => {
        return new Response(null, {
          status: 308,
          headers: { Range: zeroHeader },
        });
      });

      const res = await getMuxUploadOffset(UPLOAD_URL, totalSize, {
        fetchFn: fetchMock as unknown as typeof fetch,
        baseDelayMs: 0,
      });

      expect(res).toEqual({ completed: false, offset: 0 });
    }
  });

  it('5. HTTP 308 com offset parcial retoma exatamente do byte confirmado', async () => {
    const chunkSize = 256 * 1024; // 256 KiB
    const totalSize = chunkSize * 2 + 1234;
    const { dir, filePath, content } = createTempFile(totalSize);
    tempDirs.push(dir);

    const { sql, state } = createMockSql();
    const sentRanges: string[] = [];
    const receivedChunks: Buffer[] = [content.subarray(0, chunkSize)];

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const contentRange = headers['Content-Range'];

      // 1) Consulta inicial de offset retorna primeiro bloco já recebido
      if (contentRange === `bytes */${totalSize}`) {
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${chunkSize - 1}` },
        });
      }

      sentRanges.push(contentRange);
      const bodyBuf = Buffer.from(init?.body as Buffer);
      receivedChunks.push(bodyBuf);

      if (sentRanges.length === 1) {
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${chunkSize * 2 - 1}` },
        });
      }

      return new Response(null, { status: 200 });
    });

    const result = await uploadToMuxResumable({
      filePath,
      uploadUrl: UPLOAD_URL,
      jobId: 'job_partial',
      leaseToken: 'lease_valid_token',
      sql,
      isFreshUpload: false,
      chunkSize,
      baseDelayMs: 0,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      totalSize,
      confirmedOffset: totalSize,
      alreadyCompleted: false,
    });
    expect(sentRanges).toEqual([
      `bytes ${chunkSize}-${chunkSize * 2 - 1}/${totalSize}`,
      `bytes ${chunkSize * 2}-${totalSize - 1}/${totalSize}`,
    ]);
    expect(Buffer.concat(receivedChunks).equals(content)).toBe(true);
    expect(state.muxUploadOffset).toBe(totalSize);
  });

  it('6. offset == totalSize via HTTP 308 conclui sem reenviar bytes', async () => {
    const totalSize = 512 * 1024;
    const { dir, filePath } = createTempFile(totalSize);
    tempDirs.push(dir);

    const { sql, state } = createMockSql();

    const fetchMock = vi.fn(async () => {
      return new Response(null, {
        status: 308,
        headers: { Range: `bytes=0-${totalSize - 1}` },
      });
    });

    const result = await uploadToMuxResumable({
      filePath,
      uploadUrl: UPLOAD_URL,
      jobId: 'job_exact_total',
      leaseToken: 'lease_valid_token',
      sql,
      isFreshUpload: false,
      baseDelayMs: 0,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      totalSize,
      confirmedOffset: totalSize,
      alreadyCompleted: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1); // apenas consulta de offset
    expect(state.muxUploadOffset).toBe(totalSize);
  });

  it('7. offset negativo (bytes=0--2, bytes=-1-10) é rejeitado com MuxInvalidOffsetError', () => {
    expect(() => parseMuxUploadRangeHeader('bytes=0--2', 1000)).toThrow(MuxInvalidOffsetError);
    expect(() => parseMuxUploadRangeHeader('bytes=-1-10', 1000)).toThrow(MuxInvalidOffsetError);
    expect(() => parseMuxUploadRangeHeader('bytes=0--100', 1000)).toThrow(MuxInvalidOffsetError);
  });

  it('8. offset > totalSize é rejeitado com MuxInvalidOffsetError', () => {
    const totalSize = 1000;
    expect(() => parseMuxUploadRangeHeader(`bytes=0-${totalSize}`, totalSize)).toThrow(MuxInvalidOffsetError);
    expect(() => parseMuxUploadRangeHeader('bytes=0-999999', totalSize)).toThrow(MuxInvalidOffsetError);
  });

  it('9. HTTP 200 e HTTP 201 são tratados como conclusão do upload (offset == totalSize)', async () => {
    const totalSize = 300_000;

    for (const status of [200, 201]) {
      const fetchMock = vi.fn(async () => new Response(null, { status }));
      const offsetRes = await getMuxUploadOffset(UPLOAD_URL, totalSize, {
        fetchFn: fetchMock as unknown as typeof fetch,
        baseDelayMs: 0,
      });
      expect(offsetRes).toEqual({ completed: true, offset: totalSize });
    }

    // Também no envio do bloco final em uploadToMuxResumable
    const { dir, filePath } = createTempFile(totalSize);
    tempDirs.push(dir);
    const { sql, state } = createMockSql();

    const uploadFetch = vi.fn(async () => new Response(null, { status: 201 }));
    const res = await uploadToMuxResumable({
      filePath,
      uploadUrl: UPLOAD_URL,
      jobId: 'job_201',
      leaseToken: 'lease_valid_token',
      sql,
      isFreshUpload: true,
      chunkSize: 512 * 1024,
      baseDelayMs: 0,
      fetchFn: uploadFetch as unknown as typeof fetch,
    });

    expect(res.confirmedOffset).toBe(totalSize);
    expect(state.muxUploadOffset).toBe(totalSize);
  });

  it('10. HTTP 403, 404 e 410 lançam MuxUploadUrlExpiredError imediatamente sem retentativas', async () => {
    for (const status of [403, 404, 410]) {
      const fetchMock = vi.fn(async () => new Response('expired', { status }));

      await expect(
        getMuxUploadOffset(UPLOAD_URL, 10_000, {
          fetchFn: fetchMock as unknown as typeof fetch,
          baseDelayMs: 0,
          maxRetries: 3,
        })
      ).rejects.toThrow(MuxUploadUrlExpiredError);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('11. timeout na consulta de offset faz retentativa e recupera se o servidor responder em seguida', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls < 3) {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return new Response(null, {
        status: 308,
        headers: { Range: 'bytes=0-1023' },
      });
    });

    const result = await getMuxUploadOffset(UPLOAD_URL, 10_000, {
      fetchFn: fetchMock as unknown as typeof fetch,
      baseDelayMs: 0,
      maxRetries: 3,
    });

    expect(calls).toBe(3);
    expect(result).toEqual({ completed: false, offset: 1024 });

    // Se todas as tentativas derem timeout, falha explicitamente como erro transitório persistente
    const alwaysTimeout = vi.fn(async () => {
      const err = new Error('Request timed out');
      err.name = 'TimeoutError';
      throw err;
    });

    await expect(
      getMuxUploadOffset(UPLOAD_URL, 10_000, {
        fetchFn: alwaysTimeout as unknown as typeof fetch,
        baseDelayMs: 0,
        maxRetries: 3,
      })
    ).rejects.toThrow(/Falha temporária ao consultar offset no Mux após 3 tentativas/);
    expect(alwaysTimeout).toHaveBeenCalledTimes(3);
  });

  it('12. upload novo (isFreshUpload=true) envia bloco 0 direto sem consultar offset antes e retoma após interrupção', async () => {
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 2 + 500;
    const { dir, filePath, content } = createTempFile(totalSize);
    tempDirs.push(dir);

    const serverStorage = Buffer.alloc(0);
    let persistedChunks = [serverStorage];
    let serverOffset = 0;
    let simulateCrashAfterFirstChunk = true;

    const { sql, state } = createMockSql();

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const contentRange = headers['Content-Range'];

      if (contentRange === `bytes */${totalSize}`) {
        if (serverOffset === 0) {
          // Simula comportamento real do GCS: 308 sem Range quando 0 bytes
          return new Response(null, { status: 308 });
        }
        if (serverOffset >= totalSize) {
          return new Response(null, { status: 200 });
        }
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${serverOffset - 1}` },
        });
      }

      const match = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      expect(match).not.toBeNull();
      const start = Number(match![1]);
      const end = Number(match![2]);
      expect(start).toBe(serverOffset);

      const chunkBuf = Buffer.from(init?.body as Buffer);
      persistedChunks.push(chunkBuf);
      serverOffset = end + 1;

      if (simulateCrashAfterFirstChunk) {
        simulateCrashAfterFirstChunk = false;
        // Primeiro chunk foi aceito no servidor e confirmado via 308; runner será interrompido antes do 2º chunk
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${serverOffset - 1}` },
        });
      }

      if (serverOffset >= totalSize) {
        return new Response(null, { status: 201 });
      }

      return new Response(null, {
        status: 308,
        headers: { Range: `bytes=0-${serverOffset - 1}` },
      });
    });

    // Execução 1: upload novo inicia em 0 (sem bytes */totalSize), envia chunk 0 e simula perda de lease após chunk 0
    const firstRunFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const res = await fetchMock(url, init);
      // Simular interrupção abrupta do runner logo após confirmar chunk 0
      if (serverOffset === chunkSize) {
        state.leaseToken = 'another_worker_lease';
      }
      return res;
    });

    await expect(
      uploadToMuxResumable({
        filePath,
        uploadUrl: UPLOAD_URL,
        jobId: 'job_resume',
        leaseToken: 'lease_valid_token',
        sql,
        isFreshUpload: true,
        chunkSize,
        baseDelayMs: 0,
        fetchFn: firstRunFetch as unknown as typeof fetch,
      })
    ).rejects.toThrow(MuxFencingTokenError);

    // Fencing token impediu escrita no Neon após perda da lease; Neon permaneceu em 0 enquanto o Mux já persistiu chunkSize
    expect(state.muxUploadOffset).toBe(0);

    // Execução 2: novo runner com novo fencing token retoma (isFreshUpload=false), consulta offset no Mux (262144) e envia só o restante
    state.leaseToken = 'lease_runner_2';
    await uploadToMuxResumable({
      filePath,
      uploadUrl: UPLOAD_URL,
      jobId: 'job_resume',
      leaseToken: 'lease_runner_2',
      sql,
      isFreshUpload: false,
      chunkSize,
      baseDelayMs: 0,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(state.muxUploadOffset).toBe(totalSize);
    const reassembled = Buffer.concat(persistedChunks);
    expect(reassembled.equals(content)).toBe(true);
  });

  it('13. retentativa após erro transitório no bloco reconcilia offset e NÃO reenvia bloco já recebido', async () => {
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 2;
    const { dir, filePath } = createTempFile(totalSize);
    tempDirs.push(dir);

    const { sql, state } = createMockSql();
    const sentChunkStarts: number[] = [];
    let chunk0PersistedBeforeDrop = false;

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const contentRange = headers['Content-Range'];

      if (contentRange === `bytes */${totalSize}`) {
        if (chunk0PersistedBeforeDrop) {
          return new Response(null, {
            status: 308,
            headers: { Range: `bytes=0-${chunkSize - 1}` },
          });
        }
        return new Response(null, { status: 308 });
      }

      const match = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      const start = Number(match![1]);
      sentChunkStarts.push(start);

      if (start === 0) {
        // Servidor recebeu o bloco 0 inteiro, mas conexão caiu antes de devolver a resposta 308
        chunk0PersistedBeforeDrop = true;
        return new Response('Service Unavailable', { status: 503 });
      }

      return new Response(null, { status: 200 });
    });

    const result = await uploadToMuxResumable({
      filePath,
      uploadUrl: UPLOAD_URL,
      jobId: 'job_no_dup',
      leaseToken: 'lease_valid_token',
      sql,
      isFreshUpload: true,
      chunkSize,
      baseDelayMs: 0,
      maxRetries: 3,
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(result.confirmedOffset).toBe(totalSize);
    // Bloco 0 foi enviado apenas UMA vez; após 503 + reconciliação, retomou diretamente no bloco 1 (chunkSize)
    expect(sentChunkStarts).toEqual([0, chunkSize]);
    expect(state.muxUploadOffset).toBe(totalSize);
  });

  it('14. resposta 308 inconclusiva no loop de blocos NÃO avança offset e Neon nunca grava além do confirmado', async () => {
    const chunkSize = 256 * 1024;
    const totalSize = chunkSize * 3;
    const { dir, filePath } = createTempFile(totalSize);
    tempDirs.push(dir);

    const { sql, state } = createMockSql();
    let callIndex = 0;

    const fetchMock = vi.fn(async () => {
      callIndex++;
      if (callIndex === 1) {
        // Bloco 0 confirmado pelo servidor
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${chunkSize - 1}` },
        });
      }
      // Bloco 1 recebe HTTP 308 SEM cabeçalho Range (resposta inconclusiva)
      return new Response(null, { status: 308 });
    });

    await expect(
      uploadToMuxResumable({
        filePath,
        uploadUrl: UPLOAD_URL,
        jobId: 'job_inconclusive_chunk',
        leaseToken: 'lease_valid_token',
        sql,
        isFreshUpload: true,
        chunkSize,
        baseDelayMs: 0,
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(MuxInconclusiveResponseError);

    // Offset no Neon permanece exatamente no último valor confirmado pelo servidor (chunkSize), nunca chunkSize * 2
    expect(state.muxUploadOffset).toBe(chunkSize);
    expect(Math.max(...state.offsetHistory)).toBe(chunkSize);
    expect(state.offsetHistory).toEqual([0, chunkSize]);
  });
});

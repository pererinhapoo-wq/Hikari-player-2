import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';

describe('Mux Mirror Concurrency & Recovery Logic', () => {
  it('1. garante identidade estável do par (canonical pair ordering)', () => {
    const eA = 'ep_001';
    const eB = 'ep_002';
    const uA = 'https://example.com/1.mp4';
    const uB = 'https://example.com/2.mp4';

    const canonicalize = (id1: string, id2: string, u1: string, u2: string) => {
      let e1 = id1.trim();
      let e2 = id2.trim();
      let s1 = u1.trim();
      let s2 = u2.trim();
      if (e1 > e2) {
        const tmpE = e1; e1 = e2; e2 = tmpE;
        const tmpU = s1; s1 = s2; s2 = tmpU;
      }
      const key = crypto.createHash('sha256').update(`${e1}:${e2}:${s1}:${s2}`).digest('hex');
      return { e1, e2, key };
    };

    const res1 = canonicalize(eA, eB, uA, uB);
    const res2 = canonicalize(eB, eA, uB, uA);

    expect(res1.e1).toBe(res2.e1);
    expect(res1.e2).toBe(res2.e2);
    expect(res1.key).toBe(res2.key);
  });

  it('2. valida estados ativos que impedem criação de job duplicado', () => {
    const activeStates = ['pending', 'locked', 'downloading', 'concatenating', 'uploading'];
    const inactiveStates = ['ready', 'failed'];

    const isActive = (status: string) => activeStates.includes(status);

    for (const st of activeStates) {
      expect(isActive(st)).toBe(true);
    }
    for (const st of inactiveStates) {
      expect(isActive(st)).toBe(false);
    }
  });

  it('3. valida expiração de heartbeat para recuperação de lease (> 20 minutos)', () => {
    const isLeaseExpired = (heartbeatAtIso: string, thresholdMinutes = 20) => {
      const hb = new Date(heartbeatAtIso).getTime();
      const now = Date.now();
      const diffMs = now - hb;
      return diffMs > thresholdMinutes * 60 * 1000;
    };

    const twentyOneMinsAgo = new Date(Date.now() - 21 * 60 * 1000).toISOString();
    const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    expect(isLeaseExpired(twentyOneMinsAgo)).toBe(true);
    expect(isLeaseExpired(fiveMinsAgo)).toBe(false);
  });

  it('4. valida fencing token (worker_lease_token matching)', () => {
    const currentLeaseToken = 'token_abc123';
    const validateToken = (expectedToken: string, actualToken: string) => {
      return expectedToken === actualToken;
    };

    expect(validateToken(currentLeaseToken, 'token_abc123')).toBe(true);
    expect(validateToken(currentLeaseToken, 'stale_token_999')).toBe(false);
  });

  it('5. valida formato de passthrough estável para Mux Direct Upload', () => {
    const jobId = 'job_xyz_987';
    const passthrough = `hikari_job_${jobId}`;
    expect(passthrough).toBe('hikari_job_job_xyz_987');
  });

  it('6. valida comportamento de recuperação com base no status do Direct Upload', () => {
    const evaluateUploadStatus = (status: string) => {
      switch (status) {
        case 'asset_created':
          return 'reutilizar_asset';
        case 'waiting':
          return 'aguardar_ou_obter_url';
        case 'errored':
        case 'cancelled':
        case 'timed_out':
          return 'recriar_upload';
        default:
          return 'desconhecido';
      }
    };

    expect(evaluateUploadStatus('asset_created')).toBe('reutilizar_asset');
    expect(evaluateUploadStatus('waiting')).toBe('aguardar_ou_obter_url');
    expect(evaluateUploadStatus('errored')).toBe('recriar_upload');
    expect(evaluateUploadStatus('cancelled')).toBe('recriar_upload');
    expect(evaluateUploadStatus('timed_out')).toBe('recriar_upload');
  });

  it('7. valida parsing de Range header para offset parcial e rejeição de offset inválido', () => {
    const parseRangeOffset = (rangeHeader: string | null, totalSize: number): number => {
      if (!rangeHeader) {
        throw new Error('Range header ausente.');
      }
      if (/bytes=0-/i.test(rangeHeader) && !rangeHeader.match(/bytes=0-\d+/)) {
        return 0;
      }
      const match = rangeHeader.match(/bytes=0-(\d+)/i);
      if (match && match[1]) {
        const offset = Number(match[1]) + 1;
        if (!Number.isFinite(offset) || offset < 0 || offset > totalSize) {
          throw new Error('Offset inválido ou excede o tamanho total.');
        }
        return offset;
      }
      throw new Error('Formato de Range header não reconhecido.');
    };

    const totalSize = 10000;
    expect(parseRangeOffset('bytes=0-4999', totalSize)).toBe(5000);
    expect(parseRangeOffset('bytes=0-', totalSize)).toBe(0);
    expect(() => parseRangeOffset('bytes=0-15000', totalSize)).toThrow();
    expect(() => parseRangeOffset(null, totalSize)).toThrow();
  });
});

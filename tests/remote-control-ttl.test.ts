import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTED_PING_ERROR_MESSAGE,
  EXPIRED_SOURCE_ERROR_MESSAGE,
  REMOTE_CONTROL_CLOCK_CACHE_MS,
  REMOTE_CONTROL_DEFAULT_TTL_SECONDS,
  REMOTE_CONTROL_MAX_TTL_SECONDS,
  REMOTE_CONTROL_MIN_TTL_SECONDS,
  type StorageLike,
  calibrateRemoteControlTtlOnErrno3,
  calibrateRemoteControlTtlOnValidMedia200,
  checkRemoteControlExpirationGate,
  clampRemoteControlTtl,
  clearRemoteControlTtlCaches,
  evaluateRemoteControlExpiration,
  fetchRemoteControlCdnClock,
  getRemoteControlTtlSeconds,
  getRemoteControlTtlStorageKey,
  isConnectedPingBody,
  probeRemoteControlConnectedResponse,
  setRemoteControlTtlSeconds,
} from '@/lib/remote-control-ttl';
import { diagnoseVideoSource } from '@/lib/source-diagnostics';
import { normalizeVideoSource } from '@/lib/video-sources';

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function buildSampleRemoteControlUrl(params?: {
  host?: string;
  time?: number;
  lr?: string;
  file?: string;
  cv2?: string;
  cv3?: string;
  cv4?: string;
  extra?: string;
}): string {
  const host = params?.host ?? 'a72.filevideo1.com';
  const time = params?.time ?? 1700000000;
  const lr = params?.lr ?? '0';
  const file = params?.file ?? '%2Fvideos%2F1086%2Bep1+final';
  const cv2 = params?.cv2 ?? 'aaa222';
  const cv3Part = params?.cv3 ? `&cv3=${params.cv3}` : '';
  const cv4 = params?.cv4 ?? 'ddd444';
  const extraPart = params?.extra ? `&${params.extra}` : '';
  return `https://${host}/remote_control.php?time=${time}&lr=${lr}&cv2=${cv2}&file=${file}${cv3Part}&cv4=${cv4}${extraPart}`;
}

function installGlobalLocalStorage(storage: StorageLike): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  return () => {
    if (descriptor) {
      Object.defineProperty(globalThis, 'localStorage', descriptor);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  };
}

describe('remote_control.php TTL calibration, expiration gate and connected detection', () => {
  beforeEach(() => {
    clearRemoteControlTtlCaches();
  });

  it('1. inicializa o TTL padrão em 16200 segundos', () => {
    const storage = createMemoryStorage();
    expect(REMOTE_CONTROL_DEFAULT_TTL_SECONDS).toBe(16200);
    expect(getRemoteControlTtlSeconds('a72.filevideo1.com', storage)).toBe(16200);
  });

  it('2. persiste calibrações de TTL independentemente por hostname', () => {
    const storage = createMemoryStorage();
    const hostA = 'a72.filevideo1.com';
    const hostB = 'b88.filevideo2.com';

    setRemoteControlTtlSeconds(hostA, 18000, storage);
    setRemoteControlTtlSeconds(hostB, 7200, storage);

    expect(storage.store.get(getRemoteControlTtlStorageKey(hostA))).toBe('18000');
    expect(storage.store.get(getRemoteControlTtlStorageKey(hostB))).toBe('7200');
    expect(getRemoteControlTtlStorageKey(hostA)).not.toBe(
      getRemoteControlTtlStorageKey(hostB)
    );

    // Simula reload limpando apenas cache em memória
    clearRemoteControlTtlCaches();
    expect(getRemoteControlTtlSeconds(hostA, storage)).toBe(18000);
    expect(getRemoteControlTtlSeconds(hostB, storage)).toBe(7200);
    expect(getRemoteControlTtlSeconds('c99.other.com', storage)).toBe(16200);
  });

  it('3. mantém o TTL limitado entre 3600s (piso) e 86400s (teto)', () => {
    const storage = createMemoryStorage();
    expect(REMOTE_CONTROL_MIN_TTL_SECONDS).toBe(3600);
    expect(REMOTE_CONTROL_MAX_TTL_SECONDS).toBe(86400);

    expect(clampRemoteControlTtl(100)).toBe(3600);
    expect(clampRemoteControlTtl(200000)).toBe(86400);

    expect(setRemoteControlTtlSeconds('host1.test', 120, storage)).toBe(3600);
    expect(getRemoteControlTtlSeconds('host1.test', storage)).toBe(3600);

    expect(setRemoteControlTtlSeconds('host2.test', 150000, storage)).toBe(86400);
    expect(getRemoteControlTtlSeconds('host2.test', storage)).toBe(86400);
  });

  it('4. reduz o TTL em HTTP 403 errno 3 com max(3600, idade)', () => {
    const storage = createMemoryStorage();
    const host = 'a72.filevideo1.com';

    expect(calibrateRemoteControlTtlOnErrno3(host, 14000, storage)).toBe(14000);
    expect(getRemoteControlTtlSeconds(host, storage)).toBe(14000);

    // Idade menor que piso mantém piso 3600
    expect(calibrateRemoteControlTtlOnErrno3(host, 1200, storage)).toBe(3600);
    expect(getRemoteControlTtlSeconds(host, storage)).toBe(3600);
    expect(storage.store.get(getRemoteControlTtlStorageKey(host))).toBe('3600');
  });

  it('5. aumenta o TTL apenas em HTTP 200 de mídia válida e ignora action=time, action=version, text/plain e connected.', () => {
    const storage = createMemoryStorage();
    const host = 'a72.filevideo1.com';
    const mediaUrl = buildSampleRemoteControlUrl({ host });

    // Mídia válida com idade 16000 -> max(16200, 16000 * 1.1 = 17600) = 17600
    expect(
      calibrateRemoteControlTtlOnValidMedia200(host, 16000, {
        contentType: 'video/mp4',
        bodySnippet: '\u0000\u0000\u0000\u0018ftypmp42',
        url: mediaUrl,
        storage,
      })
    ).toBe(17600);

    // Idade que excederia 86400 é limitada ao teto 86400
    expect(
      calibrateRemoteControlTtlOnValidMedia200(host, 85000, {
        contentType: 'application/octet-stream',
        url: mediaUrl,
        storage,
      })
    ).toBe(86400);

    // Novo host para garantir que respostas inválidas não alterem o TTL inicial 16200
    const cleanHost = 'fresh.filevideo1.com';
    expect(
      calibrateRemoteControlTtlOnValidMedia200(cleanHost, 30000, {
        contentType: 'text/plain',
        url: `https://${cleanHost}/remote_control.php?action=time`,
        storage,
      })
    ).toBe(16200);
    expect(
      calibrateRemoteControlTtlOnValidMedia200(cleanHost, 30000, {
        contentType: 'video/mp4',
        url: `https://${cleanHost}/remote_control.php?action=version`,
        storage,
      })
    ).toBe(16200);
    expect(
      calibrateRemoteControlTtlOnValidMedia200(cleanHost, 30000, {
        contentType: 'text/plain; charset=utf-8',
        url: buildSampleRemoteControlUrl({ host: cleanHost }),
        storage,
      })
    ).toBe(16200);
    expect(
      calibrateRemoteControlTtlOnValidMedia200(cleanHost, 30000, {
        contentType: 'video/mp4',
        bodySnippet: 'connected.',
        url: buildSampleRemoteControlUrl({ host: cleanHost }),
        storage,
      })
    ).toBe(16200);
  });

  it('6. usa exclusivamente o epoch retornado por action=time e nunca o relógio local', async () => {
    const urlTime = 1700000000;
    const cdnEpoch = urlTime + 1000; // idade real = 1000s no relógio do CDN
    const url = buildSampleRemoteControlUrl({ time: urlTime });
    const storage = createMemoryStorage();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue((urlTime + 999999) * 1000);

    try {
      const fetcher = vi.fn(async () => new Response(`${cdnEpoch}\n`, { status: 200 }));
      const result = await checkRemoteControlExpirationGate(url, {
        fetcher: fetcher as unknown as typeof fetch,
        storage,
      });

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]?.[0]).toBe(
        'https://a72.filevideo1.com/remote_control.php?action=time'
      );
      expect(result.status).toBe('valida');
      expect(result.serverNowSeconds).toBe(cdnEpoch);
      expect(result.ageSeconds).toBe(1000);
      expect(result.shouldPlay).toBe(true);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('7. faz cache do relógio do CDN por hostname durante 60 segundos', async () => {
    let clockMs = 1_000_000;
    const fetcher = vi.fn(async (reqUrl: string | URL | Request) => {
      const str = String(reqUrl);
      if (str.includes('a72.filevideo1.com')) {
        return new Response('1700001000', { status: 200 });
      }
      return new Response('1700002000', { status: 200 });
    });

    const urlA = buildSampleRemoteControlUrl({ host: 'a72.filevideo1.com' });
    const urlB = buildSampleRemoteControlUrl({ host: 'b88.filevideo2.com' });

    const r1 = await fetchRemoteControlCdnClock(urlA, {
      fetcher: fetcher as unknown as typeof fetch,
      nowMs: () => clockMs,
    });
    expect(r1).toEqual({ status: 'ok', epochSeconds: 1700001000, fromCache: false });

    clockMs += REMOTE_CONTROL_CLOCK_CACHE_MS - 1000; // 59s -> cache hit
    const r2 = await fetchRemoteControlCdnClock(urlA, {
      fetcher: fetcher as unknown as typeof fetch,
      nowMs: () => clockMs,
    });
    expect(r2).toEqual({ status: 'ok', epochSeconds: 1700001000, fromCache: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Outro hostname não compartilha cache
    const rB = await fetchRemoteControlCdnClock(urlB, {
      fetcher: fetcher as unknown as typeof fetch,
      nowMs: () => clockMs,
    });
    expect(rB).toEqual({ status: 'ok', epochSeconds: 1700002000, fromCache: false });
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Após 60s desde o primeiro fetch do hostA -> refetch
    clockMs += 1000;
    const r3 = await fetchRemoteControlCdnClock(urlA, {
      fetcher: fetcher as unknown as typeof fetch,
      nowMs: () => clockMs,
    });
    expect(r3).toEqual({ status: 'ok', epochSeconds: 1700001000, fromCache: false });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('8. idade 16000 com TTL 16200 permanece reproduzível (banda stale >= 85% e < 100%)', () => {
    const urlTime = 1700000000;
    const res = evaluateRemoteControlExpiration({
      url: buildSampleRemoteControlUrl({ time: urlTime }),
      serverNowSeconds: urlTime + 16000,
      ttlSeconds: 16200,
    });
    expect(res.skipped).toBe(false);
    expect(res.ageSeconds).toBe(16000);
    expect(res.status).toBe('stale');
    expect(res.shouldPlay).toBe(true);
    expect(res.userMessage).toBeNull();
  });

  it('9. idade 16200 com TTL 16200 é classificada como expirada e bloqueia reprodução', () => {
    const urlTime = 1700000000;
    const res = evaluateRemoteControlExpiration({
      url: buildSampleRemoteControlUrl({ time: urlTime }),
      serverNowSeconds: urlTime + 16200,
      ttlSeconds: 16200,
    });
    expect(res.skipped).toBe(false);
    expect(res.ageSeconds).toBe(16200);
    expect(res.status).toBe('expirada');
    expect(res.shouldPlay).toBe(false);
    expect(res.userMessage).toBe(EXPIRED_SOURCE_ERROR_MESSAGE);
    expect(res.userMessage).toBe('Fonte expirada.');
  });

  it('10. action=time inválido ou com falha retorna inconclusivo sem marcar expirada', async () => {
    const url = buildSampleRemoteControlUrl({ time: 1700000000 });
    const storage = createMemoryStorage();

    const badBodyFetcher = vi.fn(async () => new Response('not-a-timestamp', { status: 200 }));
    const res1 = await checkRemoteControlExpirationGate(url, {
      fetcher: badBodyFetcher as unknown as typeof fetch,
      storage,
      forceRefreshClock: true,
    });
    expect(res1.status).toBe('inconclusivo');
    expect(res1.shouldPlay).toBe(true);
    expect(res1.ageSeconds).toBeNull();

    const errorFetcher = vi.fn(async () => {
      throw new Error('network error');
    });
    const res2 = await checkRemoteControlExpirationGate(url, {
      fetcher: errorFetcher as unknown as typeof fetch,
      storage,
      forceRefreshClock: true,
    });
    expect(res2.status).toBe('inconclusivo');
    expect(res2.shouldPlay).toBe(true);
  });

  it('11. detecta corpo "connected." em HTTP 200 (incluindo BOM, espaços e caixa mista)', async () => {
    expect(isConnectedPingBody('connected.')).toBe(true);
    expect(isConnectedPingBody('\uFEFF   Connected.\n')).toBe(true);
    expect(isConnectedPingBody('CONNECTED')).toBe(true);
    expect(isConnectedPingBody('Access denied (errno 3)')).toBe(false);
    expect(isConnectedPingBody(null)).toBe(false);

    const url = buildSampleRemoteControlUrl();
    const fetcher = vi.fn(
      async () =>
        new Response('\uFEFF  Connected.', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=UTF-8' },
        })
    );
    const probe = await probeRemoteControlConnectedResponse(url, {
      fetcher: fetcher as unknown as typeof fetch,
    });
    expect(probe.skipped).toBe(false);
    expect(probe.isConnectedPing).toBe(true);
    expect(probe.isValidMedia200).toBe(false);
    expect(probe.userMessage).toBe(CONNECTED_PING_ERROR_MESSAGE);
    expect(probe.userMessage).toBe('URL sem parâmetro file');
  });

  it('12. ignora M3U8, MP4 convencional e iframe sem chamar fetch', async () => {
    const fetcher = vi.fn(async () => {
      throw new Error('fetch não deve ser chamado');
    });

    const nonRcUrls = [
      'https://cdn.example.com/live/master.m3u8?token=abc',
      'https://cdn.example.com/videos/episode1.mp4',
      'https://player.example.com/embed/12345',
    ];

    for (const url of nonRcUrls) {
      expect(
        evaluateRemoteControlExpiration({
          url,
          serverNowSeconds: 1700009999,
          ttlSeconds: 3600,
        })
      ).toMatchObject({ skipped: true, status: 'skipped', shouldPlay: true });

      expect(
        await checkRemoteControlExpirationGate(url, {
          fetcher: fetcher as unknown as typeof fetch,
        })
      ).toMatchObject({ skipped: true, status: 'skipped', shouldPlay: true });

      expect(
        await probeRemoteControlConnectedResponse(url, {
          fetcher: fetcher as unknown as typeof fetch,
        })
      ).toMatchObject({ skipped: true, isConnectedPing: false });
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it('13. preserva o gate condicional anterior ao gate de expiração no EpisodePlayer.tsx', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    const start = source.indexOf('async function prepareActiveSource(');
    expect(start).toBeGreaterThan(-1);
    const fnSlice = source.slice(start, start + 3500);

    const conditionalIdx = fnSlice.indexOf(
      'const remoteControlCheck = validateRemoteControlUrl(source.playUrl);'
    );
    const expirationIdx = fnSlice.indexOf('checkRemoteControlExpirationGate(source.playUrl)');
    const connectedIdx = fnSlice.indexOf('probeRemoteControlConnectedResponse(source.playUrl)');
    const setRuntimeIdx = fnSlice.indexOf('setResolvedRuntime({');

    expect(conditionalIdx).toBeGreaterThan(-1);
    expect(expirationIdx).toBeGreaterThan(conditionalIdx);
    expect(connectedIdx).toBeGreaterThan(expirationIdx);
    expect(setRuntimeIdx).toBeGreaterThan(connectedIdx);
    expect(fnSlice.slice(conditionalIdx, expirationIdx)).toContain('triggerFailover(');
    expect(fnSlice.slice(conditionalIdx, expirationIdx)).toContain('setResolvedRuntime(null);');
  });

  it('14. não altera assinatura nem query string original e trata expiração/connected como erro terminal', () => {
    const rawUrl = buildSampleRemoteControlUrl({
      file: '%2Fvideos%2F1086%2Bep1+final',
      cv3: 'ccc333',
      extra: 'tag=a&tag=b',
    });
    const normalized = normalizeVideoSource(rawUrl, 1);
    expect(normalized?.rawUrl).toBe(rawUrl);
    expect(normalized?.resolvedUrl).toBe(rawUrl);
    expect(normalized?.resolvedUrl).toContain('%2F');
    expect(normalized?.resolvedUrl).toContain('%2B');
    expect(normalized?.resolvedUrl).toContain('ep1+final');
    expect(normalized?.resolvedUrl).toContain('tag=a&tag=b');

    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    const start = source.indexOf('if (isRemoteControlEndpointUrl(source.playUrl))');
    expect(start).toBeGreaterThan(-1);
    const gateBlock = source.slice(start, start + 1800);

    expect(gateBlock).toContain('EXPIRED_SOURCE_ERROR_MESSAGE');
    expect(gateBlock).toContain('CONNECTED_PING_ERROR_MESSAGE');
    expect(gateBlock).toContain('setFatalError(');
    // Sem failover cego para URL expirada ou connected.
    expect(gateBlock).not.toContain('triggerFailover(');
    // Não depende de originUrl inexistente
    expect(gateBlock).not.toContain('originUrl');
  });

  it('integração source-diagnostics: calibra TTL apenas em errno 3 e mídia 200 válida (nunca em connected.)', async () => {
    const storage = createMemoryStorage();
    const restoreStorage = installGlobalLocalStorage(storage);

    try {
      const host = 'diag-rc.filevideo1.com';
      const urlTime = 1700000000;
      const mediaUrl = buildSampleRemoteControlUrl({ host, time: urlTime });

      // 1) HTTP 403 errno 3 com idade 15000 -> reduz TTL de 16200 para 15000
      await diagnoseVideoSource(
        { slot: 1, url: mediaUrl },
        {
          fetchWithRedirects: async (u) => {
            if (u.includes('action=time')) {
              return { finalUrl: u, response: new Response(`${urlTime + 15000}`, { status: 200 }) };
            }
            if (u.includes('action=version')) {
              return { finalUrl: u, response: new Response('5.3.0', { status: 200 }) };
            }
            return {
              finalUrl: u,
              response: new Response('Access denied (errno 3)', {
                status: 403,
                headers: { 'kvs-errno': '3', 'content-type': 'text/plain' },
              }),
            };
          },
        }
      );
      expect(getRemoteControlTtlSeconds(host, storage)).toBe(15000);

      // 2) HTTP 200 "connected." NÃO pode calibrar TTL
      await diagnoseVideoSource(
        { slot: 1, url: mediaUrl },
        {
          fetchWithRedirects: async (u) => {
            if (u.includes('action=time')) {
              return { finalUrl: u, response: new Response(`${urlTime + 30000}`, { status: 200 }) };
            }
            if (u.includes('action=version')) {
              return { finalUrl: u, response: new Response('5.3.0', { status: 200 }) };
            }
            return {
              finalUrl: u,
              response: new Response('connected.', {
                status: 200,
                headers: { 'content-type': 'text/html' },
              }),
            };
          },
        }
      );
      expect(getRemoteControlTtlSeconds(host, storage)).toBe(15000);

      // 3) HTTP 200 video/mp4 com idade 20000 -> aumenta TTL para 22000
      await diagnoseVideoSource(
        { slot: 1, url: mediaUrl },
        {
          fetchWithRedirects: async (u) => {
            if (u.includes('action=time')) {
              return { finalUrl: u, response: new Response(`${urlTime + 20000}`, { status: 200 }) };
            }
            if (u.includes('action=version')) {
              return { finalUrl: u, response: new Response('5.3.0', { status: 200 }) };
            }
            return {
              finalUrl: u,
              response: new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), {
                status: 200,
                headers: { 'content-type': 'video/mp4', 'content-length': '123456' },
              }),
            };
          },
        }
      );
      expect(getRemoteControlTtlSeconds(host, storage)).toBe(22000);
    } finally {
      restoreStorage();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { createUpstashLearnedRefererStore } from '@/lib/upstash-learned-referer';

describe('Upstash learned Referer store', () => {
  it('consulta Redis uma vez e serve leituras repetidas pelo cache local L1', async () => {
    const fetcher = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      });
      return new Response(JSON.stringify({ result: 'https://cdn.example/' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const store = createUpstashLearnedRefererStore({
      getCredentials: () => ({ url: 'https://example.upstash.io/', token: 'test-token' }),
      fetcher,
      nowMs: () => 1_000,
    });

    const key = 'production|cdn.example';
    await expect(store.get(key)).resolves.toBe('https://cdn.example/');
    await expect(store.get(key)).resolves.toBe('https://cdn.example/');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual([
      'GET',
      'hikari:player:proxy:referer:v1:production|cdn.example',
    ]);
  });

  it('armazena com TTL limitado, atualiza L1 e evita SET duplicado', async () => {
    const fetcher = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const command = JSON.parse(String(init?.body)) as string[];
      return new Response(JSON.stringify({ result: command[0] === 'GET' ? null : 'OK' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const store = createUpstashLearnedRefererStore({
      getCredentials: () => ({ url: 'https://example.upstash.io', token: 'test-token' }),
      fetcher,
      nowMs: () => 2_000,
    });

    const key = 'production|cdn.example';
    await expect(store.get(key)).resolves.toBeNull();
    await store.set(key, 'https://cdn.example/', 15 * 60);
    await store.set(key, 'https://cdn.example/', 15 * 60);
    await expect(store.get(key)).resolves.toBe('https://cdn.example/');

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual([
      'SET',
      'hikari:player:proxy:referer:v1:production|cdn.example',
      'https://cdn.example/',
      'EX',
      '900',
    ]);
  });

  it('falha aberta e memoriza ausência por 15 minutos para não martelar Redis', async () => {
    const fetcher = vi.fn(async () => new Response('unavailable', { status: 503 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = createUpstashLearnedRefererStore({
      getCredentials: () => ({ url: 'https://example.upstash.io', token: 'test-token' }),
      fetcher,
      nowMs: () => 3_000,
    });

    try {
      await expect(store.get('production|cdn.example')).resolves.toBeNull();
      await expect(store.get('production|cdn.example')).resolves.toBeNull();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('não envia comandos quando os secrets não estão configurados', async () => {
    const fetcher = vi.fn();
    const store = createUpstashLearnedRefererStore({
      getCredentials: () => ({}),
      fetcher,
    });
    await expect(store.get('production|cdn.example')).resolves.toBeNull();
    await store.set('production|cdn.example', 'https://cdn.example/', 60);
    await store.delete('production|cdn.example');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

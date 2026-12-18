import { describe, expect, it, vi } from 'vitest';
import {
  ANISTREAM_ORIGIN,
  createHlsModuleLoader,
  getActiveSourcePreconnectLinks,
  isAniStreamHlsSource,
  isDirectAniStreamHlsSource,
} from '@/lib/hls-playback';

const ANISTREAM_URL =
  'https://app.anistream.biz/videos/ep01/master.m3u8?verify=v1&token=t1';

describe('AniStream startup optimization helpers', () => {
  it('emite preconnect e dns-prefetch sem duplicatas apenas quando a fonte ativa é AniStream HLS direto', () => {
    const links = getActiveSourcePreconnectLinks([
      {
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: ANISTREAM_URL,
        rawUrl: ANISTREAM_URL,
        resolvedUrl: ANISTREAM_URL,
      },
      {
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz/videos/ep01-alt/master.m3u8',
      },
    ]);

    expect(links).toEqual([
      { rel: 'preconnect', href: ANISTREAM_ORIGIN, crossOrigin: 'anonymous' },
      { rel: 'dns-prefetch', href: ANISTREAM_ORIGIN },
    ]);
  });

  it('não adiciona hints quando AniStream passa por proxy, está inativo ou não é HLS direto HTTPS', () => {
    // Proxied (ex.: source_referer/headers customizados)
    expect(
      getActiveSourcePreconnectLinks([
        {
          provider: 'anistream',
          kind: 'hls',
          needsProxy: true,
          requiresServerResolve: false,
          playUrl: '/api/proxy/stream?url=https%3A%2F%2Fapp.anistream.biz%2Fmaster.m3u8',
        },
      ])
    ).toEqual([]);

    // AniStream apenas no slot 2 (inativo) com Latencywriter ativo no slot 1
    expect(
      getActiveSourcePreconnectLinks([
        {
          provider: 'latencywriter',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: 'https://cdn.latencywriter-uplink.com/hls/master.m3u8',
        },
        {
          provider: 'anistream',
          kind: 'hls',
          needsProxy: false,
          requiresServerResolve: false,
          playUrl: ANISTREAM_URL,
        },
      ])
    ).toEqual([]);

    // Outro provedor (maximaimg)
    expect(
      getActiveSourcePreconnectLinks([
        {
          provider: 'maximaimg',
          kind: 'hls',
          needsProxy: true,
          requiresServerResolve: false,
          playUrl: '/api/proxy/stream?url=https%3A%2F%2Fmaximaimg.online%2Fmaster.m3u8',
        },
      ])
    ).toEqual([]);

    // Host parecido/spoofado ou HTTP
    expect(
      isDirectAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz.evil.com/videos/ep01/master.m3u8',
      })
    ).toBe(false);

    expect(
      isDirectAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'http://app.anistream.biz/videos/ep01/master.m3u8',
      })
    ).toBe(false);
  });

  it('permite preload de hls.js para AniStream HLS (direto ou proxy), excluindo mp4/iframe/resolve', () => {
    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: ANISTREAM_URL,
      })
    ).toBe(true);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: true,
        requiresServerResolve: false,
        playUrl: '/api/proxy/stream?url=https%3A%2F%2Fapp.anistream.biz%2Fmaster.m3u8',
      })
    ).toBe(true);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'mp4',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz/videos/ep01.mp4',
      })
    ).toBe(false);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: true,
        playUrl: ANISTREAM_URL,
      })
    ).toBe(false);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'iframe',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: 'https://app.anistream.biz/embed/ep01',
      })
    ).toBe(false);

    expect(
      isAniStreamHlsSource({
        provider: 'anistream',
        kind: 'hls',
        needsProxy: false,
        requiresServerResolve: false,
        playUrl: '   ',
      })
    ).toBe(false);
  });

  it('reutiliza a mesma Promise/import entre preload() e load() sem baixar hls.js duas vezes', async () => {
    const fakeModule = { default: class FakeHls {} };
    let resolveImport!: (value: typeof fakeModule) => void;
    const importer = vi.fn(
      () =>
        new Promise<typeof fakeModule>((resolve) => {
          resolveImport = resolve;
        })
    );

    const loader = createHlsModuleLoader(importer);
    loader.preload();
    loader.preload();
    const p1 = loader.load();
    const p2 = loader.load();

    expect(importer).toHaveBeenCalledTimes(1);
    expect(p1).toBe(p2);

    resolveImport(fakeModule);
    await expect(p1).resolves.toBe(fakeModule);
    await expect(loader.load()).resolves.toBe(fakeModule);
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('trata falha no preload sem quebrar e permite nova tentativa em load()', async () => {
    const fakeModule = { default: class FakeHls {} };
    const importer = vi
      .fn<() => Promise<typeof fakeModule>>()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(fakeModule);

    const loader = createHlsModuleLoader(importer);
    loader.preload();
    // Aguarda microtask da rejeição ser tratada e limpar o cache
    await Promise.resolve();
    await Promise.resolve();

    await expect(loader.load()).resolves.toBe(fakeModule);
    expect(importer).toHaveBeenCalledTimes(2);
  });
});

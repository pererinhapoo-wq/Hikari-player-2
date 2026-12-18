import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  computePlaybackDiagnosticsSummary,
  createPlaybackDiagnosticsCollector,
  formatRemoteControlDiagnosticCode,
  sanitizeDiagnosticEvent,
  VALID_VIDEO_MEDIA_EVENTS,
} from '@/lib/playback-diagnostics';
import {
  clearPlaybackDiagnosticsStore,
  getPlaybackDiagnosticsSnapshot,
  recordDiagnosticEventsBatch,
} from '@/lib/playback-diagnostics-store';
import { buildSignedProxyPath } from '@/lib/proxy-signing';
import { applySecurityHeaders } from '@/lib/security-headers';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import { isAllowedProxyMediaUrl, safeFetchWithRedirects } from '@/lib/ssrf';
import {
  classifyKvsRemoteControlResponse,
  diagnoseVideoSource,
  redactDiagnosticUrl,
} from '@/lib/source-diagnostics';
import { handleProxyStreamRequest } from '@/lib/stream-proxy';
import type { PlayerEpisode } from '@/lib/types';
import { sanitizeEpisodeInput } from '@/lib/db';
import {
  detectSourceKind,
  extractRawQueryParam,
  isCompleteSignedRemoteControlUrl,
  isRemoteControlEndpointUrl,
  isRemoteControlMp4Url,
  normalizeVideoSource,
  preserveRawUrlQuery,
  validateHttpUrl,
  validateRemoteControlUrl,
  validateSignedRemoteControlUrlForIngestion,
} from '@/lib/video-sources';
import { Route as EpisodeRoute } from '@/routes/e/$id';

const REMOTE_CONTROL_URL =
  'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=abc123&lr=0&cv2=def456&file=%2Fvideos%2Fanime%2Fep01.mp4&cv3=ghi789&cv4=jkl012';

const REMOTE_CONTROL_ENCODED_DOT_URL =
  'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=abc123&lr=0&cv2=def456&file=%2Fvideos%2Fanime%2Fep01%2Emp4&cv3=ghi789&cv4=jkl012';

function makeBaseEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  return {
    id: 'ep_remote_01',
    anime_name: 'Anime Teste',
    episode_number: '01',
    opening_start_seconds: null,
    opening_end_seconds: null,
    title: 'Episódio 01',
    poster_url: 'https://images.example.test/poster.jpg',
    video_url: REMOTE_CONTROL_URL,
    video_url_2: null,
    video_url_3: null,
    video_url_4: null,
    video_url_5: null,
    source_kind: null,
    source_kind_2: null,
    source_kind_3: null,
    source_kind_4: null,
    source_kind_5: null,
    force_proxy: true,
    force_proxy_2: null,
    force_proxy_3: null,
    force_proxy_4: null,
    force_proxy_5: null,
    is_mirror: false,
    is_mirror_2: false,
    is_mirror_3: false,
    is_mirror_4: false,
    is_mirror_5: false,
    source_referer: null,
    source_referer_2: null,
    source_referer_3: null,
    source_referer_4: null,
    source_referer_5: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Compatibilidade MP4 remote_control.php', () => {
  it('1 e 7. reconhece remote_control.php como fonte MP4 progressiva (nunca HLS ou iframe)', () => {
    expect(isRemoteControlMp4Url(REMOTE_CONTROL_URL)).toBe(true);
    expect(isRemoteControlMp4Url(REMOTE_CONTROL_ENCODED_DOT_URL)).toBe(true);
    expect(detectSourceKind(REMOTE_CONTROL_URL)).toBe('mp4');
    expect(detectSourceKind(REMOTE_CONTROL_ENCODED_DOT_URL)).toBe('mp4');

    const normalized = normalizeVideoSource(REMOTE_CONTROL_URL, 1);
    expect(normalized).not.toBeNull();
    expect(normalized?.kind).toBe('mp4');
    expect(normalized?.provider).toBe('remote_control');
    expect(normalized?.needsProxy).toBe(false);
    expect(normalized?.requiresServerResolve).toBe(false);
    expect(normalized?.formatLabel).toBe('MP4 · Direto');
  });

  it('2. preserva integralmente time, cv, lr, cv2, file, cv3 e cv4 sem reconstruir a URL', () => {
    const normalized = normalizeVideoSource(REMOTE_CONTROL_URL, 1);
    expect(normalized?.rawUrl).toBe(REMOTE_CONTROL_URL);
    expect(normalized?.resolvedUrl).toBe(REMOTE_CONTROL_URL);

    const parsed = new URL(normalized!.resolvedUrl);
    expect(parsed.searchParams.get('time')).toBe('1766000000');
    expect(parsed.searchParams.get('cv')).toBe('abc123');
    expect(parsed.searchParams.get('lr')).toBe('0');
    expect(parsed.searchParams.get('cv2')).toBe('def456');
    expect(parsed.searchParams.get('file')).toBe('/videos/anime/ep01.mp4');
    expect(parsed.searchParams.get('cv3')).toBe('ghi789');
    expect(parsed.searchParams.get('cv4')).toBe('jkl012');

    // Sem headers customizados, buildPublicEpisodeResult mantém reprodução direta mesmo com force_proxy=true
    const directRes = buildPublicEpisodeResult(makeBaseEpisode());
    expect(directRes.status).toBe('ok');
    if (directRes.status !== 'ok') return;
    expect(directRes.episode.sources[0].kind).toBe('mp4');
    expect(directRes.episode.sources[0].needsProxy).toBe(false);
    expect(directRes.episode.sources[0].playUrl).toBe(REMOTE_CONTROL_URL);

    // Com source_referer customizado, usa proxy assinado preservando o destino integral
    const proxiedRes = buildPublicEpisodeResult(
      makeBaseEpisode({ source_referer: 'https://player-origin.example.com/' })
    );
    expect(proxiedRes.status).toBe('ok');
    if (proxiedRes.status !== 'ok') return;
    expect(proxiedRes.episode.sources[0].kind).toBe('mp4');
    expect(proxiedRes.episode.sources[0].needsProxy).toBe(true);
    expect(proxiedRes.episode.sources[0].playUrl).toMatch(/^\/api\/proxy\/stream\?/);
  });

  it('3, 4, 5 e 6. no proxy: permite remote_control.php, segue redirect, encaminha Range e preserva 206/Content-Range/Content-Type sem cache público', async () => {
    expect(isAllowedProxyMediaUrl(new URL(REMOTE_CONTROL_URL))).toBe(true);
    // Outros endpoints .php continuam bloqueados
    expect(isAllowedProxyMediaUrl(new URL('https://example.com/player.php'))).toBe(false);
    expect(
      isAllowedProxyMediaUrl(
        new URL('https://www.anitube22.vip/playerricas.php?id=123&time=1700000000')
      )
    ).toBe(false);
    expect(
      isAllowedProxyMediaUrl(new URL('https://a72.filevideo1.com/remote_control.php?id=123'))
    ).toBe(false);

    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-remote-control-secret-1234567890';
    try {
      const signedPath = buildSignedProxyPath(REMOTE_CONTROL_URL);
      const fakeMp4Chunk = new Uint8Array([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
      ]);
      const fetchWithRedirects = vi.fn(async (_url: string, _init?: unknown) => ({
        finalUrl:
          'https://cdn-edge.filevideo1.com/remote_control.php?time=1766000000&cv=abc123&lr=0&cv2=def456&file=%2Fvideos%2Fanime%2Fep01.mp4&cv3=ghi789&cv4=jkl012',
        response: new Response(fakeMp4Chunk, {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 0-11/1048576',
            'Content-Length': '12',
            'Accept-Ranges': 'bytes',
          },
        }),
      }));

      const res = await handleProxyStreamRequest(
        new Request(`https://hikari.example${signedPath}`, {
          method: 'GET',
          headers: { Range: 'bytes=0-11' },
        }),
        { fetchWithRedirects }
      );

      expect(fetchWithRedirects).toHaveBeenCalledTimes(1);
      expect(fetchWithRedirects.mock.calls[0][0]).toBe(REMOTE_CONTROL_URL);
      const forwardedHeaders = (
        fetchWithRedirects.mock.calls[0][1] as { headers?: Record<string, string> }
      ).headers;
      expect(forwardedHeaders?.['Range']).toBe('bytes=0-11');

      expect(res.status).toBe(206);
      expect(res.headers.get('content-type')).toBe('video/mp4');
      expect(res.headers.get('content-range')).toBe('bytes 0-11/1048576');
      expect(res.headers.get('content-length')).toBe('12');
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('cdn-cache-control')).toBe('no-store');
      const body = new Uint8Array(await res.arrayBuffer());
      expect(body).toEqual(fakeMp4Chunk);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.SESSION_SECRET;
      } else {
        process.env.SESSION_SECRET = prevSecret;
      }
    }
  });

  it('8. não causa regressão nas fontes MP4 convencionais', () => {
    const regularMp4 = normalizeVideoSource('https://cdn.example.com/videos/ep01.mp4', 1);
    expect(regularMp4?.kind).toBe('mp4');
    expect(regularMp4?.provider).toBe('direct');
    expect(regularMp4?.needsProxy).toBe(true);
    expect(regularMp4?.formatLabel).toBe('MP4');
    expect(isRemoteControlMp4Url('https://cdn.example.com/videos/ep01.mp4')).toBe(false);
  });

  it('9. aplica referrerPolicy="no-referrer" no <video> exclusivamente para provider remote_control', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );

    expect(playerSource).toContain(
      'const runtimeSource = selectedQualitySource\n    ? selectedQualitySource\n    : resolvedRuntime\n      ? (sources.find((s) => s.slot === resolvedRuntime.slot) ?? activeSource)\n      : activeSource;'
    );
    expect(playerSource).toContain(
      "const videoReferrerPolicyProps = {\n    referrerPolicy:\n      runtimeSource?.provider === 'remote_control' ? 'no-referrer' : undefined,\n  } as Record<'referrerPolicy', 'no-referrer' | undefined>;"
    );

    const videoTagMatch = playerSource.match(/<video\b[\s\S]*?onLoadStart=/);
    expect(videoTagMatch?.[0]).toContain('{...videoReferrerPolicyProps}');

    // Confirma que o React emite referrerPolicy apenas quando provider === 'remote_control'
    // e omite completamente o atributo para outras fontes (inclusive ao alternar fontes).
    const sources = [
      { slot: 1, provider: 'remote_control', url: REMOTE_CONTROL_URL },
      { slot: 2, provider: 'direct', url: 'https://cdn.example.com/videos/ep01.mp4' },
      { slot: 3, provider: 'anistream', url: 'https://app.anistream.biz/videos/ep01/master.m3u8' },
    ];
    const renderVideoForSlot = (slot: number) => {
      const runtimeSource = sources.find((s) => s.slot === slot);
      const props = {
        src: runtimeSource?.url,
        referrerPolicy:
          runtimeSource?.provider === 'remote_control' ? 'no-referrer' : undefined,
      } as Record<string, string | undefined>;
      return renderToStaticMarkup(React.createElement('video', props));
    };

    const remoteControlHtml = renderVideoForSlot(1);
    expect(remoteControlHtml).toContain('referrerPolicy="no-referrer"');

    const directMp4Html = renderVideoForSlot(2);
    expect(directMp4Html.toLowerCase()).not.toContain('referrerpolicy');

    const anistreamHtml = renderVideoForSlot(3);
    expect(anistreamHtml.toLowerCase()).not.toContain('referrerpolicy');
  });

  it('10. rota /e/$id define Referrer-Policy: no-referrer (header SSR + meta head) apenas para remote_control', async () => {
    const remoteLoaderData = buildPublicEpisodeResult(makeBaseEpisode());
    const otherLoaderData = buildPublicEpisodeResult(
      makeBaseEpisode({
        video_url: 'https://cdn.example.com/videos/ep01.mp4',
      })
    );
    const anistreamLoaderData = buildPublicEpisodeResult(
      makeBaseEpisode({
        video_url: 'https://app.anistream.biz/videos/ep01/master.m3u8',
      })
    );

    const remoteHeaders = await EpisodeRoute.options.headers?.({
      loaderData: remoteLoaderData,
    } as never);
    expect(remoteHeaders?.['Referrer-Policy']).toBe('no-referrer');
    expect(remoteHeaders?.['Cache-Control']).toBe('private, no-store');

    // Confirma que applySecurityHeaders preserva Referrer-Policy: no-referrer da rota
    const remoteRes = applySecurityHeaders(
      new Request('https://hikariplayer.cc.cd/e/ep_remote_01'),
      new Response('<!doctype html><html><head></head><body></body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...(remoteHeaders ?? {}),
        },
      }),
      { nonce: 'testNonce123==', nodeEnv: 'production' }
    );
    expect(remoteRes.headers.get('Referrer-Policy')).toBe('no-referrer');

    const remoteHead = await EpisodeRoute.options.head?.({
      loaderData: remoteLoaderData,
    } as never);
    expect(remoteHead?.meta?.[0]).toEqual({ name: 'referrer', content: 'no-referrer' });

    // Outras fontes: não definem Referrer-Policy nem meta referrer e mantêm strict-origin-when-cross-origin
    const otherHeaders = await EpisodeRoute.options.headers?.({
      loaderData: otherLoaderData,
    } as never);
    expect(otherHeaders?.['Referrer-Policy']).toBeUndefined();
    const otherRes = applySecurityHeaders(
      new Request('https://hikariplayer.cc.cd/e/ep_other_01'),
      new Response('<!doctype html><html><head></head><body></body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...(otherHeaders ?? {}),
        },
      }),
      { nonce: 'testNonce456==', nodeEnv: 'production' }
    );
    expect(otherRes.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');

    const otherHead = await EpisodeRoute.options.head?.({
      loaderData: otherLoaderData,
    } as never);
    expect(otherHead?.meta?.some((m) => 'name' in m && m.name === 'referrer')).toBe(false);

    // AniStream também permanece inalterado (strict-origin-when-cross-origin)
    const anistreamHeaders = await EpisodeRoute.options.headers?.({
      loaderData: anistreamLoaderData,
    } as never);
    expect(anistreamHeaders?.['Referrer-Policy']).toBeUndefined();
    const anistreamHead = await EpisodeRoute.options.head?.({
      loaderData: anistreamLoaderData,
    } as never);
    expect(anistreamHead?.meta?.some((m) => 'name' in m && m.name === 'referrer')).toBe(false);

    // Episódio não encontrado ou contexto vazio não lança erro e preserva política padrão
    const emptyHeaders = await EpisodeRoute.options.headers?.({} as never);
    expect(emptyHeaders?.['Referrer-Policy']).toBeUndefined();
  });

  it('11. registra os 10 eventos de ciclo de vida do MP4 remote_control com readyState/networkState/mediaErrorCode sem expor URL ou tokens', () => {
    clearPlaybackDiagnosticsStore();
    const expectedEvents = [
      'loadstart',
      'loadedmetadata',
      'loadeddata',
      'canplay',
      'playing',
      'waiting',
      'stalled',
      'suspend',
      'abort',
      'error',
    ] as const;

    expect([...VALID_VIDEO_MEDIA_EVENTS]).toEqual(expectedEvents);

    const flushedBatches: unknown[][] = [];
    const collector = createPlaybackDiagnosticsCollector({
      sessionId: 's_rc_diag_01',
      transport: (events) => {
        flushedBatches.push(events);
        recordDiagnosticEventsBatch(events);
      },
    });

    for (const mediaEvent of expectedEvents) {
      const mediaErrorCode = mediaEvent === 'error' ? 4 : null;
      const readyState = mediaEvent === 'playing' ? 4 : mediaEvent === 'canplay' ? 3 : 0;
      const networkState = mediaEvent === 'error' ? 3 : 2;
      const isLoading = mediaEvent !== 'canplay' && mediaEvent !== 'playing';
      const deliveryMode = mediaEvent === 'suspend' ? 'proxy' : 'direct';
      const errorCode = formatRemoteControlDiagnosticCode({
        mediaEvent,
        readyState,
        networkState,
        mediaErrorCode,
        isLoading,
      });

      const recorded = collector.record({
        type: 'video_lifecycle',
        slot: 1,
        sourceCategory: deliveryMode === 'proxy' ? 'proxy' : 'mp4_direct',
        deliveryMode,
        provider: 'remote_control',
        mediaEvent,
        readyState,
        networkState,
        ...(mediaErrorCode !== null ? { mediaErrorCode } : {}),
        isLoading,
        errorCode,
      });

      expect(recorded).not.toBeNull();
      expect(recorded?.mediaEvent).toBe(mediaEvent);
      expect(recorded?.readyState).toBe(readyState);
      expect(recorded?.networkState).toBe(networkState);
      expect(recorded?.isLoading).toBe(isLoading);
      expect(recorded?.deliveryMode).toBe(deliveryMode);
      expect(recorded?.provider).toBe('remote_control');
      if (mediaEvent === 'error') {
        expect(recorded?.mediaErrorCode).toBe(4);
        expect(recorded?.errorCode).toBe('rc_error_rs0_ns3_e4_l1');
      }
      const serialized = JSON.stringify(recorded);
      expect(serialized).not.toContain('http://');
      expect(serialized).not.toContain('https://');
      expect(serialized).not.toContain('remote_control.php');
      expect(serialized).not.toContain('cv=');
      expect(serialized).not.toContain('token');
    }

    collector.flush();
    const snapshot = getPlaybackDiagnosticsSnapshot(30);
    expect(snapshot.recentEvents).toHaveLength(expectedEvents.length);

    // video_lifecycle não deve distorcer KPIs de erro/buffering/failover
    const summary = computePlaybackDiagnosticsSummary(snapshot.recentEvents);
    expect(summary.networkErrors).toBe(0);
    expect(summary.fatalFailures).toBe(0);
    expect(summary.bufferingCount).toBe(0);
    expect(summary.failoverCount).toBe(0);

    // Sanitizador bloqueia tentativa de injetar URL assinada ou query string
    expect(
      sanitizeDiagnosticEvent({
        type: 'video_lifecycle',
        sessionId: 's_rc_diag_02',
        slot: 1,
        sourceCategory: 'mp4_direct',
        deliveryMode: 'direct',
        provider: 'remote_control',
        mediaEvent: 'error',
        errorCode: REMOTE_CONTROL_URL,
      })?.errorCode
    ).toBeUndefined();

    // Valores fora de faixa de readyState/networkState/mediaErrorCode são descartados
    const bounded = sanitizeDiagnosticEvent({
      type: 'video_lifecycle',
      sessionId: 's_rc_diag_03',
      slot: 1,
      sourceCategory: 'mp4_direct',
      deliveryMode: 'direct',
      provider: 'remote_control',
      mediaEvent: 'error',
      readyState: 99,
      networkState: -1,
      mediaErrorCode: 7,
      isLoading: true,
    });
    expect(bounded?.readyState).toBeUndefined();
    expect(bounded?.networkState).toBeUndefined();
    expect(bounded?.mediaErrorCode).toBeUndefined();

    // Confirma escopo exclusivo em EpisodePlayer.tsx e ausência de URL/query no log
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain(
      "resolvedRuntime.mode !== 'video' ||\n        runtimeSource?.provider !== 'remote_control'"
    );
    for (const ev of expectedEvents) {
      expect(playerSource).toContain(`emitRemoteControlVideoDiagnostic('${ev}'`);
    }
    const helperMatch = playerSource.match(
      /const emitRemoteControlVideoDiagnostic = useCallback\([\s\S]*?\n  \);/
    );
    expect(helperMatch?.[0]).toBeTruthy();
    expect(helperMatch?.[0]).not.toContain('currentSrc');
    expect(helperMatch?.[0]).not.toContain('resolvedRuntime.url');
    expect(helperMatch?.[0]).not.toContain('playUrl');
    expect(helperMatch?.[0]).not.toContain('rawUrl');
    expect(helperMatch?.[0]).not.toContain('resolvedUrl');
    expect(flushedBatches.length).toBeGreaterThan(0);

    clearPlaybackDiagnosticsStore();
  });

  it('12. encaminha AbortSignal e interrompe retries ao abortar remote_control.php no proxy sem afetar MP4 convencional', async () => {
    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-remote-control-abort-secret-1234567890';
    try {
      const signedRemotePath = buildSignedProxyPath(REMOTE_CONTROL_URL);
      const signedRegularMp4Path = buildSignedProxyPath(
        'https://cdn.example.com/videos/ep01.mp4'
      );

      // 12a. Requisição ativa de seek encaminha signal do cliente e mantém timeoutMs=30000
      const activeController = new AbortController();
      const fetchActive = vi.fn(async (_url: string, _init?: unknown) => ({
        finalUrl: REMOTE_CONTROL_URL,
        response: new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 1000-1003/1048576',
            'Content-Length': '4',
            'Accept-Ranges': 'bytes',
          },
        }),
      }));

      const activeReq = new Request(`https://hikari.example${signedRemotePath}`, {
        method: 'GET',
        headers: { Range: 'bytes=1000-1003' },
        signal: activeController.signal,
      });
      const activeRes = await handleProxyStreamRequest(activeReq, {
        fetchWithRedirects: fetchActive,
      });
      expect(activeRes.status).toBe(206);
      expect(fetchActive).toHaveBeenCalledTimes(1);
      const activeInit = fetchActive.mock.calls[0][1] as {
        signal?: AbortSignal;
        timeoutMs?: number;
        headers?: Record<string, string>;
      };
      expect(activeInit.signal).toBeDefined();
      expect(activeInit.signal?.aborted).toBe(false);
      activeController.abort();
      expect(activeInit.signal?.aborted).toBe(true);
      expect(activeInit.timeoutMs).toBe(30000);
      expect(activeInit.headers?.['Range']).toBe('bytes=1000-1003');
      await activeRes.body?.cancel();

      // 12b. Abort antes da tentativa não dispara fetch upstream
      const abortedController = new AbortController();
      abortedController.abort();
      const fetchAborted = vi.fn(async () => {
        throw new Error('should not be called');
      });
      const abortedRes = await handleProxyStreamRequest(
        new Request(`https://hikari.example${signedRemotePath}`, {
          method: 'GET',
          headers: { Range: 'bytes=2000-2003' },
          signal: abortedController.signal,
        }),
        { fetchWithRedirects: fetchAborted }
      );
      expect(fetchAborted).not.toHaveBeenCalled();
      expect(abortedRes.status).toBe(502);

      // 12c. MP4 convencional permanece sem encaminhamento de signal por esta mudança
      const regularController = new AbortController();
      const fetchRegular = vi.fn(async (_url: string, _init?: unknown) => ({
        finalUrl: 'https://cdn.example.com/videos/ep01.mp4',
        response: new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 0-3/1024',
            'Content-Length': '4',
            'Accept-Ranges': 'bytes',
          },
        }),
      }));
      const regularRes = await handleProxyStreamRequest(
        new Request(`https://hikari.example${signedRegularMp4Path}`, {
          method: 'GET',
          headers: { Range: 'bytes=0-3' },
          signal: regularController.signal,
        }),
        { fetchWithRedirects: fetchRegular }
      );
      expect(regularRes.status).toBe(206);
      expect(fetchRegular).toHaveBeenCalledTimes(1);
      const regularInit = fetchRegular.mock.calls[0][1] as {
        signal?: AbortSignal;
        timeoutMs?: number;
      };
      expect(regularInit.signal).toBeUndefined();
      expect(regularInit.timeoutMs).toBe(30000);

      // 12d. Cancelar res.body.cancel() (mesmo SEM abortar request.signal) cancela o stream upstream e aborta init.signal
      let upstreamCanceled = false;
      let chunksPulled = 0;
      const progressiveUpstream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          controller.enqueue(new Uint8Array([chunksPulled, 0x02, 0x03, 0x04]));
        },
        cancel() {
          upstreamCanceled = true;
        },
      });
      let capturedStreamInit: { signal?: AbortSignal } | undefined;
      const streamRes = await handleProxyStreamRequest(
        new Request(`https://hikari.example${signedRemotePath}`, {
          method: 'GET',
          headers: { Range: 'bytes=4096-' },
        }),
        {
          fetchWithRedirects: async (_url, init) => {
            capturedStreamInit = init;
            return {
              finalUrl: REMOTE_CONTROL_URL,
              response: new Response(progressiveUpstream, {
                status: 206,
                headers: {
                  'Content-Type': 'video/mp4',
                  'Content-Range': 'bytes 4096-1048575/1048576',
                  'Content-Length': '1044480',
                  'Accept-Ranges': 'bytes',
                },
              }),
            };
          },
        }
      );
      expect(streamRes.status).toBe(206);
      expect(capturedStreamInit?.signal?.aborted).toBe(false);
      const reader = streamRes.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value).toEqual(new Uint8Array([1, 0x02, 0x03, 0x04]));
      // Não deve ter acumulado o restante do arquivo em memória
      expect(chunksPulled).toBeLessThanOrEqual(2);
      await reader.cancel('seek');
      expect(capturedStreamInit?.signal?.aborted).toBe(true);
      expect(upstreamCanceled).toBe(true);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.SESSION_SECRET;
      } else {
        process.env.SESSION_SECRET = prevSecret;
      }
    }
  });

  it('13. Worker Cloudflare trata remote_control.php com no-store, sem cache de edge, video/mp4 e cancelamento upstream', async () => {
    const workerModule = await import('../worker/src/index');
    const secret = 'test-worker-remote-control-secret-1234567890';
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const sig = await workerModule.createWorkerProxySignature(REMOTE_CONTROL_URL, exp, secret);
    const workerUrl = `https://worker.example/api/proxy/stream?url=${encodeURIComponent(REMOTE_CONTROL_URL)}&exp=${exp}&sig=${sig}`;

    expect(workerModule.isWorkerRemoteControlMp4Url(REMOTE_CONTROL_URL)).toBe(true);

    let workerUpstreamCanceled = false;
    let capturedWorkerInit: { signal?: AbortSignal; cf?: { cacheEverything?: boolean; cacheTtl?: number }; headers?: HeadersInit } | undefined;
    const workerUpstreamBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array([0x00, 0x00, 0x00, 0x18]));
      },
      cancel() {
        workerUpstreamCanceled = true;
      },
    });
    const edgeCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn(async () => {}),
      delete: vi.fn(async () => true),
    } as unknown as Cache;

    const workerRes = await workerModule.handleWorkerProxyRequest(
      new Request(workerUrl, {
        method: 'GET',
        headers: { Range: 'bytes=500000-' },
      }),
      { PLAYER_SESSION_SECRET: secret },
      undefined,
      {
        edgeCache,
        fetcher: async (_input, init) => {
          capturedWorkerInit = init;
          return new Response(workerUpstreamBody, {
            status: 206,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Range': 'bytes 500000-999999/1000000',
              'Content-Length': '500000',
              'Accept-Ranges': 'bytes',
            },
          });
        },
      }
    );

    expect(workerRes.status).toBe(206);
    expect(workerRes.headers.get('content-type')).toBe('video/mp4');
    expect(workerRes.headers.get('cache-control')).toBe('no-store');
    expect(workerRes.headers.get('cdn-cache-control')).toBe('no-store');
    expect(capturedWorkerInit?.cf).toEqual({ cacheEverything: false, cacheTtl: 0 });
    expect(edgeCache.put).not.toHaveBeenCalled();
    expect(new Headers(capturedWorkerInit?.headers).get('range')).toBe('bytes=500000-');

    const workerReader = workerRes.body!.getReader();
    const first = await workerReader.read();
    expect(first.done).toBe(false);
    expect(capturedWorkerInit?.signal?.aborted).toBe(false);
    await workerReader.cancel('seek');
    expect(capturedWorkerInit?.signal?.aborted).toBe(true);
    expect(workerUpstreamCanceled).toBe(true);
  });

  it('14. preserva Range e AbortSignal através de redirect 302 e encerra socket HTTP upstream real ao cancelar stream', async () => {
    // 14a. Verifica safeFetchWithRedirects através de um redirect 302 real (com fetch simulado para hosts externos públicos)
    const redirectUrl =
      'https://edge-b.filevideo1.com/remote_control.php?time=1766000000&cv=abc123&lr=0&cv2=def456&file=%2Fvideos%2Fanime%2Fep01.mp4&cv3=ghi789&cv4=jkl012';
    const hopCalls: Array<{ url: string; range: string | null; signal?: AbortSignal | null }> = [];
    let redirectBodyCanceled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      hopCalls.push({
        url,
        range: new Headers(init?.headers).get('range'),
        signal: init?.signal,
      });
      if (hopCalls.length === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              redirectBodyCanceled = true;
            },
          }),
          {
            status: 302,
            headers: { Location: redirectUrl },
          }
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array([0x00, 0x00, 0x00, 0x18]));
          },
        }),
        {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 1000000-1999999/2000000',
            'Content-Length': '1000000',
            'Accept-Ranges': 'bytes',
          },
        }
      );
    }) as typeof fetch;

    const prevSecret = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-remote-control-redirect-secret-1234567890';
    try {
      const signedRemotePath = buildSignedProxyPath(REMOTE_CONTROL_URL);
      const res302 = await handleProxyStreamRequest(
        new Request(`https://hikari.example${signedRemotePath}`, {
          method: 'GET',
          headers: { Range: 'bytes=1000000-' },
        }),
        { fetchWithRedirects: safeFetchWithRedirects }
      );
      expect(res302.status).toBe(206);
      expect(res302.headers.get('content-range')).toBe('bytes 1000000-1999999/2000000');
      expect(hopCalls).toHaveLength(2);
      expect(hopCalls[0].url).toBe(REMOTE_CONTROL_URL);
      expect(hopCalls[1].url).toBe(redirectUrl);
      expect(hopCalls[0].range).toBe('bytes=1000000-');
      expect(hopCalls[1].range).toBe('bytes=1000000-');
      expect(redirectBodyCanceled).toBe(true);
      expect(hopCalls[1].signal?.aborted).toBe(false);

      const r302 = res302.body!.getReader();
      await r302.read();
      await r302.cancel('seek');
      expect(hopCalls[1].signal?.aborted).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      if (prevSecret === undefined) {
        delete process.env.SESSION_SECRET;
      } else {
        process.env.SESSION_SECRET = prevSecret;
      }
    }

    // 14b. Verifica encerramento real de socket HTTP (node:http) ao chamar reader.cancel() no stream retornado pelo proxy
    let serverCloseResolve!: () => void;
    const serverClosed = new Promise<void>((resolve) => {
      serverCloseResolve = resolve;
    });
    let serverInterval: ReturnType<typeof setInterval> | undefined;
    const server = http.createServer((req, res) => {
      const rangeHeader = req.headers.range ?? 'none';
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 4096-1048575/1048576',
        'Content-Length': '1044480',
        'Accept-Ranges': 'bytes',
        'X-Echo-Range': String(rangeHeader),
      });
      res.write(Buffer.alloc(16, 0xaa));
      serverInterval = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(Buffer.alloc(16, 0xbb));
        }
      }, 20);
      res.on('close', () => {
        if (serverInterval) clearInterval(serverInterval);
        serverCloseResolve();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Falha ao obter porta local do servidor HTTP de teste.');
    }
    const localUpstreamUrl = `http://127.0.0.1:${addr.port}/remote_control.php`;

    const prevSecret2 = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'test-remote-control-http-close-secret-1234567890';
    try {
      const signedRemotePath = buildSignedProxyPath(REMOTE_CONTROL_URL);
      const resHttp = await handleProxyStreamRequest(
        new Request(`https://hikari.example${signedRemotePath}`, {
          method: 'GET',
          headers: { Range: 'bytes=4096-' },
        }),
        {
          fetchWithRedirects: async (_url, init) => {
            const response = await origFetch(localUpstreamUrl, {
              headers: init?.headers,
              signal: init?.signal,
            });
            return { finalUrl: REMOTE_CONTROL_URL, response };
          },
        }
      );
      expect(resHttp.status).toBe(206);
      const reader = resHttp.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel('seek');

      const closedInTime = await Promise.race([
        serverClosed.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
      expect(closedInTime).toBe(true);
    } finally {
      if (serverInterval) clearInterval(serverInterval);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevSecret2 === undefined) {
        delete process.env.SESSION_SECRET;
      } else {
        process.env.SESSION_SECRET = prevSecret2;
      }
    }
  });

  it('15. remove completamente o painel e estados exclusivos de Diagnóstico da fonte preservando métricas e logs compartilhados', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );

    expect(playerSource).not.toContain('Diagnóstico da fonte');
    expect(playerSource).not.toContain('rcDiag');
    expect(playerSource).not.toContain('remote-control-diagnostics');
    expect(playerSource).not.toContain('Iniciar coleta');
    expect(playerSource).not.toContain('Parar coleta');
    expect(playerSource).not.toContain('Copiar relatório');
    expect(playerSource).not.toContain('setInterval');

    // Preserva logs, métricas compartilhadas, buffer e seek
    expect(playerSource).toContain('emitRemoteControlVideoDiagnostic');
    expect(playerSource).toContain('emitDiagnostic');
    expect(playerSource).toContain('[Hikari Player MP4 Diagnostic]');
    expect(playerSource).toContain('data-buffer-segment="true"');
    expect(playerSource).toContain('const performSeek = useCallback(');
  });

  it('16. preserva query string opaca byte a byte (%2F, %2B, +, ordem, duplicados e fragmento)', () => {
    const rawOpaqueUrl =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=a%2Bb+c&lr=0&cv2=def%2f456&file=%2Fvideos%2F1086&tag=one&tag=two+three&cv4=jkl%2B012#t=10';

    expect(preserveRawUrlQuery(`  ${rawOpaqueUrl}  `)).toBe(rawOpaqueUrl);

    const check = validateHttpUrl(`  ${rawOpaqueUrl}  `);
    expect(check.valid).toBe(true);
    expect(check.normalizedUrl).toBe(rawOpaqueUrl);

    const normalized = normalizeVideoSource(rawOpaqueUrl, 1);
    expect(normalized).not.toBeNull();
    expect(normalized?.rawUrl).toBe(rawOpaqueUrl);
    expect(normalized?.resolvedUrl).toBe(rawOpaqueUrl);
    expect(normalized?.kind).toBe('mp4');
    expect(normalized?.provider).toBe('remote_control');

    // Extração bruta sem decodificar %2F/%2B nem converter '+' em espaço
    expect(extractRawQueryParam(rawOpaqueUrl, 'file')).toBe('%2Fvideos%2F1086');
    expect(extractRawQueryParam(rawOpaqueUrl, 'cv')).toBe('a%2Bb+c');
    expect(extractRawQueryParam(rawOpaqueUrl, 'cv2')).toBe('def%2f456');
    expect(extractRawQueryParam(rawOpaqueUrl, 'cv4')).toBe('jkl%2B012');
    expect(extractRawQueryParam(rawOpaqueUrl, 'tag')).toBe('two+three');
    expect(extractRawQueryParam(rawOpaqueUrl, 'cv3')).toBeNull();

    // Preserva interrogação final vazia
    expect(validateHttpUrl('https://cdn.example.com/video.mp4?').normalizedUrl).toBe(
      'https://cdn.example.com/video.mp4?'
    );
  });

  it('17. reconhece remote_control.php mesmo sem extensão .mp4/.m4v e exige file, time, cv2 e cv4 no gate pré-reprodução', () => {
    const noExtValid =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=abc123&lr=0&cv2=def456&file=%2Fvideos%2F1086&cv4=jkl012';
    expect(isRemoteControlEndpointUrl(noExtValid)).toBe(true);
    expect(isRemoteControlMp4Url(noExtValid)).toBe(true);
    expect(detectSourceKind(noExtValid)).toBe('mp4');

    // Válida sem cv3 e sem .mp4
    const okResult = validateRemoteControlUrl(noExtValid);
    expect(okResult).toEqual({
      applies: true,
      valid: true,
      missingParams: [],
      reason: null,
    });

    // Faltando cv4 (caso real truncado)
    const missingCv4 =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=abc123&lr=0&cv2=def456&file=%2Fvideos%2F1086';
    expect(isRemoteControlMp4Url(missingCv4)).toBe(true);
    const cv4Result = validateRemoteControlUrl(missingCv4);
    expect(cv4Result.applies).toBe(true);
    expect(cv4Result.valid).toBe(false);
    expect(cv4Result.missingParams).toEqual(['cv4']);
    expect(cv4Result.reason).toContain('cv4');

    // Faltando file (caso "connected.")
    const missingFile =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv2=def456&cv4=jkl012';
    expect(isRemoteControlEndpointUrl(missingFile)).toBe(true);
    expect(validateRemoteControlUrl(missingFile)).toMatchObject({
      applies: true,
      valid: false,
      missingParams: ['file'],
    });

    // Faltando time e cv2
    const missingTimeAndCv2 =
      'https://a72.filevideo1.com/remote_control.php?file=%2Fvideos%2F1086&cv4=jkl012';
    expect(validateRemoteControlUrl(missingTimeAndCv2)).toMatchObject({
      applies: true,
      valid: false,
      missingParams: ['time', 'cv2'],
    });

    // Parâmetro obrigatório vazio ou sobrescrito por duplicata vazia
    const emptyCv4 = `${noExtValid}&cv4=`;
    expect(validateRemoteControlUrl(emptyCv4)).toMatchObject({
      applies: true,
      valid: false,
      missingParams: ['cv4'],
    });

    // Fontes que não são remote_control.php não são afetadas pelo gate
    expect(
      validateRemoteControlUrl('https://cdn.example.com/videos/ep01.mp4?token=abc')
    ).toEqual({
      applies: false,
      valid: true,
      missingParams: [],
      reason: null,
    });
    expect(
      validateRemoteControlUrl('https://cdn.example.com/hls/master.m3u8?exp=123&sig=xyz')
    ).toEqual({
      applies: false,
      valid: true,
      missingParams: [],
      reason: null,
    });

    // Admin/db.ts rejeita URL remote_control.php incompleta na ingestão com mensagem específica
    expect(() =>
      sanitizeEpisodeInput({
        anime_name: 'Anime Teste',
        episode_number: '01',
        title: 'Episódio 01',
        poster_url: 'https://images.example.test/poster.jpg',
        video_url: missingCv4,
      })
    ).toThrow(/cv4 ausente/i);

    expect(() =>
      sanitizeEpisodeInput({
        anime_name: 'Anime Teste',
        episode_number: '01',
        title: 'Episódio 01',
        poster_url: 'https://images.example.test/poster.jpg',
        video_url: missingFile,
      })
    ).toThrow(/file ausente/i);

    const completeShortSignedUrl =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=a%2Bb+c&lr=0&cv2=def456&file=%2Fvideos%2F1086&tag=1&tag=2+3&cv4=0123456789abcdef0123456789abcdef';
    expect(completeShortSignedUrl.length).toBeLessThan(200);
    const sanitized = sanitizeEpisodeInput({
      anime_name: 'Anime Teste',
      episode_number: '01',
      title: 'Episódio 01',
      poster_url: 'https://images.example.test/poster.jpg',
      video_url: completeShortSignedUrl,
    });
    expect(sanitized.video_url).toBe(completeShortSignedUrl);

    // EpisodePlayer aplica o gate antes de setResolvedRuntime/tocar no <video> e usa triggerFailover
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    const prepareIdx = playerSource.indexOf('async function prepareActiveSource(');
    const gateIdx = playerSource.indexOf(
      'const remoteControlCheck = validateRemoteControlUrl(source.playUrl);',
      prepareIdx
    );
    const firstSetRuntimeIdx = playerSource.indexOf('setResolvedRuntime({', prepareIdx);
    expect(prepareIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeGreaterThan(prepareIdx);
    expect(gateIdx).toBeLessThan(firstSetRuntimeIdx);
    const gateBlock = playerSource.slice(gateIdx, firstSetRuntimeIdx);
    expect(gateBlock).toContain('setResolvedRuntime(null);');
    expect(gateBlock).toContain('triggerFailover(');
  });

  it('18. classifica respostas KVS remote_control.php por corpo e headers sem inventar errno nem tratar todo 403 como anti-hotlink', () => {
    expect(
      classifyKvsRemoteControlResponse({
        status: 200,
        bodySnippet: 'connected.',
        kvsErrno: null,
        location: null,
        contentType: 'application/octet-stream',
        contentLength: '10',
      }).code
    ).toBe('url_sem_file');

    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: 'Access denied (errno 3)',
        kvsErrno: null,
        location: null,
        contentType: 'text/plain',
        contentLength: '23',
      }).code
    ).toBe('expirado');

    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: 'Forbidden',
        kvsErrno: '4',
        location: null,
        contentType: 'text/plain',
        contentLength: '9',
      }).code
    ).toBe('assinatura_cv2');

    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: 'Access denied (errno 5)',
        kvsErrno: '5',
        location: null,
        contentType: 'text/plain',
        contentLength: '23',
      }).code
    ).toBe('referer');

    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: 'Access denied (errno 6)',
        kvsErrno: null,
        location: null,
        contentType: 'text/plain',
        contentLength: '23',
      }).code
    ).toBe('assinatura_cv4');

    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: '',
        kvsErrno: null,
        location: 'https://cdn.example.com/anti-hotlink.jpg',
        contentType: 'text/html',
        contentLength: '0',
      }).code
    ).toBe('anti_hotlink');

    expect(
      classifyKvsRemoteControlResponse({
        status: 404,
        bodySnippet: 'Not Found',
        kvsErrno: null,
        location: null,
        contentType: 'text/plain',
        contentLength: '9',
      }).code
    ).toBe('no_errado_ou_arquivo_ausente');

    // HTTP 200 sem CORS continua "ok" para video/mp4 e application/octet-stream
    expect(
      classifyKvsRemoteControlResponse({
        status: 200,
        bodySnippet: '(binário: video/mp4, 120B capturados)',
        kvsErrno: null,
        location: null,
        contentType: 'video/mp4',
        contentLength: '1048576',
      }).code
    ).toBe('ok');
    expect(
      classifyKvsRemoteControlResponse({
        status: 200,
        bodySnippet: '(binário: application/octet-stream, 120B capturados)',
        kvsErrno: null,
        location: null,
        contentType: 'application/octet-stream',
        contentLength: '1048576',
      }).code
    ).toBe('ok');

    // 403 genérico sem KVS-Errno, errno no corpo ou stub anti-hotlink -> inconclusivo
    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: 'Forbidden',
        kvsErrno: null,
        location: null,
        contentType: 'text/plain',
        contentLength: '9',
      }).code
    ).toBe('inconclusivo');
  });

  it('19. executa action=version, action=time (relógio do CDN), mascara hashes e respeita regra de Referer com cv3 ausente/presente', async () => {
    const rawNoCv3 =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=hash1&lr=0&cv2=hash2&file=%2Fvideos%2F1086&cv4=hash4';
    const long403Body = `Access denied (errno 6) ${'x'.repeat(200)}`;
    const calls: Array<{ url: string; referer: string | null }> = [];
    const embedFetchImpl = vi.fn(async () => {
      throw new Error('não deve chamar /api/embed para remote_control.php');
    });

    const report = await diagnoseVideoSource(
      { slot: 1, url: rawNoCv3, sourceReferer: 'https://origin.example.com/' },
      {
        embedFetchImpl,
        fetchWithRedirects: async (url, init) => {
          const ref = (init?.headers as Record<string, string> | undefined)?.['Referer'] ?? null;
          calls.push({ url, referer: ref });
          if (url.endsWith('?action=version')) {
            return {
              finalUrl: url,
              response: new Response('5.3.0', {
                status: 200,
                headers: { 'Content-Type': 'text/plain', 'Content-Length': '5' },
              }),
            };
          }
          if (url.endsWith('?action=time')) {
            return {
              finalUrl: url,
              response: new Response('1766016000', {
                status: 200,
                headers: { 'Content-Type': 'text/plain', 'Content-Length': '10' },
              }),
            };
          }
          return {
            finalUrl: url,
            response: new Response(long403Body, {
              status: 403,
              headers: {
                'Content-Type': 'text/plain',
                'Content-Length': String(long403Body.length),
                'KVS-Errno': '6',
              },
            }),
          };
        },
      }
    );

    expect(embedFetchImpl).not.toHaveBeenCalled();
    // URL enviada mantém hashes e %2F exatamente iguais
    expect(calls[0].url).toBe(rawNoCv3);
    expect(calls[1].url).toBe(rawNoCv3);
    // cv3 ausente: não envia nem varia Referer
    expect(calls.every((c) => c.referer === null)).toBe(true);

    // Relatório oculta hashes e assinaturas
    expect(report.url).toBe(redactDiagnosticUrl(rawNoCv3));
    expect(report.url).not.toContain('hash1');
    expect(report.url).not.toContain('hash2');
    expect(report.url).not.toContain('hash4');
    expect(report.url).toContain('cv2=[REDACTED]');
    expect(report.url).toContain('cv4=[REDACTED]');
    expect(report.url).toContain('file=%2Fvideos%2F1086');

    expect(report.remoteControlDiagnostic).toBeDefined();
    const rc = report.remoteControlDiagnostic!;
    expect(rc.classification).toBe('assinatura_cv4');
    expect(rc.hasCv3).toBe(false);
    expect(rc.refererStrategy).toBe('absent_no_variation');
    expect(rc.versionCheck.matchesExpected).toBe(true);
    expect(rc.clock).toMatchObject({
      status: 'ok',
      cdnEpochSeconds: 1766016000,
      urlTimeSeconds: 1766000000,
      diffSeconds: 16000,
    });
    expect(rc.requests).toHaveLength(4);
    expect(rc.requests[0].bodySnippet?.length).toBe(120);
    expect(rc.requests[0].kvsErrno).toBe('6');
    expect(rc.requests[0].contentType).toBe('text/plain');
    expect(rc.requests[0].contentLength).toBe(String(long403Body.length));
    expect(report.verdictReason).toContain('[assinatura_cv4]');

    // Com cv3 presente: usa host de origem do mapa, nunca o próprio CDN
    const rawWithCv3 = `${rawNoCv3}&cv3=hash3`;
    const cv3Refs: Array<string | null> = [];
    const cv3Report = await diagnoseVideoSource(
      { slot: 1, url: rawWithCv3, sourceReferer: 'https://a72.filevideo1.com/' },
      {
        fetchWithRedirects: async (url, init) => {
          const ref = (init?.headers as Record<string, string> | undefined)?.['Referer'] ?? null;
          cv3Refs.push(ref);
          if (url.endsWith('?action=time')) {
            return {
              finalUrl: url,
              response: new Response('not-an-epoch', { status: 200 }),
            };
          }
          if (url.endsWith('?action=version')) {
            return {
              finalUrl: url,
              response: new Response('5.3.0', { status: 200 }),
            };
          }
          return {
            finalUrl: url,
            response: new Response('Forbidden', {
              status: 403,
              headers: { 'Content-Type': 'text/plain', 'Content-Length': '9' },
            }),
          };
        },
      }
    );
    // Nunca usa o próprio domínio CDN como Referer
    expect(cv3Refs.every((r) => r === null)).toBe(true);
    expect(cv3Report.verdict).toBe('inconclusivo');
    expect(cv3Report.verdictLabel).toBe('inconclusivo');
    expect(cv3Report.remoteControlDiagnostic?.refererStrategy).toBe('cv3_no_origin_configured');
    expect(cv3Report.remoteControlDiagnostic?.clock.status).toBe('inconclusivo');
  });

  it('20. aprova HTTP 200 sem ACAO para remote_control.php e usa Referer de origem quando cv3 está presente', async () => {
    const rawWithCv3 =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=h1&lr=0&cv2=h2&file=%2Fvideos%2F1086&cv3=h3&cv4=h4';
    const mediaRefs: Array<string | null> = [];
    const report = await diagnoseVideoSource(
      { slot: 1, url: rawWithCv3, sourceReferer: 'https://player-origin.example.com/' },
      {
        fetchWithRedirects: async (url, init) => {
          const ref = (init?.headers as Record<string, string> | undefined)?.['Referer'] ?? null;
          if (!url.includes('action=')) {
            mediaRefs.push(ref);
          }
          if (url.endsWith('?action=version')) {
            return { finalUrl: url, response: new Response('5.3.0', { status: 200 }) };
          }
          if (url.endsWith('?action=time')) {
            return { finalUrl: url, response: new Response('1766000100', { status: 200 }) };
          }
          if (!ref) {
            return {
              finalUrl: url,
              response: new Response('Access denied (errno 5)', {
                status: 403,
                headers: { 'Content-Type': 'text/plain', 'KVS-Errno': '5' },
              }),
            };
          }
          return {
            finalUrl: url,
            response: new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), {
              status: 200,
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': '5000000',
              },
            }),
          };
        },
      }
    );

    expect(mediaRefs).toEqual([null, 'https://player-origin.example.com/']);
    expect(report.verdict).toBe('direto_ok');
    expect(report.verdictLabel).toBe('direto ok');
    expect(report.remoteControlDiagnostic?.classification).toBe('ok');
    expect(report.remoteControlDiagnostic?.refererStrategy).toBe('cv3_origin_from_map');
    expect(report.remoteControlDiagnostic?.clock.diffSeconds).toBe(100);
  });

  it('21. classifica /remote_control.php sem file como mp4/incompleto, preserva %2F/%2B na ingestão e mapeia vereditos KVS sem marcar HTTP 200 como bloqueado', async () => {
    const noFileUrl = 'https://a72.filevideo1.com/remote_control.php?id=123';
    expect(isRemoteControlEndpointUrl(noFileUrl)).toBe(true);
    expect(detectSourceKind(noFileUrl)).toBe('mp4');
    const normalizedNoFile = normalizeVideoSource(noFileUrl, 1);
    expect(normalizedNoFile).not.toBeNull();
    expect(normalizedNoFile?.kind).toBe('mp4');
    expect(normalizedNoFile?.provider).toBe('remote_control');
    expect(normalizedNoFile?.needsProxy).toBe(false);
    // Autorização de proxy/mídia continua exigindo file não vazio
    expect(isRemoteControlMp4Url(noFileUrl)).toBe(false);
    expect(isAllowedProxyMediaUrl(new URL(noFileUrl))).toBe(false);

    // Fixture literal com %2F e %2B preservada até cv4 (32 hex) sem limite rígido de 200 chars
    const validCv4 = '0123456789abcdef0123456789abcdef';
    const completeFixture = `https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=x%2By+z&lr=0&cv2=ab12&file=%2Fvideos%2F1086&tag=a&tag=b%2Bc&cv4=${validCv4}`;
    expect(validateHttpUrl(completeFixture).normalizedUrl).toBe(completeFixture);
    expect(isCompleteSignedRemoteControlUrl(completeFixture)).toBe(true);
    expect(extractRawQueryParam(completeFixture, 'file')).toBe('%2Fvideos%2F1086');
    expect(extractRawQueryParam(completeFixture, 'cv')).toBe('x%2By+z');
    expect(extractRawQueryParam(completeFixture, 'cv4')).toBe(validCv4);

    // Validação específica de ingestão: file sem %2F e cv4 fora de 32 hex
    const unencodedFile = `https://a72.filevideo1.com/remote_control.php?time=1766000000&cv2=ab12&file=/videos/1086&cv4=${validCv4}`;
    const unencodedCheck = validateSignedRemoteControlUrlForIngestion(unencodedFile);
    expect(unencodedCheck.valid).toBe(false);
    expect(unencodedCheck.reason).toContain('%2F');

    const badCv4 =
      'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv2=ab12&file=%2Fvideos%2F1086&cv4=curto';
    const badCv4Check = validateSignedRemoteControlUrlForIngestion(badCv4);
    expect(badCv4Check.valid).toBe(false);
    expect(badCv4Check.reason).toContain('32 caracteres hexadecimais');

    // Fontes não remote_control.php ficam inalteradas
    for (const other of [
      'https://cdn.example.com/live/master.m3u8?token=abc',
      'https://cdn.example.com/video/ep01.mp4',
      'https://embed.example.com/player/123',
    ]) {
      expect(isCompleteSignedRemoteControlUrl(other)).toBe(false);
      expect(validateSignedRemoteControlUrlForIngestion(other)).toMatchObject({
        applies: false,
        valid: true,
      });
    }

    // Mapeamento de vereditos no diagnoseVideoSource
    const cases: Array<{
      label: string;
      status: number;
      body: string | Uint8Array;
      headers: Record<string, string>;
      expectedVerdict: string;
      expectedLabel: string;
      expectedCode: string;
    }> = [
      {
        label: 'HTTP 200 connected.',
        status: 200,
        body: 'connected.',
        headers: { 'Content-Type': 'text/plain' },
        expectedVerdict: 'incompleto',
        expectedLabel: 'incompleto',
        expectedCode: 'url_sem_file',
      },
      {
        label: 'errno 3',
        status: 403,
        body: 'Access denied (errno 3)',
        headers: { 'Content-Type': 'text/plain', 'KVS-Errno': '3' },
        expectedVerdict: 'expirado',
        expectedLabel: 'expirado',
        expectedCode: 'expirado',
      },
      {
        label: 'errno 6',
        status: 403,
        body: 'Access denied (errno 6)',
        headers: { 'Content-Type': 'text/plain', 'KVS-Errno': '6' },
        expectedVerdict: 'incompleto',
        expectedLabel: 'incompleto',
        expectedCode: 'assinatura_cv4',
      },
      {
        label: 'errno 4',
        status: 403,
        body: 'Access denied (errno 4)',
        headers: { 'Content-Type': 'text/plain', 'KVS-Errno': '4' },
        expectedVerdict: 'assinatura_invalida',
        expectedLabel: 'assinatura inválida',
        expectedCode: 'assinatura_cv2',
      },
      {
        label: 'errno 5',
        status: 403,
        body: 'Access denied (errno 5)',
        headers: { 'Content-Type': 'text/plain', 'KVS-Errno': '5' },
        expectedVerdict: 'bloqueado_referer',
        expectedLabel: 'bloqueado_referer',
        expectedCode: 'referer',
      },
      {
        label: 'HTTP 403 Location',
        status: 403,
        body: '',
        headers: { 'Content-Type': 'text/html', Location: 'https://cdn.example.com/stub.jpg' },
        expectedVerdict: 'bloqueado_hotlink',
        expectedLabel: 'bloqueado_hotlink',
        expectedCode: 'anti_hotlink',
      },
      {
        label: 'HTTP 404',
        status: 404,
        body: 'Not Found',
        headers: { 'Content-Type': 'text/plain' },
        expectedVerdict: 'nao_encontrado',
        expectedLabel: 'nao_encontrado',
        expectedCode: 'no_errado_ou_arquivo_ausente',
      },
      {
        label: 'HTTP 200 video/mp4 válido',
        status: 200,
        body: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '1024000' },
        expectedVerdict: 'direto_ok',
        expectedLabel: 'direto ok',
        expectedCode: 'ok',
      },
      {
        label: 'HTTP 200 HTML não é mídia nem bloqueado',
        status: 200,
        body: '<!doctype html><html><body>error</body></html>',
        headers: { 'Content-Type': 'application/octet-stream' },
        expectedVerdict: 'inconclusivo',
        expectedLabel: 'inconclusivo',
        expectedCode: 'inconclusivo',
      },
    ];

    for (const tc of cases) {
      const url = tc.expectedCode === 'url_sem_file' ? noFileUrl : completeFixture;
      const r = await diagnoseVideoSource(
        { slot: 1, url },
        {
          fetchWithRedirects: async (reqUrl) => {
            if (reqUrl.endsWith('?action=version')) {
              return { finalUrl: reqUrl, response: new Response('5.3.0', { status: 200 }) };
            }
            if (reqUrl.endsWith('?action=time')) {
              return { finalUrl: reqUrl, response: new Response('1766000010', { status: 200 }) };
            }
            return {
              finalUrl: reqUrl,
              response: new Response(tc.body, {
                status: tc.status,
                headers: tc.headers,
              }),
            };
          },
        }
      );
      expect(r.detectedKind, tc.label).toBe('mp4');
      expect(r.verdict, tc.label).toBe(tc.expectedVerdict);
      expect(r.verdictLabel, tc.label).toBe(tc.expectedLabel);
      expect(r.remoteControlDiagnostic?.classification, tc.label).toBe(tc.expectedCode);
      if (tc.status === 200) {
        expect(r.verdict, `${tc.label} nunca deve ser bloqueado`).not.toBe('bloqueado');
      }
    }

    // Garante que o erro de errno 4 menciona verificação de IP para modo B64
    expect(
      classifyKvsRemoteControlResponse({
        status: 403,
        bodySnippet: 'Access denied (errno 4)',
        kvsErrno: '4',
        location: null,
        contentType: 'text/plain',
        contentLength: '23',
      }).evidence
    ).toMatch(/IP/i);

    // Garante que admin.tsx bloqueia URL incompleta antes de executeAdminEpisodeSave
    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    const saveIdx = adminSource.indexOf('const handleSaveEpisode =');
    const rcCheckIdx = adminSource.indexOf(
      'const primaryRcCheck = validateSignedRemoteControlUrlForIngestion(form.video_url);',
      saveIdx
    );
    const execIdx = adminSource.indexOf('await executeAdminEpisodeSave(', saveIdx);
    expect(saveIdx).toBeGreaterThan(-1);
    expect(rcCheckIdx).toBeGreaterThan(saveIdx);
    expect(rcCheckIdx).toBeLessThan(execIdx);
  });
});

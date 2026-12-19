import { describe, expect, it, vi } from 'vitest';
import {
  classifyHlsError,
  decideHlsErrorAction,
} from '@/lib/hls-playback';
import {
  computePlaybackDiagnosticsSummary,
  mapHlsErrorToDiagnostic,
  sanitizeDiagnosticEvent,
} from '@/lib/playback-diagnostics';
import { buildSignedProxyPath } from '@/lib/proxy-signing';
import { classifySourceDiagnostic, diagnoseVideoSource } from '@/lib/source-diagnostics';
import {
  classifyProxyNetworkFailure,
  classifyProxyResourceType,
  handleProxyStreamRequest,
  isWafBlockedResponse,
} from '@/lib/stream-proxy';
import {
  createWorkerProxySignature,
  handleWorkerProxyRequest,
  type WorkerEnv,
} from '../worker/src/index';

const TEST_SECRET = 'hikari-anidrive-diag-test-secret-2026';
process.env.PLAYER_SESSION_SECRET = TEST_SECRET;

const WORKER_ENV: WorkerEnv = {
  PLAYER_SESSION_SECRET: TEST_SECRET,
};

const ANIDRIVE_TEST_URL =
  'https://static.anidrive.click/hls/hyouken-no-majutsushi-ga-sekai-wo-suberu-ii-dublado/08/048202cbca2cb60d640133a8a2a1ce39-720-5dbb7d58aa633009bfd2affd1b86ffaea832394522f2cd279ced76a439a22878.m3u8';

const ANIDRIVE_SIGNED_URL = `${ANIDRIVE_TEST_URL}?token=super-secret-token-123&sig=deadbeef`;

const CF_ATTENTION_HTML = `<!DOCTYPE html>
<html lang="en-US">
<head><title>Attention Required! | Cloudflare</title></head>
<body><h1>Sorry, you have been blocked</h1></body>
</html>`;

describe('Diagnóstico e classificação de erros HLS / AniDrive', () => {
  it('1. diferencia manifest/level parsing de decode e nunca aciona recoverMediaError()', () => {
    const manifestParse = classifyHlsError({
      type: 'networkError',
      details: 'manifestParsingError',
      httpCode: 200,
      url: ANIDRIVE_SIGNED_URL,
      provider: 'anidrive',
    });
    expect(manifestParse.category).toBe('manifest_parse_error');
    expect(manifestParse.errorCode).toBe('manifest_parse_error');
    expect(manifestParse.resource).toBe('manifest');
    expect(manifestParse.provider).toBe('anidrive');
    expect(manifestParse.url).toBe(ANIDRIVE_TEST_URL);
    expect(manifestParse.url).not.toContain('token=');
    expect(manifestParse.url).not.toContain('sig=');

    const manifestParseAction = decideHlsErrorAction({
      source: null,
      strategy: 'proxy',
      alreadyAttemptedDirect: false,
      networkRetriesUsed: 0,
      mediaRecoveriesUsed: 0,
      diagnostic: manifestParse,
    });
    expect(manifestParseAction.action).toBe('failover');
    expect(manifestParseAction.action).not.toBe('recover_media');

    const manifestCodecs = classifyHlsError({
      type: 'networkError',
      details: 'manifestIncompatibleCodecsError',
      httpCode: 200,
      url: ANIDRIVE_TEST_URL,
    });
    expect(manifestCodecs.category).toBe('manifest_parse_error');
    expect(manifestCodecs.errorCode).toBe('manifest_parse_error');

    const levelParse = classifyHlsError({
      type: 'networkError',
      details: 'levelParsingError',
      httpCode: 200,
      url: ANIDRIVE_TEST_URL,
    });
    expect(levelParse.category).toBe('level_parse_error');
    expect(levelParse.errorCode).toBe('level_parse_error');
    expect(levelParse.resource).toBe('level');

    const levelParseAction = decideHlsErrorAction({
      source: null,
      strategy: 'proxy',
      alreadyAttemptedDirect: false,
      networkRetriesUsed: 0,
      mediaRecoveriesUsed: 0,
      diagnostic: levelParse,
    });
    expect(levelParseAction.action).toBe('failover');
    expect(levelParseAction.action).not.toBe('recover_media');

    const levelEmpty = classifyHlsError({
      type: 'networkError',
      details: 'levelEmptyError',
      httpCode: 200,
      url: ANIDRIVE_TEST_URL,
    });
    expect(levelEmpty.category).toBe('level_parse_error');
    expect(levelEmpty.errorCode).toBe('level_parse_error');

    // Erros reais de decodificação de mídia continuam como decode / recover_media
    const fragDecode = classifyHlsError({
      type: 'mediaError',
      details: 'fragParsingError',
      httpCode: 0,
      url: 'https://static.anidrive.click/hls/ep/720/seg-1.ts',
    });
    expect(fragDecode.category).toBe('decode');
    expect(fragDecode.errorCode).toBe('decode_error');
    expect(
      decideHlsErrorAction({
        source: null,
        strategy: 'proxy',
        alreadyAttemptedDirect: false,
        networkRetriesUsed: 0,
        mediaRecoveriesUsed: 0,
        diagnostic: fragDecode,
      }).action
    ).toBe('recover_media');
  });

  it('2. diferencia manifest_load_error, level_load_error, key_load_error, segment_load_error e network_error', () => {
    const manifestLoad = classifyHlsError({
      type: 'networkError',
      details: 'manifestLoadError',
      httpCode: 0,
      url: ANIDRIVE_TEST_URL,
    });
    expect(manifestLoad.category).toBe('manifest_load_error');
    expect(manifestLoad.errorCode).toBe('manifest_load_error');
    expect(manifestLoad.resource).toBe('manifest');

    const levelLoad = classifyHlsError({
      type: 'networkError',
      details: 'levelLoadError',
      httpCode: 0,
      url: 'https://static.anidrive.click/hls/ep/720/index.m3u8',
    });
    expect(levelLoad.category).toBe('level_load_error');
    expect(levelLoad.errorCode).toBe('level_load_error');
    expect(levelLoad.resource).toBe('level');

    const keyLoad = classifyHlsError({
      type: 'networkError',
      details: 'keyLoadError',
      httpCode: 0,
      url: 'https://static.anidrive.click/hls/ep/keys/enc.key',
    });
    expect(keyLoad.category).toBe('key_load_error');
    expect(keyLoad.errorCode).toBe('key_load_error');
    expect(keyLoad.resource).toBe('key');

    const segLoad = classifyHlsError({
      type: 'networkError',
      details: 'fragLoadError',
      httpCode: 0,
      url: 'https://static.anidrive.click/hls/ep/720/seg-01.ts',
    });
    expect(segLoad.category).toBe('segment_load_error');
    expect(segLoad.errorCode).toBe('segment_load_error');
    expect(segLoad.resource).toBe('segment');

    const genericNet = classifyHlsError({
      type: 'networkError',
      details: 'unknownNetworkDetail',
      httpCode: 0,
    });
    expect(genericNet.category).toBe('network');
    expect(genericNet.errorCode).toBe('network_error');
  });

  it('3. separa HTTP 403 comum de bloqueio WAF (JSON body e headers cf-mitigated / x-hikari-proxy-error) sem retry nem recoverMediaError', () => {
    const plain403 = classifyHlsError({
      type: 'networkError',
      details: 'manifestLoadError',
      httpCode: 403,
      url: `http://localhost${buildSignedProxyPath(ANIDRIVE_SIGNED_URL)}`,
    });
    expect(plain403.category).toBe('auth_forbidden');
    expect(plain403.errorCode).toBe('http_403');
    expect(plain403.wafBlocked).toBe(false);
    expect(plain403.proxyStatus).toBe(403);
    expect(plain403.userMessage).toBe('Fonte indisponível por restrição de acesso.');

    const wafByBody = classifyHlsError({
      type: 'networkError',
      details: 'manifestLoadError',
      httpCode: 403,
      url: `http://localhost${buildSignedProxyPath(ANIDRIVE_SIGNED_URL)}`,
      responseText: JSON.stringify({ error: 'waf_blocked', upstreamStatus: 403 }),
      responseHeaders: {
        'cf-ray': 'a6c70e79cda6da59-LAX',
        'x-hikari-resource': 'manifest',
        'x-hikari-provider': 'anidrive',
      },
    });
    expect(wafByBody.category).toBe('waf_blocked');
    expect(wafByBody.errorCode).toBe('waf_blocked');
    expect(wafByBody.wafBlocked).toBe(true);
    expect(wafByBody.upstreamStatus).toBe(403);
    expect(wafByBody.proxyStatus).toBe(403);
    expect(wafByBody.cfRay).toBe('a6c70e79cda6da59-LAX');
    expect(wafByBody.resource).toBe('manifest');
    expect(wafByBody.provider).toBe('anidrive');
    expect(wafByBody.url).not.toContain('token=');
    expect(wafByBody.url).not.toContain('sig=');

    const wafByHeader = classifyHlsError({
      type: 'networkError',
      details: 'manifestLoadError',
      httpCode: 403,
      url: ANIDRIVE_TEST_URL,
      responseHeaders: {
        'cf-mitigated': 'challenge',
        'cf-ray': 'abc123-GRU',
      },
    });
    expect(wafByHeader.category).toBe('waf_blocked');
    expect(wafByHeader.errorCode).toBe('waf_blocked');
    expect(wafByHeader.wafBlocked).toBe(true);
    expect(wafByHeader.cfMitigated).toBe('challenge');
    expect(wafByHeader.cfRay).toBe('abc123-GRU');

    const wafAction = decideHlsErrorAction({
      source: null,
      strategy: 'proxy',
      alreadyAttemptedDirect: false,
      networkRetriesUsed: 0,
      mediaRecoveriesUsed: 0,
      diagnostic: wafByBody,
    });
    expect(wafAction.action).toBe('failover');
    expect(wafAction.action).not.toBe('retry_load');
    expect(wafAction.action).not.toBe('recover_media');
  });

  it('4. mapHlsErrorToDiagnostic e computePlaybackDiagnosticsSummary preservam códigos distintos', () => {
    const cases: Array<{
      input: Parameters<typeof classifyHlsError>[0];
      expectedType: string;
      expectedCode: string;
      expectedResource: string | null;
    }> = [
      {
        input: { type: 'networkError', details: 'manifestLoadError', httpCode: 0 },
        expectedType: 'manifest_load_error',
        expectedCode: 'manifest_load_error',
        expectedResource: 'manifest',
      },
      {
        input: { type: 'networkError', details: 'manifestParsingError', httpCode: 200 },
        expectedType: 'manifest_parse_error',
        expectedCode: 'manifest_parse_error',
        expectedResource: 'manifest',
      },
      {
        input: { type: 'networkError', details: 'levelLoadError', httpCode: 0 },
        expectedType: 'level_load_error',
        expectedCode: 'level_load_error',
        expectedResource: 'level',
      },
      {
        input: { type: 'networkError', details: 'levelParsingError', httpCode: 200 },
        expectedType: 'level_parse_error',
        expectedCode: 'level_parse_error',
        expectedResource: 'level',
      },
      {
        input: { type: 'networkError', details: 'keyLoadError', httpCode: 0 },
        expectedType: 'key_load_error',
        expectedCode: 'key_load_error',
        expectedResource: 'key',
      },
      {
        input: { type: 'networkError', details: 'fragLoadError', httpCode: 0 },
        expectedType: 'segment_load_error',
        expectedCode: 'segment_load_error',
        expectedResource: 'segment',
      },
      {
        input: { type: 'networkError', details: 'otherNet', httpCode: 0 },
        expectedType: 'network_error',
        expectedCode: 'network_error',
        expectedResource: null,
      },
      {
        input: { type: 'networkError', details: 'manifestLoadError', httpCode: 403 },
        expectedType: 'http_error',
        expectedCode: 'http_403',
        expectedResource: 'manifest',
      },
      {
        input: {
          type: 'networkError',
          details: 'manifestLoadError',
          httpCode: 403,
          responseText: JSON.stringify({ error: 'waf_blocked', upstreamStatus: 403 }),
        },
        expectedType: 'waf_blocked',
        expectedCode: 'waf_blocked',
        expectedResource: 'manifest',
      },
    ];

    const sanitizedEvents = cases.map((c, idx) => {
      const diag = classifyHlsError(c.input);
      const mapped = mapHlsErrorToDiagnostic(c.input, diag);
      expect(mapped.type).toBe(c.expectedType);
      expect(mapped.errorCode).toBe(c.expectedCode);
      expect(mapped.hlsResource).toBe(c.expectedResource);

      const sanitized = sanitizeDiagnosticEvent({
        type: mapped.type,
        timestamp: 1_795_000_000_000 + idx,
        sessionId: 'sess_anidrive_01',
        slot: 1,
        sourceCategory: 'proxy',
        deliveryMode: 'proxy',
        httpStatus: mapped.httpStatus,
        errorCode: mapped.errorCode,
        hlsResource: mapped.hlsResource,
      });
      expect(sanitized).not.toBeNull();
      return sanitized!;
    });

    const summary = computePlaybackDiagnosticsSummary(sanitizedEvents);
    expect(summary.manifestLoadErrors).toBe(6); // manifest/level load/parse + http_403/waf_blocked no recurso manifest
    expect(summary.segmentLoadErrors).toBe(2); // key load + segment load
    expect(summary.networkErrors).toBe(1);
    expect(summary.httpErrorsByCode[403]).toBe(2); // http_403 + waf_blocked
  });

  it('5. proxies Node e Worker expõem headers seguros de diagnóstico WAF/CF e não registram tokens/URLs assinadas', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nodeRes = await handleProxyStreamRequest(
        new Request(`http://localhost${buildSignedProxyPath(ANIDRIVE_SIGNED_URL)}`),
        {
          fetchWithRedirects: vi.fn(async (url: string) => ({
            finalUrl: url,
            response: new Response('Blocked', {
              status: 403,
              headers: {
                'content-type': 'text/html; charset=UTF-8',
                'cf-ray': 'a6c70e79cda6da59-LAX',
                'cf-mitigated': 'challenge',
              },
            }),
          })),
        }
      );

      expect(nodeRes.status).toBe(403);
      expect(nodeRes.headers.get('x-hikari-proxy-error')).toBe('waf_blocked');
      expect(nodeRes.headers.get('x-hikari-upstream-status')).toBe('403');
      expect(nodeRes.headers.get('x-hikari-resource')).toBe('manifest');
      expect(nodeRes.headers.get('x-hikari-provider')).toBe('anidrive');
      expect(nodeRes.headers.get('cf-ray')).toBe('a6c70e79cda6da59-LAX');
      expect(nodeRes.headers.get('cf-mitigated')).toBe('challenge');
      expect(nodeRes.headers.get('access-control-expose-headers')).toContain('CF-Ray');
      expect(nodeRes.headers.get('access-control-expose-headers')).toContain('CF-Mitigated');
      expect(await nodeRes.json()).toEqual({ error: 'waf_blocked', upstreamStatus: 403 });

      const exp = 2_000_000_000;
      const sig = await createWorkerProxySignature(ANIDRIVE_SIGNED_URL, exp, TEST_SECRET);
      const workerRes = await handleWorkerProxyRequest(
        new Request(
          `https://hikari-media-proxy.workers.dev/api/proxy/stream?url=${encodeURIComponent(ANIDRIVE_SIGNED_URL)}&exp=${exp}&sig=${sig}`
        ),
        WORKER_ENV,
        undefined,
        {
          fetcher: vi.fn(async () =>
            new Response(CF_ATTENTION_HTML, {
              status: 403,
              headers: {
                'content-type': 'text/html; charset=UTF-8',
                'cf-ray': 'worker-ray-123-LAX',
                'cf-mitigated': 'challenge',
              },
            })
          ),
          edgeCache: null,
          nowSeconds: () => 1_795_000_000,
        }
      );

      expect(workerRes.status).toBe(403);
      expect(workerRes.headers.get('x-hikari-proxy-error')).toBe('waf_blocked');
      expect(workerRes.headers.get('x-hikari-upstream-status')).toBe('403');
      expect(workerRes.headers.get('x-hikari-resource')).toBe('manifest');
      expect(workerRes.headers.get('x-hikari-provider')).toBe('anidrive');
      expect(workerRes.headers.get('cf-ray')).toBe('worker-ray-123-LAX');
      expect(workerRes.headers.get('cf-mitigated')).toBe('challenge');
      expect(await workerRes.json()).toEqual({ error: 'waf_blocked', upstreamStatus: 403 });

      const allLogged = JSON.stringify(warnSpy.mock.calls);
      expect(allLogged).not.toContain('super-secret-token-123');
      expect(allLogged).not.toContain('deadbeef');
      expect(allLogged).not.toContain(sig);
      expect(allLogged).not.toContain(ANIDRIVE_TEST_URL);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('6. classifica recursos HLS e falhas de rede (timeout, DNS, conexão) corretamente', () => {
    expect(classifyProxyResourceType(new URL(ANIDRIVE_TEST_URL), 0)).toBe('manifest');
    expect(classifyProxyResourceType(new URL(ANIDRIVE_TEST_URL), 1)).toBe('level');
    expect(classifyProxyResourceType(new URL('https://static.anidrive.click/hls/ep/enc.key'), 1)).toBe('key');
    expect(classifyProxyResourceType(new URL('https://static.anidrive.click/hls/ep/seg-1.ts'), 1)).toBe('segment');

    const timeoutErr = Object.assign(new Error('Request timed out'), { name: 'AbortError' });
    const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND static.anidrive.click'), { code: 'ENOTFOUND' });
    const connErr = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const otherErr = new Error('unexpected socket error');

    expect(classifyProxyNetworkFailure(timeoutErr)).toBe('timeout');
    expect(classifyProxyNetworkFailure(dnsErr)).toBe('dns_error');
    expect(classifyProxyNetworkFailure(connErr)).toBe('connection_error');
    expect(classifyProxyNetworkFailure(otherErr)).toBe('network_error');

    expect(
      isWafBlockedResponse(new Headers({ 'cf-mitigated': 'challenge' }), 'short body')
    ).toBe(true);
    expect(isWafBlockedResponse(new Headers(), CF_ATTENTION_HTML)).toBe(true);
    expect(isWafBlockedResponse(new Headers(), 'plain forbidden')).toBe(false);
  });

  it('7. source-diagnostics identifica HTTP 403 WAF Cloudflare (body ou cf-mitigated)', async () => {
    const report = await diagnoseVideoSource(
      { slot: 1, url: ANIDRIVE_TEST_URL, kind: 'hls' },
      {
        fetchWithRedirects: vi.fn(async (url: string) => ({
          finalUrl: url,
          response: new Response(CF_ATTENTION_HTML, {
            status: 403,
            headers: {
              'content-type': 'text/html; charset=UTF-8',
              'cf-ray': 'a6c70e79cda6da59-LAX',
            },
          }),
        })),
      }
    );

    expect(report.verdict).toBe('bloqueado');
    expect(report.verdictReason).toContain('Bloqueio WAF Cloudflare (HTTP 403)');

    const plainClassification = classifySourceDiagnostic(
      'hls',
      {
        status: 403,
        ok: false,
        accessControlAllowOrigin: null,
        hasAcao: false,
        firstLine: null,
        contentType: 'text/plain',
        sentReferer: null,
        error: null,
      },
      {
        status: 403,
        ok: false,
        accessControlAllowOrigin: null,
        hasAcao: false,
        firstLine: null,
        contentType: 'text/plain',
        sentReferer: ANIDRIVE_TEST_URL,
        error: null,
      },
      'https://static.anidrive.click',
      undefined,
      false
    );
    expect(plainClassification.verdict).toBe('bloqueado');
    expect(plainClassification.verdictReason).not.toContain('WAF Cloudflare');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inspectPresignedUrlExpiry,
  parseSanitizedXmlOriginError,
  preflightMuxSourceUrl,
} from '../src/lib/mux-source-url';
import { startMuxMirrorServer } from '../src/lib/server-fns';
import { downloadToFile, executeMuxMirrorJob } from '../scripts/mux-mirror-runner';

const R2_BASE_URL = 'https://173fe263eae04670ecfcebf237fd6480.r2.cloudflarestorage.com/zful/590094.mp4';
const R2_SIGNED_URL = `${R2_BASE_URL}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=SECRETKEY%2F20261203%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261203T235000Z&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=deadbeefsecret999`;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_r2_test_'));
  tempDirs.push(dir);
  return dir;
}

function makeMp4Box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function buildValidMp4Bytes(): Buffer {
  const ftyp = makeMp4Box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'ascii'));
  const moov = makeMp4Box('moov', Buffer.from('mvhd_r2_valid_metadata', 'ascii'));
  const mdat = makeMp4Box('mdat', Buffer.alloc(128, 0x22));
  return Buffer.concat([ftyp, moov, mdat]);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mux Mirror — URLs Temporárias do Cloudflare R2 (Download, XML HTTP 400, Expiração e Retry)', () => {
  it('1. URL R2 válida com MP4: preflight aprova com Range GET e download conclui integralmente', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'r2_valid.mp4');
    const validMp4 = buildValidMp4Bytes();

    const preflightFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect((init?.headers as Record<string, string>)?.Range).toBe('bytes=0-511');
      return new Response(new Uint8Array(validMp4), {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes 0-${validMp4.length - 1}/${validMp4.length}`,
          'Content-Length': String(validMp4.length),
        },
      });
    });

    const preflightRes = await preflightMuxSourceUrl(R2_SIGNED_URL, {
      fetchFn: preflightFetch as unknown as typeof fetch,
      nowMs: Date.UTC(2026, 11, 3, 23, 55, 0),
    });
    expect(preflightRes.ok).toBe(true);
    expect(preflightRes.sanitizedUrl).toBe(R2_BASE_URL);
    expect(preflightRes.totalBytes).toBe(validMp4.length);

    const downloadFetch = vi.fn(
      async () =>
        new Response(new Uint8Array(validMp4), {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(validMp4.length),
          },
        })
    );

    const meta = await downloadToFile(R2_BASE_URL, destPath, {
      fetchFn: downloadFetch as unknown as typeof fetch,
      requireAllowedMediaHost: true,
    });
    expect(meta.bytesWritten).toBe(validMp4.length);
    expect(meta.httpStatus).toBe(200);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.readFileSync(destPath).equals(validMp4)).toBe(true);
  });

  it('2. URL R2 expirada: erro identificado e mensagem compreensível pedindo nova URL (sem expor assinatura)', async () => {
    const expiredUrl = `${R2_BASE_URL}?X-Amz-Date=20261203T200000Z&X-Amz-Expires=60&X-Amz-Signature=SECRET_SIG_123`;
    const expiryCheck = inspectPresignedUrlExpiry(expiredUrl, Date.UTC(2026, 11, 3, 21, 0, 0));
    expect(expiryCheck.hasExpiryParams).toBe(true);
    expect(expiryCheck.expired).toBe(true);

    const preflightExpired = await preflightMuxSourceUrl(expiredUrl, {
      fetchFn: vi.fn() as unknown as typeof fetch,
      nowMs: Date.UTC(2026, 11, 3, 21, 0, 0),
    });
    expect(preflightExpired.ok).toBe(false);
    expect(preflightExpired.stage).toBe('r2_url_expired');
    expect(preflightExpired.error).toMatch(/expirada/i);
    expect(preflightExpired.error).toMatch(/nova URL/i);
    expect(preflightExpired.error).not.toContain('SECRET_SIG_123');

    // Também identifica expiração quando a origem R2 retorna XML <Code>AccessDenied</Code> + "Request has expired"
    const dir = makeTempDir();
    const destPath = path.join(dir, 'expired_xml.mp4');
    const expiredXml =
      '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>';

    const fetchXmlExpired = vi.fn(
      async () =>
        new Response(expiredXml, {
          status: 403,
          headers: {
            'Content-Type': 'application/xml',
            'Content-Length': String(Buffer.byteLength(expiredXml)),
          },
        })
    );

    await expect(
      downloadToFile(`${R2_BASE_URL}?X-Amz-Signature=SECRET_SIG_456`, destPath, {
        fetchFn: fetchXmlExpired as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain('r2_url_expired');
      expect(err.message).toMatch(/expirada/i);
      expect(err.message).toMatch(/nova URL/i);
      expect(err.message).toContain('AccessDenied');
      expect(err.message).not.toContain('SECRET_SIG_456');
      return true;
    });
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('3. HTTP 400 com XML (expectedBytes: 113): não trata como MP4, não presume expiração e sanitiza XML', async () => {
    const xml400 =
      '<Error><Code>InvalidArgument</Code><Message>Missing signing param key X-Amz-Signature=TOPSECRET</Message></Error>';
    expect(Buffer.byteLength(xml400)).toBe(113);

    const parsedXml = parseSanitizedXmlOriginError(xml400);
    expect(parsedXml.isXml).toBe(true);
    expect(parsedXml.code).toBe('InvalidArgument');
    expect(parsedXml.isExpired).toBe(false);
    expect(parsedXml.message).not.toContain('TOPSECRET');

    const fetch400Xml = vi.fn(
      async () =>
        new Response(xml400, {
          status: 400,
          headers: {
            'Content-Type': 'application/xml',
            'Content-Length': String(Buffer.byteLength(xml400)),
          },
        })
    );

    // No preflight (envio do formulário): rejeita imediatamente antes de enfileirar no GitHub Actions
    const createJobSpy = vi.fn();
    const triggerSpy = vi.fn();
    const startRes = await startMuxMirrorServer(
      {
        episodeId1: 'ep_1',
        episodeId2: 'ep_2',
        sourceUrl1: R2_BASE_URL,
        sourceUrl2: R2_BASE_URL,
      },
      {
        preflightUrl: (u) =>
          preflightMuxSourceUrl(u, { fetchFn: fetch400Xml as unknown as typeof fetch }),
        createJob: createJobSpy as any,
        triggerWorkflow: triggerSpy as any,
      }
    );

    expect(startRes.ok).toBe(false);
    if (!startRes.ok) {
      expect(startRes.error).toContain('HTTP 400');
      expect(startRes.error).toContain('InvalidArgument');
      expect(startRes.error).not.toContain('TOPSECRET');
      expect(startRes.error).not.toMatch(/expirada na origem/i);
    }
    expect(createJobSpy).not.toHaveBeenCalled();
    expect(triggerSpy).not.toHaveBeenCalled();

    // No runner (downloadToFile): rejeita HTTP 400 + application/xml sem criar arquivo MP4
    const dir = makeTempDir();
    const destPath = path.join(dir, 'http400_xml.mp4');
    await expect(
      downloadToFile(R2_BASE_URL, destPath, {
        fetchFn: fetch400Xml as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain('http_status_xml');
      expect(err.message).toContain('httpStatus=400');
      expect(err.message).toContain('contentType=application/xml');
      expect(err.message).toContain('expectedBytes=113');
      expect(err.message).toContain('InvalidArgument');
      expect(err.message).not.toContain('TOPSECRET');
      return true;
    });
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('4. Download incompleto: aborta e nunca envia arquivo truncado ao Mux', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'incomplete.mp4');
    const partialMp4 = buildValidMp4Bytes().subarray(0, 48);

    const fetchIncomplete = vi.fn(
      async () =>
        new Response(new Uint8Array(partialMp4), {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(partialMp4.length + 2048),
          },
        })
    );

    const probeSpy = vi.fn();
    const concatSpy = vi.fn();
    const createUploadSpy = vi.fn();
    const uploadResumableSpy = vi.fn();
    const commitSpy = vi.fn();

    const sqlMock = vi.fn(async () => [{ id: 'job_incomplete' }]);

    await expect(
      executeMuxMirrorJob({
        sql: sqlMock,
        job: {
          id: 'job_incomplete',
          episode_id_1: 'ep_1',
          episode_id_2: 'ep_2',
          source_url_1: R2_BASE_URL,
          source_url_2: R2_BASE_URL,
        },
        leaseToken: 'lease_1',
        tmpDir: dir,
        downloadFn: (u, p, o) =>
          downloadToFile(u, p, { ...o, fetchFn: fetchIncomplete as unknown as typeof fetch }),
        probeFn: probeSpy as any,
        concatFn: concatSpy as any,
        createDirectUploadFn: createUploadSpy as any,
        uploadResumableFn: uploadResumableSpy as any,
        commitCompletionFn: commitSpy as any,
        pollIntervalMs: 1,
      })
    ).rejects.toThrow(/Download incompleto\/truncado/i);

    expect(fs.existsSync(destPath)).toBe(false);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(concatSpy).not.toHaveBeenCalled();
    expect(createUploadSpy).not.toHaveBeenCalled();
    expect(uploadResumableSpy).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();
  });

  it('5. Upload confirmado: gera e grava links HLS independentes da URL temporária do R2', async () => {
    const dir = makeTempDir();
    const validMp4 = buildValidMp4Bytes();
    const persistedQueries: string[] = [];

    const sqlMock = vi.fn(async (strings: TemplateStringsArray) => {
      persistedQueries.push(strings.join(' ').replace(/\s+/g, ' ').trim());
      return [{ id: 'job_ok' }];
    });

    const downloadCalls: string[] = [];
    const downloadFn = vi.fn(async (sourceUrl: string, destPath: string) => {
      downloadCalls.push(sourceUrl);
      fs.writeFileSync(destPath, validMp4);
      return {
        sanitizedUrl: R2_BASE_URL,
        httpStatus: 200,
        contentType: 'video/mp4',
        expectedBytes: validMp4.length,
        bytesWritten: validMp4.length,
      };
    });

    const probeFn = vi.fn(async (filePath: string) => {
      if (filePath.endsWith('combined.mp4')) {
        return {
          duration: 240,
          formatDuration: 240,
          videoDuration: 240,
          audioDuration: 240,
          startTime: 0,
          videoStartTime: 0,
          audioStartTime: 0,
          videoCodec: 'h264',
          audioCodec: 'aac',
          hasAudio: true,
          width: 1280,
          height: 720,
          fps: 24,
          rFrameRate: '24/1',
          avgFrameRate: '24/1',
          timeBase: '1/24000',
          nbFrames: 5760,
          pixFmt: 'yuv420p',
          profile: 'High',
          sampleAspectRatio: '1:1',
          sampleRate: 48000,
          channels: 2,
        };
      }
      return {
        duration: 120,
        formatDuration: 120,
        videoDuration: 120,
        audioDuration: 120,
        startTime: 0,
        videoStartTime: 0,
        audioStartTime: 0,
        videoCodec: 'h264',
        audioCodec: 'aac',
        hasAudio: true,
        width: 1280,
        height: 720,
        fps: 24,
        rFrameRate: '24/1',
        avgFrameRate: '24/1',
        timeBase: '1/24000',
        nbFrames: 2880,
        pixFmt: 'yuv420p',
        profile: 'High',
        sampleAspectRatio: '1:1',
        sampleRate: 48000,
        channels: 2,
      };
    });

    const concatFn = vi.fn(async (_f1: string, _f2: string, outPath: string) => {
      fs.writeFileSync(outPath, validMp4);
      return { mode: 'normalized_transcode' as const };
    });

    const playbackId = 'PlayMuxR2Indep123';
    const result = await executeMuxMirrorJob({
      sql: sqlMock,
      job: {
        id: 'job_ok',
        episode_id_1: 'ep_a',
        episode_id_2: 'ep_b',
        source_url_1: R2_SIGNED_URL,
        source_url_2: `${R2_BASE_URL}?X-Amz-Signature=second`,
      },
      leaseToken: 'lease_ok',
      tmpDir: dir,
      downloadFn: downloadFn as any,
      probeFn: probeFn as any,
      concatFn: concatFn as any,
      createDirectUploadFn: vi.fn(async () => ({
        ok: true,
        uploadId: 'upl_r2_1',
        uploadUrl: 'https://storage.googleapis.com/mux-uploads/upl_r2_1',
      })),
      uploadResumableFn: vi.fn(async () => ({
        totalSize: validMp4.length,
        confirmedOffset: validMp4.length,
        alreadyCompleted: false,
      })),
      checkUploadStatusFn: vi.fn(async () => ({
        ok: true,
        status: 'asset_created',
        assetId: 'asset_r2_1',
      })),
      checkAssetStatusFn: vi.fn(async () => ({
        ok: true,
        status: 'ready',
        assetId: 'asset_r2_1',
        playbackId,
        duration: 240,
      })),
      commitCompletionFn: vi.fn(async () => ({
        hls1: `https://stream.mux.com/${playbackId}.m3u8?asset_start_time=0&asset_end_time=120`,
        hls2: `https://stream.mux.com/${playbackId}.m3u8?asset_start_time=120&asset_end_time=240`,
        intervals: {
          duration1: 120,
          duration2: 120,
          totalDuration: 240,
          episode1Start: 0,
          episode1End: 120,
          episode2Start: 120,
          episode2End: 240,
        },
      })),
      pollIntervalMs: 1,
    });

    expect(downloadCalls).toHaveLength(2);
    expect(result.skippedDownload).toBe(false);
    expect(result.hls1).toBe(`https://stream.mux.com/${playbackId}.m3u8?asset_start_time=0&asset_end_time=120`);
    expect(result.hls2).toBe(`https://stream.mux.com/${playbackId}.m3u8?asset_start_time=120&asset_end_time=240`);
    expect(result.hls1).not.toContain('r2.cloudflarestorage.com');
    expect(result.hls2).not.toContain('r2.cloudflarestorage.com');
    expect(persistedQueries.some((q) => q.includes('video_1_duration ='))).toBe(true);
  });

  it('6. Retry: não cria asset duplicado e não re-baixa URL R2 expirada quando já existe asset válido', async () => {
    const dir = makeTempDir();
    const expiredUrl = `${R2_BASE_URL}?X-Amz-Date=20261201T000000Z&X-Amz-Expires=60&X-Amz-Signature=EXPIRED`;

    const downloadSpy = vi.fn();
    const concatSpy = vi.fn();
    const createDirectUploadSpy = vi.fn();
    const uploadResumableSpy = vi.fn();
    const checkAssetStatusSpy = vi.fn(async () => ({
      ok: true,
      status: 'ready',
      assetId: 'asset_existing_99',
      playbackId: 'PlayExisting99',
      duration: 300,
    }));

    const sqlMock = vi.fn(async () => [{ id: 'job_retry_existing' }]);

    const res = await executeMuxMirrorJob({
      sql: sqlMock,
      job: {
        id: 'job_retry_existing',
        episode_id_1: 'ep_1',
        episode_id_2: 'ep_2',
        source_url_1: expiredUrl,
        source_url_2: expiredUrl,
        mux_asset_id: 'asset_existing_99',
        video_1_duration: '150',
        video_2_duration: '150',
      },
      leaseToken: 'lease_retry',
      tmpDir: dir,
      downloadFn: downloadSpy as any,
      concatFn: concatSpy as any,
      createDirectUploadFn: createDirectUploadSpy as any,
      uploadResumableFn: uploadResumableSpy as any,
      checkAssetStatusFn: checkAssetStatusSpy,
      commitCompletionFn: vi.fn(async () => ({
        hls1: 'https://stream.mux.com/PlayExisting99.m3u8?asset_start_time=0&asset_end_time=150',
        hls2: 'https://stream.mux.com/PlayExisting99.m3u8?asset_start_time=150&asset_end_time=300',
        intervals: {
          duration1: 150,
          duration2: 150,
          totalDuration: 300,
          episode1Start: 0,
          episode1End: 150,
          episode2Start: 150,
          episode2End: 300,
        },
      })),
      pollIntervalMs: 1,
    });

    expect(res.skippedDownload).toBe(true);
    expect(res.muxAssetId).toBe('asset_existing_99');
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(concatSpy).not.toHaveBeenCalled();
    expect(createDirectUploadSpy).not.toHaveBeenCalled();
    expect(uploadResumableSpy).not.toHaveBeenCalled();
    expect(checkAssetStatusSpy).toHaveBeenCalledWith('asset_existing_99');
  });
});

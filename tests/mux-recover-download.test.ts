import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as muxModule from '../src/lib/mux';
import { recoverExistingMuxAssetMirror } from '../src/lib/mux';
import {
  downloadToFile,
  inspectDownloadedMediaFile,
  probeVideo,
} from '../scripts/mux-mirror-runner';

const OBSERVED_PLAYBACK_ID = 'qDfZAocSVbsHxEoE02BYablCvRiVWXmbWKoNre111Dpg';
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_recover_dl_test_'));
  tempDirs.push(dir);
  return dir;
}

function makeMp4Box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function buildValidMp4Bytes(options?: { includeMoov?: boolean; truncatedMdat?: boolean }): Buffer {
  const includeMoov = options?.includeMoov ?? true;
  const ftyp = makeMp4Box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'ascii'));
  const mdatBody = Buffer.alloc(64, 0x11);
  let mdat = makeMp4Box('mdat', mdatBody);
  if (options?.truncatedMdat) {
    // Declara box maior do que o conteúdo gravado no disco (download truncado)
    mdat.writeUInt32BE(8 + 2048, 0);
  }
  if (!includeMoov) {
    return Buffer.concat([ftyp, mdat]);
  }
  const moov = makeMp4Box('moov', Buffer.from('mvhd_fake_metadata_block', 'ascii'));
  return Buffer.concat([ftyp, moov, mdat]);
}

function createTxMock() {
  const executedStatements: string[] = [];
  const transactionSpy = vi.fn(async (buildQueries: (tx: any) => any[]) => {
    const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      executedStatements.push(q);
      return Promise.resolve([{ id: String(values[0] ?? 'row') }]);
    };
    const queries = buildQueries(tx);
    return Promise.all(queries);
  });

  return {
    sql: { transaction: transactionSpy },
    transactionSpy,
    executedStatements,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mux Recovery & Hardened Download / FFprobe Diagnostics (16 casos obrigatórios)', () => {
  it('1. duração já presente no Neon (job / mux_asset_episodes / histórico / player_episodes) recupera sem baixar fontes originais', async () => {
    const { sql, transactionSpy } = createTxMock();
    const probeSpy = vi.fn(async () => 10);

    // Caso 1A: job já possui video_1_duration e video_2_duration no Neon + fallback de localização por mux_assets
    const sqlFromJob = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_playback_id')) {
          return [];
        }
        if (q.includes('FROM public.mux_assets')) {
          return [{ mux_asset_id: 'asset_neon_1' }];
        }
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_asset_id')) {
          return [
            {
              id: 'job_neon_durations',
              status: 'ready',
              episode_id_1: 'ep_1',
              episode_id_2: 'ep_2',
              source_url_1: 'https://cdn.example.com/broken_1.mp4',
              source_url_2: 'https://cdn.example.com/broken_2.mp4',
              worker_lease_token: null,
              video_1_duration: '10.033',
              video_2_duration: '10.034',
              mux_asset_id: 'asset_neon_1',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        return [];
      }),
      { transaction: sql.transaction }
    );

    const resJob = await recoverExistingMuxAssetMirror({
      sql: sqlFromJob,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_neon_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(resJob.ok).toBe(true);
    expect(resJob.durationSource).toBe('neon_job_durations');
    expect(resJob.avoidedSourceDownload).toBe(true);
    expect(resJob.hls1).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=10.033`
    );
    expect(resJob.hls2).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=10.033&asset_end_time=20.067`
    );
    expect(probeSpy).not.toHaveBeenCalled();

    // Caso 1B: job sem durações, mas mux_asset_episodes possui intervalos válidos no Neon
    const sqlFromClips = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_playback_id')) {
          return [
            {
              id: 'job_neon_clips',
              status: 'ready',
              episode_id_1: 'ep_1',
              episode_id_2: 'ep_2',
              source_url_1: 'https://cdn.example.com/ep1.mp4',
              source_url_2: 'https://cdn.example.com/ep2.mp4',
              worker_lease_token: null,
              video_1_duration: null,
              video_2_duration: null,
              mux_asset_id: 'asset_neon_clips',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        if (q.includes('FROM public.mux_asset_episodes')) {
          return [
            { player_episode_id: 'ep_1', clip_start_seconds: '0', clip_end_seconds: '10.033' },
            { player_episode_id: 'ep_2', clip_start_seconds: '10.033', clip_end_seconds: '20.067' },
          ];
        }
        return [];
      }),
      { transaction: sql.transaction }
    );

    const resClips = await recoverExistingMuxAssetMirror({
      sql: sqlFromClips,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_neon_clips',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(resClips.ok).toBe(true);
    expect(resClips.durationSource).toBe('neon_asset_episodes');
    expect(resClips.avoidedSourceDownload).toBe(true);
    expect(probeSpy).not.toHaveBeenCalled();

    // Caso 1C: outro job histórico no Neon possui as durações válidas para o mesmo par/asset
    const sqlFromHistory = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_playback_id')) {
          return [
            {
              id: 'job_current',
              status: 'ready',
              episode_id_1: 'ep_1',
              episode_id_2: 'ep_2',
              source_url_1: 'https://cdn.example.com/ep1.mp4',
              source_url_2: 'https://cdn.example.com/ep2.mp4',
              worker_lease_token: null,
              video_1_duration: null,
              video_2_duration: null,
              mux_asset_id: 'asset_hist_1',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE id <>')) {
          return [{ id: 'job_prev', video_1_duration: '10.033', video_2_duration: '10.034' }];
        }
        return [];
      }),
      { transaction: sql.transaction }
    );

    const resHistory = await recoverExistingMuxAssetMirror({
      sql: sqlFromHistory,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_hist_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(resHistory.ok).toBe(true);
    expect(resHistory.durationSource).toBe('neon_historical_job');
    expect(resHistory.avoidedSourceDownload).toBe(true);
    expect(probeSpy).not.toHaveBeenCalled();

    // Caso 1D: player_episodes já possui os dois links contíguos no Neon
    const sqlFromEpisodes = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_playback_id')) {
          return [
            {
              id: 'job_ep_urls',
              status: 'ready',
              episode_id_1: 'ep_1',
              episode_id_2: 'ep_2',
              source_url_1: 'https://cdn.example.com/ep1.mp4',
              source_url_2: 'https://cdn.example.com/ep2.mp4',
              worker_lease_token: null,
              video_1_duration: null,
              video_2_duration: null,
              mux_asset_id: 'asset_ep_urls',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        if (q.includes('FROM public.player_episodes')) {
          return [
            {
              id: 'ep_1',
              video_url: `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=10.033`,
            },
            {
              id: 'ep_2',
              video_url: `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=10.033&asset_end_time=20.067`,
            },
          ];
        }
        return [];
      }),
      { transaction: sql.transaction }
    );

    const resEpisodes = await recoverExistingMuxAssetMirror({
      sql: sqlFromEpisodes,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_ep_urls',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(resEpisodes.ok).toBe(true);
    expect(resEpisodes.durationSource).toBe('neon_player_episodes');
    expect(resEpisodes.avoidedSourceDownload).toBe(true);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('2. ausência de durações no Neon faz fallback para probe das fontes originais (apenas para duração faltante)', async () => {
    const { sql } = createTxMock();
    const sqlReader = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_playback_id')) {
          return [
            {
              id: 'job_partial_missing',
              status: 'ready',
              episode_id_1: 'ep_1',
              episode_id_2: 'ep_2',
              source_url_1: 'https://cdn.example.com/ep1.mp4',
              source_url_2: 'https://cdn.example.com/ep2.mp4',
              worker_lease_token: null,
              video_1_duration: '10.033',
              video_2_duration: null,
              mux_asset_id: 'asset_partial_1',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        return [];
      }),
      { transaction: sql.transaction }
    );

    const probeSpy = vi.fn(async () => 10.034);
    const res = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_partial_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(res.ok).toBe(true);
    expect(res.durationSource).toBe('source_probe');
    expect(res.avoidedSourceDownload).toBe(false);
    // Só ep2 precisava de probe porque video_1_duration já existia no Neon
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(probeSpy).toHaveBeenCalledWith('https://cdn.example.com/ep2.mp4');
    expect(res.hls1).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=10.033`
    );
    expect(res.hls2).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=10.033&asset_end_time=20.067`
    );
  });

  it('3. HTTP 403 no download da origem é detectado, sanitizado e nunca enviado ao ffprobe', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'v1.mp4');
    const fetchMock = vi.fn(
      async () =>
        new Response('Forbidden', {
          status: 403,
          headers: { 'Content-Type': 'text/plain', 'Content-Length': '9' },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/private/ep1.mp4?token=SECRET_TOKEN', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toMatch(/httpStatus=403/);
      expect(err.message).toMatch(/http_status/);
      expect(err.message).not.toContain('SECRET_TOKEN');
      return true;
    });
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('4. HTTP 404 no download da origem falha explicitamente com status e etapa', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'v1.mp4');
    const fetchMock = vi.fn(
      async () =>
        new Response('Not Found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain' },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/missing.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/HTTP 404|httpStatus=404/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('5. Content-Type text/html é rejeitado antes de gravar arquivo ou executar ffprobe', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'html_response.mp4');
    const fetchMock = vi.fn(
      async () =>
        new Response('<!DOCTYPE html><html><body>Cloudflare Check</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/ep1.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/Content-Type incompatível com vídeo \(text\/html\)/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('6. resposta JSON de erro salva como .mp4 é rejeitada no download e bloqueada antes do ffprobe', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'json_error.mp4');
    const jsonError = Buffer.from('{"error":"expired_signed_url","status":403}');

    const fetchMock = vi.fn(
      async () =>
        new Response(jsonError, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(jsonError.length),
          },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/ep1.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/JSON de erro salva como vídeo/i);
    expect(fs.existsSync(destPath)).toBe(false);

    // Se um arquivo JSON já estiver no disco, probeVideo bloqueia antes de invocar ffprobe
    const existingJson = path.join(dir, 'already_on_disk.mp4');
    fs.writeFileSync(existingJson, jsonError);
    const execMock = vi.fn();
    await expect(probeVideo(existingJson, { execFn: execMock })).rejects.toThrow(
      /Arquivo inválido bloqueado antes do ffprobe \(json\)/i
    );
    expect(execMock).not.toHaveBeenCalled();
  });

  it('7. arquivo vazio (0 bytes) é rejeitado tanto no download quanto no probeVideo', async () => {
    const dir = makeTempDir();
    const dlPath = path.join(dir, 'empty.mp4');
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(0), {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/empty.mp4', dlPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/vazio \(0 bytes\)/i);

    const emptyOnDisk = path.join(dir, 'empty_disk.mp4');
    fs.writeFileSync(emptyOnDisk, Buffer.alloc(0));
    await expect(probeVideo(emptyOnDisk)).rejects.toThrow(/vazio \(0 bytes\)/i);
  });

  it('8. arquivo sem assinatura MP4 válida (ftyp ausente) é rejeitado com diagnóstico claro', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'not_mp4.mp4');
    const garbage = Buffer.from('NOT_A_VALID_MP4_CONTAINER_HEADER_1234567890');

    const fetchMock = vi.fn(
      async () =>
        new Response(garbage, {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(garbage.length),
          },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/corrupt.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/Assinatura MP4 "ftyp" ausente/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('9. divergência entre Content-Length e bytes recebidos é detectada e remove arquivo truncado', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'truncated.mp4');
    const partialMp4 = buildValidMp4Bytes({ includeMoov: false, truncatedMdat: true });

    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(partialMp4), {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(partialMp4.length + 5000),
          },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/truncated.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/Download incompleto\/truncado/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('10. download interrompido no meio do stream aborta com erro explícito e limpa arquivo parcial', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'interrupted.mp4');
    const firstChunk = buildValidMp4Bytes({ includeMoov: false }).subarray(0, 20);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(firstChunk));
        setTimeout(() => controller.error(new Error('ECONNRESET: peer reset connection')), 10);
      },
    });

    const fetchMock = vi.fn(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4' },
        })
    );

    await expect(
      downloadToFile('https://cdn.example.com/stream.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/ECONNRESET|stream_pipeline/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('11. erro "moov atom not found" no FFprobe diagnostica causa (truncado vs MP4 sem moov) sem alterar origem', async () => {
    const dir = makeTempDir();
    const truncatedFile = path.join(dir, 'truncated_moov.mp4');
    const truncatedBytes = buildValidMp4Bytes({ includeMoov: false, truncatedMdat: true });
    fs.writeFileSync(truncatedFile, truncatedBytes);

    const execMoovError = vi.fn(async () => {
      const err: any = new Error('Command failed: ffprobe');
      err.code = 1;
      err.stderr = `${truncatedFile}: moov atom not found\nInvalid data found when processing input`;
      throw err;
    });

    await expect(
      probeVideo(truncatedFile, {
        execFn: execMoovError,
        downloadMeta: {
          sanitizedUrl: 'https://cdn.example.com/v1.mp4',
          httpStatus: 200,
          contentType: 'video/mp4',
          expectedBytes: truncatedBytes.length + 1024,
        },
      })
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toMatch(/Diagnóstico moov: falha de transporte \/ download truncado/i);
      expect(err.message).toContain(`expectedBytes=${truncatedBytes.length + 1024}`);
      expect(err.message).toContain(`receivedBytes=${truncatedBytes.length}`);
      return true;
    });

    // MP4 íntegro na estrutura dos boxes, porém sem box moov na origem
    const noMoovFile = path.join(dir, 'source_no_moov.mp4');
    const noMoovBytes = buildValidMp4Bytes({ includeMoov: false, truncatedMdat: false });
    fs.writeFileSync(noMoovFile, noMoovBytes);

    const inspection = inspectDownloadedMediaFile(noMoovFile);
    expect(inspection.hasFtyp).toBe(true);
    expect(inspection.hasMoov).toBe(false);
    expect(inspection.truncatedBox).toBe(false);

    await expect(
      probeVideo(noMoovFile, {
        execFn: execMoovError,
        downloadMeta: {
          sanitizedUrl: 'https://cdn.example.com/v1.mp4',
          httpStatus: 200,
          contentType: 'video/mp4',
          expectedBytes: noMoovBytes.length,
        },
      })
    ).rejects.toThrow(/Diagnóstico moov: arquivo MP4 da origem sem átomo moov acessível/i);
  });

  it('12. arquivo MP4 válido com ftyp + moov é baixado e inspecionado corretamente pelo FFprobe', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'valid.mp4');
    const validMp4 = buildValidMp4Bytes({ includeMoov: true });

    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(validMp4), {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(validMp4.length),
          },
        })
    );

    const dlMeta = await downloadToFile('https://cdn.example.com/valid.mp4?sig=abc', destPath, {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(dlMeta.bytesWritten).toBe(validMp4.length);
    expect(dlMeta.sanitizedUrl).toBe('https://cdn.example.com/valid.mp4');

    const inspection = inspectDownloadedMediaFile(destPath);
    expect(inspection.kind).toBe('mp4_ftyp');
    expect(inspection.hasFtyp).toBe(true);
    expect(inspection.hasMoov).toBe(true);
    expect(inspection.truncatedBox).toBe(false);

    const execValid = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: { duration: '10.033' },
        streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '30/1' }],
      }),
      stderr: '',
    }));

    const probe = await probeVideo(destPath, { execFn: execValid, downloadMeta: dlMeta });
    expect(probe.duration).toBe(10.033);
  });

  it('13. soma incompatível com a duração real do asset Mux aborta recuperação sem gravar no Neon', async () => {
    const { sql, transactionSpy } = createTxMock();
    const sqlReader = Object.assign(
      vi.fn(async () => [
        {
          id: 'job_mismatch',
          status: 'ready',
          episode_id_1: 'ep_1',
          episode_id_2: 'ep_2',
          source_url_1: 'https://cdn.example.com/ep1.mp4',
          source_url_2: 'https://cdn.example.com/ep2.mp4',
          worker_lease_token: null,
          video_1_duration: '10',
          video_2_duration: '10',
          mux_asset_id: 'asset_mismatch',
          mux_playback_id: OBSERVED_PLAYBACK_ID,
        },
      ]),
      { transaction: sql.transaction }
    );

    const res = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: false,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_mismatch',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 45, // diverge muito de 10+10=20s
      }),
    });

    expect(res.ok).toBe(false);
    expect(res.persisted).toBe(false);
    expect(res.error).toMatch(/diverge da soma esperada/i);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('14. execução em dry-run não realiza escritas no banco', async () => {
    const { sql, transactionSpy } = createTxMock();
    const sqlReader = Object.assign(
      vi.fn(async () => [
        {
          id: 'job_dry_run',
          status: 'ready',
          episode_id_1: 'ep_1',
          episode_id_2: 'ep_2',
          source_url_1: 'https://cdn.example.com/ep1.mp4',
          source_url_2: 'https://cdn.example.com/ep2.mp4',
          worker_lease_token: null,
          video_1_duration: '10.033',
          video_2_duration: '10.034',
          mux_asset_id: 'asset_dry_1',
          mux_playback_id: OBSERVED_PLAYBACK_ID,
        },
      ]),
      { transaction: sql.transaction }
    );

    const res = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_dry_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
    });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.persisted).toBe(false);
    expect(res.hls1).not.toBe(res.hls2);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('15. execução com --apply (dryRun=false) persiste atomicamente preservando Playback ID e asset ID', async () => {
    const { sql, transactionSpy, executedStatements } = createTxMock();
    const sqlReader = Object.assign(
      vi.fn(async () => [
        {
          id: 'job_apply_1',
          status: 'ready',
          episode_id_1: 'ep_101',
          episode_id_2: 'ep_102',
          source_url_1: 'https://cdn.example.com/ep101.mp4',
          source_url_2: 'https://cdn.example.com/ep102.mp4',
          worker_lease_token: null,
          video_1_duration: '10.033',
          video_2_duration: '10.034',
          mux_asset_id: 'asset_existing_apply',
          mux_playback_id: OBSERVED_PLAYBACK_ID,
        },
      ]),
      { transaction: sql.transaction }
    );

    const res = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: false,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_existing_apply',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
    });

    expect(res.ok).toBe(true);
    expect(res.persisted).toBe(true);
    expect(res.muxAssetId).toBe('asset_existing_apply');
    expect(res.playbackId).toBe(OBSERVED_PLAYBACK_ID);
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(executedStatements.some((q) => q.startsWith('INSERT INTO public.mux_assets'))).toBe(true);
    expect(executedStatements.filter((q) => q.startsWith('INSERT INTO public.mux_asset_episodes'))).toHaveLength(2);
    expect(executedStatements.filter((q) => q.startsWith('UPDATE public.player_episodes'))).toHaveLength(2);
    expect(executedStatements.some((q) => q.startsWith('UPDATE public.mux_mirror_jobs'))).toBe(true);
  });

  it('16. garantia de que a recuperação nunca cria upload nem envia novo vídeo para o Mux', async () => {
    const createUploadSpy = vi.spyOn(muxModule, 'createMuxDirectUpload');
    const resumableUploadSpy = vi.spyOn(muxModule, 'uploadToMuxResumable');
    const { sql } = createTxMock();

    const sqlReader = Object.assign(
      vi.fn(async () => [
        {
          id: 'job_no_upload',
          status: 'ready',
          episode_id_1: 'ep_1',
          episode_id_2: 'ep_2',
          source_url_1: 'https://cdn.example.com/ep1.mp4',
          source_url_2: 'https://cdn.example.com/ep2.mp4',
          worker_lease_token: 'lease_keep_1',
          video_1_duration: '10.033',
          video_2_duration: '10.034',
          mux_asset_id: 'asset_keep_1',
          mux_playback_id: OBSERVED_PLAYBACK_ID,
        },
      ]),
      { transaction: sql.transaction }
    );

    const applyRes = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: false,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_keep_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
    });

    expect(applyRes.ok).toBe(true);
    expect(createUploadSpy).not.toHaveBeenCalled();
    expect(resumableUploadSpy).not.toHaveBeenCalled();

    // Confirma também no código do script CLI que não há chamada a createMuxDirectUpload/uploadToMuxResumable
    const cliSource = fs.readFileSync(path.join(process.cwd(), 'scripts/recover-mux-asset.ts'), 'utf8');
    expect(cliSource).not.toMatch(/createMuxDirectUpload|uploadToMuxResumable|concatVideos/);
  });
});

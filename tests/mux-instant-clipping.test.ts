import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMuxHlsUrl,
  buildValidatedMuxMirrorClips,
  commitMuxMirrorCompletion,
  computeMuxEpisodeClipIntervals,
  validateConcatenatedDuration,
} from '../src/lib/mux';
import { downloadToFile, probeVideo } from '../scripts/mux-mirror-runner';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_clipping_test_'));
  tempDirs.push(dir);
  return dir;
}

function makeNonEmptyTempFile(dir: string, name = 'sample.mp4', size = 1024): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, Buffer.alloc(size, 1));
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mux Mirror — Download, FFprobe, Concatenação e Instant Clipping', () => {
  it('1. downloadToFile aguarda efetivamente o evento "finish" antes de retornar', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'video1.mp4');
    const payload = Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('ftypisom\x00\x00\x02\x00isomiso2', 'ascii'),
      Buffer.from('FAKE_MP4_PAYLOAD_1234567890'),
    ]);
    let finishEmitted = false;

    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(payload));
        controller.close();
      },
    });

    const fetchMock = vi.fn(async () => {
      return new Response(webStream, {
        status: 200,
        headers: { 'Content-Length': String(payload.length) },
      });
    });

    const result = await downloadToFile('https://cdn.example.com/ep1.mp4', destPath, {
      fetchFn: fetchMock as unknown as typeof fetch,
      createWriteStream: (target) => {
        const chunks: Buffer[] = [];
        const slowWritable = new Writable({
          write(chunk, _enc, cb) {
            chunks.push(Buffer.from(chunk));
            cb();
          },
          final(cb) {
            setTimeout(() => {
              fs.writeFileSync(target, Buffer.concat(chunks));
              finishEmitted = true;
              cb();
            }, 35);
          },
        });
        return slowWritable;
      },
    });

    expect(finishEmitted).toBe(true);
    expect(result.bytesWritten).toBe(payload.length);
    expect(fs.readFileSync(destPath).equals(payload)).toBe(true);
  });

  it('2. falha no stream HTTP interrompe a gravação e remove arquivo parcial', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'broken.mp4');

    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from('partial-bytes')));
        setTimeout(() => {
          controller.error(new Error('Conexão encerrada abruptamente no meio do stream'));
        }, 10);
      },
    });

    const fetchMock = vi.fn(async () => new Response(failingStream, { status: 200 }));

    await expect(
      downloadToFile('https://cdn.example.com/broken.mp4', destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/Conexão encerrada abruptamente/);

    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('3. arquivo vazio (0 bytes) é rejeitado no download e no probeVideo', async () => {
    const dir = makeTempDir();
    const emptyDownloadPath = path.join(dir, 'empty-download.mp4');

    const emptyWebStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    const fetchMock = vi.fn(async () => new Response(emptyWebStream, { status: 200 }));

    await expect(
      downloadToFile('https://cdn.example.com/empty.mp4', emptyDownloadPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow(/vazio \(0 bytes\)/i);

    const zeroByteFile = path.join(dir, 'zero.mp4');
    fs.writeFileSync(zeroByteFile, Buffer.alloc(0));
    await expect(probeVideo(zeroByteFile)).rejects.toThrow(/vazio \(0 bytes\)/i);
  });

  it('4. probeVideo retorna duração e metadados válidos quando ffprobe responde corretamente', async () => {
    const dir = makeTempDir();
    const filePath = makeNonEmptyTempFile(dir, 'ep1.mp4');

    const execMock = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: { duration: '600.375' },
        streams: [
          { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '24000/1001' },
          { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000' },
        ],
      }),
      stderr: '',
    }));

    const probe = await probeVideo(filePath, { execFn: execMock });
    expect(probe.duration).toBe(600.375);
    expect(probe.videoCodec).toBe('h264');
    expect(probe.audioCodec).toBe('aac');
    expect(probe.width).toBe(1920);
    expect(probe.height).toBe(1080);
    expect(probe.fps).toBeCloseTo(23.976, 3);
    expect(probe.sampleRate).toBe(48000);
  });

  it('5. FFprobe sem duração (ou com código de erro/stderr) gera erro explícito', async () => {
    const dir = makeTempDir();
    const filePath = makeNonEmptyTempFile(dir, 'no_duration.mp4');

    const execNoDuration = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: {},
        streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }],
      }),
      stderr: '',
    }));

    await expect(probeVideo(filePath, { execFn: execNoDuration })).rejects.toThrow(
      /Não foi possível determinar duração válida/i
    );

    const execFailure = vi.fn(async () => {
      const err: any = new Error('Command failed: ffprobe');
      err.code = 1;
      err.stderr = 'moov atom not found';
      throw err;
    });

    await expect(probeVideo(filePath, { execFn: execFailure })).rejects.toThrow(/moov atom not found/);
  });

  it('6. FFprobe com duração zero gera erro explícito (nunca usa 0 silencioso)', async () => {
    const dir = makeTempDir();
    const filePath = makeNonEmptyTempFile(dir, 'zero_duration.mp4');

    const execZero = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: { duration: '0' },
        streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, duration: '0' }],
      }),
      stderr: '',
    }));

    await expect(probeVideo(filePath, { execFn: execZero })).rejects.toThrow(
      /Não foi possível determinar duração válida/i
    );
  });

  it('7. FFprobe com duração "NaN" ou infinita gera erro explícito', async () => {
    const dir = makeTempDir();
    const filePath = makeNonEmptyTempFile(dir, 'nan_inf.mp4');

    for (const invalidVal of ['NaN', 'Infinity', '-Infinity']) {
      const execInvalid = vi.fn(async () => ({
        stdout: JSON.stringify({
          format: { duration: invalidVal },
          streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }],
        }),
        stderr: '',
      }));

      await expect(probeVideo(filePath, { execFn: execInvalid })).rejects.toThrow(/Duração inválida/i);
    }
  });

  it('8. fallback para duração dos streams de vídeo funciona quando format.duration está ausente ou N/A', async () => {
    const dir = makeTempDir();
    const filePath = makeNonEmptyTempFile(dir, 'stream_fallback.mkv');

    const execStreamDur = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: { duration: 'N/A' },
        streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, duration: '900.25' }],
      }),
      stderr: '',
    }));

    const probe1 = await probeVideo(filePath, { execFn: execStreamDur });
    expect(probe1.duration).toBe(900.25);

    const execTagDur = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: {},
        streams: [
          {
            codec_type: 'video',
            codec_name: 'hevc',
            width: 1920,
            height: 1080,
            tags: { DURATION: '00:10:00.500000000' },
          },
        ],
      }),
      stderr: '',
    }));

    const probe2 = await probeVideo(filePath, { execFn: execTagDur });
    expect(probe2.duration).toBe(600.5);
  });

  it('9. arquivo concatenado aceita variação dentro da tolerância e rejeita divergência significativa', () => {
    const ok = validateConcatenatedDuration(600.4, 900.3, 1500.5);
    expect(ok.expectedTotal).toBe(1500.7);
    expect(ok.diffSeconds).toBeCloseTo(0.2, 3);

    // Divergência grave (ex: episódio 2 truncado / ausente)
    expect(() => validateConcatenatedDuration(600, 900, 610)).toThrow(/Divergência significativa/i);
    expect(() => validateConcatenatedDuration(600, 900, 0)).toThrow(/Duração inválida/i);
  });

  it('10 e 11. episódio 1 começa em 0 e episódio 2 começa exatamente após o episódio 1 (incluindo durações fracionárias)', () => {
    const intervals = computeMuxEpisodeClipIntervals(600.375, 900.125, 1500.5);

    expect(intervals.episode1Start).toBe(0);
    expect(intervals.episode1End).toBe(600.375);
    expect(intervals.episode2Start).toBe(600.375);
    expect(intervals.episode2Start).toBe(intervals.episode1End);
    expect(intervals.episode2End).toBe(1500.5);

    // Precisão decimal sem artefatos binários tipo 0.30000000000000004
    const fractional = computeMuxEpisodeClipIntervals(12.1, 18.2, 30.3);
    expect(fractional.episode1Start).toBe(0);
    expect(fractional.episode1End).toBe(12.1);
    expect(fractional.episode2Start).toBe(12.1);
    expect(fractional.episode2End).toBe(30.3);
  });

  it('12. nenhum intervalo pode ter duração zero ou inválida em buildMuxHlsUrl e computeMuxEpisodeClipIntervals', () => {
    expect(() => buildMuxHlsUrl('pb123', 0, 0)).toThrow();
    expect(() => buildMuxHlsUrl('pb123', 600, 600)).toThrow();
    expect(() => buildMuxHlsUrl('pb123', 600, 599)).toThrow();
    expect(() => buildMuxHlsUrl('pb123', -1, 100)).toThrow();
    expect(() => buildMuxHlsUrl('pb123', Number.NaN, 100)).toThrow();
    expect(() => buildMuxHlsUrl('', 0, 600)).toThrow();

    expect(() => computeMuxEpisodeClipIntervals(0, 900)).toThrow();
    expect(() => computeMuxEpisodeClipIntervals(600, 0)).toThrow();
  });

  it('13. nenhum intervalo pode ultrapassar a duração real do asset além da tolerância', () => {
    expect(() => computeMuxEpisodeClipIntervals(600, 900, 1450)).toThrow(/ultrapassa a duração real do asset/i);
  });

  it('14. links dos dois episódios compartilham o mesmo Playback ID com intervalos diferentes e precisos', () => {
    const built = buildValidatedMuxMirrorClips({
      playbackId: 'A2UBCDasyUFEJnuO02AetWT21WkmdsSHdsRfnoYaXJRo',
      assetStatus: 'ready',
      duration1: 600.25,
      duration2: 900.75,
      combinedDuration: 1501.0,
      assetDuration: 1501.0,
    });

    expect(built.hls1).toBe(
      'https://stream.mux.com/A2UBCDasyUFEJnuO02AetWT21WkmdsSHdsRfnoYaXJRo.m3u8?asset_start_time=0&asset_end_time=600.25'
    );
    expect(built.hls2).toBe(
      'https://stream.mux.com/A2UBCDasyUFEJnuO02AetWT21WkmdsSHdsRfnoYaXJRo.m3u8?asset_start_time=600.25&asset_end_time=1501'
    );
    expect(built.hls1).not.toBe(built.hls2);
  });

  it('15 e 16. falha de validação impede atualização dos dois episódios e não marca o job como concluído', async () => {
    const executedStatements: string[] = [];
    const transactionSpy = vi.fn(async (buildQueries: (tx: any) => any[]) => {
      const tx = (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        executedStatements.push(q);
        return Promise.resolve([{ id: 'row' }]);
      };
      const queries = buildQueries(tx);
      return Promise.all(queries);
    });

    const sqlMock = { transaction: transactionSpy };

    // Caso A: duração zero no episódio 1
    await expect(
      commitMuxMirrorCompletion({
        sql: sqlMock,
        jobId: 'job_1',
        episodeId1: 'ep_1',
        episodeId2: 'ep_2',
        leaseToken: 'lease_1',
        muxAssetId: 'asset_1',
        playbackId: 'pb_valid_1',
        assetStatus: 'ready',
        duration1: 0,
        duration2: 900,
        combinedDuration: 900,
      })
    ).rejects.toThrow();

    // Caso B: asset Mux ainda não está ready
    await expect(
      commitMuxMirrorCompletion({
        sql: sqlMock,
        jobId: 'job_1',
        episodeId1: 'ep_1',
        episodeId2: 'ep_2',
        leaseToken: 'lease_1',
        muxAssetId: 'asset_1',
        playbackId: 'pb_valid_1',
        assetStatus: 'preparing',
        duration1: 600,
        duration2: 900,
        combinedDuration: 1500,
      })
    ).rejects.toThrow(/não está pronto/i);

    // Caso C: playbackId vazio
    await expect(
      commitMuxMirrorCompletion({
        sql: sqlMock,
        jobId: 'job_1',
        episodeId1: 'ep_1',
        episodeId2: 'ep_2',
        leaseToken: 'lease_1',
        muxAssetId: 'asset_1',
        playbackId: '   ',
        assetStatus: 'ready',
        duration1: 600,
        duration2: 900,
        combinedDuration: 1500,
      })
    ).rejects.toThrow(/Playback ID/i);

    // Nenhuma transação executada, nenhum player_episodes atualizado, job não marcado como ready
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(executedStatements).toHaveLength(0);

    // Caso D: tudo válido -> transação única atualiza os dois episódios e conclui job
    const committed = await commitMuxMirrorCompletion({
      sql: sqlMock,
      jobId: 'job_1',
      episodeId1: 'ep_1',
      episodeId2: 'ep_2',
      leaseToken: 'lease_1',
      muxAssetId: 'asset_1',
      playbackId: 'pb_valid_1',
      assetStatus: 'ready',
      duration1: 600.5,
      duration2: 900.25,
      combinedDuration: 1500.75,
      assetDuration: 1500.75,
    });

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(executedStatements.filter((q) => q.startsWith('UPDATE public.player_episodes'))).toHaveLength(2);
    expect(executedStatements.some((q) => q.includes("SET status = 'ready'"))).toBe(true);
    expect(committed.hls1).toContain('asset_start_time=0&asset_end_time=600.5');
    expect(committed.hls2).toContain('asset_start_time=600.5&asset_end_time=1500.75');
  });
});

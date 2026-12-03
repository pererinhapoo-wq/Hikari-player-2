import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMuxHlsUrl,
  buildValidatedMuxMirrorClips,
  commitMuxMirrorCompletion,
  computeMuxEpisodeClipIntervals,
} from '../src/lib/mux';
import {
  VideoProbeResult,
  buildNormalizedConcatArgs,
  canUseSafeStreamCopy,
  concatVideos,
  probeVideo,
  validateConcatenatedOutput,
} from '../scripts/mux-mirror-runner';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_ffmpeg_concat_test_'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function generateSyntheticVideo(opts: {
  outPath: string;
  durationSec: number;
  fps: number;
  width: number;
  height: number;
  sar?: string;
  timeScale?: number;
  audio?: { sampleRate: number; channels: 1 | 2; freq?: number } | null;
  vfrPattern?: boolean;
}) {
  const args: string[] = [
    '-y',
    '-v', 'error',
    '-f', 'lavfi',
    '-i', `testsrc=duration=${opts.durationSec}:size=${opts.width}x${opts.height}:rate=${opts.fps}`,
  ];

  if (opts.audio) {
    args.push(
      '-f', 'lavfi',
      '-i', `sine=frequency=${opts.audio.freq ?? 440}:duration=${opts.durationSec}:sample_rate=${opts.audio.sampleRate}`
    );
  }

  const vFilters: string[] = [];
  if (opts.vfrPattern) {
    // Alterna timestamps para gerar um fluxo VFR real preservando a duração
    vFilters.push("setpts='if(eq(mod(N,2),0),PTS,PTS+0.015/TB)'");
  }
  if (opts.sar) {
    vFilters.push(`setsar=${opts.sar}`);
  }
  if (vFilters.length > 0) {
    args.push('-vf', vFilters.join(','));
  }

  if (opts.vfrPattern) {
    args.push('-vsync', 'vfr');
  }

  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
  if (opts.timeScale) {
    args.push('-video_track_timescale', String(opts.timeScale));
  }

  if (opts.audio) {
    args.push('-c:a', 'aac', '-ar', String(opts.audio.sampleRate), '-ac', String(opts.audio.channels));
  } else {
    args.push('-an');
  }

  args.push(opts.outPath);
  await execFileAsync('ffmpeg', args);
}

describe('Mux Mirror — Concatenação Normalizada FFmpeg & Integridade', () => {
  it('1. 30 FPS + 24 FPS com 10 segundos cada gera ~20 segundos (corrige o bug de 16s do stream copy)', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'ep1_30fps.mp4');
    const f2 = path.join(dir, 'ep2_24fps.mp4');
    const out = path.join(dir, 'combined_20s.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 10,
      fps: 30,
      width: 640,
      height: 360,
      audio: null,
    });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 10,
      fps: 24,
      width: 640,
      height: 360,
      audio: null,
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);

    expect(p1.duration).toBeCloseTo(10, 1);
    expect(p2.duration).toBeCloseTo(10, 1);
    expect(canUseSafeStreamCopy(p1, p2).eligible).toBe(false);

    const concatRes = await concatVideos(f1, f2, out, p1, p2);
    expect(concatRes.mode).toBe('normalized_transcode');

    const combined = await probeVideo(out);
    const validation = validateConcatenatedOutput(p1, p2, combined);

    expect(combined.videoDuration).toBeGreaterThan(19.5);
    expect(combined.videoDuration).toBeLessThan(20.5);
    expect(combined.formatDuration).toBeGreaterThan(19.5);
    expect(combined.formatDuration).toBeLessThan(20.5);
    expect(validation.diffSeconds).toBeLessThan(0.5);
  }, 30000);

  it('2. diferentes time_base são recusados no stream copy e normalizados corretamente', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'tb_15360.mp4');
    const f2 = path.join(dir, 'tb_90000.mp4');
    const out = path.join(dir, 'out_tb.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 3,
      fps: 30,
      width: 640,
      height: 360,
      timeScale: 15360,
      audio: { sampleRate: 44100, channels: 2 },
    });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 3,
      fps: 30,
      width: 640,
      height: 360,
      timeScale: 90000,
      audio: { sampleRate: 44100, channels: 2 },
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);

    const eligibility = canUseSafeStreamCopy(p1, p2);
    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reasons.some((r) => r.includes('time_base'))).toBe(true);

    await concatVideos(f1, f2, out, p1, p2);
    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.duration).toBeCloseTo(6, 0);
  }, 30000);

  it('3. diferentes resoluções e SAR (1280x720 SAR 1:1 + 720x480 SAR 4:3) normalizam para 1280x720 SAR 1:1 sem distorção', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'hd.mp4');
    const f2 = path.join(dir, 'sd_sar.mp4');
    const out = path.join(dir, 'out_sar.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 2,
      fps: 30,
      width: 1280,
      height: 720,
      sar: '1/1',
      audio: { sampleRate: 44100, channels: 2 },
    });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 2,
      fps: 24,
      width: 720,
      height: 480,
      sar: '4/3',
      audio: { sampleRate: 44100, channels: 2 },
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    await concatVideos(f1, f2, out, p1, p2);

    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.width).toBe(1280);
    expect(combined.height).toBe(720);
    expect(combined.sampleAspectRatio).toBe('1:1');
    expect(combined.pixFmt).toBe('yuv420p');
  }, 30000);

  it('4. ambos com áudio normalizam áudio e vídeo preservando duração', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'a1.mp4');
    const f2 = path.join(dir, 'a2.mp4');
    const out = path.join(dir, 'out_both_audio.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 3,
      fps: 30,
      width: 480,
      height: 270,
      audio: { sampleRate: 44100, channels: 2, freq: 440 },
    });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 4,
      fps: 24,
      width: 480,
      height: 270,
      audio: { sampleRate: 44100, channels: 2, freq: 660 },
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    await concatVideos(f1, f2, out, p1, p2);

    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.hasAudio).toBe(true);
    expect(combined.channels).toBe(2);
    expect(combined.duration).toBeCloseTo(7, 0);
  }, 30000);

  it('5. ambos sem áudio geram saída sem áudio sem falhar por [0:a]/[1:a]', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'na1.mp4');
    const f2 = path.join(dir, 'na2.mp4');
    const out = path.join(dir, 'out_no_audio.mp4');

    await generateSyntheticVideo({ outPath: f1, durationSec: 3, fps: 30, width: 480, height: 270, audio: null });
    await generateSyntheticVideo({ outPath: f2, durationSec: 3, fps: 24, width: 480, height: 270, audio: null });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    const built = buildNormalizedConcatArgs(f1, f2, out, p1, p2);
    expect(built.hasOutputAudio).toBe(false);
    expect(built.args.join(' ')).not.toContain('[0:a]');
    expect(built.args.join(' ')).not.toContain('[1:a]');

    await concatVideos(f1, f2, out, p1, p2);
    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.hasAudio).toBe(false);
    expect(combined.audioCodec).toBe('none');
    expect(combined.duration).toBeCloseTo(6, 0);
  }, 30000);

  it('6. apenas o primeiro com áudio gera silêncio para o segundo mantendo sincronia e duração', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'first_audio.mp4');
    const f2 = path.join(dir, 'second_silent.mp4');
    const out = path.join(dir, 'out_first_audio.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 3,
      fps: 30,
      width: 480,
      height: 270,
      audio: { sampleRate: 44100, channels: 2 },
    });
    await generateSyntheticVideo({ outPath: f2, durationSec: 3, fps: 24, width: 480, height: 270, audio: null });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    await concatVideos(f1, f2, out, p1, p2);

    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.hasAudio).toBe(true);
    expect(combined.duration).toBeCloseTo(6, 0);
    expect(combined.audioDuration).toBeGreaterThan(5.5);
  }, 30000);

  it('7. apenas o segundo com áudio gera silêncio para o primeiro mantendo sincronia e duração', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'first_silent.mp4');
    const f2 = path.join(dir, 'second_audio.mp4');
    const out = path.join(dir, 'out_second_audio.mp4');

    await generateSyntheticVideo({ outPath: f1, durationSec: 3, fps: 30, width: 480, height: 270, audio: null });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 3,
      fps: 24,
      width: 480,
      height: 270,
      audio: { sampleRate: 44100, channels: 2 },
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    await concatVideos(f1, f2, out, p1, p2);

    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.hasAudio).toBe(true);
    expect(combined.duration).toBeCloseTo(6, 0);
    expect(combined.audioDuration).toBeGreaterThan(5.5);
  }, 30000);

  it('8. diferentes sample rates e canais (44100Hz mono + 48000Hz stereo) normalizam para 48000Hz stereo', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'mono_44k.mp4');
    const f2 = path.join(dir, 'stereo_48k.mp4');
    const out = path.join(dir, 'out_audio_norm.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 3,
      fps: 30,
      width: 480,
      height: 270,
      audio: { sampleRate: 44100, channels: 1 },
    });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 3,
      fps: 30,
      width: 480,
      height: 270,
      audio: { sampleRate: 48000, channels: 2 },
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    expect(p1.channels).toBe(1);
    expect(p2.channels).toBe(2);
    expect(canUseSafeStreamCopy(p1, p2).eligible).toBe(false);

    await concatVideos(f1, f2, out, p1, p2);
    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.sampleRate).toBe(48000);
    expect(combined.channels).toBe(2);
    expect(combined.duration).toBeCloseTo(6, 0);
  }, 30000);

  it('9. FPS variável (VFR) normaliza para CFR preservando duração total', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'vfr1.mp4');
    const f2 = path.join(dir, 'cfr2.mp4');
    const out = path.join(dir, 'out_vfr.mp4');

    await generateSyntheticVideo({
      outPath: f1,
      durationSec: 4,
      fps: 30,
      width: 480,
      height: 270,
      vfrPattern: true,
      audio: null,
    });
    await generateSyntheticVideo({
      outPath: f2,
      durationSec: 4,
      fps: 24,
      width: 480,
      height: 270,
      audio: null,
    });

    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);
    await concatVideos(f1, f2, out, p1, p2);

    const combined = await probeVideo(out);
    validateConcatenatedOutput(p1, p2, combined);
    expect(combined.rFrameRate).toBe(combined.avgFrameRate);
    expect(combined.duration).toBeCloseTo(8, 0);
  }, 30000);

  it('10. duração de stream divergente da duração do contêiner é rejeitada pelo probeVideo', async () => {
    const dir = makeTempDir();
    const dummyPath = path.join(dir, 'divergent.mp4');
    fs.writeFileSync(dummyPath, Buffer.alloc(1024, 1));

    const execDivergent = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: { duration: '10.000000', start_time: '0.000000' },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1280,
            height: 720,
            r_frame_rate: '30/1',
            avg_frame_rate: '30/1',
            time_base: '1/15360',
            duration: '6.000000',
            nb_frames: '180',
            pix_fmt: 'yuv420p',
          },
        ],
      }),
      stderr: '',
    }));

    await expect(probeVideo(dummyPath, { execFn: execDivergent })).rejects.toThrow(
      /Divergência crítica entre duração do contêiner/i
    );
  });

  it('11. arquivo truncado é rejeitado por validateConcatenatedOutput', () => {
    const makeProbe = (dur: number, frames: number): VideoProbeResult => ({
      duration: dur,
      formatDuration: dur,
      videoDuration: dur,
      audioDuration: dur,
      startTime: 0,
      videoStartTime: 0,
      audioStartTime: 0,
      videoCodec: 'h264',
      audioCodec: 'aac',
      hasAudio: true,
      width: 1280,
      height: 720,
      fps: 30,
      rFrameRate: '30/1',
      avgFrameRate: '30/1',
      timeBase: '1/15360',
      nbFrames: frames,
      pixFmt: 'yuv420p',
      profile: 'High',
      sampleAspectRatio: '1:1',
      sampleRate: 44100,
      channels: 2,
    });

    const p1 = makeProbe(10, 300);
    const p2 = makeProbe(10, 300);
    const truncated = makeProbe(16, 480);

    expect(() => validateConcatenatedOutput(p1, p2, truncated)).toThrow(/Divergência significativa/i);
  });

  it('12. preserva fronteira exata entre episódios sem sobreposição ou lacuna', () => {
    const intervals = computeMuxEpisodeClipIntervals(10.033333, 9.966667, 20.0);
    expect(intervals.episode1Start).toBe(0);
    expect(intervals.episode1End).toBe(10.033333);
    expect(intervals.episode2Start).toBe(intervals.episode1End);
    expect(intervals.episode2End).toBe(20);
  });

  it('13. gera links HLS do Mux com intervalos fracionários e Playback ID único compartilhado', () => {
    const clips = buildValidatedMuxMirrorClips({
      playbackId: 'pbSharedFractional123',
      assetStatus: 'ready',
      duration1: 10.033333,
      duration2: 9.966667,
      combinedDuration: 20.0,
      assetDuration: 20.0,
    });

    expect(clips.hls1).toBe(
      buildMuxHlsUrl('pbSharedFractional123', 0, 10.033333)
    );
    expect(clips.hls2).toBe(
      buildMuxHlsUrl('pbSharedFractional123', 10.033333, 20)
    );
    expect(clips.hls1).not.toBe(clips.hls2);
  });

  it('14. falha de validação impede upload e transação no Neon', async () => {
    const uploadSpy = vi.fn();
    const transactionSpy = vi.fn();
    const sqlMock = { transaction: transactionSpy };

    const p1: VideoProbeResult = {
      duration: 10,
      formatDuration: 10,
      videoDuration: 10,
      audioDuration: 10,
      startTime: 0,
      videoStartTime: 0,
      audioStartTime: 0,
      videoCodec: 'h264',
      audioCodec: 'aac',
      hasAudio: true,
      width: 1280,
      height: 720,
      fps: 30,
      rFrameRate: '30/1',
      avgFrameRate: '30/1',
      timeBase: '1/15360',
      nbFrames: 300,
      pixFmt: 'yuv420p',
      profile: 'High',
      sampleAspectRatio: '1:1',
      sampleRate: 44100,
      channels: 2,
    };
    const p2 = { ...p1 };
    const badCombined = { ...p1, duration: 16, formatDuration: 16, videoDuration: 16, audioDuration: 16, nbFrames: 480 };

    const runPipelineWithGate = async () => {
      validateConcatenatedOutput(p1, p2, badCombined);
      await uploadSpy();
      await commitMuxMirrorCompletion({
        sql: sqlMock,
        jobId: 'job_gate',
        episodeId1: 'ep1',
        episodeId2: 'ep2',
        leaseToken: 'lease1',
        muxAssetId: 'asset1',
        playbackId: 'pb1',
        assetStatus: 'ready',
        duration1: p1.duration,
        duration2: p2.duration,
        combinedDuration: badCombined.duration,
      });
    };

    await expect(runPipelineWithGate()).rejects.toThrow(/Divergência significativa/i);
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(transactionSpy).not.toHaveBeenCalled();
  });
});

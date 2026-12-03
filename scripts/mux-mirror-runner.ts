import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { neon } from '@neondatabase/serverless';
import { assertSafeExternalUrl, isTrustedMediaHost } from '../src/lib/ssrf';
import { createMuxDirectUpload, checkMuxAssetStatus, buildMuxHlsUrl } from '../src/lib/mux';

const execFileAsync = promisify(execFile);

function getDb() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error('DATABASE_URL não configurada no runner.');
  }
  return neon(url);
}

async function downloadToFile(url: string, destPath: string): Promise<void> {
  const validated = await assertSafeExternalUrl(url);
  const res = await fetch(validated.toString(), {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
  });

  if (!res.ok || !res.body) {
    throw new Error(`Falha ao baixar vídeo da origem (HTTP ${res.status})`);
  }

  const fileStream = fs.createWriteStream(destPath);
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        fileStream.write(value);
      }
    }
  } finally {
    fileStream.end();
  }
}

async function probeVideo(filePath: string): Promise<{ duration: number; videoCodec: string; audioCodec: string; width: number; height: number; fps: number; sampleRate: number }> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]);

    const data = JSON.parse(stdout);
    const format = data.format || {};
    const duration = Number(format.duration || 0);

    const vStream = (data.streams || []).find((s: any) => s.codec_type === 'video') || {};
    const aStream = (data.streams || []).find((s: any) => s.codec_type === 'audio') || {};

    let fps = 24;
    if (vStream.r_frame_rate) {
      const parts = vStream.r_frame_rate.split('/');
      if (parts.length === 2 && Number(parts[1]) > 0) {
        fps = Number(parts[0]) / Number(parts[1]);
      }
    }

    return {
      duration,
      videoCodec: vStream.codec_name || 'unknown',
      audioCodec: aStream.codec_name || 'unknown',
      width: Number(vStream.width || 0),
      height: Number(vStream.height || 0),
      fps,
      sampleRate: Number(aStream.sample_rate || 44100),
    };
  } catch (err) {
    throw new Error(`Falha ao inspecionar vídeo com ffprobe: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function concatVideos(file1: string, file2: string, outPath: string, probe1: any, probe2: any): Promise<void> {
  const canCopy =
    probe1.videoCodec === probe2.videoCodec &&
    probe1.audioCodec === probe2.audioCodec &&
    probe1.width === probe2.width &&
    probe1.height === probe2.height;

  if (canCopy) {
    const listPath = path.join('/tmp', `concat_${crypto.randomBytes(4).toString('hex')}.txt`);
    fs.writeFileSync(listPath, `file '${file1}'\nfile '${file2}'\n`);
    try {
      await execFileAsync('ffmpeg', [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', listPath,
        '-c', 'copy',
        outPath,
      ]);
      return;
    } finally {
      if (fs.existsSync(listPath)) fs.unlinkSync(listPath);
    }
  }

  // Fallback transcoding for incompatible formats
  await execFileAsync('ffmpeg', [
    '-y',
    '-i', file1,
    '-i', file2,
    '-filter_complex',
    '[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[outv][outa]',
    '-map', '[outv]',
    '-map', '[outa]',
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '23',
    '-c:a', 'aac',
    '-b:a', '128k',
    outPath,
  ]);
}

async function uploadToMux(filePath: string, uploadUrl: string): Promise<void> {
  const stats = fs.statSync(filePath);
  const fileStream = fs.createReadStream(filePath);

  const res = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stats.size),
    },
    body: fileStream as any,
    duplex: 'half',
  } as any);

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Falha ao enviar arquivo para o Mux (HTTP ${res.status}): ${text}`);
  }
}

async function main() {
  const jobId = (process.env.JOB_ID || '').trim();
  if (!jobId) {
    console.error('JOB_ID não informado.');
    process.exit(1);
  }

  const sql = getDb();
  const workerId = `gha_runner_${process.env.GITHUB_RUN_ID || crypto.randomBytes(4).toString('hex')}`;
  const leaseToken = crypto.randomBytes(16).toString('hex');

  // Acquire job atomically using CTE with FOR UPDATE SKIP LOCKED
  const rows = await sql`
    WITH next_job AS (
      SELECT id
      FROM public.mux_mirror_jobs
      WHERE id = ${jobId}
        AND status IN ('pending', 'failed')
        AND attempt_count < max_attempts
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE public.mux_mirror_jobs j
    SET 
      status = 'locked',
      worker_id = ${workerId},
      worker_lease_token = ${leaseToken},
      locked_at = now(),
      heartbeat_at = now(),
      started_at = COALESCE(started_at, now()),
      attempt_count = j.attempt_count + 1,
      progress_percent = 5,
      updated_at = now()
    FROM next_job
    WHERE j.id = next_job.id
    RETURNING j.*
  `;

  if (!Array.isArray(rows) || rows.length === 0) {
    console.error('Job não encontrado ou já em execução por outro worker.');
    process.exit(1);
  }

  const job = rows[0] as any;
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'mux_mirror_'));
  const f1 = path.join(tmpDir, 'v1.mp4');
  const f2 = path.join(tmpDir, 'v2.mp4');
  const outF = path.join(tmpDir, 'combined.mp4');

  try {
    // 1. Download Video 1
    await sql`UPDATE public.mux_mirror_jobs SET status = 'downloading', progress_percent = 15, heartbeat_at = now() WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}`;
    await downloadToFile(job.source_url_1, f1);

    // 2. Download Video 2
    await sql`UPDATE public.mux_mirror_jobs SET progress_percent = 30, heartbeat_at = now() WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}`;
    await downloadToFile(job.source_url_2, f2);

    // 3. Probe videos
    await sql`UPDATE public.mux_mirror_jobs SET status = 'concatenating', progress_percent = 40, heartbeat_at = now() WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}`;
    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);

    // 4. Concatenate
    await concatVideos(f1, f2, outF, p1, p2);

    // 5. Upload to Mux
    await sql`UPDATE public.mux_mirror_jobs SET status = 'uploading', progress_percent = 60, heartbeat_at = now() WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}`;
    const uploadRes = await createMuxDirectUpload();
    if (!uploadRes.ok || !uploadRes.uploadUrl) {
      throw new Error(uploadRes.error || 'Falha ao gerar URL de upload direto no Mux.');
    }

    await uploadToMux(outF, uploadRes.uploadUrl);

    // 6. Wait for asset ready
    await sql`UPDATE public.mux_mirror_jobs SET progress_percent = 80, heartbeat_at = now() WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}`;
    const assetId = uploadRes.uploadId!; // Mux upload ID maps or gives asset id when ready
    
    // Poll Mux asset status
    let playbackId = '';
    let muxAssetId = '';
    let maxPolls = 60;
    while (maxPolls > 0) {
      await new Promise((r) => setTimeout(r, 5000));
      const statusRes = await checkMuxAssetStatus(assetId);
      if (statusRes.ok && statusRes.status === 'ready' && statusRes.playbackId && statusRes.assetId) {
        playbackId = statusRes.playbackId;
        muxAssetId = statusRes.assetId;
        break;
      }
      if (statusRes.status === 'errored') {
        throw new Error('Mux reportou erro de processamento no asset.');
      }
      maxPolls--;
    }

    if (!playbackId || !muxAssetId) {
      throw new Error('Timeout aguardando processamento do asset no Mux.');
    }

    const dur1 = p1.duration;
    const durTotal = dur1 + p2.duration;

    // 7. Save to database transactionally
    await sql.begin(async (sqlTx: any) => {
      // Upsert mux_asset
      await sqlTx`
        INSERT INTO public.mux_assets (mux_asset_id, mux_playback_id, status, duration_seconds)
        VALUES (${muxAssetId}, ${playbackId}, 'ready', ${durTotal})
        ON CONFLICT (mux_asset_id) DO UPDATE SET status = 'ready', duration_seconds = ${durTotal}, updated_at = now()
      `;

      // Insert or update episode links
      await sqlTx`
        INSERT INTO public.mux_asset_episodes (mux_asset_id, player_episode_id, clip_start_seconds, clip_end_seconds)
        VALUES (${muxAssetId}, ${job.episode_id_1}, 0, ${dur1})
        ON CONFLICT (mux_asset_id, player_episode_id) DO UPDATE SET clip_start_seconds = 0, clip_end_seconds = ${dur1}
      `;

      await sqlTx`
        INSERT INTO public.mux_asset_episodes (mux_asset_id, player_episode_id, clip_start_seconds, clip_end_seconds)
        VALUES (${muxAssetId}, ${job.episode_id_2}, ${dur1}, ${durTotal})
        ON CONFLICT (mux_asset_id, player_episode_id) DO UPDATE SET clip_start_seconds = ${dur1}, clip_end_seconds = ${durTotal}
      `;

      // Update episode video_url with Mux HLS clip URL
      const hls1 = buildMuxHlsUrl(playbackId, 0, dur1);
      const hls2 = buildMuxHlsUrl(playbackId, dur1, durTotal);

      await sqlTx`
        UPDATE public.player_episodes
        SET video_url = ${hls1}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = now()
        WHERE id = ${job.episode_id_1}
      `;

      await sqlTx`
        UPDATE public.player_episodes
        SET video_url = ${hls2}, source_kind = 'hls', force_proxy = false, is_mirror = true, updated_at = now()
        WHERE id = ${job.episode_id_2}
      `;

      // Complete job
      await sqlTx`
        UPDATE public.mux_mirror_jobs
        SET status = 'ready',
            progress_percent = 100,
            video_1_duration = ${dur1},
            video_2_duration = ${p2.duration},
            mux_asset_id = ${muxAssetId},
            mux_playback_id = ${playbackId},
            completed_at = now(),
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
      `;
    });

    console.info('Mux mirror job completed successfully.');
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Mux mirror job failed:', errorMsg);
    try {
      await sql`
        UPDATE public.mux_mirror_jobs
        SET status = 'failed',
            error_message = ${errorMsg},
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
      `;
    } catch {}
    process.exit(1);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('Fatal runner error:', err);
  process.exit(1);
});

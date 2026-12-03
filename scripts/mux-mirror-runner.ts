import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { neon } from '@neondatabase/serverless';
import { assertSafeExternalUrl, isTrustedMediaHost } from '../src/lib/ssrf';
import { createMuxDirectUpload, checkMuxAssetStatus, checkMuxUploadStatus, buildMuxHlsUrl } from '../src/lib/mux';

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

async function getMuxUploadOffset(uploadUrl: string, totalSize: number, maxRetries = 3): Promise<number> {
  let attempt = 0;
  let delay = 1000;

  while (attempt < maxRetries) {
    attempt++;
    try {
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Range': `bytes */${totalSize}`,
          'Content-Length': '0',
        },
      });

      if (res.status === 200 || res.status === 201) {
        return totalSize;
      }

      if (res.status === 308) {
        const rangeHeader = res.headers.get('Range') || res.headers.get('range');
        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=0-(\d+)/i);
          if (match && match[1]) {
            const offset = Number(match[1]) + 1;
            if (Number.isFinite(offset) && offset >= 0 && offset <= totalSize) {
              return offset;
            }
            throw new Error(`Offset retornado pelo Mux (${offset}) é inválido ou excede o tamanho total (${totalSize}).`);
          }
          if (/bytes=0-/i.test(rangeHeader) && !rangeHeader.match(/bytes=0-\d+/)) {
            return 0;
          }
        }
        throw new Error('Resposta HTTP 308 recebida do Mux sem cabeçalho Range válido para determinar o offset.');
      }

      if (res.status === 403 || res.status === 404 || res.status === 410) {
        throw new Error(`URL de upload do Mux expirada ou inválida (HTTP ${res.status}).`);
      }

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Consulta de offset retornou HTTP ${res.status}: ${errText}`);
      }

      const rangeHeader = res.headers.get('Range') || res.headers.get('range');
      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=0-(\d+)/i);
        if (match && match[1]) {
          const offset = Number(match[1]) + 1;
          if (Number.isFinite(offset) && offset >= 0 && offset <= totalSize) {
            return offset;
          }
        }
      }

      throw new Error(`Resposta inconclusiva da API Mux ao consultar offset (HTTP ${res.status}).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Mux Resumable] Tentativa ${attempt}/${maxRetries} de consultar offset falhou: ${msg}`);
      if (msg.includes('expirada') || msg.includes('inválida') || msg.includes('inválido')) {
        throw err;
      }
      if (attempt >= maxRetries) {
        throw new Error(`Falha permanente ao consultar offset no Mux após ${maxRetries} tentativas: ${msg}`);
      }
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }

  throw new Error('Não foi possível determinar o offset do upload no Mux devido a falhas persistentes.');
}

async function uploadToMuxResumable(
  filePath: string,
  uploadUrl: string,
  jobId: string,
  leaseToken: string,
  sql: any
): Promise<void> {
  const stats = fs.statSync(filePath);
  const totalSize = stats.size;

  let currentOffset = await getMuxUploadOffset(uploadUrl, totalSize);
  console.info(`[Mux Resumable] Offset confirmado pelo servidor Mux: ${currentOffset} / ${totalSize} bytes.`);

  if (currentOffset >= totalSize) {
    return;
  }

  await sql`
    UPDATE public.mux_mirror_jobs
    SET mux_upload_offset = ${currentOffset},
        mux_upload_total_bytes = ${totalSize},
        heartbeat_at = now(),
        updated_at = now()
    WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
  `;

  const chunkSize = 5 * 1024 * 1024; // 5MB chunks
  const fileDescriptor = fs.openSync(filePath, 'r');

  try {
    while (currentOffset < totalSize) {
      const leaseCheck = await sql`
        SELECT id FROM public.mux_mirror_jobs
        WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
      `;
      if (!Array.isArray(leaseCheck) || leaseCheck.length === 0) {
        throw new Error('Fencing token violation: lease perdida durante upload retomável.');
      }

      const end = Math.min(totalSize - 1, currentOffset + chunkSize - 1);
      const chunkLength = end - currentOffset + 1;
      const buffer = Buffer.alloc(chunkLength);
      fs.readSync(fileDescriptor, buffer, 0, chunkLength, currentOffset);

      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${currentOffset}-${end}/${totalSize}`,
          'Content-Length': String(chunkLength),
        },
        body: buffer,
        duplex: 'half',
      } as any);

      if (res.status === 200 || res.status === 201) {
        currentOffset = totalSize;
        break;
      }

      if (res.status === 308) {
        const rangeHeader = res.headers.get('Range') || res.headers.get('range');
        if (rangeHeader) {
          const match = rangeHeader.match(/bytes=0-(\d+)/i);
          if (match && match[1]) {
            currentOffset = Number(match[1]) + 1;
          } else {
            currentOffset = end + 1;
          }
        } else {
          currentOffset = end + 1;
        }
      } else {
        const errText = await res.text();
        throw new Error(`Falha no upload retomável (HTTP ${res.status}): ${errText}`);
      }

      await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_upload_offset = ${currentOffset},
            progress_percent = ${Math.min(90, Math.floor(60 + (currentOffset / totalSize) * 20))},
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${jobId} AND worker_lease_token = ${leaseToken}
      `;
    }
  } finally {
    fs.closeSync(fileDescriptor);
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

  // Acquire job atomically using CTE with FOR UPDATE SKIP LOCKED, allowing lease recovery for expired heartbeats
  const rows = await sql`
    WITH next_job AS (
      SELECT id
      FROM public.mux_mirror_jobs
      WHERE id = ${jobId}
        AND (
          status IN ('pending', 'failed')
          OR (status IN ('locked', 'downloading', 'concatenating', 'uploading') AND heartbeat_at < now() - interval '20 minutes')
        )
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
    console.error('Job não encontrado ou já em execução por outro worker válido.');
    process.exit(1);
  }

  const job = rows[0] as any;
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'mux_mirror_'));
  const f1 = path.join(tmpDir, 'v1.mp4');
  const f2 = path.join(tmpDir, 'v2.mp4');
  const outF = path.join(tmpDir, 'combined.mp4');

  const updateProgress = async (status: string, progress: number) => {
    const res = await sql`
      UPDATE public.mux_mirror_jobs
      SET status = ${status},
          progress_percent = ${progress},
          heartbeat_at = now(),
          updated_at = now()
      WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
      RETURNING id
    `;
    if (!Array.isArray(res) || res.length === 0) {
      throw new Error('Fencing token violation: lease perdida ou expirada para este runner.');
    }
  };

  try {
    // 1. Download Video 1
    await updateProgress('downloading', 15);
    await downloadToFile(job.source_url_1, f1);

    // 2. Download Video 2
    await updateProgress('downloading', 30);
    await downloadToFile(job.source_url_2, f2);

    // 3. Probe videos
    await updateProgress('concatenating', 40);
    const p1 = await probeVideo(f1);
    const p2 = await probeVideo(f2);

    // 4. Concatenate
    await concatVideos(f1, f2, outF, p1, p2);

    // 5. Upload to Mux with early persistence and idempotent recovery
    await updateProgress('uploading', 50);

    let uploadId = job.mux_upload_id ? String(job.mux_upload_id).trim() : '';
    let uploadUrl = '';
    let assetIdForPolling = '';

    if (uploadId) {
      console.info(`[Mux Mirror] Encontrado mux_upload_id persistido (${uploadId}). Verificando status no Mux...`);
      const uploadStatusRes = await checkMuxUploadStatus(uploadId);
      if (uploadStatusRes.ok) {
        if (uploadStatusRes.status === 'asset_created' && uploadStatusRes.assetId) {
          console.info(`[Mux Mirror] Upload anterior já concluído no Mux. Asset ID recuperado: ${uploadStatusRes.assetId}`);
          assetIdForPolling = uploadStatusRes.assetId;
          const persistAssetRes = await sql`
            UPDATE public.mux_mirror_jobs
            SET mux_asset_id = ${assetIdForPolling},
                mux_upload_status = 'asset_created',
                mux_upload_completed_at = COALESCE(mux_upload_completed_at, now()),
                heartbeat_at = now(),
                updated_at = now()
            WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
            RETURNING id
          `;
          if (!Array.isArray(persistAssetRes) || persistAssetRes.length === 0) {
            throw new Error('Fencing token violation ao salvar asset_id recuperado.');
          }
        } else if (['errored', 'cancelled', 'timed_out'].includes(uploadStatusRes.status ?? '')) {
          console.warn(`[Mux Mirror] Upload anterior falhou com status: ${uploadStatusRes.status}. Criando novo Direct Upload...`);
          uploadId = '';
        } else {
          uploadUrl = uploadStatusRes.uploadUrl || '';
        }
      }
    }

    if (!assetIdForPolling) {
      if (!uploadId) {
        const uploadRes = await createMuxDirectUpload(job.id);
        if (!uploadRes.ok || !uploadRes.uploadId || !uploadRes.uploadUrl) {
          throw new Error(uploadRes.error || 'Falha ao gerar URL de upload direto no Mux.');
        }
        uploadId = uploadRes.uploadId;
        uploadUrl = uploadRes.uploadUrl;

        // EARLY PERSISTENCE of mux_upload_id BEFORE sending bytes, protected by fencing token
        const persistRes = await sql`
          UPDATE public.mux_mirror_jobs
          SET mux_upload_id = ${uploadId},
              mux_upload_status = 'waiting',
              mux_upload_created_at = COALESCE(mux_upload_created_at, now()),
              heartbeat_at = now(),
              updated_at = now()
          WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
          RETURNING id
        `;
        if (!Array.isArray(persistRes) || persistRes.length === 0) {
          throw new Error('Fencing token violation: lease perdida antes de iniciar upload dos bytes.');
        }
      }

      if (!uploadUrl) {
        const statusRes2 = await checkMuxUploadStatus(uploadId);
        uploadUrl = statusRes2.uploadUrl || '';
        if (!uploadUrl) {
          throw new Error('Não foi possível obter a URL de upload direto do Mux.');
        }
      }

      await updateProgress('uploading', 60);
      await uploadToMuxResumable(outF, uploadUrl, job.id, leaseToken, sql);

      const compUploadRes = await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_upload_status = 'asset_created',
            mux_upload_completed_at = now(),
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `;
      if (!Array.isArray(compUploadRes) || compUploadRes.length === 0) {
        throw new Error('Fencing token violation ao concluir upload.');
      }

      assetIdForPolling = uploadId;
    }

    // 6. Poll Mux asset status
    await updateProgress('uploading', 80);
    let playbackId = '';
    let muxAssetId = '';
    let maxPolls = 60;
    while (maxPolls > 0) {
      await new Promise((r) => setTimeout(r, 5000));
      const statusRes = await checkMuxAssetStatus(assetIdForPolling);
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
      const compRes = await sqlTx`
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
        RETURNING id
      `;
      if (!Array.isArray(compRes) || compRes.length === 0) {
        throw new Error('Fencing token violation ao concluir job.');
      }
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

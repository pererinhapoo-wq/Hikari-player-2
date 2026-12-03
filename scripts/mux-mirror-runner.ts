import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';
import { assertSafeExternalUrl } from '../src/lib/ssrf';
import {
  createMuxDirectUpload,
  checkMuxAssetStatus,
  checkMuxUploadStatus,
  uploadToMuxResumable,
  validateConcatenatedDuration,
  commitMuxMirrorCompletion,
} from '../src/lib/mux';

const execFileAsync = promisify(execFile);

export interface VideoProbeResult {
  duration: number;
  videoCodec: string;
  audioCodec: string;
  width: number;
  height: number;
  fps: number;
  sampleRate: number;
}

export interface DownloadToFileOptions {
  fetchFn?: typeof fetch;
  createWriteStream?: (destPath: string) => Writable;
  timeoutMs?: number;
}

export interface ProbeVideoOptions {
  execFn?: (file: string, args: string[]) => Promise<{ stdout: string; stderr?: string }>;
}

function getDb() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error('DATABASE_URL não configurada no runner.');
  }
  return neon(url);
}

export async function downloadToFile(
  url: string,
  destPath: string,
  options: DownloadToFileOptions = {}
): Promise<{ bytesWritten: number; expectedBytes: number | null }> {
  const validated = assertSafeExternalUrl(url);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const res = await fetchFn(validated.toString(), {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
    ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
  });

  if (!res.ok || !res.body) {
    throw new Error(`Falha ao baixar vídeo da origem (HTTP ${res.status})`);
  }

  const contentLengthHeader = res.headers.get('content-length');
  const contentEncoding = res.headers.get('content-encoding');
  let expectedBytes: number | null = null;
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== '') {
    const parsedLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(parsedLength) || parsedLength <= 0) {
      throw new Error(`Cabeçalho Content-Length inválido ou vazio recebido no download: "${contentLengthHeader}"`);
    }
    if (!contentEncoding) {
      expectedBytes = parsedLength;
    }
  }

  const nodeReadable = Readable.fromWeb(res.body as any);
  const fileStream = options.createWriteStream
    ? options.createWriteStream(destPath)
    : fs.createWriteStream(destPath);

  let writeFinished = false;
  fileStream.once('finish', () => {
    writeFinished = true;
  });

  try {
    await pipeline(nodeReadable, fileStream);

    if (!writeFinished) {
      throw new Error(`WriteStream encerrou sem confirmar evento "finish" para ${destPath}.`);
    }

    if (!fs.existsSync(destPath)) {
      throw new Error(`Arquivo de destino não encontrado após download: ${destPath}`);
    }

    const stats = fs.statSync(destPath);
    if (!Number.isSafeInteger(stats.size) || stats.size <= 0) {
      throw new Error(`Arquivo baixado está vazio (0 bytes): ${destPath}`);
    }

    if (expectedBytes !== null && stats.size !== expectedBytes) {
      throw new Error(
        `Download incompleto para ${destPath}: esperado ${expectedBytes} bytes, gravado ${stats.size} bytes.`
      );
    }

    return { bytesWritten: stats.size, expectedBytes };
  } catch (err) {
    try {
      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
    } catch {}
    throw err;
  }
}

function parseHmsDurationTag(raw: string): number | null {
  const m = raw.trim().match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) ? total : null;
}

function parseStrictFfprobeDuration(raw: unknown, label: string): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toUpperCase() === 'N/A') {
      return null;
    }
    const hms = parseHmsDurationTag(trimmed);
    if (hms !== null) {
      if (hms < 0) {
        throw new Error(`Duração negativa em ${label}: "${trimmed}"`);
      }
      return hms;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Duração inválida em ${label} retornada pelo ffprobe: "${trimmed}"`);
    }
    return num;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new Error(`Duração numérica inválida em ${label} retornada pelo ffprobe: ${raw}`);
    }
    return raw;
  }
  throw new Error(`Tipo inesperado de duração em ${label}: ${typeof raw}`);
}

export async function probeVideo(
  filePath: string,
  options: ProbeVideoOptions = {}
): Promise<VideoProbeResult> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Arquivo não encontrado para inspeção com ffprobe: ${filePath}`);
  }
  const fileStats = fs.statSync(filePath);
  if (fileStats.size <= 0) {
    throw new Error(`Arquivo vazio (0 bytes) não pode ser inspecionado pelo ffprobe: ${filePath}`);
  }

  const execFn = options.execFn ?? execFileAsync;
  let stdout = '';

  try {
    const result = await execFn('ffprobe', [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]);
    stdout = result.stdout ?? '';
    if (result.stderr && result.stderr.trim()) {
      console.warn(`[ffprobe stderr] ${filePath}: ${result.stderr.trim()}`);
    }
  } catch (err: any) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    const exitCode = err?.code !== undefined ? ` (código ${String(err.code)})` : '';
    if (stderr) {
      console.error(`[ffprobe error]${exitCode} ${filePath}: ${stderr}`);
    }
    const baseMsg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Falha ao executar ffprobe${exitCode} em "${filePath}": ${stderr || baseMsg}`
    );
  }

  let data: any;
  try {
    data = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `Saída JSON inválida do ffprobe para "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const streams: any[] = Array.isArray(data?.streams) ? data.streams : [];
  const videoStreams = streams.filter((s) => s?.codec_type === 'video');
  const vStream = videoStreams[0];
  if (!vStream) {
    throw new Error(`Nenhum stream de vídeo válido encontrado pelo ffprobe em "${filePath}".`);
  }

  const aStream = streams.find((s) => s?.codec_type === 'audio') || {};
  const format = data?.format || {};

  const formatDuration = parseStrictFfprobeDuration(format.duration, 'format.duration');
  let duration: number | null = formatDuration !== null && formatDuration > 0 ? formatDuration : null;

  if (duration === null) {
    for (const vs of videoStreams) {
      const streamDur = parseStrictFfprobeDuration(vs?.duration, 'video_stream.duration');
      if (streamDur !== null && streamDur > 0) {
        duration = streamDur;
        break;
      }
      const tagDur = parseStrictFfprobeDuration(
        vs?.tags?.DURATION ?? vs?.tags?.duration,
        'video_stream.tags.DURATION'
      );
      if (tagDur !== null && tagDur > 0) {
        duration = tagDur;
        break;
      }
    }
  }

  if (duration === null || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(
      `Não foi possível determinar duração válida (> 0) via ffprobe para "${filePath}" (format.duration=${String(format.duration)}, video_stream.duration=${String(vStream.duration)}).`
    );
  }

  let fps = 24;
  if (typeof vStream.r_frame_rate === 'string') {
    const parts = vStream.r_frame_rate.split('/');
    if (parts.length === 2 && Number(parts[1]) > 0) {
      const parsedFps = Number(parts[0]) / Number(parts[1]);
      if (Number.isFinite(parsedFps) && parsedFps > 0) {
        fps = parsedFps;
      }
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
      LIMIT 1
      FOR UPDATE SKIP LOCKED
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

    // 4. Concatenate and validate combined duration before uploading
    await concatVideos(f1, f2, outF, p1, p2);
    const combinedProbe = await probeVideo(outF);
    const concatValidation = validateConcatenatedDuration(p1.duration, p2.duration, combinedProbe.duration);
    console.info(
      `[Mux Mirror] Concatenação validada: ep1=${p1.duration}s, ep2=${p2.duration}s, concatenado=${combinedProbe.duration}s (dif=${concatValidation.diffSeconds.toFixed(3)}s, tol=${concatValidation.toleranceSeconds.toFixed(3)}s).`
    );

    // 5. Upload to Mux with early persistence and idempotent recovery
    await updateProgress('uploading', 50);

    let uploadId = job.mux_upload_id ? String(job.mux_upload_id).trim() : '';
    let uploadUrl = '';
    let assetIdForPolling = job.mux_asset_id ? String(job.mux_asset_id).trim() : '';
    let isFreshUpload = false;

    if (assetIdForPolling) {
      console.info(`[Mux Mirror] Encontrado mux_asset_id persistido (${assetIdForPolling}). Pulando envio de bytes.`);
    } else if (uploadId) {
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
          isFreshUpload = false;
        }
      } else if (uploadStatusRes.httpStatus === 404 || uploadStatusRes.httpStatus === 410) {
        console.warn(`[Mux Mirror] Upload anterior (${uploadId}) não encontrado/expirado no Mux (HTTP ${uploadStatusRes.httpStatus}). Criando novo Direct Upload...`);
        uploadId = '';
      } else {
        throw new Error(uploadStatusRes.error || `Falha ao consultar status do upload existente (${uploadId}) no Mux.`);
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
        isFreshUpload = true;

        // EARLY PERSISTENCE of mux_upload_id BEFORE sending bytes, protected by fencing token
        const persistRes = await sql`
          UPDATE public.mux_mirror_jobs
          SET mux_upload_id = ${uploadId},
              mux_upload_status = 'waiting',
              mux_upload_offset = 0,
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
          throw new Error(statusRes2.error || 'Não foi possível obter a URL de upload direto do Mux.');
        }
      }

      await updateProgress('uploading', 60);
      await uploadToMuxResumable({
        filePath: outF,
        uploadUrl,
        jobId: job.id,
        leaseToken,
        sql,
        isFreshUpload,
      });

      // Poll Direct Upload until Mux creates the corresponding Asset ID
      let uploadPollAttempts = 30;
      while (uploadPollAttempts > 0) {
        const uploadCheck = await checkMuxUploadStatus(uploadId);
        if (uploadCheck.ok && uploadCheck.status === 'asset_created' && uploadCheck.assetId) {
          assetIdForPolling = uploadCheck.assetId;
          break;
        }
        if (uploadCheck.ok && ['errored', 'cancelled', 'timed_out'].includes(uploadCheck.status ?? '')) {
          throw new Error(`Mux falhou ao finalizar Direct Upload (${uploadCheck.status}): ${uploadCheck.error || 'erro desconhecido'}`);
        }
        uploadPollAttempts--;
        if (uploadPollAttempts > 0) {
          await new Promise((r) => setTimeout(r, 2000));
        }
      }

      if (!assetIdForPolling) {
        throw new Error(`Timeout aguardando criação do asset a partir do Direct Upload (${uploadId}) no Mux.`);
      }

      const compUploadRes = await sql`
        UPDATE public.mux_mirror_jobs
        SET mux_asset_id = ${assetIdForPolling},
            mux_upload_status = 'asset_created',
            mux_upload_completed_at = COALESCE(mux_upload_completed_at, now()),
            heartbeat_at = now(),
            updated_at = now()
        WHERE id = ${job.id} AND worker_lease_token = ${leaseToken}
        RETURNING id
      `;
      if (!Array.isArray(compUploadRes) || compUploadRes.length === 0) {
        throw new Error('Fencing token violation ao concluir upload e registrar mux_asset_id.');
      }
    }

    // 6. Poll Mux asset status
    await updateProgress('uploading', 80);
    let playbackId = '';
    let muxAssetId = '';
    let muxAssetStatus = '';
    let muxAssetDuration: number | undefined = undefined;
    let maxPolls = 60;
    while (maxPolls > 0) {
      await new Promise((r) => setTimeout(r, 5000));
      const statusRes = await checkMuxAssetStatus(assetIdForPolling);
      if (statusRes.ok && statusRes.status === 'ready' && statusRes.playbackId && statusRes.assetId) {
        playbackId = statusRes.playbackId;
        muxAssetId = statusRes.assetId;
        muxAssetStatus = statusRes.status;
        muxAssetDuration = statusRes.duration;
        break;
      }
      if (statusRes.status === 'errored') {
        throw new Error(`Mux reportou erro de processamento no asset: ${statusRes.error || 'erro desconhecido'}`);
      }
      maxPolls--;
    }

    if (!playbackId || !muxAssetId || muxAssetStatus !== 'ready') {
      throw new Error('Timeout aguardando processamento do asset no Mux.');
    }

    // 7. Validate intervals, build HLS clip URLs and save to database transactionally
    const committed = await commitMuxMirrorCompletion({
      sql,
      jobId: job.id,
      episodeId1: job.episode_id_1,
      episodeId2: job.episode_id_2,
      leaseToken,
      muxAssetId,
      playbackId,
      assetStatus: muxAssetStatus,
      duration1: p1.duration,
      duration2: p2.duration,
      combinedDuration: combinedProbe.duration,
      assetDuration: muxAssetDuration,
    });

    console.info(
      `Mux mirror job completed successfully. ep1=[${committed.intervals.episode1Start}, ${committed.intervals.episode1End}], ep2=[${committed.intervals.episode2Start}, ${committed.intervals.episode2End}].`
    );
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

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((err) => {
    console.error('Fatal runner error:', err);
    process.exit(1);
  });
}

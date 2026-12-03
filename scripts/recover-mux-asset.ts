import dotenv from 'dotenv';
import { neon } from '@neondatabase/serverless';
import { recoverExistingMuxAssetMirror } from '../src/lib/mux';
import { downloadToFile, probeVideo } from './mux-mirror-runner';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

dotenv.config();

async function main() {
  const args = process.argv.slice(2);
  const applyMode = args.includes('--apply');
  const dryRun = !applyMode;

  const playbackIdArg = args.find((a) => a.startsWith('--playback-id='))?.split('=')[1];
  const jobIdArg = args.find((a) => a.startsWith('--job-id='))?.split('=')[1];

  const playbackId = (
    playbackIdArg ||
    process.env.MUX_PLAYBACK_ID ||
    'qDfZAocSVbsHxEoE02BYablCvRiVWXmbWKoNre111Dpg'
  ).trim();
  const jobId = (jobIdArg || process.env.JOB_ID || '').trim() || undefined;

  const dbUrl = (process.env.DATABASE_URL || '').trim();
  if (!dbUrl) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          dryRun,
          playbackId,
          jobId: jobId ?? null,
          missingEnv: ['DATABASE_URL'],
          error: 'DATABASE_URL não configurada no ambiente.',
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  const sql = neon(dbUrl);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_recover_'));

  try {
    let idx = 0;
    const result = await recoverExistingMuxAssetMirror({
      sql,
      playbackId: jobId ? undefined : playbackId,
      jobId,
      dryRun,
      requireAllowedMediaHost: true,
      probeSourceDurationFn: async (sourceUrl: string) => {
        idx++;
        const tempFile = path.join(tmpDir, `source_${idx}.mp4`);
        const downloadMeta = await downloadToFile(sourceUrl, tempFile, {
          requireAllowedMediaHost: true,
        });
        const probe = await probeVideo(tempFile, { downloadMeta });
        return probe.duration;
      },
    });

    console.info(JSON.stringify(result, null, 2));
    if (!result.ok) {
      process.exit(1);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Erro fatal na recuperação do asset Mux:', err);
  process.exit(1);
});

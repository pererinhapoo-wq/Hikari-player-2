import { neon } from '@neondatabase/serverless';
import dotenv from 'dotenv';
dotenv.config();

async function preValidate() {
  console.info('=== PRÉ-VALIDAÇÃO E2E MUX MIRROR ===');

  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    console.error('❌ DATABASE_URL não configurada.');
    process.exit(1);
  }
  console.info('✅ DATABASE_URL presente.');

  const sql = neon(dbUrl);

  try {
    // 1. Check migrations / columns in mux_mirror_jobs
    const cols = await sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'mux_mirror_jobs'
    `;
    const colNames = cols.map((c: any) => c.column_name);
    console.info('Colunas em mux_mirror_jobs:', colNames.join(', '));

    const hasOffset = colNames.includes('mux_upload_offset');
    const hasTotal = colNames.includes('mux_upload_total_bytes');
    const hasUploadId = colNames.includes('mux_upload_id');

    if (!hasOffset || !hasTotal || !hasUploadId) {
      console.error('❌ Migration 0011 ou 0012 não totalmente aplicada. Faltam colunas.');
      process.exit(1);
    }
    console.info('✅ Migration 0012 aplicada (colunas de upload e offset presentes).');

    // 2. Check Mux env vars
    const muxId = process.env.MUX_TOKEN_ID?.trim();
    const muxSecret = process.env.MUX_TOKEN_SECRET?.trim();
    if (!muxId || !muxSecret) {
      console.warn('⚠️ MUX_TOKEN_ID ou MUX_TOKEN_SECRET não configurados no ambiente local (necessário para runner real no GHA).');
    } else {
      console.info('✅ Credenciais Mux presentes.');
    }

    // 3. Check GitHub token / dispatch token
    const ghToken = process.env.GITHUB_WORKFLOW_DISPATCH_TOKEN || process.env.GITHUB_TOKEN;
    if (!ghToken) {
      console.warn('⚠️ GITHUB_TOKEN / GITHUB_WORKFLOW_DISPATCH_TOKEN não configurado no servidor.');
    } else {
      console.info('✅ Token GitHub Dispatch presente.');
    }

    // 4. List sample episodes
    const episodes = await sql`
      SELECT id, title, video_url, video_url_2 FROM public.player_episodes ORDER BY created_at DESC LIMIT 5
    `;
    console.info(`✅ Encontrados ${episodes.length} episódios no Neon para teste.`);
    for (const ep of episodes) {
      console.info(`- ID: ${ep.id} | Título: ${ep.title} | Vídeo 1: ${ep.video_url?.substring(0, 40)}...`);
    }

    console.info('=== PRÉ-VALIDAÇÃO CONCLUÍDA COM SUCESSO ===');
  } catch (err) {
    console.error('❌ Erro durante pré-validação:', err);
    process.exit(1);
  }
}

preValidate();

export async function triggerMuxMirrorWorkflow(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const token = (process.env.GITHUB_WORKFLOW_DISPATCH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  const repo = (process.env.GITHUB_REPOSITORY || 'pererinhapoo-wq/Hikari-player-2').trim();

  if (!token) {
    return { ok: false, error: 'GITHUB_WORKFLOW_DISPATCH_TOKEN (ou GITHUB_TOKEN) não configurada no servidor.' };
  }

  if (!repo || !repo.includes('/')) {
    return { ok: false, error: 'GITHUB_REPOSITORY inválido ou não configurado.' };
  }

  const url = `https://api.github.com/repos/${repo}/actions/workflows/mux-mirror.yml/dispatches`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          job_id: jobId,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, error: `GitHub API retornou erro HTTP ${res.status}: ${errText}` };
    }

    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao acionar workflow do GitHub Actions.',
    };
  }
}

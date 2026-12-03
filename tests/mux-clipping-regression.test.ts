import { describe, expect, it, vi } from 'vitest';
import { getMuxMirrorJobByIdDb } from '../src/lib/db';
import {
  buildMuxHlsUrl,
  buildValidatedMuxJobView,
  buildValidatedMuxMirrorClips,
  commitMuxMirrorCompletion,
  computeMuxEpisodeClipIntervals,
  parseMuxHlsClipParams,
  recoverExistingMuxAssetMirror,
} from '../src/lib/mux';

const OBSERVED_PLAYBACK_ID = 'qDfZAocSVbsHxEoE02BYablCvRiVWXmbWKoNre111Dpg';

function createTxMock(options?: { failCompletionGuard?: boolean }) {
  const executedStatements: string[] = [];
  const transactionSpy = vi.fn(async (buildQueries: (tx: any) => any[]) => {
    const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      executedStatements.push(q);
      if (
        options?.failCompletionGuard &&
        q.startsWith('UPDATE public.mux_mirror_jobs') &&
        q.includes('RETURNING id')
      ) {
        return Promise.resolve([]);
      }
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

describe('Mux Instant Clipping — Auditoria, Regressão 0/0 e Recuperação sem Re-upload', () => {
  it('1. calcula intervalos exatos para duas durações válidas (1200s e 1500s -> [0,1200] e [1200,2700])', () => {
    const clips = buildValidatedMuxMirrorClips({
      playbackId: OBSERVED_PLAYBACK_ID,
      assetStatus: 'ready',
      duration1: 1200,
      duration2: 1500,
      combinedDuration: 2700,
      assetDuration: 2700,
    });

    expect(clips.intervals.episode1Start).toBe(0);
    expect(clips.intervals.episode1End).toBe(1200);
    expect(clips.intervals.episode2Start).toBe(1200);
    expect(clips.intervals.episode2End).toBe(2700);
    expect(clips.hls1).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=1200`
    );
    expect(clips.hls2).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=1200&asset_end_time=2700`
    );
  });

  it('2. rejeita duração ausente (undefined, null ou string vazia)', () => {
    expect(() =>
      computeMuxEpisodeClipIntervals(undefined as unknown as number, 900, 900)
    ).toThrow(/Duração inválida/i);
    expect(() =>
      computeMuxEpisodeClipIntervals(600, null as unknown as number, 600)
    ).toThrow(/Duração inválida/i);
    expect(() =>
      buildValidatedMuxMirrorClips({
        playbackId: OBSERVED_PLAYBACK_ID,
        assetStatus: 'ready',
        duration1: '' as unknown as number,
        duration2: 900,
        combinedDuration: 900,
        assetDuration: 900,
      })
    ).toThrow(/Duração inválida/i);
  });

  it('3. rejeita duração zero em qualquer episódio ou no asset', () => {
    expect(() => computeMuxEpisodeClipIntervals(0, 900, 900)).toThrow(/Duração inválida/i);
    expect(() => computeMuxEpisodeClipIntervals(600, 0, 600)).toThrow(/Duração inválida/i);
    expect(() => computeMuxEpisodeClipIntervals(600, 900, 0)).toThrow(/Duração real do asset inválida/i);
    expect(() => buildMuxHlsUrl(OBSERVED_PLAYBACK_ID, 0, 0)).toThrow(/maior que zero/i);
  });

  it('4. rejeita duração negativa', () => {
    expect(() => computeMuxEpisodeClipIntervals(-10, 900, 890)).toThrow(/Duração inválida/i);
    expect(() => computeMuxEpisodeClipIntervals(600, -0.5, 599.5)).toThrow(/Duração inválida/i);
    expect(() => computeMuxEpisodeClipIntervals(600, 900, -1500)).toThrow(/Duração real do asset inválida/i);
    expect(() => buildMuxHlsUrl(OBSERVED_PLAYBACK_ID, -5, 100)).toThrow(/não pode ser negativo/i);
  });

  it('5. rejeita NaN, Infinity e -Infinity', () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => computeMuxEpisodeClipIntervals(invalid, 900, 900)).toThrow(/Duração inválida/i);
      expect(() => computeMuxEpisodeClipIntervals(600, invalid, 600)).toThrow(/Duração inválida/i);
      expect(() => computeMuxEpisodeClipIntervals(600, 900, invalid)).toThrow(/Duração real do asset inválida/i);
      expect(() => buildMuxHlsUrl(OBSERVED_PLAYBACK_ID, invalid, 100)).toThrow(/não numérico\/finito/i);
      expect(() => buildMuxHlsUrl(OBSERVED_PLAYBACK_ID, 0, invalid)).toThrow(/não numérico\/finito/i);
    }
  });

  it('6. rejeita duração total incompatível com a duração real do asset Mux', () => {
    expect(() =>
      buildValidatedMuxMirrorClips({
        playbackId: OBSERVED_PLAYBACK_ID,
        assetStatus: 'ready',
        duration1: 1200,
        duration2: 1500,
        combinedDuration: 2700,
        assetDuration: 2400, // 300s menor que 2700s
      })
    ).toThrow(/ultrapassa a duração real do asset/i);

    expect(() =>
      buildValidatedMuxMirrorClips({
        playbackId: OBSERVED_PLAYBACK_ID,
        assetStatus: 'ready',
        duration1: 1200,
        duration2: 1500,
        combinedDuration: 2700,
        assetDuration: 3000, // 300s maior que 2700s
      })
    ).toThrow(/diverge da soma esperada/i);
  });

  it('7. rejeita intervalos sobrepostos ou invertidos', () => {
    expect(() => buildMuxHlsUrl(OBSERVED_PLAYBACK_ID, 500, 500)).toThrow(/deve ser maior que asset_start_time/i);
    expect(() => buildMuxHlsUrl(OBSERVED_PLAYBACK_ID, 900, 600)).toThrow(/deve ser maior que asset_start_time/i);
    expect(
      parseMuxHlsClipParams(`https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=500&asset_end_time=400`)
    ).toBeNull();
    expect(
      parseMuxHlsClipParams(`https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=500&asset_end_time=500`)
    ).toBeNull();
  });

  it('8. persiste ambos os links HLS e associações na mesma transação atômica', async () => {
    const { sql, transactionSpy, executedStatements } = createTxMock();

    const committed = await commitMuxMirrorCompletion({
      sql,
      jobId: 'job_atomic_1',
      episodeId1: 'ep_1',
      episodeId2: 'ep_2',
      leaseToken: 'lease_atomic_1',
      muxAssetId: 'asset_atomic_1',
      playbackId: OBSERVED_PLAYBACK_ID,
      assetStatus: 'ready',
      duration1: 10.033,
      duration2: 10.034,
      combinedDuration: 20.067,
      assetDuration: 20.067,
    });

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(executedStatements.some((q) => q.startsWith('INSERT INTO public.mux_assets'))).toBe(true);
    expect(executedStatements.filter((q) => q.startsWith('INSERT INTO public.mux_asset_episodes'))).toHaveLength(2);
    expect(executedStatements.filter((q) => q.startsWith('UPDATE public.player_episodes'))).toHaveLength(2);
    expect(executedStatements.some((q) => q.includes("SET status = 'ready'"))).toBe(true);
    expect(executedStatements.some((q) => q.includes('newer.created_at >'))).toBe(true);
    expect(committed.hls1).not.toBe(committed.hls2);
  });

  it('9. falha de validação ou job mais recente bloqueia conclusão do job no Neon', async () => {
    const invalidMock = createTxMock();
    await expect(
      commitMuxMirrorCompletion({
        sql: invalidMock.sql,
        jobId: 'job_invalid_asset_dur',
        episodeId1: 'ep_1',
        episodeId2: 'ep_2',
        leaseToken: 'lease_1',
        muxAssetId: 'asset_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        assetStatus: 'ready',
        duration1: 10,
        duration2: 10,
        combinedDuration: 20,
        assetDuration: undefined,
      })
    ).rejects.toThrow(/Duração real do asset Mux ausente/i);
    expect(invalidMock.transactionSpy).not.toHaveBeenCalled();

    const staleJobMock = createTxMock({ failCompletionGuard: true });
    await expect(
      commitMuxMirrorCompletion({
        sql: staleJobMock.sql,
        jobId: 'job_stale_1',
        episodeId1: 'ep_1',
        episodeId2: 'ep_2',
        leaseToken: 'lease_stale_1',
        muxAssetId: 'asset_1',
        playbackId: OBSERVED_PLAYBACK_ID,
        assetStatus: 'ready',
        duration1: 10,
        duration2: 10,
        combinedDuration: 20,
        assetDuration: 20,
      })
    ).rejects.toThrow(/job mais recente|Fencing token/i);
  });

  it('10. recupera asset existente sem novo upload a partir das fontes originais e aborta se faltar metadado', async () => {
    const { sql, transactionSpy } = createTxMock();

    const sqlReader = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs')) {
          return [
            {
              id: 'job_recover_1',
              status: 'ready',
              episode_id_1: 'ep_a',
              episode_id_2: 'ep_b',
              source_url_1: 'https://cdn.example.com/ep_a.mp4',
              source_url_2: 'https://cdn.example.com/ep_b.mp4',
              worker_lease_token: null,
              video_1_duration: null,
              video_2_duration: null,
              mux_asset_id: 'asset_existing_123',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        if (q.includes('FROM public.mux_asset_episodes')) {
          return [];
        }
        return [];
      }),
      { transaction: sql.transaction }
    );

    const probeSpy = vi
      .fn()
      .mockResolvedValueOnce(10.033)
      .mockResolvedValueOnce(10.034);

    // Dry-run primeiro: valida tudo sem persistir
    const dryRes = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_existing_123',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(dryRes.ok).toBe(true);
    expect(dryRes.persisted).toBe(false);
    expect(dryRes.hls1).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=10.033`
    );
    expect(dryRes.hls2).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=10.033&asset_end_time=20.067`
    );
    expect(transactionSpy).not.toHaveBeenCalled();

    // Apply: persiste atomicamente sem re-upload
    const probeSpyApply = vi
      .fn()
      .mockResolvedValueOnce(10.033)
      .mockResolvedValueOnce(10.034);
    const applyRes = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: false,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_existing_123',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpyApply,
    });

    expect(applyRes.ok).toBe(true);
    expect(applyRes.persisted).toBe(true);
    expect(transactionSpy).toHaveBeenCalledTimes(1);

    // Sem metadados suficientes -> interrompe informando o dado faltante sem gravar nada
    const txBeforeAbort = transactionSpy.mock.calls.length;
    const abortRes = await recoverExistingMuxAssetMirror({
      sql: sqlReader,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: false,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_existing_123',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      // sem probeSourceDurationFn e sem durações no DB
    });

    expect(abortRes.ok).toBe(false);
    expect(abortRes.persisted).toBe(false);
    expect(abortRes.missingData).toEqual(
      expect.arrayContaining([
        'duration1 (duração real do episódio 1)',
        'duration2 (duração real do episódio 2)',
      ])
    );
    expect(transactionSpy).toHaveBeenCalledTimes(txBeforeAbort);
  });

  it('11. garante que os dois links compartilham o mesmo Playback ID com intervalos diferentes e leitura correta em getMuxMirrorJobByIdDb', async () => {
    let executedSelectJobQuery = '';
    const sqlMock = vi.fn(async (strings: TemplateStringsArray) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      if (q.includes('FROM public.mux_mirror_jobs')) {
        executedSelectJobQuery = q;
        return [
          {
            id: 'job_db_read_1',
            status: 'ready',
            episode_id_1: 'ep_10',
            episode_id_2: 'ep_20',
            source_url_1: 'https://cdn.example.com/10.mp4',
            source_url_2: 'https://cdn.example.com/20.mp4',
            attempt_count: 1,
            max_attempts: 3,
            error_message: null,
            progress_percent: 100,
            video_1_duration: '10.033', // numeric do PostgreSQL vem como string
            video_2_duration: '10.034',
            mux_asset_id: 'asset_db_1',
            mux_playback_id: OBSERVED_PLAYBACK_ID,
            created_at: '2026-12-03T00:00:00Z',
            updated_at: '2026-12-03T00:01:00Z',
            completed_at: '2026-12-03T00:01:00Z',
          },
        ];
      }
      if (q.includes('FROM public.mux_assets')) {
        return [{ duration_seconds: '20.067' }];
      }
      if (q.includes('FROM public.mux_asset_episodes')) {
        return [
          { player_episode_id: 'ep_10', clip_start_seconds: '0', clip_end_seconds: '10.033' },
          { player_episode_id: 'ep_20', clip_start_seconds: '10.033', clip_end_seconds: '20.067' },
        ];
      }
      if (q.includes('FROM public.player_episodes')) {
        return [
          {
            id: 'ep_10',
            title: 'Episódio 10',
            video_url: `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=10.033`,
          },
          {
            id: 'ep_20',
            title: 'Episódio 20',
            video_url: `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=10.033&asset_end_time=20.067`,
          },
        ];
      }
      return [];
    });

    const jobView = await getMuxMirrorJobByIdDb('job_db_read_1', sqlMock);

    expect(executedSelectJobQuery).toContain('video_1_duration');
    expect(executedSelectJobQuery).toContain('video_2_duration');
    expect(jobView).not.toBeNull();
    expect(jobView!.intervals_valid).toBe(true);
    expect(jobView!.validation_error).toBeNull();
    expect(jobView!.video_1_duration).toBe(10.033);
    expect(jobView!.video_2_duration).toBe(10.034);
    expect(jobView!.hls_url_1).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=10.033`
    );
    expect(jobView!.hls_url_2).toBe(
      `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=10.033&asset_end_time=20.067`
    );
    expect(jobView!.hls_url_1).not.toBe(jobView!.hls_url_2);
  });

  it('12. REGRESSÃO CRÍTICA: dois links com asset_start_time=0&asset_end_time=0 nunca podem ser considerados sucesso', () => {
    const brokenUrl = `https://stream.mux.com/${OBSERVED_PLAYBACK_ID}.m3u8?asset_start_time=0&asset_end_time=0`;
    expect(parseMuxHlsClipParams(brokenUrl)).toBeNull();

    // Caso A: job sem video_1_duration/video_2_duration (exatamente o bug observado antes da correção)
    const missingDurationView = buildValidatedMuxJobView({
      job: {
        id: 'job_bug_0_0',
        status: 'ready',
        episode_id_1: 'ep_1',
        episode_id_2: 'ep_2',
        source_url_1: 'https://cdn.example.com/1.mp4',
        source_url_2: 'https://cdn.example.com/2.mp4',
        mux_asset_id: 'asset_bug',
        mux_playback_id: OBSERVED_PLAYBACK_ID,
      },
    });
    expect(missingDurationView.intervals_valid).toBe(false);
    expect(missingDurationView.validation_error).toMatch(/ausentes ou zeradas/i);
    expect(missingDurationView.hls_url_1).toBeNull();
    expect(missingDurationView.hls_url_2).toBeNull();
    expect(missingDurationView.episodes_clips).toHaveLength(0);

    // Caso B: player_episodes gravado com asset_start_time=0&asset_end_time=0
    const persistedZeroLinksView = buildValidatedMuxJobView({
      job: {
        id: 'job_persisted_0_0',
        status: 'ready',
        episode_id_1: 'ep_1',
        episode_id_2: 'ep_2',
        source_url_1: 'https://cdn.example.com/1.mp4',
        source_url_2: 'https://cdn.example.com/2.mp4',
        video_1_duration: '10',
        video_2_duration: '10',
        mux_asset_id: 'asset_bug_2',
        mux_playback_id: OBSERVED_PLAYBACK_ID,
      },
      episodeRows: [
        { id: 'ep_1', title: 'Ep 1', video_url: brokenUrl },
        { id: 'ep_2', title: 'Ep 2', video_url: brokenUrl },
      ],
    });
    expect(persistedZeroLinksView.intervals_valid).toBe(false);
    expect(persistedZeroLinksView.validation_error).toMatch(/intervalo inválido\/zerado/i);
    expect(persistedZeroLinksView.hls_url_1).toBeNull();
    expect(persistedZeroLinksView.hls_url_2).toBeNull();
  });
});

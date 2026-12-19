import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REMOTE_CONTROL_DIAG_MAX_DURATION_MS,
  computeForwardBufferSeconds,
  createRemoteControlDiagCollector,
  detectRemoteControlDeliveryPath,
  extractSanitizedBufferedRanges,
  formatRemoteControlDiagnosticReport,
  scrubSensitiveDiagnosticText,
  type VideoBufferedLike,
  type VideoElementSnapshotInput,
} from '@/lib/remote-control-diagnostics';

const SAMPLE_REMOTE_CONTROL_URL =
  'https://a72.filevideo1.com/remote_control.php?time=1766000000&cv=SECRET_CV&lr=0&cv2=SECRET_CV2&file=%2Fvideos%2Fanime%2Fep01.mp4&cv3=SECRET_CV3&cv4=SECRET_CV4';

function makeBuffered(ranges: Array<[number, number]>): VideoBufferedLike {
  return {
    length: ranges.length,
    start(i: number) {
      return ranges[i][0];
    },
    end(i: number) {
      return ranges[i][1];
    },
  };
}

function makeVideo(overrides: Partial<VideoElementSnapshotInput> = {}): VideoElementSnapshotInput {
  return {
    currentTime: 60,
    duration: 1440,
    buffered: makeBuffered([[55, 78.5]]),
    readyState: 4,
    networkState: 2,
    paused: false,
    seeking: false,
    error: null,
    ...overrides,
  };
}

describe('Instrumentação de diagnóstico remote_control.php', () => {
  it('1. identifica corretamente direct, cloudflare_worker, node_proxy e unknown sem inventar resultado', () => {
    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'direct',
        runtimeUrl: SAMPLE_REMOTE_CONTROL_URL,
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('direct');

    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'proxy',
        runtimeUrl: '/api/proxy/stream?url=https%3A%2F%2Fa72.filevideo1.com%2Fremote_control.php&exp=1&sig=abc',
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('node_proxy');

    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'proxy',
        runtimeUrl:
          'https://hikari.example/api/proxy/stream?url=https%3A%2F%2Fa72.filevideo1.com%2Fremote_control.php&exp=1&sig=abc',
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('node_proxy');

    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'proxy',
        runtimeUrl:
          'https://hikari-proxy.workers.dev/api/proxy/stream?url=https%3A%2F%2Fa72.filevideo1.com%2Fremote_control.php&exp=1&sig=abc',
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('cloudflare_worker');

    // Sem pageOrigin em URL absoluta de proxy -> unknown (não inventa)
    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'proxy',
        runtimeUrl: 'https://hikari-proxy.workers.dev/api/proxy/stream?exp=1&sig=abc',
        pageOrigin: null,
      })
    ).toBe('unknown');

    // URL ausente, inválida ou estratégia proxy sem rota /api/proxy/stream -> unknown
    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'proxy',
        runtimeUrl: '',
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('unknown');
    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'proxy',
        runtimeUrl: 'https://cdn.example.com/other/path.mp4',
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('unknown');
    expect(
      detectRemoteControlDeliveryPath({
        runtimeStrategy: 'direct',
        runtimeUrl: 'https://cdn.example.com/videos/ep01.mp4',
        pageOrigin: 'https://hikari.example',
      })
    ).toBe('unknown');
  });

  it('2. calcula forwardBufferSec e bufferedRanges com segurança', () => {
    const buffered = makeBuffered([
      [0, 32.456],
      [240, 268.129],
    ]);
    expect(extractSanitizedBufferedRanges(buffered)).toEqual([
      [0, 32.46],
      [240, 268.13],
    ]);
    expect(computeForwardBufferSeconds(buffered, 245)).toBe(23.13);
    expect(computeForwardBufferSeconds(buffered, 100)).toBe(0);
    expect(computeForwardBufferSeconds(null, 10)).toBe(0);
  });

  it('3. coleta eventos, intervalos de progress, amostras de 1s, tempo sem avanço/buffer e seeks', () => {
    let clockMs = 1000;
    const collector = createRemoteControlDiagCollector({
      deliveryMode: 'node_proxy',
      nowMs: () => clockMs,
      nowIso: () => new Date(Date.UTC(2026, 11, 18, 12, 0, Math.floor(clockMs / 1000))).toISOString(),
    });

    collector.start('node_proxy');
    collector.recordSeekStart(60, 240, makeVideo({ currentTime: 60 }));

    clockMs += 50;
    collector.recordEvent('seeking', makeVideo({ currentTime: 240, seeking: true, buffered: makeBuffered([[240, 240.5]]) }));

    clockMs += 200;
    collector.recordEvent('progress', makeVideo({ currentTime: 240, buffered: makeBuffered([[240, 245]]) }));

    clockMs += 1000;
    const secondProgress = collector.recordEvent(
      'progress',
      makeVideo({ currentTime: 240, buffered: makeBuffered([[240, 250]]) })
    );
    expect(secondProgress?.progressIntervalMs).toBe(1000);

    clockMs += 400;
    collector.recordEvent('seeked', makeVideo({ currentTime: 240, seeking: false, buffered: makeBuffered([[240, 250]]) }));

    clockMs += 300;
    collector.recordEvent('waiting', makeVideo({ currentTime: 240, buffered: makeBuffered([[240, 242]]) }));

    clockMs += 500;
    const playingEv = collector.recordEvent(
      'playing',
      makeVideo({ currentTime: 240, buffered: makeBuffered([[240, 252]]) })
    );
    expect(playingEv?.seekToPlayingMs).toBe(2450);

    // Amostra durante reprodução é coletada
    clockMs += 1000;
    const sample1 = collector.recordSample(
      makeVideo({ currentTime: 241, paused: false, buffered: makeBuffered([[240, 252]]) }),
      { onlyWhenPlaying: true }
    );
    expect(sample1).not.toBeNull();
    expect(sample1?.msSinceLastProgress).toBe(2200);
    expect(sample1?.msSinceLastBufferIncrease).toBe(1000);

    // Amostra pausada é ignorada com onlyWhenPlaying: true
    clockMs += 1000;
    const pausedSample = collector.recordSample(makeVideo({ paused: true }), { onlyWhenPlaying: true });
    expect(pausedSample).toBeNull();

    // Avanço parado por 2s
    clockMs += 1000;
    const stalledSample = collector.recordSample(
      makeVideo({ currentTime: 241, paused: false, buffered: makeBuffered([[240, 252]]) }),
      { onlyWhenPlaying: true }
    );
    expect(stalledSample?.msSinceLastTimeAdvance).toBe(2000);

    // Eventos restantes obrigatórios
    for (const ev of ['play', 'stalled', 'suspend', 'abort', 'error'] as const) {
      collector.recordEvent(
        ev,
        makeVideo({
          currentTime: 241,
          error: ev === 'error' ? { code: 2 } : null,
        })
      );
    }

    const snap = collector.getSnapshot();
    expect(snap.source).toBe('remote_control.php');
    expect(snap.deliveryMode).toBe('node_proxy');
    expect(snap.seeks).toHaveLength(1);
    expect(snap.seeks[0].seekToSeekedMs).toBe(1650);
    expect(snap.seeks[0].seekToPlayingMs).toBe(2450);
    expect(snap.seeks[0].stallCountAfterSeek).toBe(2);
    expect(snap.errors).toHaveLength(2);
    expect(snap.samples).toHaveLength(2);
    expect(snap.serverCorrelationLogTag).toBe('[Hikari Player Proxy MP4][remote_control]');
  });

  it('4. respeita limite de 10 minutos e limita memória com ring cap', () => {
    let clockMs = 0;
    const collector = createRemoteControlDiagCollector({
      deliveryMode: 'direct',
      maxEvents: 3,
      maxSamples: 2,
      nowMs: () => clockMs,
    });
    collector.start('direct');

    for (let i = 0; i < 5; i++) {
      clockMs += 1000;
      collector.recordEvent('progress', makeVideo({ currentTime: i }));
      collector.recordSample(makeVideo({ currentTime: i }), { onlyWhenPlaying: true });
    }
    expect(collector.getSnapshot().events).toHaveLength(3);
    expect(collector.getSnapshot().droppedEvents).toBe(2);
    expect(collector.getSnapshot().samples).toHaveLength(2);
    expect(collector.getSnapshot().droppedSamples).toBe(3);

    // Avança para 10 minutos -> para automaticamente
    clockMs = REMOTE_CONTROL_DIAG_MAX_DURATION_MS + 1;
    expect(collector.checkTimeLimit()).toBe(true);
    expect(collector.isCollecting()).toBe(false);
    expect(collector.getSnapshot().stopReason).toBe('max_duration_10m');
    expect(collector.recordSample(makeVideo({ currentTime: 600 }))).toBeNull();
  });

  it('5. limpa e interrompe coleta ao desmontar ou mudar de fonte', () => {
    const collector = createRemoteControlDiagCollector({ deliveryMode: 'cloudflare_worker' });
    collector.start('cloudflare_worker');
    collector.recordEvent('playing', makeVideo());
    expect(collector.isCollecting()).toBe(true);

    collector.stop('unmount');
    expect(collector.isCollecting()).toBe(false);
    expect(collector.getSnapshot().stopReason).toBe('unmount');

    collector.start('cloudflare_worker');
    collector.stop('source_changed');
    expect(collector.isCollecting()).toBe(false);
    expect(collector.getSnapshot().stopReason).toBe('source_changed');

    collector.clear();
    const snap = collector.getSnapshot();
    expect(snap.events).toHaveLength(0);
    expect(snap.samples).toHaveLength(0);
    expect(snap.seeks).toHaveLength(0);
    expect(snap.errors).toHaveLength(0);

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain("rcDiagCollectorRef.current.stop('unmount')");
    expect(playerSource).toContain("rcDiagCollectorRef.current.stop('source_changed')");
    expect(playerSource).toContain('window.clearInterval(timer)');
  });

  it('6. relatório nunca expõe URLs, query strings, tokens, cookies ou cabeçalhos de autenticação', () => {
    expect(scrubSensitiveDiagnosticText(SAMPLE_REMOTE_CONTROL_URL)).not.toContain('SECRET_CV');
    expect(scrubSensitiveDiagnosticText(SAMPLE_REMOTE_CONTROL_URL)).not.toContain('https://');
    expect(scrubSensitiveDiagnosticText('cookie: session=abc123 authorization: Bearer xyz')).not.toContain(
      'abc123'
    );

    const collector = createRemoteControlDiagCollector({ deliveryMode: 'cloudflare_worker' });
    collector.start('cloudflare_worker');
    collector.recordSeekStart(10, 120, makeVideo({ currentTime: 10 }));
    collector.recordEvent('playing', makeVideo({ currentTime: 120 }));
    collector.recordSample(makeVideo({ currentTime: 121 }), { onlyWhenPlaying: true });
    collector.recordEvent('error', makeVideo({ currentTime: 121, error: { code: 2 } }));

    const report = formatRemoteControlDiagnosticReport(collector.getSnapshot());
    expect(report).toContain('"source": "remote_control.php"');
    expect(report).toContain('"deliveryMode": "cloudflare_worker"');
    expect(report).toContain('"uncollectedData"');
    expect(report).not.toContain('http://');
    expect(report).not.toContain('https://');
    expect(report).not.toContain('SECRET_CV');
    expect(report).not.toContain('filevideo1');
    expect(report).not.toContain('sig=');
    expect(report).not.toContain('token=');
    expect(report).not.toContain('cookie:');
    expect(report).not.toContain('authorization:');

    const parsed = JSON.parse(report) as Record<string, unknown>;
    expect(parsed.source).toBe('remote_control.php');
    expect(parsed.deliveryMode).toBe('cloudflare_worker');
  });

  it('7. painel e coleta ficam restritos a remote_control.php sem alterar outras fontes ou reprodução', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toContain(
      "const isRemoteControlVideoActive =\n    resolvedRuntime?.mode === 'video' && runtimeSource?.provider === 'remote_control';"
    );
    expect(playerSource).toContain('{isRemoteControlVideoActive && (');
    expect(playerSource).toContain('Diagnóstico da fonte');

    // Garante que o bloco de diagnóstico não invoca métodos de controle de reprodução
    const diagHandlersMatch = playerSource.match(
      /const handleStartRcDiag = useCallback\([\s\S]*?const syncBufferedSegments/
    );
    expect(diagHandlersMatch?.[0]).toBeTruthy();
    expect(diagHandlersMatch?.[0]).not.toContain('.play(');
    expect(diagHandlersMatch?.[0]).not.toContain('.pause(');
    expect(diagHandlersMatch?.[0]).not.toContain('.load(');
    expect(diagHandlersMatch?.[0]).not.toContain('.currentTime =');
  });
});

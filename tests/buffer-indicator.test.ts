import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  areBufferedSegmentsEqual,
  extractBufferedSegments,
  isTimeInBufferedRanges,
  type TimeRangesLike,
} from '@/lib/buffer-indicator';

function makeTimeRanges(ranges: Array<[number, number]>): TimeRangesLike {
  return {
    length: ranges.length,
    start(index: number) {
      if (index < 0 || index >= ranges.length) {
        throw new RangeError('Index out of bounds');
      }
      return ranges[index][0];
    },
    end(index: number) {
      if (index < 0 || index >= ranges.length) {
        throw new RangeError('Index out of bounds');
      }
      return ranges[index][1];
    },
  };
}

describe('Hikari Player — Indicador visual de buffer e aproveitamento no seek', () => {
  it('1. retorna lista vazia quando o buffer está vazio ou a duração é inválida', () => {
    expect(extractBufferedSegments(null, 100)).toEqual([]);
    expect(extractBufferedSegments(undefined, 100)).toEqual([]);
    expect(extractBufferedSegments(makeTimeRanges([]), 100)).toEqual([]);
    expect(extractBufferedSegments(makeTimeRanges([[0, 20]]), 0)).toEqual([]);
    expect(extractBufferedSegments(makeTimeRanges([[0, 20]]), Number.NaN)).toEqual([]);
  });

  it('2. calcula corretamente buffer parcial contínuo', () => {
    const segments = extractBufferedSegments(makeTimeRanges([[0, 30]]), 120);
    expect(segments).toHaveLength(1);
    expect(segments[0].startSeconds).toBe(0);
    expect(segments[0].endSeconds).toBe(30);
    expect(segments[0].leftPct).toBe(0);
    expect(segments[0].widthPct).toBe(25);
  });

  it('3. respeita intervalos separados de buffer sem preencher lacunas não carregadas', () => {
    const segments = extractBufferedSegments(
      makeTimeRanges([
        [0, 20],
        [60, 85],
      ]),
      100
    );

    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({
      startSeconds: 0,
      endSeconds: 20,
      leftPct: 0,
      widthPct: 20,
    });
    expect(segments[1]).toMatchObject({
      startSeconds: 60,
      endSeconds: 85,
      leftPct: 60,
      widthPct: 25,
    });
  });

  it('4. ordena, limita à duração total e mescla apenas micro-lacunas de alinhamento A/V (<= 0.35s) sem inventar buffer', () => {
    const segments = extractBufferedSegments(
      makeTimeRanges([
        [50, 75],
        [-5, 10],
        [10.03, 18],
        [18.22, 25],
        [95, 130],
      ]),
      100
    );

    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({ leftPct: 0, widthPct: 25 });
    expect(segments[1]).toMatchObject({ leftPct: 50, widthPct: 25 });
    expect(segments[2]).toMatchObject({ leftPct: 95, widthPct: 5 });

    // Lacuna real (> 0.35s) entre fragmentos não deve ser preenchida artificialmente
    const gapped = extractBufferedSegments(
      makeTimeRanges([
        [0, 12],
        [14, 30],
      ]),
      100
    );
    expect(gapped).toHaveLength(2);
    expect(gapped[0]).toMatchObject({ leftPct: 0, widthPct: 12 });
    expect(gapped[1].leftPct).toBeCloseTo(14, 5);
    expect(gapped[1].widthPct).toBeCloseTo(16, 5);
  });

  it('5. detecta se o destino do seek está em trecho já carregado (incluindo intervalos separados e fim do vídeo)', () => {
    const ranges = makeTimeRanges([
      [0, 30],
      [120, 180],
    ]);

    expect(isTimeInBufferedRanges(ranges, 15, 300)).toBe(true);
    expect(isTimeInBufferedRanges(ranges, 150, 300)).toBe(true);

    // Fora do buffer (lacuna entre 30 e 120, ou após 180)
    expect(isTimeInBufferedRanges(ranges, 60, 300)).toBe(false);
    expect(isTimeInBufferedRanges(ranges, 200, 300)).toBe(false);

    // Muito próximo da borda final do trecho carregado (< 0.5s de folga) -> recarrega próximo segmento
    expect(isTimeInBufferedRanges(ranges, 29.8, 300)).toBe(false);

    // Perto do fim do episódio quando buffer já alcançou o final
    const endRanges = makeTimeRanges([[270, 300]]);
    expect(isTimeInBufferedRanges(endRanges, 299.8, 300)).toBe(true);

    expect(isTimeInBufferedRanges(null, 10, 300)).toBe(false);
  });

  it('6. evita re-renderizações desnecessárias comparando intervalos e detecta mudança de duração', () => {
    const a = extractBufferedSegments(makeTimeRanges([[0, 20]]), 100);
    const b = extractBufferedSegments(makeTimeRanges([[0, 20.02]]), 100);
    const c = extractBufferedSegments(makeTimeRanges([[0, 24]]), 100);
    const d = extractBufferedSegments(makeTimeRanges([[0, 20]]), 200);

    expect(areBufferedSegmentsEqual(a, b)).toBe(true);
    expect(areBufferedSegmentsEqual(a, c)).toBe(false);
    expect(areBufferedSegmentsEqual(a, d)).toBe(false);
  });

  it('7. integra eventos sem polling de buffer, renderiza linha contínua sem pontos isolados e preserva performSeek/HLS', () => {
    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );

    // Usa eventos oficiais de mídia e HLS sem polling para sincronizar buffer
    expect(playerSource).toContain('onLoadedData={(e) => {');
    expect(playerSource).toContain('onDurationChange={(e) => {');
    expect(playerSource).toContain('onProgress={(e) => {');
    expect(playerSource).toContain('onCanPlay={(e) => {');
    expect(playerSource).toContain('onCanPlayThrough={(e) => {');
    expect(playerSource).toContain('onPlaying={(e) => {');
    expect(playerSource).toContain('onWaiting={(e) => {');
    expect(playerSource).toContain('onStalled={(e) => {');
    expect(playerSource).toContain('onSeeking={(e) => {');
    expect(playerSource).toContain('onSeeked={(e) => {');
    expect(playerSource).toContain('syncBufferedSegments(e.currentTarget)');
    expect(playerSource).toContain('Hls.Events.FRAG_BUFFERED');
    expect(playerSource).toContain('Hls.Events.BUFFER_APPENDED');
    expect(playerSource).toContain('data-buffer-segment="true"');

    // Segmentos de buffer não usam rounded-full individual nem key instável (evita bolinhas isoladas)
    expect(playerSource).toMatch(
      /data-buffer-segment="true"\s+className="absolute inset-y-0 transition-\[width\]/
    );
    expect(playerSource).not.toMatch(
      /data-buffer-segment="true"[\s\S]{0,120}rounded-full/
    );

    // Aproveita buffer existente no seek e preserva stopLoad/startLoad fora do buffer
    expect(playerSource).toContain('isTimeInBufferedRanges(');
    expect(playerSource).toContain("if (!alreadyBuffered && hls && !isRedundantRapidSeek)");
    expect(playerSource).toContain("if (typeof hls.stopLoad === 'function')");
    expect(playerSource).toContain("if (!alreadyBuffered && hls && !isRedundantRapidSeek && typeof hls.startLoad === 'function')");
    expect(playerSource).toContain('hls.startLoad(clamped)');

    // Preserva parâmetros seguros de HLS.js sem aumentar buffer indiscriminadamente
    expect(playerSource).toContain('maxBufferLength: 15');
    expect(playerSource).toContain('maxMaxBufferLength: 40');
    expect(playerSource).toContain('backBufferLength: 30');
    expect(playerSource).toContain('startFragPrefetch: true');

    // Ausência de Watchdog e nenhum setInterval dentro de syncBufferedSegments
    expect(playerSource).not.toContain('Watchdog');
    const syncFnMatch = playerSource.match(/const syncBufferedSegments = useCallback\([\s\S]*?\}, \[\]\);/);
    expect(syncFnMatch?.[0]).toBeTruthy();
    expect(syncFnMatch?.[0]).not.toContain('setInterval');
  });
});

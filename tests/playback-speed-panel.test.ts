import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clampPlaybackRate,
  DEFAULT_PLAYBACK_RATE,
  formatPlaybackRate,
  getPlaybackRatePercent,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
} from '@/components/EpisodePlayer';

describe('Hikari Player — Painel de velocidade de reprodução', () => {
  const playerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
    'utf8'
  );

  it('1. define faixa contínua de 0.25x a 2.25x com padrão 1x e passo fino', () => {
    expect(MIN_PLAYBACK_RATE).toBe(0.25);
    expect(DEFAULT_PLAYBACK_RATE).toBe(1);
    expect(MAX_PLAYBACK_RATE).toBe(2.25);
    expect(PLAYBACK_RATE_STEP).toBe(0.01);
  });

  it('2. normaliza e formata corretamente 0.25x, 0.5x, 1x, 1.5x, 2x e 2.25x e valores fora do limite', () => {
    const cases: Array<[number, number, string]> = [
      [0.25, 0.25, '0.25x'],
      [0.5, 0.5, '0.5x'],
      [1, 1, '1x'],
      [1.5, 1.5, '1.5x'],
      [2, 2, '2x'],
      [2.25, 2.25, '2.25x'],
      [0.1, 0.25, '0.25x'],
      [3.5, 2.25, '2.25x'],
      [Number.NaN, 1, '1x'],
    ];

    for (const [input, expectedRate, expectedLabel] of cases) {
      expect(clampPlaybackRate(input)).toBe(expectedRate);
      expect(formatPlaybackRate(input)).toBe(expectedLabel);
    }
  });

  it('3. posiciona corretamente o preenchimento e o indicador Normal (1x = 37.5%) no slider', () => {
    expect(getPlaybackRatePercent(0.25)).toBe(0);
    expect(getPlaybackRatePercent(0.5)).toBeCloseTo(12.5, 5);
    expect(getPlaybackRatePercent(1)).toBeCloseTo(37.5, 5);
    expect(getPlaybackRatePercent(1.5)).toBeCloseTo(62.5, 5);
    expect(getPlaybackRatePercent(2)).toBeCloseTo(87.5, 5);
    expect(getPlaybackRatePercent(2.25)).toBe(100);
  });

  it('4. renderiza painel sobreposto escuro/translúcido/desfocado com cabeçalho, slider roxo #a855f7 e indicadores 0.25x / Normal / 2.25x', () => {
    expect(playerSource).toContain('data-speed-panel');
    expect(playerSource).toContain('data-speed-value');
    expect(playerSource).toContain('data-speed-track-fill');
    expect(playerSource).toContain('data-speed-thumb');
    expect(playerSource).toContain('backdrop-blur-xl');
    expect(playerSource).toContain('bg-[#11151E]/92');
    expect(playerSource).toContain('bg-[#a855f7]');
    expect(playerSource).toContain('text-[#a855f7]');
    expect(playerSource).toContain('0.25x');
    expect(playerSource).toContain('Normal');
    expect(playerSource).toContain('2.25x');
    expect(playerSource).toContain('aria-label="Velocidade de reprodução"');
    expect(playerSource).toContain('w-[min(260px,calc(100vw-2.5rem))] sm:w-[292px]');
    expect(playerSource).toContain('touch-none');
  });

  it('5. preserva a velocidade ao fechar/reabrir o painel e aplica diretamente em video.playbackRate e Video.js sem desmontar HLS ou MP4', () => {
    const changeFnStart = playerSource.indexOf('const changePlaybackRate = useCallback(');
    const changeFnEnd = playerSource.indexOf('const selectQuality = useCallback(', changeFnStart);
    const changeFnBody = playerSource.slice(changeFnStart, changeFnEnd);

    expect(changeFnBody).toContain('clampPlaybackRate(rate)');
    expect(changeFnBody).toContain('setPlaybackRate(clamped)');
    expect(changeFnBody).toContain('videoRef.current.playbackRate = clamped');
    expect(changeFnBody).toContain('vjsPlayer.playbackRate(clamped)');
    // Ajustar o slider não deve fechar o painel
    expect(changeFnBody).not.toContain('setSettingsMenuOpen(false)');

    // Ao abrir o menu de configurações, não reseta playbackRate
    const openBtnMatch = playerSource.match(/if \(next\) setSettingsSubmenu\('main'\);/);
    expect(openBtnMatch).not.toBeNull();
    expect(playerSource).not.toMatch(/setSettingsMenuOpen\(false\);\s*setPlaybackRate\(/);

    // Efeito separado de playbackRate preservado para HLS e MP4
    expect(playerSource).toMatch(
      /video\.playbackRate\s*=\s*playbackRate[\s\S]*?\}, \[playbackRate, resolvedRuntime\]\);/
    );
    expect(playerSource).toContain('video.playbackRate = playbackRateRef.current;');
    expect(playerSource).toContain('v.playbackRate = playbackRateRef.current;');

    // Menu principal exibe o valor atual formatado
    expect(playerSource).toContain('{formatPlaybackRate(playbackRate)}');
  });
});

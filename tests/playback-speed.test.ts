import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EpisodePlayer } from '@/components/EpisodePlayer';
import {
  DEFAULT_PLAYBACK_RATE,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
  clampPlaybackRate,
  formatPlaybackRate,
  getPlaybackRatePercent,
} from '@/lib/playback-speed';

describe('Hikari Player — Painel de Velocidade (0.25x a 2.25x)', () => {
  const playerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
    'utf8'
  );

  it('1. valida limites mínimo (0.25x), padrão (1x), máximo (2.25x) e todas as velocidades obrigatórias', () => {
    expect(MIN_PLAYBACK_RATE).toBe(0.25);
    expect(DEFAULT_PLAYBACK_RATE).toBe(1);
    expect(MAX_PLAYBACK_RATE).toBe(2.25);
    expect(PLAYBACK_RATE_STEP).toBe(0.05);

    const requiredSpeeds = [0.25, 0.5, 1, 1.5, 2, 2.25] as const;
    for (const speed of requiredSpeeds) {
      expect(clampPlaybackRate(speed)).toBe(speed);
      expect(formatPlaybackRate(speed)).toBe(`${speed}x`);
      // Cada velocidade obrigatória deve ser alcançável em passos exatos de 0.05 a partir de 0.25
      const steps = (speed - MIN_PLAYBACK_RATE) / PLAYBACK_RATE_STEP;
      expect(Number.isInteger(Number(steps.toFixed(6)))).toBe(true);
    }

    // Normalização de precisão flutuante e clamp nos extremos
    expect(clampPlaybackRate(0.25 + 0.05 * 3)).toBe(0.4);
    expect(formatPlaybackRate(0.25 + 0.05 * 3)).toBe('0.4x');
    expect(clampPlaybackRate(0.1)).toBe(0.25);
    expect(clampPlaybackRate(3.5)).toBe(2.25);
    expect(clampPlaybackRate(Number.NaN)).toBe(1);
    expect(clampPlaybackRate(Number.POSITIVE_INFINITY)).toBe(1);

    // Porcentagens esperadas na barra do slider
    expect(getPlaybackRatePercent(0.25)).toBe(0);
    expect(getPlaybackRatePercent(0.5)).toBeCloseTo(12.5, 5);
    expect(getPlaybackRatePercent(1)).toBeCloseTo(37.5, 5);
    expect(getPlaybackRatePercent(1.5)).toBeCloseTo(62.5, 5);
    expect(getPlaybackRatePercent(2)).toBeCloseTo(87.5, 5);
    expect(getPlaybackRatePercent(2.25)).toBe(100);
  });

  it('2. reproduz fielmente o painel flutuante da referência AnimesFHD sobre o vídeo sem deslocar layout', () => {
    // Camada flutuante sobre o vídeo (position absolute dentro do stage aspect-video)
    expect(playerSource).toContain('role="dialog"');
    expect(playerSource).toContain('aria-label="Painel de velocidade"');
    expect(playerSource).toContain('data-speed-panel');
    expect(playerSource).toContain('bg-black/75 backdrop-blur-md border border-white/10');
    expect(playerSource).toContain('rounded-xl sm:rounded-2xl');

    // Posicionamento seguro acima da barra inferior e responsivo contra corte em celulares
    expect(playerSource).toContain('absolute right-2 sm:right-4 bottom-[76px] sm:bottom-[88px] z-40');
    expect(playerSource).toContain('w-[min(276px,calc(100%-1rem))] sm:w-[300px]');
    expect(playerSource).toContain('max-h-[calc(100%-82px)] sm:max-h-[calc(100%-96px)]');

    // Cabeçalho com seta de voltar + título "Velocidade" que fecha o painel e retorna ao player
    expect(playerSource).toContain('aria-label="Fechar painel de velocidade"');
    expect(playerSource).toMatch(/<ChevronLeft className="[^"]*" \/>\s*<span[^>]*>\s*Velocidade\s*<\/span>/);

    // Cartão interno com "Velocidade" à esquerda, valor atual à direita, slider roxo #a855f7 e bolinha circular
    expect(playerSource).toContain('data-testid="speed-panel-value"');
    expect(playerSource).toContain('{formattedSpeed}');
    expect(playerSource).toContain("backgroundColor: '#a855f7'");
    expect(playerSource).toContain('rounded-full bg-white border-2 border-[#a855f7]');

    // Rodapé com "0.25x" à esquerda, "Normal" centralizado e "2.25x" à direita
    expect(playerSource).toContain('grid grid-cols-3 items-center');
    expect(playerSource).toContain('onClick={() => changePlaybackRate(MIN_PLAYBACK_RATE)}');
    expect(playerSource).toContain('onClick={() => changePlaybackRate(DEFAULT_PLAYBACK_RATE)}');
    expect(playerSource).toContain('onClick={() => changePlaybackRate(MAX_PLAYBACK_RATE)}');
    expect(playerSource).toMatch(/>\s*0\.25x\s*</);
    expect(playerSource).toMatch(/>\s*Normal\s*</);
    expect(playerSource).toMatch(/>\s*2\.25x\s*</);
  });

  it('3. aplica velocidade em tempo real ao elemento de vídeo real sem fechar o painel e fecha corretamente ao voltar', () => {
    // Slider real com min=0.25, max=2.25, step=0.05 e onChange em tempo real
    expect(playerSource).toContain('type="range"');
    expect(playerSource).toContain('aria-label="Velocidade de reprodução"');
    expect(playerSource).toContain('min={MIN_PLAYBACK_RATE}');
    expect(playerSource).toContain('max={MAX_PLAYBACK_RATE}');
    expect(playerSource).toContain('step={PLAYBACK_RATE_STEP}');
    expect(playerSource).toContain('onChange={(e) => changePlaybackRate(Number(e.target.value))}');

    // changePlaybackRate atualiza estado e videoRef.current.playbackRate sem fechar o painel
    const changeRateMatch = playerSource.match(
      /const changePlaybackRate = useCallback\(([\s\S]*?)\},\s*\[reportActivity\]\s*\);/
    );
    expect(changeRateMatch).not.toBeNull();
    const changeRateBody = changeRateMatch![1];
    expect(changeRateBody).toContain('clampPlaybackRate(rate)');
    expect(changeRateBody).toContain('setPlaybackRate(nextRate)');
    expect(changeRateBody).toContain('videoRef.current.playbackRate = nextRate');
    expect(changeRateBody).not.toContain('setSettingsMenuOpen(false)');

    // Seta de voltar no painel fecha o painel e retorna ao player
    expect(playerSource).toMatch(
      /onClick=\{\(\) => \{\s*setIsHoveringControls\(false\);\s*setSettingsMenuOpen\(false\);\s*setSettingsSubmenu\('main'\);\s*reportActivity\(\);\s*\}\}\s*aria-label="Fechar painel de velocidade"/
    );
  });

  it('4. preserva a velocidade escolhida ao trocar de qualidade e não cria estado duplicado de velocidade', () => {
    // Apenas um estado playbackRate no componente
    const playbackRateStates = playerSource.match(/useState<number>\(1\)/g) ?? [];
    expect(playbackRateStates.length).toBe(1);

    // Reaplica playbackRateRef.current na restauração pós-troca de qualidade, metadata e play
    expect(playerSource).toContain('v.playbackRate = playbackRateRef.current;');
    expect(playerSource).toContain('if (v.playbackRate !== playbackRateRef.current)');
    expect(playerSource).toContain('videoRef.current.playbackRate = playbackRateRef.current;');

    // Preserva efeito dedicado sem alterar dependências do HLS.js
    expect(playerSource).toMatch(
      /video\.playbackRate\s*=\s*playbackRate[\s\S]*?\}, \[playbackRate, resolvedRuntime\]\);/
    );
  });

  it('5. renderiza EpisodePlayer sem regressão estrutural no container aspect-video', () => {
    const html = renderToStaticMarkup(
      React.createElement(EpisodePlayer, {
        title: 'Episódio 17 — Mestre da Guilda Hailenn',
        posterUrl: 'https://cdn.example.com/poster.jpg',
        sources: [
          {
            slot: 1,
            label: 'Player 1',
            rawUrl: 'https://cdn.example.com/ep17.mp4',
            resolvedUrl: 'https://cdn.example.com/ep17.mp4',
            playUrl: 'https://cdn.example.com/ep17.mp4',
            kind: 'mp4',
            provider: 'direct',
            needsProxy: false,
            requiresServerResolve: false,
            formatLabel: 'MP4',
            isMirror: false,
          },
        ],
        qualities: [
          {
            quality: '720p',
            label: '720p',
            source: {
              slot: 1,
              label: 'Player 1',
              rawUrl: 'https://cdn.example.com/ep17-720.mp4',
              resolvedUrl: 'https://cdn.example.com/ep17-720.mp4',
              playUrl: 'https://cdn.example.com/ep17-720.mp4',
              kind: 'mp4',
              provider: 'direct',
              needsProxy: false,
              requiresServerResolve: false,
              formatLabel: 'MP4',
              isMirror: false,
            },
          },
          {
            quality: '1080p',
            label: '1080p',
            source: {
              slot: 1,
              label: 'Player 1',
              rawUrl: 'https://cdn.example.com/ep17-1080.mp4',
              resolvedUrl: 'https://cdn.example.com/ep17-1080.mp4',
              playUrl: 'https://cdn.example.com/ep17-1080.mp4',
              kind: 'mp4',
              provider: 'direct',
              needsProxy: false,
              requiresServerResolve: false,
              formatLabel: 'MP4',
              isMirror: false,
            },
          },
        ],
      })
    );

    expect(html).toContain('aspect-video');
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('Clique para reproduzir');
  });
});

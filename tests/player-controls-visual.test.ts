import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Hikari Player — Ajustes Visuais dos Controles de Reprodução', () => {
  const playerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
    'utf8'
  );

  it('1. Reduz o botão central de Play na capa inicial com classes responsivas e proporções adequadas', () => {
    // Diâmetro responsivo: w-12 h-12 no mobile, sm:w-14 sm:h-14, md:w-16 md:h-16
    expect(playerSource).toMatch(/className="[^"]*w-12\s+h-12\s+sm:w-14\s+sm:h-14\s+md:w-16\s+md:h-16[^"]*rounded-full[^"]*bg-\[#a855f7\]/);

    // Ícone de Play reduzido proporcionalmente: w-5 h-5 no mobile, sm:w-6 sm:h-6, md:w-7 md:h-7
    expect(playerSource).toMatch(/<Play\s+className="[^"]*w-5\s+h-5\s+sm:w-6\s+sm:h-6\s+md:w-7\s+md:h-7/);

    // Preserva a cor roxa #a855f7 e hover #9333ea
    expect(playerSource).toContain('bg-[#a855f7]');
    expect(playerSource).toContain('hover:bg-[#9333ea]');
  });

  it('2. Remove o indicador central animado sobre o vídeo preservando play/pause inferior, feedback de 10s e Video.js', () => {
    // Indicador central animado ⏸/▶ removido da área do vídeo
    expect(playerSource).not.toContain('const showCenterPlaybackIndicator =');
    expect(playerSource).not.toContain('key="center-playback-indicator"');
    expect(playerSource).not.toContain('key="indicator-play"');
    expect(playerSource).not.toContain('key="indicator-pause"');

    // Preserva o botão de play/pause dos controles inferiores
    expect(playerSource).toContain('togglePlayPause');
    expect(playerSource).toContain('aria-label={isPlaying ? \'Pausar\' : \'Reproduzir\'}');
    expect(playerSource).toMatch(/<Pause\s+className="w-4\s+h-4\s+sm:w-5\s+sm:h-5\s+fill-current"\s*\/>/);
    expect(playerSource).toMatch(/<Play\s+className="w-4\s+h-4\s+sm:w-5\s+sm:h-5\s+fill-current"\s*\/>/);

    // Preserva os indicadores de avançar e retroceder 10 segundos
    expect(playerSource).toContain('seekFeedback');
    expect(playerSource).toContain('seekFeedback.side === \'left\' ? `−${seekFeedback.seconds}s` : `+${seekFeedback.seconds}s`');

    // Preserva a visibilidade dos controles via Video.js e overlay
    expect(playerSource).toContain('const isControlsOverlayVisible =');
    expect(playerSource).toContain('reportActivity');
    expect(playerSource).toContain("player.on('useractive'");
    expect(playerSource).toContain("player.on('userinactive'");
  });

  it('3. Garante que os controles inferiores preservam camada z-30 e transição de visibilidade', () => {
    // Barra inferior com z-30 para sobrepor com segurança qualquer elemento de fundo
    expect(playerSource).toMatch(/className=\{`[^`]*bottom-2[^`]*z-30[^`]*rounded-xl\s+sm:rounded-2xl/);
    expect(playerSource).toContain('isControlsOverlayVisible');
  });

  it('4. Reduz as dimensões do botão de velocidade e do texto', () => {
    // Botão compacto: h-7 sm:h-8 px-1.5 sm:px-2 text-[11px] sm:text-xs font-mono
    expect(playerSource).toMatch(/className=\{`px-1\.5\s+sm:px-2\s+h-7\s+sm:h-8\s+rounded-lg\s+text-\[11px\]\s+sm:text-xs\s+font-mono/);
    expect(playerSource).toContain('{playbackRate}x');
  });

  it('5. Menu de velocidade compacto, responsivo e posicionado próximo ao botão sem corte por overflow', () => {
    // Posicionamento imediato acima do botão: bottom-full mb-1.5 right-0
    expect(playerSource).toContain('bottom-full mb-1.5');
    expect(playerSource).toContain('right-0');

    // Dimensões compactas e rolagem interna se o espaço vertical for restrito
    expect(playerSource).toMatch(/min-w-\[62px\]\s+sm:min-w-\[68px\]/);
    expect(playerSource).toMatch(/max-h-\[140px\]\s+sm:max-h-\[160px\]/);
    expect(playerSource).toContain('overflow-y-auto');

    // Espaçamentos internos reduzidos
    expect(playerSource).toMatch(/className="[^"]*p-1[^"]*space-y-0\.5"/);
  });

  it('6. Mantém todas as velocidades exigidas: 0.75x, 1x, 1.25x, 1.5x e 2x com destaque visual e roxo #a855f7', () => {
    expect(playerSource).toMatch(/const SPEED_OPTIONS = \[\s*0\.75,\s*1,\s*1\.25,\s*1\.5,\s*2\s*\] as const;/);

    // Velocidade selecionada recebe destaque com fundo roxo #a855f7 e texto em negrito
    expect(playerSource).toContain("bg-[#a855f7] text-white font-semibold");

    // Fecha o menu ao clicar fora usando atributo [data-speed-control]
    expect(playerSource).toContain('data-speed-control');
    expect(playerSource).toContain("target?.closest('[data-speed-control]')");
  });

  it('7. Preserva todos os controles de reprodução, mute, volume, progresso e tela cheia', () => {
    expect(playerSource).toContain('togglePlayPause');
    expect(playerSource).toContain('toggleMute');
    expect(playerSource).toContain('changeVolume');
    expect(playerSource).toContain('toggleFullscreen');
    expect(playerSource).toContain('handleScrubberPointerDown');
    expect(playerSource).toContain('handleSkipOpening');
  });

  it('8. Alterna visibilidade da barra inferior ao tocar na imagem do vídeo sem pausar ou duplicar eventos', () => {
    // Timer de inatividade restaura 3000ms e controle unificado
    expect(playerSource).toContain('scheduleHideControls');
    expect(playerSource).toContain('clearHideControlsTimer');
    expect(playerSource).toContain('hideControlsTimerRef');

    // Ao mostrar os controles, setControlsVisible(true) e scheduleHideControls são acionados imediatamente
    expect(playerSource).toMatch(/const reportActivity = useCallback\(\(\) => \{\s*setControlsVisible\(true\);\s*scheduleHideControls\(\);/);

    // O toque na área do vídeo alterna visibilidade via pointerup sem onClick duplicado e sem pausar/reproduzir
    expect(playerSource).toContain('onPointerDown={handleStagePointerDown}');
    expect(playerSource).toContain('onPointerUp={handleStagePointerUp}');
    expect(playerSource).not.toContain('onClick={reportActivity}');
    expect(playerSource).toContain('const toggleStageControls = () => {');
    expect(playerSource).toContain('controlsVisibleRef.current');

    // Quando pausado, o timer é limpo e os controles permanecem visíveis
    expect(playerSource).toMatch(/if\s*\(\s*!isPlaying[\s\S]*?\)\s*\{\s*clearHideControlsTimer\(\);\s*setControlsVisible\(true\);/);
  });
});

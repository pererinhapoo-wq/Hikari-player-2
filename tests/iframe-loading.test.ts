import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IframePlayerControls } from '@/components/IframePlayerControls';
import {
  DEFAULT_IFRAME_LOAD_TIMEOUT_MS,
  DEFAULT_IFRAME_STABILIZATION_DELAY_MS,
  MAX_IFRAME_STABILIZATION_DELAY_MS,
  MIN_IFRAME_STABILIZATION_DELAY_MS,
  clampIframeStabilizationDelay,
  createIframeLoadingController,
  type IframeLoadStatus,
} from '@/lib/iframe-loading';

describe('Hikari Player — Carregamento inteligente de iframe', () => {
  const playerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
    'utf8'
  );
  const iframeControlsSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/IframePlayerControls.tsx'),
    'utf8'
  );

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. inicia no estado loading e mantém iframe oculto até load + estabilização', () => {
    const statuses: IframeLoadStatus[] = [];
    const onRevealed = vi.fn();
    const controller = createIframeLoadingController({
      stabilizationDelayMs: 750,
      timeoutMs: 12000,
      onStatusChange: (status) => statuses.push(status),
      onRevealed,
    });

    controller.start('https://example.com/embed/ep-1');

    expect(controller.getStatus()).toBe('loading');
    expect(controller.isRevealed()).toBe(false);
    expect(statuses).toEqual(['loading']);
    expect(onRevealed).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('2. limita o atraso de estabilização ao intervalo configurável de 500 a 1000 ms', () => {
    expect(DEFAULT_IFRAME_STABILIZATION_DELAY_MS).toBeGreaterThanOrEqual(
      MIN_IFRAME_STABILIZATION_DELAY_MS
    );
    expect(DEFAULT_IFRAME_STABILIZATION_DELAY_MS).toBeLessThanOrEqual(
      MAX_IFRAME_STABILIZATION_DELAY_MS
    );
    expect(clampIframeStabilizationDelay(100)).toBe(500);
    expect(clampIframeStabilizationDelay(500)).toBe(500);
    expect(clampIframeStabilizationDelay(800)).toBe(800);
    expect(clampIframeStabilizationDelay(1000)).toBe(1000);
    expect(clampIframeStabilizationDelay(2500)).toBe(1000);
    expect(clampIframeStabilizationDelay(Number.NaN)).toBe(DEFAULT_IFRAME_STABILIZATION_DELAY_MS);
  });

  it('3. ao receber evento load, entra em stabilizing, cancela timeout e só revela após o delay configurado', () => {
    const statuses: IframeLoadStatus[] = [];
    const onTimeout = vi.fn();
    const onRevealed = vi.fn();
    const controller = createIframeLoadingController({
      stabilizationDelayMs: 750,
      timeoutMs: 5000,
      onStatusChange: (status) => statuses.push(status),
      onTimeout,
      onRevealed,
    });

    controller.start('https://example.com/embed/ep-1');

    vi.advanceTimersByTime(1000);
    controller.handleLoad();

    expect(controller.getStatus()).toBe('stabilizing');
    expect(controller.isRevealed()).toBe(false);
    expect(onRevealed).not.toHaveBeenCalled();

    // Antes dos 750ms ainda não deve revelar
    vi.advanceTimersByTime(749);
    expect(controller.getStatus()).toBe('stabilizing');
    expect(controller.isRevealed()).toBe(false);
    expect(onRevealed).not.toHaveBeenCalled();

    // Exatamente ao concluir a estabilização
    vi.advanceTimersByTime(1);
    expect(controller.getStatus()).toBe('loaded');
    expect(controller.isRevealed()).toBe(true);
    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['loading', 'stabilizing', 'loaded']);

    // Timeout anterior foi cancelado e nunca dispara após load/revelação
    vi.advanceTimersByTime(10000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(controller.getStatus()).toBe('loaded');

    // Eventos load duplicados não reiniciam estabilização nem duplicam callbacks
    controller.handleLoad();
    vi.advanceTimersByTime(2000);
    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['loading', 'stabilizing', 'loaded']);

    controller.dispose();
  });

  it('4. entra em estado error e aciona onTimeout quando o iframe não dispara load no prazo', () => {
    const statuses: IframeLoadStatus[] = [];
    const onTimeout = vi.fn();
    const controller = createIframeLoadingController({
      timeoutMs: 4000,
      onStatusChange: (status) => statuses.push(status),
      onTimeout,
    });

    controller.start('https://example.com/embed/slow');

    vi.advanceTimersByTime(3999);
    expect(controller.getStatus()).toBe('loading');
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(controller.getStatus()).toBe('error');
    expect(controller.isRevealed()).toBe(false);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout).toHaveBeenCalledWith(4000);
    expect(statuses).toEqual(['loading', 'error']);

    // Um evento load tardio após erro não revela o player automaticamente
    controller.handleLoad();
    vi.advanceTimersByTime(2000);
    expect(controller.getStatus()).toBe('error');

    controller.dispose();
  });

  it('5. permite recarregamento após timeout/erro reiniciando o estado para loading', () => {
    const statuses: IframeLoadStatus[] = [];
    const onRevealed = vi.fn();
    const controller = createIframeLoadingController({
      stabilizationDelayMs: 600,
      timeoutMs: 3000,
      onStatusChange: (status) => statuses.push(status),
      onRevealed,
    });

    controller.start('https://example.com/embed/retry');
    vi.advanceTimersByTime(3000);
    expect(controller.getStatus()).toBe('error');

    controller.reload();
    expect(controller.getStatus()).toBe('loading');
    expect(controller.isRevealed()).toBe(false);

    controller.handleLoad();
    expect(controller.getStatus()).toBe('stabilizing');

    vi.advanceTimersByTime(600);
    expect(controller.getStatus()).toBe('loaded');
    expect(controller.isRevealed()).toBe(true);
    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['loading', 'error', 'loading', 'stabilizing', 'loaded']);

    controller.dispose();
  });

  it('6. troca de URL reinicia o estado para loading e cancela timers da fonte anterior', () => {
    const statuses: IframeLoadStatus[] = [];
    const onRevealed = vi.fn();
    const onTimeout = vi.fn();
    const controller = createIframeLoadingController({
      stabilizationDelayMs: 700,
      timeoutMs: 5000,
      onStatusChange: (status) => statuses.push(status),
      onRevealed,
      onTimeout,
    });

    controller.syncUrl('https://example.com/embed/ep-1');
    controller.handleLoad();
    expect(controller.getStatus()).toBe('stabilizing');

    // Troca de URL no meio da estabilização cancela a revelação anterior
    vi.advanceTimersByTime(300);
    controller.syncUrl('https://example.com/embed/ep-2');
    expect(controller.getStatus()).toBe('loading');
    expect(controller.getUrl()).toBe('https://example.com/embed/ep-2');

    // Mesmo após o tempo restante do primeiro timer, continua em loading
    vi.advanceTimersByTime(1000);
    expect(controller.getStatus()).toBe('loading');
    expect(onRevealed).not.toHaveBeenCalled();

    // Sincronizar a mesma URL não reinicia nem cria timer duplicado
    const statusesBeforeSameSync = statuses.length;
    controller.syncUrl('https://example.com/embed/ep-2');
    expect(statuses.length).toBe(statusesBeforeSameSync);

    controller.handleLoad();
    vi.advanceTimersByTime(700);
    expect(controller.getStatus()).toBe('loaded');
    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(onTimeout).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('7. limpa timers no dispose e nunca atualiza estado após desmontagem', () => {
    const statuses: IframeLoadStatus[] = [];
    const onTimeout = vi.fn();
    const onRevealed = vi.fn();
    const controller = createIframeLoadingController({
      stabilizationDelayMs: 500,
      timeoutMs: 3000,
      onStatusChange: (status) => statuses.push(status),
      onTimeout,
      onRevealed,
    });

    controller.start('https://example.com/embed/unmount');
    controller.handleLoad();
    expect(controller.getStatus()).toBe('stabilizing');

    const countAtDispose = statuses.length;
    controller.dispose();

    vi.advanceTimersByTime(20000);
    controller.handleLoad();
    controller.handleError();
    controller.reload();
    controller.syncUrl('https://example.com/embed/other');

    expect(statuses.length).toBe(countAtDispose);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(onRevealed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('8. não renderiza controles secundários de iframe enquanto não estiver revelado (loaded)', () => {
    const html = renderToStaticMarkup(
      React.createElement(IframePlayerControls, {
        iframeRef: { current: null },
        containerRef: { current: null },
        embedUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
        provider: 'youtube',
        expectedOrigin: 'https://www.youtube.com',
        allowedOrigins: ['https://www.youtube.com'],
        iframeLoaded: false,
        isFullscreen: false,
        nativeControlsHiddenConfirmed: true,
        onToggleFullscreen: () => {},
      })
    );

    expect(html).toBe('');
  });

  it('9. confirma integração segura em EpisodePlayer sem regressão nos dois conjuntos de controles e sem falsa confirmação de reprodução', () => {
    expect(DEFAULT_IFRAME_LOAD_TIMEOUT_MS).toBeGreaterThan(0);

    // Tela de carregamento e estados do Hikari
    expect(playerSource).toContain('createIframeLoadingController');
    expect(playerSource).toContain('Carregando vídeo...');
    expect(playerSource).toContain('data-hikari-iframe-loading={iframeLoadStatus}');
    expect(playerSource).toContain('data-hikari-iframe-error="true"');
    expect(playerSource).toContain('Recarregar fonte');
    expect(playerSource).toContain('bg-[#090b10]');
    expect(playerSource).toContain('transition-opacity duration-500');

    // Não afirma reprodução apenas porque o iframe disparou load
    const iframeBranchStart = playerSource.indexOf(
      "{hasStarted && resolvedRuntime?.mode === 'iframe' && enhancedIframe && !fatalError"
    );
    const videoBranchStart = playerSource.indexOf(
      "{hasStarted && resolvedRuntime && resolvedRuntime.mode !== 'iframe' && !fatalError"
    );
    expect(iframeBranchStart).toBeGreaterThan(-1);
    expect(videoBranchStart).toBeGreaterThan(iframeBranchStart);

    const iframeBranch = playerSource.slice(iframeBranchStart, videoBranchStart);
    const videoBranch = playerSource.slice(videoBranchStart);

    expect(iframeBranch).not.toContain("type: 'playback_started'");
    expect(iframeBranch).toContain('iframeLoadingControllerRef.current?.handleLoad()');
    expect(iframeBranch).toContain('iframeLoadingControllerRef.current?.handleError()');
    expect(iframeBranch).toContain('iframeLoaded={iframeLoaded}');
    expect(iframeBranch).toContain('<IframePlayerControls');

    // Não aplica zoom/scale artificial no iframe e preserva dimensões 16:9
    expect(iframeBranch).not.toContain('scale-');
    expect(playerSource).toContain('aspect-video');

    // Controles secundários preservam handshake e validação estrita de origem
    expect(iframeControlsSource).toContain('event.source !== iframeWindow');
    expect(iframeControlsSource).toContain('parseProviderPostMessage');
    expect(iframeControlsSource).toContain('if (!iframeLoaded)');

    // Controles principais HLS/MP4 intactos e separados
    expect(videoBranch).not.toContain('<IframePlayerControls');
    expect(videoBranch).toContain('aria-label="Progresso do vídeo"');
    expect(videoBranch).toContain('onClick={togglePlayPause}');
    expect(videoBranch).toContain('onClick={toggleMute}');
    expect(videoBranch).toContain('aria-label="Volume"');
    expect(videoBranch).toContain('aria-label="Configurações de reprodução"');
    expect(videoBranch).toContain('onClick={() => void toggleFullscreen()}');
    expect(videoBranch).toContain('data-speed-panel');
    expect(videoBranch).toContain('showSkipOpening');
  });
});

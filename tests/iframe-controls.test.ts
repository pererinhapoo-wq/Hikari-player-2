import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { IframePlayerControls } from '@/components/IframePlayerControls';
import {
  IFRAME_HANDSHAKE_TIMEOUT_MS,
  buildEnhancedIframeUrl,
  buildProviderCommandMessage,
  buildProviderInitMessages,
  detectIframeProvider,
  formatIframeTime,
  getAllowedIframeOrigins,
  hasConfirmedHiddenNativeControls,
  isYouTubeEmbedUrl,
  parseProviderPostMessage,
} from '@/lib/iframe-controls';
import { getIframeElementProps } from '@/lib/video-sources';

describe('Hikari Player — Segundo conjunto de controles para iframe (com correções pontuais)', () => {
  const playerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
    'utf8'
  );
  const iframeControlsSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/IframePlayerControls.tsx'),
    'utf8'
  );

  it('1. detecta apenas provedores com API documentada de postMessage (YouTube e Vimeo) e classifica os demais como generic', () => {
    expect(detectIframeProvider('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe('youtube');
    expect(detectIframeProvider('https://www.youtube-nocookie.com/embed/abc123?start=30')).toBe('youtube');
    expect(isYouTubeEmbedUrl('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe(true);
    expect(isYouTubeEmbedUrl('https://www.anitube22.vip/playerricas.php?id=589829')).toBe(false);
    expect(detectIframeProvider('https://player.vimeo.com/video/123456789?h=abcdef')).toBe('vimeo');

    // Terceiros sem API documentada nunca devem ser assumidos como controláveis
    expect(detectIframeProvider('https://www.anitube22.vip/playerricas.php?id=589829')).toBe('generic');
    expect(detectIframeProvider('https://iframe.mediadelivery.net/embed/123/456')).toBe('generic');
    expect(detectIframeProvider('https://example.com/embed/ep-01')).toBe('generic');
    expect(detectIframeProvider('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('generic');
    expect(detectIframeProvider('not-a-url')).toBe('generic');
  });

  it('2. [Correção 1] usa strict-origin-when-cross-origin somente para embeds oficiais do YouTube e preserva no-referrer para outros provedores', () => {
    expect(getIframeElementProps('https://www.youtube.com/embed/dQw4w9WgXcQ').referrerPolicy).toBe(
      'strict-origin-when-cross-origin'
    );
    expect(
      getIframeElementProps('https://www.youtube-nocookie.com/embed/abc123').referrerPolicy
    ).toBe('strict-origin-when-cross-origin');

    // Todos os demais provedores preservam no-referrer
    expect(getIframeElementProps('https://player.vimeo.com/video/123456789').referrerPolicy).toBe(
      'no-referrer'
    );
    expect(
      getIframeElementProps('https://www.anitube22.vip/playerricas.php?id=589829').referrerPolicy
    ).toBe('no-referrer');
    expect(
      getIframeElementProps('https://iframe.mediadelivery.net/embed/123/456').referrerPolicy
    ).toBe('no-referrer');
    expect(getIframeElementProps('invalid-url').referrerPolicy).toBe('no-referrer');
  });

  it('3. [Correção 1] não adiciona controls=0 antes da confirmação do handshake no YouTube e remove em fallback', () => {
    // Fase inicial (probing) / fallback: controls=0 NÃO pode estar presente
    const probing = buildEnhancedIframeUrl(
      'https://www.youtube.com/embed/dQw4w9WgXcQ?start=15&controls=0',
      'https://hikari.example.com'
    );
    expect(probing.provider).toBe('youtube');
    expect(probing.hidesNativeControls).toBe(false);
    expect(probing.supportsVerifiedControlHiding).toBe(true);
    expect(probing.url).toContain('enablejsapi=1');
    expect(probing.url).toContain('playsinline=1');
    expect(probing.url).toContain('start=15');
    expect(probing.url).toContain('origin=https%3A%2F%2Fhikari.example.com');
    expect(probing.url).not.toContain('controls=0');

    // Somente após confirmação explícita do handshake
    const connected = buildEnhancedIframeUrl(
      'https://www.youtube.com/embed/dQw4w9WgXcQ?start=15',
      'https://hikari.example.com',
      { hideNativeControls: true }
    );
    expect(connected.hidesNativeControls).toBe(true);
    expect(connected.url).toContain('controls=0');
    expect(connected.expectedOrigin).toBe('https://www.youtube.com');

    // Timeout configurado e handler de fallback presente
    expect(IFRAME_HANDSHAKE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(iframeControlsSource).toContain("onHandshakeStatusChangeRef.current?.('timeout')");
    expect(playerSource).toContain("setIframeNativeControlsState('fallback')");
  });

  it('4. [Correção 2] Vimeo nunca força controls=0 nem exibe barra personalizada sem confirmação confiável de ocultação', () => {
    const vimeo = buildEnhancedIframeUrl('https://player.vimeo.com/video/987654?h=secret123', undefined, {
      hideNativeControls: true,
    });
    expect(vimeo.provider).toBe('vimeo');
    expect(vimeo.hidesNativeControls).toBe(false);
    expect(vimeo.supportsVerifiedControlHiding).toBe(false);
    expect(vimeo.url).not.toContain('controls=0');
    expect(vimeo.url).toContain('h=secret123');
    expect(vimeo.expectedOrigin).toBe('https://player.vimeo.com');

    expect(hasConfirmedHiddenNativeControls('vimeo', true)).toBe(false);
    expect(hasConfirmedHiddenNativeControls('generic', true)).toBe(false);
    expect(hasConfirmedHiddenNativeControls('youtube', false)).toBe(false);
    expect(hasConfirmedHiddenNativeControls('youtube', true)).toBe(true);

    // Em renderização Vimeo, mantém apenas controles externos (sem barra inferior sobreposta)
    const html = renderToStaticMarkup(
      React.createElement(IframePlayerControls, {
        iframeRef: { current: null },
        containerRef: { current: null },
        embedUrl: vimeo.url,
        provider: 'vimeo',
        expectedOrigin: vimeo.expectedOrigin,
        allowedOrigins: vimeo.allowedOrigins,
        iframeLoaded: true,
        isFullscreen: false,
        nativeControlsHiddenConfirmed: true,
        onToggleFullscreen: () => {},
      })
    );
    expect(html).toContain('data-hikari-iframe-controls="external"');
    expect(html).not.toContain('role="slider"');
    expect(html).not.toContain('aria-label="Reproduzir"');
    expect(html).not.toContain('aria-label="Volume"');
  });

  it('5. [Correção 3] estabiliza allowedOrigins com useMemo e chave primitiva preservando validação estrita', () => {
    expect(playerSource).toContain('const enhancedIframe = useMemo(() => {');
    expect(iframeControlsSource).toContain('const allowedOriginsKey = allowedOrigins.join(\'|\');');
    expect(iframeControlsSource).toContain('[provider, allowedOriginsKey, iframeRef, clearHandshakeTimeout]');
    expect(iframeControlsSource).toContain('event.source !== iframeWindow');
    expect(iframeControlsSource).toContain('allowedOriginsRef.current');
  });

  it('6. [Correção 4] garante reset de arraste (isDraggingRef) em pointerup/pointercancel/blur globais', () => {
    expect(iframeControlsSource).toContain("window.addEventListener('pointerup', handleGlobalRelease)");
    expect(iframeControlsSource).toContain("window.addEventListener('pointercancel', handleGlobalRelease)");
    expect(iframeControlsSource).toContain("window.addEventListener('blur', handleGlobalRelease)");
    expect(iframeControlsSource).toContain('onBlur={stopDragging}');
  });

  it('7. [Correção 5] trata playerState === -1 no YouTube como não iniciado (isPlaying: false) sem inventar tempo/progresso', () => {
    const ytOrigins = getAllowedIframeOrigins('https://www.youtube.com/embed/abc', 'youtube');

    const unstarted = parseProviderPostMessage(
      'https://www.youtube.com',
      JSON.stringify({ event: 'infoDelivery', info: { playerState: -1 } }),
      'youtube',
      ytOrigins
    );
    expect(unstarted).toEqual({
      ready: true,
      isPlaying: false,
    });
    expect(unstarted?.currentTime).toBeUndefined();
    expect(unstarted?.duration).toBeUndefined();
  });

  it('8. serializa comandos e handshakes oficiais de postMessage apenas para provedores compatíveis', () => {
    expect(buildProviderInitMessages('generic')).toEqual([]);
    expect(buildProviderCommandMessage('generic', 'play')).toBeNull();

    const ytInit = buildProviderInitMessages('youtube');
    expect(ytInit.length).toBeGreaterThan(0);
    expect(JSON.parse(ytInit[0])).toEqual({ event: 'listening', id: 1, channel: 'widget' });

    expect(JSON.parse(buildProviderCommandMessage('youtube', 'play')!)).toEqual({
      event: 'command',
      func: 'playVideo',
      args: [],
    });
    expect(JSON.parse(buildProviderCommandMessage('youtube', 'setVolume', 0.42)!)).toEqual({
      event: 'command',
      func: 'setVolume',
      args: [42],
    });
    expect(JSON.parse(buildProviderCommandMessage('youtube', 'seek', 95.5)!)).toEqual({
      event: 'command',
      func: 'seekTo',
      args: [95.5, true],
    });

    const vimeoInit = buildProviderInitMessages('vimeo');
    expect(vimeoInit.length).toBeGreaterThan(0);
    expect(JSON.parse(buildProviderCommandMessage('vimeo', 'pause')!)).toEqual({ method: 'pause' });
    expect(JSON.parse(buildProviderCommandMessage('vimeo', 'setVolume', 0.75)!)).toEqual({
      method: 'setVolume',
      value: 0.75,
    });
    expect(JSON.parse(buildProviderCommandMessage('vimeo', 'seek', 120)!)).toEqual({
      method: 'setCurrentTime',
      value: 120,
    });
  });

  it('9. valida estritamente origem e payload de mensagens postMessage (rejeita spoofing e lixo)', () => {
    const ytOrigins = getAllowedIframeOrigins('https://www.youtube.com/embed/abc', 'youtube');

    expect(
      parseProviderPostMessage(
        'https://evil.example.com',
        JSON.stringify({ event: 'infoDelivery', info: { playerState: 1, currentTime: 10, duration: 100 } }),
        'youtube',
        ytOrigins
      )
    ).toBeNull();

    expect(
      parseProviderPostMessage('https://www.youtube.com', '{not-json', 'youtube', ytOrigins)
    ).toBeNull();

    expect(
      parseProviderPostMessage(
        'https://www.youtube.com',
        JSON.stringify({
          event: 'infoDelivery',
          info: { playerState: 1, currentTime: 42.3, duration: 240, volume: 80, muted: false },
        }),
        'youtube',
        ytOrigins
      )
    ).toEqual({
      ready: true,
      isPlaying: true,
      currentTime: 42.3,
      duration: 240,
      volume: 0.8,
      isMuted: false,
    });

    const vimeoOrigins = getAllowedIframeOrigins('https://player.vimeo.com/video/123', 'vimeo');
    expect(
      parseProviderPostMessage(
        'https://player.vimeo.com',
        JSON.stringify({ event: 'timeupdate', data: { seconds: 65, duration: 180 } }),
        'vimeo',
        vimeoOrigins
      )
    ).toEqual({
      ready: true,
      currentTime: 65,
      duration: 180,
    });

    expect(
      parseProviderPostMessage('https://example.com', { event: 'play' }, 'generic', [])
    ).toBeNull();
  });

  it('10. em iframe genérico sem API, preserva URL intacta e NÃO renderiza controles falsos', () => {
    const genericUrl = 'https://www.anitube22.vip/playerricas.php?id=589829&token=abc=def';
    const generic = buildEnhancedIframeUrl(genericUrl, 'https://hikari.example.com');
    expect(generic.provider).toBe('generic');
    expect(generic.hidesNativeControls).toBe(false);
    expect(generic.url).toBe(genericUrl);
    expect(generic.expectedOrigin).toBeNull();
    expect(generic.allowedOrigins).toEqual([]);

    const html = renderToStaticMarkup(
      React.createElement(IframePlayerControls, {
        iframeRef: { current: null },
        containerRef: { current: null },
        embedUrl: genericUrl,
        provider: 'generic',
        expectedOrigin: null,
        allowedOrigins: [],
        iframeLoaded: true,
        isFullscreen: false,
        onToggleFullscreen: () => {},
      })
    );

    expect(html).toContain('data-hikari-iframe-controls="external"');
    expect(html).toContain('pointer-events-none');
    expect(html).toContain('bg-gradient-to-t');
    expect(html).not.toContain('role="slider"');
    expect(html).not.toContain('aria-label="Reproduzir"');
    expect(html).not.toContain('aria-label="Pausar"');
    expect(html).not.toContain('aria-label="Volume"');
    expect(html).not.toContain('00:00');
  });

  it('11. formata tempo e confirma separação absoluta entre controles principais e iframe', () => {
    expect(formatIframeTime(0)).toBe('00:00');
    expect(formatIframeTime(65)).toBe('01:05');
    expect(formatIframeTime(3661)).toBe('1:01:01');
    expect(formatIframeTime(Number.NaN)).toBe('00:00');
    expect(formatIframeTime(-5)).toBe('00:00');

    expect(iframeControlsSource).not.toContain('video.js');
    expect(iframeControlsSource).not.toContain('hls.js');
    expect(iframeControlsSource).not.toContain('hls-playback');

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
    expect(iframeBranch).toContain('<IframePlayerControls');
    expect(videoBranch).not.toContain('<IframePlayerControls');

    // Controles principais preservados
    expect(videoBranch).toContain('aria-label="Progresso do vídeo"');
    expect(videoBranch).toContain('onClick={togglePlayPause}');
    expect(videoBranch).toContain('onClick={toggleMute}');
    expect(videoBranch).toContain('aria-label="Volume"');
    expect(videoBranch).toContain('aria-label="Configurações de reprodução"');
    expect(videoBranch).toContain('onClick={() => void toggleFullscreen()}');
    expect(videoBranch).toContain("backgroundColor: '#a855f7'");
    expect(videoBranch).toContain('data-speed-panel');
    expect(videoBranch).toContain('showSkipOpening');
  });
});

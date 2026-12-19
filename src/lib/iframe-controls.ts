export type IframeProviderKind = 'youtube' | 'vimeo' | 'generic';

export type IframeControlCommand =
  | 'play'
  | 'pause'
  | 'mute'
  | 'unmute'
  | 'seek'
  | 'setVolume';

export interface EnhancedIframeUrlOptions {
  /**
   * Only set true AFTER a documented handshake has already succeeded for a
   * provider whose control-hiding parameter can be safely rolled back on failure.
   */
  hideNativeControls?: boolean;
}

export interface EnhancedIframeUrlResult {
  url: string;
  provider: IframeProviderKind;
  expectedOrigin: string | null;
  allowedOrigins: string[];
  hidesNativeControls: boolean;
  /**
   * True only when the provider supports a reliable control-hiding contract
   * verified after handshake. Always false for Vimeo and generic iframes so we
   * never overlap native controls when hiding cannot be guaranteed.
   */
  supportsVerifiedControlHiding: boolean;
}

export interface IframePlaybackCapabilities {
  playPause: boolean;
  volume: boolean;
  seek: boolean;
  time: boolean;
}

export interface IframePlaybackUpdate {
  ready?: boolean;
  isPlaying?: boolean;
  currentTime?: number;
  duration?: number;
  volume?: number; // normalized 0..1
  isMuted?: boolean;
}

export const IFRAME_HANDSHAKE_TIMEOUT_MS = 4000;

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const VIMEO_HOSTS = new Set(['player.vimeo.com']);

/**
 * Identifies whether an iframe URL belongs to a provider with a documented
 * cross-origin postMessage player API.
 * All other hosts return 'generic' so we never fake or assume media access.
 */
export function detectIframeProvider(rawUrl: string): IframeProviderKind {
  if (!rawUrl || typeof rawUrl !== 'string') return 'generic';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'generic';
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    const path = parsed.pathname.toLowerCase();

    if (YOUTUBE_HOSTS.has(host) && path.startsWith('/embed/')) {
      return 'youtube';
    }
    if (VIMEO_HOSTS.has(host) && path.startsWith('/video/')) {
      return 'vimeo';
    }
    return 'generic';
  } catch {
    return 'generic';
  }
}

export function isYouTubeEmbedUrl(rawUrl: string): boolean {
  return detectIframeProvider(rawUrl) === 'youtube';
}

export function getAllowedIframeOrigins(
  embedUrl: string,
  provider: IframeProviderKind
): string[] {
  if (provider === 'generic') return [];
  try {
    const parsed = new URL(embedUrl);
    if (provider === 'youtube') {
      const set = new Set<string>([
        parsed.origin,
        'https://www.youtube.com',
        'https://www.youtube-nocookie.com',
        'https://m.youtube.com',
        'https://youtube.com',
        'https://youtube-nocookie.com',
      ]);
      return Array.from(set);
    }
    if (provider === 'vimeo') {
      return ['https://player.vimeo.com'];
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Vimeo does not provide a reliable postMessage confirmation that controls=0
 * was honored (some plans/videos ignore it and keep rendering native controls).
 * Only YouTube embeds whose handshake succeeded and were switched to controls=0
 * may display the custom bottom playback bar without risking overlap.
 */
export function hasConfirmedHiddenNativeControls(
  provider: IframeProviderKind,
  nativeControlsHiddenConfirmed: boolean
): boolean {
  return provider === 'youtube' && nativeControlsHiddenConfirmed === true;
}

/**
 * Appends officially documented embed parameters ONLY for supported providers.
 * - YouTube: adds enablejsapi=1/rel=0/playsinline/origin, and ONLY adds controls=0
 *   when `options.hideNativeControls === true` (after handshake confirmation).
 *   Otherwise keeps native controls visible as a safe fallback.
 * - Vimeo: never forces controls=0 because Vimeo may ignore it on certain plans
 *   and offers no confirmation signal; leaves URL parameters intact.
 * - Generic cross-origin URLs: returned completely untouched.
 */
export function buildEnhancedIframeUrl(
  rawUrl: string,
  currentOrigin?: string | null,
  options: EnhancedIframeUrlOptions = {}
): EnhancedIframeUrlResult {
  const provider = detectIframeProvider(rawUrl);

  if (provider === 'generic') {
    return {
      url: rawUrl,
      provider: 'generic',
      expectedOrigin: null,
      allowedOrigins: [],
      hidesNativeControls: false,
      supportsVerifiedControlHiding: false,
    };
  }

  try {
    const parsed = new URL(rawUrl);

    if (provider === 'youtube') {
      parsed.searchParams.set('enablejsapi', '1');
      parsed.searchParams.set('rel', '0');
      parsed.searchParams.set('playsinline', '1');
      if (currentOrigin) {
        try {
          const originObj = new URL(currentOrigin);
          if (originObj.protocol === 'https:' || originObj.protocol === 'http:') {
            parsed.searchParams.set('origin', originObj.origin);
          }
        } catch {
          // Ignore invalid origin value
        }
      }

      const shouldHideNative = options.hideNativeControls === true;
      if (shouldHideNative) {
        parsed.searchParams.set('controls', '0');
      } else {
        // Never leave controls=0 stuck on fallback or pre-handshake probing
        parsed.searchParams.delete('controls');
      }

      const enhanced = parsed.toString();
      return {
        url: enhanced,
        provider: 'youtube',
        expectedOrigin: parsed.origin,
        allowedOrigins: getAllowedIframeOrigins(enhanced, 'youtube'),
        hidesNativeControls: shouldHideNative,
        supportsVerifiedControlHiding: true,
      };
    }

    if (provider === 'vimeo') {
      // Do NOT inject controls=0 because Vimeo offers no reliable confirmation
      // that native controls were hidden (free/restricted embeds ignore it).
      const enhanced = parsed.toString();
      return {
        url: enhanced,
        provider: 'vimeo',
        expectedOrigin: 'https://player.vimeo.com',
        allowedOrigins: getAllowedIframeOrigins(enhanced, 'vimeo'),
        hidesNativeControls: false,
        supportsVerifiedControlHiding: false,
      };
    }
  } catch {
    // Fall back to untouched URL
  }

  return {
    url: rawUrl,
    provider: 'generic',
    expectedOrigin: null,
    allowedOrigins: [],
    hidesNativeControls: false,
    supportsVerifiedControlHiding: false,
  };
}

/**
 * Handshake messages officially documented by YouTube IFrame API and Vimeo Player API.
 */
export function buildProviderInitMessages(provider: IframeProviderKind): string[] {
  if (provider === 'youtube') {
    return [
      JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }),
    ];
  }
  if (provider === 'vimeo') {
    return [
      JSON.stringify({ method: 'addEventListener', value: 'play' }),
      JSON.stringify({ method: 'addEventListener', value: 'pause' }),
      JSON.stringify({ method: 'addEventListener', value: 'ended' }),
      JSON.stringify({ method: 'addEventListener', value: 'timeupdate' }),
      JSON.stringify({ method: 'addEventListener', value: 'volumechange' }),
      JSON.stringify({ method: 'addEventListener', value: 'loaded' }),
      JSON.stringify({ method: 'getDuration' }),
      JSON.stringify({ method: 'getVolume' }),
      JSON.stringify({ method: 'getMuted' }),
      JSON.stringify({ method: 'getPaused' }),
    ];
  }
  return [];
}

/**
 * Serializes a documented postMessage playback command for supported providers.
 */
export function buildProviderCommandMessage(
  provider: IframeProviderKind,
  command: IframeControlCommand,
  value?: number
): string | null {
  if (provider === 'youtube') {
    switch (command) {
      case 'play':
        return JSON.stringify({ event: 'command', func: 'playVideo', args: [] });
      case 'pause':
        return JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] });
      case 'mute':
        return JSON.stringify({ event: 'command', func: 'mute', args: [] });
      case 'unmute':
        return JSON.stringify({ event: 'command', func: 'unMute', args: [] });
      case 'setVolume': {
        const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? Number(value) : 1));
        return JSON.stringify({
          event: 'command',
          func: 'setVolume',
          args: [Math.round(clamped * 100)],
        });
      }
      case 'seek': {
        const seconds = Math.max(0, Number.isFinite(value) ? Number(value) : 0);
        return JSON.stringify({
          event: 'command',
          func: 'seekTo',
          args: [seconds, true],
        });
      }
    }
  }

  if (provider === 'vimeo') {
    switch (command) {
      case 'play':
        return JSON.stringify({ method: 'play' });
      case 'pause':
        return JSON.stringify({ method: 'pause' });
      case 'mute':
        return JSON.stringify({ method: 'setMuted', value: true });
      case 'unmute':
        return JSON.stringify({ method: 'setMuted', value: false });
      case 'setVolume': {
        const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? Number(value) : 1));
        return JSON.stringify({ method: 'setVolume', value: clamped });
      }
      case 'seek': {
        const seconds = Math.max(0, Number.isFinite(value) ? Number(value) : 0);
        return JSON.stringify({ method: 'setCurrentTime', value: seconds });
      }
    }
  }

  return null;
}

function parseJsonPayload(rawData: unknown): Record<string, unknown> | null {
  if (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) {
    return rawData as Record<string, unknown>;
  }
  if (typeof rawData !== 'string') return null;
  const trimmed = rawData.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Strictly parses incoming postMessage telemetry only from allowlisted provider origins.
 * Returns null for unrecognized origins, invalid JSON, or unrelated messages.
 */
export function parseProviderPostMessage(
  eventOrigin: string,
  rawData: unknown,
  provider: IframeProviderKind,
  allowedOrigins: readonly string[]
): IframePlaybackUpdate | null {
  if (provider === 'generic') return null;
  if (!eventOrigin || !allowedOrigins.includes(eventOrigin)) return null;

  const payload = parseJsonPayload(rawData);
  if (!payload) return null;

  if (provider === 'youtube') {
    const eventName = typeof payload.event === 'string' ? payload.event : null;
    if (eventName === 'onReady') {
      return { ready: true };
    }
    if (eventName === 'initialDelivery' || eventName === 'infoDelivery') {
      const info =
        payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
          ? (payload.info as Record<string, unknown>)
          : null;
      if (!info) return null;

      const update: IframePlaybackUpdate = {};
      if (eventName === 'initialDelivery') {
        update.ready = true;
      }
      if (typeof info.playerState === 'number' && Number.isFinite(info.playerState)) {
        update.ready = true;
        if (info.playerState === 1 || info.playerState === 3) {
          update.isPlaying = true;
        } else if (
          info.playerState === -1 || // unstarted: show Play, never assume playing
          info.playerState === 0 ||  // ended
          info.playerState === 2 ||  // paused
          info.playerState === 5     // video cued
        ) {
          update.isPlaying = false;
        }
      }
      if (isFiniteNonNegative(info.currentTime)) {
        update.currentTime = info.currentTime;
      }
      if (isFiniteNonNegative(info.duration)) {
        update.duration = info.duration;
      }
      if (typeof info.volume === 'number' && Number.isFinite(info.volume)) {
        update.volume = Math.max(0, Math.min(1, info.volume / 100));
      }
      if (typeof info.muted === 'boolean') {
        update.isMuted = info.muted;
      }

      return Object.keys(update).length > 0 ? update : null;
    }
    return null;
  }

  if (provider === 'vimeo') {
    const eventName = typeof payload.event === 'string' ? payload.event : null;
    const methodName = typeof payload.method === 'string' ? payload.method : null;
    const data =
      payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? (payload.data as Record<string, unknown>)
        : null;

    if (eventName === 'ready' || eventName === 'loaded') {
      const update: IframePlaybackUpdate = { ready: true };
      if (data && isFiniteNonNegative(data.duration)) {
        update.duration = data.duration;
      }
      return update;
    }
    if (eventName === 'play') {
      return {
        ready: true,
        isPlaying: true,
        ...(data && isFiniteNonNegative(data.seconds) ? { currentTime: data.seconds } : {}),
        ...(data && isFiniteNonNegative(data.duration) ? { duration: data.duration } : {}),
      };
    }
    if (eventName === 'pause' || eventName === 'ended') {
      return {
        ready: true,
        isPlaying: false,
        ...(data && isFiniteNonNegative(data.seconds) ? { currentTime: data.seconds } : {}),
        ...(data && isFiniteNonNegative(data.duration) ? { duration: data.duration } : {}),
      };
    }
    if (eventName === 'timeupdate' && data) {
      const update: IframePlaybackUpdate = { ready: true };
      if (isFiniteNonNegative(data.seconds)) update.currentTime = data.seconds;
      if (isFiniteNonNegative(data.duration)) update.duration = data.duration;
      return Object.keys(update).length > 1 ? update : null;
    }
    if (eventName === 'volumechange' && data) {
      if (typeof data.volume === 'number' && Number.isFinite(data.volume)) {
        const clamped = Math.max(0, Math.min(1, data.volume));
        return {
          ready: true,
          volume: clamped,
          isMuted: clamped === 0,
        };
      }
      return null;
    }
    if (methodName === 'getDuration' && isFiniteNonNegative(payload.value)) {
      return { ready: true, duration: payload.value };
    }
    if (methodName === 'getVolume' && typeof payload.value === 'number' && Number.isFinite(payload.value)) {
      return { ready: true, volume: Math.max(0, Math.min(1, payload.value)) };
    }
    if (methodName === 'getMuted' && typeof payload.value === 'boolean') {
      return { ready: true, isMuted: payload.value };
    }
    if (methodName === 'getPaused' && typeof payload.value === 'boolean') {
      return { ready: true, isPlaying: !payload.value };
    }
    return null;
  }

  return null;
}

export function formatIframeTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/**
 * Checks whether the current browser actually supports programmatic fullscreen
 * for the player container before showing a fullscreen control button.
 */
export function isBrowserFullscreenSupported(element?: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as Document & {
    webkitFullscreenEnabled?: boolean;
  };
  const enabled =
    typeof doc.fullscreenEnabled === 'boolean'
      ? doc.fullscreenEnabled
      : typeof doc.webkitFullscreenEnabled === 'boolean'
        ? doc.webkitFullscreenEnabled
        : false;
  if (!enabled) return false;
  if (!element) return true;
  const el = element as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  return typeof el.requestFullscreen === 'function' || typeof el.webkitRequestFullscreen === 'function';
}

export type SourceKind = 'iframe' | 'hls' | 'mp4' | 'webm' | 'bunny';
export type ExplicitSourceKind = 'iframe' | 'hls' | 'mp4' | 'webm';

export interface NormalizedVideoSource {
  slot: 1 | 2 | 3 | 4 | 5;
  label: string;
  rawUrl: string;
  resolvedUrl: string;
  fallbackIframeUrl: string;
  kind: SourceKind;
  provider: string;
  needsProxy: boolean;
  requiresServerResolve: boolean;
  formatLabel: string;
  isExpirable?: boolean;
  expirableReason?: string | null;
  isMirror?: boolean;
}

export const MAX_VIDEO_SOURCE_URL_LENGTH = 8192;
export const DIRECT_MEDIA_HOSTS = [] as const;

export function isDirectMediaHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return DIRECT_MEDIA_HOSTS.some((h) => lower === h || lower.endsWith(`.${h}`));
}

export function isDirectMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isDirectMediaHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isBlockedBlobHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  return lower === 'public.blob.vercel-storage.com' || (lower.endsWith('.blob.vercel-storage.com') && lower.length > '.blob.vercel-storage.com'.length);
}

export function isBlockedBlobUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isBlockedBlobHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function parseBunnyEmbedUrl(url: string) {
  return { ok: true, embedUrl: url };
}

export function describeExpirableHlsTokens(_url: string): string | null {
  return null;
}

export function isVercelBlobUrl(rawUrl: string | null | undefined): boolean {
  return isBlockedBlobUrl(rawUrl);
}



export function validateHttpUrl(
  raw: string,
  maxLength = MAX_VIDEO_SOURCE_URL_LENGTH
): { valid: boolean; normalizedUrl?: string; error?: string } {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { valid: false, error: 'URL vazia.' };
  if (trimmed.length > maxLength) return { valid: false, error: 'URL excede o tamanho máximo permitido.' };
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      return { valid: false, error: 'Protocolo HTTP/HTTPS obrigatório.' };
    }
    if (parsed.username || parsed.password) {
      return { valid: false, error: 'Credenciais na URL não permitidas.' };
    }
    return { valid: true, normalizedUrl: parsed.toString() };
  } catch {
    return { valid: false, error: 'URL malformada.' };
  }
}

export function validateVideoSourceUrl(rawUrl: string) {
  return validateHttpUrl(rawUrl, MAX_VIDEO_SOURCE_URL_LENGTH);
}

export function isMaximaimgHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'maximaimg.online' || lower.endsWith('.maximaimg.online');
}

export function isGoogleVideoHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'googlevideo.com' || lower.endsWith('.googlevideo.com') || lower.includes('.googlevideo.com');
}

export function isGoogleVideoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isGoogleVideoHost(parsed.hostname) || parsed.pathname.includes('/videoplayback');
  } catch {
    return false;
  }
}

export function isGoogleVideoPlaybackUrl(rawUrl: string): boolean {
  return isGoogleVideoUrl(rawUrl);
}

export function hasExpirableHlsTokens(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    let hasExpire = false;
    let hasLsig = false;
    for (const [key] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (lower === 'expire' || lower === 'expires' || lower === 'exp' || lower === 'hdnts' || lower === 'st' || lower === 'e') {
        hasExpire = true;
      }
      if (lower === 'lsig' || lower === 'h' || lower === 'token' || lower === 'signature') {
        hasLsig = true;
      }
    }
    return (hasExpire && hasLsig) || isGoogleVideoUrl(rawUrl);
  } catch {
    return false;
  }
}

export function isExpirableHlsSourceUrl(rawUrl: string): boolean {
  return hasExpirableHlsTokens(rawUrl);
}

export function extractExpirableTokenRemainingSeconds(_url: string): number | null {
  return null;
}

export function inspectGoogleVideoSourceUrl(rawUrl: string) {
  const isGoogle = isGoogleVideoUrl(rawUrl);
  return {
    isGoogleVideo: isGoogle,
    hasSignedParams: isGoogle,
    hasExpireParam: isGoogle,
    badgeLabel: isGoogle ? 'Google Video · temporário' : null,
    warningMessage: isGoogle ? 'URL temporária do Google Video.' : null,
  };
}

export function isR2StorageHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return lower === 'r2.cloudflarestorage.com' || lower.endsWith('.r2.cloudflarestorage.com');
}

export function isR2StorageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isR2StorageHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function hasR2SignedQueryParams(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!isR2StorageHost(parsed.hostname)) return false;
    for (const key of parsed.searchParams.keys()) {
      if (key.toLowerCase().startsWith('x-amz-')) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface R2SourceInspection {
  isR2: boolean;
  hasAmzSignature: boolean;
  hasOtherAuthParams: boolean;
  status: 'none' | 'r2_signed' | 'r2_unsigned';
  badgeLabel: string | null;
  warningMessage: string | null;
}

export function inspectR2SourceUrl(rawUrl: string): R2SourceInspection {
  const trimmed = rawUrl.trim();
  if (!trimmed || !isR2StorageUrl(trimmed)) {
    return {
      isR2: false,
      hasAmzSignature: false,
      hasOtherAuthParams: false,
      status: 'none',
      badgeLabel: null,
      warningMessage: null,
    };
  }
  const hasAmz = hasR2SignedQueryParams(trimmed);
  return {
    isR2: true,
    hasAmzSignature: hasAmz,
    hasOtherAuthParams: !hasAmz && hasExpirableHlsTokens(trimmed),
    status: hasAmz ? 'r2_signed' : 'r2_unsigned',
    badgeLabel: hasAmz ? 'R2 · assinatura temporária' : 'R2 · sem assinatura na URL',
    warningMessage: hasAmz ? 'Link R2 temporário.' : 'Link R2 sem assinatura.',
  };
}

export function normalizeExplicitSourceKind(raw: unknown): ExplicitSourceKind | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'iframe' || lower === 'embed') return 'iframe';
  if (lower === 'hls' || lower === 'm3u8') return 'hls';
  if (lower === 'mp4' || lower === 'm4v') return 'mp4';
  if (lower === 'webm') return 'webm';
  return null;
}

export function classifyEmbedHost(rawUrl: string): 'direct' | 'proxied' | 'other' {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host.includes('anitube') || host.includes('filevideo') || host.includes('blogger')) {
      return 'proxied';
    }
    return 'direct';
  } catch {
    return 'other';
  }
}

export function detectSourceKind(
  rawUrl: string,
  explicitKind?: ExplicitSourceKind | string | null
): SourceKind {
  const normalizedExplicit = normalizeExplicitSourceKind(explicitKind);
  if (normalizedExplicit) return normalizedExplicit;

  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (isGoogleVideoUrl(trimmed)) return 'mp4';
    if (host.includes('player.mediadelivery.net') || host.includes('mediadelivery.net')) return 'bunny';
    if (path.endsWith('.m3u8') || path.includes('/index.m3u8') || path.includes('/m3u8')) return 'hls';
    if (path.endsWith('.mp4') || path.endsWith('.m4v') || path.includes('.mp4?')) return 'mp4';
    if (path.endsWith('.webm') || path.includes('.webm?')) return 'webm';
    if (host.includes('mux.com') || path.includes('.m3u8')) return 'hls';
  } catch {
    // ignore
  }

  const lower = trimmed.toLowerCase();
  if (isGoogleVideoUrl(trimmed)) return 'mp4';
  if (lower.includes('player.mediadelivery.net')) return 'bunny';
  if (lower.includes('.m3u8')) return 'hls';
  if (lower.includes('.mp4')) return 'mp4';
  if (lower.includes('.webm')) return 'webm';

  return 'iframe';
}

export function buildIframePlayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('player.mediadelivery.net') || host.includes('anitube') && parsed.pathname.includes('/embed/')) {
      return trimmed;
    }
  } catch {
    // ignore
  }
  return trimmed;
}

export function buildIframeSrcWithFreshTime(url: string): string {
  return url;
}

export function getIframeElementProps(_url: string) {
  return {
    allow: 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture',
    sandbox: 'allow-scripts allow-same-origin allow-forms allow-presentation',
    referrerPolicy: 'no-referrer' as const,
  };
}

export function getNextFallbackSourceIndex(
  sources: Array<{ slot?: number | null } | unknown> | null | undefined,
  currentIndex: number,
  failed?: Set<number> | null
): number | null {
  if (!sources || !Array.isArray(sources) || sources.length <= 1) {
    return null;
  }

  const len = sources.length;
  const safeCurrent =
    typeof currentIndex === 'number' && Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < len
      ? currentIndex
      : -1;

  if (safeCurrent >= 0) {
    for (let step = 1; step < len; step++) {
      const idx = (safeCurrent + step) % len;
      const candidate = sources[idx];
      if (!candidate) continue;

      const slot =
        typeof candidate === 'object' && candidate !== null && 'slot' in candidate
          ? Number((candidate as { slot: unknown }).slot)
          : null;

      if (slot !== null && !Number.isNaN(slot) && failed && failed.has(slot)) {
        continue;
      }

      return idx;
    }
  } else {
    for (let idx = 0; idx < len; idx++) {
      const candidate = sources[idx];
      if (!candidate) continue;

      const slot =
        typeof candidate === 'object' && candidate !== null && 'slot' in candidate
          ? Number((candidate as { slot: unknown }).slot)
          : null;

      if (slot !== null && !Number.isNaN(slot) && failed && failed.has(slot)) {
        continue;
      }

      return idx;
    }
  }

  return null;
}

export function isEmbedAllowedFinalHost(_hostname: string): boolean {
  return true;
}

export function isEmbedProxiedHost(_hostname: string): boolean {
  return false;
}

export const EMBED_DIRECT_HOSTS = [] as const;
export const EMBED_NO_REFERRER_HOSTS = [] as const;
export const EMBED_PROXIED_HOSTS = [] as const;

export function getIframeReferrerPolicy(): string {
  return 'no-referrer';
}

export function hasUrlHashParams(): boolean {
  return false;
}

export function normalizeVideoSource(
  rawUrl: string,
  slot: 1 | 2 | 3 | 4 | 5 = 1,
  explicitKind?: ExplicitSourceKind | string | null
): NormalizedVideoSource | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const urlCheck = validateHttpUrl(trimmed, MAX_VIDEO_SOURCE_URL_LENGTH);
  if (!urlCheck.valid || !urlCheck.normalizedUrl) return null;

  const resolvedUrl = urlCheck.normalizedUrl;
  if (isBlockedBlobUrl(resolvedUrl)) return null;

  let kind = detectSourceKind(resolvedUrl, explicitKind);
  let provider = 'direct';
  let formatLabel = 'Player Direto';
  let needsProxy = true;
  let requiresServerResolve = false;

  try {
    const parsed = new URL(resolvedUrl);
    const host = parsed.hostname.toLowerCase();

    if (host.includes('player.mediadelivery.net')) {
      provider = 'bunny';
      formatLabel = 'Bunny Stream · HLS';
      kind = 'bunny';
      needsProxy = false;
      requiresServerResolve = true;
    } else if (host.includes('mux.com')) {
      provider = 'mux';
      formatLabel = 'Mux · HLS';
      kind = 'hls';
      needsProxy = true;
      if (host.includes('player.mux.com')) {
        const playbackId = parsed.pathname.replace(/^\/+/, '').split('/')[0];
        if (playbackId) {
          const newParsed = new URL(`https://stream.mux.com/${playbackId}.m3u8`);
          for (const [k, v] of parsed.searchParams.entries()) newParsed.searchParams.set(k, v);
          return {
            slot,
            label: `Player ${slot}`,
            rawUrl: resolvedUrl,
            resolvedUrl: newParsed.toString(),
            fallbackIframeUrl: resolvedUrl,
            kind: 'hls',
            provider: 'mux',
            needsProxy: true,
            requiresServerResolve: false,
            formatLabel: 'Mux · HLS',
            isExpirable: hasExpirableHlsTokens(newParsed.toString()),
          };
        }
      }
    } else if (isMaximaimgHost(host)) {
      provider = 'maximaimg';
      formatLabel = kind === 'hls' ? 'Maximaimg · HLS' : 'Maximaimg · Vídeo';
      needsProxy = true;
    } else if (isR2StorageUrl(resolvedUrl)) {
      provider = 'r2';
      formatLabel = kind === 'hls' ? 'R2 · HLS' : 'R2 · MP4';
      needsProxy = true;
    } else if (isGoogleVideoUrl(resolvedUrl)) {
      provider = 'googlevideo';
      formatLabel = 'Google Video · MP4';
      kind = 'mp4';
      needsProxy = true;
    } else if (kind === 'hls') {
      provider = 'hls';
      formatLabel = 'Stream · HLS';
      needsProxy = true;
    } else if (kind === 'mp4' || kind === 'webm') {
      provider = 'direct';
      formatLabel = kind.toUpperCase();
      needsProxy = true;
    } else {
      provider = 'iframe';
      formatLabel = 'Embed · Iframe';
      kind = 'iframe';
      needsProxy = false;
    }
  } catch {
    // fallback
  }

  const isExpirable = isR2StorageUrl(resolvedUrl) || isGoogleVideoUrl(resolvedUrl) || hasExpirableHlsTokens(resolvedUrl);

  return {
    slot,
    label: `Player ${slot}`,
    rawUrl: resolvedUrl,
    resolvedUrl,
    fallbackIframeUrl: resolvedUrl,
    kind,
    provider,
    needsProxy,
    requiresServerResolve,
    formatLabel,
    isExpirable,
    expirableReason: isExpirable ? 'Link com assinatura temporária' : null,
    isMirror: false,
  };
}

export function deriveKindFromExtension(rawUrl: string): ExplicitSourceKind {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'mp4';
  try {
    const parsed = new URL(trimmed, 'http://localhost');
    const path = parsed.pathname.toLowerCase();
    if (/\.(m3u8|m3u)$/i.test(path)) return 'hls';
    if (/\.(mp4|m4v|webm)$/i.test(path)) return 'mp4';
  } catch {
    // ignore
  }
  return 'mp4';
}

export interface EpisodeUrlsInput {
  video_url?: string | null;
  video_url_2?: string | null;
  video_url_3?: string | null;
  video_url_4?: string | null;
  video_url_5?: string | null;
  source_kind?: ExplicitSourceKind | string | null;
  source_kind_2?: ExplicitSourceKind | string | null;
  source_kind_3?: ExplicitSourceKind | string | null;
  source_kind_4?: ExplicitSourceKind | string | null;
  source_kind_5?: ExplicitSourceKind | string | null;
  is_mirror?: boolean | null;
  is_mirror_2?: boolean | null;
  is_mirror_3?: boolean | null;
  is_mirror_4?: boolean | null;
  is_mirror_5?: boolean | null;
}

function getSourcePriorityRank(src: NormalizedVideoSource): number {
  if (src.kind !== 'iframe') return 0;
  return 0;
}

export function collectEpisodeSources(episode: EpisodeUrlsInput): NormalizedVideoSource[] {
  const candidates = [
    { slot: 1 as const, url: episode.video_url, kind: episode.source_kind },
    { slot: 2 as const, url: episode.video_url_2, kind: episode.source_kind_2 },
    { slot: 3 as const, url: episode.video_url_3, kind: episode.source_kind_3 },
    { slot: 4 as const, url: episode.video_url_4, kind: episode.source_kind_4 },
    { slot: 5 as const, url: episode.video_url_5, kind: episode.source_kind_5 },
  ];

  const sources: NormalizedVideoSource[] = [];
  for (const item of candidates) {
    if (!item.url || !item.url.trim()) continue;
    if (isBlockedBlobUrl(item.url)) continue;
    const normalized = normalizeVideoSource(item.url, item.slot, item.kind);
    if (normalized) sources.push(normalized);
  }
  return sources.sort((a, b) => getSourcePriorityRank(a) - getSourcePriorityRank(b));
}

export interface EpisodeMirrorInfo {
  hasMirror: boolean;
  slot: 1 | 2 | 3 | 4 | 5 | null;
  url: string | null;
  kind: ExplicitSourceKind | null;
}

export function getEpisodeMirrorInfo(episode: EpisodeUrlsInput): EpisodeMirrorInfo {
  const slots = [
    { slot: 1 as const, url: episode.video_url, explicitKind: episode.source_kind, isMirrorFlag: episode.is_mirror },
    { slot: 2 as const, url: episode.video_url_2, explicitKind: episode.source_kind_2, isMirrorFlag: episode.is_mirror_2 },
    { slot: 3 as const, url: episode.video_url_3, explicitKind: episode.source_kind_3, isMirrorFlag: episode.is_mirror_3 },
    { slot: 4 as const, url: episode.video_url_4, explicitKind: episode.source_kind_4, isMirrorFlag: episode.is_mirror_4 },
    { slot: 5 as const, url: episode.video_url_5, explicitKind: episode.source_kind_5, isMirrorFlag: episode.is_mirror_5 },
  ];

  for (const item of slots) {
    const trimmed = item.url?.trim() ?? '';
    if (!trimmed || isBlockedBlobUrl(trimmed)) continue;
    const urlCheck = validateHttpUrl(trimmed, MAX_VIDEO_SOURCE_URL_LENGTH);
    if (!urlCheck.valid || !urlCheck.normalizedUrl) continue;
    if (item.isMirrorFlag === true && !isR2StorageUrl(urlCheck.normalizedUrl)) {
      const detected = detectSourceKind(urlCheck.normalizedUrl, item.explicitKind);
      return {
        hasMirror: true,
        slot: item.slot,
        url: urlCheck.normalizedUrl,
        kind: normalizeExplicitSourceKind(item.explicitKind) ?? (detected === 'hls' || detected === 'mp4' || detected === 'iframe' ? detected : 'mp4'),
      };
    }
  }

  return { hasMirror: false, slot: null, url: null, kind: null };
}

export interface PublicPlayableSource {
  slot: number;
  label: string;
  kind: SourceKind;
  provider: string;
  needsProxy: boolean;
  requiresServerResolve: boolean;
  formatLabel: string;
  playUrl: string;
  fallbackIframeUrl?: string;
  isExpirable?: boolean;
  isMirror?: boolean;
}

export interface InternalPlayableSource extends NormalizedVideoSource {
  playUrl: string;
}

export function sanitizePlayableSourceForPublic(
  source: InternalPlayableSource | PublicPlayableSource
): PublicPlayableSource {
  return {
    slot: source.slot,
    label: source.label,
    kind: source.kind,
    provider: source.provider,
    needsProxy: source.needsProxy,
    requiresServerResolve: source.requiresServerResolve,
    formatLabel: source.formatLabel,
    playUrl: source.playUrl,
    fallbackIframeUrl: source.fallbackIframeUrl,
    isExpirable: source.isExpirable,
    isMirror: source.isMirror,
  };
}

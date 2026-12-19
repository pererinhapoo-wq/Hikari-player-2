import { isRemoteControlMp4Url, validateHttpUrl } from '@/lib/video-sources';

const TRUSTED_MEDIA_HOSTS = [
  'r2.cloudflarestorage.com',
  'b-cdn.net',
  'bunny.net',
  'mux.com',
  'anitube.biz',
  'anitube.zip',
  'anitube.ninja',
  'anitube22.vip',
  'maximaimg.online',
  'mywallpaper-4k-image.net',
  'hinatasoul.com',
  'googlevideo.com',
  'blogspot.com',
  'githubusercontent.com',
  'anidrive.click',
  'static.anidrive.click',
  'latencywriter-uplink.com',
];

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.webm',
  '.m3u8',
  '.ts',
  '.m3u',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
]);

const DISALLOWED_PROXY_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.php',
  '.js',
  '.mjs',
  '.ts',
  '.tsx',
  '.exe',
  '.sh',
  '.bat',
  '.cmd',
]);

export function isTrustedMediaHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  return TRUSTED_MEDIA_HOSTS.some(
    (allowed) => lower === allowed || lower.endsWith(`.${allowed}`)
  );
}

export function isAllowedProxyMediaUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === 'public.blob.vercel-storage.com' || host.endsWith('.public.blob.vercel-storage.com')) {
    return false; // Block blob requests in proxy
  }
  if (isRemoteControlMp4Url(url)) {
    return true;
  }
  const pathname = url.pathname.toLowerCase();
  for (const ext of ALLOWED_MEDIA_EXTENSIONS) {
    if (pathname.endsWith(ext)) {
      return true;
    }
  }
  const lastSegment = pathname.split('/').pop() ?? '';
  const dotIdx = lastSegment.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = lastSegment.slice(dotIdx);
    if (DISALLOWED_PROXY_EXTENSIONS.has(ext)) {
      return false;
    }
  }
  return true;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  if (
    parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    parts[0] === 0 ||
    parts[0] >= 224
  ) {
    return true;
  }
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fc00:') ||
    lower.startsWith('fd00:') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }
  return false;
}

export function assertSafeExternalUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL vazia.');
  }

  const check = validateHttpUrl(trimmed);
  if (!check.valid || !check.normalizedUrl) {
    throw new Error(`URL externa inválida: ${check.error}`);
  }

  let parsed: URL;
  try {
    parsed = new URL(check.normalizedUrl);
  } catch {
    throw new Error('URL externa malformada.');
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('Protocolo URL não permitido.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!hostname) {
    throw new Error('Hostname ausente na URL.');
  }

  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error('Acesso a endereços locais ou internos não é permitido.');
  }

  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
    if (isPrivateIpv4(hostname)) {
      throw new Error('Endereço IP privado/reservado não permitido.');
    }
  }

  if (hostname.includes(':') && isPrivateIpv6(hostname)) {
    throw new Error('Endereço IPv6 privado/reservado não permitido.');
  }

  return parsed;
}

export async function safeFetchWithRedirects(
  rawUrl: string,
  init?: RequestInit & { headers?: Record<string, string>; timeoutMs?: number },
  maxRedirects = 5
): Promise<{ finalUrl: string; response: Response }> {
  const safeUrl = assertSafeExternalUrl(rawUrl);
  const { timeoutMs, signal: externalSignal, ...restInit } = init ?? {};
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  let onExternalAbort: (() => void) | undefined;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  try {
    let currentUrl = safeUrl.toString();
    let currentMethod = (restInit.method || 'GET').toUpperCase();
    const visitedUrls = new Set<string>([currentUrl]);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validatedHopUrl = assertSafeExternalUrl(currentUrl);
      const response = await fetch(validatedHopUrl.toString(), {
        ...restInit,
        method: currentMethod,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // Ignorar erro ao descartar corpo de redirect
          }
        }
        if (!location) {
          throw new Error('Redirecionamento sem cabeçalho Location.');
        }
        if (hop === maxRedirects) {
          throw new Error(`Número máximo de redirecionamentos (${maxRedirects}) excedido.`);
        }
        const nextUrl = assertSafeExternalUrl(new URL(location, validatedHopUrl).toString()).toString();
        if (visitedUrls.has(nextUrl)) {
          throw new Error('Loop de redirecionamento detectado.');
        }
        visitedUrls.add(nextUrl);
        if (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          currentMethod = 'GET';
        }
        currentUrl = nextUrl;
        continue;
      }

      const finalUrl = response.url
        ? assertSafeExternalUrl(response.url).toString()
        : validatedHopUrl.toString();
      return {
        finalUrl,
        response,
      };
    }

    throw new Error('Falha ao seguir redirecionamentos.');
  } catch (err) {
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}


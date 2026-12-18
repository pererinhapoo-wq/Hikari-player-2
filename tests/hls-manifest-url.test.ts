import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sanitizeUrlForDiag } from '@/lib/audio-diagnostic';
import {
  buildHlsMasterPlaylistContent,
  resolvePlaylistUriForBlobMaster,
  sanitizeUrlForConsole,
} from '@/lib/hls-playback';
import { buildDocumentCsp } from '@/lib/security-headers';

const HIKARI_ORIGIN = 'https://hikariplayer.cc.cd';
const BLOB_MANIFEST_URL =
  'blob:https://hikariplayer.cc.cd/d8d94abb-c528-4802-8101-b00da63d403a';
const BLOB_CURRENT_SRC_URL =
  'blob:https://hikariplayer.cc.cd/7cf54f85-b664-42cb-9480-c24d0d16636b';
const EXTERNAL_VIDEO_URL =
  'https://cdn-video.example.com/hls2/01/ep01/index-v1.m3u8?t=VideoTok_1&s=1795000000&e=14400&sig=abc123';
const EXTERNAL_AUDIO_URL =
  'https://cdn-audio.example.com/hls2-c/01/ep01/index-a1.m3u8?t=AudioTok_2&s=1795000000&e=14400&sig=xyz789';
const PROXY_VIDEO_PATH =
  '/api/proxy/stream?url=https%3A%2F%2Fcdn-video.example.com%2Fmaster.m3u8%3Ftoken%3Dvid&exp=1795000000&sig=pvsig';
const PROXY_AUDIO_PATH =
  '/api/proxy/stream?url=https%3A%2F%2Fcdn-audio.example.com%2Faudio.m3u8%3Ftoken%3Daud&exp=1795000000&sig=pasig';

describe('Resolução de URLs do manifesto master HLS, sanitização de blob: e CSP', () => {
  it('1. preserva URL absoluta externa inalterada (com tokens, assinatura e query strings)', () => {
    expect(resolvePlaylistUriForBlobMaster(EXTERNAL_VIDEO_URL, HIKARI_ORIGIN)).toBe(
      EXTERNAL_VIDEO_URL
    );
    expect(resolvePlaylistUriForBlobMaster(EXTERNAL_AUDIO_URL, HIKARI_ORIGIN)).toBe(
      EXTERNAL_AUDIO_URL
    );
  });

  it('2. resolve URL relativa local com a origem exatamente uma vez', () => {
    const resolvedVideo = resolvePlaylistUriForBlobMaster(PROXY_VIDEO_PATH, HIKARI_ORIGIN);
    const resolvedAudio = resolvePlaylistUriForBlobMaster(PROXY_AUDIO_PATH, `${HIKARI_ORIGIN}/e/ep01`);

    expect(resolvedVideo).toBe(`${HIKARI_ORIGIN}${PROXY_VIDEO_PATH}`);
    expect(resolvedVideo.split(HIKARI_ORIGIN)).toHaveLength(2);
    expect(resolvedAudio).toBe(`${HIKARI_ORIGIN}${PROXY_AUDIO_PATH}`);
    expect(resolvedAudio.split(HIKARI_ORIGIN)).toHaveLength(2);
  });

  it('3. não duplica domínio em URL já pertencente a hikariplayer.cc.cd (HTTP/HTTPS ou blob:)', () => {
    const ownAbsolute = `${HIKARI_ORIGIN}${PROXY_VIDEO_PATH}`;
    expect(resolvePlaylistUriForBlobMaster(ownAbsolute, HIKARI_ORIGIN)).toBe(ownAbsolute);
    expect(resolvePlaylistUriForBlobMaster(ownAbsolute, HIKARI_ORIGIN)).not.toContain(
      `${HIKARI_ORIGIN}${HIKARI_ORIGIN}`
    );
    expect(resolvePlaylistUriForBlobMaster(BLOB_MANIFEST_URL, HIKARI_ORIGIN)).toBe(
      BLOB_MANIFEST_URL
    );
  });

  it('4 e 5. gera manifesto master HLS válido preservando integralmente parâmetros de vídeo e áudio', () => {
    const directMaster = buildHlsMasterPlaylistContent(
      EXTERNAL_VIDEO_URL,
      EXTERNAL_AUDIO_URL,
      HIKARI_ORIGIN
    );
    expect(directMaster).toContain('#EXTM3U');
    expect(directMaster).toContain(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${EXTERNAL_AUDIO_URL}"`
    );
    expect(directMaster.trim().split('\n').pop()).toBe(EXTERNAL_VIDEO_URL);
    expect(directMaster).not.toContain(`${HIKARI_ORIGIN}${HIKARI_ORIGIN}`);

    const proxiedMaster = buildHlsMasterPlaylistContent(
      PROXY_VIDEO_PATH,
      PROXY_AUDIO_PATH,
      HIKARI_ORIGIN
    );
    expect(proxiedMaster).toContain(`URI="${HIKARI_ORIGIN}${PROXY_AUDIO_PATH}"`);
    expect(proxiedMaster.trim().split('\n').pop()).toBe(`${HIKARI_ORIGIN}${PROXY_VIDEO_PATH}`);
    expect(proxiedMaster).not.toContain(`${HIKARI_ORIGIN}${HIKARI_ORIGIN}`);
  });

  it('6. sanitizeUrlForConsole, sanitizeUrlForDiag (video.currentSrc) e sanitizeDiagUrl não duplicam domínio em URLs blob:', () => {
    expect(sanitizeUrlForConsole(BLOB_MANIFEST_URL)).toBe(BLOB_MANIFEST_URL);
    expect(sanitizeUrlForConsole(BLOB_MANIFEST_URL)).not.toContain(
      `${HIKARI_ORIGIN}${HIKARI_ORIGIN}`
    );
    expect(sanitizeUrlForConsole(BLOB_CURRENT_SRC_URL)).toBe(BLOB_CURRENT_SRC_URL);
    expect(sanitizeUrlForConsole('data:application/vnd.apple.mpegurl;base64,AAAA')).toBe(
      'data:[omitted]'
    );

    expect(sanitizeUrlForDiag(BLOB_MANIFEST_URL)).toBe(BLOB_MANIFEST_URL);
    expect(sanitizeUrlForDiag(BLOB_CURRENT_SRC_URL)).toBe(BLOB_CURRENT_SRC_URL);
    expect(sanitizeUrlForDiag(BLOB_CURRENT_SRC_URL)).not.toContain(
      `${HIKARI_ORIGIN}${HIKARI_ORIGIN}`
    );
    expect(sanitizeUrlForDiag('data:application/vnd.apple.mpegurl;base64,AAAA')).toBe(
      'data:[omitted]'
    );

    const playerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
      'utf8'
    );
    expect(playerSource).toMatch(/if\s*\(u\.protocol\s*===\s*'blob:'\)\s*\{\s*return\s*`blob:\$\{u\.pathname\}`;/);
  });

  it('7. CSP de produção permite blob: em connect-src para que HLS.js carregue o manifesto master blob:', () => {
    const csp = buildDocumentCsp({ nonce: 'testNonce==' });
    const connectSrc = csp
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('connect-src'));
    expect(connectSrc).toBe("connect-src 'self' blob: https:");
  });
});

import {
  APIConnectionError,
  APIConnectionTimeoutError,
  AuthenticationError,
} from '@imagekit/nodejs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { executeAdminEpisodeSave } from '@/lib/admin-episode-save';
import {
  buildDubbedEpisodeInput,
  createEpisode,
  duplicateEpisodeToDubbed,
  EpisodeConflictError,
  type PlayerEpisode,
} from '@/lib/db';
import {
  createEpisodeIdReservationToken,
  reserveEpisodeId,
  verifyEpisodeIdReservationToken,
} from '@/lib/episode-reservation';
import { PLACEHOLDER_IMAGE_PATH, resolvePlayerPosterUrl } from '@/lib/image-optimization';
import { buildSignedProxyPath, rewriteM3u8Playlist } from '@/lib/proxy-signing';
import { executeReservedEpisodeCreation } from '@/lib/server-fns';
import { handleProxyStreamRequest } from '@/lib/stream-proxy';
import {
  buildThumbnailTimestamps,
  classifyHlsThumbnailError,
  formatThumbnailTimeLabel,
  MAX_THUMBNAIL_UPLOAD_BYTES,
  pickBestThumbnailCandidate,
  pickPreferredHlsLevelIndex,
  resolvePendingThumbnailUrl,
  resolveThumbnailUploadFilename,
} from '@/lib/thumbnail-utils';
import {
  buildImageKitThumbnailTarget,
  buildThumbnailBlobPathname,
  defaultUploadToImageKit,
  detectImageMagicMime,
  handleThumbnailUploadRequest,
  normalizeAndValidateImageKitUrl,
  resetThumbnailUploadGuards,
  resolveImageKitUploadMaxRetries,
  resolveThumbnailSourceForAdmin,
} from '@/lib/thumbnails';

function makeEpisode(overrides: Partial<PlayerEpisode> = {}): PlayerEpisode {
  return {
    id: 'ep-thumb-1',
    anime_name: 'Solo Leveling',
    episode_number: '01',
    opening_start_seconds: null,
    opening_end_seconds: null,
    title: 'Episódio 1',
    poster_url: 'https://cdn.example.com/poster-original.jpg',
    video_url: 'https://anitube22.vip/embed/123',
    source_kind: 'iframe',
    is_mirror: false,
    force_proxy: null,
    video_url_2: null,
    source_kind_2: null,
    is_mirror_2: false,
    force_proxy_2: null,
    video_url_3: null,
    source_kind_3: null,
    is_mirror_3: false,
    force_proxy_3: null,
    video_url_4: null,
    source_kind_4: null,
    is_mirror_4: false,
    force_proxy_4: null,
    video_url_5: null,
    source_kind_5: null,
    is_mirror_5: false,
    force_proxy_5: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeFakeJpegBytes(size = 1024): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(size));
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  return bytes;
}

function makeFakeWebpBytes(size = 1024): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(size));
  // RIFF .... WEBP
  bytes[0] = 0x52;
  bytes[1] = 0x49;
  bytes[2] = 0x46;
  bytes[3] = 0x46;
  bytes[8] = 0x57;
  bytes[9] = 0x45;
  bytes[10] = 0x42;
  bytes[11] = 0x50;
  return bytes;
}

function makeFakePngBytes(size = 1024): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(size));
  bytes[0] = 0x89;
  bytes[1] = 0x50;
  bytes[2] = 0x4e;
  bytes[3] = 0x47;
  bytes[4] = 0x0d;
  bytes[5] = 0x0a;
  bytes[6] = 0x1a;
  bytes[7] = 0x0a;
  return bytes;
}

describe('buildThumbnailTimestamps', () => {
  it('returns 12 distinct spread timestamps avoiding frame 0 and final credits', () => {
    const times = buildThumbnailTimestamps(1440, 12); // 24 min episode
    expect(times).toHaveLength(12);
    expect(times[0]).toBeGreaterThan(10);
    expect(times[times.length - 1]).toBeLessThan(1440);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]).toBeGreaterThan(times[i - 1]);
    }
  });

  it('respects smaller requests and handles short clips safely', () => {
    expect(buildThumbnailTimestamps(600, 5)).toHaveLength(5);
    const shortTimes = buildThumbnailTimestamps(3, 12);
    expect(shortTimes.length).toBeGreaterThanOrEqual(5);
    expect(shortTimes.length).toBeLessThanOrEqual(12);
    expect(shortTimes[0]).toBeGreaterThan(0);
    expect(shortTimes[shortTimes.length - 1]).toBeLessThan(3);
  });

  it('returns empty array for invalid durations and formats time labels cleanly', () => {
    expect(buildThumbnailTimestamps(0)).toEqual([]);
    expect(buildThumbnailTimestamps(Number.NaN)).toEqual([]);
    expect(formatThumbnailTimeLabel(125)).toBe('02:05');
    expect(formatThumbnailTimeLabel(3665)).toBe('1:01:05');
  });
});

describe('pickBestThumbnailCandidate & resolveThumbnailSourceForAdmin', () => {
  it('prioritizes Vercel Blob video URL even when slot 1 is an external embed', async () => {
    const blobUrl =
      'https://q70piqtcusyiwtbz.public.blob.vercel-storage.com/mirrors/sem-anime/cI5nEfJUlGMA-_RXK0aww.mp4';
    const ep = makeEpisode({
      video_url: 'https://anitube22.vip/embed/123',
      source_kind: 'iframe',
      video_url_2: blobUrl,
      source_kind_2: 'mp4',
      is_mirror_2: true,
    });

    const plan = await resolveThumbnailSourceForAdmin(
      {
        episodeId: ep.id,
        videoUrl: ep.video_url,
        sourceKind: 'iframe',
      },
      {
        isDbConfigured: () => true,
        getEpisodeById: async () => ep,
        signProxyUrl: (url) => `/api/proxy/stream?url=${encodeURIComponent(url)}`,
      }
    );

    expect(plan.ok).toBe(true);
    expect(plan.mode).toBe('direct');
    expect(plan.blobPreferred).toBe(true);
    expect(plan.directUrl).toBe(blobUrl);
    expect(plan.sourceLabel).toContain('Vercel Blob');
  });

  it('supports MP4, WebM, M3U8, and Mux player sources', async () => {
    const mp4 = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.com/videos/ep01.mp4' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(mp4.ok).toBe(true);
    expect(mp4.mode).toBe('direct');
    expect(mp4.sourceKind).toBe('mp4');

    const webm = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.com/videos/ep01.webm' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(webm.ok).toBe(true);
    expect(webm.mode).toBe('direct');
    expect(webm.sourceKind).toBe('webm');

    const hls = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.com/hls/master.m3u8' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(hls.ok).toBe(true);
    expect(hls.mode).toBe('hls');

    const mux = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://player.mux.com/PlaybackId123456' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(mux.ok).toBe(true);
    expect(mux.mode).toBe('hls');
    expect(mux.directUrl).toBe('https://stream.mux.com/PlaybackId123456.m3u8');
  });

  it('resolves Bunny embed to HLS when accessible and reports incompatibility cleanly when blocked', async () => {
    const resolved = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://player.mediadelivery.net/embed/123/12345678-1234-1234-1234-1234567890ab' },
      {
        resolveBunny: async (embedUrl) => ({
          ok: true,
          embedUrl,
          hlsUrl: 'https://vz-abc.b-cdn.net/12345678-1234-1234-1234-1234567890ab/playlist.m3u8',
        }),
        signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}`,
      }
    );
    expect(resolved.ok).toBe(true);
    expect(resolved.mode).toBe('hls');
    expect(resolved.directUrl).toContain('playlist.m3u8');

    const blocked = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://player.mediadelivery.net/embed/123/12345678-1234-1234-1234-1234567890ab' },
      {
        resolveBunny: async (embedUrl) => ({
          ok: false,
          embedUrl,
          reason: 'Playlist protegida',
        }),
      }
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.mode).toBe('incompatible');
    expect(blocked.reason).toContain('Playlist protegida');
  });

  it('returns clear incompatibility message for iframe embeds without direct/Blob video', async () => {
    const plan = await resolveThumbnailSourceForAdmin({
      videoUrl: 'https://filevideo1.com/embed/abc123',
      sourceKind: 'iframe',
    });
    expect(plan.ok).toBe(false);
    expect(plan.mode).toBe('incompatible');
    expect(plan.reason).toContain('embed externo');
    expect(plan.reason).toContain('filevideo1.com');
  });

  it('prefers direct MP4/HLS over iframe when multiple form/episode sources exist without Blob', () => {
    const picked = pickBestThumbnailCandidate([
      { slot: 1, url: 'https://anitube22.vip/embed/1', kind: 'iframe' },
      { slot: 2, url: 'https://cdn.example.com/ep01.mp4', kind: 'mp4' },
    ]);
    expect(picked?.kind).toBe('mp4');
    expect(picked?.slot).toBe(2);
  });

  it('1. URL M3U8 atual no formulário prevalece sobre MP4 antigo no Blob', async () => {
    const blobMp4 = 'https://q70piqtcusyiwtbz.public.blob.vercel-storage.com/mirrors/ep01.mp4';
    const m3u8Form = 'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/t/tsuihou/21v2.mp4/index.m3u8';
    const ep = makeEpisode({
      video_url: blobMp4,
      source_kind: 'mp4',
      is_mirror: true,
    });

    const plan = await resolveThumbnailSourceForAdmin(
      {
        episodeId: ep.id,
        videoUrl: m3u8Form,
        sourceKind: 'hls',
      },
      {
        isDbConfigured: () => true,
        getEpisodeById: async () => ep,
        signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}`,
      }
    );

    expect(plan.ok).toBe(true);
    expect(plan.mode).toBe('hls');
    expect(plan.sourceUrl).toBe(m3u8Form);
    expect(plan.blobPreferred).toBe(false);
    expect(plan.sourceLabel).toBe('M3U8 externo');
  });

  it('2. URL MP4 atual no formulário continua funcionando', async () => {
    const mp4Form = 'https://cdn.example.com/videos/current.mp4';
    const plan = await resolveThumbnailSourceForAdmin(
      { videoUrl: mp4Form },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(plan.ok).toBe(true);
    expect(plan.mode).toBe('direct');
    expect(plan.sourceKind).toBe('mp4');
    expect(plan.sourceUrl).toBe(mp4Form);
    expect(plan.sourceLabel).toBe('MP4 externo');
  });

  it('3. URL WebM atual não é substituída por outra fonte', async () => {
    const webmForm = 'https://cdn.example.com/videos/current.webm';
    const plan = await resolveThumbnailSourceForAdmin(
      { videoUrl: webmForm },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(plan.ok).toBe(true);
    expect(plan.mode).toBe('direct');
    expect(plan.sourceKind).toBe('webm');
    expect(plan.sourceUrl).toBe(webmForm);
    expect(plan.sourceLabel).toBe('WebM');
  });

  it('4. Alterar o endereço no formulário altera a fonte enviada à extração e 5. Identificação corresponde à fonte', async () => {
    const planA = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.com/ep1.mp4' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(planA.sourceUrl).toContain('ep1.mp4');
    expect(planA.sourceLabel).toBe('MP4 externo');

    const planB = await resolveThumbnailSourceForAdmin(
      { videoUrl: 'https://cdn.example.com/ep2.m3u8' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(planB.sourceUrl).toContain('ep2.m3u8');
    expect(planB.sourceLabel).toBe('M3U8 externo');
  });

  it('6. Dados antigos do episódio não sobrescrevem a URL atual do formulário', async () => {
    const oldBlob = 'https://q70piqtcusyiwtbz.public.blob.vercel-storage.com/old.mp4';
    const newM3u8 = 'https://cdn.example.com/new/index.m3u8';
    const ep = makeEpisode({ video_url: oldBlob, is_mirror: true });

    const plan = await resolveThumbnailSourceForAdmin(
      { episodeId: ep.id, videoUrl: newM3u8, sourceKind: 'hls' },
      {
        isDbConfigured: () => true,
        getEpisodeById: async () => ep,
        signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}`,
      }
    );
    expect(plan.sourceUrl).toBe(newM3u8);
    expect(plan.mode).toBe('hls');
  });
});

describe('image magic bytes & pathname helpers', () => {
  it('verifies JPEG, PNG, and WebP magic headers and rejects HTML/scripts', () => {
    expect(detectImageMagicMime(makeFakeJpegBytes())).toBe('image/jpeg');
    expect(
      detectImageMagicMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
    ).toBe('image/png');
    expect(
      detectImageMagicMime(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
      )
    ).toBe('image/webp');
    expect(detectImageMagicMime(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
  });

  it('builds sanitized thumbnail blob pathnames', () => {
    expect(buildThumbnailBlobPathname('Frieren: Beyond', 'ep_01', 'jpg')).toBe(
      'thumbnails/frieren-beyond/ep_01.jpg'
    );
    expect(buildThumbnailBlobPathname('', '../evil/path', 'jpg')).toBe(
      'thumbnails/sem-anime/evilpath.jpg'
    );
  });
});

describe('handleThumbnailUploadRequest (ImageKit)', () => {
  const TEST_ENDPOINT = 'https://ik.imagekit.io/s5zfprrzl';
  const TEST_PRIVATE_KEY = 'private_unit_test_secret_never_exposed';

  beforeEach(() => {
    vi.restoreAllMocks();
    resetThumbnailUploadGuards();
  });

  it('1-3. enforces POST, same-origin/CSRF, and admin session authentication', async () => {
    const getRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'GET' })
    );
    expect(getRes.status).toBe(405);

    const badOriginRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST' }),
      { verifyAdmin: () => ({ authenticated: true, sameOrigin: false }) }
    );
    expect(badOriginRes.status).toBe(403);

    const unauthRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST' }),
      { verifyAdmin: () => ({ authenticated: false, sameOrigin: true }) }
    );
    expect(unauthRes.status).toBe(401);

    const badContentTypeRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      { verifyAdmin: () => ({ authenticated: true, sameOrigin: true }) }
    );
    expect(badContentTypeRes.status).toBe(415);
  });

  it('4-6. rejects oversized files (>512KB), invalid MIME, and spoofed JPEG/HTML payloads', async () => {
    const fakeSvgForm = new FormData();
    fakeSvgForm.append('file', new Blob(['<svg></svg>'], { type: 'image/jpeg' }), 'fake.jpg');

    const badMagicRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: fakeSvgForm }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
      }
    );
    expect(badMagicRes.status).toBe(400);

    const badJpegBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b]);
    const badJpegForm = new FormData();
    badJpegForm.append('file', new Blob([badJpegBytes], { type: 'image/jpeg' }), 'bad.jpg');

    const badJpegRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: badJpegForm }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
      }
    );
    expect(badJpegRes.status).toBe(400);

    const hugeForm = new FormData();
    hugeForm.append(
      'file',
      new Blob([makeFakeWebpBytes(MAX_THUMBNAIL_UPLOAD_BYTES + 64)], { type: 'image/webp' }),
      'huge.webp'
    );
    const hugeRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: hugeForm }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
      }
    );
    expect(hugeRes.status).toBe(400);
  });

  it('7-8 & 12-13. uploads valid WebP and PNG thumbnails to ImageKit, validates endpoint URL, and sets deterministic overwrite with cache-buster', async () => {
    const webpForm = new FormData();
    webpForm.append('file', new Blob([makeFakeWebpBytes(2048)], { type: 'image/webp' }), 'thumbnail.webp');
    webpForm.append('animeName', 'Jujutsu Kaisen');
    webpForm.append('episodeId', 'ep-123');

    const uploadToImageKit = vi.fn(async (input) => ({
      url: `${TEST_ENDPOINT}${input.folder}/${input.fileName}`,
      fileId: 'ik_file_123',
      filePath: `${input.folder}/${input.fileName}`,
      versionInfo: { id: 'ver_abc_1', name: 'v1' },
    }));

    const webpRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: webpForm }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit,
      }
    );

    expect(webpRes.status).toBe(200);
    const webpBody = (await webpRes.json()) as {
      ok: boolean;
      success: boolean;
      url: string;
      fileId: string;
      pathname: string;
    };
    expect(webpBody.ok).toBe(true);
    expect(webpBody.success).toBe(true);
    expect(webpBody.fileId).toBe('ik_file_123');
    expect(webpBody.url).toMatch(
      new RegExp(
        `^${TEST_ENDPOINT}/thumbnails/jujutsu-kaisen/episode-ep-123-[A-Za-z0-9_-]+\\.webp\\?v=ver_abc_1$`
      )
    );
    expect(uploadToImageKit).toHaveBeenCalledTimes(1);
    expect(uploadToImageKit.mock.calls[0]?.[0]).toMatchObject({
      folder: '/thumbnails/jujutsu-kaisen',
      useUniqueFileName: false,
      overwriteFile: true,
      maxRetries: 1,
      mimeType: 'image/webp',
    });
    expect(uploadToImageKit.mock.calls[0]?.[0]?.fileName).toMatch(
      /^episode-ep-123-[A-Za-z0-9_-]+\.webp$/
    );

    // PNG + new episode without episodeId uses unique filename
    const pngForm = new FormData();
    pngForm.append('file', new Blob([makeFakePngBytes(2048)], { type: 'image/png' }), 'thumbnail.png');
    pngForm.append('animeName', 'Frieren');
    pngForm.append('episodeId', '');

    const uploadUnique = vi.fn(async (input) => ({
      url: `${TEST_ENDPOINT}${input.folder}/episode-novo_xyz789.png`,
      fileId: 'ik_file_456',
      filePath: `${input.folder}/episode-novo_xyz789.png`,
    }));

    const pngRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: pngForm }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: uploadUnique,
      }
    );

    expect(pngRes.status).toBe(200);
    const pngBody = (await pngRes.json()) as { success: boolean; url: string; fileId: string };
    expect(pngBody.success).toBe(true);
    expect(pngBody.fileId).toBe('ik_file_456');
    expect(pngBody.url).toBe(`${TEST_ENDPOINT}/thumbnails/frieren/episode-novo_xyz789.png`);
    expect(uploadUnique.mock.calls[0]?.[0]).toMatchObject({
      folder: '/thumbnails/frieren',
      fileName: 'episode-novo.png',
      useUniqueFileName: true,
      overwriteFile: false,
      maxRetries: 0,
      mimeType: 'image/png',
    });
  });

  it('9. returns HTTP 503 when ImageKit environment variables are missing', async () => {
    const prevKey = process.env.IMAGEKIT_PRIVATE_KEY;
    const prevEndpoint = process.env.IMAGEKIT_URL_ENDPOINT;
    delete process.env.IMAGEKIT_PRIVATE_KEY;
    delete process.env.IMAGEKIT_URL_ENDPOINT;

    try {
      const form = new FormData();
      form.append('file', new Blob([makeFakeWebpBytes(1024)], { type: 'image/webp' }), 'thumb.webp');

      const res = await handleThumbnailUploadRequest(
        new Request('https://example.com/api/thumbnails', { method: 'POST', body: form }),
        { verifyAdmin: () => ({ authenticated: true, sameOrigin: true }) }
      );
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(text).not.toContain('private_');
    } finally {
      if (prevKey !== undefined) process.env.IMAGEKIT_PRIVATE_KEY = prevKey;
      if (prevEndpoint !== undefined) process.env.IMAGEKIT_URL_ENDPOINT = prevEndpoint;
    }
  });

  it('10-11 & 13. handles ImageKit authentication error, network/timeout error, and mismatched URL endpoint safely', async () => {
    const makeForm = () => {
      const f = new FormData();
      f.append('file', new Blob([makeFakeWebpBytes(1024)], { type: 'image/webp' }), 'thumb.webp');
      f.append('animeName', 'Anime Teste');
      f.append('episodeId', 'ep-err');
      return f;
    };

    const authErrRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: makeForm() }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: async () => {
          throw new AuthenticationError(401, { message: `bad ${TEST_PRIVATE_KEY}` }, 'Auth failed', new Headers());
        },
      }
    );
    expect(authErrRes.status).toBe(502);
    expect(await authErrRes.text()).not.toContain(TEST_PRIVATE_KEY);

    const netErrRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: makeForm() }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: async () => {
          throw new APIConnectionError({ message: 'ECONNRESET' });
        },
      }
    );
    expect(netErrRes.status).toBe(502);

    const timeoutErrRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: makeForm() }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: async () => {
          throw new APIConnectionTimeoutError({ message: 'Timed out' });
        },
      }
    );
    expect(timeoutErrRes.status).toBe(504);

    const foreignUrlRes = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: makeForm() }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: async () => ({
          url: 'https://ik.imagekit.io/other_account/thumbnails/evil.webp',
          fileId: 'bad_id',
        }),
      }
    );
    expect(foreignUrlRes.status).toBe(502);
  });

  it('14-16. prevents duplicate upload on retry, preserves manual URL & legacy Blob fallback, and keeps dub duplication compatible', async () => {
    const bytes = makeFakeWebpBytes(1500);
    const makeRetryForm = () => {
      const f = new FormData();
      f.append('file', new Blob([bytes], { type: 'image/webp' }), 'thumbnail.webp');
      f.append('animeName', 'Retry Anime');
      f.append('episodeId', 'ep-retry');
      return f;
    };

    const uploadToImageKit = vi.fn(async (input) => ({
      url: `${TEST_ENDPOINT}${input.folder}/${input.fileName}`,
      fileId: 'ik_retry_1',
      filePath: `${input.folder}/${input.fileName}`,
      versionInfo: { id: 'ver_retry_1', name: 'v1' },
    }));

    // Server-side dedupe avoids duplicate upload if exact same payload arrives twice
    const first = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: makeRetryForm() }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit,
      }
    );
    const second = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: makeRetryForm() }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit,
      }
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(uploadToImageKit).toHaveBeenCalledTimes(1);

    // Client-side helper reuses pending URL when Neon save fails and clears on manual URL/other frame
    const pending = {
      thumbId: 'thumb-2',
      url: `${TEST_ENDPOINT}/thumbnails/retry-anime/episode-ep-retry.webp?v=ver_retry_1`,
    };
    expect(resolvePendingThumbnailUrl('thumb-2', pending)).toBe(pending.url);
    expect(resolvePendingThumbnailUrl('thumb-3', pending)).toBeNull();
    expect(resolvePendingThumbnailUrl(null, pending)).toBeNull();
    expect(resolveThumbnailUploadFilename('image/webp')).toBe('thumbnail.webp');
    expect(resolveThumbnailUploadFilename('image/jpeg')).toBe('thumbnail.jpg');

    // Legacy Blob poster_url stays untouched in DB and falls back safely in frontend, while ImageKit/manual URLs are preserved
    expect(
      resolvePlayerPosterUrl(
        'https://q70piqtcusyiwtbz.public.blob.vercel-storage.com/thumbnails/old.jpg'
      )
    ).toBe(PLACEHOLDER_IMAGE_PATH);
    expect(resolvePlayerPosterUrl(pending.url)).toBe(pending.url);
    expect(resolvePlayerPosterUrl('https://cdn.example.com/manual-poster.jpg')).toBe(
      'https://cdn.example.com/manual-poster.jpg'
    );
    expect(
      normalizeAndValidateImageKitUrl(
        `${TEST_ENDPOINT}/thumbnails/a/episode-1.webp`,
        TEST_ENDPOINT,
        'v2'
      )
    ).toBe(`${TEST_ENDPOINT}/thumbnails/a/episode-1.webp?v=v2`);

    // Target path builder (versioned) & dubbed episode duplication reuse poster_url without reupload
    expect(buildImageKitThumbnailTarget('Frieren: Beyond', 'ep_09', 'webp', 'v2026-1')).toEqual({
      folder: '/thumbnails/frieren-beyond',
      fileName: 'episode-ep_09-v2026-1.webp',
      useUniqueFileName: false,
      overwriteFile: true,
      fullPath: '/thumbnails/frieren-beyond/episode-ep_09-v2026-1.webp',
    });

    const originalEp = makeEpisode({ poster_url: pending.url });
    const dubbedInput = buildDubbedEpisodeInput(originalEp);
    expect(dubbedInput.poster_url).toBe(pending.url);
  });

  it('14. generates strictly distinct fallback cache-buster versions on rapid consecutive uploads without versionInfo.id', async () => {
    const formA = new FormData();
    formA.append('file', new Blob([makeFakeWebpBytes(1200)], { type: 'image/webp' }), 'a.webp');
    formA.append('animeName', 'Rapid Anime');
    formA.append('episodeId', 'ep-rapid');

    const formB = new FormData();
    const otherBytes = makeFakeWebpBytes(1200);
    otherBytes[20] = 0x77;
    formB.append('file', new Blob([otherBytes], { type: 'image/webp' }), 'b.webp');
    formB.append('animeName', 'Rapid Anime');
    formB.append('episodeId', 'ep-rapid');

    const uploadNoVersionInfo = vi.fn(async (input) => ({
      url: `${TEST_ENDPOINT}${input.folder}/${input.fileName}`,
      fileId: `id_${input.fileName}`,
      filePath: `${input.folder}/${input.fileName}`,
      versionInfo: null,
    }));

    const resA = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: formA }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: uploadNoVersionInfo,
      }
    );
    const resB = await handleThumbnailUploadRequest(
      new Request('https://example.com/api/thumbnails', { method: 'POST', body: formB }),
      {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        imagekitPrivateKey: TEST_PRIVATE_KEY,
        imagekitUrlEndpoint: TEST_ENDPOINT,
        uploadToImageKit: uploadNoVersionInfo,
      }
    );

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = (await resA.json()) as { url: string };
    const bodyB = (await resB.json()) as { url: string };
    const urlA = new URL(bodyA.url);
    const urlB = new URL(bodyB.url);
    expect(urlA.pathname).not.toBe(urlB.pathname);
    expect(urlA.searchParams.get('v')).toBeTruthy();
    expect(urlB.searchParams.get('v')).toBeTruthy();
    expect(urlA.searchParams.get('v')).not.toBe(urlB.searchParams.get('v'));
  });

  it('7-10. enforces SDK retry policy (maxRetries=0 for unique filenames, maxRetries=1 for versioned deterministic filenames) and tests real SDK timeout behavior', async () => {
    expect(
      resolveImageKitUploadMaxRetries({ useUniqueFileName: true, overwriteFile: false })
    ).toBe(0);
    expect(
      resolveImageKitUploadMaxRetries({ useUniqueFileName: false, overwriteFile: true })
    ).toBe(1);

    // Simula timeout no fetch para upload com useUniqueFileName: true -> NÃO deve haver retry (1 tentativa de upload)
    const uniqueFetchSpy = Object.assign(
      vi.fn(async () => {
        throw new DOMException('Timed out', 'AbortError');
      }),
      { Response }
    );
    await expect(
      defaultUploadToImageKit(
        {
          bytes: makeFakeWebpBytes(512),
          mimeType: 'image/webp',
          folder: '/thumbnails/teste',
          fileName: 'episode-novo.webp',
          useUniqueFileName: true,
          overwriteFile: false,
          privateKey: TEST_PRIVATE_KEY,
          urlEndpoint: TEST_ENDPOINT,
        },
        { fetch: uniqueFetchSpy as unknown as typeof fetch }
      )
    ).rejects.toThrow();
    expect(uniqueFetchSpy).toHaveBeenCalledTimes(1);

    // Simula erro 503 transitório seguido de sucesso em upload versionado determinístico -> 1 retry seguro no mesmo caminho
    let versionedAttempt = 0;
    const versionedFetchSpy = Object.assign(
      vi.fn(async () => {
        versionedAttempt += 1;
        if (versionedAttempt === 1) {
          return new Response(JSON.stringify({ message: 'Upstream busy' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            url: `${TEST_ENDPOINT}/thumbnails/teste/episode-ep1-v1.webp`,
            fileId: 'ik_ok_after_retry',
            filePath: '/thumbnails/teste/episode-ep1-v1.webp',
            versionInfo: { id: 'ver_retry_ok', name: 'v1' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }),
      { Response }
    );

    const retriedResult = await defaultUploadToImageKit(
      {
        bytes: makeFakeWebpBytes(512),
        mimeType: 'image/webp',
        folder: '/thumbnails/teste',
        fileName: 'episode-ep1-v1.webp',
        useUniqueFileName: false,
        overwriteFile: true,
        privateKey: TEST_PRIVATE_KEY,
        urlEndpoint: TEST_ENDPOINT,
      },
      { fetch: versionedFetchSpy as unknown as typeof fetch }
    );
    expect(versionedFetchSpy).toHaveBeenCalledTimes(2);
    expect(retriedResult.fileId).toBe('ik_ok_after_retry');
  });
});

describe('Reserva de ID no servidor, criação idempotente no Neon e fluxo de salvamento na UI', () => {
  const TEST_ENDPOINT = 'https://ik.imagekit.io/s5zfprrzl';
  const TEST_PRIVATE_KEY = 'private_unit_test_secret_never_exposed';

  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = '0123456789abcdef0123456789abcdef';
    resetThumbnailUploadGuards();
  });

  function createFakeNeonSql(initialRows: PlayerEpisode[] = []) {
    const store = new Map<string, Record<string, unknown>>();
    for (const row of initialRows) {
      store.set(row.id, { ...row });
    }
    let insertCalls = 0;

    const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join(' ').replace(/\s+/g, ' ').trim();
      if (/^SELECT\s+/i.test(query) && /WHERE id =/i.test(query)) {
        const id = String(values[0]);
        const found = store.get(id);
        return found ? [found] : [];
      }
      if (/^INSERT INTO public\.player_episodes/i.test(query)) {
        insertCalls += 1;
        const id = String(values[0]);
        if (store.has(id)) {
          const dupErr = new Error('duplicate key value violates unique constraint') as Error & {
            code?: string;
          };
          dupErr.code = '23505';
          throw dupErr;
        }
        const row: Record<string, unknown> = {
          id,
          anime_name: values[1] ?? null,
          episode_number: values[2] ?? null,
          opening_start_seconds: values[3] ?? null,
          opening_end_seconds: values[4] ?? null,
          title: values[5],
          poster_url: values[6],
          video_url: values[7],
          video_url_2: values[8] ?? null,
          video_url_3: values[9] ?? null,
          video_url_4: values[10] ?? null,
          video_url_5: values[11] ?? null,
          source_kind: values[12] ?? null,
          source_kind_2: values[13] ?? null,
          source_kind_3: values[14] ?? null,
          source_kind_4: values[15] ?? null,
          source_kind_5: values[16] ?? null,
          force_proxy: values[17] ?? true,
          force_proxy_2: values[18] ?? true,
          force_proxy_3: values[19] ?? true,
          force_proxy_4: values[20] ?? true,
          force_proxy_5: values[21] ?? true,
          source_referer: values[22] ?? null,
          source_referer_2: values[23] ?? null,
          source_referer_3: values[24] ?? null,
          source_referer_4: values[25] ?? null,
          source_referer_5: values[26] ?? null,
          created_at: '2026-11-28T00:00:00.000Z',
          updated_at: '2026-11-28T00:00:00.000Z',
        };
        store.set(id, row);
        return [row];
      }
      throw new Error(`Query não suportada no mock SQL: ${query}`);
    }) as unknown as Parameters<typeof createEpisode>[1] & { getInsertCalls: () => number; size: () => number };

    (sql as unknown as { getInsertCalls: () => number }).getInsertCalls = () => insertCalls;
    (sql as unknown as { size: () => number }).size = () => store.size;
    return sql;
  }

  it('1-6. reserva ID no servidor, cria com ID reservado, garante idempotência em retry, rejeita conflito incompatível e preserva duplicação dublada independente', async () => {
    // 1. Reserva ID único validando contra DB mockado (pula ID já ocupado)
    const occupiedEp = makeEpisode({ id: 'occupied_id_01' });
    const fakeSql = createFakeNeonSql([occupiedEp]);

    const candidates = ['occupied_id_01', 'reserved_ep_77'];
    let idx = 0;
    const reserved = await reserveEpisodeId({
      generateId: () => candidates[idx++] ?? 'fallback_id',
      isDbConfigured: () => true,
      getById: async (id) => (id === 'occupied_id_01' ? occupiedEp : null),
    });

    expect(reserved.episodeId).toBe('reserved_ep_77');
    expect(verifyEpisodeIdReservationToken(reserved.episodeId, reserved.reservationToken)).toBe(true);
    expect(verifyEpisodeIdReservationToken('arbitrary_client_id', reserved.reservationToken)).toBe(false);
    expect(
      verifyEpisodeIdReservationToken(
        reserved.episodeId,
        createEpisodeIdReservationToken(reserved.episodeId, 100).reservationToken,
        999999
      )
    ).toBe(false);

    // Rejeita token ausente/inválido em executeReservedEpisodeCreation
    const rejectedNoToken = await executeReservedEpisodeCreation({
      reserved_id: 'arbitrary_id',
      reservation_token: 'fake.sig',
      title: 'Ep 1',
      poster_url: `${TEST_ENDPOINT}/thumbnails/a/episode-arbitrary_id-v1.webp`,
      video_url: 'https://cdn.example.com/ep1.mp4',
    });
    expect(rejectedNoToken.ok).toBe(false);
    if (!rejectedNoToken.ok) expect(rejectedNoToken.status).toBe(400);

    // 2. Criação usando ID reservado
    const createPayload = {
      anime_name: 'Frieren',
      episode_number: '01',
      title: 'Episódio 01',
      poster_url: `${TEST_ENDPOINT}/thumbnails/frieren/episode-reserved_ep_77-v1.webp?v=ver1`,
      video_url: 'https://cdn.example.com/ep1.mp4',
    };
    const created = await createEpisode(createPayload, fakeSql, { reservedId: reserved.episodeId });
    expect(created.id).toBe('reserved_ep_77');
    expect(fakeSql.getInsertCalls()).toBe(1);

    // 3 e 5. Retry com o mesmo ID e mesmos dados -> reutiliza episódio sem executar 2º INSERT nem duplicar
    const retried = await createEpisode(createPayload, fakeSql, { reservedId: reserved.episodeId });
    expect(retried.id).toBe('reserved_ep_77');
    expect(fakeSql.getInsertCalls()).toBe(1);
    expect(fakeSql.size()).toBe(2); // occupied_id_01 + reserved_ep_77 apenas

    // 4. Tentativa de reutilizar o mesmo ID com dados incompatíveis -> conflito seguro (sem sobrescrever)
    await expect(
      createEpisode(
        {
          ...createPayload,
          title: 'Outro Título Incompatível',
        },
        fakeSql,
        { reservedId: reserved.episodeId }
      )
    ).rejects.toBeInstanceOf(EpisodeConflictError);

    const conflictServerRes = await executeReservedEpisodeCreation(
      {
        reserved_id: reserved.episodeId,
        reservation_token: reserved.reservationToken,
        ...createPayload,
        title: 'Conflito Via ServerFn',
      },
      {
        createEp: async (raw, _sql, opts) => createEpisode(raw, fakeSql, opts),
      }
    );
    expect(conflictServerRes.ok).toBe(false);
    if (!conflictServerRes.ok) expect(conflictServerRes.status).toBe(409);

    // 6. Duplicação para dublado continua gerando novo ID independente preservando poster_url
    const dubbed = await duplicateEpisodeToDubbed(reserved.episodeId, fakeSql);
    expect(dubbed.id).not.toBe(reserved.episodeId);
    expect(dubbed.poster_url).toBe(created.poster_url);
    expect(dubbed.title).toContain('Dublado');
  });

  it('7-20. simula criação com upload inicial com ID definitivo, falha do Neon e todos os cenários de retry na UI administrativa', async () => {
    const thumbA = {
      id: 'thumb-a',
      timestampSeconds: 120,
      timestampLabel: '02:00',
      blob: new Blob([makeFakeWebpBytes(1024)], { type: 'image/webp' }),
      previewUrl: 'blob:thumb-a',
      width: 640,
      height: 360,
    };
    const thumbBBytes = makeFakeWebpBytes(1024);
    thumbBBytes[25] = 0x99;
    const thumbB = {
      id: 'thumb-b',
      timestampSeconds: 300,
      timestampLabel: '05:00',
      blob: new Blob([thumbBBytes], { type: 'image/webp' }),
      previewUrl: 'blob:thumb-b',
      width: 640,
      height: 360,
    };

    const uploadedFiles: Array<{ fileName: string; episodeId: string; url: string }> = [];
    const reserveMock = vi.fn(async () => {
      const { reservationToken } = createEpisodeIdReservationToken('ep_reserved_ui_1');
      return {
        ok: true as const,
        episodeId: 'ep_reserved_ui_1',
        reservationToken,
      };
    });

    const uploadViaHandler = vi.fn(
      async ({
        file,
        filename,
        animeName,
        episodeId,
        reservationToken,
      }: {
        file: Blob;
        filename: string;
        animeName: string;
        episodeId: string;
        reservationToken: string | null;
      }) => {
        const fd = new FormData();
        fd.append('file', file, filename);
        fd.append('animeName', animeName);
        fd.append('episodeId', episodeId);
        if (reservationToken) fd.append('reservationToken', reservationToken);

        const res = await handleThumbnailUploadRequest(
          new Request('https://example.com/api/thumbnails', { method: 'POST', body: fd }),
          {
            verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
            imagekitPrivateKey: TEST_PRIVATE_KEY,
            imagekitUrlEndpoint: TEST_ENDPOINT,
            enableDedupe: false,
            uploadToImageKit: async (input) => {
              const url = `${TEST_ENDPOINT}${input.folder}/${input.fileName}`;
              uploadedFiles.push({ fileName: input.fileName, episodeId, url });
              return {
                url,
                fileId: `ik_${uploadedFiles.length}`,
                filePath: `${input.folder}/${input.fileName}`,
                versionInfo: { id: `ver_${uploadedFiles.length}`, name: 'v1' },
              };
            },
          }
        );
        const body = (await res.json()) as { ok: boolean; url?: string; error?: string };
        return body.ok && body.url
          ? { ok: true as const, url: body.url }
          : { ok: false as const, error: body.error ?? 'Erro' };
      }
    );

    const baseForm = {
      anime_name: 'Solo Leveling',
      episode_number: '01',
      title: 'Episódio 1',
      opening_start: '',
      opening_end: '',
      poster_url: '',
      video_url: 'https://cdn.example.com/ep1.mp4',
      source_kind: '' as const,
      source_referer: '',
      force_proxy: false,
    };

    // 7, 8 e 15. Criação inicial reserva ID, faz upload com episode-<id>-<versao>.webp e Neon falha
    const createFailOnce = vi.fn(async () => ({
      ok: false as const,
      error: 'Timeout ao conectar no Neon.',
    }));
    const updateUnused = vi.fn(async () => ({ ok: false as const, error: 'unused' }));

    const firstAttempt = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: baseForm,
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: thumbA,
        pendingUploadedThumb: null,
        reservedCreateEpisode: null,
      },
      {
        reserveEpisodeId: reserveMock,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createFailOnce,
        updateEpisode: updateUnused,
      }
    );

    expect(firstAttempt.ok).toBe(false);
    expect(reserveMock).toHaveBeenCalledTimes(1);
    expect(uploadViaHandler).toHaveBeenCalledTimes(1);
    expect(uploadedFiles[0]?.fileName).toMatch(/^episode-ep_reserved_ui_1-[A-Za-z0-9_-]+\.webp$/);
    expect(firstAttempt.reservedCreateEpisode?.episodeId).toBe('ep_reserved_ui_1');
    expect(firstAttempt.pendingUploadedThumb?.thumbId).toBe('thumb-a');
    // poster_url no objeto form NÃO foi mutado prematuramente antes do Neon confirmar
    expect(baseForm.poster_url).toBe('');

    // 11 e 16. Retry sem alterar campos -> 0 novo upload, reutiliza pendingUploadedThumb e mesmo reserved_id
    const createSuccess = vi.fn(async (payload) => ({
      ok: true as const,
      episode: {
        ...makeEpisode({
          id: payload.reserved_id ?? 'ep_reserved_ui_1',
          title: payload.title,
          poster_url: payload.poster_url,
          video_url: payload.video_url,
        }),
        public_url: `https://hikariplayer.cc.cd/e/${payload.reserved_id}`,
      },
    }));

    const retrySameFields = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: baseForm,
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: thumbA,
        pendingUploadedThumb: firstAttempt.pendingUploadedThumb,
        reservedCreateEpisode: firstAttempt.reservedCreateEpisode,
      },
      {
        reserveEpisodeId: reserveMock,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createSuccess,
        updateEpisode: updateUnused,
      }
    );

    expect(retrySameFields.ok).toBe(true);
    expect(uploadViaHandler).toHaveBeenCalledTimes(1); // zero upload adicional!
    expect(createSuccess.mock.calls[0]?.[0]?.reserved_id).toBe('ep_reserved_ui_1');
    expect(createSuccess.mock.calls[0]?.[0]?.poster_url).toBe(firstAttempt.pendingUploadedThumb?.url);

    // 17. Alterar outros campos antes do retry -> continua reutilizando pendingUploadedThumb e mesmo reserved_id
    const retryEditedFields = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: { ...baseForm, title: 'Episódio 1 Ajustado', episode_number: '02' },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: thumbA,
        pendingUploadedThumb: firstAttempt.pendingUploadedThumb,
        reservedCreateEpisode: firstAttempt.reservedCreateEpisode,
      },
      {
        reserveEpisodeId: reserveMock,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createSuccess,
        updateEpisode: updateUnused,
      }
    );
    expect(retryEditedFields.ok).toBe(true);
    expect(uploadViaHandler).toHaveBeenCalledTimes(1);
    expect(createSuccess.mock.calls[1]?.[0]?.title).toBe('Episódio 1 Ajustado');
    expect(createSuccess.mock.calls[1]?.[0]?.poster_url).toBe(firstAttempt.pendingUploadedThumb?.url);

    // 9, 12, 13 e 18. Edição: 1º upload versão 1 + Neon falha (URL antiga preservada), troca frame -> versão 2 + Neon confirma
    const existingPosterUrl = `${TEST_ENDPOINT}/thumbnails/solo-leveling/episode-ep-edit-1-oldv.webp?v=old1`;
    const editForm = { ...baseForm, poster_url: existingPosterUrl };
    const updateFail = vi.fn(async () => ({ ok: false as const, error: 'Erro no Neon' }));

    const editAttempt1 = await executeAdminEpisodeSave(
      {
        editingId: 'ep-edit-1',
        form: editForm,
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: thumbA,
        pendingUploadedThumb: null,
        reservedCreateEpisode: null,
      },
      {
        reserveEpisodeId: reserveMock,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createSuccess,
        updateEpisode: updateFail,
      }
    );
    expect(editAttempt1.ok).toBe(false);
    expect(editForm.poster_url).toBe(existingPosterUrl); // 12. URL anterior preservada!

    // Usuário troca para frame B (no UI, onClick limpa pendingUploadedThumb -> null)
    const updateOk = vi.fn(async (payload) => ({
      ok: true as const,
      episode: {
        ...makeEpisode({ id: payload.id, poster_url: payload.poster_url }),
        public_url: `https://hikariplayer.cc.cd/e/${payload.id}`,
      },
    }));

    const editAttempt2 = await executeAdminEpisodeSave(
      {
        editingId: 'ep-edit-1',
        form: editForm,
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: thumbB,
        pendingUploadedThumb: null, // limpo ao selecionar outro frame
        reservedCreateEpisode: null,
      },
      {
        reserveEpisodeId: reserveMock,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createSuccess,
        updateEpisode: updateOk,
      }
    );
    expect(editAttempt2.ok).toBe(true);
    expect(uploadViaHandler).toHaveBeenCalledTimes(3); // 2 novos uploads para thumbA e thumbB na edição
    expect(uploadedFiles[1]?.fileName).not.toBe(uploadedFiles[2]?.fileName);
    expect(updateOk.mock.calls[0]?.[0]?.poster_url).not.toBe(existingPosterUrl);

    // 19. Edição manual de poster_url -> prevalece sem upload
    const manualSave = await executeAdminEpisodeSave(
      {
        editingId: 'ep-edit-1',
        form: { ...editForm, poster_url: 'https://cdn.example.com/capa-manual.jpg' },
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: null,
        pendingUploadedThumb: null,
        reservedCreateEpisode: null,
      },
      {
        reserveEpisodeId: reserveMock,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createSuccess,
        updateEpisode: updateOk,
      }
    );
    expect(manualSave.ok).toBe(true);
    expect(uploadViaHandler).toHaveBeenCalledTimes(3); // nenhum upload novo
    expect(updateOk.mock.calls[1]?.[0]?.poster_url).toBe('https://cdn.example.com/capa-manual.jpg');

    // 20. Perda de estado após reload -> sem estado em memória, reserva novo ID e realiza novo upload
    const afterReloadReserve = vi.fn(async () => ({
      ok: true as const,
      episodeId: 'ep_after_reload_2',
      reservationToken: createEpisodeIdReservationToken('ep_after_reload_2').reservationToken,
    }));
    const reloadSave = await executeAdminEpisodeSave(
      {
        editingId: null,
        form: baseForm,
        openingRange: { opening_start_seconds: null, opening_end_seconds: null },
        selectedThumbnail: thumbA,
        pendingUploadedThumb: null,
        reservedCreateEpisode: null,
      },
      {
        reserveEpisodeId: afterReloadReserve,
        uploadThumbnail: uploadViaHandler,
        createEpisode: createSuccess,
        updateEpisode: updateOk,
      }
    );
    expect(reloadSave.ok).toBe(true);
    expect(afterReloadReserve).toHaveBeenCalledTimes(1);
    expect(uploadViaHandler).toHaveBeenCalledTimes(4);
    expect(createSuccess.mock.calls[2]?.[0]?.reserved_id).toBe('ep_after_reload_2');
  });
});

describe('M3U8 / HLS thumbnail resolution, proxy handling & error classification', () => {
  beforeEach(() => {
    process.env.PLAYER_SESSION_SECRET = '0123456789abcdef0123456789abcdef';
  });

  it('classifies the reported mywallpaper-4k-image.net M3U8 URL as HLS even if source_kind was mislabeled mp4', async () => {
    const reportedM3u8 =
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/t/tsuihou-sareta-tensei-juu-kishi-wa-game-chishiki-de-musou-suru/21v2.mp4/index.m3u8';

    const autoPlan = await resolveThumbnailSourceForAdmin(
      { videoUrl: reportedM3u8, sourceKind: '' },
      { signProxyUrl: (u) => buildSignedProxyPath(u) }
    );
    expect(autoPlan.ok).toBe(true);
    expect(autoPlan.mode).toBe('hls');
    expect(autoPlan.sourceKind).toBe('hls');
    expect(autoPlan.directUrl).toBe(reportedM3u8);
    expect(autoPlan.proxyUrl).toBeNull();
    expect(autoPlan.preferDirect).toBe(true);

    const mislabeledPlan = await resolveThumbnailSourceForAdmin(
      { videoUrl: reportedM3u8, sourceKind: 'mp4' },
      { signProxyUrl: (u) => buildSignedProxyPath(u) }
    );
    expect(mislabeledPlan.ok).toBe(true);
    expect(mislabeledPlan.mode).toBe('hls');
    expect(mislabeledPlan.sourceKind).toBe('hls');
    expect(mislabeledPlan.proxyUrl).toBeNull();
    expect(mislabeledPlan.preferDirect).toBe(true);
  });

  it('garante que URL M3U8 atual no formulário prevalece sobre MP4 no Blob, e Blob é usado como fallback quando form é iframe', async () => {
    const blobMp4 =
      'https://q70piqtcusyiwtbz.public.blob.vercel-storage.com/mirrors/sem-anime/video-blob.mp4';
    const externalM3u8 =
      'https://cdn-s01.mywallpaper-4k-image.net/stream/sv/t/anime/21v2.mp4/index.m3u8';
    const ep = makeEpisode({
      video_url: externalM3u8,
      source_kind: 'hls',
      video_url_2: blobMp4,
      source_kind_2: 'mp4',
      is_mirror_2: true,
    });

    // 1. M3U8 no formulário prevalece sobre o MP4 do Blob cadastrado
    const planFormM3u8 = await resolveThumbnailSourceForAdmin(
      { episodeId: ep.id, videoUrl: externalM3u8, sourceKind: 'hls' },
      {
        isDbConfigured: () => true,
        getEpisodeById: async () => ep,
        signProxyUrl: (u) => buildSignedProxyPath(u),
      }
    );

    expect(planFormM3u8.ok).toBe(true);
    expect(planFormM3u8.mode).toBe('hls');
    expect(planFormM3u8.sourceUrl).toBe(externalM3u8);
    expect(planFormM3u8.sourceLabel).toBe('M3U8 externo');
    expect(planFormM3u8.blobPreferred).toBe(false);

    // 2. Fallback para Blob quando a URL atual do formulário é um iframe incompatível
    const planFallbackBlob = await resolveThumbnailSourceForAdmin(
      { episodeId: ep.id, videoUrl: 'https://anitube22.vip/embed/999', sourceKind: 'iframe' },
      {
        isDbConfigured: () => true,
        getEpisodeById: async () => ep,
        signProxyUrl: (u) => buildSignedProxyPath(u),
      }
    );

    expect(planFallbackBlob.ok).toBe(true);
    expect(planFallbackBlob.mode).toBe('direct');
    expect(planFallbackBlob.blobPreferred).toBe(true);
    expect(planFallbackBlob.directUrl).toBe(blobMp4);
    expect(planFallbackBlob.sourceLabel).toContain('Vercel Blob');
  });

  it('selects optimal compatible variant from master M3U8 levels (smallest >= 360p H.264)', () => {
    expect(
      pickPreferredHlsLevelIndex([
        { height: 1080, bitrate: 5_000_000, videoCodec: 'avc1.640028' },
        { height: 480, bitrate: 1_200_000, videoCodec: 'avc1.4d401f' },
        { height: 720, bitrate: 2_500_000, videoCodec: 'avc1.4d401f' },
      ])
    ).toBe(1);

    expect(
      pickPreferredHlsLevelIndex([
        { height: 1080, bitrate: 3_000_000, videoCodec: 'hev1.1.6.L120.90' },
        { height: 720, bitrate: 2_200_000, videoCodec: 'avc1.4d401f' },
      ])
    ).toBe(1);
  });

  it('rewrites master and media M3U8 playlists resolving relative URLs against redirected finalUrl', async () => {
    const masterUrl = 'https://cdn-s01.mywallpaper-4k-image.net/redirect/master.m3u8';
    const redirectedMasterUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/master.m3u8';
    const masterBody = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="JP",URI="audio/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480',
      '480p/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080',
      '1080p/index.m3u8',
    ].join('\n');

    const signedMasterPath = buildSignedProxyPath(masterUrl);
    const masterRes = await handleProxyStreamRequest(
      new Request(`http://localhost:3000${signedMasterPath}`),
      {
        fetchWithRedirects: async () => ({
          finalUrl: redirectedMasterUrl,
          response: new Response(masterBody, {
            status: 200,
            headers: { 'content-type': 'application/vnd.apple.mpegurl' },
          }),
        }),
      }
    );

    expect(masterRes.status).toBe(200);
    expect(masterRes.headers.get('access-control-allow-origin')).toBe('*');
    const rewrittenMaster = await masterRes.text();
    expect(rewrittenMaster).toContain(
      encodeURIComponent('https://edge02.mywallpaper-4k-image.net/hls/ep21/audio/index.m3u8')
    );
    expect(rewrittenMaster).toContain(
      encodeURIComponent('https://edge02.mywallpaper-4k-image.net/hls/ep21/480p/index.m3u8')
    );

    // Relative segments inside variant playlist + .webp MPEG-TS segment pass-through
    const variantUrl = 'https://edge02.mywallpaper-4k-image.net/hls/ep21/480p/index.m3u8';
    const variantBody = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:10',
      '#EXTINF:10.0,',
      'seg-1-v1-a1.webp',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const variantRes = await handleProxyStreamRequest(
      new Request(`http://localhost:3000${buildSignedProxyPath(variantUrl)}`),
      {
        fetchWithRedirects: async () => ({
          finalUrl: variantUrl,
          response: new Response(variantBody, {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        }),
      }
    );
    expect(variantRes.status).toBe(200);
    const rewrittenVariant = await variantRes.text();
    expect(rewrittenVariant).toContain(
      encodeURIComponent('https://edge02.mywallpaper-4k-image.net/hls/ep21/480p/seg-1-v1-a1.webp')
    );
  });

  it('rejects HTML error pages disguised as HTTP 200 manifests and preserves HTTP error status with CORS', async () => {
    const targetM3u8 = 'https://cdn-s01.mywallpaper-4k-image.net/stream/ep21/index.m3u8';

    const htmlRes = await handleProxyStreamRequest(
      new Request(`http://localhost:3000${buildSignedProxyPath(targetM3u8)}`),
      {
        fetchWithRedirects: async () => ({
          finalUrl: targetM3u8,
          response: new Response('<!DOCTYPE html><html><body>Access Denied</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        }),
      }
    );
    expect(htmlRes.status).toBe(502);
    expect(htmlRes.headers.get('access-control-allow-origin')).toBe('*');

    const forbiddenRes = await handleProxyStreamRequest(
      new Request(`http://localhost:3000${buildSignedProxyPath(targetM3u8)}`),
      {
        fetchWithRedirects: async () => ({
          finalUrl: targetM3u8,
          response: new Response('Forbidden', { status: 403 }),
        }),
      }
    );
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('classifies HLS.js manifest, segment, codec, and network errors into clear messages', () => {
    expect(
      classifyHlsThumbnailError({ type: 'networkError', details: 'manifestLoadError', httpCode: 403 })
    ).toContain('HTTP 403');
    expect(
      classifyHlsThumbnailError({ type: 'networkError', details: 'manifestParsingError' })
    ).toContain('página de erro HTML');
    expect(
      classifyHlsThumbnailError({ type: 'networkError', details: 'fragLoadError', httpCode: 502 })
    ).toContain('segmentos');
    expect(
      classifyHlsThumbnailError({ type: 'mediaError', details: 'bufferAddCodecError' })
    ).toContain('incompatível');
    expect(
      classifyHlsThumbnailError({ type: 'networkError', details: 'fragLoadTimeOut' })
    ).toContain('Tempo limite');
    // Unavailable/invalid durations yield no timestamps
    expect(buildThumbnailTimestamps(Number.POSITIVE_INFINITY)).toEqual([]);
    expect(buildThumbnailTimestamps(-5)).toEqual([]);
  });

  it('propagates token and expires authentication parameters to relative HLS segments and secondary playlists without overwriting resource-specific parameters', async () => {
    const bunnyHlsUrl = 'https://vz-abc.b-cdn.net/12345/playlist.m3u8?token=secret123&expires=1800000000';
    const playlistContent = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
      '720p/index.m3u8',
      '#EXT-X-MAP:URI="init.mp4"',
      'segment_0.ts',
      'segment_1.ts?token=customToken456',
    ].join('\n');

    const rewritten = rewriteM3u8Playlist(playlistContent, bunnyHlsUrl, (resolved) => {
      return resolved;
    });

    expect(rewritten).toContain('720p/index.m3u8?token=secret123&expires=1800000000');
    expect(rewritten).toContain('init.mp4?token=secret123&expires=1800000000');
    expect(rewritten).toContain('segment_0.ts?token=secret123&expires=1800000000');
    // Should preserve resource-specific custom token and NOT overwrite it with secret123
    expect(rewritten).toContain('segment_1.ts?token=customToken456&expires=1800000000');
  });

  it('handles public HLS streams without token/expires successfully and leaves MP4 and Vercel Blob unaffected', async () => {
    const publicHls = 'https://cdn.example.com/public/stream.m3u8';
    const plan = await resolveThumbnailSourceForAdmin(
      { videoUrl: publicHls },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(plan.ok).toBe(true);
    expect(plan.mode).toBe('hls');
    expect(plan.sourceUrl).toBe(publicHls);

    const blobUrl = 'https://q70piqtcusyiwtbz.public.blob.vercel-storage.com/mirrors/ep.mp4';
    const blobPlan = await resolveThumbnailSourceForAdmin(
      { videoUrl: blobUrl, sourceKind: 'mp4' },
      { signProxyUrl: (u) => `/proxy?u=${encodeURIComponent(u)}` }
    );
    expect(blobPlan.ok).toBe(true);
    expect(blobPlan.mode).toBe('direct');
    expect(blobPlan.sourceKind).toBe('mp4');
  });
});



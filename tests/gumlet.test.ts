import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  startGumletImport,
  getGumletAssetStatus,
} from '@/lib/gumlet';
import {
  detectSourceKind,
  normalizeVideoSource,
} from '@/lib/video-sources';
import {
  saveGumletMirrorAssetDb,
  getGumletMirrorAssetByEpisodeIdDb,
  saveGumletMirrorToEpisodeDb,
} from '@/lib/db';

describe('Integração Gumlet — Importação de espelhos M3U8 no Hikari Player', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe('1. Validação de Ambiente e SSRF em startGumletImport', () => {
    it('falha amigavelmente se GUMLET_API_KEY não estiver configurada', async () => {
      delete process.env.GUMLET_API_KEY;
      process.env.GUMLET_WORKSPACE_ID = 'ws_123';

      const res = await startGumletImport('https://pub-r2.example.com/anime/ep1.m3u8');
      expect(res.ok).toBe(false);
      expect(res.error).toContain('GUMLET_API_KEY');
    });

    it('falha amigavelmente se GUMLET_WORKSPACE_ID não estiver configurada', async () => {
      process.env.GUMLET_API_KEY = 'sec_key_123';
      delete process.env.GUMLET_WORKSPACE_ID;

      const res = await startGumletImport('https://pub-r2.example.com/anime/ep1.m3u8');
      expect(res.ok).toBe(false);
      expect(res.error).toContain('GUMLET_WORKSPACE_ID');
    });

    it('bloqueia tentativas de SSRF (localhost, IP privado, metadata AWS/GCP)', async () => {
      process.env.GUMLET_API_KEY = 'sec_key_123';
      process.env.GUMLET_WORKSPACE_ID = 'ws_123';

      const ssrfUrls = [
        'http://127.0.0.1/video.m3u8',
        'http://localhost:8080/video.m3u8',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/video.m3u8',
        'http://192.168.1.1/video.m3u8',
      ];

      for (const ssrfUrl of ssrfUrls) {
        const res = await startGumletImport(ssrfUrl);
        expect(res.ok).toBe(false);
        expect(res.error).toBeDefined();
      }
    });
  });

  describe('2. Comunicação com API oficial da Gumlet (POST /v1/video/assets)', () => {
    it('envia input, workspace_id e format ABR, retornando asset_id em caso de sucesso', async () => {
      process.env.GUMLET_API_KEY = 'test_gumlet_api_key';
      process.env.GUMLET_WORKSPACE_ID = 'ws_hikari_production';

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 201,
        json: async () => ({
          asset_id: 'gumlet_asset_abc123',
          status: 'queued',
        }),
      });
      vi.stubGlobal('fetch', mockFetch);

      const targetUrl = 'https://pub-cf.example.com/hls/master.m3u8';
      const res = await startGumletImport(targetUrl);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe('https://api.gumlet.com/v1/video/assets');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual(
        expect.objectContaining({
          Authorization: 'Bearer test_gumlet_api_key',
          'Content-Type': 'application/json',
        })
      );
      const body = JSON.parse(init.body);
      expect(body.workspace_id).toBe('ws_hikari_production');
      expect(body.input).toBe(targetUrl);
      expect(body.format).toBe('ABR');

      expect(res.ok).toBe(true);
      expect(res.assetId).toBe('gumlet_asset_abc123');
    });

    it('trata erros HTTP específicos (401, 402, 403, 422)', async () => {
      process.env.GUMLET_API_KEY = 'invalid_key';
      process.env.GUMLET_WORKSPACE_ID = 'ws_123';

      // 401 Unauthorized
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 401,
          json: async () => ({ message: 'Invalid API Key' }),
        })
      );
      const res401 = await startGumletImport('https://cdn.example.com/ep.m3u8');
      expect(res401.ok).toBe(false);
      expect(res401.error).toContain('401');

      // 402 Payment Required
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 402,
          json: async () => ({ message: 'Quota exceeded' }),
        })
      );
      const res402 = await startGumletImport('https://cdn.example.com/ep.m3u8');
      expect(res402.ok).toBe(false);
      expect(res402.error).toContain('402');

      // 403 Forbidden
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 403,
          json: async () => ({ message: 'Forbidden workspace' }),
        })
      );
      const res403 = await startGumletImport('https://cdn.example.com/ep.m3u8');
      expect(res403.ok).toBe(false);
      expect(res403.error).toContain('403');

      // 422 Unprocessable
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          status: 422,
          json: async () => ({ message: 'Invalid video stream URL' }),
        })
      );
      const res422 = await startGumletImport('https://cdn.example.com/ep.m3u8');
      expect(res422.ok).toBe(false);
      expect(res422.error).toContain('422');
    });
  });

  describe('3. Consulta de Status do Asset (GET /v1/video/assets/:id)', () => {
    it('retorna progresso e status intermediário durante processamento', async () => {
      process.env.GUMLET_API_KEY = 'test_gumlet_api_key';

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            id: 'asset_789',
            status: 'processing',
            progress: { percent: 45 },
          }),
        })
      );

      const res = await getGumletAssetStatus('asset_789');
      expect(res.ok).toBe(true);
      expect(res.status).toBe('processing');
      expect(res.progressPercent).toBe(45);
      expect(res.playbackUrl).toBeUndefined();
    });

    it('retorna status ready com output.playback_url e 100% de progresso', async () => {
      process.env.GUMLET_API_KEY = 'test_gumlet_api_key';

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            id: 'asset_789',
            status: 'ready',
            output: {
              playback_url: 'https://video.gumlet.io/65a1b2c3/master.m3u8',
            },
          }),
        })
      );

      const res = await getGumletAssetStatus('asset_789');
      expect(res.ok).toBe(true);
      expect(res.status).toBe('ready');
      expect(res.playbackUrl).toBe('https://video.gumlet.io/65a1b2c3/master.m3u8');
      expect(res.progressPercent).toBe(100);
    });

    it('retorna erro se o processamento na Gumlet falhar', async () => {
      process.env.GUMLET_API_KEY = 'test_gumlet_api_key';

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            id: 'asset_789',
            status: 'errored',
            error: {
              message: 'Failed to download original playlist manifest',
            },
          }),
        })
      );

      const res = await getGumletAssetStatus('asset_789');
      expect(res.ok).toBe(true);
      expect(res.status).toBe('errored');
      expect(res.error).toContain('Failed to download');
    });
  });

  describe('4. Reconhecimento de fontes Gumlet no player nativo', () => {
    it('detecta URLs da Gumlet como HLS nativo sem necessidade de proxy', () => {
      const gumletUrl = 'https://video.gumlet.io/65abc123/master.m3u8';
      const kind = detectSourceKind(gumletUrl);
      expect(kind).toBe('hls');

      const normalized = normalizeVideoSource(gumletUrl, 2, 'hls');

      expect(normalized).not.toBeNull();
      expect(normalized?.provider).toBe('gumlet');
      expect(normalized?.kind).toBe('hls');
      expect(normalized?.needsProxy).toBe(false);
      expect(normalized?.requiresServerResolve).toBe(false);
      expect(normalized?.formatLabel).toContain('Gumlet');
    });

    it('identifica espelho salvo da Gumlet através de getEpisodeMirrorInfo', async () => {
      const { getEpisodeMirrorInfo } = await import('@/lib/video-sources');
      const episodeData = {
        video_url: 'https://original-stream.com/live.m3u8',
        video_url_2: 'https://video.gumlet.io/asset_xyz/master.m3u8',
        source_kind_2: 'hls',
        is_mirror_2: true,
      };

      const mirrorInfo = getEpisodeMirrorInfo(episodeData);
      expect(mirrorInfo.hasMirror).toBe(true);
      expect(mirrorInfo.slot).toBe(2);
      expect(mirrorInfo.url).toContain('video.gumlet.io');
      expect(mirrorInfo.kind).toBe('hls');
      expect(mirrorInfo.isVercelBlob).toBe(false);
    });
  });

  describe('5. Persistência de espelho Gumlet em saveGumletMirrorAssetDb', () => {
    it('grava e recupera asset em memória/cache por episodeId', async () => {
      await saveGumletMirrorAssetDb({
        episodeId: 'test_ep_001',
        assetId: 'asset_gumlet_999',
        sourceUrl: 'https://cf-source.com/manifest.m3u8',
        status: 'queued',
        progressPercent: 0,
      });

      const retrieved = await getGumletMirrorAssetByEpisodeIdDb('test_ep_001');
      expect(retrieved).not.toBeNull();
      expect(retrieved?.asset_id).toBe('asset_gumlet_999');
      expect(retrieved?.status).toBe('queued');
      expect(retrieved?.source_url).toBe('https://cf-source.com/manifest.m3u8');
    });
  });

  describe('6. Verificação do código no painel Admin Espelho', () => {
    it('confirma presença da interface "Importar pela Gumlet" no painel Espelho do admin.tsx', () => {
      const adminSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/routes/admin.tsx'),
        'utf8'
      );

      expect(adminSource).toContain('Importar pela Gumlet');
      expect(adminSource).toContain('gumletMirrorInputs');
      expect(adminSource).toContain('gumletMirrorJobs');
      expect(adminSource).toContain('handleStartEpisodeGumletImport');
      expect(adminSource).toContain('adminGetEpisodeGumletStatusFn');
      expect(adminSource).toContain('adminPollEpisodeGumletStatusFn');
      expect(adminSource).toContain('adminStartEpisodeGumletImportFn');
      // Confirma que o fluxo original de Vercel Blob foi preservado
      expect(adminSource).toContain('Guardar cópia');
      expect(adminSource).toContain('Vercel Blob');
    });
  });
});

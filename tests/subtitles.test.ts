import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertSrtToVtt,
  hasSrtExtension,
  MAX_SUBTITLE_UPLOAD_BYTES,
  normalizeBcp47Lang,
  sanitizeCueText,
  sanitizeSubtitleLabel,
} from '@/lib/subtitles';
import {
  assertSafeHttpsSubtitleUrl,
  fetchExternalSrtSafely,
  handleAdminSubtitlesRequest,
  handlePublicSubtitleVttRequest,
  resetSubtitleRateLimitForTests,
} from '@/lib/subtitles-server';
import { buildPublicEpisodeResult } from '@/lib/server-fns';
import type { EpisodeSubtitleMeta, EpisodeSubtitleRecord, PlayerEpisode } from '@/lib/db';

const SAMPLE_SRT = [
  '1',
  '00:00:01,000 --> 00:00:03,500',
  'Olá, coração! Você está pronto?',
  'Segunda linha com acentuação: é, ã, ç, õ.',
  '',
  '2',
  '00:00:04,200 --> 00:00:07,000',
  'Sim, vamos começar!',
].join('\n');

const DUMMY_EPISODE: PlayerEpisode = {
  id: 'ep_test_sub_1',
  anime_name: 'Anime Teste',
  episode_number: '1',
  opening_start_seconds: null,
  opening_end_seconds: null,
  title: 'Episódio 1',
  poster_url: 'https://example.com/poster.jpg',
  video_url: 'https://cdn.example.com/video.m3u8',
  video_url_2: null,
  video_url_3: null,
  video_url_4: null,
  video_url_5: null,
  audio_url: null,
  audio_url_2: null,
  audio_url_3: null,
  audio_url_4: null,
  audio_url_5: null,
  source_kind: 'hls',
  source_kind_2: null,
  source_kind_3: null,
  source_kind_4: null,
  source_kind_5: null,
  force_proxy: false,
  force_proxy_2: false,
  force_proxy_3: false,
  force_proxy_4: false,
  force_proxy_5: false,
  is_mirror: false,
  is_mirror_2: false,
  is_mirror_3: false,
  is_mirror_4: false,
  is_mirror_5: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

describe('Sistema de legendas SRT → WebVTT', () => {
  beforeEach(() => {
    resetSubtitleRateLimitForTests();
  });

  describe('Conversão e sanitização (src/lib/subtitles.ts)', () => {
    it('converte SRT UTF-8 com BOM, CRLF, acentos, múltiplas linhas e múltiplos cues', () => {
      const bomCrlf = '\uFEFF' + SAMPLE_SRT.replace(/\n/g, '\r\n');
      const result = convertSrtToVtt(Buffer.from(bomCrlf, 'utf8'));
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.encoding).toBe('utf-8');
      expect(result.cueCount).toBe(2);
      expect(result.vttContent.startsWith('WEBVTT\n\n')).toBe(true);
      expect(result.vttContent).toContain('00:00:01.000 --> 00:00:03.500');
      expect(result.vttContent).toContain('Olá, coração! Você está pronto?\nSegunda linha com acentuação: é, ã, ç, õ.');
      expect(result.vttContent).toContain('00:00:04.200 --> 00:00:07.000');
      expect(result.vttContent).toContain('Sim, vamos começar!');
    });

    it('decodifica corretamente legendas Windows-1252 (Latin-1)', () => {
      // Bytes Windows-1252: "Olá, ação e coração!"
      const header = Buffer.from('1\r\n00:00:01,000 --> 00:00:03,000\r\n', 'ascii');
      const line = Buffer.from([
        0x4f, 0x6c, 0xe1, 0x2c, 0x20, // Olá, 
        0x61, 0xe7, 0xe3, 0x6f, 0x20, // ação 
        0x65, 0x20,                   // e 
        0x63, 0x6f, 0x72, 0x61, 0xe7, 0xe3, 0x6f, 0x21, // coração!
      ]);
      const payload = new Uint8Array(Buffer.concat([header, line]));
      const result = convertSrtToVtt(payload);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.encoding).toBe('windows-1252');
      expect(result.vttContent).toContain('Olá, ação e coração!');
    });

    it('rejeita timestamps inválidos, arquivo vazio, arquivo binário e limite > 512 KB', () => {
      expect(convertSrtToVtt('').ok).toBe(false);
      expect(convertSrtToVtt('   \r\n\n ').ok).toBe(false);

      // Binário com bytes NUL
      const bin = new Uint8Array([0x31, 0x0a, 0x00, 0x02, 0x03, 0xff]);
      expect(convertSrtToVtt(bin).ok).toBe(false);

      // Timestamp inválido (minuto 65 e end <= start)
      const badTime = '1\n00:65:00,000 --> 00:66:00,000\nTexto\n\n2\n00:00:05,000 --> 00:00:02,000\nInverso';
      expect(convertSrtToVtt(badTime).ok).toBe(false);

      // Excede 512 KB
      const huge = new Uint8Array(MAX_SUBTITLE_UPLOAD_BYTES + 10);
      huge.fill(0x41);
      expect(convertSrtToVtt(huge).ok).toBe(false);
    });

    it('bloqueia documentos HTML/XSS e sanitiza tags, scripts, SVG e entidades ofuscadas nos cues', () => {
      expect(convertSrtToVtt('<!DOCTYPE html><html><body>hack</body></html>').ok).toBe(false);
      expect(convertSrtToVtt('<html><head></head><body>x</body></html>').ok).toBe(false);
      expect(convertSrtToVtt('<svg onload=alert(1)></svg>').ok).toBe(false);

      const xssSrt = [
        '1',
        '00:00:01,000 --> 00:00:03,000',
        '<i>Olá</i> <script>alert("xss")</script> <img src=x onerror=alert(1)> mundo',
        '&lt;svg onload=alert(2)&gt;texto seguro&lt;/svg&gt;',
        '{\\an8}<b>Atenção</b>!',
        '',
        '2',
        '00:00:04,000 --> 00:00:06,000',
        '<script>evil()</script>',
      ].join('\n');

      const result = convertSrtToVtt(xssSrt);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.vttContent).not.toMatch(/<script/i);
      expect(result.vttContent).not.toMatch(/<img/i);
      expect(result.vttContent).not.toMatch(/<svg/i);
      expect(result.vttContent).not.toMatch(/onerror=/i);
      expect(result.vttContent).not.toMatch(/onload=/i);
      expect(result.vttContent).not.toContain('alert(');
      expect(result.vttContent).not.toContain('{\\an8}');
      expect(result.vttContent).toContain('Olá mundo');
      expect(result.vttContent).toContain('Atenção!');
      // O segundo cue continha apenas <script>, então foi descartado
      expect(result.cueCount).toBe(1);

      expect(sanitizeCueText('<b>A &amp; B</b>')).toBe('A &amp; B');
    });

    it('normaliza códigos de idioma BCP-47, rótulos e extensões .srt', () => {
      expect(normalizeBcp47Lang('pt-br')).toBe('pt-BR');
      expect(normalizeBcp47Lang('en_us')).toBe('en-US');
      expect(normalizeBcp47Lang('JA')).toBe('ja');
      expect(normalizeBcp47Lang('123')).toBeNull();
      expect(normalizeBcp47Lang('<script>')).toBeNull();

      expect(sanitizeSubtitleLabel('', 'pt-BR')).toBe('Português (Brasil)');
      expect(sanitizeSubtitleLabel('  <b>Pt</b>\nBR  ', 'pt-BR')).toBe('bPt/b BR');
      expect(hasSrtExtension('ep01.srt')).toBe(true);
      expect(hasSrtExtension('https://cdn.example.com/sub/ep01.SRT?token=1')).toBe(true);
      expect(hasSrtExtension('ep01.vtt')).toBe(false);
      expect(hasSrtExtension('ep01.exe')).toBe(false);
    });
  });

  describe('Segurança das APIs admin e pública (src/lib/subtitles-server.ts)', () => {
    it('rejeita upload sem sessão (401), cross-origin (403) e excesso de requisições (429)', async () => {
      const makeUploadReq = () => {
        const fd = new FormData();
        fd.append('file', new File([SAMPLE_SRT], 'ep1.srt', { type: 'text/plain' }));
        fd.append('episodeId', 'ep_test_sub_1');
        fd.append('lang', 'pt-BR');
        fd.append('label', 'Português (Brasil)');
        return new Request('https://hikari.example/api/admin/subtitles', {
          method: 'POST',
          headers: { 'x-forwarded-for': '198.51.100.10' },
          body: fd,
        });
      };

      const res403 = await handleAdminSubtitlesRequest(makeUploadReq(), {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: false }),
      });
      expect(res403.status).toBe(403);

      const res401 = await handleAdminSubtitlesRequest(makeUploadReq(), {
        verifyAdmin: () => ({ authenticated: false, sameOrigin: true }),
      });
      expect(res401.status).toBe(401);

      let lastStatus = 0;
      for (let i = 0; i < 31; i++) {
        const res = await handleAdminSubtitlesRequest(makeUploadReq(), {
          verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
          isDbConfigured: () => true,
          verifyEpisodeExists: async () => true,
          createSubtitle: async (input) => ({
            id: `sub_${i}`,
            episode_id: input.episode_id,
            lang: input.lang,
            label: input.label,
            source_type: input.source_type,
            external_url: null,
            size_bytes: input.size_bytes,
            is_default: Boolean(input.is_default),
            sort_order: i,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }),
        });
        lastStatus = res.status;
      }
      expect(lastStatus).toBe(429);
    });

    it('rejeita URL HTTP, IP privado, loopback, redirecionamento proibido e HTML no lugar de SRT', async () => {
      expect(() => assertSafeHttpsSubtitleUrl('http://cdn.example.com/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://127.0.0.1/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://localhost/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://10.0.0.5/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://192.168.1.10/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://172.16.0.2/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://169.254.169.254/latest/meta-data/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://[::1]/a.srt')).toThrow();
      expect(() => assertSafeHttpsSubtitleUrl('https://[::ffff:127.0.0.1]/a.srt')).toThrow();

      // Redirecionamento HTTPS -> destino interno (127.0.0.1) deve falhar
      await expect(
        fetchExternalSrtSafely('https://cdn.example.com/sub.srt', {
          fetchImpl: vi.fn(async () =>
            new Response(null, {
              status: 302,
              headers: { Location: 'https://127.0.0.1/internal.srt' },
            })
          ) as unknown as typeof fetch,
        })
      ).rejects.toThrow();

      // Redirecionamento HTTPS -> HTTP deve falhar
      await expect(
        fetchExternalSrtSafely('https://cdn.example.com/sub.srt', {
          fetchImpl: vi.fn(async () =>
            new Response(null, {
              status: 301,
              headers: { Location: 'http://cdn.example.com/sub.srt' },
            })
          ) as unknown as typeof fetch,
        })
      ).rejects.toThrow();

      // URL externa que responde HTML no lugar de SRT (mesmo com Content-Type text/plain) deve ser rejeitada
      const req = new Request('https://hikari.example/api/admin/subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_url',
          episodeId: 'ep_test_sub_1',
          url: 'https://cdn.example.com/fake.srt',
          lang: 'pt-BR',
          label: 'Português (Brasil)',
        }),
      });
      const resHtml = await handleAdminSubtitlesRequest(req, {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        isDbConfigured: () => true,
        verifyEpisodeExists: async () => true,
        fetchExternalSrt: async () => ({
          finalUrl: 'https://cdn.example.com/fake.srt',
          bytes: new Uint8Array(Buffer.from('<!doctype html><html><body>erro</body></html>', 'utf8')),
        }),
      });
      expect(resHtml.status).toBe(400);
    });

    it('rota pública GET /api/subtitles/$id.vtt retorna text/vtt, nosniff, sem expor external_url e sem HTML em erro', async () => {
      const record: EpisodeSubtitleRecord = {
        id: 'sub_abc123',
        episode_id: 'ep_test_sub_1',
        lang: 'pt-BR',
        label: 'Português (Brasil)',
        vtt_content: 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nOlá!\n',
        size_bytes: 42,
        is_default: true,
        sort_order: 0,
        updated_at: '2026-01-01T00:00:00.000Z',
      };

      const resOk = await handlePublicSubtitleVttRequest('sub_abc123.vtt', {
        isDbConfigured: () => true,
        getSubtitleById: async () => record,
      });
      expect(resOk.status).toBe(200);
      expect(resOk.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
      expect(resOk.headers.get('x-content-type-options')).toBe('nosniff');
      expect(resOk.headers.get('cache-control')).toContain('public');
      expect(resOk.headers.get('etag')).toBeTruthy();
      expect(await resOk.text()).toBe(record.vtt_content);

      // Rejeita URL arbitrária / path traversal sem retornar HTML
      const resBad = await handlePublicSubtitleVttRequest('https://evil.com/x.vtt', {
        isDbConfigured: () => true,
      });
      expect(resBad.status).toBe(400);
      expect(resBad.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(resBad.headers.get('x-content-type-options')).toBe('nosniff');
    });
  });

  describe('Persistência (CRUD, padrão único e cascata)', () => {
    it('suporta criar, listar metadados, atualizar, manter apenas 1 padrão e remover legendas', async () => {
      const store = new Map<string, EpisodeSubtitleMeta & { vtt_content: string }>();
      let seq = 0;

      const deps = {
        verifyAdmin: () => ({ authenticated: true, sameOrigin: true }),
        isDbConfigured: () => true,
        verifyEpisodeExists: async () => true,
        listSubtitles: async (episodeId: string) =>
          Array.from(store.values())
            .filter((r) => r.episode_id === episodeId)
            .map(({ vtt_content: _vtt, ...meta }) => meta),
        getSubtitleMeta: async (id: string) => {
          const item = store.get(id);
          if (!item) return null;
          const { vtt_content: _vtt, ...meta } = item;
          return meta;
        },
        createSubtitle: async (input: {
          episode_id: string;
          lang: string;
          label: string;
          source_type: 'upload' | 'external_url';
          external_url?: string | null;
          vtt_content: string;
          size_bytes: number;
          is_default?: boolean;
        }) => {
          if (input.is_default) {
            for (const row of store.values()) {
              if (row.episode_id === input.episode_id) row.is_default = false;
            }
          }
          const id = `sub_${++seq}`;
          const row = {
            id,
            episode_id: input.episode_id,
            lang: input.lang,
            label: input.label,
            source_type: input.source_type,
            external_url: input.external_url ?? null,
            vtt_content: input.vtt_content,
            size_bytes: input.size_bytes,
            is_default: Boolean(input.is_default),
            sort_order: seq - 1,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          store.set(id, row);
          const { vtt_content: _vtt, ...meta } = row;
          return meta;
        },
        updateSubtitle: async (id: string, patch: any) => {
          const existing = store.get(id);
          if (!existing) return null;
          if (patch.is_default) {
            for (const row of store.values()) {
              if (row.episode_id === existing.episode_id && row.id !== id) row.is_default = false;
            }
          }
          Object.assign(existing, {
            lang: patch.lang ?? existing.lang,
            label: patch.label ?? existing.label,
            is_default: patch.is_default ?? existing.is_default,
          });
          const { vtt_content: _vtt, ...meta } = existing;
          return meta;
        },
        deleteSubtitle: async (id: string) => store.delete(id),
        fetchExternalSrt: async () => ({
          finalUrl: 'https://cdn.example.com/en.srt',
          bytes: new Uint8Array(Buffer.from(SAMPLE_SRT, 'utf8')),
        }),
      };

      // Cria 1ª legenda por upload (padrão)
      const fd = new FormData();
      fd.append('file', new File([SAMPLE_SRT], 'pt.srt', { type: 'text/plain' }));
      fd.append('episodeId', 'ep_1');
      fd.append('lang', 'pt-BR');
      fd.append('label', 'Português (Brasil)');
      fd.append('isDefault', 'true');
      const r1 = await handleAdminSubtitlesRequest(
        new Request('https://hikari.example/api/admin/subtitles', { method: 'POST', body: fd }),
        deps
      );
      expect(r1.status).toBe(201);

      // Cria 2ª legenda por URL externa (também marcada padrão -> substitui a 1ª!)
      const r2 = await handleAdminSubtitlesRequest(
        new Request('https://hikari.example/api/admin/subtitles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'create_url',
            episodeId: 'ep_1',
            url: 'https://cdn.example.com/en.srt',
            lang: 'en',
            label: 'Inglês',
            isDefault: true,
          }),
        }),
        deps
      );
      expect(r2.status).toBe(201);

      // Lista metadados (nunca deve conter vttContent)
      const rList = await handleAdminSubtitlesRequest(
        new Request('https://hikari.example/api/admin/subtitles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'list', episodeId: 'ep_1' }),
        }),
        deps
      );
      const listJson = (await rList.json()) as { ok: boolean; subtitles: any[] };
      expect(listJson.ok).toBe(true);
      expect(listJson.subtitles).toHaveLength(2);
      expect(listJson.subtitles.filter((s) => s.isDefault)).toHaveLength(1);
      expect(listJson.subtitles.find((s) => s.isDefault)?.lang).toBe('en');
      expect(listJson.subtitles[0]).not.toHaveProperty('vttContent');
      expect(listJson.subtitles[0]).not.toHaveProperty('vtt_content');

      // Remove a 1ª legenda
      const rDel = await handleAdminSubtitlesRequest(
        new Request('https://hikari.example/api/admin/subtitles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'delete', subtitleId: 'sub_1' }),
        }),
        deps
      );
      expect(rDel.status).toBe(200);
      expect(store.size).toBe(1);

      // Verifica SQL da migration 0016 (ON DELETE CASCADE + índice único parcial para padrão único)
      const migrationSql = fs.readFileSync(
        path.resolve(process.cwd(), 'migrations/0016_add_episode_subtitles.sql'),
        'utf8'
      );
      expect(migrationSql).toContain('ON DELETE CASCADE');
      expect(migrationSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_player_episode_subtitles_single_default');
      expect(migrationSql).toContain('WHERE is_default = true');
      expect(migrationSql).toContain('idx_player_episode_subtitles_episode_sort');
    });

    it('mantém episódios sem legendas 100% compatíveis em buildPublicEpisodeResult', () => {
      const withoutSubs = buildPublicEpisodeResult(DUMMY_EPISODE);
      expect(withoutSubs.status).toBe('ok');
      if (withoutSubs.status !== 'ok') return;
      expect(withoutSubs.episode.subtitles).toBeUndefined();

      const withSubs = buildPublicEpisodeResult(DUMMY_EPISODE, [
        { id: 'sub_1', lang: 'pt-BR', label: 'Português (Brasil)', isDefault: true, sortOrder: 0 },
      ]);
      expect(withSubs.status).toBe('ok');
      if (withSubs.status !== 'ok') return;
      expect(withSubs.episode.subtitles).toHaveLength(1);
      expect(withSubs.episode.subtitles?.[0]).not.toHaveProperty('externalUrl');
      expect(withSubs.episode.subtitles?.[0]).not.toHaveProperty('vttContent');
    });
  });

  describe('Integração com EpisodePlayer.tsx e CSS', () => {
    it('garante <track> nativo, submenu condicional, ausência em iframe, sem crossOrigin no <video> e sem dangerouslySetInnerHTML', () => {
      const playerSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/EpisodePlayer.tsx'),
        'utf8'
      );
      const cssSource = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');

      expect(playerSource).toContain('subtitles?: PublicSubtitleTrack[]');
      expect(playerSource).toContain('kind="subtitles"');
      expect(playerSource).toContain('/api/subtitles/${encodeURIComponent(track.id)}.vtt');
      expect(playerSource).toContain("resolvedRuntime.mode === 'iframe'");
      expect(playerSource).toContain('{hasSubtitles && (');
      expect(playerSource).toContain("settingsSubmenu === 'subtitles'");
      expect(playerSource).toContain('Desativadas');
      expect(playerSource).toContain("track.id === selectedSubtitleId ? 'showing' : 'disabled'");
      expect(playerSource).not.toContain('dangerouslySetInnerHTML');

      // Garante que NÃO foi adicionado crossOrigin ao elemento <video>
      const videoTagMatch = playerSource.match(/<video[\s\S]*?className="w-full h-full object-contain bg-black"/);
      expect(videoTagMatch).not.toBeNull();
      expect(videoTagMatch?.[0]).not.toContain('crossOrigin');

      // Garante estilo ::cue no CSS
      expect(cssSource).toContain('video::cue');
      expect(cssSource).toContain('text-shadow');
    });
  });
});

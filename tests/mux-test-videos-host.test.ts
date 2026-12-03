import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMuxMirrorJobDb } from '../src/lib/db';
import {
  assertValidMuxJobSourceUrl,
  inspectMuxSourceUrl,
  isAllowedMuxMediaHost,
  isAllowedMuxMediaUrl,
} from '../src/lib/mux-source-url';
import { downloadToFile, probeVideo } from '../scripts/mux-mirror-runner';

const SINTEL_URL = 'https://test-videos.co.uk/vids/sintel/mp4/h264/720/Sintel_720_10s_2MB.mp4';
const BBB_URL = 'https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_1MB.mp4';
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_test_videos_'));
  tempDirs.push(dir);
  return dir;
}

function makeMp4Box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function buildValidMp4Bytes(): Buffer {
  const ftyp = makeMp4Box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'ascii'));
  const moov = makeMp4Box('moov', Buffer.from('mvhd_fake_metadata_block', 'ascii'));
  const mdat = makeMp4Box('mdat', Buffer.alloc(64, 0x33));
  return Buffer.concat([ftyp, moov, mdat]);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mux Mirror — Permissão HTTPS estrita para test-videos.co.uk (10 testes obrigatórios)', () => {
  it('1. aceita os dois links HTTPS de test-videos.co.uk preservando exatamente as URLs originais', async () => {
    for (const url of [SINTEL_URL, BBB_URL]) {
      const inspection = inspectMuxSourceUrl(url, { requireAllowedMediaHost: true });
      expect(inspection.ok).toBe(true);
      expect(inspection.hostname).toBe('test-videos.co.uk');
      expect(inspection.allowedHost).toBe(true);
      expect(inspection.preservedOriginalUrl).toBe(url);
      expect(assertValidMuxJobSourceUrl(url, 'URL de teste')).toBe(url);
    }

    const insertedValues: unknown[][] = [];
    const sqlMock = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT id, status')) return [];
      if (q.startsWith('INSERT INTO public.mux_mirror_jobs')) {
        insertedValues.push(values);
        return [{ id: 'job_test_videos_1', status: 'pending' }];
      }
      return [];
    });

    const created = await createMuxMirrorJobDb('ep_01', 'ep_02', SINTEL_URL, BBB_URL, {
      sqlOverride: sqlMock,
    });
    expect(created.preservedUrls.sourceUrl1).toBe(SINTEL_URL);
    expect(created.preservedUrls.sourceUrl2).toBe(BBB_URL);
    expect(insertedValues[0]?.[2]).toBe(SINTEL_URL);
    expect(insertedValues[0]?.[3]).toBe(BBB_URL);
  });

  it('2. rejeita HTTP sem TLS para test-videos.co.uk (direto e por redirecionamento downgrade)', async () => {
    const httpUrl = 'http://test-videos.co.uk/vids/sintel/mp4/h264/720/Sintel_720_10s_2MB.mp4';
    const inspection = inspectMuxSourceUrl(httpUrl, { requireAllowedMediaHost: true });
    expect(inspection.ok).toBe(false);
    expect(inspection.reasonCode).toBe('https_required');
    expect(inspection.error).toMatch(/HTTPS \(TLS\)/i);
    expect(isAllowedMuxMediaUrl(new URL(httpUrl))).toBe(false);
    expect(isAllowedMuxMediaUrl(new URL(SINTEL_URL))).toBe(true);

    const dir = makeTempDir();
    const fetchSpy = vi.fn();
    await expect(
      downloadToFile(httpUrl, path.join(dir, 'http_no_tls.mp4'), {
        fetchFn: fetchSpy as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/https_required|HTTPS \(TLS\)/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Downgrade via redirect 302 de HTTPS para HTTP também deve ser bloqueado
    const fetchDowngrade = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: httpUrl },
        })
    );
    await expect(
      downloadToFile(SINTEL_URL, path.join(dir, 'downgrade.mp4'), {
        fetchFn: fetchDowngrade as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/http_redirect_https_required|sem HTTPS \(TLS\)/i);
  });

  it('3. rejeita domínio parecido como test-videos.co.uk.evil.example', () => {
    const lookalike = 'https://test-videos.co.uk.evil.example/vids/sintel/Sintel_720_10s_2MB.mp4';
    expect(isAllowedMuxMediaHost('test-videos.co.uk.evil.example')).toBe(false);
    const inspection = inspectMuxSourceUrl(lookalike, { requireAllowedMediaHost: true });
    expect(inspection.ok).toBe(false);
    expect(inspection.reasonCode).toBe('disallowed_media_host');
  });

  it('4. rejeita prefixo/sufixo malicioso como evil-test-videos.co.uk e outros domínios .co.uk', () => {
    for (const badHost of ['evil-test-videos.co.uk', 'other.co.uk', 'co.uk']) {
      expect(isAllowedMuxMediaHost(badHost)).toBe(false);
      const inspection = inspectMuxSourceUrl(`https://${badHost}/video.mp4`, {
        requireAllowedMediaHost: true,
      });
      expect(inspection.ok).toBe(false);
      expect(inspection.reasonCode).toBe('disallowed_media_host');
    }
  });

  it('5. rejeita subdomínio não autorizado de test-videos.co.uk', () => {
    for (const sub of ['cdn.test-videos.co.uk', 'media.test-videos.co.uk', 'www.test-videos.co.uk']) {
      expect(isAllowedMuxMediaHost(sub)).toBe(false);
      const inspection = inspectMuxSourceUrl(`https://${sub}/Sintel_720_10s_2MB.mp4`, {
        requireAllowedMediaHost: true,
      });
      expect(inspection.ok).toBe(false);
      expect(inspection.reasonCode).toBe('disallowed_media_host');
    }
  });

  it('6. rejeita redirecionamento de test-videos.co.uk para IP privado (10.x / 127.0.0.1 / 192.168.x)', async () => {
    const dir = makeTempDir();
    for (const privateTarget of [
      'http://127.0.0.1/video.mp4',
      'http://10.0.0.5/internal.mp4',
      'http://192.168.1.20/router.mp4',
    ]) {
      const fetchMock = vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { Location: privateTarget },
          })
      );
      await expect(
        downloadToFile(SINTEL_URL, path.join(dir, 'priv.mp4'), {
          fetchFn: fetchMock as unknown as typeof fetch,
          requireAllowedMediaHost: true,
        })
      ).rejects.toThrow(/http_redirect_ssrf|IP privado\/reservado|endereços locais/i);
    }
  });

  it('7. rejeita redirecionamento de test-videos.co.uk para metadata (169.254.169.254)', async () => {
    const dir = makeTempDir();
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' },
        })
    );
    await expect(
      downloadToFile(BBB_URL, path.join(dir, 'meta.mp4'), {
        fetchFn: fetchMock as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/http_redirect_ssrf|IP privado\/reservado/i);
  });

  it('8. rejeita wrapper google.com/url mesmo quando aponta para test-videos.co.uk', async () => {
    const wrapper = `https://www.google.com/url?q=${encodeURIComponent(SINTEL_URL)}`;
    const inspection = inspectMuxSourceUrl(wrapper, { requireAllowedMediaHost: true });
    expect(inspection.ok).toBe(false);
    expect(inspection.isGoogleRedirectWrapper).toBe(true);
    expect(inspection.reasonCode).toBe('google_wrapper_with_valid_destination');
    expect(inspection.preservedOriginalUrl).toBe(wrapper);

    const dir = makeTempDir();
    const fetchSpy = vi.fn();
    await expect(
      downloadToFile(wrapper, path.join(dir, 'wrapper.mp4'), {
        fetchFn: fetchSpy as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/google_redirect_wrapper/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('9. rejeita resposta HTML com HTTP 200 vinda de test-videos.co.uk', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'html_200.mp4');
    const html = '<!DOCTYPE html><html><body>Manutenção temporária</body></html>';

    const fetchMock = vi.fn(
      async () =>
        new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=UTF-8',
            'Content-Length': String(Buffer.byteLength(html)),
          },
        })
    );

    await expect(
      downloadToFile(SINTEL_URL, destPath, {
        fetchFn: fetchMock as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/content_type_validation|Content-Type incompatível com vídeo \(text\/html\)/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('10. aceita MP4 válido com assinatura "ftyp" baixado de test-videos.co.uk', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'sintel.mp4');
    const mp4Bytes = buildValidMp4Bytes();

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(new Uint8Array(mp4Bytes), {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(mp4Bytes.length),
          },
        })
    );

    const meta = await downloadToFile(SINTEL_URL, destPath, {
      fetchFn: fetchMock as unknown as typeof fetch,
      requireAllowedMediaHost: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(SINTEL_URL);
    expect(meta.bytesWritten).toBe(mp4Bytes.length);
    expect(meta.httpStatus).toBe(200);

    const execMock = vi.fn(async () => ({
      stdout: JSON.stringify({
        format: { duration: '10.04' },
        streams: [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, r_frame_rate: '24/1' }],
      }),
      stderr: '',
    }));

    const probe = await probeVideo(destPath, { execFn: execMock, downloadMeta: meta });
    expect(probe.duration).toBe(10.04);
  });
});

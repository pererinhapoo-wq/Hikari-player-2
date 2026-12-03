import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMuxMirrorJobDb } from '../src/lib/db';
import { recoverExistingMuxAssetMirror } from '../src/lib/mux';
import {
  assertValidMuxJobSourceUrl,
  inspectMuxSourceUrl,
  isAllowedMuxMediaHost,
  isGoogleRedirectWrapperUrl,
} from '../src/lib/mux-source-url';
import { downloadToFile } from '../scripts/mux-mirror-runner';

const OBSERVED_PLAYBACK_ID = 'qDfZAocSVbsHxEoE02BYablCvRiVWXmbWKoNre111Dpg';
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mux_google_redirect_test_'));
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
  const mdat = makeMp4Box('mdat', Buffer.alloc(64, 0x22));
  return Buffer.concat([ftyp, moov, mdat]);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mux Mirror — Bloqueio de Google Redirect Wrapper, SSRF e Preservação de Origem', () => {
  it('1. URL MP4 direta válida é aceita, preservada integralmente e baixada quando retorna MP4 real', async () => {
    const directUrl =
      'https://173fe263eae04670ecfcebf237fd6480.r2.cloudflarestorage.com/anime/ep01.mp4?X-Amz-Signature=sig123';

    const inspection = inspectMuxSourceUrl(directUrl, { requireAllowedMediaHost: true });
    expect(inspection.ok).toBe(true);
    expect(inspection.isGoogleRedirectWrapper).toBe(false);
    expect(inspection.allowedHost).toBe(true);
    expect(inspection.preservedOriginalUrl).toBe(directUrl);
    expect(inspection.reasonCode).toBe('direct_valid');

    const dir = makeTempDir();
    const destPath = path.join(dir, 'ep01.mp4');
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

    const meta = await downloadToFile(directUrl, destPath, {
      fetchFn: fetchMock as unknown as typeof fetch,
      requireAllowedMediaHost: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(directUrl);
    expect(meta.bytesWritten).toBe(mp4Bytes.length);
  });

  it('2. URL intermediária google.com/url nunca é baixada nem aceita na criação do job', async () => {
    const googleWrapper =
      'https://www.google.com/url?sa=t&source=web&q=https%3A%2F%2Fcdn-sv01.maximaimg.online%2Fep1.mp4';

    expect(isGoogleRedirectWrapperUrl(googleWrapper)).toBe(true);
    expect(isGoogleRedirectWrapperUrl('https://google.com.br/url?url=https://pub-1.r2.dev/a.mp4')).toBe(true);
    // URL legítima de Google Video não deve ser confundida com google.com/url
    expect(isGoogleRedirectWrapperUrl('https://r1---sn-uxaxjvhxbt2u.googlevideo.com/videoplayback?id=1')).toBe(
      false
    );

    const dir = makeTempDir();
    const destPath = path.join(dir, 'google_wrapper.mp4');
    const fetchSpy = vi.fn();

    await expect(
      downloadToFile(googleWrapper, destPath, {
        fetchFn: fetchSpy as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/google_redirect_wrapper|URL intermediária do Google/i);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(destPath)).toBe(false);

    const sqlMock = vi.fn();
    await expect(
      createMuxMirrorJobDb(
        'ep_1',
        'ep_2',
        googleWrapper,
        'https://cdn-sv01.maximaimg.online/ep2.mp4',
        { sqlOverride: sqlMock }
      )
    ).rejects.toThrow(/URL intermediária do Google/i);
    expect(sqlMock).not.toHaveBeenCalled();
  });

  it('3. wrapper google.com/url com destino válido e permitido identifica e valida o destino sem substituir silenciosamente', () => {
    const wrapperWithAllowedTarget =
      'https://www.google.com/url?q=https%3A%2F%2Fcdn-sv01.maximaimg.online%2Fvideos%2Fep1.mp4&ust=12345';

    const inspection = inspectMuxSourceUrl(wrapperWithAllowedTarget, {
      requireAllowedMediaHost: true,
    });

    expect(inspection.ok).toBe(false);
    expect(inspection.isGoogleRedirectWrapper).toBe(true);
    expect(inspection.reasonCode).toBe('google_wrapper_with_valid_destination');
    expect(inspection.preservedOriginalUrl).toBe(wrapperWithAllowedTarget);
    expect(inspection.destinationValidation).toEqual({
      rawCandidate: 'https://cdn-sv01.maximaimg.online/videos/ep1.mp4',
      sanitizedUrl: 'https://cdn-sv01.maximaimg.online/videos/ep1.mp4',
      hostname: 'cdn-sv01.maximaimg.online',
      safe: true,
      allowedHost: true,
    });
  });

  it('4. destino não permitido (em wrapper google.com/url ou URL direta fora da allowlist) é bloqueado', async () => {
    expect(isAllowedMuxMediaHost('www.google.com')).toBe(false);
    expect(isAllowedMuxMediaHost('evil.example.com')).toBe(false);
    expect(isAllowedMuxMediaHost('r2.cloudflarestorage.com')).toBe(false);
    expect(isAllowedMuxMediaHost('pub-123.r2.dev')).toBe(true);

    // Wrapper apontando para domínio externo não confiável
    const wrapperUntrusted =
      'https://www.google.com/url?q=https%3A%2F%2Fevil.example.com%2Fvideo.mp4';
    const resUntrusted = inspectMuxSourceUrl(wrapperUntrusted, { requireAllowedMediaHost: true });
    expect(resUntrusted.ok).toBe(false);
    expect(resUntrusted.reasonCode).toBe('google_wrapper_disallowed_destination');
    expect(resUntrusted.destinationValidation?.safe).toBe(true);
    expect(resUntrusted.destinationValidation?.allowedHost).toBe(false);

    // Wrapper apontando para endereço interno (SSRF)
    const wrapperSsrf = 'https://www.google.com/url?q=http%3A%2F%2F127.0.0.1%3A8080%2Fsecret.mp4';
    const resSsrf = inspectMuxSourceUrl(wrapperSsrf, { requireAllowedMediaHost: true });
    expect(resSsrf.ok).toBe(false);
    expect(resSsrf.reasonCode).toBe('google_wrapper_unsafe_destination');
    expect(resSsrf.destinationValidation?.safe).toBe(false);
    expect(resSsrf.destinationValidation?.allowedHost).toBe(false);

    // URL direta em host não permitido no download com requireAllowedMediaHost
    const dir = makeTempDir();
    const fetchSpy = vi.fn();
    await expect(
      downloadToFile('https://untrusted-host.example.org/video.mp4', path.join(dir, 'v.mp4'), {
        fetchFn: fetchSpy as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/disallowed_media_host|não é um host de mídia permitido/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('5. redirecionamento malicioso (SSRF interno, wrapper Google ou domínio não confiável) é bloqueado em downloadToFile', async () => {
    const dir = makeTempDir();
    const initialTrusted = 'https://cdn-sv01.maximaimg.online/ep1.mp4';

    // 5A: Redirecionamento para IP interno / metadata (SSRF)
    const fetchSsrfRedirect = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
      });
    });
    await expect(
      downloadToFile(initialTrusted, path.join(dir, 'ssrf.mp4'), {
        fetchFn: fetchSsrfRedirect as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/http_redirect_ssrf|IP privado\/reservado/i);
    expect(fetchSsrfRedirect).toHaveBeenCalledTimes(1);

    // 5B: Redirecionamento para domínio não confiável
    const fetchUntrustedRedirect = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://malicious-cdn.evil.test/steal.mp4' },
      });
    });
    await expect(
      downloadToFile(initialTrusted, path.join(dir, 'untrusted.mp4'), {
        fetchFn: fetchUntrustedRedirect as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/http_redirect_untrusted_host|domínio não confiável/i);
    expect(fetchUntrustedRedirect).toHaveBeenCalledTimes(1);

    // 5C: Redirecionamento para wrapper do Google
    const fetchGoogleRedirect = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://www.google.com/url?q=https://cdn-sv01.maximaimg.online/ep1.mp4' },
      });
    });
    await expect(
      downloadToFile(initialTrusted, path.join(dir, 'google_redir.mp4'), {
        fetchFn: fetchGoogleRedirect as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/http_redirect_google_wrapper|wrapper google\.com\/url/i);
    expect(fetchGoogleRedirect).toHaveBeenCalledTimes(1);
  });

  it('6. resposta HTML com HTTP 200 (mesmo sem erro HTTP) é rejeitada e nunca tratada como vídeo', async () => {
    const dir = makeTempDir();
    const destPath = path.join(dir, 'html_200.mp4');
    const htmlBody = '<!DOCTYPE html><html><head><title>Redirect</title></head><body>Redirecting...</body></html>';

    // 6A: Content-Type text/html com HTTP 200
    const fetchHtmlCt = vi.fn(
      async () =>
        new Response(htmlBody, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=UTF-8',
            'Content-Length': String(Buffer.byteLength(htmlBody)),
          },
        })
    );

    await expect(
      downloadToFile('https://cdn-sv01.maximaimg.online/ep1.mp4', destPath, {
        fetchFn: fetchHtmlCt as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/content_type_validation|Content-Type incompatível com vídeo \(text\/html\)/i);
    expect(fs.existsSync(destPath)).toBe(false);

    // 6B: Servidor envia HTML camuflado com Content-Type video/mp4 e HTTP 200 -> bloqueado por magic_bytes_html
    const fetchHtmlDisguised = vi.fn(
      async () =>
        new Response(htmlBody, {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(Buffer.byteLength(htmlBody)),
          },
        })
    );

    await expect(
      downloadToFile('https://cdn-sv01.maximaimg.online/ep1.mp4', destPath, {
        fetchFn: fetchHtmlDisguised as unknown as typeof fetch,
        requireAllowedMediaHost: true,
      })
    ).rejects.toThrow(/magic_bytes_html|página HTML\/bloqueio/i);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('7. preservação da URL original no job e recuperação priorizando Neon sem re-upload nem alteração de fontes', async () => {
    const rawUrl1 =
      'https://173fe263eae04670ecfcebf237fd6480.r2.cloudflarestorage.com/ep1.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc';
    const rawUrl2 = 'https://cdn-sv01.maximaimg.online/videos/ep2.mp4?token=xyz';

    expect(assertValidMuxJobSourceUrl(rawUrl1, 'source_url_1')).toBe(rawUrl1);
    expect(assertValidMuxJobSourceUrl(rawUrl2, 'source_url_2')).toBe(rawUrl2);

    const insertedValues: unknown[][] = [];
    const sqlJobMock = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT id, status')) {
        return [];
      }
      if (q.startsWith('INSERT INTO public.mux_mirror_jobs')) {
        insertedValues.push(values);
        return [{ id: 'job_preserved_1', status: 'pending' }];
      }
      return [];
    });

    const created = await createMuxMirrorJobDb('ep_a', 'ep_b', `  ${rawUrl1}  `, `  ${rawUrl2}  `, {
      sqlOverride: sqlJobMock,
    });
    expect(created.preservedUrls.sourceUrl1).toBe(rawUrl1);
    expect(created.preservedUrls.sourceUrl2).toBe(rawUrl2);
    expect(insertedValues[0]?.[2]).toBe(rawUrl1);
    expect(insertedValues[0]?.[3]).toBe(rawUrl2);

    // Recuperação com durações já presentes no Neon evita baixar até mesmo se registro antigo contiver google.com/url
    const probeSpy = vi.fn();
    const sqlWithNeonDurations = Object.assign(
      vi.fn(async () => [
        {
          id: 'job_legacy_google_with_neon',
          status: 'ready',
          episode_id_1: 'ep_1',
          episode_id_2: 'ep_2',
          source_url_1: 'https://www.google.com/url?q=https://cdn-sv01.maximaimg.online/ep1.mp4',
          source_url_2: 'https://cdn-sv01.maximaimg.online/ep2.mp4',
          worker_lease_token: null,
          video_1_duration: '10.033',
          video_2_duration: '10.034',
          mux_asset_id: 'asset_qdfz',
          mux_playback_id: OBSERVED_PLAYBACK_ID,
        },
      ]),
      { transaction: vi.fn() }
    );

    const dryOk = await recoverExistingMuxAssetMirror({
      sql: sqlWithNeonDurations,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_qdfz',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(dryOk.ok).toBe(true);
    expect(dryOk.avoidedSourceDownload).toBe(true);
    expect(dryOk.playbackId).toBe(OBSERVED_PLAYBACK_ID);
    expect(probeSpy).not.toHaveBeenCalled();

    // Sem durações suficientes no Neon e com google.com/url -> falha informando que são necessárias fontes diretas válidas
    const sqlWithoutDurations = Object.assign(
      vi.fn(async (strings: TemplateStringsArray) => {
        const q = strings.join(' ').replace(/\s+/g, ' ').trim();
        if (q.includes('FROM public.mux_mirror_jobs') && q.includes('WHERE mux_playback_id')) {
          return [
            {
              id: 'job_legacy_google_no_dur',
              status: 'failed',
              episode_id_1: 'ep_1',
              episode_id_2: 'ep_2',
              source_url_1: 'https://www.google.com/url?q=https://cdn-sv01.maximaimg.online/ep1.mp4',
              source_url_2: 'https://cdn-sv01.maximaimg.online/ep2.mp4',
              worker_lease_token: null,
              video_1_duration: null,
              video_2_duration: null,
              mux_asset_id: 'asset_qdfz',
              mux_playback_id: OBSERVED_PLAYBACK_ID,
            },
          ];
        }
        return [];
      }),
      { transaction: vi.fn() }
    );

    const abortWrapper = await recoverExistingMuxAssetMirror({
      sql: sqlWithoutDurations,
      playbackId: OBSERVED_PLAYBACK_ID,
      dryRun: true,
      getAssetStatusFn: async () => ({
        ok: true,
        assetId: 'asset_qdfz',
        playbackId: OBSERVED_PLAYBACK_ID,
        status: 'ready',
        duration: 20.067,
      }),
      probeSourceDurationFn: probeSpy,
    });

    expect(abortWrapper.ok).toBe(false);
    expect(abortWrapper.persisted).toBe(false);
    expect(abortWrapper.error).toMatch(/são necessárias fontes diretas válidas/i);
    expect(probeSpy).not.toHaveBeenCalled();
  });
});

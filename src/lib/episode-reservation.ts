import crypto from 'node:crypto';
import {
  generateEpisodeId,
  getEpisodeById,
  isDatabaseConfigured,
  type PlayerEpisode,
} from '@/lib/db';
import { getSessionSecret } from '@/lib/proxy-signing';

export const EPISODE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
export const EPISODE_RESERVATION_TTL_SECONDS = 60 * 60 * 6; // 6 horas

export interface ReservedEpisodeIdentity {
  episodeId: string;
  reservationToken: string;
  expiresAt: number;
}

interface EpisodeReservationPayload {
  sub: 'episode-reserve';
  id: string;
  iat: number;
  exp: number;
}

export function isValidEpisodeIdFormat(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return EPISODE_ID_REGEX.test(trimmed);
}

export function createEpisodeIdReservationToken(
  episodeId: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): { reservationToken: string; expiresAt: number } {
  const cleanId = typeof episodeId === 'string' ? episodeId.trim() : '';
  if (!EPISODE_ID_REGEX.test(cleanId)) {
    throw new Error('ID de episódio inválido para emissão de reserva.');
  }

  const expiresAt = nowSeconds + EPISODE_RESERVATION_TTL_SECONDS;
  const payload: EpisodeReservationPayload = {
    sub: 'episode-reserve',
    id: cleanId,
    iat: nowSeconds,
    exp: expiresAt,
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`episode-reserve:${encodedPayload}`)
    .digest('base64url');

  return {
    reservationToken: `${encodedPayload}.${signature}`,
    expiresAt,
  };
}

export function verifyEpisodeIdReservationToken(
  episodeId: string | null | undefined,
  token: string | null | undefined,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  if (typeof episodeId !== 'string' || typeof token !== 'string') return false;
  const cleanId = episodeId.trim();
  const cleanToken = token.trim();
  if (!EPISODE_ID_REGEX.test(cleanId) || !cleanToken) return false;

  const parts = cleanToken.split('.');
  if (parts.length !== 2) return false;
  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return false;

  let expectedSignature: string;
  try {
    expectedSignature = crypto
      .createHmac('sha256', getSessionSecret())
      .update(`episode-reserve:${encodedPayload}`)
      .digest('base64url');
  } catch {
    return false;
  }

  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as EpisodeReservationPayload;
    if (
      parsed.sub !== 'episode-reserve' ||
      parsed.id !== cleanId ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowSeconds
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface ReserveEpisodeIdDeps {
  generateId?: () => string;
  getById?: (id: string) => Promise<PlayerEpisode | null>;
  isDbConfigured?: () => boolean;
  nowSeconds?: number;
}

export async function reserveEpisodeId(
  deps: ReserveEpisodeIdDeps = {}
): Promise<ReservedEpisodeIdentity> {
  const genId = deps.generateId ?? (() => generateEpisodeId());
  const dbReady = deps.isDbConfigured ? deps.isDbConfigured() : isDatabaseConfigured();
  const findById = deps.getById ?? getEpisodeById;

  let episodeId: string | null = null;
  const maxAttempts = dbReady ? 10 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = genId().trim();
    if (!EPISODE_ID_REGEX.test(candidate)) {
      continue;
    }
    if (!dbReady) {
      episodeId = candidate;
      break;
    }
    const existing = await findById(candidate);
    if (!existing) {
      episodeId = candidate;
      break;
    }
  }

  if (!episodeId) {
    throw new Error('Não foi possível reservar um ID exclusivo para o novo episódio.');
  }

  const { reservationToken, expiresAt } = createEpisodeIdReservationToken(
    episodeId,
    deps.nowSeconds
  );

  return {
    episodeId,
    reservationToken,
    expiresAt,
  };
}

import {
  detectSourceKind,
  extractRawQueryParam,
  parseSourceUrlWithPipes,
  type SourceKind,
} from '@/lib/video-sources';

const SENSITIVE_AUDIT_PARAM_REGEX =
  /^(?:cv\d*|sig|signature|token|lsig|h|x-amz-signature|x-amz-security-token|x-amz-credential)$/i;

export interface RemoteControlAuditSnapshot {
  stage: string;
  hostname: string | null;
  length: number;
  hasRemoteControlPath: boolean;
  hasTime: boolean;
  hasCv2: boolean;
  hasFile: boolean;
  hasCv3: boolean;
  hasCv4: boolean;
  hasHtmlAmpEntity: boolean;
  hasPipe: boolean;
  last20Masked: string;
  detectedKind: SourceKind;
}

function maskSensitiveQueryValuesPreservingLength(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf('#');
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const rawHash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  if (queryIdx < 0) return rawUrl;

  const base = beforeHash.slice(0, queryIdx);
  const rawQuery = beforeHash.slice(queryIdx + 1);
  if (!rawQuery) return `${base}?${rawHash}`;

  const maskedPairs = rawQuery.split('&').map((pair) => {
    if (!pair) return pair;
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) return pair;
    const rawKey = pair.slice(0, eqIdx);
    const rawValue = pair.slice(eqIdx + 1);
    const normalizedKey = rawKey.replace(/^amp;/i, '');
    if (SENSITIVE_AUDIT_PARAM_REGEX.test(normalizedKey)) {
      return `${rawKey}=${'*'.repeat(rawValue.length)}`;
    }
    return pair;
  });

  return `${base}?${maskedPairs.join('&')}${rawHash}`;
}

export function isRemoteControlAuditCandidate(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  return rawUrl.toLowerCase().includes('remote_control.php');
}

export function summarizeRemoteControlUrlForAudit(
  stage: string,
  rawUrl: string,
  explicitKind?: string | null
): RemoteControlAuditSnapshot {
  const safeRaw = typeof rawUrl === 'string' ? rawUrl : '';
  const cleanUrl = parseSourceUrlWithPipes(safeRaw).cleanUrl;

  let hostname: string | null = null;
  try {
    hostname = new URL(cleanUrl).hostname.toLowerCase() || null;
  } catch {
    hostname = null;
  }

  const hasParam = (name: string): boolean => {
    const val = extractRawQueryParam(cleanUrl, name);
    return val !== null && val.trim().length > 0;
  };

  const masked = maskSensitiveQueryValuesPreservingLength(safeRaw);
  const last20Masked = masked.slice(-20);

  return {
    stage,
    hostname,
    length: safeRaw.length,
    hasRemoteControlPath: isRemoteControlAuditCandidate(safeRaw),
    hasTime: hasParam('time'),
    hasCv2: hasParam('cv2'),
    hasFile: hasParam('file'),
    hasCv3: hasParam('cv3'),
    hasCv4: hasParam('cv4'),
    hasHtmlAmpEntity: /&amp;/i.test(safeRaw),
    hasPipe: safeRaw.includes('|'),
    last20Masked,
    detectedKind: detectSourceKind(cleanUrl, explicitKind ?? null),
  };
}

export function logRemoteControlAuditStage(
  stage: string,
  rawUrl: string | null | undefined,
  explicitKind?: string | null
): RemoteControlAuditSnapshot | null {
  if (!isRemoteControlAuditCandidate(rawUrl)) {
    return null;
  }
  const snapshot = summarizeRemoteControlUrlForAudit(stage, rawUrl ?? '', explicitKind);
  console.info('[Hikari RC Audit]', snapshot);
  return snapshot;
}

// Temporary Audio Diagnostic Collector for Android Browsers (Hikari Player)
// Strictly non-intrusive pass-through instrumentation for HLS.js 1.7.4 and HTML5 media element.

export interface AudioDiagnosticLog {
  timestamp: string;
  category: 'event' | 'poll' | 'manifest' | 'frag' | 'error' | 'buffer' | 'conclusion';
  message: string;
  data?: any;
}

export interface AudioDiagnosticState {
  isRunning: boolean;
  remainingSeconds: number;
  logs: AudioDiagnosticLog[];
  reportText: string;
  summaryConclusion: string;
}

export function sanitizeUrlForDiag(url: string | undefined | null): string {
  if (!url) return '';
  try {
    const base =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://localhost';
    const parsed = new URL(url, base);
    if (parsed.protocol === 'blob:') {
      return `blob:${parsed.pathname}`;
    }
    if (parsed.protocol === 'data:') {
      return 'data:[omitted]';
    }
    // Remove query params or sensitive tokens
    const cleanParams = new URLSearchParams();
    parsed.searchParams.forEach((val, key) => {
      const lk = key.toLowerCase();
      if (lk.includes('token') || lk.includes('sig') || lk.includes('key') || lk.includes('auth') || lk.includes('secure')) {
        cleanParams.set(key, '[scrubbed]');
      } else {
        cleanParams.set(key, val);
      }
    });
    const searchStr = cleanParams.toString() ? `?${cleanParams.toString()}` : '';
    return `${parsed.origin}${parsed.pathname}${searchStr}`;
  } catch {
    return url.replace(/([?&](token|sig|key|auth|secure)=)[^&]+/gi, '$1[scrubbed]');
  }
}

export function probePayloadHex(payload: any): { size: number; hex: string; format: string } {
  if (!payload) return { size: 0, hex: '', format: 'No payload' };
  try {
    const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    const size = bytes.byteLength || bytes.length;
    const sample = bytes.subarray(0, Math.min(32, size));
    const hex = Array.from(sample).map((b) => b.toString(16).padStart(2, '0')).join(' ');
    
    let format = 'Formato desconhecido';
    if (size >= 3 && bytes[0] === 0x47) {
      format = 'MPEG-TS';
    } else if (size >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      format = 'ID3 / AAC (ID3 header)';
    } else if (size >= 2 && bytes[0] === 0xFF && (bytes[1] & 0xF0) === 0xF0) {
      format = 'AAC ADTS';
    } else {
      // Check for fMP4 / MP4 boxes
      const txt = Array.from(bytes.subarray(0, Math.min(192, size))).map((b) => String.fromCharCode(b >= 32 && b <= 126 ? b : 32)).join('');
      const boxes: string[] = [];
      if (txt.includes('ftyp')) boxes.push('ftyp');
      if (txt.includes('styp')) boxes.push('styp');
      if (txt.includes('moof')) boxes.push('moof');
      if (txt.includes('moov')) boxes.push('moov');
      if (txt.includes('mdat')) boxes.push('mdat');
      if (txt.includes('sidx')) boxes.push('sidx');
      if (boxes.length > 0) {
        format = `MP4/fMP4 (${boxes.join(', ')})`;
      }
    }
    return { size, hex, format };
  } catch (err) {
    return { size: 0, hex: '', format: `Erro ao inspecionar payload: ${err}` };
  }
}

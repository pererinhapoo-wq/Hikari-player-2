import { useState, useEffect, useRef, useCallback } from 'react';
import { Activity, Clipboard, Copy, Play, RefreshCw, Trash2, ShieldAlert, CheckCircle2, ChevronDown, ChevronUp } from 'lucide-react';
import { sanitizeUrlForDiag, probePayloadHex, type AudioDiagnosticLog } from '@/lib/audio-diagnostic';

interface AudioDiagnosticPanelProps {
  hlsInstanceRef: React.RefObject<any>;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  activeSource: any;
  resolvedRuntime: any;
}

export function AudioDiagnosticPanel({
  hlsInstanceRef,
  videoRef,
  activeSource,
  resolvedRuntime,
}: AudioDiagnosticPanelProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(15);
  const [logs, setLogs] = useState<AudioDiagnosticLog[]>([]);
  const [copied, setCopied] = useState(false);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const hlsCleanupListenersRef = useRef<(() => void) | null>(null);
  const capturedEventsRef = useRef<AudioDiagnosticLog[]>([]);
  const pollSnapshotsRef = useRef<any[]>([]);
  const fragInspectionsRef = useRef<any[]>([]);
  const manifestDataRef = useRef<any>(null);

  const addLog = useCallback((category: AudioDiagnosticLog['category'], message: string, data?: any) => {
    const entry: AudioDiagnosticLog = {
      timestamp: new Date().toISOString().split('T')[1].slice(0, 12),
      category,
      message,
      data,
    };
    capturedEventsRef.current.push(entry);
    setLogs((prev) => [...prev, entry]);
  }, []);

  const clearLogs = () => {
    capturedEventsRef.current = [];
    pollSnapshotsRef.current = [];
    fragInspectionsRef.current = [];
    manifestDataRef.current = null;
    setLogs([]);
    setCopied(false);
  };

  const stopDiagnostic = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (hlsCleanupListenersRef.current) {
      try {
        hlsCleanupListenersRef.current();
      } catch {}
      hlsCleanupListenersRef.current = null;
    }
    setIsRunning(false);
    addLog('conclusion', 'Diagnóstico de 15 segundos encerrado.');
  }, [addLog]);

  const startDiagnostic = () => {
    clearLogs();
    setIsRunning(true);
    setRemainingSeconds(15);
    addLog('conclusion', 'Iniciando diagnóstico de áudio (15s)...');

    const hls = hlsInstanceRef.current;
    const video = videoRef.current;

    if (!hls) {
      addLog('error', 'Aviso: Instância HLS.js ainda não está ativa ou foi destruída. Aguarde a reprodução iniciar.');
    }

    // Hook HLS.js events passively if hls exists
    if (hls && typeof hls.on === 'function') {
      const HlsEvents = hls.constructor?.Events || {};

      const onManifestParsed = (_event: string, data: any) => {
        manifestDataRef.current = data;
        const tracks = hls.audioTracks?.map((t: any, i: number) => ({
          id: t.id ?? i,
          name: t.name,
          groupId: t.audioGroupId || t.groupId || 'default',
          codec: t.audioCodec || t.codec,
          url: sanitizeUrlForDiag(t.url),
        })) || [];
        addLog('manifest', `MANIFEST_PARSED: Níveis=${data?.levels?.length}, Faixas de Áudio=${tracks.length}`, {
          levels: data?.levels?.map((l: any) => ({ bitrate: l.bitrate, audioCodec: l.audioCodec, videoCodec: l.videoCodec })),
          audioTracks: tracks,
          selectedAudioTrack: hls.audioTrack,
        });
      };

      const onAudioTracksUpdated = (_event: string, data: any) => {
        const tracks = hls.audioTracks?.map((t: any, i: number) => ({
          id: t.id ?? i,
          name: t.name,
          groupId: t.audioGroupId || t.groupId,
          codec: t.audioCodec,
        })) || [];
        addLog('event', `AUDIO_TRACKS_UPDATED: Total=${tracks.length}`, { tracks });
      };

      const onAudioTrackSwitched = (_event: string, data: any) => {
        addLog('event', `AUDIO_TRACK_SWITCHED: ID/Index=${data?.id ?? data?.index}, Ativa=${hls.audioTrack}`);
      };

      const onLevelLoaded = (_event: string, data: any) => {
        addLog('event', `LEVEL_LOADED: Nível=${data?.level}, Duração=${data?.details?.totalduration}s, ÁudioCodec=${data?.details?.audioCodec}`);
      };

      const onFragLoading = (_event: string, data: any) => {
        addLog('event', `FRAG_LOADING: Tipo=${data?.frag?.type}, SN=${data?.frag?.sn}, URL=${sanitizeUrlForDiag(data?.frag?.url)}`);
      };

      const onFragLoaded = (_event: string, data: any) => {
        const payload = data?.payload;
        const probe = probePayloadHex(payload);
        const fragInfo = {
          type: data?.frag?.type,
          sn: data?.frag?.sn,
          duration: data?.frag?.duration,
          sizeBytes: probe.size,
          hex32: probe.hex,
          format: probe.format,
        };
        fragInspectionsRef.current.push(fragInfo);
        addLog('frag', `FRAG_LOADED [${data?.frag?.type || 'media'} SN=${data?.frag?.sn}]: Tamanho=${probe.size} bytes | Formato Provável: ${probe.format} | Hex(32): [${probe.hex}]`, fragInfo);
      };

      const onFragParsingInitSegment = (_event: string, data: any) => {
        addLog('event', `FRAG_PARSING_INIT_SEGMENT`, { tracks: data?.tracks });
      };

      const onFragParsingData = (_event: string, data: any) => {
        addLog('event', `FRAG_PARSING_DATA: Tipo=${data?.type}, Datarange=[${data?.startPTS ?? ''} - ${data?.endPTS ?? ''}]`);
      };

      const onBufferCreated = (_event: string, data: any) => {
        addLog('buffer', `BUFFER_CREATED`, { tracks: data?.tracks });
      };

      const onBufferAppending = (_event: string, data: any) => {
        addLog('buffer', `BUFFER_APPENDING: Tipo=${data?.type}, Bytes=${data?.data?.byteLength || data?.data?.length}`);
      };

      const onBufferAppended = (_event: string, data: any) => {
        addLog('buffer', `BUFFER_APPENDED: Tipo=${data?.type}`);
      };

      const onError = (_event: string, data: any) => {
        addLog('error', `HLS ERROR: Tipo=${data?.type}, Detalhes=${data?.details}, Fatal=${data?.fatal}`, {
          url: sanitizeUrlForDiag(data?.url || data?.frag?.url),
          reason: data?.reason,
          errorMsg: data?.error?.message,
        });
      };

      hls.on(HlsEvents.MANIFEST_PARSED, onManifestParsed);
      hls.on(HlsEvents.AUDIO_TRACKS_UPDATED, onAudioTracksUpdated);
      hls.on(HlsEvents.AUDIO_TRACK_SWITCHED, onAudioTrackSwitched);
      hls.on(HlsEvents.LEVEL_LOADED, onLevelLoaded);
      hls.on(HlsEvents.FRAG_LOADING, onFragLoading);
      hls.on(HlsEvents.FRAG_LOADED, onFragLoaded);
      hls.on(HlsEvents.FRAG_PARSING_INIT_SEGMENT, onFragParsingInitSegment);
      hls.on(HlsEvents.FRAG_PARSING_DATA, onFragParsingData);
      hls.on(HlsEvents.BUFFER_CREATED, onBufferCreated);
      hls.on(HlsEvents.BUFFER_APPENDING, onBufferAppending);
      hls.on(HlsEvents.BUFFER_APPENDED, onBufferAppended);
      hls.on(HlsEvents.ERROR, onError);

      hlsCleanupListenersRef.current = () => {
        try {
          hls.off(HlsEvents.MANIFEST_PARSED, onManifestParsed);
          hls.off(HlsEvents.AUDIO_TRACKS_UPDATED, onAudioTracksUpdated);
          hls.off(HlsEvents.AUDIO_TRACK_SWITCHED, onAudioTrackSwitched);
          hls.off(HlsEvents.LEVEL_LOADED, onLevelLoaded);
          hls.off(HlsEvents.FRAG_LOADING, onFragLoading);
          hls.off(HlsEvents.FRAG_LOADED, onFragLoaded);
          hls.off(HlsEvents.FRAG_PARSING_INIT_SEGMENT, onFragParsingInitSegment);
          hls.off(HlsEvents.FRAG_PARSING_DATA, onFragParsingData);
          hls.off(HlsEvents.BUFFER_CREATED, onBufferCreated);
          hls.off(HlsEvents.BUFFER_APPENDING, onBufferAppending);
          hls.off(HlsEvents.BUFFER_APPENDED, onBufferAppended);
          hls.off(HlsEvents.ERROR, onError);
        } catch {}
      };
    }

    // Poll video state & sourceBuffers every second for 15s
    let elapsed = 0;
    pollTimerRef.current = setInterval(() => {
      elapsed++;
      if (elapsed > 15) return;
      setRemainingSeconds(15 - elapsed);

      const v = videoRef.current;
      const h = hlsInstanceRef.current;

      const decodedBytes = v && 'webkitAudioDecodedByteCount' in v ? (v as any).webkitAudioDecodedByteCount : 'não suportado';
      
      // Safely inspect sourceBuffers without crashing if MediaSource/sourceBuffers is unavailable or cross-origin
      let sourceBufferMimeTypes: string[] = [];
      try {
        const ms = h?.mediaSource || v?.srcObject;
        if (ms && ms.sourceBuffers) {
          sourceBufferMimeTypes = Array.from(ms.sourceBuffers).map((sb: any) => sb.mode + ' (' + sb.buffered + ')');
        }
      } catch {}

      const pollSnapshot = {
        elapsed,
        currentTime: v ? Number(v.currentTime.toFixed(2)) : 0,
        readyState: v ? v.readyState : 0,
        networkState: v ? v.networkState : 0,
        paused: v ? v.paused : true,
        muted: v ? v.muted : false,
        volume: v ? v.volume : 1,
        error: v?.error ? { code: v.error.code, message: v.error.message } : null,
        webkitAudioDecodedByteCount: decodedBytes,
        audioTracksCount: h?.audioTracks?.length ?? 0,
        currentAudioTrackIndex: h?.audioTrack ?? -1,
        sourceBufferMimeTypes,
      };

      pollSnapshotsRef.current.push(pollSnapshot);
      addLog('poll', `[Poll ${elapsed}s] Time=${pollSnapshot.currentTime}s, ReadyState=${pollSnapshot.readyState}, Paused=${pollSnapshot.paused}, Muted=${pollSnapshot.muted}, DecodedBytes=${decodedBytes}`, pollSnapshot);
    }, 1000);

    timerRef.current = setInterval(() => {
      setRemainingSeconds((prev) => {
        if (prev <= 1) {
          stopDiagnostic();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      if (hlsCleanupListenersRef.current) {
        try {
          hlsCleanupListenersRef.current();
        } catch {}
      }
    };
  }, []);

  const generateReportText = () => {
    const v = videoRef.current;
    const h = hlsInstanceRef.current;

    // 1. Browser Info
    const navInfo = typeof navigator !== 'undefined' ? {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      language: navigator.language,
      vendor: navigator.vendor,
    } : {};

    // 2. Media Element Info
    const mediaInfo = v ? {
      currentSrc: sanitizeUrlForDiag(v.currentSrc),
      duration: v.duration,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      paused: v.paused,
      muted: v.muted,
      volume: v.volume,
      readyState: v.readyState,
      networkState: v.networkState,
      webkitAudioDecodedByteCount: 'webkitAudioDecodedByteCount' in v ? (v as any).webkitAudioDecodedByteCount : 'não suportado',
      error: v.error ? { code: v.error.code, message: v.error.message } : null,
    } : 'Elemento de vídeo não montado';

    // 3. Manifesto & Audio Groups
    const manifestSummary = manifestDataRef.current ? {
      levels: manifestDataRef.current.levels?.length,
      audioGroups: manifestDataRef.current.audioTracks?.map((t: any) => ({
        groupId: t.audioGroupId || t.groupId,
        name: t.name,
        url: sanitizeUrlForDiag(t.url),
      })),
    } : 'Manifesto HLS não analisado ainda';

    // 4. Detected Audio Tracks
    const audioTracksList = h?.audioTracks?.map((t: any, idx: number) => ({
      index: idx,
      id: t.id,
      name: t.name,
      type: t.type,
      audioGroupId: t.audioGroupId || t.groupId,
      codec: t.audioCodec || t.codec,
      url: sanitizeUrlForDiag(t.url),
      default: t.default,
    })) || [];

    // 5. Fragments hex & formats
    const fragsSummary = fragInspectionsRef.current;

    // 6. Automatic Technical Conclusion
    let conclusion = 'Dados insuficientes para conclusão.';
    const hasFrags = fragsSummary.length > 0;
    const hasAudioTrack = audioTracksList.length > 0;
    const hasError = capturedEventsRef.current.some(l => l.category === 'error');
    const hasAppend = capturedEventsRef.current.some(l => l.message.includes('BUFFER_APPENDED') || l.message.includes('BUFFER_APPENDING'));
    const decodedBytesVal = v && 'webkitAudioDecodedByteCount' in v ? (v as any).webkitAudioDecodedByteCount : null;

    if (!hasFrags && !hasAudioTrack) {
      conclusion = 'Áudio não carregado (Nenhum fragmento ou faixa de áudio detectada no período).';
    } else if (hasFrags && !hasAppend && !hasError) {
      conclusion = 'Áudio carregado, mas não processado (Fragmentos baixados mas sem append registrado no buffer).';
    } else if (hasAppend && (decodedBytesVal === null || decodedBytesVal === 0 || decodedBytesVal === 'não suportado')) {
      conclusion = 'Áudio processado (append realizado), mas sem evidência clara de decodificação (decoded byte count zero ou não suportado pelo navegador).';
    } else if (typeof decodedBytesVal === 'number' && decodedBytesVal > 0) {
      conclusion = 'Áudio decodificado com sucesso (bytes decodificados > 0), verificar se o volume ou estado de mute do dispositivo impede saída audível.';
    } else if (hasError) {
      conclusion = 'Erros detectados durante o carregamento ou parsing de áudio. Verifique os logs de erro HLS.';
    }

    const reportObj = {
      title: 'HIKARI PLAYER — RELATÓRIO DE DIAGNÓSTICO DE ÁUDIO',
      timestamp: new Date().toISOString(),
      '1_browser': navInfo,
      '2_mediaElement': mediaInfo,
      '3_manifestSummary': manifestSummary,
      '4_audioTracksDetected': audioTracksList,
      '5_hlsEventsChronological': capturedEventsRef.current,
      '6_fragmentHexInspections': fragsSummary,
      '7_pollSnapshots': pollSnapshotsRef.current,
      '8_automaticTechnicalConclusion': conclusion,
    };

    return JSON.stringify(reportObj, null, 2);
  };

  const copyReport = async () => {
    const text = generateReportText();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } catch {
      // Fallback
      const textArea = document.createElement('textarea');
      textArea.value = text;
      document.body.appendChild(textArea);
      textArea.select();
      try {
        document.execCommand('copy');
        setCopied(true);
        setTimeout(() => setCopied(false), 3000);
      } catch {}
      document.body.removeChild(textArea);
    }
  };

  const isEnabledByUrlOrStorage = (() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    return params.get('audio_diag') === '1' || localStorage.getItem('hikari_audio_diag') === 'true';
  })();

  // Enable diagnostic mode automatically if ?audio_diag=1 is present
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('audio_diag') === '1') {
        localStorage.setItem('hikari_audio_diag', 'true');
        setIsOpen(true);
      }
    }
  }, []);

  if (!isEnabledByUrlOrStorage && !isOpen) {
    return (
      <div className="fixed bottom-3 right-3 z-40">
        <button
          type="button"
          onClick={() => {
            localStorage.setItem('hikari_audio_diag', 'true');
            setIsOpen(true);
          }}
          className="px-3 py-1.5 rounded-lg bg-purple-900/80 hover:bg-purple-800 text-purple-200 text-xs font-medium border border-purple-500/40 shadow-lg backdrop-blur-md transition-colors flex items-center gap-1.5 cursor-pointer"
        >
          <Activity className="w-3.5 h-3.5 text-purple-400" />
          <span>Ativar Diag Áudio</span>
        </button>
      </div>
    );
  }

  return (
    <div className="w-full bg-[#11151E]/95 border border-purple-500/30 rounded-xl p-3 sm:p-4 text-left shadow-2xl backdrop-blur-md my-3 z-30">
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/10">
        <div className="flex items-center gap-2">
          <Activity className="w-4 h-4 text-purple-400 animate-pulse" />
          <h3 className="text-xs sm:text-sm font-semibold text-white">
            Diagnóstico de Áudio Hikari Player (Android / Mobile)
          </h3>
          {isRunning && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-500/20 text-purple-300 text-[11px] font-mono border border-purple-500/40">
              <span className="w-2 h-2 rounded-full bg-purple-400 animate-ping" />
              Coletando ({remainingSeconds}s)
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setIsOpen(!isOpen)}
            className="p-1 text-slate-400 hover:text-white rounded-md hover:bg-white/5 transition-colors"
            aria-label={isOpen ? 'Recolher painel' : 'Expandir painel'}
          >
            {isOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {!isRunning ? (
              <button
                type="button"
                onClick={startDiagnostic}
                className="px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 active:scale-95 text-white text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shadow-md"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Iniciar diagnóstico (15s)</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={stopDiagnostic}
                className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 active:scale-95 text-white text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shadow-md"
              >
                <span>Parar diagnóstico</span>
              </button>
            )}

            <button
              type="button"
              onClick={copyReport}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-white/10 transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              {copied ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Relatório Copiado!' : 'Copiar relatório'}</span>
            </button>

            <button
              type="button"
              onClick={clearLogs}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium border border-white/10 transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Limpar</span>
            </button>

            <button
              type="button"
              onClick={() => {
                localStorage.removeItem('hikari_audio_diag');
                setIsOpen(false);
              }}
              className="ml-auto text-[11px] text-slate-500 hover:text-slate-300 underline"
            >
              Ocultar painel
            </button>
          </div>

          <div className="bg-black/60 border border-white/10 rounded-lg p-3 font-mono text-[11px] text-slate-300 h-56 overflow-y-auto space-y-1 select-text">
            {logs.length === 0 ? (
              <div className="text-slate-500 italic text-center py-12">
                Nenhum evento registrado ainda. Clique em "Iniciar diagnóstico" e reproduza o episódio.
              </div>
            ) : (
              logs.map((log, idx) => (
                <div key={idx} className="leading-relaxed border-b border-white/5 pb-1">
                  <span className="text-purple-400">[{log.timestamp}]</span>{' '}
                  <span className="text-slate-400 font-semibold uppercase">[{log.category}]</span>{' '}
                  <span className={log.category === 'error' ? 'text-rose-400 font-bold' : log.category === 'frag' ? 'text-cyan-300' : 'text-slate-200'}>
                    {log.message}
                  </span>
                </div>
              ))
            )}
          </div>

          <div className="text-[11px] text-slate-400 flex items-center justify-between">
            <span>Dica: Abra no Android, inicie a reprodução, clique em "Iniciar diagnóstico" e aguarde 15s.</span>
            <span>Logs capturados: {logs.length}</span>
          </div>
        </div>
      )}
    </div>
  );
}

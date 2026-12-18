import { useState, useEffect, useRef, useCallback } from 'react';
import { Activity, Copy, Trash2, CheckCircle2, ChevronDown, ChevronUp, Play } from 'lucide-react';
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
  const manifestTextContentRef = useRef<string | null>(null);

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
    manifestTextContentRef.current = null;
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
    addLog('conclusion', 'Auditoria definitiva HLS encerrada (15s).');
  }, [addLog]);

  const startDiagnostic = () => {
    clearLogs();
    setIsRunning(true);
    setRemainingSeconds(15);
    addLog('conclusion', 'Iniciando auditoria passiva HLS.js (manifesto, áudio, XHR, rede)...');

    const hls = hlsInstanceRef.current;
    const video = videoRef.current;

    if (!hls) {
      addLog('error', 'Aviso: Instância HLS.js ainda não ativa. Aguardando inicialização.');
    }

    if (hls && typeof hls.on === 'function') {
      const HlsEvents = hls.constructor?.Events || {};

      const onManifestLoading = (_event: string, data: any) => {
        addLog('event', `MANIFEST_LOADING: URL=${sanitizeUrlForDiag(data?.url)}`);
      };

      const onManifestLoaded = (_event: string, data: any) => {
        const netDetails = data?.networkDetails;
        const responseText = data?.stats?.loading ? '' : (netDetails?.responseText || data?.text || '');
        if (responseText && responseText.includes('#EXTM3U')) {
          manifestTextContentRef.current = responseText;
        }
        addLog('manifest', `MANIFEST_LOADED: Status=${netDetails?.status || 200} ${netDetails?.statusText || 'OK'}, URL=${sanitizeUrlForDiag(data?.url)}`, {
          status: netDetails?.status,
          responseURL: sanitizeUrlForDiag(netDetails?.responseURL || data?.url),
          textSample: responseText ? responseText.slice(0, 300) : 'N/A',
        });
      };

      const onManifestParsed = (_event: string, data: any) => {
        manifestDataRef.current = data;
        const tracks = hls.audioTracks?.map((t: any, i: number) => ({
          id: t.id ?? i,
          name: t.name,
          groupId: t.audioGroupId || t.groupId || 'default',
          codec: t.audioCodec || t.codec,
          url: sanitizeUrlForDiag(t.url),
        })) || [];
        addLog('manifest', `MANIFEST_PARSED: Níveis=${data?.levels?.length}, Faixas de Áudio Detectadas=${tracks.length}`, {
          audioTracks: tracks,
          selectedAudioTrack: hls.audioTrack,
        });
      };

      const onAudioTrackLoading = (_event: string, data: any) => {
        addLog('event', `AUDIO_TRACK_LOADING: ID=${data?.id}, URL=${sanitizeUrlForDiag(data?.url)}`);
      };

      const onAudioTrackLoaded = (_event: string, data: any) => {
        const net = data?.networkDetails;
        addLog('event', `AUDIO_TRACK_LOADED: ID=${data?.id}, Status=${net?.status || 200}, URL=${sanitizeUrlForDiag(net?.responseURL || data?.url)}`, {
          status: net?.status,
          statusText: net?.statusText,
          readyState: net?.readyState,
        });
      };

      const onAudioTracksUpdated = (_event: string, data: any) => {
        const tracks = hls.audioTracks?.map((t: any, i: number) => ({
          id: t.id ?? i,
          name: t.name,
          groupId: t.audioGroupId || t.groupId,
          codec: t.audioCodec,
          url: sanitizeUrlForDiag(t.url),
        })) || [];
        addLog('event', `AUDIO_TRACKS_UPDATED: Total=${tracks.length}`, { tracks });
      };

      const onAudioTrackSwitched = (_event: string, data: any) => {
        addLog('event', `AUDIO_TRACK_SWITCHED: ID/Index=${data?.id ?? data?.index}, Ativa=${hls.audioTrack}`);
      };

      const onLevelLoaded = (_event: string, data: any) => {
        const net = data?.networkDetails;
        addLog('event', `LEVEL_LOADED: Nível=${data?.level}, Duração=${data?.details?.totalduration}s, Status=${net?.status || 200}`);
      };

      const onFragLoading = (_event: string, data: any) => {
        addLog('event', `FRAG_LOADING [${data?.frag?.type}]: SN=${data?.frag?.sn}, URL=${sanitizeUrlForDiag(data?.frag?.url)}`);
      };

      const onFragLoaded = (_event: string, data: any) => {
        const net = data?.networkDetails;
        const payload = data?.payload;
        const probe = probePayloadHex(payload);
        const fragInfo = {
          type: data?.frag?.type,
          sn: data?.frag?.sn,
          duration: data?.frag?.duration,
          status: net?.status,
          responseURL: sanitizeUrlForDiag(net?.responseURL),
          sizeBytes: probe.size,
          hex32: probe.hex,
          format: probe.format,
        };
        fragInspectionsRef.current.push(fragInfo);
        addLog('frag', `FRAG_LOADED [${data?.frag?.type} SN=${data?.frag?.sn}]: Status=${net?.status || 200}, Tamanho=${probe.size}B, Formato=${probe.format} | Hex: [${probe.hex}]`, fragInfo);
      };

      const onError = (_event: string, data: any) => {
        const net = data?.networkDetails;
        addLog('error', `HLS ERROR: Tipo=${data?.type}, Detalhes=${data?.details}, Fatal=${data?.fatal}`, {
          url: sanitizeUrlForDiag(data?.url || data?.frag?.url),
          status: net?.status ?? data?.response?.code ?? null,
          statusText: net?.statusText ?? null,
          readyState: net?.readyState ?? null,
          responseType: net?.responseType ?? null,
          reason: data?.reason,
          errorMsg: data?.error?.message,
        });
      };

      hls.on(HlsEvents.MANIFEST_LOADING, onManifestLoading);
      hls.on(HlsEvents.MANIFEST_LOADED, onManifestLoaded);
      hls.on(HlsEvents.MANIFEST_PARSED, onManifestParsed);
      hls.on(HlsEvents.AUDIO_TRACK_LOADING, onAudioTrackLoading);
      hls.on(HlsEvents.AUDIO_TRACK_LOADED, onAudioTrackLoaded);
      hls.on(HlsEvents.AUDIO_TRACKS_UPDATED, onAudioTracksUpdated);
      hls.on(HlsEvents.AUDIO_TRACK_SWITCHED, onAudioTrackSwitched);
      hls.on(HlsEvents.LEVEL_LOADED, onLevelLoaded);
      hls.on(HlsEvents.FRAG_LOADING, onFragLoading);
      hls.on(HlsEvents.FRAG_LOADED, onFragLoaded);
      hls.on(HlsEvents.ERROR, onError);

      hlsCleanupListenersRef.current = () => {
        try {
          hls.off(HlsEvents.MANIFEST_LOADING, onManifestLoading);
          hls.off(HlsEvents.MANIFEST_LOADED, onManifestLoaded);
          hls.off(HlsEvents.MANIFEST_PARSED, onManifestParsed);
          hls.off(HlsEvents.AUDIO_TRACK_LOADING, onAudioTrackLoading);
          hls.off(HlsEvents.AUDIO_TRACK_LOADED, onAudioTrackLoaded);
          hls.off(HlsEvents.AUDIO_TRACKS_UPDATED, onAudioTracksUpdated);
          hls.off(HlsEvents.AUDIO_TRACK_SWITCHED, onAudioTrackSwitched);
          hls.off(HlsEvents.LEVEL_LOADED, onLevelLoaded);
          hls.off(HlsEvents.FRAG_LOADING, onFragLoading);
          hls.off(HlsEvents.FRAG_LOADED, onFragLoaded);
          hls.off(HlsEvents.ERROR, onError);
        } catch {}
      };
    }

    let elapsed = 0;
    pollTimerRef.current = setInterval(() => {
      elapsed++;
      if (elapsed > 15) return;
      setRemainingSeconds(15 - elapsed);

      const v = videoRef.current;
      const h = hlsInstanceRef.current;

      const decodedBytes = v && 'webkitAudioDecodedByteCount' in v ? (v as any).webkitAudioDecodedByteCount : 'não suportado';
      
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
      };

      pollSnapshotsRef.current.push(pollSnapshot);
      addLog('poll', `[Poll ${elapsed}s] Time=${pollSnapshot.currentTime}s, AudioTracks=${pollSnapshot.audioTracksCount}, ActiveTrack=${pollSnapshot.currentAudioTrackIndex}, DecodedBytes=${decodedBytes}`, pollSnapshot);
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

    const navInfo = typeof navigator !== 'undefined' ? {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
    } : {};

    const mediaInfo = v ? {
      currentSrc: sanitizeUrlForDiag(v.currentSrc),
      duration: v.duration,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
      paused: v.paused,
      muted: v.muted,
      readyState: v.readyState,
      networkState: v.networkState,
      webkitAudioDecodedByteCount: 'webkitAudioDecodedByteCount' in v ? (v as any).webkitAudioDecodedByteCount : 'não suportado',
      error: v.error ? { code: v.error.code, message: v.error.message } : null,
    } : 'Vídeo não montado';

    const audioTracksList = h?.audioTracks?.map((t: any, idx: number) => ({
      index: idx,
      id: t.id,
      name: t.name,
      type: t.type,
      audioGroupId: t.audioGroupId || t.groupId,
      codec: t.audioCodec || t.codec,
      url: sanitizeUrlForDiag(t.url),
    })) || [];

    const phase0Audit = typeof window !== 'undefined' ? (window as any).__hikariPhase0Audit : null;
    const reportObj = {
      title: 'HIKARI PLAYER — AUDITORIA DEFINITIVA DO MANIFESTO E HLS',
      timestamp: new Date().toISOString(),
      '1_browser': navInfo,
      '2_mediaElement': mediaInfo,
      '3_masterManifestContent': phase0Audit?.masterContent || manifestTextContentRef.current || 'Não capturado',
      '3b_masterPlaylistUrl': phase0Audit?.masterPlaylistUrl || 'Não capturado',
      '4_audioTracksDetected': audioTracksList,
      '5_hlsEventsChronological': phase0Audit?.events?.length > 0 ? phase0Audit.events : capturedEventsRef.current,
      '6_fragmentHexInspections': fragInspectionsRef.current,
      '7_pollSnapshots': pollSnapshotsRef.current,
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
          <span>Ativar Auditoria HLS</span>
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
            Auditoria Definitiva do Manifesto e HLS (Hikari Player)
          </h3>
          {isRunning && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-500/20 text-purple-300 text-[11px] font-mono border border-purple-500/40">
              <span className="w-2 h-2 rounded-full bg-purple-400 animate-ping" />
              Auditoria ({remainingSeconds}s)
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
                <span>Iniciar auditoria (15s)</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={stopDiagnostic}
                className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 active:scale-95 text-white text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shadow-md"
              >
                <span>Parar auditoria</span>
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
                Nenhum evento registrado. Clique em "Iniciar auditoria" e reproduza o episódio Latencywriter.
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
            <span>Auditoria passiva HLS (15s) com inspeção de manifesto, XHR e áudio.</span>
            <span>Total de registros: {logs.length}</span>
          </div>
        </div>
      )}
    </div>
  );
}

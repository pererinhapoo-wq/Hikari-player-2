import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  FileText,
  Globe,
  Loader2,
  Pencil,
  RefreshCw,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  MAX_SUBTITLE_UPLOAD_BYTES,
  normalizeBcp47Lang,
  sanitizeSubtitleLabel,
  SUGGESTED_SUBTITLE_LANGUAGES,
} from '@/lib/subtitles';
import type { AdminSubtitleTrack } from '@/lib/types';

export interface StagedSubtitleItem {
  tempId: string;
  lang: string;
  label: string;
  sourceType: 'upload' | 'external_url';
  file?: File;
  externalUrl?: string;
  sizeBytes: number;
  cueCount: number;
  encoding: string;
  isDefault: boolean;
}

interface AdminSubtitlesSectionProps {
  episodeId: string | null;
  reservedEpisodeId: string | null;
  reservationToken: string | null;
  databaseConfigured: boolean;
  stagedSubtitles: StagedSubtitleItem[];
  onStagedSubtitlesChange: (items: StagedSubtitleItem[]) => void;
  onEnsureReservation: () => Promise<{ episodeId: string; reservationToken: string } | null>;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export async function commitStagedSubtitles(
  episodeId: string,
  staged: StagedSubtitleItem[]
): Promise<{ ok: true } | { ok: false; error: string }> {
  for (const item of staged) {
    try {
      if (item.sourceType === 'upload' && item.file) {
        const body = new FormData();
        body.append('file', item.file, item.file.name);
        body.append('episodeId', episodeId);
        body.append('lang', item.lang);
        body.append('label', item.label);
        body.append('isDefault', String(item.isDefault));

        const res = await fetch('/api/admin/subtitles', {
          method: 'POST',
          body,
        });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (!res.ok || !data?.ok) {
          return {
            ok: false,
            error: data?.error || `Falha ao salvar legenda "${item.label}" (HTTP ${res.status}).`,
          };
        }
      } else if (item.sourceType === 'external_url' && item.externalUrl) {
        const res = await fetch('/api/admin/subtitles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'create_url',
            episodeId,
            url: item.externalUrl,
            lang: item.lang,
            label: item.label,
            isDefault: item.isDefault,
          }),
        });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (!res.ok || !data?.ok) {
          return {
            ok: false,
            error: data?.error || `Falha ao salvar legenda externa "${item.label}" (HTTP ${res.status}).`,
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : `Erro ao salvar legenda "${item.label}".`,
      };
    }
  }
  return { ok: true };
}

export function AdminSubtitlesSection({
  episodeId,
  reservedEpisodeId,
  reservationToken,
  databaseConfigured,
  stagedSubtitles,
  onStagedSubtitlesChange,
  onEnsureReservation,
}: AdminSubtitlesSectionProps) {
  const [savedTracks, setSavedTracks] = useState<AdminSubtitleTrack[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [mode, setMode] = useState<'upload' | 'external_url'>('upload');
  const [langPreset, setLangPreset] = useState<string>('pt-BR');
  const [customLang, setCustomLang] = useState<string>('');
  const [label, setLabel] = useState<string>('Português (Brasil)');
  const [isDefault, setIsDefault] = useState<boolean>(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [externalUrl, setExternalUrl] = useState<string>('');

  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [editingMetaId, setEditingMetaId] = useState<string | null>(null);
  const [editLang, setEditLang] = useState('');
  const [editLabel, setEditLabel] = useState('');
  const [editDefault, setEditDefault] = useState(false);

  const effectiveLang = langPreset === 'custom' ? customLang.trim() : langPreset;

  const fetchSavedTracks = useCallback(async (targetEpisodeId: string) => {
    if (!databaseConfigured) {
      setSavedTracks([]);
      return;
    }
    setLoadingList(true);
    try {
      const res = await fetch('/api/admin/subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list', episodeId: targetEpisodeId }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        subtitles?: AdminSubtitleTrack[];
      } | null;
      if (res.ok && data?.ok && Array.isArray(data.subtitles)) {
        setSavedTracks(data.subtitles);
      }
    } catch {
      // mantém estado atual silenciosamente
    } finally {
      setLoadingList(false);
    }
  }, [databaseConfigured]);

  useEffect(() => {
    setErrorMsg(null);
    setNoticeMsg(null);
    setReplacingId(null);
    setEditingMetaId(null);
    if (episodeId) {
      void fetchSavedTracks(episodeId);
    } else {
      setSavedTracks([]);
    }
  }, [episodeId, fetchSavedTracks]);

  const handleLangPresetChange = (next: string) => {
    setLangPreset(next);
    if (next !== 'custom') {
      const match = SUGGESTED_SUBTITLE_LANGUAGES.find((item) => item.lang === next);
      if (match) setLabel(match.label);
    }
  };

  const resetAdder = () => {
    setSelectedFile(null);
    setExternalUrl('');
    setIsDefault(false);
    setReplacingId(null);
  };

  const handleAddOrReplace = async () => {
    setErrorMsg(null);
    setNoticeMsg(null);

    const normalizedLang = normalizeBcp47Lang(effectiveLang);
    if (!normalizedLang) {
      setErrorMsg('Informe um código de idioma BCP-47 válido (ex.: pt-BR, en, es, ja).');
      return;
    }
    const cleanLabel = sanitizeSubtitleLabel(label, normalizedLang);
    if (!cleanLabel) {
      setErrorMsg('Informe um rótulo válido para exibir ao espectador.');
      return;
    }

    if (mode === 'upload') {
      if (!selectedFile) {
        setErrorMsg('Selecione um arquivo .srt antes de adicionar.');
        return;
      }
      if (!selectedFile.name.toLowerCase().endsWith('.srt')) {
        setErrorMsg('Envie exclusivamente um arquivo com extensão .srt.');
        return;
      }
      if (selectedFile.size > MAX_SUBTITLE_UPLOAD_BYTES) {
        setErrorMsg('O arquivo .srt excede o limite máximo de 512 KB.');
        return;
      }
    } else {
      const trimmedUrl = externalUrl.trim();
      if (!trimmedUrl) {
        setErrorMsg('Informe a URL HTTPS do arquivo .srt.');
        return;
      }
      if (!/^https:\/\//i.test(trimmedUrl)) {
        setErrorMsg('Apenas URLs HTTPS são permitidas para legendas externas.');
        return;
      }
    }

    setBusy(true);
    try {
      // Caso 1: episódio existente -> persiste ou substitui imediatamente no Neon
      if (episodeId) {
        if (mode === 'upload' && selectedFile) {
          const body = new FormData();
          body.append('file', selectedFile, selectedFile.name);
          body.append('episodeId', episodeId);
          if (replacingId) body.append('subtitleId', replacingId);
          body.append('lang', normalizedLang);
          body.append('label', cleanLabel);
          body.append('isDefault', String(isDefault));

          const res = await fetch('/api/admin/subtitles', { method: 'POST', body });
          const data = (await res.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
            cueCount?: number;
            encoding?: string;
          } | null;
          if (!res.ok || !data?.ok) {
            setErrorMsg(data?.error || `Falha ao enviar legenda (HTTP ${res.status}).`);
            return;
          }
          setNoticeMsg(
            replacingId
              ? `Legenda substituída com sucesso (${data.cueCount ?? 0} trechos, ${data.encoding ?? 'utf-8'}).`
              : `Legenda adicionada com sucesso (${data.cueCount ?? 0} trechos, ${data.encoding ?? 'utf-8'}).`
          );
        } else {
          const res = await fetch('/api/admin/subtitles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'create_url',
              episodeId,
              ...(replacingId ? { subtitleId: replacingId } : {}),
              url: externalUrl.trim(),
              lang: normalizedLang,
              label: cleanLabel,
              isDefault,
            }),
          });
          const data = (await res.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
            cueCount?: number;
            encoding?: string;
          } | null;
          if (!res.ok || !data?.ok) {
            setErrorMsg(data?.error || `Falha ao importar legenda externa (HTTP ${res.status}).`);
            return;
          }
          setNoticeMsg(
            replacingId
              ? `Legenda substituída via URL HTTPS (${data.cueCount ?? 0} trechos).`
              : `Legenda importada e salva no banco (${data.cueCount ?? 0} trechos).`
          );
        }
        resetAdder();
        await fetchSavedTracks(episodeId);
        return;
      }

      // Caso 2: episódio novo -> reserva ID existente e valida no servidor em modo stageOnly (sem criar órfãos!)
      let activeEpId = reservedEpisodeId;
      let activeToken = reservationToken;
      if (!activeEpId || !activeToken) {
        const reserved = await onEnsureReservation();
        if (!reserved) {
          setErrorMsg('Não foi possível reservar um ID para o episódio antes de validar a legenda.');
          return;
        }
        activeEpId = reserved.episodeId;
        activeToken = reserved.reservationToken;
      }

      if (mode === 'upload' && selectedFile) {
        const body = new FormData();
        body.append('file', selectedFile, selectedFile.name);
        body.append('stageOnly', 'true');
        body.append('episodeId', activeEpId);
        body.append('reservationToken', activeToken);
        body.append('lang', normalizedLang);
        body.append('label', cleanLabel);
        body.append('isDefault', String(isDefault));

        const res = await fetch('/api/admin/subtitles', { method: 'POST', body });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
          staged?: { sizeBytes: number; cueCount: number; encoding: string };
        } | null;
        if (!res.ok || !data?.ok || !data.staged) {
          setErrorMsg(data?.error || `Arquivo .srt inválido (HTTP ${res.status}).`);
          return;
        }

        const baseList = isDefault
          ? stagedSubtitles.map((item) => ({ ...item, isDefault: false }))
          : [...stagedSubtitles];
        baseList.push({
          tempId: `staged_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          lang: normalizedLang,
          label: cleanLabel,
          sourceType: 'upload',
          file: selectedFile,
          sizeBytes: data.staged.sizeBytes,
          cueCount: data.staged.cueCount,
          encoding: data.staged.encoding,
          isDefault,
        });
        onStagedSubtitlesChange(baseList);
        setNoticeMsg(
          `Legenda validada (${data.staged.cueCount} trechos, ${data.staged.encoding}). Será salva ao cadastrar o episódio.`
        );
      } else {
        const res = await fetch('/api/admin/subtitles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'stage_url',
            episodeId: activeEpId,
            reservationToken: activeToken,
            url: externalUrl.trim(),
            lang: normalizedLang,
            label: cleanLabel,
            isDefault,
          }),
        });
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
          staged?: { externalUrl: string; sizeBytes: number; cueCount: number; encoding: string };
        } | null;
        if (!res.ok || !data?.ok || !data.staged) {
          setErrorMsg(data?.error || `URL externa inválida (HTTP ${res.status}).`);
          return;
        }

        const baseList = isDefault
          ? stagedSubtitles.map((item) => ({ ...item, isDefault: false }))
          : [...stagedSubtitles];
        baseList.push({
          tempId: `staged_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          lang: normalizedLang,
          label: cleanLabel,
          sourceType: 'external_url',
          externalUrl: data.staged.externalUrl,
          sizeBytes: data.staged.sizeBytes,
          cueCount: data.staged.cueCount,
          encoding: data.staged.encoding,
          isDefault,
        });
        onStagedSubtitlesChange(baseList);
        setNoticeMsg(
          `URL validada (${data.staged.cueCount} trechos). Será importada e salva ao cadastrar o episódio.`
        );
      }
      resetAdder();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao processar legenda.');
    } finally {
      setBusy(false);
    }
  };

  const handleSetDefaultSaved = async (trackId: string) => {
    if (!episodeId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'update', subtitleId: trackId, isDefault: true }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        setErrorMsg(data?.error || 'Não foi possível definir a legenda padrão.');
        return;
      }
      await fetchSavedTracks(episodeId);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSaved = async (trackId: string) => {
    if (!episodeId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', subtitleId: trackId }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        setErrorMsg(data?.error || 'Não foi possível remover a legenda.');
        return;
      }
      if (replacingId === trackId) setReplacingId(null);
      await fetchSavedTracks(episodeId);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMetaEdit = async (trackId: string) => {
    if (!episodeId) return;
    const normalizedLang = normalizeBcp47Lang(editLang);
    if (!normalizedLang) {
      setErrorMsg('Código de idioma BCP-47 inválido.');
      return;
    }
    const cleanLabel = sanitizeSubtitleLabel(editLabel, normalizedLang);
    if (!cleanLabel) {
      setErrorMsg('Rótulo inválido.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/subtitles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update',
          subtitleId: trackId,
          lang: normalizedLang,
          label: cleanLabel,
          isDefault: editDefault,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || !data?.ok) {
        setErrorMsg(data?.error || 'Falha ao atualizar legenda.');
        return;
      }
      setEditingMetaId(null);
      await fetchSavedTracks(episodeId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pt-5 border-t border-white/[0.08] space-y-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Legendas (SRT)
          </h2>
          <span className="text-[11px] text-slate-500">(opcional)</span>
        </div>
        {(loadingList || busy) && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />}
      </div>

      {/* Lista de legendas salvas (episódio existente) */}
      {episodeId && savedTracks.length > 0 && (
        <div className="space-y-2">
          {savedTracks.map((track) => (
            <div
              key={track.id}
              className="rounded-lg border border-white/10 bg-[#11151E]/80 p-3 space-y-2"
            >
              {editingMetaId === track.id ? (
                <div className="space-y-2">
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                    <input
                      type="text"
                      value={editLang}
                      onChange={(e) => setEditLang(e.target.value)}
                      placeholder="pt-BR"
                      className="sm:col-span-3 h-9 px-2.5 rounded-md bg-[#0B0E14] border border-white/15 text-xs font-mono text-white"
                    />
                    <input
                      type="text"
                      value={editLabel}
                      onChange={(e) => setEditLabel(e.target.value)}
                      placeholder="Português (Brasil)"
                      className="sm:col-span-6 h-9 px-2.5 rounded-md bg-[#0B0E14] border border-white/15 text-xs text-white"
                    />
                    <label className="sm:col-span-3 flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editDefault}
                        onChange={(e) => setEditDefault(e.target.checked)}
                        className="accent-rose-500"
                      />
                      Padrão
                    </label>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingMetaId(null)}
                      className="px-2.5 py-1 rounded-md text-xs text-slate-400 hover:text-white cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveMetaEdit(track.id)}
                      disabled={busy}
                      className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-xs text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3 h-3" />
                      Salvar
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-medium text-white">{track.label}</span>
                      <span className="px-1.5 py-0.5 rounded bg-white/[0.06] font-mono text-[10px] text-slate-300">
                        {track.lang}
                      </span>
                      <span className="text-[10px] text-slate-400">
                        {formatBytes(track.sizeBytes)} ·{' '}
                        {track.sourceType === 'upload' ? 'Upload SRT' : 'URL importada'}
                      </span>
                      {track.isDefault && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-medium">
                          Padrão
                        </span>
                      )}
                    </div>
                    {track.externalUrl && (
                      <p className="text-[10px] font-mono text-slate-500 truncate max-w-md">
                        Origem: {track.externalUrl}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!track.isDefault && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleSetDefaultSaved(track.id)}
                        title="Definir como padrão"
                        className="p-1.5 rounded-md text-slate-400 hover:text-amber-300 hover:bg-white/[0.06] cursor-pointer"
                      >
                        <Star className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setEditingMetaId(track.id);
                        setEditLang(track.lang);
                        setEditLabel(track.label);
                        setEditDefault(track.isDefault);
                      }}
                      title="Editar idioma/rótulo"
                      className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setReplacingId(track.id);
                        const preset = SUGGESTED_SUBTITLE_LANGUAGES.find(
                          (item) => item.lang.toLowerCase() === track.lang.toLowerCase()
                        );
                        if (preset) {
                          setLangPreset(preset.lang);
                          setCustomLang('');
                        } else {
                          setLangPreset('custom');
                          setCustomLang(track.lang);
                        }
                        setLabel(track.label);
                        setIsDefault(track.isDefault);
                        setMode('upload');
                      }}
                      title="Substituir arquivo ou URL"
                      className="p-1.5 rounded-md text-slate-400 hover:text-sky-300 hover:bg-white/[0.06] cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteSaved(track.id)}
                      title="Remover legenda"
                      className="p-1.5 rounded-md text-slate-400 hover:text-rose-400 hover:bg-white/[0.06] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Lista de legendas pendentes (episódio novo — zero registros órfãos antes de salvar) */}
      {!episodeId && stagedSubtitles.length > 0 && (
        <div className="space-y-2">
          {stagedSubtitles.map((item) => (
            <div
              key={item.tempId}
              className="rounded-lg border border-amber-500/25 bg-amber-950/15 p-3 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium text-white">{item.label}</span>
                  <span className="px-1.5 py-0.5 rounded bg-white/[0.06] font-mono text-[10px] text-slate-300">
                    {item.lang}
                  </span>
                  <span className="text-[10px] text-amber-300/90">
                    {item.cueCount} trechos · {formatBytes(item.sizeBytes)} · pronta para salvar
                  </span>
                  {item.isDefault && (
                    <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-medium">
                      Padrão
                    </span>
                  )}
                </div>
                {item.externalUrl && (
                  <p className="text-[10px] font-mono text-slate-400 truncate max-w-md">
                    Origem: {item.externalUrl}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {!item.isDefault && (
                  <button
                    type="button"
                    onClick={() =>
                      onStagedSubtitlesChange(
                        stagedSubtitles.map((s) => ({ ...s, isDefault: s.tempId === item.tempId }))
                      )
                    }
                    title="Definir como padrão"
                    className="p-1.5 rounded-md text-slate-400 hover:text-amber-300 cursor-pointer"
                  >
                    <Star className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    onStagedSubtitlesChange(stagedSubtitles.filter((s) => s.tempId !== item.tempId))
                  }
                  title="Remover"
                  className="p-1.5 rounded-md text-slate-400 hover:text-rose-400 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Formulário para adicionar/substituir */}
      <div className="rounded-xl border border-white/10 bg-[#11151E]/60 p-3.5 space-y-3">
        {replacingId && (
          <div className="flex items-center justify-between text-[11px] text-sky-300">
            <span>Substituindo legenda selecionada</span>
            <button
              type="button"
              onClick={() => setReplacingId(null)}
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              Cancelar substituição
            </button>
          </div>
        )}

        <div className="inline-flex rounded-lg border border-white/10 bg-[#0B0E14] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode('upload')}
            className={`px-3 py-1.5 rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              mode === 'upload' ? 'bg-white/10 text-white font-medium' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            Upload .srt
          </button>
          <button
            type="button"
            onClick={() => setMode('external_url')}
            className={`px-3 py-1.5 rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              mode === 'external_url' ? 'bg-white/10 text-white font-medium' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            URL externa .srt
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <select
            aria-label="Idioma da legenda"
            value={langPreset}
            onChange={(e) => handleLangPresetChange(e.target.value)}
            className="sm:col-span-4 h-10 px-2.5 rounded-lg bg-[#0B0E14] border border-white/15 text-xs text-slate-200 focus:outline-none focus:border-rose-500"
          >
            {SUGGESTED_SUBTITLE_LANGUAGES.map((item) => (
              <option key={item.lang} value={item.lang}>
                {item.label} ({item.lang})
              </option>
            ))}
            <option value="custom">Outro idioma (BCP-47)</option>
          </select>

          {langPreset === 'custom' && (
            <input
              type="text"
              value={customLang}
              onChange={(e) => setCustomLang(e.target.value)}
              placeholder="ex.: fr, de, pt-PT"
              className="sm:col-span-3 h-10 px-3 rounded-lg bg-[#0B0E14] border border-white/15 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-rose-500"
            />
          )}

          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Rótulo visível (ex.: Português (Brasil))"
            className={`${langPreset === 'custom' ? 'sm:col-span-5' : 'sm:col-span-8'} h-10 px-3 rounded-lg bg-[#0B0E14] border border-white/15 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-rose-500`}
          />
        </div>

        {mode === 'upload' ? (
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <label className="flex-1 h-10 px-3 rounded-lg bg-[#0B0E14] border border-dashed border-white/20 hover:border-rose-500/60 text-xs text-slate-300 inline-flex items-center gap-2 cursor-pointer truncate">
              <FileText className="w-4 h-4 text-slate-400 shrink-0" />
              <span className="truncate">
                {selectedFile
                  ? `${selectedFile.name} (${formatBytes(selectedFile.size)})`
                  : 'Selecionar arquivo .srt (máx. 512 KB)'}
              </span>
              <input
                type="file"
                accept=".srt,text/plain,application/x-subrip"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  setSelectedFile(file);
                  setErrorMsg(null);
                  setNoticeMsg(null);
                }}
                className="sr-only"
              />
            </label>
          </div>
        ) : (
          <input
            type="url"
            value={externalUrl}
            onChange={(e) => setExternalUrl(e.target.value)}
            placeholder="https://exemplo.com/legenda.srt"
            className="w-full h-10 px-3 rounded-lg bg-[#0B0E14] border border-white/15 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-rose-500"
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className="accent-rose-500"
            />
            Definir como legenda padrão
          </label>

          <button
            type="button"
            disabled={busy || !databaseConfigured}
            onClick={() => void handleAddOrReplace()}
            className="h-9 px-3.5 rounded-lg bg-white/10 hover:bg-white/15 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {replacingId ? 'Substituir legenda' : 'Adicionar legenda'}
          </button>
        </div>

        <p className="text-[11px] text-slate-500 leading-relaxed">
          O arquivo .srt é validado, sanitizado e convertido para WebVTT no banco Neon. Na reprodução, o player nunca depende de URLs externas.
        </p>

        {errorMsg && (
          <p className="text-xs text-rose-400" role="alert">
            {errorMsg}
          </p>
        )}
        {noticeMsg && !errorMsg && (
          <p className="text-xs text-emerald-400" role="status">
            {noticeMsg}
          </p>
        )}
      </div>
    </div>
  );
}

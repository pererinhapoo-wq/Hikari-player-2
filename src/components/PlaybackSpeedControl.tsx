import { useEffect, useState } from 'react';
import {
  DEFAULT_PLAYBACK_RATE,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
  clampPlaybackRate,
  formatPlaybackRate,
  getPlaybackRatePercent,
} from '@/lib/playback-speed';

interface PlaybackSpeedControlProps {
  value: number;
  onPreview: (rate: number) => void;
  onCommit: (rate: number) => void;
}

export function PlaybackSpeedControl({
  value,
  onPreview,
  onCommit,
}: PlaybackSpeedControlProps) {
  const [draftRate, setDraftRate] = useState(value);
  const normalizedRate = clampPlaybackRate(draftRate);
  const formattedSpeed = formatPlaybackRate(normalizedRate);
  const speedPercent = getPlaybackRatePercent(normalizedRate);

  useEffect(() => {
    setDraftRate(value);
  }, [value]);

  const updateDraft = (rate: number) => {
    const nextRate = clampPlaybackRate(rate);
    setDraftRate(nextRate);
    onPreview(nextRate);
  };

  const commitDraft = () => onCommit(normalizedRate);

  return (
    <div className="rounded-lg sm:rounded-xl bg-white/[0.04] border border-white/10 px-2.5 py-1.5 sm:px-3.5 sm:py-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px] sm:text-xs leading-tight">
        <span className="text-slate-300 font-medium">Velocidade</span>
        <output
          data-testid="speed-panel-value"
          aria-live="off"
          className="inline-block min-w-[5ch] text-right whitespace-nowrap font-mono tabular-nums font-semibold text-white"
        >
          {formattedSpeed}
        </output>
      </div>

      <div className="relative mt-1 sm:mt-2 h-5 flex items-center">
        <div className="w-full h-1 rounded-full bg-white/20 overflow-hidden relative">
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${speedPercent}%`, backgroundColor: '#a855f7' }}
          />
        </div>
        <div
          style={{ left: `${speedPercent}%` }}
          className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-white border-2 border-[#a855f7] shadow-[0_0_8px_rgba(168,85,247,0.65)]"
        />
        <input
          type="range"
          aria-label="Velocidade de reprodução"
          aria-valuetext={formattedSpeed}
          min={MIN_PLAYBACK_RATE}
          max={MAX_PLAYBACK_RATE}
          step={PLAYBACK_RATE_STEP}
          value={normalizedRate}
          onChange={(event) => updateDraft(event.currentTarget.valueAsNumber)}
          onPointerUp={commitDraft}
          onPointerCancel={commitDraft}
          onKeyUp={commitDraft}
          onBlur={commitDraft}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer touch-none m-0"
        />
      </div>

      <div className="grid grid-cols-3 items-center mt-0.5 sm:mt-1.5 text-[10px] sm:text-[11px] leading-tight">
        <button
          type="button"
          onClick={() => { updateDraft(MIN_PLAYBACK_RATE); onCommit(MIN_PLAYBACK_RATE); }}
          className={`text-left font-mono tabular-nums transition-colors cursor-pointer ${normalizedRate === MIN_PLAYBACK_RATE ? 'text-[#d8b4fe] font-semibold' : 'text-slate-400 hover:text-white'}`}
        >
          0.25x
        </button>
        <button
          type="button"
          onClick={() => { updateDraft(DEFAULT_PLAYBACK_RATE); onCommit(DEFAULT_PLAYBACK_RATE); }}
          className={`text-center transition-colors cursor-pointer ${normalizedRate === DEFAULT_PLAYBACK_RATE ? 'text-[#d8b4fe] font-semibold' : 'text-slate-400 hover:text-white'}`}
        >
          Normal
        </button>
        <button
          type="button"
          onClick={() => { updateDraft(MAX_PLAYBACK_RATE); onCommit(MAX_PLAYBACK_RATE); }}
          className={`text-right font-mono tabular-nums transition-colors cursor-pointer ${normalizedRate === MAX_PLAYBACK_RATE ? 'text-[#d8b4fe] font-semibold' : 'text-slate-400 hover:text-white'}`}
        >
          2.25x
        </button>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_PLAYBACK_RATE,
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
  clampPlaybackRate,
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
  const pendingRateRef = useRef(value);
  const frameRef = useRef<number | null>(null);
  const normalizedRate = clampPlaybackRate(draftRate);
  const formattedSpeed = `${normalizedRate.toFixed(2)}x`;
  const speedPercent = getPlaybackRatePercent(normalizedRate);

  useEffect(() => {
    pendingRateRef.current = value;
    setDraftRate(value);
  }, [value]);

  useEffect(() => () => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
  }, []);

  const flushPreview = useCallback(() => {
    frameRef.current = null;
    const nextRate = pendingRateRef.current;
    setDraftRate(nextRate);
    onPreview(nextRate);
  }, [onPreview]);

  const updateDraft = useCallback((rate: number) => {
    pendingRateRef.current = clampPlaybackRate(rate);
    // Coalesce rapid pointer events to one visual update per frame.
    if (frameRef.current === null) {
      frameRef.current = requestAnimationFrame(flushPreview);
    }
  }, [flushPreview]);

  const commitDraft = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    const finalRate = clampPlaybackRate(pendingRateRef.current);
    setDraftRate(finalRate);
    onPreview(finalRate);
    onCommit(finalRate);
  }, [onCommit, onPreview]);

  const selectRate = (rate: number) => {
    const nextRate = clampPlaybackRate(rate);
    pendingRateRef.current = nextRate;
    setDraftRate(nextRate);
    onPreview(nextRate);
    onCommit(nextRate);
  };

  return (
    <div className="rounded-lg sm:rounded-xl bg-white/[0.04] border border-white/10 px-2.5 py-1.5 sm:px-3.5 sm:py-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px] sm:text-xs leading-tight">
        <span className="text-slate-300 font-medium">Velocidade</span>
        <output
          data-testid="speed-panel-value"
          aria-live="off"
          className="inline-block w-[6ch] shrink-0 text-right whitespace-nowrap font-mono tabular-nums [font-variant-numeric:tabular-nums] font-semibold text-white"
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
          onClick={() => selectRate(MIN_PLAYBACK_RATE)}
          className={`text-left font-mono tabular-nums transition-colors cursor-pointer ${normalizedRate === MIN_PLAYBACK_RATE ? 'text-[#d8b4fe] font-semibold' : 'text-slate-400 hover:text-white'}`}
        >
          0.25x
        </button>
        <button
          type="button"
          onClick={() => selectRate(DEFAULT_PLAYBACK_RATE)}
          className={`text-center transition-colors cursor-pointer ${normalizedRate === DEFAULT_PLAYBACK_RATE ? 'text-[#d8b4fe] font-semibold' : 'text-slate-400 hover:text-white'}`}
        >
          Normal
        </button>
        <button
          type="button"
          onClick={() => selectRate(MAX_PLAYBACK_RATE)}
          className={`text-right font-mono tabular-nums transition-colors cursor-pointer ${normalizedRate === MAX_PLAYBACK_RATE ? 'text-[#d8b4fe] font-semibold' : 'text-slate-400 hover:text-white'}`}
        >
          2.25x
        </button>
      </div>
    </div>
  );
}

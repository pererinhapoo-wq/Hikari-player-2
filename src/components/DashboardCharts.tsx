import { useMemo, useState } from 'react';
import type { TelemetryTimeBucket } from '@/lib/admin-analytics';

interface PlaybackTimelineChartProps {
  buckets: TelemetryTimeBucket[];
  periodLabel: string;
}

export function PlaybackTimelineChart({ buckets, periodLabel }: PlaybackTimelineChartProps) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const totals = useMemo(() => {
    let plays = 0;
    let completed = 0;
    let errors = 0;
    let buffering = 0;
    let maxVal = 1;

    for (const b of buckets) {
      plays += b.playsStarted;
      completed += b.playsCompleted;
      errors += b.errors;
      buffering += b.buffering;
      const bucketPeak = Math.max(b.playsStarted, b.errors, b.buffering);
      if (bucketPeak > maxVal) maxVal = bucketPeak;
    }

    return { plays, completed, errors, buffering, maxVal };
  }, [buckets]);

  const hasAnyActivity =
    totals.plays > 0 || totals.completed > 0 || totals.errors > 0 || totals.buffering > 0;

  const width = 760;
  const height = 230;
  const padLeft = 36;
  const padRight = 16;
  const padTop = 18;
  const padBottom = 32;
  const innerWidth = width - padLeft - padRight;
  const innerHeight = height - padTop - padBottom;

  const stepX = buckets.length > 0 ? innerWidth / buckets.length : innerWidth;
  const barWidth = Math.max(4, Math.min(18, stepX * 0.56));

  const yTicks = [0, Math.ceil(totals.maxVal / 2), totals.maxVal];
  const labelStride = buckets.length > 14 ? Math.ceil(buckets.length / 8) : buckets.length > 8 ? 3 : 1;

  const errorLinePoints = useMemo(() => {
    if (buckets.length === 0) return '';
    return buckets
      .map((b, idx) => {
        const x = padLeft + idx * stepX + stepX / 2;
        const y = padTop + innerHeight - (b.errors / totals.maxVal) * innerHeight;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [buckets, innerHeight, padLeft, padTop, stepX, totals.maxVal]);

  const hoveredBucket = hoveredIndex !== null ? buckets[hoveredIndex] ?? null : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
          <span className="inline-flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#a855f7]" aria-hidden="true" />
            <span>Reproduções ({totals.plays})</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-sm bg-emerald-400" aria-hidden="true" />
            <span>Concluídas ({totals.completed})</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-sm bg-rose-400" aria-hidden="true" />
            <span>Erros ({totals.errors})</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-sm bg-amber-400" aria-hidden="true" />
            <span>Buffering ({totals.buffering})</span>
          </span>
        </div>

        <span className="text-xs font-mono text-slate-400 tabular-nums">{periodLabel}</span>
      </div>

      {!hasAnyActivity ? (
        <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 px-5 py-12 text-center space-y-1.5">
          <p className="text-sm font-medium text-slate-200">
            Nenhum evento de reprodução registrado nesta janela
          </p>
          <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
            Os gráficos refletem exclusivamente eventos reais recebidos em{' '}
            <code className="font-mono text-slate-300">/api/playback-diagnostics</code> durante o
            ciclo desta instância, sem dados simulados.
          </p>
        </div>
      ) : (
        <div className="relative">
          {hoveredBucket && (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#a855f7]/30 bg-[#141122] px-3 py-2 text-xs font-mono tabular-nums">
              <span className="text-[#d8b4fe] font-medium">{hoveredBucket.label}</span>
              <div className="flex flex-wrap items-center gap-4 text-slate-200">
                <span>Iniciadas: {hoveredBucket.playsStarted}</span>
                <span className="text-emerald-300">Concluídas: {hoveredBucket.playsCompleted}</span>
                <span className="text-rose-300">Erros: {hoveredBucket.errors}</span>
                <span className="text-amber-300">Buffering: {hoveredBucket.buffering}</span>
              </div>
            </div>
          )}

          <div className="w-full overflow-x-auto">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="w-full min-w-[460px] h-56 select-none"
              role="img"
              aria-label={`Gráfico de reproduções e erros em ${periodLabel}`}
              onMouseLeave={() => setHoveredIndex(null)}
            >
              <defs>
                <linearGradient id="hikariPurpleBar" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#c084fc" stopOpacity="0.95" />
                  <stop offset="100%" stopColor="#7e22ce" stopOpacity="0.55" />
                </linearGradient>
              </defs>

              {yTicks.map((tick, idx) => {
                const y = padTop + innerHeight - (tick / totals.maxVal) * innerHeight;
                return (
                  <g key={`${tick}-${idx}`}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={width - padRight}
                      y2={y}
                      stroke="rgba(255,255,255,0.07)"
                      strokeDasharray={tick === 0 ? undefined : '3 4'}
                    />
                    <text
                      x={padLeft - 8}
                      y={y + 4}
                      textAnchor="end"
                      fill="#64748b"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {tick}
                    </text>
                  </g>
                );
              })}

              {buckets.map((bucket, idx) => {
                const centerX = padLeft + idx * stepX + stepX / 2;
                const barH = (bucket.playsStarted / totals.maxVal) * innerHeight;
                const barY = padTop + innerHeight - barH;
                const isHovered = hoveredIndex === idx;
                const showXLabel = idx % labelStride === 0 || idx === buckets.length - 1;

                return (
                  <g
                    key={bucket.key}
                    onMouseEnter={() => setHoveredIndex(idx)}
                    className="cursor-crosshair"
                  >
                    <rect
                      x={padLeft + idx * stepX}
                      y={padTop}
                      width={stepX}
                      height={innerHeight}
                      fill={isHovered ? 'rgba(168, 85, 247, 0.08)' : 'transparent'}
                    />
                    {bucket.playsStarted > 0 && (
                      <rect
                        x={centerX - barWidth / 2}
                        y={barY}
                        width={barWidth}
                        height={Math.max(2, barH)}
                        rx={3}
                        fill="url(#hikariPurpleBar)"
                        opacity={hoveredIndex === null || isHovered ? 1 : 0.55}
                      />
                    )}
                    {bucket.errors > 0 && (
                      <circle
                        cx={centerX}
                        cy={padTop + innerHeight - (bucket.errors / totals.maxVal) * innerHeight}
                        r={isHovered ? 4.5 : 3}
                        fill="#fb7185"
                      />
                    )}
                    {showXLabel && (
                      <text
                        x={centerX}
                        y={height - 10}
                        textAnchor="middle"
                        fill={isHovered ? '#e9d5ff' : '#64748b'}
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {bucket.label}
                      </text>
                    )}
                  </g>
                );
              })}

              {buckets.length > 1 && totals.errors > 0 && (
                <polyline
                  fill="none"
                  stroke="#fb7185"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity="0.85"
                  points={errorLinePoints}
                  pointerEvents="none"
                />
              )}
            </svg>
          </div>
        </div>
      )}
    </div>
  );
}

export interface BarDatum {
  id: string;
  label: string;
  value: number;
  secondaryLabel?: string;
  tone?: 'purple' | 'emerald' | 'amber' | 'rose' | 'slate';
}

const TONE_CLASS: Record<NonNullable<BarDatum['tone']>, string> = {
  purple: 'bg-[#a855f7]',
  emerald: 'bg-emerald-400',
  amber: 'bg-amber-400',
  rose: 'bg-rose-400',
  slate: 'bg-slate-400',
};

export function HorizontalMetricBars({
  items,
  emptyMessage,
}: {
  items: BarDatum[];
  emptyMessage: string;
}) {
  const total = items.reduce((acc, item) => acc + item.value, 0);

  if (items.length === 0 || total === 0) {
    return (
      <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 px-4 py-8 text-center text-xs text-slate-400">
        {emptyMessage}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {items.map((item) => {
        const pct = total > 0 ? Math.round((item.value / total) * 100) : 0;
        const barColor = TONE_CLASS[item.tone ?? 'purple'];

        return (
          <div key={item.id} className="space-y-1.5">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="font-medium text-slate-200 truncate">{item.label}</span>
              <div className="flex items-center gap-2 font-mono text-slate-300 tabular-nums shrink-0">
                {item.secondaryLabel && (
                  <span className="text-slate-500">{item.secondaryLabel}</span>
                )}
                <span>{item.value}</span>
                <span className="text-slate-500 w-10 text-right">{pct}%</span>
              </div>
            </div>
            <div className="h-2 w-full rounded-full bg-white/[0.06] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                style={{ width: `${Math.max(item.value > 0 ? 3 : 0, pct)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function LanguageDonutChart({
  dublado,
  legendado,
  unspecified,
}: {
  dublado: number;
  legendado: number;
  unspecified: number;
}) {
  const total = dublado + legendado + unspecified;
  if (total === 0) {
    return (
      <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 px-4 py-8 text-center text-xs text-slate-400">
        Nenhum episódio encontrado no catálogo para classificar idioma.
      </div>
    );
  }

  const radius = 44;
  const circumference = 2 * Math.PI * radius;

  const segments = [
    { key: 'dublado', label: 'Dublado', value: dublado, color: '#a855f7' },
    { key: 'legendado', label: 'Legendado', value: legendado, color: '#38bdf8' },
    { key: 'unspecified', label: 'Sem marcador', value: unspecified, color: '#475569' },
  ].filter((s) => s.value > 0);

  let cumulativeFraction = 0;

  return (
    <div className="flex flex-col sm:flex-row items-center gap-5">
      <div className="relative w-32 h-32 shrink-0">
        <svg viewBox="0 0 112 112" className="w-full h-full -rotate-90" role="img" aria-label="Distribuição por idioma no catálogo">
          <circle
            cx="56"
            cy="56"
            r={radius}
            fill="none"
            stroke="rgba(255,255,255,0.06)"
            strokeWidth="12"
          />
          {segments.map((seg) => {
            const fraction = seg.value / total;
            const dash = fraction * circumference;
            const offset = -cumulativeFraction * circumference;
            cumulativeFraction += fraction;

            return (
              <circle
                key={seg.key}
                cx="56"
                cy="56"
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth="12"
                strokeDasharray={`${dash} ${circumference}`}
                strokeDashoffset={offset}
                strokeLinecap="butt"
              />
            );
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-lg font-semibold text-white font-mono tabular-nums">{total}</span>
          <span className="text-[11px] text-slate-400">episódios</span>
        </div>
      </div>

      <div className="flex-1 w-full space-y-2.5">
        {[
          { label: 'Dublado', value: dublado, color: 'bg-[#a855f7]' },
          { label: 'Legendado', value: legendado, color: 'bg-sky-400' },
          { label: 'Sem marcador no título', value: unspecified, color: 'bg-slate-600' },
        ].map((item) => {
          const pct = total > 0 ? Math.round((item.value / total) * 100) : 0;
          return (
            <div key={item.label} className="flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`w-2.5 h-2.5 rounded-sm shrink-0 ${item.color}`} aria-hidden="true" />
                <span className="text-slate-200 truncate">{item.label}</span>
              </div>
              <span className="font-mono text-slate-300 tabular-nums shrink-0">
                {item.value} <span className="text-slate-500">({pct}%)</span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

import { useMemo, useState, type ReactNode } from 'react';
import type { LatencyPoint } from '../types/velocity';

interface LatencyChartProps {
  data: LatencyPoint[];
  isOffline: boolean;
  title?: string;
  subtitle?: string;
  emptyLabel?: string;
  rangeMinutes?: number;
  headerControls?: ReactNode;
  embedded?: boolean;
}

export function LatencyChart({
  data,
  isOffline,
  title = 'Latency (Last 1 Minute)',
  subtitle,
  emptyLabel = 'No latency samples recorded in the selected window',
  rangeMinutes = 1,
  headerControls,
  embedded = false,
}: LatencyChartProps) {
  const [showP95, setShowP95] = useState(true);
  const [showP99, setShowP99] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 760;
  const height = 240;
  const pad = { top: 16, right: 16, bottom: 28, left: 46 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const { maxVal, yTicks, avgPath, areaPath, p95Path, p99Path, points } = useMemo(() => {
    const slice = data.length > 0 ? data : [{ timestamp: Date.now(), avgMs: 0, p95Ms: 0, p99Ms: 0, onlinePlayers: 0 }];
    const peak = Math.max(
      25,
      ...slice.map((d) => Math.max(d.avgMs, showP99 ? d.p99Ms : 0, showP95 ? d.p95Ms : 0))
    );
    const niceMax = Math.ceil(peak / 10) * 10 + 10;

    const getX = (i: number) =>
      slice.length <= 1 ? pad.left + plotW : pad.left + (i / (slice.length - 1)) * plotW;
    const getY = (val: number) => pad.top + plotH - (Math.min(val, niceMax) / niceMax) * plotH;

    const mapped = slice.map((d, i) => ({
      ...d,
      x: getX(i),
      yAvg: getY(d.avgMs),
      yP95: getY(d.p95Ms),
      yP99: getY(d.p99Ms),
    }));

    const buildLine = (key: 'yAvg' | 'yP95' | 'yP99') =>
      mapped.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt[key].toFixed(1)}`).join(' ');

    const avgLine = buildLine('yAvg');
    const firstX = mapped[0]?.x ?? pad.left;
    const lastX = mapped[mapped.length - 1]?.x ?? pad.left + plotW;
    const baseY = pad.top + plotH;
    const area = `${avgLine} L ${lastX.toFixed(1)} ${baseY} L ${firstX.toFixed(1)} ${baseY} Z`;

    return {
      maxVal: niceMax,
      yTicks: [0, 0.25, 0.5, 0.75, 1].map((r) => Math.round(niceMax * r)),
      avgPath: avgLine,
      areaPath: area,
      p95Path: buildLine('yP95'),
      p99Path: buildLine('yP99'),
      points: mapped,
    };
  }, [data, plotH, plotW, pad.left, pad.top, showP95, showP99]);

  const activePoint = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];

  const formatTime = (ts: number) => {
    const d = new Date(ts);
    if (rangeMinutes >= 1440) {
      return d.toLocaleString([], {
        month: 'numeric',
        day: 'numeric',
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      });
    }
    if (rangeMinutes >= 60) {
      return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  return (
    <div
      className={
        embedded
          ? 'p-5 h-full flex flex-col'
          : 'bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 h-full flex flex-col'
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{title}</h2>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            {subtitle ??
              `Rolling latency window across ${data.length} ${data.length === 1 ? 'sample' : 'samples'}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {headerControls}
          <div className="flex items-center gap-1 bg-slate-100 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 p-1 text-xs">
            <span className="px-2.5 py-1 bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium whitespace-nowrap">
              Avg RTT
            </span>
            <button
              type="button"
              onClick={() => setShowP95((v) => !v)}
              className={`px-2.5 py-1 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showP95
                  ? 'bg-sky-100 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'
                  : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-300'
              }`}
            >
              P95
            </button>
            <button
              type="button"
              onClick={() => setShowP99((v) => !v)}
              className={`px-2.5 py-1 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showP99
                  ? 'bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-300'
              }`}
            >
              P99
            </button>
          </div>
        </div>
      </div>

      {/* Summary readout bar */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-slate-600 dark:text-slate-400 pb-3 mb-2 border-b border-slate-200 dark:border-slate-800/80 font-mono tabular-nums">
        <span>
          Sample <span className="text-slate-900 dark:text-slate-200">{activePoint && data.length > 0 ? formatTime(activePoint.timestamp) : '--:--:--'}</span>
        </span>
        <span>
          Avg <span className="text-emerald-600 dark:text-emerald-400 font-semibold">{activePoint && data.length > 0 ? `${activePoint.avgMs.toFixed(1)} ms` : '0.0 ms'}</span>
        </span>
        {showP95 && (
          <span>
            P95 <span className="text-sky-600 dark:text-sky-400 font-semibold">{activePoint && data.length > 0 ? `${activePoint.p95Ms.toFixed(1)} ms` : '0.0 ms'}</span>
          </span>
        )}
        {showP99 && (
          <span>
            P99 <span className="text-amber-600 dark:text-amber-400 font-semibold">{activePoint && data.length > 0 ? `${activePoint.p99Ms.toFixed(1)} ms` : '0.0 ms'}</span>
          </span>
        )}
        <span>
          Players <span className="text-slate-900 dark:text-slate-200">{activePoint && data.length > 0 ? activePoint.onlinePlayers : 0}</span>
        </span>
      </div>

      <div className="relative w-full flex-1 flex items-center">
        {(isOffline || data.length === 0) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/80 dark:bg-[#0A0E17]/60">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-300">
              {isOffline ? 'Telemetry polling is paused' : emptyLabel}
            </span>
          </div>
        )}

        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-60 overflow-visible select-none"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id="avgLatencyFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {/* Horizontal gridlines & Y-axis labels */}
          {yTicks.map((tick) => {
            const y = pad.top + plotH - (tick / maxVal) * plotH;
            return (
              <g key={tick}>
                <line
                  x1={pad.left}
                  y1={y}
                  x2={width - pad.right}
                  y2={y}
                  className="stroke-slate-200 dark:stroke-slate-800"
                  strokeWidth="1"
                  strokeDasharray={tick === 0 ? undefined : '3 3'}
                />
                <text
                  x={pad.left - 8}
                  y={y + 4}
                  textAnchor="end"
                  className="fill-slate-500 text-[10px] font-mono tabular-nums"
                >
                  {tick}ms
                </text>
              </g>
            );
          })}

          {/* X-axis timestamps */}
          {points.length > 4 &&
            [0, Math.floor(points.length / 2), points.length - 1].map((idx) => {
              const pt = points[idx];
              if (!pt) return null;
              return (
                <text
                  key={idx}
                  x={pt.x}
                  y={height - 6}
                  textAnchor={idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle'}
                  className="fill-slate-500 text-[10px] font-mono tabular-nums"
                >
                  {formatTime(pt.timestamp)}
                </text>
              );
            })}

          {/* Area under Avg */}
          <path d={areaPath} fill="url(#avgLatencyFill)" />

          {/* P99 Line */}
          {showP99 && (
            <path
              d={p99Path}
              fill="none"
              stroke="#f59e0b"
              strokeWidth="1.5"
              strokeDasharray="4 3"
              strokeLinejoin="round"
            />
          )}

          {/* P95 Line */}
          {showP95 && (
            <path
              d={p95Path}
              fill="none"
              stroke="#0ea5e9"
              strokeWidth="1.75"
              strokeLinejoin="round"
            />
          )}

          {/* Avg RTT Line */}
          <path
            d={avgPath}
            fill="none"
            stroke="#10b981"
            strokeWidth="2.25"
            strokeLinejoin="round"
          />

          {/* Hover crosshair */}
          {hoverIdx !== null && points[hoverIdx] && (
            <g>
              <line
                x1={points[hoverIdx].x}
                y1={pad.top}
                x2={points[hoverIdx].x}
                y2={pad.top + plotH}
                className="stroke-slate-400 dark:stroke-slate-600"
                strokeWidth="1"
              />
              <circle
                cx={points[hoverIdx].x}
                cy={points[hoverIdx].yAvg}
                r="4"
                fill="#10b981"
                className="stroke-white dark:stroke-[#0A0E17]"
                strokeWidth="2"
              />
              {showP95 && (
                <circle
                  cx={points[hoverIdx].x}
                  cy={points[hoverIdx].yP95}
                  r="3.5"
                  fill="#0ea5e9"
                  className="stroke-white dark:stroke-[#0A0E17]"
                  strokeWidth="1.5"
                />
              )}
              {showP99 && (
                <circle
                  cx={points[hoverIdx].x}
                  cy={points[hoverIdx].yP99}
                  r="3.5"
                  fill="#f59e0b"
                  className="stroke-white dark:stroke-[#0A0E17]"
                  strokeWidth="1.5"
                />
              )}
            </g>
          )}

          {/* Invisible hover capture strips */}
          {points.map((pt, idx) => {
            const sliceW = plotW / Math.max(1, points.length);
            return (
              <rect
                key={pt.timestamp + '-' + idx}
                x={Math.max(pad.left, pt.x - sliceW / 2)}
                y={pad.top}
                width={sliceW}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(idx)}
              />
            );
          })}
        </svg>
      </div>
    </div>
  );
}

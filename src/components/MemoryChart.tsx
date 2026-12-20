import { useMemo, useState, type ReactNode } from 'react';
import type { MemoryPoint } from '../types/velocity';

interface MemoryChartProps {
  data: MemoryPoint[];
  isOffline: boolean;
  title?: string;
  subtitle?: string;
  emptyLabel?: string;
  rangeMinutes?: number;
  headerControls?: ReactNode;
  embedded?: boolean;
}

function formatMemoryValue(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return '0 MB';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatMemoryTick(mb: number): string {
  if (mb <= 0) return '0';
  if (mb >= 1024) {
    const gb = mb / 1024;
    return Number.isInteger(gb) ? `${gb}G` : `${gb.toFixed(1)}G`;
  }
  return `${Math.round(mb)}M`;
}

export function MemoryChart({
  data,
  isOffline,
  title = 'Memory Usage',
  subtitle,
  emptyLabel = 'No memory samples recorded in the selected window',
  rangeMinutes = 15,
  headerControls,
  embedded = false,
}: MemoryChartProps) {
  const [showAllocated, setShowAllocated] = useState(true);
  const [scaleMode, setScaleMode] = useState<'heap' | 'auto'>('heap');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 760;
  const height = 240;
  const pad = { top: 16, right: 16, bottom: 28, left: 52 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const { maxVal, yTicks, usedPath, areaPath, allocatedPath, maxHeapY, maxHeapMb, points } =
    useMemo(() => {
      const slice =
        data.length > 0
          ? data
          : [{ timestamp: Date.now(), usedMb: 0, allocatedMb: 0, maxMb: 0 }];

      const highestMaxHeap = Math.max(0, ...slice.map((d) => d.maxMb));
      const highestSeries = Math.max(
        64,
        ...slice.map((d) => Math.max(d.usedMb, showAllocated ? d.allocatedMb : 0))
      );

      let niceMax: number;
      if (scaleMode === 'heap' && highestMaxHeap > 0) {
        niceMax = highestMaxHeap;
      } else {
        const step = highestSeries >= 2048 ? 512 : highestSeries >= 512 ? 128 : 64;
        niceMax = Math.ceil((highestSeries * 1.1) / step) * step;
      }

      const getX = (i: number) =>
        slice.length <= 1 ? pad.left + plotW : pad.left + (i / (slice.length - 1)) * plotW;
      const getY = (val: number) =>
        pad.top + plotH - (Math.min(Math.max(val, 0), niceMax) / niceMax) * plotH;

      const mapped = slice.map((d, i) => ({
        ...d,
        x: getX(i),
        yUsed: getY(d.usedMb),
        yAllocated: getY(d.allocatedMb),
        percent: d.maxMb > 0 ? Math.min(100, (d.usedMb / d.maxMb) * 100) : 0,
      }));

      const buildLine = (key: 'yUsed' | 'yAllocated') =>
        mapped
          .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt[key].toFixed(1)}`)
          .join(' ');

      const usedLine = buildLine('yUsed');
      const firstX = mapped[0]?.x ?? pad.left;
      const lastX = mapped[mapped.length - 1]?.x ?? pad.left + plotW;
      const baseY = pad.top + plotH;
      const area = `${usedLine} L ${lastX.toFixed(1)} ${baseY} L ${firstX.toFixed(1)} ${baseY} Z`;

      return {
        maxVal: niceMax,
        yTicks: [0, 0.25, 0.5, 0.75, 1].map((r) => niceMax * r),
        usedPath: usedLine,
        areaPath: area,
        allocatedPath: buildLine('yAllocated'),
        maxHeapY:
          highestMaxHeap > 0 && highestMaxHeap <= niceMax ? getY(highestMaxHeap) : null,
        maxHeapMb: highestMaxHeap,
        points: mapped,
      };
    }, [data, plotH, plotW, pad.left, pad.top, showAllocated, scaleMode]);

  const activePoint =
    hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];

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
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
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
              `JVM heap usage across ${data.length} ${data.length === 1 ? 'sample' : 'samples'}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {headerControls}
          <div className="flex items-center gap-1 bg-slate-100 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 p-1 text-xs">
            <span className="px-2.5 py-1 bg-cyan-100 dark:bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 font-medium whitespace-nowrap">
              Used
            </span>
            <button
              type="button"
              onClick={() => setShowAllocated((v) => !v)}
              className={`px-2.5 py-1 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                showAllocated
                  ? 'bg-sky-100 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'
                  : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-300'
              }`}
            >
              Allocated
            </button>
            <button
              type="button"
              onClick={() => setScaleMode((m) => (m === 'heap' ? 'auto' : 'heap'))}
              title="Switch between full max heap scale and auto-zoomed scale"
              className="px-2.5 py-1 font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-l border-slate-200 dark:border-slate-800 ml-0.5 pl-2.5"
            >
              {scaleMode === 'heap' ? 'Scale: Max' : 'Scale: Auto'}
            </button>
          </div>
        </div>
      </div>

      {/* Summary readout bar */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-slate-600 dark:text-slate-400 pb-3 mb-2 border-b border-slate-200 dark:border-slate-800/80 font-mono tabular-nums">
        <span>
          Sample{' '}
          <span className="text-slate-900 dark:text-slate-200">
            {activePoint && data.length > 0 ? formatTime(activePoint.timestamp) : '--:--:--'}
          </span>
        </span>
        <span>
          Used{' '}
          <span className="text-cyan-600 dark:text-cyan-400 font-semibold">
            {activePoint && data.length > 0
              ? `${formatMemoryValue(activePoint.usedMb)} (${activePoint.percent.toFixed(1)}%)`
              : '0 MB'}
          </span>
        </span>
        {showAllocated && (
          <span>
            Allocated{' '}
            <span className="text-sky-600 dark:text-sky-400 font-semibold">
              {activePoint && data.length > 0
                ? formatMemoryValue(activePoint.allocatedMb)
                : '0 MB'}
            </span>
          </span>
        )}
        <span>
          Max Heap{' '}
          <span className="text-slate-900 dark:text-slate-200">
            {activePoint && data.length > 0 ? formatMemoryValue(activePoint.maxMb) : '—'}
          </span>
        </span>
      </div>

      <div className="relative w-full flex-1 flex items-center">
        {(isOffline || data.length === 0) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/80 dark:bg-[#0A0E17]/60">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-300 text-center px-4">
              {isOffline ? 'Companion plugin is disconnected' : emptyLabel}
            </span>
          </div>
        )}

        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-60 overflow-visible select-none"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id="memoryUsedFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#06b6d4" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#06b6d4" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {/* Horizontal gridlines & Y-axis labels */}
          {yTicks.map((tick, i) => {
            const y = pad.top + plotH - (tick / maxVal) * plotH;
            return (
              <g key={`${i}-${tick}`}>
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
                  {formatMemoryTick(tick)}
                </text>
              </g>
            );
          })}

          {/* Max heap cap indicator */}
          {maxHeapY !== null && maxHeapMb > 0 && scaleMode === 'heap' && (
            <line
              x1={pad.left}
              y1={maxHeapY}
              x2={width - pad.right}
              y2={maxHeapY}
              stroke="#64748b"
              strokeOpacity="0.55"
              strokeWidth="1"
              strokeDasharray="4 4"
            />
          )}

          {/* X-axis timestamps */}
          {points.length > 2 &&
            [0, Math.floor(points.length / 2), points.length - 1].map((idx) => {
              const pt = points[idx];
              if (!pt) return null;
              return (
                <text
                  key={`${idx}-${pt.timestamp}`}
                  x={pt.x}
                  y={height - 6}
                  textAnchor={idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle'}
                  className="fill-slate-500 text-[10px] font-mono tabular-nums"
                >
                  {formatTime(pt.timestamp)}
                </text>
              );
            })}

          {/* Area under Used */}
          <path d={areaPath} fill="url(#memoryUsedFill)" />

          {/* Allocated heap line */}
          {showAllocated && (
            <path
              d={allocatedPath}
              fill="none"
              stroke="#0ea5e9"
              strokeWidth="1.5"
              strokeDasharray="4 3"
              strokeLinejoin="round"
            />
          )}

          {/* Used heap line */}
          <path
            d={usedPath}
            fill="none"
            stroke="#06b6d4"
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
                cy={points[hoverIdx].yUsed}
                r="4"
                fill="#06b6d4"
                className="stroke-white dark:stroke-[#0A0E17]"
                strokeWidth="2"
              />
              {showAllocated && (
                <circle
                  cx={points[hoverIdx].x}
                  cy={points[hoverIdx].yAllocated}
                  r="3.5"
                  fill="#0ea5e9"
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
                key={`${pt.timestamp}-${idx}`}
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

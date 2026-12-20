import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { LatencyHistoryQueryResponse, LatencyPoint } from '../types/velocity';
import { LatencyChart } from './LatencyChart';

const ONE_MINUTE_MS = 60_000;
const RANGE_OPTIONS: Array<{ minutes: number; label: string; titleLabel: string }> = [
  { minutes: 1, label: '1m', titleLabel: 'Last 1m' },
  { minutes: 15, label: '15m', titleLabel: 'Last 15m' },
  { minutes: 60, label: '1h', titleLabel: 'Last 1h' },
  { minutes: 1440, label: '24h', titleLabel: 'Last 24h' },
  { minutes: 10080, label: '7d', titleLabel: 'Last 7d' },
];

interface ServerLatencyTileProps {
  serverId: string;
  serverLabel: string;
  liveLatencyHistory?: LatencyPoint[];
  lastProbeAt?: number | null;
  currentLatencyMs?: number;
  isOffline?: boolean;
  isPaused?: boolean;
  sqliteEnabled: boolean;
  onFetchLatencyHistory: (
    serverId: string,
    rangeMinutes: number
  ) => Promise<LatencyHistoryQueryResponse>;
}

export function ServerLatencyTile({
  serverId,
  serverLabel,
  liveLatencyHistory = [],
  lastProbeAt = null,
  currentLatencyMs = 0,
  isOffline = false,
  isPaused = false,
  sqliteEnabled,
  onFetchLatencyHistory,
}: ServerLatencyTileProps) {
  const [selectedRangeMinutes, setSelectedRangeMinutes] = useState<number>(1);
  const [showChart, setShowChart] = useState(false);
  const [queriedLatency, setQueriedLatency] = useState<LatencyHistoryQueryResponse | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 10_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!sqliteEnabled) {
      setQueriedLatency(null);
      return;
    }
    const useLiveBufferOnly = serverId === '__proxy__' && selectedRangeMinutes === 1;
    if (useLiveBufferOnly && !showChart) {
      return;
    }

    let cancelled = false;
    onFetchLatencyHistory(serverId, selectedRangeMinutes)
      .then((res) => {
        if (!cancelled) {
          setQueriedLatency(res);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [sqliteEnabled, serverId, selectedRangeMinutes, lastProbeAt, currentLatencyMs, showChart, onFetchLatencyHistory]);

  const lastMinuteSamples = useMemo(() => {
    if (liveLatencyHistory.length === 0) return [];
    const referenceNow = Math.max(nowMs, lastProbeAt ?? 0);
    const cutoff = referenceNow - ONE_MINUTE_MS;
    return liveLatencyHistory.filter((pt) => pt.timestamp >= cutoff);
  }, [liveLatencyHistory, nowMs, lastProbeAt]);

  const activeRangeOpt =
    RANGE_OPTIONS.find((r) => r.minutes === selectedRangeMinutes) ?? RANGE_OPTIONS[0];

  const usingQueriedSeries =
    sqliteEnabled &&
    !(serverId === '__proxy__' && selectedRangeMinutes === 1) &&
    queriedLatency !== null &&
    queriedLatency.serverId === serverId &&
    queriedLatency.rangeMinutes === selectedRangeMinutes;

  const chartPoints = usingQueriedSeries ? queriedLatency.points : lastMinuteSamples;

  const stats = useMemo(() => {
    if (chartPoints.length > 0) {
      const avg = chartPoints.reduce((sum, pt) => sum + pt.avgMs, 0) / chartPoints.length;
      const sortedAvg = [...chartPoints].map((pt) => pt.avgMs).sort((a, b) => a - b);
      const sortedPeak = [...chartPoints]
        .map((pt) => Math.max(pt.avgMs, pt.p95Ms, pt.p99Ms))
        .sort((a, b) => a - b);
      const p95 = sortedAvg[Math.floor((sortedAvg.length - 1) * 0.95)] ?? avg;
      const peak = sortedPeak[sortedPeak.length - 1] ?? avg;
      const sampleCount = usingQueriedSeries
        ? queriedLatency?.summary.sampleCount ?? chartPoints.length
        : chartPoints.length;
      return { avg, p95, peak, sampleCount, fallbackOnly: false };
    }

    if (!isOffline && currentLatencyMs > 0) {
      return {
        avg: currentLatencyMs,
        p95: currentLatencyMs,
        peak: currentLatencyMs,
        sampleCount: 1,
        fallbackOnly: true,
      };
    }

    return null;
  }, [chartPoints, usingQueriedSeries, queriedLatency, isOffline, currentLatencyMs]);

  const latencyColorClass = !stats
    ? 'text-slate-900 dark:text-slate-100'
    : stats.avg > 100
    ? 'text-rose-600 dark:text-rose-400'
    : stats.avg > 60
    ? 'text-amber-600 dark:text-amber-400'
    : 'text-slate-900 dark:text-slate-100';

  return (
    <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
      <div className="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
          <div className="flex items-center gap-2">
            <span>Latency ({activeRangeOpt.titleLabel})</span>
            <span className="font-mono tabular-nums text-slate-500">
              ·{' '}
              {stats
                ? stats.fallbackOnly
                  ? 'Latest ping'
                  : `${stats.sampleCount} ${stats.sampleCount === 1 ? 'sample' : 'samples'}`
                : 'No samples'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setShowChart((v) => !v)}
            aria-expanded={showChart}
            className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors cursor-pointer"
          >
            {showChart ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
            {showChart ? 'Hide Chart' : 'History Chart'}
          </button>
        </div>

        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
            <span className={`text-2xl font-semibold ${latencyColorClass}`}>
              {stats ? stats.avg.toFixed(1) : '—'}
            </span>
            {stats && <span className="text-sm text-slate-500 dark:text-slate-400">ms</span>}
          </div>

          <div className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
            {stats
              ? `P95 ${stats.p95.toFixed(1)}ms · Peak ${stats.peak.toFixed(1)}ms`
              : isPaused
              ? 'Health checks are paused'
              : 'Waiting for latency samples'}
          </div>
        </div>
      </div>

      {showChart && (
        <div className="border-t border-slate-200 dark:border-slate-800/80">
          <LatencyChart
            embedded
            data={chartPoints}
            rangeMinutes={selectedRangeMinutes}
            isOffline={isPaused && chartPoints.length === 0}
            title={`${serverLabel} Latency (${activeRangeOpt.titleLabel})`}
            subtitle={
              usingQueriedSeries
                ? `SQLite history (${queriedLatency.summary.sampleCount} ${
                    queriedLatency.summary.sampleCount === 1 ? 'sample' : 'samples'
                  }${
                    queriedLatency.summary.sampleCount > 0
                      ? ` · Min ${queriedLatency.summary.minMs.toFixed(1)}ms · Max ${queriedLatency.summary.maxMs.toFixed(1)}ms`
                      : ''
                  })`
                : !sqliteEnabled && selectedRangeMinutes > 1
                ? 'SQLite storage is paused — showing in-memory 1m buffer only'
                : `Rolling 60-second RTT window · ${chartPoints.length} ${
                    chartPoints.length === 1 ? 'sample' : 'samples'
                  }`
            }
            emptyLabel={
              !sqliteEnabled && serverId !== '__proxy__'
                ? 'Enable SQLite storage under Settings to view per-server latency history'
                : 'No latency samples recorded in the selected window'
            }
            headerControls={
              <div className="flex items-center gap-0.5 bg-slate-100 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 p-1 text-xs">
                {RANGE_OPTIONS.map((opt) => {
                  const disabledOpt = !sqliteEnabled && opt.minutes > 1;
                  const activeOpt = selectedRangeMinutes === opt.minutes;
                  return (
                    <button
                      key={opt.minutes}
                      type="button"
                      disabled={disabledOpt}
                      title={
                        disabledOpt
                          ? 'Enable SQLite storage under Settings for longer timeframes'
                          : opt.titleLabel
                      }
                      onClick={() => setSelectedRangeMinutes(opt.minutes)}
                      className={`px-2 py-1 font-mono font-medium transition-colors whitespace-nowrap shrink-0 ${
                        disabledOpt
                          ? 'opacity-40 text-slate-400 cursor-not-allowed'
                          : activeOpt
                          ? 'bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 shadow-xs cursor-pointer'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 cursor-pointer'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            }
          />
        </div>
      )}
    </div>
  );
}

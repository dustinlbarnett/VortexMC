import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type {
  MemoryHistoryQueryResponse,
  ServerMemorySnapshot,
} from '../types/velocity';
import { MemoryChart } from './MemoryChart';

const RANGE_OPTIONS: Array<{ minutes: number; label: string; titleLabel: string }> = [
  { minutes: 1, label: '1m', titleLabel: 'Last 1m' },
  { minutes: 15, label: '15m', titleLabel: 'Last 15m' },
  { minutes: 60, label: '1h', titleLabel: 'Last 1h' },
  { minutes: 1440, label: '24h', titleLabel: 'Last 24h' },
  { minutes: 10080, label: '7d', titleLabel: 'Last 7d' },
];

function formatMemory(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return '0 MB';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${Math.round(mb)} MB`;
}

interface ServerMemoryTileProps {
  serverId: string;
  serverLabel: string;
  pluginName: 'vortexmc-proxy' | 'vortexmc-server';
  connected: boolean;
  currentMemory?: ServerMemorySnapshot | null;
  sqliteEnabled: boolean;
  onFetchMemoryHistory: (
    serverId: string,
    rangeMinutes: number
  ) => Promise<MemoryHistoryQueryResponse>;
}

export function ServerMemoryTile({
  serverId,
  serverLabel,
  pluginName,
  connected,
  currentMemory = null,
  sqliteEnabled,
  onFetchMemoryHistory,
}: ServerMemoryTileProps) {
  const [selectedRangeMinutes, setSelectedRangeMinutes] = useState<number>(15);
  const [showChart, setShowChart] = useState(false);
  const [queriedMemory, setQueriedMemory] = useState<MemoryHistoryQueryResponse | null>(null);

  useEffect(() => {
    if (!showChart && !sqliteEnabled) {
      return;
    }

    let cancelled = false;
    onFetchMemoryHistory(serverId, sqliteEnabled ? selectedRangeMinutes : 1)
      .then((res) => {
        if (!cancelled) {
          setQueriedMemory(res);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [
    serverId,
    selectedRangeMinutes,
    sqliteEnabled,
    currentMemory?.timestamp,
    showChart,
    onFetchMemoryHistory,
  ]);

  const activeRangeOpt =
    RANGE_OPTIONS.find((r) => r.minutes === selectedRangeMinutes) ?? RANGE_OPTIONS[1];

  const chartPoints = useMemo(() => {
    if (
      queriedMemory &&
      queriedMemory.serverId === serverId &&
      queriedMemory.rangeMinutes === (sqliteEnabled ? selectedRangeMinutes : 1)
    ) {
      return queriedMemory.points;
    }
    if (currentMemory) {
      return [
        {
          timestamp: currentMemory.timestamp,
          usedMb: currentMemory.usedMb,
          allocatedMb: currentMemory.allocatedMb,
          maxMb: currentMemory.maxMb,
        },
      ];
    }
    return [];
  }, [queriedMemory, serverId, selectedRangeMinutes, sqliteEnabled, currentMemory]);

  const sampleCount =
    queriedMemory &&
    queriedMemory.serverId === serverId &&
    queriedMemory.rangeMinutes === (sqliteEnabled ? selectedRangeMinutes : 1)
      ? queriedMemory.summary.sampleCount
      : chartPoints.length;

  const latestUsedMb =
    currentMemory?.usedMb ??
    (chartPoints.length > 0 ? chartPoints[chartPoints.length - 1].usedMb : null);
  const latestAllocatedMb =
    currentMemory?.allocatedMb ??
    (chartPoints.length > 0 ? chartPoints[chartPoints.length - 1].allocatedMb : null);
  const latestMaxMb =
    currentMemory?.maxMb ??
    (chartPoints.length > 0 ? chartPoints[chartPoints.length - 1].maxMb : null);
  const latestPercent =
    latestUsedMb !== null && latestMaxMb && latestMaxMb > 0
      ? Math.min(100, (latestUsedMb / latestMaxMb) * 100)
      : null;

  const usageTextClass =
    latestPercent === null
      ? 'text-slate-900 dark:text-slate-100'
      : latestPercent >= 90
      ? 'text-rose-600 dark:text-rose-400'
      : latestPercent >= 75
      ? 'text-amber-600 dark:text-amber-400'
      : 'text-slate-900 dark:text-slate-100';

  const barFillClass =
    latestPercent === null
      ? 'bg-slate-400'
      : latestPercent >= 90
      ? 'bg-rose-500'
      : latestPercent >= 75
      ? 'bg-amber-500'
      : 'bg-cyan-500';

  return (
    <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
      <div className="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
          <div className="flex items-center gap-2">
            <span>Memory Usage ({activeRangeOpt.titleLabel})</span>
            <span className="font-mono tabular-nums text-slate-500">
              ·{' '}
              {sampleCount > 0
                ? `${sampleCount} ${sampleCount === 1 ? 'sample' : 'samples'}`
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
          <div className="flex items-baseline gap-2 font-mono tabular-nums">
            <span className={`text-2xl font-semibold ${usageTextClass}`}>
              {latestUsedMb !== null ? formatMemory(latestUsedMb) : '—'}
            </span>
            {latestMaxMb !== null && (
              <span className="text-sm text-slate-500 dark:text-slate-400">
                / {formatMemory(latestMaxMb)}
              </span>
            )}
            {latestPercent !== null && (
              <span className="text-xs text-slate-500 dark:text-slate-400 ml-1">
                ({latestPercent.toFixed(1)}%)
              </span>
            )}
          </div>

          <div className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
            {latestAllocatedMb !== null
              ? `Allocated ${formatMemory(latestAllocatedMb)}${
                  queriedMemory && queriedMemory.summary.sampleCount > 1
                    ? ` · Peak ${formatMemory(queriedMemory.summary.peakUsedMb)}`
                    : ''
                }`
              : connected
              ? `Update ${pluginName} JAR to report JVM memory`
              : `Connect ${pluginName} to monitor memory`}
          </div>
        </div>

        {latestPercent !== null && (
          <svg
            viewBox="0 0 100 2"
            preserveAspectRatio="none"
            className="h-1.5 w-full block bg-slate-100 dark:bg-slate-800/90"
            aria-label={`Memory usage ${latestPercent.toFixed(1)}%`}
          >
            <rect
              x="0"
              y="0"
              width={Math.max(1, Math.min(100, latestPercent))}
              height="2"
              className={barFillClass.replace('bg-', 'fill-')}
            />
          </svg>
        )}
      </div>

      {showChart && (
        <div className="border-t border-slate-200 dark:border-slate-800/80">
          <MemoryChart
            embedded
            data={chartPoints}
            rangeMinutes={sqliteEnabled ? selectedRangeMinutes : 1}
            isOffline={!connected && chartPoints.length === 0}
            title={`${serverLabel} Memory (${activeRangeOpt.titleLabel})`}
            subtitle={
              sqliteEnabled && queriedMemory && queriedMemory.summary.sampleCount > 0
                ? `SQLite history (${queriedMemory.summary.sampleCount} ${
                    queriedMemory.summary.sampleCount === 1 ? 'sample' : 'samples'
                  } · Avg ${formatMemory(queriedMemory.summary.avgUsedMb)} · Peak ${formatMemory(
                    queriedMemory.summary.peakUsedMb
                  )})`
                : !sqliteEnabled
                ? 'SQLite storage is paused — showing in-memory 1m buffer only'
                : `JVM heap snapshots · ${chartPoints.length} ${
                    chartPoints.length === 1 ? 'sample' : 'samples'
                  }`
            }
            emptyLabel={
              connected
                ? `No memory samples recorded yet — make sure this server is running the updated ${pluginName} JAR`
                : `Connect ${pluginName} to record memory usage history`
            }
            headerControls={
              <div className="flex items-center gap-0.5 bg-slate-100 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 p-1 text-xs">
                {RANGE_OPTIONS.map((opt) => {
                  const disabledOpt = !sqliteEnabled && opt.minutes > 1;
                  const activeOpt = (sqliteEnabled ? selectedRangeMinutes : 1) === opt.minutes;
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

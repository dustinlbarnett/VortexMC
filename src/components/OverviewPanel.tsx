import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Link2,
  Package,
  PauseCircle,
  Plus,
  RefreshCw,
  Server,
} from 'lucide-react';
import type { LatencyHistoryQueryResponse, VelocityDashboardState } from '../types/velocity';
import { evaluatePluginRuntimeStatus } from '../utils/pluginRuntime';
import { LatencyChart } from './LatencyChart';
import { TruncatedText } from './TruncatedText';

interface OverviewPanelProps {
  state: VelocityDashboardState;
  onProbeProxy: () => Promise<unknown>;
  onPingNode: (id: string) => Promise<unknown>;
  onCheckAllUpdates: () => Promise<unknown>;
  onUpdatePlugin: (slug: string) => Promise<unknown>;
  onNavigate: (tab: 'nodes' | 'players' | 'plugins' | 'settings') => void;
  onOpenVelocityDetail: (tab?: 'bridge' | 'toml') => void;
  onOpenNodeDetail: (nodeId: string, tab?: 'bridge' | 'config') => void;
  onOpenAddVelocityWizard: () => void;
  onOpenAddMinecraftServer: () => void;
  onRevealBridgeToken: () => Promise<{ token: string; bridgeUrl: string }>;
  onDownloadBridgeAsset: (kind: 'jar' | 'bundle' | 'config', filename: string) => Promise<void>;
  onFetchLatencyHistory: (serverId: string, rangeMinutes: number) => Promise<LatencyHistoryQueryResponse>;
}

const ONE_MINUTE_MS = 60_000;
const RANGE_OPTIONS: Array<{ minutes: number; label: string; titleLabel: string }> = [
  { minutes: 1, label: '1m', titleLabel: 'Last 1 Minute' },
  { minutes: 15, label: '15m', titleLabel: 'Last 15 Minutes' },
  { minutes: 60, label: '1h', titleLabel: 'Last 1 Hour' },
  { minutes: 1440, label: '24h', titleLabel: 'Last 24 Hours' },
  { minutes: 10080, label: '7d', titleLabel: 'Last 7 Days' },
];

export function formatUptime(seconds: number): string {
  if (seconds <= 0) return '0s';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

export function OverviewPanel({
  state,
  onProbeProxy,
  onPingNode,
  onCheckAllUpdates,
  onUpdatePlugin,
  onNavigate,
  onOpenVelocityDetail,
  onOpenNodeDetail,
  onOpenAddVelocityWizard,
  onOpenAddMinecraftServer,
  onRevealBridgeToken,
  onDownloadBridgeAsset,
  onFetchLatencyHistory,
}: OverviewPanelProps) {
  const {
    proxyConfigured,
    config,
    status,
    uptimeSeconds,
    lastProbeAt,
    metrics,
    latencyHistory,
    backends,
    players,
    events,
    plugins,
    velocityUpdate,
    lastProbeError,
    bridge,
    latestNodeBridgeVersion,
    telemetryStorage,
  } = state;

  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingSlug, setUpdatingSlug] = useState<string | null>(null);
  const [probingProxy, setProbingProxy] = useState(false);
  const [pingingNodeId, setPingingNodeId] = useState<string | null>(null);
  const [copiedItem, setCopiedItem] = useState<'url' | 'token' | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [downloadingKind, setDownloadingKind] = useState<'jar' | 'bundle' | 'config' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selectedLatencyServer, setSelectedLatencyServer] = useState<string>('all');
  const [selectedRangeMinutes, setSelectedRangeMinutes] = useState<number>(1);
  const [queriedLatency, setQueriedLatency] = useState<LatencyHistoryQueryResponse | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 10_000);
    return () => window.clearInterval(id);
  }, []);

  // Reset server filter cleanly if a previously selected server is removed/unconfigured
  useEffect(() => {
    if (
      (selectedLatencyServer === '__proxy__' && !proxyConfigured) ||
      (selectedLatencyServer !== 'all' &&
        selectedLatencyServer !== '__proxy__' &&
        !backends.some((b) => b.id === selectedLatencyServer))
    ) {
      setSelectedLatencyServer('all');
    }
  }, [backends, proxyConfigured, selectedLatencyServer]);

  const sqliteEnabled = telemetryStorage?.sqliteEnabled ?? true;

  // Query SQLite latency history whenever SQLite is active (or user selects a specific backend/window)
  useEffect(() => {
    const shouldUseLiveBufferOnly =
      selectedLatencyServer === '__proxy__' && selectedRangeMinutes === 1;
    if (shouldUseLiveBufferOnly || !sqliteEnabled) {
      return;
    }

    let cancelled = false;
    onFetchLatencyHistory(selectedLatencyServer, selectedRangeMinutes)
      .then((res) => {
        if (!cancelled) {
          setQueriedLatency(res);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [
    sqliteEnabled,
    selectedLatencyServer,
    selectedRangeMinutes,
    lastProbeAt,
    backends.length,
    onFetchLatencyHistory,
  ]);

  const outdatedPlugins = plugins.filter((p) => p.updateAvailable);
  const connectedNodeBridgeBackends = backends.filter((b) => b.nodeBridge?.connected);
  const outdatedNodeBridges = connectedNodeBridgeBackends.filter((b) => b.nodeBridge?.updateAvailable);
  const hasAnyOutdated =
    velocityUpdate.outdated ||
    outdatedPlugins.length > 0 ||
    bridge.updateAvailable ||
    outdatedNodeBridges.length > 0;

  const handleCopyUrl = async () => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(bridge.bridgeUrl);
      setCopiedItem('url');
      window.setTimeout(() => setCopiedItem((prev) => (prev === 'url' ? null : prev)), 2000);
    } catch {
      setCopyError('Clipboard unavailable — open your Velocity server under Servers to copy manually.');
    }
  };

  const handleCopyToken = async () => {
    setCopyError(null);
    try {
      const { token } = await onRevealBridgeToken();
      await navigator.clipboard.writeText(token);
      setCopiedItem('token');
      window.setTimeout(() => setCopiedItem((prev) => (prev === 'token' ? null : prev)), 2000);
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Unable to copy bridge token');
    }
  };

  const handleDownload = async (kind: 'jar' | 'bundle' | 'config', filename: string) => {
    setDownloadingKind(kind);
    try {
      await onDownloadBridgeAsset(kind, filename);
    } finally {
      setDownloadingKind(null);
    }
  };

  const handlePingProxy = async () => {
    setProbingProxy(true);
    try {
      await onProbeProxy();
      setNowMs(Date.now());
    } finally {
      setProbingProxy(false);
    }
  };

  const handlePingBackend = async (id: string) => {
    setPingingNodeId(id);
    try {
      await onPingNode(id);
      setNowMs(Date.now());
    } finally {
      setPingingNodeId(null);
    }
  };

  // Fleet-wide server status across configured Velocity proxy + all added Minecraft servers
  const totalServersCount = (proxyConfigured ? 1 : 0) + backends.length;
  const velocityReachable = proxyConfigured && status === 'online';
  const onlineBackendsCount = backends.filter((b) => b.status === 'online').length;
  const degradedBackendsCount = backends.filter((b) => b.status === 'degraded').length;
  const reachableBackendsCount = onlineBackendsCount + degradedBackendsCount;
  const onlineServersCount = (velocityReachable ? 1 : 0) + reachableBackendsCount;
  const offlineServersCount = totalServersCount - onlineServersCount;

  const fleetStatusMeta = (() => {
    if (totalServersCount === 0) {
      return {
        label: 'No Servers',
        color: 'text-slate-600 dark:text-slate-400',
        Icon: Server,
      };
    }
    if (onlineServersCount === totalServersCount) {
      return {
        label: 'All Online',
        color: 'text-emerald-600 dark:text-emerald-400',
        Icon: CheckCircle2,
      };
    }
    if (status === 'paused' && backends.length === 0) {
      return {
        label: 'Paused',
        color: 'text-slate-600 dark:text-slate-400',
        Icon: PauseCircle,
      };
    }
    if (onlineServersCount > 0) {
      return {
        label: 'Partial Online',
        color: 'text-amber-600 dark:text-amber-400',
        Icon: AlertTriangle,
      };
    }
    return {
      label: status === 'pending' ? 'Checking' : 'Offline',
      color: status === 'pending' ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400',
      Icon: status === 'pending' ? RefreshCw : AlertTriangle,
    };
  })();
  const FleetStatusIcon = fleetStatusMeta.Icon;

  // Total connected players across proxy / added servers without double-counting proxied players
  const backendPlayersTotal = backends.reduce(
    (sum, b) => sum + (b.status !== 'offline' ? b.onlinePlayers : 0),
    0
  );
  const backendMaxTotal = backends.reduce((sum, b) => sum + (b.maxPlayers || 0), 0);
  const totalConnectedPlayers =
    proxyConfigured && status === 'online'
      ? Math.max(metrics.onlinePlayers, backendPlayersTotal)
      : backendPlayersTotal;
  const totalMaxPlayers =
    proxyConfigured && metrics.maxPlayers > 0 ? metrics.maxPlayers : backendMaxTotal;
  const capacityPct =
    totalMaxPlayers > 0
      ? Math.min(100, Math.round((totalConnectedPlayers / totalMaxPlayers) * 100))
      : 0;

  // Bridge connections across configured Velocity + added Minecraft servers
  const connectedNodeBridges = backends.filter((b) => b.nodeBridge?.connected).length;
  const connectedBridgesCount = (proxyConfigured && bridge.connected ? 1 : 0) + connectedNodeBridges;

  // Last 1 minute latency calculation (60-second rolling window)
  const lastMinuteSamples = useMemo(() => {
    const referenceNow = Math.max(nowMs, lastProbeAt ?? 0);
    const cutoff = referenceNow - ONE_MINUTE_MS;
    return latencyHistory.filter((pt) => pt.timestamp >= cutoff);
  }, [latencyHistory, nowMs, lastProbeAt]);

  const lastMinuteStats = useMemo(() => {
    if (lastMinuteSamples.length > 0) {
      const avg =
        lastMinuteSamples.reduce((sum, pt) => sum + pt.avgMs, 0) / lastMinuteSamples.length;
      const sorted = [...lastMinuteSamples].map((pt) => pt.avgMs).sort((a, b) => a - b);
      const p95 = sorted[Math.floor((sorted.length - 1) * 0.95)] ?? avg;
      const peak = sorted[sorted.length - 1] ?? avg;
      return {
        avg,
        p95,
        peak,
        source: 'proxy' as const,
        sampleCount: lastMinuteSamples.length,
      };
    }

    const onlineServerLatencies = backends
      .filter((b) => b.status !== 'offline' && b.latencyMs > 0)
      .map((b) => b.latencyMs);

    if (onlineServerLatencies.length > 0) {
      const avg =
        onlineServerLatencies.reduce((sum, ms) => sum + ms, 0) / onlineServerLatencies.length;
      const peak = Math.max(...onlineServerLatencies);
      return {
        avg,
        p95: peak,
        peak,
        source: 'servers' as const,
        sampleCount: onlineServerLatencies.length,
      };
    }

    return null;
  }, [lastMinuteSamples, backends]);

  const pluginRuntimeRows = useMemo(() => {
    const sorted = [...plugins].sort(
      (a, b) => Number(b.updateAvailable) - Number(a.updateAvailable)
    );
    return sorted.map((plugin) => ({
      plugin,
      runtime: evaluatePluginRuntimeStatus(plugin, bridge.connected, bridge.remotePlugins),
    }));
  }, [plugins, bridge.connected, bridge.remotePlugins]);

  const hasPendingPluginRestart = useMemo(
    () =>
      bridge.connected &&
      (pluginRuntimeRows.some((row) => row.runtime.needsRestart) ||
        state.pendingPluginRemovals.length > 0),
    [bridge.connected, pluginRuntimeRows, state.pendingPluginRemovals.length]
  );

  const proxyStatusRow = {
    online: { label: 'Online', className: 'text-emerald-600 dark:text-emerald-400' },
    pending: { label: 'Checking', className: 'text-amber-600 dark:text-amber-400' },
    paused: { label: 'Paused', className: 'text-slate-500 dark:text-slate-400' },
    unreachable: { label: 'Offline', className: 'text-rose-600 dark:text-rose-400' },
  }[status];

  return (
    <div className="space-y-6">
      {proxyConfigured && !bridge.connected && (
        <div className="bg-white dark:bg-[#111724] border border-amber-300/80 dark:border-amber-700/60 p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1 max-w-2xl">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Link2 className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>Pair Your Velocity Server via Management Bridge</span>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Install <span className="font-mono">VortexMCBridge</span> in your Velocity <span className="font-mono">plugins/</span> directory and place <span className="font-mono">config.properties</span> inside <span className="font-mono">plugins/vortexmc-bridge/</span> to enable full server control (live console, player kick/transfer, plugin deployment, and config reload).
              </p>
            </div>

            <button
              type="button"
              onClick={() => onOpenVelocityDetail('bridge')}
              className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Configure Velocity Bridge →
            </button>
          </div>

          {copyError && (
            <div className="text-xs text-rose-700 dark:text-rose-300">{copyError}</div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {bridge.hasPrebuiltJar && (
              <button
                type="button"
                disabled={downloadingKind !== null}
                onClick={() => handleDownload('jar', 'vortexmc-bridge.jar')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                {downloadingKind === 'jar' ? 'Downloading...' : 'Download Plugin JAR'}
              </button>
            )}
            <button
              type="button"
              disabled={downloadingKind !== null}
              onClick={() => handleDownload('bundle', 'vortexmc-bridge-kit.zip')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                bridge.hasPrebuiltJar
                  ? 'bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white'
              } disabled:opacity-60`}
            >
              <Download className="w-3.5 h-3.5" />
              {downloadingKind === 'bundle' ? 'Packing ZIP...' : 'Download Bridge Kit (.zip)'}
            </button>
            <button
              type="button"
              disabled={downloadingKind !== null}
              onClick={() => handleDownload('config', 'config.properties')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-60 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              config.properties
            </button>
            <button
              type="button"
              onClick={handleCopyUrl}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
            >
              {copiedItem === 'url' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedItem === 'url' ? 'Copied URL' : 'Copy Bridge URL'}
            </button>
            <button
              type="button"
              onClick={handleCopyToken}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
            >
              {copiedItem === 'token' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedItem === 'token' ? 'Copied Token' : 'Copy Bridge Token'}
            </button>
          </div>
        </div>
      )}

      {proxyConfigured && lastProbeError && status === 'unreachable' && (
        <div className="flex items-center justify-between gap-4 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 px-4 py-3 text-sm text-rose-800 dark:text-rose-200">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>
              Velocity proxy unreachable at <span className="font-mono">{config.host}:{config.port}</span>: {lastProbeError}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpenVelocityDetail('bridge')}
            className="text-xs font-medium text-rose-800 dark:text-rose-200 underline underline-offset-4 hover:text-rose-950 dark:hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            Velocity Settings
          </button>
        </div>
      )}

      {/* 4-Column Primary KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
            <span>Servers Online</span>
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors cursor-pointer"
            >
              Manage Servers
            </button>
          </div>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-2xl font-semibold text-slate-900 dark:text-slate-100">
                {onlineServersCount}
              </span>
              <span className="text-sm text-slate-500">/ {totalServersCount}</span>
            </div>
            <span className={`inline-flex items-center gap-1 text-xs font-medium ${fleetStatusMeta.color}`}>
              <FleetStatusIcon className="w-3.5 h-3.5 shrink-0" />
              {fleetStatusMeta.label}
            </span>
          </div>
          <div className="mt-3 text-xs text-slate-600 dark:text-slate-400 truncate">
            {totalServersCount === 0
              ? 'No Velocity proxy or Minecraft servers added'
              : proxyConfigured
              ? `Velocity: ${proxyStatusRow.label} · ${backends.length} Minecraft ${
                  backends.length === 1 ? 'server' : 'servers'
                }${degradedBackendsCount > 0 ? ` · ${degradedBackendsCount} degraded` : ''}`
              : `${backends.length} Minecraft ${backends.length === 1 ? 'server' : 'servers'}${
                  degradedBackendsCount > 0 ? ` · ${degradedBackendsCount} degraded` : ''
                }`}
          </div>
        </div>

        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
            <span>Total Connected Players</span>
            <button
              type="button"
              onClick={() => onNavigate('players')}
              className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors cursor-pointer"
            >
              Manage Players
            </button>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-slate-900 dark:text-slate-100">
              {totalConnectedPlayers}
            </span>
            <span className="text-sm text-slate-500">/ {totalMaxPlayers}</span>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <div className="flex-1 h-1.5 bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${capacityPct}%` }}
              />
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
              {capacityPct}%
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
            <span>Latency (Last 1m)</span>
            <span className="font-mono tabular-nums">
              {lastMinuteStats
                ? `${lastMinuteStats.sampleCount} ${
                    lastMinuteStats.source === 'proxy'
                      ? lastMinuteStats.sampleCount === 1
                        ? 'sample'
                        : 'samples'
                      : lastMinuteStats.sampleCount === 1
                      ? 'server'
                      : 'servers'
                  }`
                : 'No samples'}
            </span>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 font-mono tabular-nums">
            <span
              className={`text-2xl font-semibold ${
                !lastMinuteStats
                  ? 'text-slate-900 dark:text-slate-100'
                  : lastMinuteStats.avg > 100
                  ? 'text-rose-600 dark:text-rose-400'
                  : lastMinuteStats.avg > 60
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {lastMinuteStats ? lastMinuteStats.avg.toFixed(1) : '—'}
            </span>
            {lastMinuteStats && (
              <span className="text-sm text-slate-500 dark:text-slate-400">ms</span>
            )}
          </div>
          <div className="mt-3 text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
            {lastMinuteStats
              ? `P95 ${lastMinuteStats.p95.toFixed(1)}ms · Peak ${lastMinuteStats.peak.toFixed(1)}ms`
              : 'Waiting for 1-minute latency window'}
          </div>
        </div>

        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
            <span>Bridge Connections</span>
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors cursor-pointer"
            >
              Configure Bridges
            </button>
          </div>
          <div className="mt-2 flex items-baseline gap-1.5 font-mono tabular-nums">
            <span className="text-2xl font-semibold text-slate-900 dark:text-slate-100">
              {connectedBridgesCount}
            </span>
            <span className="text-sm text-slate-500">/ {totalServersCount} paired</span>
          </div>
          <div className="mt-3 text-xs text-slate-600 dark:text-slate-400 truncate">
            {totalServersCount === 0
              ? 'Add a server to configure bridges'
              : proxyConfigured
              ? `Velocity: ${bridge.connected ? 'Online' : 'Offline'} · Nodes: ${connectedNodeBridges}/${backends.length}`
              : `Nodes: ${connectedNodeBridges}/${backends.length}`}
          </div>
        </div>
      </div>

      {/* Primary Fleet Status Section: Velocity + All Added Minecraft Servers */}
      <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Server Status
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Live health, player count, bridge link, and latest response time for every configured server
              </p>
            </div>
          </div>

          <div className="flex items-center gap-4 text-xs">
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
              {onlineServersCount} online · {offlineServersCount} offline
            </span>
            {!proxyConfigured && (
              <button
                type="button"
                onClick={onOpenAddVelocityWizard}
                className="font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
              >
                + Add Velocity Proxy
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className="font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Open Servers →
            </button>
          </div>
        </div>

        {totalServersCount === 0 ? (
          <div className="p-8 text-center space-y-4">
            <div className="space-y-1 max-w-md mx-auto">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                No Velocity proxy or Minecraft servers added yet
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Add a Velocity proxy or register a Minecraft server to start live health monitoring, player tracking, and bridge management.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={onOpenAddVelocityWizard}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 transition-colors cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Velocity Proxy
              </button>
              <button
                type="button"
                onClick={onOpenAddMinecraftServer}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Minecraft Server
              </button>
            </div>
          </div>
        ) : (
        <>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800/80 text-xs text-slate-600 dark:text-slate-400">
                <th className="py-3 px-5 font-medium w-[260px] min-w-[260px] max-w-[260px]">Server</th>
                <th className="py-3 px-3 font-medium">Type</th>
                <th className="py-3 px-3 font-medium">Endpoint</th>
                <th className="py-3 px-3 font-medium">Status</th>
                <th className="py-3 px-3 font-medium">Bridge</th>
                <th className="py-3 px-3 font-medium text-right">Players</th>
                <th className="py-3 px-3 font-medium text-right">Latency</th>
                <th className="py-3 px-5 font-medium text-right">Check</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/80 dark:divide-slate-800/70">
              {/* Velocity Proxy Row */}
              {proxyConfigured && (
              <tr className="bg-emerald-50/20 dark:bg-emerald-950/10 hover:bg-emerald-50/45 dark:hover:bg-emerald-950/20 transition-colors">
                <td className="py-3.5 px-5 w-[260px] min-w-[260px] max-w-[260px]">
                  <button
                    type="button"
                    onClick={() => onOpenVelocityDetail('bridge')}
                    className="w-full text-left cursor-pointer hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors group"
                  >
                    <TruncatedText
                      text={config.name}
                      className="font-medium text-slate-900 dark:text-slate-100 group-hover:text-emerald-700 dark:group-hover:text-emerald-300 group-hover:underline underline-offset-4"
                    />
                    <TruncatedText
                      text={
                        lastProbeError
                          ? lastProbeError
                          : config.motd || config.version || 'Velocity Reverse Proxy'
                      }
                      className="text-xs text-slate-500"
                    />
                  </button>
                </td>
                <td className="py-3.5 px-3">
                  <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                    Velocity Proxy
                  </span>
                </td>
                <td className="py-3.5 px-3 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                  {config.host}:{config.port}
                </td>
                <td className="py-3.5 px-3">
                  <div className={`text-xs font-medium ${proxyStatusRow.className}`}>
                    {proxyStatusRow.label}
                  </div>
                  {status === 'online' && uptimeSeconds > 0 && (
                    <div className="text-[11px] font-mono tabular-nums text-slate-500">
                      Up {formatUptime(uptimeSeconds)}
                    </div>
                  )}
                </td>
                <td className="py-3.5 px-3">
                  <div
                    className={`text-xs font-medium ${
                      bridge.connected
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {bridge.connected ? 'Bridge Online' : 'Not Connected'}
                  </div>
                  {bridge.connected && bridge.updateAvailable ? (
                    <button
                      type="button"
                      onClick={() => onOpenVelocityDetail('bridge')}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400 hover:underline font-mono tabular-nums mt-0.5 whitespace-nowrap cursor-pointer"
                    >
                      <ArrowUpCircle className="w-3 h-3 shrink-0" />
                      <span>Update v{bridge.latestPluginVersion}</span>
                    </button>
                  ) : bridge.connected && bridge.pluginVersion ? (
                    <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5 whitespace-nowrap">
                      v{bridge.pluginVersion} · Current
                    </div>
                  ) : null}
                </td>
                <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                  {metrics.onlinePlayers} / {metrics.maxPlayers}
                </td>
                <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                  {status === 'online' && metrics.avgLatencyMs > 0
                    ? `${metrics.avgLatencyMs.toFixed(1)} ms`
                    : '—'}
                </td>
                <td className="py-3.5 px-5 text-right">
                  <button
                    type="button"
                    disabled={probingProxy}
                    onClick={handlePingProxy}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${probingProxy ? 'animate-spin' : ''}`} />
                    Ping
                  </button>
                </td>
              </tr>
              )}

              {/* Added Minecraft Servers */}
              {backends.map((node) => (
                <tr key={node.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/25 transition-colors">
                  <td className="py-3.5 px-5 w-[260px] min-w-[260px] max-w-[260px]">
                    <button
                      type="button"
                      onClick={() => onOpenNodeDetail(node.id, 'bridge')}
                      className="w-full text-left cursor-pointer transition-colors group"
                    >
                      <TruncatedText
                        text={node.name}
                        className="font-medium text-slate-900 dark:text-slate-100 group-hover:text-emerald-700 dark:group-hover:text-emerald-300 group-hover:underline underline-offset-4"
                      />
                      <TruncatedText
                        text={node.lastError ? node.lastError : node.motd || node.version || 'No MOTD'}
                        className="text-xs text-slate-500"
                      />
                    </button>
                  </td>
                  <td className="py-3.5 px-3">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      Minecraft Server
                    </span>
                  </td>
                  <td className="py-3.5 px-3 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                    {node.host}:{node.port}
                  </td>
                  <td className="py-3.5 px-3">
                    <span
                      className={`text-xs font-medium ${
                        node.status === 'online'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : node.status === 'degraded'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {node.status === 'online' ? 'Online' : node.status === 'degraded' ? 'Degraded' : 'Offline'}
                    </span>
                  </td>
                  <td className="py-3.5 px-3">
                    <div
                      className={`text-xs font-medium ${
                        node.nodeBridge?.connected
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {node.nodeBridge?.connected ? 'Streaming Live' : 'Not Connected'}
                    </div>
                    {node.nodeBridge?.connected && node.nodeBridge.updateAvailable ? (
                      <button
                        type="button"
                        onClick={() => onOpenNodeDetail(node.id, 'bridge')}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400 hover:underline font-mono tabular-nums mt-0.5 whitespace-nowrap cursor-pointer"
                      >
                        <ArrowUpCircle className="w-3 h-3 shrink-0" />
                        <span>Update v{node.nodeBridge.latestPluginVersion}</span>
                      </button>
                    ) : node.nodeBridge?.connected && node.nodeBridge.pluginVersion ? (
                      <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5 whitespace-nowrap">
                        v{node.nodeBridge.pluginVersion} · Current
                      </div>
                    ) : null}
                  </td>
                  <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                    {node.onlinePlayers} / {node.maxPlayers}
                  </td>
                  <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                    {node.status === 'offline' ? '—' : `${node.latencyMs.toFixed(1)} ms`}
                  </td>
                  <td className="py-3.5 px-5 text-right">
                    <button
                      type="button"
                      disabled={pingingNodeId === node.id}
                      onClick={() => handlePingBackend(node.id)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${pingingNodeId === node.id ? 'animate-spin' : ''}`} />
                      Ping
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {totalServersCount > 0 && backends.length === 0 && (
          <div className="px-5 py-3.5 border-t border-slate-200/80 dark:border-slate-800/70 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
            <span>
              Add standard Paper, Spigot, Purpur, or Folia servers in <span className="font-medium">Servers</span> to monitor their status and player counts here.
            </span>
            <button
              type="button"
              onClick={onOpenAddMinecraftServer}
              className="font-medium text-emerald-600 dark:text-emerald-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Add Server
            </button>
          </div>
        )}
        </>
        )}
      </section>

      {/* Latency History + Live Event Stream */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7">
          {(() => {
            const activeRangeOpt =
              RANGE_OPTIONS.find((r) => r.minutes === selectedRangeMinutes) ?? RANGE_OPTIONS[0];
            const usingQueriedSeries =
              sqliteEnabled &&
              !(selectedLatencyServer === '__proxy__' && selectedRangeMinutes === 1) &&
              queriedLatency !== null &&
              queriedLatency.serverId === selectedLatencyServer &&
              queriedLatency.rangeMinutes === selectedRangeMinutes;

            const chartData = usingQueriedSeries ? queriedLatency.points : lastMinuteSamples;
            const selectedServerLabel =
              selectedLatencyServer === 'all'
                ? 'All Servers'
                : selectedLatencyServer === '__proxy__'
                ? config.name
                : backends.find((b) => b.id === selectedLatencyServer)?.name ?? selectedLatencyServer;

            const chartSubtitle = usingQueriedSeries
              ? `${selectedServerLabel} · SQLite history (${queriedLatency.summary.sampleCount} ${
                  queriedLatency.summary.sampleCount === 1 ? 'sample' : 'samples'
                }${
                  queriedLatency.summary.sampleCount > 0
                    ? ` · Min ${queriedLatency.summary.minMs.toFixed(1)}ms · Max ${queriedLatency.summary.maxMs.toFixed(1)}ms`
                    : ''
                })`
              : !sqliteEnabled && selectedRangeMinutes > 1
              ? 'SQLite storage is paused — showing in-memory 1m buffer only'
              : `Rolling 60-second RTT window · ${lastMinuteSamples.length} ${
                  lastMinuteSamples.length === 1 ? 'sample' : 'samples'
                }${
                  lastProbeAt
                    ? ` · Last check ${new Date(lastProbeAt).toLocaleTimeString([], {
                        hour12: false,
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}`
                    : ''
                }`;

            return (
              <LatencyChart
                data={chartData}
                rangeMinutes={selectedRangeMinutes}
                isOffline={status === 'paused' && chartData.length === 0}
                title={`Latency (${activeRangeOpt.titleLabel})`}
                subtitle={chartSubtitle}
                emptyLabel={
                  !sqliteEnabled && selectedLatencyServer !== '__proxy__' && selectedLatencyServer !== 'all'
                    ? 'Enable SQLite storage under Settings to view per-server latency history'
                    : 'No latency samples recorded in the selected window'
                }
                headerControls={
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label="Select server for latency chart"
                      value={selectedLatencyServer}
                      onChange={(e) => setSelectedLatencyServer(e.target.value)}
                      className="px-2.5 py-1.5 text-xs bg-slate-100 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-emerald-500 cursor-pointer"
                    >
                      <option value="all">All Servers</option>
                      {proxyConfigured && (
                        <option value="__proxy__">Velocity: {config.name}</option>
                      )}
                      {backends.map((b) => (
                        <option key={b.id} value={b.id}>
                          Server: {b.name}
                        </option>
                      ))}
                    </select>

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

                    {!sqliteEnabled && (
                      <button
                        type="button"
                        onClick={() => onNavigate('settings')}
                        className="px-2.5 py-1.5 text-xs font-medium bg-slate-100 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 hover:border-emerald-500/60 hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors whitespace-nowrap cursor-pointer"
                      >
                        Storage Settings
                      </button>
                    )}
                  </div>
                }
              />
            );
          })()}
        </div>

        <div className="lg:col-span-5 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Activity className="w-4 h-4 text-slate-500 dark:text-slate-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Live Event Stream</h2>
            </div>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              {events.length} events
            </span>
          </div>

          <div className="divide-y divide-slate-200/80 dark:divide-slate-800/70 max-h-80 overflow-y-auto flex-1">
            {events.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                No events recorded yet.
              </div>
            ) : (
              events.slice(0, 14).map((evt) => (
                <div key={evt.id} className="px-5 py-2.5 text-xs flex items-start gap-3">
                  <span className="font-mono tabular-nums text-slate-500 shrink-0 pt-0.5">
                    {new Date(evt.timestamp).toLocaleTimeString([], {
                      hour12: false,
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                  <div className="min-w-0 flex-1">
                    <span
                      className={`font-medium mr-1.5 ${
                        evt.severity === 'success'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : evt.severity === 'warning'
                          ? 'text-amber-600 dark:text-amber-400'
                          : evt.severity === 'error'
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-sky-600 dark:text-sky-400'
                      }`}
                    >
                      {evt.category.charAt(0).toUpperCase() + evt.category.slice(1)} ·
                    </span>
                    <span className="text-slate-700 dark:text-slate-300 break-words">{evt.message}</span>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800/80 flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
            <span className="truncate">
              {bridge.connected
                ? `${players.length} tracked players via Velocity`
                : 'Pair Bridge for live player tracking'}
            </span>
            <button
              type="button"
              onClick={() => onNavigate('players')}
              className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 font-medium whitespace-nowrap shrink-0 cursor-pointer"
            >
              Players →
            </button>
          </div>
        </div>
      </div>

      {/* Software & Plugin Update Compliance Section */}
      <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            {hasAnyOutdated ? (
              <ArrowUpCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Velocity &amp; Plugin Update Status
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                {!proxyConfigured
                  ? 'No Velocity proxy configured'
                  : !velocityUpdate.currentVersion
                  ? 'Awaiting Velocity version from bridge or health check'
                  : velocityUpdate.outdated
                  ? 'Velocity server update available'
                  : 'Velocity server is up to date'}{' '}
                ·{' '}
                {plugins.length === 0
                  ? 'No Hangar plugins installed'
                  : outdatedPlugins.length > 0
                  ? `${outdatedPlugins.length} Hangar plugin${outdatedPlugins.length === 1 ? '' : 's'} out of date`
                  : `All ${plugins.length} Hangar plugins up to date`}
                {(bridge.updateAvailable || outdatedNodeBridges.length > 0) &&
                  ` · Bridge update available`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {velocityUpdate.checkedAt && (
              <span className="hidden sm:inline text-xs font-mono tabular-nums text-slate-500">
                Checked{' '}
                {new Date(velocityUpdate.checkedAt).toLocaleTimeString([], {
                  hour12: false,
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            )}
            <button
              type="button"
              disabled={checkingUpdates}
              onClick={async () => {
                setCheckingUpdates(true);
                try {
                  await onCheckAllUpdates();
                } finally {
                  setCheckingUpdates(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
              {checkingUpdates ? 'Checking...' : 'Check Updates'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800/80">
          {/* Left: Velocity Proxy Core */}
          <div className="lg:col-span-5 p-5 flex flex-col justify-between gap-4">
            {!proxyConfigured ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Velocity Proxy Core</span>
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Not added</span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  No Velocity proxy has been added yet. Add a Velocity proxy when you are ready to monitor proxy status, bridge telemetry, and PaperMC releases.
                </p>
                {onOpenAddVelocityWizard && (
                  <button
                    type="button"
                    onClick={onOpenAddVelocityWizard}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Velocity Proxy
                  </button>
                )}
                {backends.length > 0 && (
                  <div className="divide-y divide-slate-200/80 dark:divide-slate-800/70 text-xs pt-1">
                    <div className="py-2 flex items-center justify-between gap-3">
                      <span className="text-slate-600 dark:text-slate-400">Minecraft Node Bridges</span>
                      {connectedNodeBridgeBackends.length === 0 ? (
                        <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          No nodes connected (v{latestNodeBridgeVersion})
                        </span>
                      ) : outdatedNodeBridges.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => onNavigate('nodes')}
                          className="inline-flex items-center gap-1 font-mono tabular-nums font-medium text-amber-600 dark:text-amber-400 hover:underline whitespace-nowrap cursor-pointer"
                        >
                          <ArrowUpCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            {outdatedNodeBridges.length}/{connectedNodeBridgeBackends.length} outdated (v{latestNodeBridgeVersion})
                          </span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1 font-mono tabular-nums font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            All {connectedNodeBridgeBackends.length} current (v{latestNodeBridgeVersion})
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <>
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-400">Velocity Proxy Core</span>
                    {velocityUpdate.error ? (
                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Check unavailable</span>
                    ) : !velocityUpdate.currentVersion ? (
                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Not checked yet</span>
                    ) : /^Velocity\s+1\.\d+/i.test(velocityUpdate.currentVersion) ? (
                      <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Protocol range only</span>
                    ) : velocityUpdate.outdated ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400">
                        <ArrowUpCircle className="w-3.5 h-3.5" />
                        Out of date
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Up to date
                      </span>
                    )}
                  </div>

                  <div className="divide-y divide-slate-200/80 dark:divide-slate-800/70 text-xs">
                    <div className="py-2 flex items-center justify-between gap-3">
                      <span className="text-slate-600 dark:text-slate-400">Reported Version</span>
                      <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate">
                        {velocityUpdate.currentVersion || '—'}
                      </span>
                    </div>
                    {/^Velocity\s+1\.\d+/i.test(velocityUpdate.currentVersion) && (
                      <div className="py-2 text-[11px] text-slate-500 dark:text-slate-400">
                        Public status pings report supported Minecraft client versions, not your Velocity build. Pair the Management Bridge to verify your exact Velocity JAR version.
                      </div>
                    )}
                    <div className="py-2 flex items-center justify-between gap-3">
                      <span className="text-slate-600 dark:text-slate-400">Latest PaperMC Release</span>
                      <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                        {velocityUpdate.latestVersion ? `Velocity ${velocityUpdate.latestVersion}` : '—'}
                      </span>
                    </div>
                    {velocityUpdate.latestBranchVersion &&
                      velocityUpdate.latestBranchVersion !== velocityUpdate.latestVersion && (
                        <div className="py-2 flex items-center justify-between gap-3">
                          <span className="text-slate-600 dark:text-slate-400">Latest Matching Branch</span>
                          <span className="font-mono tabular-nums text-slate-700 dark:text-slate-300">
                            Velocity {velocityUpdate.latestBranchVersion}
                          </span>
                        </div>
                      )}
                    <div className="py-2 flex items-center justify-between gap-3">
                      <span className="text-slate-600 dark:text-slate-400">VortexMCBridge</span>
                      {!bridge.connected ? (
                        <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Not connected (v{bridge.latestPluginVersion})
                        </span>
                      ) : bridge.updateAvailable ? (
                        <button
                          type="button"
                          onClick={() => onOpenVelocityDetail('bridge')}
                          className="inline-flex items-center gap-1 font-mono tabular-nums font-medium text-amber-600 dark:text-amber-400 hover:underline whitespace-nowrap cursor-pointer"
                        >
                          <ArrowUpCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            v{bridge.pluginVersion ?? '?'} → v{bridge.latestPluginVersion} · Update
                          </span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1 font-mono tabular-nums font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>v{bridge.pluginVersion ?? bridge.latestPluginVersion} · Up to date</span>
                        </span>
                      )}
                    </div>
                    <div className="py-2 flex items-center justify-between gap-3">
                      <span className="text-slate-600 dark:text-slate-400">Minecraft Node Bridges</span>
                      {connectedNodeBridgeBackends.length === 0 ? (
                        <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          No nodes connected (v{latestNodeBridgeVersion})
                        </span>
                      ) : outdatedNodeBridges.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            outdatedNodeBridges.length === 1
                              ? onOpenNodeDetail(outdatedNodeBridges[0].id, 'bridge')
                              : onNavigate('nodes')
                          }
                          className="inline-flex items-center gap-1 font-mono tabular-nums font-medium text-amber-600 dark:text-amber-400 hover:underline whitespace-nowrap cursor-pointer"
                        >
                          <ArrowUpCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            {outdatedNodeBridges.length}/{connectedNodeBridgeBackends.length} outdated (v{latestNodeBridgeVersion})
                          </span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-1 font-mono tabular-nums font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            All {connectedNodeBridgeBackends.length} current (v{latestNodeBridgeVersion})
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <a
                    href="https://papermc.io/downloads/velocity"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 transition-colors"
                  >
                    <span>PaperMC Releases</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </>
            )}
          </div>

          {/* Right: Installed Hangar Plugins */}
          <div className="lg:col-span-7 p-5 flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-400">
                <Package className="w-3.5 h-3.5" />
                <span>Installed Hangar Plugins ({plugins.length})</span>
                {hasPendingPluginRestart && (
                  <span className="px-1.5 py-0.5 text-[10px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                    Restart to apply
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => onNavigate('plugins')}
                className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Manage Plugins
              </button>
            </div>

            {plugins.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-600 dark:text-slate-400">
                No Hangar plugins installed yet.
              </div>
            ) : (
              <div className="divide-y divide-slate-200/80 dark:divide-slate-800/70 max-h-48 overflow-y-auto">
                {pluginRuntimeRows.map(({ plugin, runtime }) => (
                      <div
                        key={plugin.slug}
                        className="py-2.5 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                              {plugin.name}
                            </span>
                            <span className="text-slate-500 font-mono tabular-nums">
                              v{plugin.installedVersion}
                              {plugin.updateAvailable && plugin.latestVersion
                                ? ` → v${plugin.latestVersion}`
                                : ''}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2">
                            <span>
                              {plugin.owner} · {plugin.enabled ? 'Enabled' : 'Disabled'}
                            </span>
                            {runtime.needsRestart && (
                              <span className="text-amber-600 dark:text-amber-400 font-medium">
                                · {runtime.label}
                              </span>
                            )}
                          </div>
                        </div>

                        {plugin.updateAvailable ? (
                          <button
                            type="button"
                            disabled={updatingSlug === plugin.slug}
                            onClick={async () => {
                              setUpdatingSlug(plugin.slug);
                              try {
                                await onUpdatePlugin(plugin.slug);
                              } finally {
                                setUpdatingSlug(null);
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-amber-50 hover:bg-amber-100 dark:bg-amber-500/15 dark:hover:bg-amber-500/25 border border-amber-300 dark:border-amber-500/30 text-amber-800 dark:text-amber-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <ArrowUpCircle className="w-3.5 h-3.5" />
                            {updatingSlug === plugin.slug ? 'Updating...' : 'Update'}
                          </button>
                        ) : runtime.needsRestart ? (
                          <button
                            type="button"
                            onClick={() => onNavigate('plugins')}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            Restart to apply
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium whitespace-nowrap shrink-0">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            {runtime.state === 'applied' ? 'Active' : 'Current'}
                          </span>
                        )}
                      </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

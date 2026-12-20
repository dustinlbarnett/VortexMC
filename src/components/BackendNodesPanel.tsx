import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  Link2,
  Plus,
  RefreshCw,
  Server,
  Sliders,
  Trash2,
} from 'lucide-react';
import type {
  BackendServer,
  BridgeStatus,
  LatencyHistoryQueryResponse,
  LatencyPoint,
  MemoryHistoryQueryResponse,
  ProxyConfig,
  ProxyMetrics,
  ProxyStatus,
  ServerConfigFilesResponse,
  ServerConfigSaveResult,
  ServerConfigState,
  SetupTestResult,
  VelocityTomlSaveResult,
  VelocityTomlState,
} from '../types/velocity';
import {
  VelocityServerDetailPanel,
  type VelocityDetailTab,
} from './VelocityServerDetailPanel';
import {
  MinecraftServerDetailPanel,
  type MinecraftDetailTab,
} from './MinecraftServerDetailPanel';
import { TruncatedText } from './TruncatedText';

interface BackendNodesPanelProps {
  authToken: string | null;
  onUnauthorized: () => void;
  proxyConfigured: boolean;
  proxyConfig: ProxyConfig;
  proxyStatus: ProxyStatus;
  proxyMetrics: ProxyMetrics;
  proxyUptimeSeconds: number;
  proxyLastProbeAt: number | null;
  proxyLastProbeError: string | null;
  proxyLatencyHistory: LatencyPoint[];
  sqliteEnabled: boolean;
  onFetchLatencyHistory: (
    serverId: string,
    rangeMinutes: number
  ) => Promise<LatencyHistoryQueryResponse>;
  onFetchMemoryHistory: (
    serverId: string,
    rangeMinutes: number
  ) => Promise<MemoryHistoryQueryResponse>;
  bridge: BridgeStatus;
  backends: BackendServer[];
  nodeBridgeUrl: string;
  hasPrebuiltNodeJar: boolean;
  latestNodeBridgeVersion: string;
  openAddServerTrigger?: number;
  velocityDetailTab: VelocityDetailTab | null;
  selectedNodeView: { nodeId: string; tab: MinecraftDetailTab } | null;
  onSetVelocityDetailTab: (tab: VelocityDetailTab | null) => void;
  onSetSelectedNodeView: (view: { nodeId: string; tab: MinecraftDetailTab } | null) => void;
  onOpenAddVelocityWizard: () => void;
  onTestConnection: (host: string, port: number) => Promise<SetupTestResult>;
  onUpdateProxyConfig: (patch: Partial<ProxyConfig>) => Promise<unknown>;
  onRemoveProxy: () => Promise<unknown>;
  onProbeProxy: () => Promise<unknown>;
  onSetMonitoringPaused: (paused: boolean) => Promise<unknown>;
  onReloadProxy: () => Promise<unknown>;
  onShutdownProxy: (reason?: string) => Promise<unknown>;
  onRevealBridgeToken: () => Promise<{ token: string; bridgeUrl: string }>;
  onRotateBridgeToken: () => Promise<{
    ok: boolean;
    bridge: BridgeStatus;
    token: string;
    bridgeUrl: string;
  }>;
  onDownloadBridgeAsset: (kind: 'jar' | 'bundle' | 'config', filename: string) => Promise<void>;
  onFetchToml: () => Promise<VelocityTomlState>;
  onSaveToml: (content: string) => Promise<VelocityTomlSaveResult>;
  onRestoreToml: () => Promise<VelocityTomlSaveResult>;
  onFetchNodeConfigFiles: (nodeId: string) => Promise<ServerConfigFilesResponse>;
  onFetchNodeConfigFile: (nodeId: string, file: string) => Promise<ServerConfigState>;
  onSaveNodeConfigFile: (
    nodeId: string,
    file: string,
    content: string
  ) => Promise<ServerConfigSaveResult>;
  onRestoreNodeConfigFile: (nodeId: string, file: string) => Promise<ServerConfigSaveResult>;
  onAddNode: (input: {
    name: string;
    host: string;
    port: number;
    maxPlayers: number;
  }) => Promise<unknown>;
  onPingNode: (id: string) => Promise<unknown>;
  onRemoveNode: (id: string) => Promise<unknown>;
  onRevealNodeToken: (id: string) => Promise<{
    token: string;
    nodeBridgeUrl: string;
    nodeName: string;
  }>;
  onRotateNodeToken: (id: string) => Promise<{
    token: string;
    nodeBridgeUrl: string;
  }>;
  onDownloadNodeBridgeAsset: (
    nodeId: string,
    kind: 'jar' | 'bundle' | 'config',
    filename: string
  ) => Promise<void>;
}

export function BackendNodesPanel({
  authToken,
  onUnauthorized,
  proxyConfigured,
  proxyConfig,
  proxyStatus,
  proxyMetrics,
  proxyUptimeSeconds,
  proxyLastProbeAt,
  proxyLastProbeError,
  proxyLatencyHistory,
  sqliteEnabled,
  onFetchLatencyHistory,
  onFetchMemoryHistory,
  bridge,
  backends,
  nodeBridgeUrl,
  hasPrebuiltNodeJar,
  latestNodeBridgeVersion,
  openAddServerTrigger,
  velocityDetailTab,
  selectedNodeView,
  onSetVelocityDetailTab,
  onSetSelectedNodeView,
  onOpenAddVelocityWizard,
  onTestConnection,
  onUpdateProxyConfig,
  onRemoveProxy,
  onProbeProxy,
  onSetMonitoringPaused,
  onReloadProxy,
  onShutdownProxy,
  onRevealBridgeToken,
  onRotateBridgeToken,
  onDownloadBridgeAsset,
  onFetchToml,
  onSaveToml,
  onRestoreToml,
  onFetchNodeConfigFiles,
  onFetchNodeConfigFile,
  onSaveNodeConfigFile,
  onRestoreNodeConfigFile,
  onAddNode,
  onPingNode,
  onRemoveNode,
  onRevealNodeToken,
  onRotateNodeToken,
  onDownloadNodeBridgeAsset,
}: BackendNodesPanelProps) {
  const [showAddForm, setShowAddForm] = useState(false);
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('25565');
  const [maxPlayers, setMaxPlayers] = useState('120');
  const [testingNode, setTestingNode] = useState(false);
  const [nodeTestResult, setNodeTestResult] = useState<SetupTestResult | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [probingProxy, setProbingProxy] = useState(false);
  const [confirmRemoveProxy, setConfirmRemoveProxy] = useState(false);
  const [removingProxy, setRemovingProxy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (openAddServerTrigger && openAddServerTrigger > 0) {
      setShowAddForm(true);
      setFormError(null);
      setNodeTestResult(null);
    }
  }, [openAddServerTrigger]);

  useEffect(() => {
    if (selectedNodeView && !backends.some((b) => b.id === selectedNodeView.nodeId)) {
      onSetSelectedNodeView(null);
    }
  }, [backends, onSetSelectedNodeView, selectedNodeView]);

  useEffect(() => {
    if (!proxyConfigured) {
      setConfirmRemoveProxy(false);
      if (velocityDetailTab !== null) {
        onSetVelocityDetailTab(null);
      }
    }
  }, [onSetVelocityDetailTab, proxyConfigured, velocityDetailTab]);

  const selectedNode = selectedNodeView
    ? backends.find((b) => b.id === selectedNodeView.nodeId) ?? null
    : null;

  if (velocityDetailTab !== null && proxyConfigured) {
    return (
      <VelocityServerDetailPanel
        activeTab={velocityDetailTab}
        onChangeTab={(tab) => onSetVelocityDetailTab(tab)}
        onBackToServers={() => onSetVelocityDetailTab(null)}
        authToken={authToken}
        onUnauthorized={onUnauthorized}
        config={proxyConfig}
        status={proxyStatus}
        metrics={proxyMetrics}
        uptimeSeconds={proxyUptimeSeconds}
        lastProbeAt={proxyLastProbeAt}
        lastProbeError={proxyLastProbeError}
        latencyHistory={proxyLatencyHistory}
        sqliteEnabled={sqliteEnabled}
        onFetchLatencyHistory={onFetchLatencyHistory}
        onFetchMemoryHistory={onFetchMemoryHistory}
        bridge={bridge}
        onUpdateConfig={onUpdateProxyConfig}
        onRemoveProxy={onRemoveProxy}
        onProbeNow={onProbeProxy}
        onSetMonitoringPaused={onSetMonitoringPaused}
        onReloadProxy={onReloadProxy}
        onShutdownProxy={onShutdownProxy}
        onRevealBridgeToken={onRevealBridgeToken}
        onRotateBridgeToken={onRotateBridgeToken}
        onDownloadBridgeAsset={onDownloadBridgeAsset}
        onFetchToml={onFetchToml}
        onSaveToml={onSaveToml}
        onRestoreToml={onRestoreToml}
      />
    );
  }

  if (selectedNode && selectedNodeView) {
    return (
      <MinecraftServerDetailPanel
        node={selectedNode}
        activeTab={selectedNodeView.tab}
        onChangeTab={(tab) => onSetSelectedNodeView({ nodeId: selectedNode.id, tab })}
        onBackToServers={() => onSetSelectedNodeView(null)}
        authToken={authToken}
        onUnauthorized={onUnauthorized}
        nodeBridgeUrl={nodeBridgeUrl}
        hasPrebuiltNodeJar={hasPrebuiltNodeJar}
        latestNodeBridgeVersion={latestNodeBridgeVersion}
        sqliteEnabled={sqliteEnabled}
        onFetchLatencyHistory={onFetchLatencyHistory}
        onFetchMemoryHistory={onFetchMemoryHistory}
        onPingNode={onPingNode}
        onRemoveNode={onRemoveNode}
        onRevealNodeToken={onRevealNodeToken}
        onRotateNodeToken={onRotateNodeToken}
        onDownloadNodeBridgeAsset={onDownloadNodeBridgeAsset}
        onFetchNodeConfigFiles={onFetchNodeConfigFiles}
        onFetchNodeConfigFile={onFetchNodeConfigFile}
        onSaveNodeConfigFile={onSaveNodeConfigFile}
        onRestoreNodeConfigFile={onRestoreNodeConfigFile}
      />
    );
  }

  const handleTestNodeConnection = async () => {
    setFormError(null);
    setNodeTestResult(null);
    const trimmedHost = host.trim();
    const parsedPort = Number(port);
    if (!trimmedHost) {
      setFormError('Enter a server host or IP address to test.');
      return;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setFormError('Port must be a whole number between 1 and 65535.');
      return;
    }
    setTestingNode(true);
    try {
      const result = await onTestConnection(trimmedHost, parsedPort);
      setNodeTestResult(result);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to test server endpoint');
    } finally {
      setTestingNode(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      await onAddNode({
        name,
        host,
        port: Number(port),
        maxPlayers: Number(maxPlayers),
      });
      setName('');
      setHost('');
      setPort('25565');
      setNodeTestResult(null);
      setShowAddForm(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to register server');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePingProxy = async () => {
    setProbingProxy(true);
    try {
      await onProbeProxy();
    } finally {
      setProbingProxy(false);
    }
  };

  const handleConfirmRemoveProxy = async () => {
    setRemovingProxy(true);
    try {
      await onRemoveProxy();
      setConfirmRemoveProxy(false);
    } finally {
      setRemovingProxy(false);
    }
  };

  const handlePing = async (id: string) => {
    setBusyId(id);
    try {
      await onPingNode(id);
    } finally {
      setBusyId(null);
    }
  };

  const proxyStatusDisplay = {
    online: { label: 'Online', className: 'text-emerald-600 dark:text-emerald-400' },
    pending: { label: 'Checking', className: 'text-amber-600 dark:text-amber-400' },
    paused: { label: 'Paused', className: 'text-slate-500 dark:text-slate-400' },
    unreachable: { label: 'Offline', className: 'text-rose-600 dark:text-rose-400' },
  }[proxyStatus];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Servers</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Click any Velocity proxy or Minecraft server name to configure endpoints, pair bridge plugins, or edit server configuration files.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {!proxyConfigured && (
            <button
              type="button"
              onClick={onOpenAddVelocityWizard}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Add Velocity Proxy
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setShowAddForm((v) => !v);
              setFormError(null);
              setNodeTestResult(null);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            {showAddForm ? 'Close Form' : 'Add Minecraft Server'}
          </button>
        </div>
      </div>

      {showAddForm && (
        <form
          onSubmit={handleSubmit}
          className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 p-5 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Add Minecraft Server
            </h2>
            <span className="text-xs text-slate-600 dark:text-slate-400">
              {bridge.connected ? 'Registers on Velocity + Health Check' : 'Saved locally + Health Check'}
            </span>
          </div>

          {formError && (
            <div className="text-sm text-rose-800 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60 px-3 py-2">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Server ID
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. survival-01"
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-600 focus:outline-none focus:border-emerald-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Host / IP
              </label>
              <input
                type="text"
                required
                value={host}
                onChange={(e) => {
                  setHost(e.target.value);
                  setNodeTestResult(null);
                }}
                placeholder="127.0.0.1"
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-600 focus:outline-none focus:border-emerald-500 font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Port
              </label>
              <input
                type="number"
                required
                min={1}
                max={65535}
                value={port}
                onChange={(e) => {
                  setPort(e.target.value);
                  setNodeTestResult(null);
                }}
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500 font-mono tabular-nums"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Fallback Max Slots
              </label>
              <input
                type="number"
                min={1}
                max={10000}
                value={maxPlayers}
                onChange={(e) => setMaxPlayers(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500 font-mono tabular-nums"
              />
            </div>
          </div>

          {nodeTestResult && (
            <div
              className={`p-3.5 border text-xs space-y-1 ${
                nodeTestResult.reachable
                  ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-100'
                  : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-100'
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-medium">
                <span className="inline-flex items-center gap-1.5">
                  {nodeTestResult.reachable ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                  )}
                  {nodeTestResult.reachable
                    ? 'Minecraft server responded'
                    : 'Server did not respond yet'}
                </span>
                {nodeTestResult.reachable && (
                  <span className="font-mono tabular-nums">
                    {nodeTestResult.latencyMs.toFixed(1)} ms
                  </span>
                )}
              </div>
              <div className="text-slate-700 dark:text-slate-300 font-mono tabular-nums">
                {nodeTestResult.reachable
                  ? `${nodeTestResult.version || 'Unknown version'} · ${nodeTestResult.onlinePlayers}/${nodeTestResult.maxPlayers} players${
                      nodeTestResult.motd ? ` · ${nodeTestResult.motd}` : ''
                    }`
                  : `${nodeTestResult.error || 'Connection failed'}. You can still add this server now.`}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <button
              type="button"
              disabled={testingNode || submitting}
              onClick={handleTestNodeConnection}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testingNode ? 'animate-spin' : ''}`} />
              {testingNode ? 'Testing...' : 'Test Connection'}
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="px-4 py-2 text-sm font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-sm font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors cursor-pointer"
              >
                {submitting ? 'Probing...' : 'Add & Probe Server'}
              </button>
            </div>
          </div>
        </form>
      )}

      {!proxyConfigured && backends.length === 0 ? (
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-10 text-center space-y-4">
          <div className="w-11 h-11 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center mx-auto">
            <Server className="w-5 h-5 text-slate-500 dark:text-slate-400" />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              No servers configured yet
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Add a Velocity reverse proxy or register standard Paper, Spigot, Purpur, or Folia servers to begin health monitoring and bridge management.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={onOpenAddVelocityWizard}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Velocity Proxy
            </button>
            <button
              type="button"
              onClick={() => {
                setShowAddForm(true);
                setFormError(null);
                setNodeTestResult(null);
              }}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Minecraft Server
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {confirmRemoveProxy && proxyConfigured && (
            <div className="p-4 bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800/60 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2 text-xs text-rose-900 dark:text-rose-200">
                <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span>
                  Remove <span className="font-mono font-semibold">{proxyConfig.name}</span> (
                  {proxyConfig.host}:{proxyConfig.port}) from VortexMC monitoring? vortexmc-proxy
                  will be disconnected, while your Minecraft servers remain configured.
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={removingProxy}
                  onClick={() => setConfirmRemoveProxy(false)}
                  className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={removingProxy}
                  onClick={handleConfirmRemoveProxy}
                  className="px-3 py-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white cursor-pointer"
                >
                  {removingProxy ? 'Removing...' : 'Confirm Remove'}
                </button>
              </div>
            </div>
          )}
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800/80 text-xs text-slate-600 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium w-[250px] min-w-[250px] max-w-[250px]">
                    Server
                  </th>
                  <th className="py-3 px-3 font-medium">Type</th>
                  <th className="py-3 px-3 font-medium">Endpoint</th>
                  <th className="py-3 px-3 font-medium">Status</th>
                  <th className="py-3 px-3 font-medium">VortexMC Plugin</th>
                  <th className="py-3 px-3 font-medium text-right">Players</th>
                  <th className="py-3 px-3 font-medium text-right">Latency</th>
                  <th className="py-3 px-5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80 dark:divide-slate-800/70">
                {/* Primary Velocity Proxy Row */}
                {proxyConfigured && (
                  <tr className="bg-emerald-50/25 dark:bg-emerald-950/10 hover:bg-emerald-50/50 dark:hover:bg-emerald-950/20 transition-colors">
                    <td className="py-3.5 px-5 w-[250px] min-w-[250px] max-w-[250px]">
                      <button
                        type="button"
                        onClick={() => onSetVelocityDetailTab('bridge')}
                        className="group w-full text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                      >
                        <div className="flex items-center gap-1 font-medium text-slate-900 dark:text-slate-100 group-hover:text-emerald-700 dark:group-hover:text-emerald-300 transition-colors">
                          <span className="truncate group-hover:underline underline-offset-4">
                            {proxyConfig.name}
                          </span>
                          <ChevronRight className="w-3.5 h-3.5 opacity-55 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all shrink-0" />
                        </div>
                        <TruncatedText
                          text={
                            proxyLastProbeError
                              ? proxyLastProbeError
                              : proxyConfig.motd || proxyConfig.version || 'Velocity Reverse Proxy'
                          }
                          className="text-xs text-slate-500"
                        />
                      </button>
                    </td>
                    <td className="py-3.5 px-3">
                      <div className="text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                        Velocity Proxy
                      </div>
                      {bridge.connected && bridge.proxyVersion && (
                        <TruncatedText
                          text={bridge.proxyVersion}
                          className="text-[11px] text-slate-500 max-w-[160px]"
                        />
                      )}
                    </td>
                    <td className="py-3.5 px-3 font-mono tabular-nums text-xs text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {proxyConfig.host}:{proxyConfig.port}
                    </td>
                    <td className="py-3.5 px-3">
                      <span className={`text-xs font-medium ${proxyStatusDisplay.className}`}>
                        {proxyStatusDisplay.label}
                      </span>
                    </td>
                    <td className="py-3.5 px-3">
                      {bridge.connected && bridge.updateAvailable ? (
                        <button
                          type="button"
                          onClick={() => onSetVelocityDetailTab('bridge')}
                          className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400 hover:underline font-mono tabular-nums whitespace-nowrap cursor-pointer"
                        >
                          <ArrowUpCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            v{bridge.pluginVersion ?? '?'} → v{bridge.latestPluginVersion}
                          </span>
                        </button>
                      ) : bridge.connected && bridge.pluginVersion ? (
                        <div className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 font-mono tabular-nums whitespace-nowrap">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span>v{bridge.pluginVersion} · Up to date</span>
                        </div>
                      ) : (
                        <span className="text-xs text-amber-600 dark:text-amber-400 whitespace-nowrap">
                          {bridge.connected ? 'Connected' : 'Not connected'}
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                      {proxyMetrics.onlinePlayers} / {proxyMetrics.maxPlayers}
                    </td>
                    <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                      {proxyStatus === 'online' && proxyMetrics.avgLatencyMs > 0
                        ? `${proxyMetrics.avgLatencyMs.toFixed(1)} ms`
                        : '—'}
                    </td>
                    <td className="py-3.5 px-5 text-right">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSetVelocityDetailTab('toml')}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <FileCode2 className="w-3.5 h-3.5" />
                          velocity.toml
                        </button>
                        <button
                          type="button"
                          onClick={() => onSetVelocityDetailTab('bridge')}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Sliders className="w-3.5 h-3.5" />
                          Settings &amp; Bridge
                        </button>
                        <button
                          type="button"
                          onClick={handlePingProxy}
                          disabled={probingProxy}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${probingProxy ? 'animate-spin' : ''}`}
                          />
                          Ping
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveProxy((v) => !v)}
                          disabled={removingProxy}
                          aria-label={`Remove ${proxyConfig.name}`}
                          className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                )}

                {/* Standard Minecraft Backend Servers */}
                {backends.map((node) => {
                  const nodeBridgeConnected = Boolean(node.nodeBridge?.connected);
                  return (
                    <tr
                      key={node.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/25 transition-colors"
                    >
                      <td className="py-3.5 px-5 w-[250px] min-w-[250px] max-w-[250px]">
                        <button
                          type="button"
                          onClick={() =>
                            onSetSelectedNodeView({ nodeId: node.id, tab: 'bridge' })
                          }
                          className="group w-full text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                        >
                          <div className="flex items-center gap-1 font-medium text-slate-900 dark:text-slate-100 group-hover:text-emerald-700 dark:group-hover:text-emerald-300 transition-colors">
                            <span className="truncate group-hover:underline underline-offset-4">
                              {node.name}
                            </span>
                            <ChevronRight className="w-3.5 h-3.5 opacity-55 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all shrink-0" />
                          </div>
                          <TruncatedText
                            text={
                              node.lastError ? node.lastError : node.motd || node.version || 'No MOTD'
                            }
                            className="text-xs text-slate-500"
                          />
                        </button>
                      </td>
                      <td className="py-3.5 px-3">
                        <div className="text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          Minecraft Server
                        </div>
                        {node.nodeBridge?.serverSoftware && (
                          <TruncatedText
                            text={node.nodeBridge.serverSoftware}
                            className="text-[11px] text-slate-500 max-w-[160px]"
                          />
                        )}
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
                          {node.status === 'online'
                            ? 'Online'
                            : node.status === 'degraded'
                            ? 'Degraded'
                            : 'Offline'}
                        </span>
                      </td>
                      <td className="py-3.5 px-3">
                        {nodeBridgeConnected && node.nodeBridge?.updateAvailable ? (
                          <button
                            type="button"
                            onClick={() =>
                              onSetSelectedNodeView({ nodeId: node.id, tab: 'bridge' })
                            }
                            className="inline-flex items-center gap-1 text-xs font-medium text-amber-600 dark:text-amber-400 hover:underline font-mono tabular-nums whitespace-nowrap cursor-pointer"
                          >
                            <ArrowUpCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              v{node.nodeBridge.pluginVersion ?? '?'} → v
                              {node.nodeBridge.latestPluginVersion}
                            </span>
                          </button>
                        ) : nodeBridgeConnected && node.nodeBridge?.pluginVersion ? (
                          <div className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 font-mono tabular-nums whitespace-nowrap">
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            <span>v{node.nodeBridge.pluginVersion} · Up to date</span>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            {nodeBridgeConnected ? 'Connected' : 'Not connected'}
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {node.onlinePlayers} / {node.maxPlayers}
                      </td>
                      <td className="py-3.5 px-3 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                        {node.status === 'offline' ? '—' : `${node.latencyMs.toFixed(1)} ms`}
                      </td>
                      <td className="py-3.5 px-5 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              onSetSelectedNodeView({ nodeId: node.id, tab: 'config' })
                            }
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                            Config
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              onSetSelectedNodeView({ nodeId: node.id, tab: 'bridge' })
                            }
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Link2 className="w-3.5 h-3.5" />
                            vortexmc-server
                          </button>
                          <button
                            type="button"
                            onClick={() => handlePing(node.id)}
                            disabled={busyId === node.id}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 ${busyId === node.id ? 'animate-spin' : ''}`}
                            />
                            Ping
                          </button>
                          <button
                            type="button"
                            onClick={() => onRemoveNode(node.id)}
                            aria-label={`Remove ${node.name}`}
                            className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {backends.length === 0 && (
            <div className="px-6 py-5 border-t border-slate-200/80 dark:border-slate-800/70 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
              <div className="flex items-center gap-2">
                <Server className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" />
                <span>
                  No standard Minecraft servers registered yet. Add Paper, Spigot, Purpur, or Folia servers above—or open your Velocity server to pair vortexmc-proxy and import them automatically.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowAddForm(true)}
                className="font-medium text-emerald-600 dark:text-emerald-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                Add Minecraft Server
              </button>
            </div>
          )}
          </div>
        </div>
      )}
    </div>
  );
}

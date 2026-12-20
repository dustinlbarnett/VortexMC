import { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FolderOpen,
  KeyRound,
  Link2,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type {
  BackendServer,
  LatencyHistoryQueryResponse,
  MemoryHistoryQueryResponse,
  ServerConfigFilesResponse,
  ServerConfigSaveResult,
  ServerConfigState,
} from '../types/velocity';
import { ServerConfigPanel } from './ServerConfigPanel';
import { ServerLatencyTile } from './ServerLatencyTile';
import { ServerMemoryTile } from './ServerMemoryTile';
import { FileManagerPanel } from './FileManagerPanel';

export type MinecraftDetailTab = 'bridge' | 'config' | 'files';

interface MinecraftServerDetailPanelProps {
  node: BackendServer;
  activeTab: MinecraftDetailTab;
  onChangeTab: (tab: MinecraftDetailTab) => void;
  onBackToServers: () => void;
  authToken: string | null;
  onUnauthorized: () => void;
  nodeBridgeUrl: string;
  hasPrebuiltNodeJar: boolean;
  latestNodeBridgeVersion: string;
  sqliteEnabled: boolean;
  onFetchLatencyHistory: (
    serverId: string,
    rangeMinutes: number
  ) => Promise<LatencyHistoryQueryResponse>;
  onFetchMemoryHistory: (
    serverId: string,
    rangeMinutes: number
  ) => Promise<MemoryHistoryQueryResponse>;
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
  onFetchNodeConfigFiles: (nodeId: string) => Promise<ServerConfigFilesResponse>;
  onFetchNodeConfigFile: (nodeId: string, file: string) => Promise<ServerConfigState>;
  onSaveNodeConfigFile: (
    nodeId: string,
    file: string,
    content: string
  ) => Promise<ServerConfigSaveResult>;
  onRestoreNodeConfigFile: (nodeId: string, file: string) => Promise<ServerConfigSaveResult>;
}

export function MinecraftServerDetailPanel({
  node,
  activeTab,
  onChangeTab,
  onBackToServers,
  authToken,
  onUnauthorized,
  nodeBridgeUrl,
  hasPrebuiltNodeJar,
  latestNodeBridgeVersion,
  sqliteEnabled,
  onFetchLatencyHistory,
  onFetchMemoryHistory,
  onPingNode,
  onRemoveNode,
  onRevealNodeToken,
  onRotateNodeToken,
  onDownloadNodeBridgeAsset,
  onFetchNodeConfigFiles,
  onFetchNodeConfigFile,
  onSaveNodeConfigFile,
  onRestoreNodeConfigFile,
}: MinecraftServerDetailPanelProps) {
  const [pinging, setPinging] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [revealedUrl, setRevealedUrl] = useState<string | null>(null);
  const [revealingToken, setRevealingToken] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [confirmRotateToken, setConfirmRotateToken] = useState(false);
  const [copiedField, setCopiedField] = useState<'url' | 'token' | null>(null);
  const [downloadingAsset, setDownloadingAsset] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const nodeBridgeConnected = Boolean(node.nodeBridge?.connected);
  const effectiveBridgeUrl = revealedUrl || nodeBridgeUrl || 'ws://127.0.0.1:3000/node-bridge';

  const statusMeta =
    node.status === 'online'
      ? { label: 'Online', className: 'text-emerald-600 dark:text-emerald-400' }
      : node.status === 'degraded'
      ? { label: 'Degraded', className: 'text-amber-600 dark:text-amber-400' }
      : { label: 'Offline', className: 'text-rose-600 dark:text-rose-400' };

  const copyText = async (text: string, field: 'url' | 'token') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 2000);
    } catch {
      setFeedback({
        type: 'error',
        text: 'Clipboard access was blocked by the browser.',
      });
    }
  };

  const handlePing = async () => {
    setPinging(true);
    setFeedback(null);
    try {
      await onPingNode(node.id);
    } finally {
      setPinging(false);
    }
  };

  const handleConfirmRemove = async () => {
    setRemoving(true);
    setFeedback(null);
    try {
      await onRemoveNode(node.id);
      onBackToServers();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to remove server',
      });
      setRemoving(false);
    }
  };

  const handleToggleRevealToken = async () => {
    if (revealedToken) {
      setRevealedToken(null);
      return;
    }
    setRevealingToken(true);
    setFeedback(null);
    try {
      const res = await onRevealNodeToken(node.id);
      setRevealedToken(res.token);
      setRevealedUrl(res.nodeBridgeUrl);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to reveal vortexmc-server token',
      });
    } finally {
      setRevealingToken(false);
    }
  };

  const handleCopyToken = async () => {
    setFeedback(null);
    try {
      let token = revealedToken;
      if (!token) {
        const res = await onRevealNodeToken(node.id);
        setRevealedToken(res.token);
        setRevealedUrl(res.nodeBridgeUrl);
        token = res.token;
      }
      await copyText(token, 'token');
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to copy vortexmc-server token',
      });
    }
  };

  const handleRotateToken = async () => {
    setRotatingToken(true);
    setFeedback(null);
    try {
      const res = await onRotateNodeToken(node.id);
      setRevealedToken(res.token);
      setRevealedUrl(res.nodeBridgeUrl);
      setConfirmRotateToken(false);
      setFeedback({
        type: 'success',
        text: `Rotated vortexmc-server token for ${node.name}. Update plugins/vortexmc-server/config.yml on that server to reconnect.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to rotate vortexmc-server token',
      });
    } finally {
      setRotatingToken(false);
    }
  };

  const handleDownload = async (kind: 'jar' | 'bundle' | 'config', filename: string) => {
    setDownloadingAsset(kind);
    setFeedback(null);
    try {
      await onDownloadNodeBridgeAsset(node.id, kind, filename);
      setFeedback({
        type: 'success',
        text: `Downloaded ${filename}.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Download failed',
      });
    } finally {
      setDownloadingAsset(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Unified Minecraft Server Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          <button
            type="button"
            onClick={onBackToServers}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Servers
          </button>

          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
                {node.name}
              </h1>
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {node.nodeBridge?.serverSoftware || 'Minecraft Server'}
              </span>
              <span className={`text-xs font-medium ${statusMeta.className}`}>
                · {statusMeta.label}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
              <span>
                {node.host}:{node.port}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {node.onlinePlayers} / {node.maxPlayers} players
              </span>
              <span aria-hidden="true">·</span>
              <span>{node.status === 'offline' ? 'Latency —' : `${node.latencyMs.toFixed(1)} ms`}</span>
              {node.version && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{node.version}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={pinging}
            onClick={handlePing}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white dark:bg-[#111724] hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${pinging ? 'animate-spin' : ''}`} />
            {pinging ? 'Checking...' : 'Ping Server'}
          </button>

          <button
            type="button"
            disabled={removing}
            onClick={() => setConfirmRemove((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-700 dark:text-rose-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Remove
          </button>
        </div>
      </div>

      {confirmRemove && (
        <div className="p-4 bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800/60 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2 text-xs text-rose-900 dark:text-rose-200">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <span>
              Remove <span className="font-mono font-semibold">{node.name}</span> ({node.host}:
              {node.port}) from VortexMC monitoring?
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={removing}
              onClick={() => setConfirmRemove(false)}
              className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={removing}
              onClick={handleConfirmRemove}
              className="px-3 py-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white cursor-pointer"
            >
              {removing ? 'Removing...' : 'Confirm Remove'}
            </button>
          </div>
        </div>
      )}

      {/* Section Navigation Tabs */}
      <div className="border-b border-slate-200 dark:border-slate-800 flex items-center gap-1">
        <button
          type="button"
          onClick={() => onChangeTab('bridge')}
          className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            activeTab === 'bridge'
              ? 'border-emerald-600 text-emerald-700 dark:text-emerald-300 bg-white dark:bg-[#111724]'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Link2 className="w-3.5 h-3.5" />
          Overview &amp; vortexmc-server
        </button>

        <button
          type="button"
          onClick={() => onChangeTab('config')}
          className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            activeTab === 'config'
              ? 'border-emerald-600 text-emerald-700 dark:text-emerald-300 bg-white dark:bg-[#111724]'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <FileCode2 className="w-3.5 h-3.5" />
          Config Files
        </button>

        <button
          type="button"
          onClick={() => onChangeTab('files')}
          className={`inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            activeTab === 'files'
              ? 'border-emerald-600 text-emerald-700 dark:text-emerald-300 bg-white dark:bg-[#111724]'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <FolderOpen className="w-3.5 h-3.5" />
          Files
        </button>
      </div>

      {activeTab === 'config' ? (
        <ServerConfigPanel
          embedded
          node={node}
          onFetchFiles={onFetchNodeConfigFiles}
          onFetchFile={onFetchNodeConfigFile}
          onSaveFile={onSaveNodeConfigFile}
          onRestoreFile={onRestoreNodeConfigFile}
          onOpenNodeBridgeSetup={() => onChangeTab('bridge')}
          onBackToServers={onBackToServers}
        />
      ) : activeTab === 'files' ? (
        <FileManagerPanel
          baseApiPath={`/api/nodes/${encodeURIComponent(node.id)}/files`}
          authToken={authToken}
          onUnauthorized={onUnauthorized}
          connected={nodeBridgeConnected}
          serverLabel={node.name}
          pluginName="vortexmc-server"
          onOpenPluginSetup={() => onChangeTab('bridge')}
        />
      ) : (
        <div className="space-y-6 max-w-4xl">
          {/* Server Information Summary */}
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Server Details
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Address</div>
                <div className="mt-1 font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {node.host}:{node.port}
                </div>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Reported Version</div>
                <div className="mt-1 font-mono text-slate-900 dark:text-slate-100 truncate">
                  {node.version || 'Unknown'}
                </div>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Server Software</div>
                <div className="mt-1 font-mono text-slate-900 dark:text-slate-100 truncate">
                  {node.nodeBridge?.serverSoftware || 'Connect vortexmc-server'}
                </div>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Status / MOTD</div>
                <div className="mt-1 text-slate-900 dark:text-slate-100 truncate">
                  {node.lastError || node.motd || 'No MOTD'}
                </div>
              </div>
            </div>
          </div>

          <ServerLatencyTile
            serverId={node.id}
            serverLabel={node.name}
            lastProbeAt={node.lastCheckedAt || null}
            currentLatencyMs={node.latencyMs}
            isOffline={node.status === 'offline'}
            sqliteEnabled={sqliteEnabled}
            onFetchLatencyHistory={onFetchLatencyHistory}
          />

          <ServerMemoryTile
            serverId={node.id}
            serverLabel={node.name}
            pluginName="vortexmc-server"
            connected={nodeBridgeConnected}
            currentMemory={node.nodeBridge?.memory ?? null}
            sqliteEnabled={sqliteEnabled}
            onFetchMemoryHistory={onFetchMemoryHistory}
          />

          {/* vortexmc-server Pairing & Token Panel */}
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1 max-w-xl">
                <div className="flex items-center gap-2">
                  <Link2 className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                    vortexmc-server Setup · <span className="font-mono">{node.name}</span>
                  </h2>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Install <span className="font-mono">vortexmc-server</span> on this Paper, Spigot, Purpur, or Folia server so it connects outbound over WireGuard or LAN for live console logs, command execution, and remote config file editing.
                </p>
              </div>

              <div className="text-right shrink-0">
                <div className="inline-flex items-center gap-2 text-xs font-medium">
                  <span
                    className={`w-2 h-2 shrink-0 ${
                      nodeBridgeConnected ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span
                    className={
                      nodeBridgeConnected
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }
                  >
                    {nodeBridgeConnected ? 'vortexmc-server Connected' : 'Awaiting vortexmc-server Connection'}
                  </span>
                </div>
                {nodeBridgeConnected && node.nodeBridge?.serverSoftware && (
                  <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                    {node.nodeBridge.serverSoftware}
                  </div>
                )}
                {nodeBridgeConnected ? (
                  node.nodeBridge?.updateAvailable ? (
                    <div className="inline-flex items-center justify-end gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400 font-mono tabular-nums mt-0.5">
                      <ArrowUpCircle className="w-3 h-3 shrink-0" />
                      <span>
                        Plugin v{node.nodeBridge.pluginVersion ?? '?'} → v
                        {node.nodeBridge.latestPluginVersion} available
                      </span>
                    </div>
                  ) : node.nodeBridge?.pluginVersion ? (
                    <div className="inline-flex items-center justify-end gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400 font-mono tabular-nums mt-0.5">
                      <CheckCircle2 className="w-3 h-3 shrink-0" />
                      <span>Plugin v{node.nodeBridge.pluginVersion} · Up to date</span>
                    </div>
                  ) : null
                ) : (
                  <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
                    Bundled plugin: v{latestNodeBridgeVersion}
                  </div>
                )}
              </div>
            </div>

            {nodeBridgeConnected && node.nodeBridge?.updateAvailable && (
              <div className="p-3.5 bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/60 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
                <ArrowUpCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <span>
                  An updated <span className="font-mono">vortexmc-server</span> release is available (
                  <span className="font-mono tabular-nums">
                    v{node.nodeBridge.pluginVersion ?? '?'} → v{node.nodeBridge.latestPluginVersion}
                  </span>
                  ). Download the updated vortexmc-server Kit {hasPrebuiltNodeJar ? 'or Plugin JAR ' : ''}
                  below and restart <span className="font-mono">{node.name}</span> to update.
                </span>
              </div>
            )}

            {feedback && (
              <div
                className={`px-4 py-2.5 border text-xs ${
                  feedback.type === 'success'
                    ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
                    : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
                }`}
              >
                {feedback.text}
              </div>
            )}

            {/* Endpoint URL & Scoped Secret Token */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-3.5 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    vortexmc-server WebSocket URL
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(effectiveBridgeUrl, 'url')}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 cursor-pointer"
                  >
                    {copiedField === 'url' ? (
                      <>
                        <Check className="w-3 h-3" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        Copy URL
                      </>
                    )}
                  </button>
                </div>
                <div className="text-xs font-mono text-slate-900 dark:text-slate-100 break-all">
                  {effectiveBridgeUrl}
                </div>
              </div>

              <div className="p-3.5 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    <KeyRound className="w-3 h-3" />
                    Node Secret Token
                  </span>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      disabled={revealingToken}
                      onClick={handleToggleRevealToken}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                    >
                      {revealedToken ? (
                        <>
                          <EyeOff className="w-3 h-3" />
                          Hide
                        </>
                      ) : (
                        <>
                          <Eye className="w-3 h-3" />
                          Reveal
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={revealingToken}
                      onClick={handleCopyToken}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 cursor-pointer"
                    >
                      {copiedField === 'token' ? (
                        <>
                          <Check className="w-3 h-3" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          Copy
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRotateToken((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Rotate
                    </button>
                  </div>
                </div>
                <div className="text-xs font-mono text-slate-900 dark:text-slate-100 break-all">
                  {revealedToken ?? node.nodeBridge?.tokenMasked ?? 'Configured on server'}
                </div>
              </div>
            </div>

            {confirmRotateToken && (
              <div className="p-3.5 bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/60 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    Rotating this token immediately disconnects <span className="font-mono">{node.name}</span> until you update{' '}
                    <span className="font-mono">plugins/vortexmc-server/config.yml</span>.
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setConfirmRotateToken(false)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={rotatingToken}
                    onClick={handleRotateToken}
                    className="px-3 py-1.5 text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white cursor-pointer"
                  >
                    {rotatingToken ? 'Rotating...' : 'Confirm Rotate'}
                  </button>
                </div>
              </div>
            )}

            {/* Downloads & Installation Steps */}
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={downloadingAsset !== null}
                onClick={() =>
                  handleDownload('bundle', `vortexmc-server-${node.id}.zip`)
                }
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                {downloadingAsset === 'bundle'
                  ? 'Packaging...'
                  : 'Download vortexmc-server Kit (.zip)'}
              </button>

              <button
                type="button"
                disabled={downloadingAsset !== null}
                onClick={() => handleDownload('config', `config-${node.id}.yml`)}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileCode2 className="w-3.5 h-3.5" />
                {downloadingAsset === 'config' ? 'Downloading...' : 'Download config.yml'}
              </button>

              {hasPrebuiltNodeJar && (
                <button
                  type="button"
                  disabled={downloadingAsset !== null}
                  onClick={() => handleDownload('jar', 'vortexmc-server.jar')}
                  className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  {downloadingAsset === 'jar' ? 'Downloading...' : 'Download Plugin JAR'}
                </button>
              )}
            </div>

            <div className="text-xs text-slate-600 dark:text-slate-400 space-y-1 pt-2 border-t border-slate-200/80 dark:border-slate-800/80">
              <p className="font-medium text-slate-800 dark:text-slate-200">
                Quick setup on {node.name}:
              </p>
              <p>
                1. Extract the downloaded kit and run <span className="font-mono">mvn clean package</span> (Java 17+) to build{' '}
                <span className="font-mono">target/vortexmc-server.jar</span> (or copy the prebuilt JAR if included).
              </p>
              <p>
                2. Place the JAR in <span className="font-mono">plugins/</span> and copy the pre-filled{' '}
                <span className="font-mono">config.yml</span> to{' '}
                <span className="font-mono">plugins/vortexmc-server/config.yml</span>. Ensure the URL uses your VortexMC WireGuard or LAN address.
              </p>
              <p>
                3. Restart {node.name}. Live console logs, remote command execution, and config file editing (<span className="font-mono">server.properties</span>,{' '}
                <span className="font-mono">bukkit.yml</span>, <span className="font-mono">spigot.yml</span>, Paper configs) will activate immediately.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

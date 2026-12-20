import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Package, Plus, Server } from 'lucide-react';
import type {
  BackendServer,
  InstalledPlugin,
  PendingPluginRemoval,
} from '../types/velocity';
import { HangarPluginsPanel, type PluginMutationResponse } from './HangarPluginsPanel';

interface ServerPluginsPanelProps {
  authToken: string | null;
  onUnauthorized?: () => void;
  backends: BackendServer[];
  nodePlugins: Record<string, InstalledPlugin[]>;
  pendingNodePluginRemovals: Record<string, PendingPluginRemoval[]>;
  latestNodeBridgeVersion: string;
  initialNodeId?: string | null;
  onInstallNodePlugin: (
    nodeId: string,
    slug: string,
    version?: string
  ) => Promise<PluginMutationResponse | unknown>;
  onToggleNodePlugin: (
    nodeId: string,
    slug: string,
    enabled: boolean
  ) => Promise<PluginMutationResponse | unknown>;
  onUpdateNodePlugin: (
    nodeId: string,
    slug: string
  ) => Promise<PluginMutationResponse | unknown>;
  onCheckNodeUpdates: (nodeId: string) => Promise<unknown>;
  onUninstallNodePlugin: (
    nodeId: string,
    slug: string
  ) => Promise<PluginMutationResponse | unknown>;
  onShutdownNode: (nodeId: string, reason?: string) => Promise<unknown>;
  onSwitchToVelocityPlugins: () => void;
  onNavigateToServers: () => void;
  onOpenNodeBridge: (nodeId: string) => void;
}

export function ServerPluginsPanel({
  authToken,
  onUnauthorized,
  backends,
  nodePlugins,
  pendingNodePluginRemovals,
  latestNodeBridgeVersion,
  initialNodeId,
  onInstallNodePlugin,
  onToggleNodePlugin,
  onUpdateNodePlugin,
  onCheckNodeUpdates,
  onUninstallNodePlugin,
  onShutdownNode,
  onSwitchToVelocityPlugins,
  onNavigateToServers,
  onOpenNodeBridge,
}: ServerPluginsPanelProps) {
  const [selectedNodeId, setSelectedNodeId] = useState<string>(() => {
    if (initialNodeId && backends.some((b) => b.id === initialNodeId)) {
      return initialNodeId;
    }
    const connected = backends.find((b) => b.nodeBridge?.connected);
    return connected?.id ?? backends[0]?.id ?? '';
  });

  useEffect(() => {
    if (initialNodeId && backends.some((b) => b.id === initialNodeId)) {
      setSelectedNodeId(initialNodeId);
    }
  }, [initialNodeId, backends]);

  useEffect(() => {
    if (backends.length === 0) {
      if (selectedNodeId !== '') {
        setSelectedNodeId('');
      }
      return;
    }
    if (!backends.some((b) => b.id === selectedNodeId)) {
      const connected = backends.find((b) => b.nodeBridge?.connected);
      setSelectedNodeId(connected?.id ?? backends[0].id);
    }
  }, [backends, selectedNodeId]);

  const selectedNode = useMemo(
    () => backends.find((b) => b.id === selectedNodeId) ?? backends[0] ?? null,
    [backends, selectedNodeId]
  );

  if (!selectedNode) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
              Minecraft Server Plugins
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
              Manage Paper, Spigot, Purpur, and Folia plugins per server from Hangar.
            </p>
          </div>

          <button
            type="button"
            onClick={onSwitchToVelocityPlugins}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-white dark:bg-[#111724] hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Package className="w-3.5 h-3.5" />
            Browse Velocity Plugins
          </button>
        </div>

        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-8 sm:p-10 text-center space-y-5">
          <div className="mx-auto w-12 h-12 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500 dark:text-slate-400">
            <Server className="w-6 h-6" />
          </div>

          <div className="max-w-lg mx-auto space-y-2">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              No Minecraft Servers Registered
            </h2>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              Add a Paper, Spigot, Purpur, or Folia server in the Servers tab first to install, toggle, update, and sync Hangar plugins over{' '}
              <span className="font-mono">vortexmc-server</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={onNavigateToServers}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              View Servers &amp; Add Server
            </button>

            <button
              type="button"
              onClick={onSwitchToVelocityPlugins}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Package className="w-3.5 h-3.5" />
              Browse Velocity Plugins
            </button>
          </div>
        </div>
      </div>
    );
  }

  const bridge = selectedNode.nodeBridge;
  const bridgeConnected = Boolean(bridge?.connected);
  const installedList = nodePlugins[selectedNode.id] ?? [];
  const pendingRemovals = pendingNodePluginRemovals[selectedNode.id] ?? [];

  const serverSelectorSlot = (
    <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span className="text-xs font-medium text-slate-500 dark:text-slate-400 mr-1 whitespace-nowrap shrink-0">
          Target Minecraft Server
        </span>
        {backends.map((backend) => {
          const isSelected = backend.id === selectedNode.id;
          const isBridgeOnline = Boolean(backend.nodeBridge?.connected);
          const pluginCount = (nodePlugins[backend.id] ?? []).length;

          return (
            <button
              key={backend.id}
              type="button"
              onClick={() => setSelectedNodeId(backend.id)}
              className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isSelected
                  ? 'bg-emerald-50 dark:bg-emerald-500/15 border-emerald-500/45 text-emerald-800 dark:text-emerald-200'
                  : 'bg-slate-50 dark:bg-slate-900/60 hover:bg-slate-100 dark:hover:bg-slate-800/70 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
              }`}
            >
              <span
                className={`w-2 h-2 shrink-0 ${
                  isBridgeOnline
                    ? 'bg-emerald-500'
                    : 'bg-slate-400 dark:bg-slate-600'
                }`}
                title={isBridgeOnline ? 'vortexmc-server connected' : 'vortexmc-server disconnected'}
              />
              <span>{backend.name}</span>
              <span className="font-mono tabular-nums text-[11px] opacity-75">
                {pluginCount}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums whitespace-nowrap shrink-0">
        <span>
          {selectedNode.host}:{selectedNode.port}
        </span>
        <span>·</span>
        <button
          type="button"
          onClick={() => onOpenNodeBridge(selectedNode.id)}
          className="text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
        >
          vortexmc-server Settings
        </button>
      </div>
    </div>
  );

  const topWarningSlot =
    bridgeConnected && bridge?.updateAvailable ? (
      <div className="px-4 py-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-200">
        <div className="flex items-center gap-2.5 min-w-0">
          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            <span className="font-semibold">{selectedNode.name}</span> is running an older{' '}
            <span className="font-mono">vortexmc-server</span> (
            <span className="font-mono tabular-nums">
              v{bridge.pluginVersion || 'unknown'}
            </span>{' '}
            vs latest{' '}
            <span className="font-mono tabular-nums">
              v{latestNodeBridgeVersion}
            </span>
            ). Update <span className="font-mono">vortexmc-server</span> for live Hangar sync and remote server restart support.
          </span>
        </div>
        <button
          type="button"
          onClick={() => onOpenNodeBridge(selectedNode.id)}
          className="px-3 py-1.5 text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          Update vortexmc-server
        </button>
      </div>
    ) : undefined;

  return (
    <HangarPluginsPanel
      key={selectedNode.id}
      authToken={authToken}
      onUnauthorized={onUnauthorized}
      platform="PAPER"
      title="Minecraft Server Plugins"
      subtitle="Install, update, and toggle Paper, Spigot, Purpur, and Folia plugins per server from"
      targetNoun={selectedNode.name}
      bridgeLabel="vortexmc-server"
      storagePathLabel={`/data/node-plugins/${selectedNode.id}`}
      shutdownActionLabel="server.shutdown"
      serverSelectorSlot={serverSelectorSlot}
      topWarningSlot={topWarningSlot}
      onOpenBridgeSetup={() => onOpenNodeBridge(selectedNode.id)}
      bridgeSetupLabel="Configure vortexmc-server"
      installedPlugins={installedList}
      pendingPluginRemovals={pendingRemovals}
      proxyName={selectedNode.name}
      onlinePlayersCount={selectedNode.onlinePlayers}
      bridgeConnected={bridgeConnected}
      remotePlugins={bridge?.remotePlugins ?? []}
      onInstallPlugin={(slug, version) =>
        onInstallNodePlugin(selectedNode.id, slug, version)
      }
      onTogglePlugin={(slug, enabled) =>
        onToggleNodePlugin(selectedNode.id, slug, enabled)
      }
      onUpdatePlugin={(slug) => onUpdateNodePlugin(selectedNode.id, slug)}
      onCheckUpdates={() => onCheckNodeUpdates(selectedNode.id)}
      onUninstallPlugin={(slug) => onUninstallNodePlugin(selectedNode.id, slug)}
      onShutdownProxy={(reason) => onShutdownNode(selectedNode.id, reason)}
    />
  );
}

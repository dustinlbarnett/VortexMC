import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  Package,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type {
  BridgeRemotePlugin,
  HangarPlatform,
  HangarProjectSummary,
  HangarVersionInfo,
  InstalledPlugin,
  PendingPluginRemoval,
} from '../types/velocity';
import {
  evaluatePluginRuntimeStatus,
  pluginVersionsMatch,
  type PluginRuntimeStatus,
} from '../utils/pluginRuntime';

export interface PluginMutationResponse {
  syncWarning?: string | null;
}

interface HangarPluginsPanelProps {
  authToken: string | null;
  onUnauthorized?: () => void;
  platform?: HangarPlatform;
  title?: string;
  subtitle?: string;
  targetNoun?: string;
  bridgeLabel?: string;
  storagePathLabel?: string;
  shutdownActionLabel?: string;
  serverSelectorSlot?: ReactNode;
  topWarningSlot?: ReactNode;
  onOpenBridgeSetup?: () => void;
  bridgeSetupLabel?: string;
  installedPlugins: InstalledPlugin[];
  pendingPluginRemovals: PendingPluginRemoval[];
  proxyName: string;
  onlinePlayersCount: number;
  bridgeConnected: boolean;
  remotePlugins: BridgeRemotePlugin[];
  onInstallPlugin: (slug: string, version?: string) => Promise<PluginMutationResponse | unknown>;
  onTogglePlugin: (slug: string, enabled: boolean) => Promise<PluginMutationResponse | unknown>;
  onUpdatePlugin: (slug: string) => Promise<PluginMutationResponse | unknown>;
  onCheckUpdates: () => Promise<unknown>;
  onUninstallPlugin: (slug: string) => Promise<PluginMutationResponse | unknown>;
  onShutdownProxy: (reason?: string) => Promise<unknown>;
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCompactNumber(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

const ALLOWED_AVATAR_HOSTS = new Set([
  'hangarcdn.papermc.io',
  'hangar.papermc.io',
  'cdn.modrinth.com',
]);

function resolveLocalAvatarSrc(url: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/api/hangar/avatar?')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && ALLOWED_AVATAR_HOSTS.has(parsed.hostname.toLowerCase())) {
      return `/api/hangar/avatar?url=${encodeURIComponent(parsed.toString())}`;
    }
  } catch {
    return null;
  }
  return null;
}

function PluginAvatar({ url, name }: { url: string | null; name: string }) {
  const src = resolveLocalAvatarSrc(url);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (!src || failedSrc === src) {
    return (
      <div className="w-10 h-10 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700/80 flex items-center justify-center text-sm font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
        {name.slice(0, 2).toUpperCase()}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={`${name} plugin icon`}
      onError={() => setFailedSrc(src)}
      className="w-10 h-10 object-cover bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700/80 shrink-0"
    />
  );
}

function RuntimeStatusTag({ runtime }: { runtime: PluginRuntimeStatus }) {
  if (runtime.state === 'applied') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-emerald-500/12 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 tabular-nums">
        <CheckCircle2 className="w-3 h-3 shrink-0" />
        Active{runtime.runningVersion ? ` (v${runtime.runningVersion})` : ''}
      </span>
    );
  }

  if (runtime.state === 'pending-update') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-amber-500/15 border border-amber-500/35 text-amber-800 dark:text-amber-300 tabular-nums">
        <RotateCw className="w-3 h-3 shrink-0" />
        Restart to apply{runtime.runningVersion ? ` (Running v${runtime.runningVersion})` : ''}
      </span>
    );
  }

  if (runtime.state === 'pending-install' || runtime.state === 'pending-disable') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-amber-500/15 border border-amber-500/35 text-amber-800 dark:text-amber-300 tabular-nums">
        <AlertTriangle className="w-3 h-3 shrink-0" />
        {runtime.label}
      </span>
    );
  }

  if (runtime.state === 'disabled') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400">
        Disabled
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400">
      {runtime.label}
    </span>
  );
}

const CATEGORIES = [
  { id: 'all', label: 'All Categories' },
  { id: 'admin_tools', label: 'Admin Tools' },
  { id: 'chat', label: 'Chat' },
  { id: 'economy', label: 'Economy' },
  { id: 'gameplay', label: 'Gameplay' },
  { id: 'world_management', label: 'World' },
  { id: 'misc', label: 'Misc' },
];

export function HangarPluginsPanel({
  authToken,
  onUnauthorized,
  platform = 'VELOCITY',
  title,
  subtitle,
  targetNoun,
  bridgeLabel,
  storagePathLabel,
  shutdownActionLabel,
  serverSelectorSlot,
  topWarningSlot,
  onOpenBridgeSetup,
  bridgeSetupLabel,
  installedPlugins,
  pendingPluginRemovals,
  proxyName,
  onlinePlayersCount,
  bridgeConnected,
  remotePlugins,
  onInstallPlugin,
  onTogglePlugin,
  onUpdatePlugin,
  onCheckUpdates,
  onUninstallPlugin,
  onShutdownProxy,
}: HangarPluginsPanelProps) {
  const isPaper = platform === 'PAPER';
  const resolvedTargetNoun = targetNoun || (isPaper ? proxyName : 'Velocity');
  const resolvedBridgeLabel = bridgeLabel || (isPaper ? 'vortexmc-server' : 'vortexmc-proxy');
  const resolvedStorageLabel = storagePathLabel || '/data/plugins';
  const resolvedShutdownRpcLabel = shutdownActionLabel || (isPaper ? 'server.shutdown' : 'proxy.shutdown');
  const platformDisplay = isPaper ? 'Paper / Spigot / Purpur / Folia' : 'Velocity';
  const platformShort = isPaper ? 'Minecraft server' : 'Velocity';
  const [activeView, setActiveView] = useState<'installed' | 'browse'>('installed');
  const [installedQuery, setInstalledQuery] = useState('');
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  // Hangar Registry state
  const [hangarQuery, setHangarQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [sort, setSort] = useState('-downloads');
  const [offset, setOffset] = useState(0);
  const [projects, setProjects] = useState<HangarProjectSummary[]>([]);
  const [totalProjects, setTotalProjects] = useState(0);
  const [loadingRegistry, setLoadingRegistry] = useState(false);
  const [registryError, setRegistryError] = useState<string | null>(null);

  // Action, Apply/Restart, & Versions modal state
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [pluginActionMessage, setPluginActionMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const [confirmRestartModalOpen, setConfirmRestartModalOpen] = useState(false);
  const [restartReason, setRestartReason] = useState('Server restarting to apply plugin updates');
  const [restartingProxy, setRestartingProxy] = useState(false);

  const [versionsModalProject, setVersionsModalProject] = useState<{
    slug: string;
    name: string;
  } | null>(null);
  const [versionsList, setVersionsList] = useState<HangarVersionInfo[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);

  const searchAbortRef = useRef<AbortController | null>(null);
  const versionsAbortRef = useRef<AbortController | null>(null);

  // Debounce Hangar search query
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(hangarQuery);
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [hangarQuery]);

  const fetchHangarProjects = useCallback(async () => {
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setLoadingRegistry(true);
    setRegistryError(null);
    try {
      const params = new URLSearchParams({
        platform,
        sort,
        limit: '12',
        offset: String(offset),
      });
      if (debouncedQuery.trim()) params.set('q', debouncedQuery.trim());
      if (category !== 'all') params.set('category', category);

      const res = await fetch(`/api/hangar/projects?${params.toString()}`, {
        signal: controller.signal,
        credentials: 'same-origin',
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Failed to load Hangar registry (${res.status})`);
      }
      setProjects(data.projects || []);
      setTotalProjects(data.total || 0);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setRegistryError(err instanceof Error ? err.message : 'Unable to reach hangar.papermc.io');
    } finally {
      if (searchAbortRef.current === controller) {
        setLoadingRegistry(false);
      }
    }
  }, [authToken, category, debouncedQuery, offset, onUnauthorized, platform, sort]);

  useEffect(() => {
    if (activeView === 'browse') {
      fetchHangarProjects();
    }
    return () => {
      searchAbortRef.current?.abort();
    };
  }, [activeView, fetchHangarProjects]);

  useEffect(() => {
    return () => {
      versionsAbortRef.current?.abort();
    };
  }, []);

  const installedBySlug = useMemo(() => {
    const map = new Map<string, InstalledPlugin>();
    for (const p of installedPlugins) {
      map.set(p.slug.toLowerCase(), p);
    }
    return map;
  }, [installedPlugins]);

  const runtimeBySlug = useMemo(() => {
    const map = new Map<string, PluginRuntimeStatus>();
    for (const plugin of installedPlugins) {
      map.set(
        plugin.slug.toLowerCase(),
        evaluatePluginRuntimeStatus(plugin, bridgeConnected, remotePlugins, resolvedTargetNoun)
      );
    }
    return map;
  }, [installedPlugins, bridgeConnected, remotePlugins, resolvedTargetNoun]);

  const pendingPlugins = useMemo(
    () =>
      installedPlugins.filter((p) => runtimeBySlug.get(p.slug.toLowerCase())?.needsRestart),
    [installedPlugins, runtimeBySlug]
  );

  const pendingChangeItems = useMemo(() => {
    const items: Array<{ key: string; name: string; detail: string }> = [];

    for (const plugin of pendingPlugins) {
      const runtime = runtimeBySlug.get(plugin.slug.toLowerCase());
      let detail = `Install v${plugin.installedVersion}`;
      if (runtime?.state === 'pending-update') {
        detail = runtime.runningVersion
          ? `Update v${runtime.runningVersion} → v${plugin.installedVersion}`
          : `Update to v${plugin.installedVersion}`;
      } else if (runtime?.state === 'pending-disable') {
        detail = runtime.runningVersion
          ? `Disable & unload (running v${runtime.runningVersion})`
          : 'Disable & unload';
      } else if (plugin.pendingAction === 'enable') {
        detail = `Enable & load v${plugin.installedVersion}`;
      }
      items.push({
        key: `plugin:${plugin.slug}`,
        name: plugin.name,
        detail,
      });
    }

    for (const removal of pendingPluginRemovals) {
      items.push({
        key: `removal:${removal.slug}`,
        name: removal.name,
        detail: `Uninstall v${removal.version} (unload on restart)`,
      });
    }

    return items;
  }, [pendingPlugins, pendingPluginRemovals, runtimeBySlug]);

  const hasPendingChanges = pendingChangeItems.length > 0;

  const filteredInstalled = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    if (!q) return installedPlugins;
    return installedPlugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.owner.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
  }, [installedPlugins, installedQuery]);

  const openVersionsModal = async (slug: string, name: string) => {
    versionsAbortRef.current?.abort();
    const controller = new AbortController();
    versionsAbortRef.current = controller;

    setVersionsModalProject({ slug, name });
    setVersionsList([]);
    setLoadingVersions(true);
    try {
      const res = await fetch(
        `/api/hangar/projects/${encodeURIComponent(slug)}/versions?platform=${encodeURIComponent(platform)}`,
        {
          signal: controller.signal,
          credentials: 'same-origin',
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
        }
      );
      if (res.status === 401) {
        onUnauthorized?.();
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to fetch versions');
      setVersionsList(data.versions || []);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setPluginActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to load Hangar versions',
      });
      setVersionsModalProject(null);
    } finally {
      if (versionsAbortRef.current === controller) {
        setLoadingVersions(false);
      }
    }
  };

  const extractSyncWarning = (res: unknown): string | null => {
    if (res && typeof res === 'object' && 'syncWarning' in res) {
      const warning = (res as PluginMutationResponse).syncWarning;
      return typeof warning === 'string' && warning.trim() ? warning : null;
    }
    return null;
  };

  const handleInstall = async (slug: string, version?: string) => {
    setBusySlug(slug);
    setPluginActionMessage(null);
    try {
      const res = await onInstallPlugin(slug, version);
      const syncWarning = extractSyncWarning(res);
      setPluginActionMessage(
        syncWarning
          ? {
              type: 'error',
              text: `Staged ${slug} locally, but live server sync failed: ${syncWarning}`,
            }
          : {
              type: 'success',
              text: version
                ? `Downloaded ${slug} v${version} to plugins/. Restart ${resolvedTargetNoun} to apply the new plugin build.`
                : `Downloaded latest ${platformShort} build of ${slug} to plugins/. Restart ${resolvedTargetNoun} to apply it.`,
            }
      );
      setVersionsModalProject(null);
    } catch (err) {
      setPluginActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to install ${slug}`,
      });
    } finally {
      setBusySlug(null);
    }
  };

  const handleUpdate = async (plugin: InstalledPlugin) => {
    setBusySlug(plugin.slug);
    setPluginActionMessage(null);
    try {
      const res = await onUpdatePlugin(plugin.slug);
      const syncWarning = extractSyncWarning(res);
      setPluginActionMessage(
        syncWarning
          ? {
              type: 'error',
              text: `Staged ${plugin.name} v${plugin.latestVersion} locally, but live server sync failed: ${syncWarning}`,
            }
          : {
              type: 'success',
              text: `Downloaded ${plugin.name} v${plugin.latestVersion} to plugins/. Restart ${resolvedTargetNoun} to apply the update.`,
            }
      );
    } catch (err) {
      setPluginActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Update failed',
      });
    } finally {
      setBusySlug(null);
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true);
    setPluginActionMessage(null);
    try {
      await onCheckUpdates();
      setPluginActionMessage({
        type: 'success',
        text: 'Synchronized version manifests with hangar.papermc.io.',
      });
    } catch (err) {
      setPluginActionMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Update check failed',
      });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleConfirmRestartAndApply = async () => {
    setRestartingProxy(true);
    setPluginActionMessage(null);
    try {
      const reason = restartReason.trim() || 'Server restarting to apply plugin updates';
      await onShutdownProxy(reason);
      setConfirmRestartModalOpen(false);
      setPluginActionMessage({
        type: 'success',
        text: `Graceful ${resolvedTargetNoun} shutdown sent. Pending plugin statuses will clear automatically as soon as ${resolvedTargetNoun} restarts and the ${resolvedBridgeLabel} reconnects.`,
      });
    } catch (err) {
      setPluginActionMessage({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : `Failed to send restart/shutdown command to ${resolvedTargetNoun}`,
      });
    } finally {
      setRestartingProxy(false);
    }
  };

  const outdatedCount = installedPlugins.filter((p) => p.updateAvailable).length;

  return (
    <div className="space-y-6">
      {/* Header & Segmented Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
            {title || 'Hangar Plugin Manager'}
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            {subtitle || `Install, update, and toggle ${platformShort} plugins directly from`}{' '}
            <a
              href={`https://hangar.papermc.io/?platform=${platform}`}
              target="_blank"
              rel="noreferrer"
              className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-700 dark:hover:text-emerald-300 underline underline-offset-4"
            >
              hangar.papermc.io
            </a>
            .
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setActiveView('installed')}
            className={`px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeView === 'installed'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Installed ({installedPlugins.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveView('browse')}
            className={`px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeView === 'browse'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            Browse Hangar Registry
          </button>
        </div>
      </div>

      {serverSelectorSlot}
      {topWarningSlot}

      {pluginActionMessage && (
        <div
          className={`flex items-center justify-between gap-3 px-4 py-3 border text-sm ${
            pluginActionMessage.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{pluginActionMessage.text}</span>
          <button
            type="button"
            onClick={() => setPluginActionMessage(null)}
            className="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Pending Restart / Apply Changes Banner */}
      {bridgeConnected && hasPendingChanges && (
        <div className="bg-amber-50 dark:bg-amber-950/25 border border-amber-300 dark:border-amber-700/60 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1.5 min-w-0">
              <div className="text-sm font-semibold text-amber-950 dark:text-amber-100">
                {pendingChangeItems.length} plugin change{pendingChangeItems.length === 1 ? '' : 's'} waiting for a {resolvedTargetNoun} restart
              </div>
              <p className="text-xs text-amber-900/90 dark:text-amber-200/90 leading-relaxed">
                {resolvedTargetNoun} only loads, replaces, or unloads plugin JARs on startup. Restarting will interrupt connections and disconnect{' '}
                <span className="font-semibold tabular-nums">
                  {onlinePlayersCount} online player{onlinePlayersCount === 1 ? '' : 's'}
                </span>
                .
              </p>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {pendingChangeItems.map((item) => (
                  <span
                    key={item.key}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium bg-white/80 dark:bg-[#0A0E17]/70 border border-amber-300/80 dark:border-amber-700/60 text-amber-950 dark:text-amber-200 tabular-nums"
                  >
                    <span className="font-semibold">{item.name}</span>
                    <span className="text-amber-700 dark:text-amber-400">· {item.detail}</span>
                  </span>
                ))}
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={restartingProxy}
            onClick={() => setConfirmRestartModalOpen(true)}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold bg-amber-600 hover:bg-amber-500 disabled:opacity-60 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Power className="w-3.5 h-3.5" />
            Apply Changes (Restart {resolvedTargetNoun})
          </button>
        </div>
      )}

      {activeView === 'installed' ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px] max-w-sm">
              <Search className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={installedQuery}
                onChange={(e) => setInstalledQuery(e.target.value)}
                placeholder={`Filter installed ${platformShort} plugins...`}
                className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {outdatedCount > 0 && (
                <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
                  {outdatedCount} update{outdatedCount === 1 ? '' : 's'} available
                </span>
              )}
              <button
                type="button"
                disabled={checkingUpdates}
                onClick={handleCheckUpdates}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-white dark:bg-[#111724] hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
                {checkingUpdates ? 'Checking Hangar...' : 'Check Updates'}
              </button>
              <button
                type="button"
                disabled={!bridgeConnected || restartingProxy}
                onClick={() => setConfirmRestartModalOpen(true)}
                title={
                  bridgeConnected
                    ? `Restart ${resolvedTargetNoun} to apply plugin changes (disconnects online players)`
                    : `Connect ${resolvedBridgeLabel} to restart ${resolvedTargetNoun} remotely`
                }
                className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-45 ${
                  hasPendingChanges && bridgeConnected
                    ? 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/40 text-amber-800 dark:text-amber-300'
                    : 'bg-white dark:bg-[#111724] hover:bg-slate-100 dark:hover:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                }`}
              >
                <Power className="w-3.5 h-3.5" />
                Restart {resolvedTargetNoun}
              </button>
            </div>
          </div>

          <div className="px-4 py-2.5 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className={`w-2 h-2 shrink-0 ${
                  bridgeConnected ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
              <span>
                {bridgeConnected
                  ? `${resolvedBridgeLabel} connected — Hangar installs, toggles, updates, and uninstalls sync directly to ${resolvedTargetNoun}'s plugins directory. Restart ${resolvedTargetNoun} to load or unload JAR changes.`
                  : `${resolvedBridgeLabel} not connected — plugins are staged locally in ${resolvedStorageLabel}. Open ${resolvedTargetNoun} in Servers to pair the companion plugin and push JARs directly.`}
              </span>
            </div>
            {!bridgeConnected && onOpenBridgeSetup && (
              <button
                type="button"
                onClick={onOpenBridgeSetup}
                className="px-2.5 py-1 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {bridgeSetupLabel || 'Configure Bridge'}
              </button>
            )}
          </div>

          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden shadow-xs dark:shadow-none">
            {filteredInstalled.length === 0 ? (
              <div className="p-10 text-center">
                <Package className="w-8 h-8 text-slate-400 dark:text-slate-600 mx-auto mb-3" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  {installedPlugins.length === 0
                    ? `No ${platformShort} plugins installed yet`
                    : 'No installed plugins match your filter'}
                </p>
                <p className="text-xs text-slate-500 mt-1 mb-4">
                  Browse the Hangar registry to download {platformDisplay}-compatible JAR builds.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveView('browse')}
                  className="px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer"
                >
                  Browse Hangar Registry
                </button>
              </div>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-slate-800/80">
                {filteredInstalled.map((plugin) => {
                  const runtime =
                    runtimeBySlug.get(plugin.slug.toLowerCase()) ||
                    evaluatePluginRuntimeStatus(plugin, bridgeConnected, remotePlugins);
                  return (
                    <div
                      key={plugin.slug}
                      className="p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/20 transition-colors"
                    >
                      <div className="flex items-start gap-3.5 min-w-0">
                        <PluginAvatar url={plugin.avatarUrl} name={plugin.name} />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {plugin.name}
                            </h3>
                            <span className="px-2 py-0.5 text-[11px] font-mono font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 tabular-nums">
                              Installed v{plugin.installedVersion}
                            </span>
                            <RuntimeStatusTag runtime={runtime} />
                            <a
                              href={plugin.hangarUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`Open ${plugin.name} on Hangar`}
                              className="text-slate-400 dark:text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          </div>
                          <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 line-clamp-1">
                            by {plugin.owner} · {plugin.category.replace('_', ' ')} — {plugin.description}
                          </p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono tabular-nums text-slate-500">
                            <span>{plugin.fileName}{plugin.enabled ? '' : '.disabled'}</span>
                            <span>·</span>
                            <span>{formatBytes(plugin.sizeBytes)}</span>
                            {plugin.sha256Hash && (
                              <>
                                <span>·</span>
                                <span>sha256:{plugin.sha256Hash.slice(0, 10)}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {plugin.updateAvailable && plugin.latestVersion && (
                          <button
                            type="button"
                            disabled={busySlug === plugin.slug}
                            onClick={() => handleUpdate(plugin)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 border border-amber-500/30 transition-colors whitespace-nowrap cursor-pointer"
                          >
                            <ArrowUpCircle className="w-3.5 h-3.5" />
                            Update to {plugin.latestVersion}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => openVersionsModal(plugin.slug, plugin.name)}
                          className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-800/80 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors whitespace-nowrap cursor-pointer"
                        >
                          Versions
                        </button>

                        <button
                          type="button"
                          disabled={busySlug === plugin.slug}
                          onClick={async () => {
                            setBusySlug(plugin.slug);
                            setPluginActionMessage(null);
                            try {
                              const res = await onTogglePlugin(plugin.slug, !plugin.enabled);
                              const syncWarning = extractSyncWarning(res);
                              setPluginActionMessage(
                                syncWarning
                                  ? {
                                      type: 'error',
                                      text: `${!plugin.enabled ? 'Enabled' : 'Disabled'} ${plugin.name} locally, but live server sync failed: ${syncWarning}`,
                                    }
                                  : {
                                      type: 'success',
                                      text: `${!plugin.enabled ? 'Enabled' : 'Disabled'} ${plugin.name} on disk. Restart ${resolvedTargetNoun} to apply the change.`,
                                    }
                              );
                            } catch (err) {
                              setPluginActionMessage({
                                type: 'error',
                                text: err instanceof Error ? err.message : 'Failed to toggle plugin',
                              });
                            } finally {
                              setBusySlug(null);
                            }
                          }}
                          className={`px-3 py-1.5 text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                            plugin.enabled
                              ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25'
                              : 'bg-slate-100 dark:bg-slate-800/60 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {plugin.enabled ? 'Enabled' : 'Disabled'}
                        </button>

                        <button
                          type="button"
                          disabled={busySlug === plugin.slug}
                          aria-label={`Uninstall ${plugin.name}`}
                          onClick={async () => {
                            setBusySlug(plugin.slug);
                            setPluginActionMessage(null);
                            try {
                              const res = await onUninstallPlugin(plugin.slug);
                              const syncWarning = extractSyncWarning(res);
                              setPluginActionMessage(
                                syncWarning
                                  ? {
                                      type: 'error',
                                      text: `Removed ${plugin.name} locally, but live server sync failed: ${syncWarning}`,
                                    }
                                  : {
                                      type: 'success',
                                      text: bridgeConnected
                                        ? `Removed ${plugin.name} from plugins/. Restart ${resolvedTargetNoun} to unload it from memory.`
                                        : `Removed ${plugin.name} from local plugins directory.`,
                                    }
                              );
                            } catch (err) {
                              setPluginActionMessage({
                                type: 'error',
                                text: err instanceof Error ? err.message : 'Failed to uninstall plugin',
                              });
                            } finally {
                              setBusySlug(null);
                            }
                          }}
                          className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {bridgeConnected && remotePlugins.length > 0 && (
            <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden shadow-xs dark:shadow-none">
              <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Loaded Plugins Reported by {resolvedTargetNoun}
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Live plugins currently active on the connected {platformShort} instance.
                  </p>
                </div>
                <span className="text-xs font-mono tabular-nums text-slate-500">
                  {remotePlugins.length} loaded
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800/80 text-slate-500 dark:text-slate-400">
                      <th className="py-2.5 px-5 font-medium">Plugin</th>
                      <th className="py-2.5 px-3 font-medium">Version</th>
                      <th className="py-2.5 px-3 font-medium">Authors</th>
                      <th className="py-2.5 px-5 font-medium">Description</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/80 dark:divide-slate-800/70">
                    {remotePlugins.map((rp) => (
                      <tr key={rp.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/20">
                        <td className="py-2.5 px-5">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{rp.name}</div>
                          <div className="font-mono text-[11px] text-slate-500">
                            {rp.id}
                            {rp.fileName ? ` · ${rp.fileName}` : ''}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {rp.version || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                          {rp.authors || '—'}
                        </td>
                        <td className="py-2.5 px-5 text-slate-600 dark:text-slate-400 max-w-md truncate">
                          {rp.description || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          {/* Hangar Search, Category & Sort Controls */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={hangarQuery}
                onChange={(e) => setHangarQuery(e.target.value)}
                placeholder={
                  isPaper
                    ? 'Search Hangar for Paper / Spigot / Purpur / Folia plugins (e.g. EssentialsX, LuckPerms, WorldEdit)...'
                    : 'Search Hangar for Velocity plugins (e.g. ViaVersion, LuckPerms, MiniMOTD)...'
                }
                className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <select
              aria-label="Filter by category"
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setOffset(0);
              }}
              className="px-3 py-2 text-sm bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-emerald-500 cursor-pointer"
            >
              {CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>

            <select
              aria-label="Sort Hangar plugins"
              value={sort}
              onChange={(e) => {
                setSort(e.target.value);
                setOffset(0);
              }}
              className="px-3 py-2 text-sm bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-emerald-500 cursor-pointer"
            >
              <option value="-downloads">Most Downloads</option>
              <option value="-recent_downloads">Trending Downloads</option>
              <option value="-stars">Most Stars</option>
              <option value="-updated">Recently Updated</option>
            </select>
          </div>

          {registryError && (
            <div className="bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 p-4 flex items-center justify-between text-sm text-rose-800 dark:text-rose-200">
              <span>{registryError}</span>
              <button
                type="button"
                onClick={fetchHangarProjects}
                className="px-3 py-1 text-xs font-medium bg-rose-100 dark:bg-rose-900/50 hover:bg-rose-200 dark:hover:bg-rose-900 text-rose-800 dark:text-rose-100 cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {loadingRegistry ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/80 p-5 h-44 animate-pulse"
                />
              ))}
            </div>
          ) : projects.length === 0 ? (
            <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-10 text-center">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                No {platformDisplay} plugins found on Hangar
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Try broadening your search terms or clearing the category filter.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {projects.map((project) => {
                const installed = installedBySlug.get(project.slug.toLowerCase());
                const runtime = installed ? runtimeBySlug.get(installed.slug.toLowerCase()) : undefined;
                const isBusy = busySlug === project.slug;
                return (
                  <div
                    key={project.id}
                    className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 flex flex-col justify-between gap-4 shadow-xs dark:shadow-none"
                  >
                    <div>
                      <div className="flex items-start gap-3">
                        <PluginAvatar url={project.avatarUrl} name={project.name} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                              {project.name}
                            </h3>
                            <a
                              href={`https://hangar.papermc.io/${encodeURIComponent(
                                project.owner
                              )}/${encodeURIComponent(project.slug)}`}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`View ${project.name} on Hangar`}
                              className="text-slate-400 dark:text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 shrink-0"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          </div>
                          <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 truncate">
                            {project.owner} · {project.category.replace('_', ' ')}
                          </div>
                        </div>
                      </div>

                      <p className="text-xs text-slate-600 dark:text-slate-300 mt-3 line-clamp-2 leading-relaxed">
                        {project.description}
                      </p>

                      {installed && (
                        <div className="mt-3 flex flex-wrap items-center gap-1.5">
                          <span className="px-2 py-0.5 text-[11px] font-mono font-medium bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-300 tabular-nums">
                            Installed v{installed.installedVersion}
                          </span>
                          {runtime && <RuntimeStatusTag runtime={runtime} />}
                        </div>
                      )}
                    </div>

                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800/80 space-y-3">
                      <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                        <span>{formatCompactNumber(project.downloads)} downloads</span>
                        <span>{formatCompactNumber(project.stars)} stars</span>
                      </div>

                      <div className="flex items-center gap-2">
                        {installed ? (
                          installed.updateAvailable && installed.latestVersion ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleUpdate(installed)}
                              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-60 text-amber-800 dark:text-amber-300 border border-amber-500/35 transition-colors whitespace-nowrap cursor-pointer"
                            >
                              <ArrowUpCircle className="w-3.5 h-3.5" />
                              {isBusy ? 'Updating...' : `Update to v${installed.latestVersion}`}
                            </button>
                          ) : (
                            <div className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 tabular-nums">
                              <Check className="w-3.5 h-3.5 shrink-0" />
                              Installed v{installed.installedVersion}
                            </div>
                          )
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleInstall(project.slug)}
                            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            {isBusy ? 'Installing...' : 'Install'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openVersionsModal(project.slug, project.name)}
                          className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Versions
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Pagination */}
          {totalProjects > 12 && (
            <div className="flex items-center justify-between pt-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="font-mono tabular-nums">
                Showing {offset + 1}–{Math.min(offset + projects.length, totalProjects)} of{' '}
                {totalProjects.toLocaleString()} {isPaper ? 'Paper' : 'Velocity'} plugins
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={offset === 0 || loadingRegistry}
                  onClick={() => setOffset((o) => Math.max(0, o - 12))}
                  className="px-3 py-1.5 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 disabled:opacity-40 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={offset + 12 >= totalProjects || loadingRegistry}
                  onClick={() => setOffset((o) => o + 12)}
                  className="px-3 py-1.5 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 disabled:opacity-40 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Restart / Apply Plugin Changes Modal (Server Interruption Warning) */}
      {confirmRestartModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/55 dark:bg-black/75 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 w-full max-w-lg overflow-hidden shadow-xl">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Restart {proxyName} to Apply Changes?
                </h2>
              </div>
              <button
                type="button"
                disabled={restartingProxy}
                onClick={() => setConfirmRestartModalOpen(false)}
                aria-label="Close restart confirmation"
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="p-3.5 bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 text-xs text-rose-900 dark:text-rose-200 space-y-1.5 leading-relaxed">
                <div className="font-semibold text-rose-950 dark:text-rose-100">
                  Server Interruption Warning
                </div>
                <p>
                  Restarting <span className="font-semibold">{proxyName}</span> will interrupt server activity and disconnect{' '}
                  <span className="font-semibold tabular-nums">
                    {onlinePlayersCount} currently online player{onlinePlayersCount === 1 ? '' : 's'}
                  </span>
                  .
                </p>
                <p>
                  {resolvedTargetNoun} cannot safely hot-load or unload plugin JARs at runtime. A full restart is required to apply plugin installs, updates, toggles, or removals.
                </p>
              </div>

              {hasPendingChanges ? (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Pending changes to apply on startup ({pendingChangeItems.length})
                  </div>
                  <div className="max-h-36 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800">
                    {pendingChangeItems.map((item) => (
                      <div
                        key={item.key}
                        className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <span className="font-medium text-slate-900 dark:text-slate-100 truncate">
                          {item.name}
                        </span>
                        <span className="font-mono text-[11px] text-amber-700 dark:text-amber-300 shrink-0 tabular-nums">
                          {item.detail}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  No staged Hangar changes detected, but restarting will reload {proxyName} and apply any manually added or removed JAR files in <span className="font-mono">plugins/</span>.
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="plugin-apply-restart-reason"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  {isPaper ? 'Server broadcast / disconnect notice' : 'Player disconnect message'}
                </label>
                <input
                  id="plugin-apply-restart-reason"
                  type="text"
                  value={restartReason}
                  onChange={(e) => setRestartReason(e.target.value)}
                  placeholder="Server restarting to apply plugin updates"
                  className="w-full px-3 py-2 text-xs bg-white dark:bg-[#0A0E17] border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>

              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Sends a graceful shutdown command (<span className="font-mono">{resolvedShutdownRpcLabel}</span>). If {resolvedTargetNoun} runs under Docker (<span className="font-mono">restart: unless-stopped</span>), systemd, or a restart script, it will start back up automatically; if launched manually, start it again once it exits.
              </p>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0D121D] flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={restartingProxy}
                onClick={() => setConfirmRestartModalOpen(false)}
                className="px-3.5 py-2 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={restartingProxy || !bridgeConnected}
                onClick={handleConfirmRestartAndApply}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Power className="w-3.5 h-3.5" />
                {restartingProxy ? `Restarting ${resolvedTargetNoun}...` : 'Confirm Restart & Apply'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Version Selection Modal */}
      {versionsModalProject && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 dark:bg-black/70 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 w-full max-w-2xl max-h-[82vh] flex flex-col overflow-hidden shadow-xl">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {versionsModalProject.name} — {isPaper ? 'Paper / Server' : 'Velocity'} Builds
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  Select a Release or Snapshot version from Hangar to download into plugins/
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  versionsAbortRef.current?.abort();
                  setVersionsModalProject(null);
                }}
                aria-label="Close version modal"
                className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800/80 flex-1">
              {loadingVersions ? (
                <div className="p-8 text-center text-sm text-slate-600 dark:text-slate-400">
                  Fetching {isPaper ? 'Paper' : 'Velocity'} artifacts from hangar.papermc.io...
                </div>
              ) : versionsList.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-600 dark:text-slate-400">
                  No {isPaper ? 'Paper' : 'Velocity'} builds returned for this project.
                </div>
              ) : (
                versionsList.map((ver) => {
                  const currentInstalled = installedBySlug.get(
                    versionsModalProject.slug.toLowerCase()
                  );
                  const currentRuntime = currentInstalled
                    ? runtimeBySlug.get(currentInstalled.slug.toLowerCase())
                    : undefined;
                  const isInstalledBuild = currentInstalled?.installedVersion === ver.name;
                  const isRunningBuild = Boolean(
                    currentRuntime?.runningVersion &&
                      pluginVersionsMatch(ver.name, currentRuntime.runningVersion)
                  );
                  return (
                    <div
                      key={ver.id}
                      className="px-5 py-3.5 flex items-center justify-between gap-4 hover:bg-slate-50 dark:hover:bg-slate-800/20"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="font-mono font-medium text-slate-900 dark:text-slate-100">{ver.name}</span>
                          <span className="text-xs text-slate-600 dark:text-slate-400">
                            · {ver.channelName} · {formatBytes(ver.sizeBytes)}
                          </span>
                          {!isInstalledBuild && isRunningBuild && (
                            <span className="px-1.5 py-0.5 text-[10px] font-medium bg-amber-500/15 border border-amber-500/30 text-amber-800 dark:text-amber-300">
                              Currently Running
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
                          {new Date(ver.createdAt).toLocaleDateString()} · Author {ver.author}
                          {ver.dependencies.length > 0 &&
                            ` · Deps: ${ver.dependencies.map((d) => d.name).join(', ')}`}
                        </div>
                      </div>

                      {isInstalledBuild ? (
                        currentRuntime?.needsRestart ? (
                          <span className="text-xs font-medium text-amber-600 dark:text-amber-400 whitespace-nowrap shrink-0">
                            Installed (Restart to apply)
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400 whitespace-nowrap shrink-0">
                            {isRunningBuild ? 'Active Build' : 'Installed Build'}
                          </span>
                        )
                      ) : (
                        <button
                          type="button"
                          disabled={busySlug === versionsModalProject.slug}
                          onClick={() => handleInstall(versionsModalProject.slug, ver.name)}
                          className="px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {busySlug === versionsModalProject.slug ? 'Installing...' : 'Install Build'}
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

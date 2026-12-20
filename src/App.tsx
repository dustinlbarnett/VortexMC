import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  LogOut,
  Menu,
  Moon,
  Package,
  RefreshCw,
  Server,
  Settings,
  Sun,
  Terminal,
  Users,
  X,
} from 'lucide-react';
import type { AuthStatusResponse } from './types/velocity';
import { useVelocitySocket } from './hooks/useVelocitySocket';
import { useTheme } from './hooks/useTheme';
import { SetupWizard } from './components/SetupWizard';
import { LoginScreen } from './components/LoginScreen';
import { AddVelocityWizardModal } from './components/AddVelocityWizardModal';
import type { VelocityDetailTab } from './components/VelocityServerDetailPanel';
import type { MinecraftDetailTab } from './components/MinecraftServerDetailPanel';
import { APP_VERSION, formatVersionDisplay, isBetaVersion } from './utils/appVersion';

const OverviewPanel = lazy(() =>
  import('./components/OverviewPanel').then((m) => ({ default: m.OverviewPanel }))
);
const BackendNodesPanel = lazy(() =>
  import('./components/BackendNodesPanel').then((m) => ({ default: m.BackendNodesPanel }))
);
const PlayersPanel = lazy(() =>
  import('./components/PlayersPanel').then((m) => ({ default: m.PlayersPanel }))
);
const HangarPluginsPanel = lazy(() =>
  import('./components/HangarPluginsPanel').then((m) => ({ default: m.HangarPluginsPanel }))
);
const ServerPluginsPanel = lazy(() =>
  import('./components/ServerPluginsPanel').then((m) => ({
    default: m.ServerPluginsPanel,
  }))
);
const TerminalPanel = lazy(() =>
  import('./components/TerminalPanel').then((m) => ({ default: m.TerminalPanel }))
);
const SettingsPanel = lazy(() =>
  import('./components/SettingsPanel').then((m) => ({ default: m.SettingsPanel }))
);

function PanelLoadingFallback() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={i}
            className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 h-28 animate-pulse"
          />
        ))}
      </div>
      <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 h-80 animate-pulse"/>
    </div>
  );
}

type NavTab = 'overview' | 'nodes' | 'players' | 'plugins' | 'terminal' | 'settings';
type PluginsSubTab = 'velocity' | 'servers';

export default function App() {
  const { theme, toggleTheme } = useTheme();

  // Session persists via server-set HttpOnly cookie; optional Bearer token kept in memory
  const [authChecking, setAuthChecking] = useState(true);
  const [isConfigured, setIsConfigured] = useState<boolean>(true);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUsername, setAuthUsername] = useState<string | null>(null);
  const [authCheckError, setAuthCheckError] = useState<string | null>(null);
  const [serverAppVersion, setServerAppVersion] = useState<string>(APP_VERSION);

  const checkAuthStatus = useCallback(async () => {
    setAuthCheckError(null);
    try {
      const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
      if (!res.ok) {
        throw new Error(`Status check failed (${res.status})`);
      }
      const data = (await res.json()) as AuthStatusResponse;
      if (data.appVersion) {
        setServerAppVersion(data.appVersion);
      }
      setIsConfigured(data.configured);
      if (!data.configured) {
        setIsAuthenticated(false);
        setAuthToken(null);
        setAuthUsername(null);
      } else if (data.authenticated) {
        setIsAuthenticated(true);
        setAuthUsername(data.username);
      } else {
        setIsAuthenticated(false);
        setAuthToken(null);
        setAuthUsername(null);
      }
    } catch (err) {
      setAuthCheckError(err instanceof Error ? err.message : 'Unable to reach VortexMC server');
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkAuthStatus();
  }, [checkAuthStatus]);

  const handleUnauthorized = useCallback(() => {
    setIsAuthenticated(false);
    setAuthToken(null);
    setAuthUsername(null);
  }, []);

  const handleLogout = useCallback(async () => {
    setIsAuthenticated(false);
    setAuthToken(null);
    setAuthUsername(null);
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'VortexMC' },
    }).catch(() => undefined);
  }, []);

  const {
    state,
    wsState,
    actionError,
    clearError,
    seedState,
    probeNow,
    setMonitoringPaused,
    updateProxyConfig,
    removeProxyConfig,
    testServerConnection,
    downloadConfigBackup,
    restoreConfigBackup,
    addBackendNode,
    pingBackendNode,
    removeBackendNode,
    installPlugin,
    togglePlugin,
    updatePlugin,
    checkPluginUpdates,
    uninstallPlugin,
    installNodePlugin,
    toggleNodePlugin,
    updateNodePlugin,
    checkNodePluginUpdates,
    uninstallNodePlugin,
    shutdownBackendNode,
    sendConsoleCommand,
    clearConsoleLogs,
    sendNodeConsoleCommand,
    clearNodeConsoleLogs,
    revealNodeBridgeToken,
    rotateNodeBridgeToken,
    downloadNodeBridgeAsset,
    reloadProxy,
    shutdownProxy,
    kickPlayer,
    sendPlayer,
    revealBridgeToken,
    rotateBridgeToken,
    downloadBridgeAsset,
    fetchVelocityToml,
    saveVelocityToml,
    restoreVelocityToml,
    fetchNodeConfigFiles,
    fetchNodeConfigFile,
    saveNodeConfigFile,
    restoreNodeConfigFile,
    fetchLatencyHistory,
    fetchSqliteStorageStats,
    updateSqliteStorageConfig,
    clearSqliteLatencyHistory,
    fetchLogStorageStats,
    updateLogStorageConfig,
    clearSqliteLogHistory,
    fetchLogHistory,
    fetchEmailAlertConfig,
    updateEmailAlertConfig,
    sendTestEmailAlert,
    fetchEmailAlertHistory,
    clearEmailAlertHistory,
  } = useVelocitySocket({
    enabled: isConfigured && isAuthenticated,
    token: isConfigured ? authToken : null,
    onUnauthorized: handleUnauthorized,
  });

  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [pluginsSubTab, setPluginsSubTab] = useState<PluginsSubTab>('velocity');
  const [pluginsMenuOpen, setPluginsMenuOpen] = useState(false);
  const [velocityDetailTab, setVelocityDetailTab] = useState<VelocityDetailTab | null>(null);
  const [selectedNodeView, setSelectedNodeView] = useState<{
    nodeId: string;
    tab: MinecraftDetailTab;
  } | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [probingNow, setProbingNow] = useState(false);
  const [addVelocityWizardOpen, setAddVelocityWizardOpen] = useState(false);
  const [openAddServerTrigger, setOpenAddServerTrigger] = useState(0);

  if (authChecking) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#0A0E17] text-slate-900 dark:text-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 space-y-4 animate-pulse">
          <div className="h-6 w-40 bg-slate-200 dark:bg-slate-800"/>
          <div className="h-4 w-64 bg-slate-200 dark:bg-slate-800"/>
          <div className="h-10 w-full bg-slate-200 dark:bg-slate-800"/>
        </div>
      </div>
    );
  }

  if (authCheckError) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-[#0A0E17] text-slate-900 dark:text-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 space-y-4">
          <h1 className="text-lg font-semibold">Unable to reach server</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">{authCheckError}</p>
          <button
            type="button"
            onClick={() => {
              setAuthChecking(true);
              void checkAuthStatus();
            }}
            className="px-4 py-2 text-sm font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const resolvedAppVersion = state?.appVersion || serverAppVersion || APP_VERSION;

  if (!isConfigured) {
    return (
      <SetupWizard
        theme={theme}
        appVersion={resolvedAppVersion}
        onToggleTheme={toggleTheme}
        onSetupComplete={({ token, username, state: initialState }) => {
          setIsConfigured(true);
          setIsAuthenticated(true);
          setAuthUsername(username);
          setAuthToken(token);
          seedState(initialState);
        }}
      />
    );
  }

  if (!isAuthenticated) {
    return (
      <LoginScreen
        theme={theme}
        appVersion={resolvedAppVersion}
        onToggleTheme={toggleTheme}
        onLoginSuccess={({ token, username }) => {
          setIsAuthenticated(true);
          setAuthUsername(username);
          setAuthToken(token);
        }}
      />
    );
  }

  const totalServerCount = state
    ? state.backends.length + (state.proxyConfigured ? 1 : 0)
    : undefined;

  const totalNodePluginsCount = state
    ? Object.values(state.nodePlugins ?? {}).reduce((sum, list) => sum + list.length, 0)
    : 0;
  const totalPluginsCount = state ? state.plugins.length + totalNodePluginsCount : undefined;

  const backendPlayersTotal = state
    ? state.backends.reduce((sum, b) => sum + (b.status !== 'offline' ? b.onlinePlayers : 0), 0)
    : 0;
  const totalPlayersCount = state
    ? state.proxyConfigured && state.status === 'online'
      ? Math.max(state.metrics.onlinePlayers, state.players.length, backendPlayersTotal)
      : Math.max(state.players.length, backendPlayersTotal)
    : undefined;

  const navItems: Array<{ id: NavTab; label: string; Icon: typeof Activity; count?: number }> = [
    { id: 'overview', label: 'Overview', Icon: Activity },
    { id: 'nodes', label: 'Servers', Icon: Server, count: totalServerCount },
    { id: 'players', label: 'Players', Icon: Users, count: totalPlayersCount },
    { id: 'plugins', label: 'Plugins', Icon: Package, count: totalPluginsCount },
    { id: 'terminal', label: 'Console', Icon: Terminal, count: state?.logs.length },
    { id: 'settings', label: 'Settings', Icon: Settings },
  ];

  const activeLabel = (() => {
    if (activeTab === 'nodes' && velocityDetailTab !== null) {
      const proxyLabel = state?.config.name || 'Velocity';
      return velocityDetailTab === 'toml'
        ? `Servers / ${proxyLabel} / velocity.toml`
        : `Servers / ${proxyLabel}`;
    }
    if (activeTab === 'nodes' && selectedNodeView) {
      const target = state?.backends.find((b) => b.id === selectedNodeView.nodeId);
      const nodeLabel = target?.name ?? 'Server';
      return selectedNodeView.tab === 'config'
        ? `Servers / ${nodeLabel} / Config Files`
        : `Servers / ${nodeLabel}`;
    }
    if (activeTab === 'plugins') {
      return pluginsSubTab === 'velocity'
        ? 'Plugins / Velocity Plugins (Hangar)'
        : 'Plugins / Minecraft Server Plugins';
    }
    return navItems.find((n) => n.id === activeTab)?.label ?? 'Overview';
  })();

  const openVelocityDetail = (tab: VelocityDetailTab = 'bridge') => {
    setSelectedNodeView(null);
    setVelocityDetailTab(tab);
    setActiveTab('nodes');
    setMobileMenuOpen(false);
  };

  const openNodeDetail = (nodeId: string, tab: MinecraftDetailTab = 'bridge') => {
    setVelocityDetailTab(null);
    setSelectedNodeView({ nodeId, tab });
    setActiveTab('nodes');
    setMobileMenuOpen(false);
  };

  const selectTab = (tab: NavTab) => {
    if (tab === 'plugins') {
      if (activeTab === 'plugins') {
        setPluginsMenuOpen((prev) => !prev);
      } else {
        setActiveTab('plugins');
        setPluginsMenuOpen(true);
      }
      setMobileMenuOpen(false);
      return;
    }

    if (tab === 'nodes') {
      setVelocityDetailTab(null);
      setSelectedNodeView(null);
    }

    setActiveTab(tab);
    setMobileMenuOpen(false);
  };

  const selectPluginsSubTab = (subTab: PluginsSubTab) => {
    setActiveTab('plugins');
    setPluginsSubTab(subTab);
    setPluginsMenuOpen(true);
    setMobileMenuOpen(false);
  };

  const handleProbeNow = async () => {
    setProbingNow(true);
    try {
      await probeNow();
    } finally {
      setProbingNow(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-[#0A0E17] text-slate-900 dark:text-slate-100 flex flex-col lg:flex-row">
      {/* Mobile Header Drawer Overlay */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/40 dark:bg-black/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar Navigation (256px) */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 bg-white dark:bg-[#0D131F] border-r border-slate-200 dark:border-slate-800/90 flex flex-col justify-between transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div>
          <div className="h-16 px-6 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0">
                VortexMC
              </span>
              {isBetaVersion(resolvedAppVersion) && (
                <span className="px-1.5 py-0.5 text-[10px] font-mono font-semibold uppercase tracking-wider bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/25 shrink-0">
                  Beta
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              aria-label="Close navigation menu"
              className="lg:hidden p-1 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <nav className="p-3 space-y-1">
            {navItems.map(({ id, label, Icon, count }) => {
              const active = activeTab === id;
              const isPlugins = id === 'plugins';
              const showSubMenu = isPlugins && pluginsMenuOpen;

              return (
                <div key={id} className="space-y-1">
                  <button
                    type="button"
                    onClick={() => selectTab(id)}
                    aria-expanded={isPlugins ? pluginsMenuOpen : undefined}
                    className={`w-full flex items-center justify-between px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{label}</span>
                    </span>
                    <span className="flex items-center gap-2">
                      {count !== undefined && (
                        <span
                          className={`text-xs font-mono tabular-nums ${
                            active ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-500'
                          }`}
                        >
                          {count}
                        </span>
                      )}
                      {isPlugins &&
                        (showSubMenu ? (
                          <ChevronDown className="w-3.5 h-3.5 opacity-75 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 opacity-75 shrink-0" />
                        ))}
                    </span>
                  </button>

                  {showSubMenu && (
                    <div className="ml-4 pl-3 border-l border-slate-200 dark:border-slate-800 space-y-1">
                      <button
                        type="button"
                        onClick={() => selectPluginsSubTab('velocity')}
                        className={`w-full flex items-center justify-between px-2.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          activeTab === 'plugins' && pluginsSubTab === 'velocity'
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <span>Velocity Plugins (Hangar)</span>
                        {state?.plugins.length !== undefined && (
                          <span className="font-mono tabular-nums text-[11px] opacity-80">
                            {state.plugins.length}
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => selectPluginsSubTab('servers')}
                        className={`w-full flex items-center justify-between px-2.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          activeTab === 'plugins' && pluginsSubTab === 'servers'
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <span>Minecraft Server Plugins</span>
                        {state && (
                          <span className="font-mono tabular-nums text-[11px] opacity-80">
                            {totalNodePluginsCount}
                          </span>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </nav>
        </div>

        <div className="p-4 border-t border-slate-200 dark:border-slate-800/80 text-xs text-slate-600 dark:text-slate-400 space-y-2">
          <div className="space-y-1">
            <div className="font-medium text-slate-800 dark:text-slate-300 truncate">
              {state?.proxyConfigured
                ? state.config.name
                : state
                ? 'No Velocity Proxy'
                : 'Velocity Proxy'}
            </div>
            <div className="font-mono tabular-nums text-slate-500 truncate">
              {!state
                ? 'Connecting...'
                : state.proxyConfigured
                ? `${state.config.host}:${state.config.port}`
                : state.backends.length > 0
                ? `${state.backends.length} Minecraft server${state.backends.length === 1 ? '' : 's'}`
                : 'Add a server to begin'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 shrink-0 ${
                wsState === 'connected'
                  ? 'bg-emerald-500'
                  : wsState === 'connecting'
                  ? 'bg-amber-500'
                  : 'bg-rose-500'
              }`}
            />
            <span>
              {wsState === 'connected'
                ? 'WebSocket Connected'
                : wsState === 'connecting'
                ? 'WebSocket Connecting'
                : 'Reconnecting Stream'}
            </span>
          </div>
          {state?.proxyConfigured && (
            <div className="flex items-center gap-2">
              <span
                className={`w-2 h-2 shrink-0 ${
                  state.bridge.connected ? 'bg-emerald-500' : 'bg-slate-400 dark:bg-slate-600'
                }`}
              />
              <span>
                {state.bridge.connected ? 'Bridge Plugin Online' : 'Bridge Plugin Offline'}
              </span>
            </div>
          )}
          <div className="pt-2 border-t border-slate-200/80 dark:border-slate-800/70 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-slate-700 dark:text-slate-300">
              {authUsername || 'admin'}
            </span>
            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-1 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          </div>
          <div className="pt-2 border-t border-slate-200/80 dark:border-slate-800/70 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span>Version</span>
            <span>{formatVersionDisplay(resolvedAppVersion)}</span>
          </div>
        </div>
      </aside>

      {/* Main Content Viewport */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on left, action controls on right */}
        <header className="h-16 px-6 border-b border-slate-200 dark:border-slate-800/80 bg-white/95 dark:bg-[#0A0E17]/95 flex items-center justify-between gap-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-1.5 -ml-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm whitespace-nowrap truncate">
              <span className="text-slate-500">Server Manager</span>
              <span className="text-slate-400 dark:text-slate-600">/</span>
              <span className="font-medium text-slate-900 dark:text-slate-100">{activeLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {wsState === 'connected'
                ? !state?.proxyConfigured && (state?.backends.length ?? 0) === 0
                  ? 'Ready'
                  : state?.status === 'paused'
                  ? 'Paused'
                  : `Live · ${(state?.config.probeIntervalMs ?? 5000) / 1000}s`
                : 'Syncing...'}
            </span>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-[#111724] dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="w-3.5 h-3.5 text-amber-400" />
                  <span className="hidden sm:inline">Light</span>
                </>
              ) : (
                <>
                  <Moon className="w-3.5 h-3.5 text-slate-600" />
                  <span className="hidden sm:inline">Dark</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleProbeNow}
              disabled={!state || probingNow || (!state.proxyConfigured && state.backends.length === 0)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probingNow ? 'animate-spin' : ''}`} />
              Health Check
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 lg:p-8 max-w-[1320px] w-full mx-auto">
          {actionError && (
            <div className="mb-6 flex items-center justify-between gap-3 px-4 py-3 bg-rose-50 dark:bg-rose-950/35 border border-rose-200 dark:border-rose-800/60 text-sm text-rose-800 dark:text-rose-200">
              <span>{actionError}</span>
              <button
                type="button"
                onClick={clearError}
                className="text-rose-500 dark:text-slate-400 hover:text-rose-900 dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {!state ? (
            <PanelLoadingFallback />
          ) : (
            <Suspense fallback={<PanelLoadingFallback />}>
              {activeTab === 'overview' ? (
                <OverviewPanel
                  state={state}
                  onProbeProxy={probeNow}
                  onPingNode={pingBackendNode}
                  onNavigate={(tab) => {
                    if (tab === 'plugins') {
                      setPluginsMenuOpen(true);
                    }
                    if (tab === 'nodes') {
                      setVelocityDetailTab(null);
                      setSelectedNodeView(null);
                    }
                    setActiveTab(tab);
                  }}
                  onOpenVelocityDetail={(tab) => openVelocityDetail(tab)}
                  onOpenNodeDetail={(nodeId, tab) => openNodeDetail(nodeId, tab)}
                  onOpenAddVelocityWizard={() => setAddVelocityWizardOpen(true)}
                  onOpenAddMinecraftServer={() => {
                    setVelocityDetailTab(null);
                    setSelectedNodeView(null);
                    setOpenAddServerTrigger((n) => n + 1);
                    setActiveTab('nodes');
                  }}
                  onRevealBridgeToken={revealBridgeToken}
                  onDownloadBridgeAsset={downloadBridgeAsset}
                  onFetchLatencyHistory={fetchLatencyHistory}
                />
              ) : activeTab === 'nodes' ? (
                <BackendNodesPanel
                  proxyConfigured={state.proxyConfigured}
                  proxyConfig={state.config}
                  proxyStatus={state.status}
                  proxyMetrics={state.metrics}
                  proxyUptimeSeconds={state.uptimeSeconds}
                  proxyLastProbeError={state.lastProbeError}
                  bridge={state.bridge}
                  backends={state.backends}
                  nodeBridgeUrl={state.nodeBridgeUrl}
                  hasPrebuiltNodeJar={state.hasPrebuiltNodeJar}
                  latestNodeBridgeVersion={state.latestNodeBridgeVersion}
                  openAddServerTrigger={openAddServerTrigger}
                  velocityDetailTab={velocityDetailTab}
                  selectedNodeView={selectedNodeView}
                  onSetVelocityDetailTab={(tab) => {
                    setSelectedNodeView(null);
                    setVelocityDetailTab(tab);
                  }}
                  onSetSelectedNodeView={(view) => {
                    setVelocityDetailTab(null);
                    setSelectedNodeView(view);
                  }}
                  onOpenAddVelocityWizard={() => setAddVelocityWizardOpen(true)}
                  onTestConnection={testServerConnection}
                  onUpdateProxyConfig={updateProxyConfig}
                  onRemoveProxy={removeProxyConfig}
                  onProbeProxy={probeNow}
                  onSetMonitoringPaused={setMonitoringPaused}
                  onReloadProxy={reloadProxy}
                  onShutdownProxy={shutdownProxy}
                  onRevealBridgeToken={revealBridgeToken}
                  onRotateBridgeToken={rotateBridgeToken}
                  onDownloadBridgeAsset={downloadBridgeAsset}
                  onFetchToml={fetchVelocityToml}
                  onSaveToml={saveVelocityToml}
                  onRestoreToml={restoreVelocityToml}
                  onFetchNodeConfigFiles={fetchNodeConfigFiles}
                  onFetchNodeConfigFile={fetchNodeConfigFile}
                  onSaveNodeConfigFile={saveNodeConfigFile}
                  onRestoreNodeConfigFile={restoreNodeConfigFile}
                  onAddNode={addBackendNode}
                  onPingNode={pingBackendNode}
                  onRemoveNode={removeBackendNode}
                  onRevealNodeToken={revealNodeBridgeToken}
                  onRotateNodeToken={rotateNodeBridgeToken}
                  onDownloadNodeBridgeAsset={downloadNodeBridgeAsset}
                />
              ) : activeTab === 'players' ? (
                <PlayersPanel
                  players={state.players}
                  backends={state.backends}
                  proxyConfigured={state.proxyConfigured}
                  bridgeConnected={state.bridge.connected}
                  onKickPlayer={kickPlayer}
                  onSendPlayer={sendPlayer}
                  onNavigateToBridge={() =>
                    state.proxyConfigured ? openVelocityDetail('bridge') : selectTab('nodes')
                  }
                  onNavigateToServers={() => selectTab('nodes')}
                />
              ) : activeTab === 'plugins' ? (
                pluginsSubTab === 'velocity' ? (
                  <HangarPluginsPanel
                    authToken={authToken}
                    onUnauthorized={handleUnauthorized}
                    installedPlugins={state.plugins}
                    pendingPluginRemovals={state.pendingPluginRemovals}
                    proxyName={state.config.name}
                    onlinePlayersCount={state.metrics.onlinePlayers}
                    bridgeConnected={state.bridge.connected}
                    remotePlugins={state.bridge.remotePlugins}
                    onInstallPlugin={installPlugin}
                    onTogglePlugin={togglePlugin}
                    onUpdatePlugin={updatePlugin}
                    onCheckUpdates={checkPluginUpdates}
                    onUninstallPlugin={uninstallPlugin}
                    onShutdownProxy={shutdownProxy}
                  />
                ) : (
                  <ServerPluginsPanel
                    authToken={authToken}
                    onUnauthorized={handleUnauthorized}
                    backends={state.backends}
                    nodePlugins={state.nodePlugins ?? {}}
                    pendingNodePluginRemovals={state.pendingNodePluginRemovals ?? {}}
                    latestNodeBridgeVersion={state.latestNodeBridgeVersion}
                    onInstallNodePlugin={installNodePlugin}
                    onToggleNodePlugin={toggleNodePlugin}
                    onUpdateNodePlugin={updateNodePlugin}
                    onCheckNodeUpdates={checkNodePluginUpdates}
                    onUninstallNodePlugin={uninstallNodePlugin}
                    onShutdownNode={shutdownBackendNode}
                    onSwitchToVelocityPlugins={() => selectPluginsSubTab('velocity')}
                    onNavigateToServers={() => selectTab('nodes')}
                    onOpenNodeBridge={(nodeId) => openNodeDetail(nodeId, 'bridge')}
                  />
                )
              ) : activeTab === 'settings' ? (
                <SettingsPanel
                  appVersion={resolvedAppVersion}
                  proxyConfigured={state.proxyConfigured}
                  backendsCount={state.backends.length}
                  proxyStatus={state.status}
                  bridge={state.bridge}
                  latestNodeBridgeVersion={state.latestNodeBridgeVersion}
                  telemetryStorage={state.telemetryStorage}
                  logStorage={state.logStorage}
                  onProbeNow={probeNow}
                  onSetMonitoringPaused={setMonitoringPaused}
                  onDownloadBackup={downloadConfigBackup}
                  onRestoreBackup={restoreConfigBackup}
                  onFetchSqliteStats={fetchSqliteStorageStats}
                  onUpdateSqliteStorage={updateSqliteStorageConfig}
                  onClearSqliteHistory={clearSqliteLatencyHistory}
                  onFetchLogStats={fetchLogStorageStats}
                  onUpdateLogStorage={updateLogStorageConfig}
                  onClearLogHistory={clearSqliteLogHistory}
                  onFetchEmailAlertConfig={fetchEmailAlertConfig}
                  onUpdateEmailAlertConfig={updateEmailAlertConfig}
                  onSendTestEmailAlert={sendTestEmailAlert}
                  onFetchEmailAlertHistory={fetchEmailAlertHistory}
                  onClearEmailAlertHistory={clearEmailAlertHistory}
                />
              ) : (
                <TerminalPanel
                  logs={state.logs}
                  nodeLogs={state.nodeLogs}
                  backends={state.backends}
                  status={state.status}
                  proxyName={state.config.name}
                  bridgeConnected={state.bridge.connected}
                  onRunCommand={sendConsoleCommand}
                  onClearLogs={clearConsoleLogs}
                  onRunNodeCommand={sendNodeConsoleCommand}
                  onClearNodeLogs={clearNodeConsoleLogs}
                  onOpenNodePairing={(nodeId) => openNodeDetail(nodeId, 'bridge')}
                  onLoadOlderLogs={fetchLogHistory}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>

      <AddVelocityWizardModal
        open={addVelocityWizardOpen}
        onClose={() => setAddVelocityWizardOpen(false)}
        onTestConnection={testServerConnection}
        onSaveProxy={updateProxyConfig}
        onRestoreBackup={restoreConfigBackup}
      />
    </div>
  );
}

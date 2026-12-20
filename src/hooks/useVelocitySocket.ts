import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BackendServer,
  BackendsDelta,
  BridgeStatus,
  ConfigBackupPayload,
  ConnectedPlayer,
  EmailAlertConfig,
  EmailAlertHistoryEntry,
  EmailAlertUpdatePayload,
  EmailTestResult,
  InstalledPlugin,
  LatencyHistoryQueryResponse,
  LogHistoryQueryResponse,
  LogStorageConfig,
  LogStorageStats,
  MemoryHistoryQueryResponse,
  NodeBridgeStatus,
  PlayersDelta,
  PluginsDelta,
  ProxyConfig,
  ServerConfigFilesResponse,
  ServerConfigSaveResult,
  ServerConfigState,
  SetupTestResult,
  SqliteStorageStats,
  VelocityDashboardState,
  VelocityTomlSaveResult,
  VelocityTomlState,
  WsClientMessage,
  WsServerMessage,
} from '../types/velocity';

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting';

const PLAYER_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });

function applyBackendsDelta(current: BackendServer[], delta: BackendsDelta): BackendServer[] {
  const removedSet = new Set(delta.removed ?? []);
  const updatesMap = new Map((delta.updated ?? []).map((u) => [u.id, u]));

  const next = current
    .filter((b) => !removedSet.has(b.id))
    .map((b) => {
      const patch = updatesMap.get(b.id);
      return patch ? { ...b, ...patch } : b;
    });

  if (delta.added && delta.added.length > 0) {
    const existingIds = new Set(next.map((b) => b.id));
    for (const node of delta.added) {
      if (!existingIds.has(node.id)) {
        next.push(node);
        existingIds.add(node.id);
      }
    }
  }

  return next;
}

function applyPlayersDelta(current: ConnectedPlayer[], delta: PlayersDelta): ConnectedPlayer[] {
  const removedSet = new Set(delta.removed ?? []);
  const updatesMap = new Map((delta.updated ?? []).map((u) => [u.uuid, u]));

  const next = current
    .filter((p) => !removedSet.has(p.uuid))
    .map((p) => {
      const patch = updatesMap.get(p.uuid);
      return patch ? { ...p, ...patch } : p;
    });

  let orderChanged = removedSet.size > 0;
  if (delta.added && delta.added.length > 0) {
    const existingUuids = new Set(next.map((p) => p.uuid));
    for (const player of delta.added) {
      if (!existingUuids.has(player.uuid)) {
        next.push(player);
        existingUuids.add(player.uuid);
        orderChanged = true;
      }
    }
  }

  if (orderChanged) {
    next.sort((a, b) => PLAYER_NAME_COLLATOR.compare(a.username, b.username));
  }

  return next;
}

function applyPluginsDelta(current: InstalledPlugin[], delta: PluginsDelta): InstalledPlugin[] {
  const removedSet = new Set((delta.removed ?? []).map((s) => s.toLowerCase()));
  const upsertMap = new Map(
    (delta.upserted ?? []).map((p) => [p.slug.toLowerCase(), p])
  );

  const next: InstalledPlugin[] = [];
  const seen = new Set<string>();

  for (const plugin of current) {
    const key = plugin.slug.toLowerCase();
    if (removedSet.has(key)) continue;
    const replacement = upsertMap.get(key);
    next.push(replacement ?? plugin);
    seen.add(key);
  }

  for (const [key, plugin] of upsertMap) {
    if (!seen.has(key) && !removedSet.has(key)) {
      next.push(plugin);
      seen.add(key);
    }
  }

  return next;
}

interface UseVelocitySocketOptions {
  enabled: boolean;
  token: string | null;
  onUnauthorized: () => void;
}

export function useVelocitySocket({ enabled, token, onUnauthorized }: UseVelocitySocketOptions) {
  const [state, setState] = useState<VelocityDashboardState | null>(null);
  const [wsState, setWsState] = useState<WsConnectionState>('connecting');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number>(Date.now());
  const [actionError, setActionError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number>(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const disposedRef = useRef<boolean>(false);
  const hasWsInitRef = useRef<boolean>(false);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  const fetchInitialSnapshot = useCallback(
    async (authToken: string | null, signal: AbortSignal) => {
      try {
        const res = await fetch('/api/state', {
          signal,
          credentials: 'same-origin',
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
        });
        if (res.status === 401) {
          onUnauthorizedRef.current();
          return;
        }
        if (res.ok) {
          const snapshot = (await res.json()) as VelocityDashboardState;
          if (!disposedRef.current && !hasWsInitRef.current) {
            setState((prev) => prev ?? snapshot);
            setLastUpdatedAt(Date.now());
          }
        }
      } catch {
        // Aborted or WebSocket will hydrate once connected
      }
    },
    []
  );

  const connect = useCallback((authToken: string | null) => {
    if (disposedRef.current) return;

    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      if (authToken) {
        const authMsg: WsClientMessage = { type: 'auth', token: authToken };
        ws.send(JSON.stringify(authMsg));
      }
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as WsServerMessage;
        setLastUpdatedAt(Date.now());

        if (msg.type === 'auth:ok') {
          retryRef.current = 0;
          setWsState('connected');
        } else if (msg.type === 'auth:error') {
          onUnauthorizedRef.current();
        } else if (msg.type === 'state:init') {
          hasWsInitRef.current = true;
          setState(msg.payload);
        } else if (msg.type === 'telemetry:tick') {
          setState((prev) => {
            if (!prev) return prev;
            const d = msg.payload;
            const nextHistory = d.latencyPoint
              ? [...prev.latencyHistory, d.latencyPoint].slice(-60)
              : prev.latencyHistory;
            return {
              ...prev,
              proxyConfigured:
                d.proxyConfigured !== undefined ? d.proxyConfigured : prev.proxyConfigured,
              status: d.status ?? prev.status,
              onlineSince: d.onlineSince !== undefined ? d.onlineSince : prev.onlineSince,
              uptimeSeconds: d.uptimeSeconds ?? prev.uptimeSeconds,
              lastProbeAt: d.lastProbeAt !== undefined ? d.lastProbeAt : prev.lastProbeAt,
              lastProbeError:
                d.lastProbeError !== undefined ? d.lastProbeError : prev.lastProbeError,
              metrics: d.metrics ? { ...prev.metrics, ...d.metrics } : prev.metrics,
              latencyHistory: nextHistory,
              backends: d.backends ? applyBackendsDelta(prev.backends, d.backends) : prev.backends,
              players: d.players ? applyPlayersDelta(prev.players, d.players) : prev.players,
              config: d.configPatch ? { ...prev.config, ...d.configPatch } : prev.config,
            };
          });
        } else if (msg.type === 'proxy:status') {
          setState((prev) => {
            if (!prev) return prev;
            const p = msg.payload;
            return {
              ...prev,
              proxyConfigured:
                p.proxyConfigured !== undefined ? p.proxyConfigured : prev.proxyConfigured,
              status: p.status,
              onlineSince: p.onlineSince !== undefined ? p.onlineSince : prev.onlineSince,
              uptimeSeconds: p.uptimeSeconds ?? prev.uptimeSeconds,
              lastProbeAt: p.lastProbeAt !== undefined ? p.lastProbeAt : prev.lastProbeAt,
              lastProbeError:
                p.lastProbeError !== undefined ? p.lastProbeError : prev.lastProbeError,
              metrics: p.metrics ? { ...prev.metrics, ...p.metrics } : prev.metrics,
              config: p.configPatch ? { ...prev.config, ...p.configPatch } : prev.config,
            };
          });
        } else if (msg.type === 'backends:delta') {
          setState((prev) =>
            prev ? { ...prev, backends: applyBackendsDelta(prev.backends, msg.payload) } : prev
          );
        } else if (msg.type === 'players:delta') {
          setState((prev) =>
            prev ? { ...prev, players: applyPlayersDelta(prev.players, msg.payload) } : prev
          );
        } else if (msg.type === 'plugins:delta') {
          setState((prev) =>
            prev ? { ...prev, plugins: applyPluginsDelta(prev.plugins, msg.payload) } : prev
          );
        } else if (msg.type === 'config:updated') {
          setState((prev) => (prev ? { ...prev, config: msg.payload } : prev));
        } else if (msg.type === 'event:new') {
          setState((prev) => {
            if (!prev) return prev;
            if (prev.events.some((e) => e.id === msg.payload.id)) return prev;
            return {
              ...prev,
              events: [msg.payload, ...prev.events].slice(0, 40),
            };
          });
        } else if (msg.type === 'log:new') {
          setState((prev) => {
            if (!prev) return prev;
            if (prev.logs.some((l) => l.id === msg.payload.id)) return prev;
            return {
              ...prev,
              logs: [...prev.logs, msg.payload].slice(-250),
            };
          });
        } else if (msg.type === 'logs:cleared') {
          setState((prev) =>
            prev
              ? {
                  ...prev,
                  logs: msg.payload?.initialLog ? [msg.payload.initialLog] : [],
                }
              : prev
          );
        } else if (msg.type === 'velocityUpdate:updated') {
          setState((prev) => (prev ? { ...prev, velocityUpdate: msg.payload } : prev));
        } else if (msg.type === 'bridge:updated') {
          setState((prev) => (prev ? { ...prev, bridge: msg.payload } : prev));
        } else if (msg.type === 'node:log:new') {
          setState((prev) => {
            if (!prev) return prev;
            const { nodeId, entry } = msg.payload;
            const existing = prev.nodeLogs[nodeId] ?? [];
            if (existing.some((l) => l.id === entry.id)) return prev;
            return {
              ...prev,
              nodeLogs: {
                ...prev.nodeLogs,
                [nodeId]: [...existing, entry].slice(-250),
              },
            };
          });
        } else if (msg.type === 'node:logs:cleared') {
          setState((prev) => {
            if (!prev) return prev;
            const { nodeId, initialLog } = msg.payload;
            return {
              ...prev,
              nodeLogs: {
                ...prev.nodeLogs,
                [nodeId]: initialLog ? [initialLog] : [],
              },
            };
          });
        } else if (msg.type === 'pendingPluginRemovals:updated') {
          setState((prev) =>
            prev ? { ...prev, pendingPluginRemovals: msg.payload } : prev
          );
        } else if (msg.type === 'node:plugins:delta') {
          setState((prev) => {
            if (!prev) return prev;
            const { nodeId, delta } = msg.payload;
            const currentList = prev.nodePlugins[nodeId] ?? [];
            const nextList = applyPluginsDelta(currentList, delta);
            return {
              ...prev,
              nodePlugins: {
                ...prev.nodePlugins,
                [nodeId]: nextList,
              },
            };
          });
        } else if (msg.type === 'node:pendingPluginRemovals:updated') {
          setState((prev) => {
            if (!prev) return prev;
            const { nodeId, removals } = msg.payload;
            return {
              ...prev,
              pendingNodePluginRemovals: {
                ...prev.pendingNodePluginRemovals,
                [nodeId]: removals,
              },
            };
          });
        } else if (msg.type === 'node:bridge:updated') {
          setState((prev) => {
            if (!prev) return prev;
            const { nodeId, status } = msg.payload;
            return {
              ...prev,
              backends: prev.backends.map((b) =>
                b.id === nodeId ? { ...b, nodeBridge: status } : b
              ),
            };
          });
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = (ev) => {
      if (disposedRef.current) return;
      if (ev.code === 4001) {
        onUnauthorizedRef.current();
        return;
      }
      setWsState('reconnecting');
      const delay = Math.min(8000, 1000 * Math.pow(2, retryRef.current));
      retryRef.current += 1;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      reconnectTimerRef.current = window.setTimeout(() => connect(authToken), delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      disposedRef.current = true;
      hasWsInitRef.current = false;
      setState(null);
      setWsState('connecting');
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.close();
        wsRef.current = null;
      }
      return;
    }

    disposedRef.current = false;
    hasWsInitRef.current = false;
    setWsState('connecting');
    const controller = new AbortController();
    fetchInitialSnapshot(token, controller.signal);
    connect(token);

    return () => {
      disposedRef.current = true;
      controller.abort();
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [enabled, token, connect, fetchInitialSnapshot]);

  const requestJson = useCallback(
    async <T,>(url: string, options?: RequestInit): Promise<T> => {
      setActionError(null);
      const res = await fetch(url, {
        ...options,
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'VortexMC',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(options?.headers || {}),
        },
      });
      if (res.status === 401) {
        onUnauthorizedRef.current();
        throw new Error('Session expired. Please sign in again.');
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = (data as { error?: string }).error || `Request failed (${res.status})`;
        setActionError(msg);
        throw new Error(msg);
      }
      return data as T;
    },
    [token]
  );

  const probeNow = useCallback(
    () =>
      requestJson<{ ok: boolean; state: VelocityDashboardState }>('/api/proxy/probe', {
        method: 'POST',
      }),
    [requestJson]
  );

  const setMonitoringPaused = useCallback(
    (paused: boolean) =>
      requestJson<{ ok: boolean; state: VelocityDashboardState }>('/api/proxy/monitoring', {
        method: 'POST',
        body: JSON.stringify({ paused }),
      }),
    [requestJson]
  );

  const updateProxyConfig = useCallback(
    async (patch: Partial<ProxyConfig>) => {
      const res = await requestJson<{ ok: boolean; config: ProxyConfig; state?: VelocityDashboardState }>(
        '/api/proxy/config',
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      );
      if (res.state) {
        setState(res.state);
      }
      return res;
    },
    [requestJson]
  );

  const removeProxyConfig = useCallback(async () => {
    const res = await requestJson<{ ok: boolean; state?: VelocityDashboardState }>(
      '/api/proxy/config',
      {
        method: 'DELETE',
      }
    );
    if (res.state) {
      setState(res.state);
    }
    return res;
  }, [requestJson]);

  const testServerConnection = useCallback(
    (host: string, port: number) =>
      requestJson<SetupTestResult>('/api/servers/test-connection', {
        method: 'POST',
        body: JSON.stringify({ host, port }),
      }),
    [requestJson]
  );

  const downloadConfigBackup = useCallback(async () => {
    setActionError(null);
    const res = await fetch('/api/config/backup', {
      credentials: 'same-origin',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (res.status === 401) {
      onUnauthorizedRef.current();
      throw new Error('Session expired. Please sign in again.');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const msg = (data as { error?: string }).error || `Backup export failed (${res.status})`;
      setActionError(msg);
      throw new Error(msg);
    }
    const text = await res.text();
    const dateSlug = new Date().toISOString().slice(0, 10);
    const filename = `vortexmc-backup-${dateSlug}.json`;
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
    return filename;
  }, [token]);

  const restoreConfigBackup = useCallback(
    async (backup: ConfigBackupPayload) => {
      const res = await requestJson<{
        ok: boolean;
        state: VelocityDashboardState;
        restoredBackends: number;
      }>('/api/config/restore', {
        method: 'POST',
        body: JSON.stringify(backup),
      });
      if (res.state) {
        setState(res.state);
      }
      return res;
    },
    [requestJson]
  );

  const addBackendNode = useCallback(
    (input: { name: string; host: string; port: number; maxPlayers: number }) =>
      requestJson<{ ok: boolean; node: BackendServer }>('/api/backends', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    [requestJson]
  );

  const pingBackendNode = useCallback(
    (id: string) =>
      requestJson<{ ok: boolean; node: BackendServer }>(
        `/api/backends/${encodeURIComponent(id)}/ping`,
        { method: 'POST' }
      ),
    [requestJson]
  );

  const removeBackendNode = useCallback(
    (id: string) =>
      requestJson(`/api/backends/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
    [requestJson]
  );

  const installPlugin = useCallback(
    (slug: string, version?: string) =>
      requestJson<{ ok: boolean; plugin: InstalledPlugin; plugins: InstalledPlugin[] }>(
        '/api/plugins/install',
        {
          method: 'POST',
          body: JSON.stringify({ slug, version }),
        }
      ),
    [requestJson]
  );

  const togglePlugin = useCallback(
    (slug: string, enabled: boolean) =>
      requestJson<{ ok: boolean; plugin: InstalledPlugin; plugins: InstalledPlugin[] }>(
        `/api/plugins/${encodeURIComponent(slug)}/toggle`,
        {
          method: 'POST',
          body: JSON.stringify({ enabled }),
        }
      ),
    [requestJson]
  );

  const updatePlugin = useCallback(
    (slug: string) =>
      requestJson<{ ok: boolean; plugin: InstalledPlugin; plugins: InstalledPlugin[] }>(
        `/api/plugins/${encodeURIComponent(slug)}/update`,
        {
          method: 'POST',
        }
      ),
    [requestJson]
  );

  const checkPluginUpdates = useCallback(
    () =>
      requestJson<{ ok: boolean; plugins: InstalledPlugin[] }>('/api/plugins/check-updates', {
        method: 'POST',
      }),
    [requestJson]
  );

  const uninstallPlugin = useCallback(
    (slug: string) =>
      requestJson<{ ok: boolean; plugins: InstalledPlugin[] }>(
        `/api/plugins/${encodeURIComponent(slug)}`,
        {
          method: 'DELETE',
        }
      ),
    [requestJson]
  );

  const installNodePlugin = useCallback(
    (nodeId: string, slug: string, version?: string) =>
      requestJson<{
        ok: boolean;
        nodeId: string;
        plugin: InstalledPlugin;
        plugins: InstalledPlugin[];
        syncedToServer: boolean;
        syncWarning?: string | null;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/plugins/install`, {
        method: 'POST',
        body: JSON.stringify({ slug, version }),
      }),
    [requestJson]
  );

  const toggleNodePlugin = useCallback(
    (nodeId: string, slug: string, enabled: boolean) =>
      requestJson<{
        ok: boolean;
        nodeId: string;
        plugin: InstalledPlugin;
        plugins: InstalledPlugin[];
        syncedToServer: boolean;
        syncWarning?: string | null;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/plugins/${encodeURIComponent(slug)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ enabled }),
      }),
    [requestJson]
  );

  const updateNodePlugin = useCallback(
    (nodeId: string, slug: string) =>
      requestJson<{
        ok: boolean;
        nodeId: string;
        plugin: InstalledPlugin;
        plugins: InstalledPlugin[];
        syncedToServer: boolean;
        syncWarning?: string | null;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/plugins/${encodeURIComponent(slug)}/update`, {
        method: 'POST',
      }),
    [requestJson]
  );

  const checkNodePluginUpdates = useCallback(
    (nodeId: string) =>
      requestJson<{ ok: boolean; nodeId: string; plugins: InstalledPlugin[] }>(
        `/api/nodes/${encodeURIComponent(nodeId)}/plugins/check-updates`,
        {
          method: 'POST',
        }
      ),
    [requestJson]
  );

  const uninstallNodePlugin = useCallback(
    (nodeId: string, slug: string) =>
      requestJson<{
        ok: boolean;
        nodeId: string;
        plugins: InstalledPlugin[];
        syncedToServer: boolean;
        syncWarning?: string | null;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/plugins/${encodeURIComponent(slug)}`, {
        method: 'DELETE',
      }),
    [requestJson]
  );

  const shutdownBackendNode = useCallback(
    (nodeId: string, reason?: string) =>
      requestJson<{ ok: boolean; message?: string }>(
        `/api/nodes/${encodeURIComponent(nodeId)}/shutdown`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }
      ),
    [requestJson]
  );

  const sendConsoleCommand = useCallback(
    (command: string) =>
      requestJson('/api/console/command', {
        method: 'POST',
        body: JSON.stringify({ command }),
      }),
    [requestJson]
  );

  const clearConsoleLogs = useCallback(
    () =>
      requestJson('/api/console/clear', {
        method: 'POST',
      }),
    [requestJson]
  );

  const sendNodeConsoleCommand = useCallback(
    (nodeId: string, command: string) =>
      requestJson(`/api/nodes/${encodeURIComponent(nodeId)}/console/command`, {
        method: 'POST',
        body: JSON.stringify({ command }),
      }),
    [requestJson]
  );

  const clearNodeConsoleLogs = useCallback(
    (nodeId: string) =>
      requestJson(`/api/nodes/${encodeURIComponent(nodeId)}/console/clear`, {
        method: 'POST',
      }),
    [requestJson]
  );

  const revealNodeBridgeToken = useCallback(
    (nodeId: string) =>
      requestJson<{ token: string; nodeBridgeUrl: string; nodeName: string }>(
        `/api/nodes/${encodeURIComponent(nodeId)}/bridge/token`,
        {
          method: 'POST',
        }
      ),
    [requestJson]
  );

  const rotateNodeBridgeToken = useCallback(
    async (nodeId: string) => {
      const res = await requestJson<{
        ok: boolean;
        status: NodeBridgeStatus;
        token: string;
        nodeBridgeUrl: string;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/bridge/rotate-token`, {
        method: 'POST',
      });
      if (res.status) {
        setState((prev) =>
          prev
            ? {
                ...prev,
                backends: prev.backends.map((b) =>
                  b.id === nodeId ? { ...b, nodeBridge: res.status } : b
                ),
              }
            : prev
        );
      }
      return res;
    },
    [requestJson]
  );

  const downloadNodeBridgeAsset = useCallback(
    async (nodeId: string, kind: 'jar' | 'bundle' | 'config', filename: string) => {
      setActionError(null);
      const res = await fetch(
        `/api/nodes/${encodeURIComponent(nodeId)}/bridge/plugin/${kind}`,
        {
          credentials: 'same-origin',
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        }
      );
      if (res.status === 401) {
        onUnauthorizedRef.current();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const msg = (data as { error?: string }).error || `Download failed (${res.status})`;
        setActionError(msg);
        throw new Error(msg);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    [token]
  );

  const checkAllUpdates = useCallback(
    () =>
      requestJson('/api/updates/check', {
        method: 'POST',
      }),
    [requestJson]
  );

  const reloadProxy = useCallback(
    () =>
      requestJson<{ ok: boolean; message?: string; output?: string[] }>('/api/proxy/reload', {
        method: 'POST',
      }),
    [requestJson]
  );

  const shutdownProxy = useCallback(
    (reason?: string) =>
      requestJson<{ ok: boolean; message?: string }>('/api/proxy/shutdown', {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    [requestJson]
  );

  const kickPlayer = useCallback(
    (username: string, options?: { uuid?: string; reason?: string }) =>
      requestJson<{ ok: boolean; message?: string }>(
        `/api/players/${encodeURIComponent(username)}/kick`,
        {
          method: 'POST',
          body: JSON.stringify({ uuid: options?.uuid, reason: options?.reason }),
        }
      ),
    [requestJson]
  );

  const sendPlayer = useCallback(
    (username: string, server: string, uuid?: string) =>
      requestJson<{ ok: boolean; message?: string }>(
        `/api/players/${encodeURIComponent(username)}/send`,
        {
          method: 'POST',
          body: JSON.stringify({ server, uuid }),
        }
      ),
    [requestJson]
  );

  const revealBridgeToken = useCallback(
    () =>
      requestJson<{ token: string; bridgeUrl: string }>('/api/bridge/token', {
        method: 'POST',
      }),
    [requestJson]
  );

  const rotateBridgeToken = useCallback(
    async () => {
      const res = await requestJson<{
        ok: boolean;
        bridge: BridgeStatus;
        token: string;
        bridgeUrl: string;
      }>('/api/bridge/rotate-token', {
        method: 'POST',
      });
      if (res.bridge) {
        setState((prev) => (prev ? { ...prev, bridge: res.bridge } : prev));
      }
      return res;
    },
    [requestJson]
  );

  const downloadBridgeAsset = useCallback(
    async (kind: 'jar' | 'bundle' | 'config', filename: string) => {
      setActionError(null);
      const res = await fetch(`/api/bridge/plugin/${kind}`, {
        credentials: 'same-origin',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (res.status === 401) {
        onUnauthorizedRef.current();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const msg = (data as { error?: string }).error || `Download failed (${res.status})`;
        setActionError(msg);
        throw new Error(msg);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
    },
    [token]
  );

  const fetchVelocityToml = useCallback(
    () => requestJson<VelocityTomlState>('/api/proxy/toml'),
    [requestJson]
  );

  const saveVelocityToml = useCallback(
    (content: string) =>
      requestJson<VelocityTomlSaveResult>('/api/proxy/toml', {
        method: 'PUT',
        body: JSON.stringify({ content }),
      }),
    [requestJson]
  );

  const restoreVelocityToml = useCallback(
    () =>
      requestJson<VelocityTomlSaveResult>('/api/proxy/toml/restore', {
        method: 'POST',
      }),
    [requestJson]
  );

  const fetchNodeConfigFiles = useCallback(
    (nodeId: string) =>
      requestJson<ServerConfigFilesResponse>(
        `/api/nodes/${encodeURIComponent(nodeId)}/config/files`
      ),
    [requestJson]
  );

  const fetchNodeConfigFile = useCallback(
    (nodeId: string, file: string) =>
      requestJson<ServerConfigState>(
        `/api/nodes/${encodeURIComponent(nodeId)}/config?file=${encodeURIComponent(file)}`
      ),
    [requestJson]
  );

  const saveNodeConfigFile = useCallback(
    (nodeId: string, file: string, content: string) =>
      requestJson<ServerConfigSaveResult>(
        `/api/nodes/${encodeURIComponent(nodeId)}/config`,
        {
          method: 'PUT',
          body: JSON.stringify({ file, content }),
        }
      ),
    [requestJson]
  );

  const restoreNodeConfigFile = useCallback(
    (nodeId: string, file: string) =>
      requestJson<ServerConfigSaveResult>(
        `/api/nodes/${encodeURIComponent(nodeId)}/config/restore`,
        {
          method: 'POST',
          body: JSON.stringify({ file }),
        }
      ),
    [requestJson]
  );

  const fetchLatencyHistory = useCallback(
    (serverId: string, rangeMinutes: number) =>
      requestJson<LatencyHistoryQueryResponse>(
        `/api/stats/latency?serverId=${encodeURIComponent(serverId)}&rangeMinutes=${encodeURIComponent(
          String(rangeMinutes)
        )}`
      ),
    [requestJson]
  );

  const fetchMemoryHistory = useCallback(
    (serverId: string, rangeMinutes: number) =>
      requestJson<MemoryHistoryQueryResponse>(
        `/api/stats/memory?serverId=${encodeURIComponent(serverId)}&rangeMinutes=${encodeURIComponent(
          String(rangeMinutes)
        )}`
      ),
    [requestJson]
  );

  const fetchSqliteStorageStats = useCallback(
    () => requestJson<SqliteStorageStats>('/api/stats/storage'),
    [requestJson]
  );

  const updateSqliteStorageConfig = useCallback(
    (patch: { sqliteEnabled?: boolean; retentionHours?: number }) =>
      requestJson<{
        ok: boolean;
        telemetryStorage: { sqliteEnabled: boolean; retentionHours: number };
        stats: SqliteStorageStats;
      }>('/api/stats/storage', {
        method: 'PUT',
        body: JSON.stringify(patch),
      }),
    [requestJson]
  );

  const clearSqliteLatencyHistory = useCallback(
    (serverId?: string) => {
      const qs = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
      return requestJson<{ ok: boolean; deleted: number; stats: SqliteStorageStats }>(
        `/api/stats/latency${qs}`,
        { method: 'DELETE' }
      );
    },
    [requestJson]
  );

  const fetchLogStorageStats = useCallback(
    () => requestJson<LogStorageStats>('/api/stats/logs/storage'),
    [requestJson]
  );

  const updateLogStorageConfig = useCallback(
    (patch: Partial<LogStorageConfig>) =>
      requestJson<{
        ok: boolean;
        logStorage: LogStorageConfig;
        stats: LogStorageStats;
      }>('/api/stats/logs/storage', {
        method: 'PUT',
        body: JSON.stringify(patch),
      }),
    [requestJson]
  );

  const clearSqliteLogHistory = useCallback(
    (targetId?: string) => {
      const qs = targetId ? `?targetId=${encodeURIComponent(targetId)}` : '';
      return requestJson<{ ok: boolean; deleted: number; stats: LogStorageStats }>(
        `/api/stats/logs${qs}`,
        { method: 'DELETE' }
      );
    },
    [requestJson]
  );

  const fetchLogHistory = useCallback(
    (targetId: string, beforeTs?: number, limit = 250) => {
      const params = new URLSearchParams({ targetId, limit: String(limit) });
      if (beforeTs !== undefined) {
        params.set('beforeTs', String(beforeTs));
      }
      return requestJson<LogHistoryQueryResponse>(`/api/stats/logs?${params.toString()}`);
    },
    [requestJson]
  );

  const fetchEmailAlertConfig = useCallback(
    () => requestJson<{ config: EmailAlertConfig }>('/api/alerts/email/config'),
    [requestJson]
  );

  const updateEmailAlertConfig = useCallback(
    (payload: EmailAlertUpdatePayload) =>
      requestJson<{ ok: boolean; config: EmailAlertConfig }>('/api/alerts/email/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    [requestJson]
  );

  const sendTestEmailAlert = useCallback(
    (payload?: EmailAlertUpdatePayload) =>
      requestJson<EmailTestResult>('/api/alerts/email/test', {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      }),
    [requestJson]
  );

  const fetchEmailAlertHistory = useCallback(
    (limit = 200) =>
      requestJson<{ entries: EmailAlertHistoryEntry[] }>(
        `/api/alerts/email/history?limit=${encodeURIComponent(String(limit))}`
      ),
    [requestJson]
  );

  const clearEmailAlertHistory = useCallback(
    () =>
      requestJson<{ ok: boolean; deleted: number }>('/api/alerts/email/history', {
        method: 'DELETE',
      }),
    [requestJson]
  );

  return {
    state,
    wsState,
    lastUpdatedAt,
    actionError,
    clearError: () => setActionError(null),
    seedState: setState,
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
    checkAllUpdates,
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
    fetchMemoryHistory,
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
  };
}

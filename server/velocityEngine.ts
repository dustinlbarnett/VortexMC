import crypto from 'node:crypto';
import type {
  BackendServer,
  BridgeStatus,
  ConnectedPlayer,
  ConsoleLogEntry,
  ConsoleLogLevel,
  InstalledPlugin,
  LatencyPoint,
  NodeBridgeStatus,
  PendingPluginRemoval,
  PlayersDelta,
  PluginsDelta,
  ProxyConfig,
  ProxyMetrics,
  ProxyStatus,
  ServerEvent,
  TelemetryTickDelta,
  VelocityDashboardState,
  VelocityUpdateStatus,
  WsServerMessage,
} from '../src/types/velocity.ts';
import type {
  BridgePlayerPayload,
  BridgeRpcResponse,
  BridgeSnapshotPayload,
} from './bridgeManager.ts';
import type { NodePlayerPayload, NodeRpcResponse } from './nodeBridgeManager.ts';
import {
  DEFAULT_LOG_STORAGE,
  DEFAULT_TELEMETRY_STORAGE,
  normalizeLogStorage,
  normalizeTelemetryStorage,
  type PersistedAppConfig,
  type PersistedBackendConfig,
  type PersistedLogStorageConfig,
  type PersistedProxyConfig,
  type PersistedTelemetryStorageConfig,
} from './configStore.ts';
import type { ConsoleLogRecordInput, LatencySampleInput } from './statsDb.ts';
import { pingMinecraftServer, validateTargetHost } from './mcPing.ts';

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

const PLAYER_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });

function makeFallbackId(name: string): string {
  const hash = crypto.createHash('md5').update(name).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function sanitizeLogText(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trimEnd();
}

function diffObjectFields<T extends object>(prev: T, next: T): Partial<T> | undefined {
  const patch: Partial<T> = {};
  let changed = false;
  for (const key of Object.keys(next) as Array<keyof T>) {
    if (prev[key] !== next[key]) {
      patch[key] = next[key];
      changed = true;
    }
  }
  return changed ? patch : undefined;
}

function diffPlugins(prev: InstalledPlugin[], next: InstalledPlugin[]): PluginsDelta | undefined {
  const prevMap = new Map(prev.map((p) => [p.slug.toLowerCase(), p]));
  const nextMap = new Map(next.map((p) => [p.slug.toLowerCase(), p]));

  const upserted: InstalledPlugin[] = [];
  const removed: string[] = [];

  for (const plugin of next) {
    const old = prevMap.get(plugin.slug.toLowerCase());
    if (!old || diffObjectFields(old, plugin)) {
      upserted.push({ ...plugin });
    }
  }

  for (const old of prev) {
    if (!nextMap.has(old.slug.toLowerCase())) {
      removed.push(old.slug);
    }
  }

  if (upserted.length === 0 && removed.length === 0) {
    return undefined;
  }

  const delta: PluginsDelta = {};
  if (upserted.length > 0) delta.upserted = upserted;
  if (removed.length > 0) delta.removed = removed;
  return delta;
}

function areRemotePluginsEqual(
  prev: BridgeStatus['remotePlugins'],
  next: BridgeStatus['remotePlugins']
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.version !== b.version ||
      a.description !== b.description ||
      a.authors !== b.authors ||
      a.fileName !== b.fileName
    ) {
      return false;
    }
  }
  return true;
}

function isBridgeStatusMateriallyEqual(prev: BridgeStatus, next: BridgeStatus): boolean {
  return (
    prev.connected === next.connected &&
    prev.bridgeUrl === next.bridgeUrl &&
    prev.tokenMasked === next.tokenMasked &&
    prev.hasPrebuiltJar === next.hasPrebuiltJar &&
    prev.connectedAt === next.connectedAt &&
    prev.proxyVersion === next.proxyVersion &&
    prev.pluginVersion === next.pluginVersion &&
    prev.latestPluginVersion === next.latestPluginVersion &&
    prev.updateAvailable === next.updateAvailable &&
    prev.remoteServerCount === next.remoteServerCount &&
    areRemotePluginsEqual(prev.remotePlugins, next.remotePlugins)
  );
}

function isNodeBridgeStatusMateriallyEqual(
  prev: NodeBridgeStatus | undefined,
  next: NodeBridgeStatus
): boolean {
  if (!prev) return false;
  return (
    prev.connected === next.connected &&
    prev.connectedAt === next.connectedAt &&
    prev.serverSoftware === next.serverSoftware &&
    prev.pluginVersion === next.pluginVersion &&
    prev.latestPluginVersion === next.latestPluginVersion &&
    prev.updateAvailable === next.updateAvailable &&
    prev.tokenMasked === next.tokenMasked &&
    areRemotePluginsEqual(prev.remotePlugins ?? [], next.remotePlugins ?? [])
  );
}

export class VelocityTelemetryEngine {
  private config: ProxyConfig = {
    name: 'Velocity Proxy',
    host: '',
    port: 25577,
    motd: '',
    version: '',
    maxPlayers: 0,
    probeIntervalMs: 5000,
  };

  private status: ProxyStatus = 'pending';
  private onlineSince: number | null = null;
  private lastProbeAt: number | null = null;
  private lastProbeError: string | null = null;
  private plugins: InstalledPlugin[] = [];
  private events: ServerEvent[] = [];
  private logs: ConsoleLogEntry[] = [];
  private nodeLogs = new Map<string, ConsoleLogEntry[]>();
  private latencyHistory: LatencyPoint[] = [];
  private velocityUpdate: VelocityUpdateStatus = {
    currentVersion: '',
    latestVersion: null,
    latestBranchVersion: null,
    outdated: false,
    checkedAt: null,
    error: null,
  };

  private bridge: BridgeStatus = {
    connected: false,
    bridgeUrl: '',
    tokenMasked: 'Not configured',
    hasPrebuiltJar: false,
    connectedAt: null,
    lastHeartbeatAt: null,
    proxyVersion: null,
    pluginVersion: null,
    latestPluginVersion: '1.1.0',
    updateAvailable: false,
    remoteServerCount: 0,
    remotePlugins: [],
  };
  private appVersion = '1.1.0';
  private nodeBridgeUrl = '';
  private hasPrebuiltNodeJar = false;
  private latestNodeBridgeVersion = '1.1.0';

  private backends: BackendServer[] = [];
  private backendById = new Map<string, BackendServer>();
  private backendByName = new Map<string, BackendServer>();

  private players: ConnectedPlayer[] = [];
  private playersByServer = new Map<string, Map<string, ConnectedPlayer>>();
  private playerByUuid = new Map<string, ConnectedPlayer>();

  private rttScratch: number[] = [];
  private lastRtt: number | null = null;
  private cachedPercentiles = { p50: 0, p95: 0, p99: 0 };
  private percentilesDirty = true;

  private metrics: ProxyMetrics = {
    onlinePlayers: 0,
    maxPlayers: 0,
    avgLatencyMs: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    p99LatencyMs: 0,
    protocol: 0,
  };

  private lastPlayersSyncAt = 0;
  private bridgeRosterHydrated = false;
  private nodePlayers = new Map<string, ConnectedPlayer[]>();
  private nodeRosterHydrated = new Set<string>();
  private pendingPluginRemovals: PendingPluginRemoval[] = [];
  private nodePlugins = new Map<string, InstalledPlugin[]>();
  private pendingNodePluginRemovals = new Map<string, PendingPluginRemoval[]>();
  private configured = false;
  private proxyConfigured = false;
  private telemetryStorage: PersistedTelemetryStorageConfig = { ...DEFAULT_TELEMETRY_STORAGE };
  private logStorage: PersistedLogStorageConfig = { ...DEFAULT_LOG_STORAGE };
  private logPersistListener: ((entry: ConsoleLogRecordInput) => void) | null = null;

  private static readonly MIN_PROXY_PROBE_INTERVAL_MS = 5_000;
  private static readonly MAX_PROXY_PROBE_INTERVAL_MS = 30_000;
  private static readonly BACKEND_PROBE_INTERVAL_MS = 10_000;
  private static readonly PLAYER_ROSTER_SYNC_INTERVAL_MS = 10_000;

  constructor(
    initialPlugins: InstalledPlugin[] = [],
    initialConfig?: PersistedAppConfig | null,
    initialNodePlugins: Record<string, InstalledPlugin[]> = {}
  ) {
    this.plugins = initialPlugins;
    for (const [nodeId, list] of Object.entries(initialNodePlugins)) {
      if (Array.isArray(list) && list.length > 0) {
        this.nodePlugins.set(nodeId, list.map((p) => ({ ...p })));
      }
    }
    if (initialConfig) {
      this.telemetryStorage = normalizeTelemetryStorage(initialConfig.telemetryStorage);
      this.logStorage = normalizeLogStorage(initialConfig.logStorage);
      this.configured = true;
      if (initialConfig.proxy) {
        this.proxyConfigured = true;
        this.config = {
          name: initialConfig.proxy.name || 'velocity-proxy',
          host: initialConfig.proxy.host,
          port: initialConfig.proxy.port,
          motd: '',
          version: '',
          maxPlayers: 0,
          probeIntervalMs: Math.min(
            Math.max(
              initialConfig.proxy.probeIntervalMs || VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS,
              VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS
            ),
            VelocityTelemetryEngine.MAX_PROXY_PROBE_INTERVAL_MS
          ),
        };
      }
      this.backends = (initialConfig.backends || []).map((b) => ({
        id: b.id,
        name: b.name,
        host: b.host,
        port: b.port,
        status: 'offline',
        onlinePlayers: 0,
        maxPlayers: b.maxPlayers || 0,
        latencyMs: 0,
        protocol: 0,
        version: '',
        motd: '',
        lastCheckedAt: 0,
      }));
      for (const backend of this.backends) {
        this.backendById.set(backend.id, backend);
        this.backendByName.set(backend.name, backend);
      }
    }
  }

  public isConfigured(): boolean {
    return this.configured;
  }

  public isProxyConfigured(): boolean {
    return this.proxyConfigured;
  }

  private setBackendListFromPersisted(backends: PersistedBackendConfig[]): void {
    this.backendById.clear();
    this.backendByName.clear();
    this.backends = backends.map((b) => ({
      id: b.id,
      name: b.name,
      host: b.host,
      port: b.port,
      status: 'offline',
      onlinePlayers: 0,
      maxPlayers: b.maxPlayers || 0,
      latencyMs: 0,
      protocol: 0,
      version: '',
      motd: '',
      lastCheckedAt: 0,
    }));
    for (const backend of this.backends) {
      this.backendById.set(backend.id, backend);
      this.backendByName.set(backend.name, backend);
    }
  }

  public applyInitialSetup(
    proxy: PersistedProxyConfig | null,
    backends: PersistedBackendConfig[] = []
  ): void {
    this.configured = true;
    this.proxyConfigured = Boolean(proxy);
    if (proxy) {
      this.config = {
        name: proxy.name,
        host: proxy.host,
        port: proxy.port,
        motd: '',
        version: '',
        maxPlayers: 0,
        probeIntervalMs: Math.min(
          Math.max(
            proxy.probeIntervalMs,
            VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS
          ),
          VelocityTelemetryEngine.MAX_PROXY_PROBE_INTERVAL_MS
        ),
      };
    } else {
      this.config = {
        name: 'Velocity Proxy',
        host: '',
        port: 25577,
        motd: '',
        version: '',
        maxPlayers: 0,
        probeIntervalMs: 5000,
      };
    }
    this.setBackendListFromPersisted(backends);
    this.status = 'pending';
    this.onlineSince = null;
    this.lastProbeAt = null;
    this.lastProbeError = null;
    this.addEvent(
      'proxy',
      'success',
      proxy
        ? backends.length > 0
          ? `Initial setup completed for ${this.config.name} (${this.config.host}:${this.config.port}) with ${backends.length} restored backend node${backends.length === 1 ? '' : 's'}`
          : `Initial setup completed for ${this.config.name} (${this.config.host}:${this.config.port})`
        : 'Administrator account created — add a Velocity proxy or Minecraft server when ready'
    );
  }

  public applyRestoredConfig(input: {
    proxy: PersistedProxyConfig | null;
    backends: PersistedBackendConfig[];
  }): { targetChanged: boolean; messages: WsServerMessage[] } {
    const nextConfigured = Boolean(input.proxy);
    const nextInterval = input.proxy
      ? Math.min(
          Math.max(
            input.proxy.probeIntervalMs,
            VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS
          ),
          VelocityTelemetryEngine.MAX_PROXY_PROBE_INTERVAL_MS
        )
      : 5000;
    const targetChanged =
      nextConfigured !== this.proxyConfigured ||
      (input.proxy
        ? input.proxy.host !== this.config.host || input.proxy.port !== this.config.port
        : false);

    this.proxyConfigured = nextConfigured;
    this.config = input.proxy
      ? {
          ...this.config,
          name: input.proxy.name,
          host: input.proxy.host,
          port: input.proxy.port,
          probeIntervalMs: nextInterval,
          ...(targetChanged
            ? {
                version: '',
                motd: '',
                maxPlayers: 0,
              }
            : {}),
        }
      : {
          name: 'Velocity Proxy',
          host: '',
          port: 25577,
          motd: '',
          version: '',
          maxPlayers: 0,
          probeIntervalMs: 5000,
        };

    if (targetChanged) {
      this.status = 'pending';
      this.onlineSince = null;
      this.lastProbeAt = null;
      this.lastProbeError = null;
      this.latencyHistory = [];
      this.players = [];
      this.bridgeRosterHydrated = false;
      this.rebuildPlayerIndexes();
      this.lastRtt = null;
      this.percentilesDirty = true;
      this.cachedPercentiles = { p50: 0, p95: 0, p99: 0 };
      this.metrics = {
        onlinePlayers: 0,
        maxPlayers: 0,
        avgLatencyMs: 0,
        p50LatencyMs: 0,
        p95LatencyMs: 0,
        p99LatencyMs: 0,
        protocol: 0,
      };
    }

    this.setBackendListFromPersisted(input.backends);

    const evt = this.addEvent(
      'proxy',
      'success',
      input.proxy
        ? `Restored configuration backup for ${this.config.name} (${this.config.host}:${this.config.port} · ${this.backends.length} backend node${this.backends.length === 1 ? '' : 's'})`
        : `Restored configuration backup (${this.backends.length} Minecraft server${this.backends.length === 1 ? '' : 's'}, no Velocity proxy)`
    );

    const messages: WsServerMessage[] = [
      { type: 'state:init', payload: this.getState() },
      { type: 'event:new', payload: evt },
    ];
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    return { targetChanged, messages };
  }

  public getPersistedSnapshot(): {
    proxy: PersistedProxyConfig | null;
    backends: PersistedBackendConfig[];
  } {
    return {
      proxy: this.proxyConfigured
        ? {
            name: this.config.name,
            host: this.config.host,
            port: this.config.port,
            probeIntervalMs: this.config.probeIntervalMs,
          }
        : null,
      backends: this.backends.map((b) => ({
        id: b.id,
        name: b.name,
        host: b.host,
        port: b.port,
        maxPlayers: b.maxPlayers,
      })),
    };
  }

  public dispose(): void {
    // Reserved for future cleanup hooks
  }

  private sortPlayersAlphabetically(): void {
    this.players.sort((a, b) => PLAYER_NAME_COLLATOR.compare(a.username, b.username));
  }

  private replaceBackendAt(idx: number, updated: BackendServer): void {
    const prev = this.backends[idx];
    if (prev && prev.name !== updated.name) {
      this.backendByName.delete(prev.name);
    }
    this.backends[idx] = updated;
    this.backendById.set(updated.id, updated);
    this.backendByName.set(updated.name, updated);
  }

  private rebuildPlayerIndexes(): void {
    this.playersByServer.clear();
    this.playerByUuid.clear();
    for (const player of this.players) {
      this.playerByUuid.set(player.uuid, player);
      let bucket = this.playersByServer.get(player.server);
      if (!bucket) {
        bucket = new Map<string, ConnectedPlayer>();
        this.playersByServer.set(player.server, bucket);
      }
      bucket.set(player.uuid, player);
    }
  }

  private pushLatencyHistoryPoint(point: LatencyPoint): void {
    const evicted = this.latencyHistory.length >= 60 ? this.latencyHistory.shift() : undefined;
    this.latencyHistory.push(point);
    if (!evicted || evicted.avgMs !== point.avgMs) {
      this.percentilesDirty = true;
    }
  }

  public setTelemetryStorageConfig(config: PersistedTelemetryStorageConfig): void {
    this.telemetryStorage = normalizeTelemetryStorage(config);
  }

  public getTelemetryStorageConfig(): PersistedTelemetryStorageConfig {
    return { ...this.telemetryStorage };
  }

  public setLogStorageConfig(config: PersistedLogStorageConfig): void {
    this.logStorage = normalizeLogStorage(config);
  }

  public getLogStorageConfig(): PersistedLogStorageConfig {
    return { ...this.logStorage };
  }

  public setLogPersistenceListener(
    listener: ((entry: ConsoleLogRecordInput) => void) | null
  ): void {
    this.logPersistListener = listener;
  }

  public hydrateLatencyHistory(points: LatencyPoint[]): void {
    this.latencyHistory = points.slice(-60);
    this.percentilesDirty = true;
  }

  public hydrateLogs(entries: ConsoleLogEntry[]): void {
    if (entries.length === 0) return;
    this.logs = entries.slice(-250);
  }

  public hydrateNodeLogs(nodeId: string, entries: ConsoleLogEntry[]): void {
    if (entries.length === 0) return;
    this.nodeLogs.set(nodeId, entries.slice(-250));
  }

  public addLog(level: ConsoleLogLevel, source: string, message: string): ConsoleLogEntry {
    const entry: ConsoleLogEntry = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      level,
      source,
      message,
    };
    this.logs = [...this.logs, entry].slice(-250);
    if (this.logPersistListener) {
      this.logPersistListener({
        id: entry.id,
        targetId: '__proxy__',
        targetType: 'proxy',
        timestamp: entry.timestamp,
        level: entry.level,
        source: entry.source,
        message: entry.message,
      });
    }
    return entry;
  }

  public clearLogs(): ConsoleLogEntry {
    this.logs = [];
    return this.addLog('INFO', 'Console', 'Console log buffer cleared');
  }

  public addEvent(
    category: ServerEvent['category'],
    severity: ServerEvent['severity'],
    message: string
  ): ServerEvent {
    const event: ServerEvent = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      category,
      severity,
      message,
    };
    this.events = [event, ...this.events].slice(0, 40);

    const logLevel: ConsoleLogLevel =
      severity === 'error' ? 'ERROR' : severity === 'warning' ? 'WARN' : 'INFO';
    const sourceMap: Record<ServerEvent['category'], string> = {
      proxy: 'VelocityProbe',
      player: 'RosterSync',
      node: 'HealthProbe',
      plugin: 'PluginManager',
    };
    this.addLog(logLevel, sourceMap[category], message);

    return event;
  }

  public setPlugins(plugins: InstalledPlugin[]): PluginsDelta | undefined {
    const delta = diffPlugins(this.plugins, plugins);
    this.plugins = plugins;
    return delta;
  }

  public addPendingPluginRemoval(removal: PendingPluginRemoval): PendingPluginRemoval[] {
    const filtered = this.pendingPluginRemovals.filter(
      (r) => r.slug.toLowerCase() !== removal.slug.toLowerCase()
    );
    this.pendingPluginRemovals = [removal, ...filtered];
    return [...this.pendingPluginRemovals];
  }

  public removePendingPluginRemoval(slug: string): {
    changed: boolean;
    removals: PendingPluginRemoval[];
  } {
    const next = this.pendingPluginRemovals.filter(
      (r) => r.slug.toLowerCase() !== slug.toLowerCase()
    );
    const changed = next.length !== this.pendingPluginRemovals.length;
    this.pendingPluginRemovals = next;
    return { changed, removals: [...this.pendingPluginRemovals] };
  }

  public clearPendingPluginRemovals(): {
    changed: boolean;
    removals: PendingPluginRemoval[];
  } {
    const changed = this.pendingPluginRemovals.length > 0;
    this.pendingPluginRemovals = [];
    return { changed, removals: [] };
  }

  public setNodePlugins(nodeId: string, plugins: InstalledPlugin[]): PluginsDelta | undefined {
    const prev = this.nodePlugins.get(nodeId) ?? [];
    const delta = diffPlugins(prev, plugins);
    if (plugins.length === 0) {
      this.nodePlugins.delete(nodeId);
    } else {
      this.nodePlugins.set(nodeId, plugins.map((p) => ({ ...p })));
    }
    return delta;
  }

  public getNodePlugins(nodeId: string): InstalledPlugin[] {
    return (this.nodePlugins.get(nodeId) ?? []).map((p) => ({ ...p }));
  }

  public getNodePluginBySlug(nodeId: string, slug: string): InstalledPlugin | undefined {
    const normalized = slug.trim().toLowerCase();
    const list = this.nodePlugins.get(nodeId) ?? [];
    const found = list.find((p) => p.slug.toLowerCase() === normalized);
    return found ? { ...found } : undefined;
  }

  public addPendingNodePluginRemoval(
    nodeId: string,
    removal: PendingPluginRemoval
  ): PendingPluginRemoval[] {
    const prev = this.pendingNodePluginRemovals.get(nodeId) ?? [];
    const filtered = prev.filter((r) => r.slug.toLowerCase() !== removal.slug.toLowerCase());
    const next = [removal, ...filtered];
    this.pendingNodePluginRemovals.set(nodeId, next);
    return [...next];
  }

  public removePendingNodePluginRemoval(
    nodeId: string,
    slug: string
  ): { changed: boolean; removals: PendingPluginRemoval[] } {
    const prev = this.pendingNodePluginRemovals.get(nodeId) ?? [];
    const next = prev.filter((r) => r.slug.toLowerCase() !== slug.toLowerCase());
    const changed = next.length !== prev.length;
    if (next.length === 0) {
      this.pendingNodePluginRemovals.delete(nodeId);
    } else {
      this.pendingNodePluginRemovals.set(nodeId, next);
    }
    return { changed, removals: [...next] };
  }

  public clearPendingNodePluginRemovals(nodeId: string): {
    changed: boolean;
    removals: PendingPluginRemoval[];
  } {
    const prev = this.pendingNodePluginRemovals.get(nodeId) ?? [];
    const changed = prev.length > 0;
    this.pendingNodePluginRemovals.delete(nodeId);
    return { changed, removals: [] };
  }

  public setVelocityUpdate(status: VelocityUpdateStatus): void {
    this.velocityUpdate = status;
  }

  public getLatestLog(): ConsoleLogEntry | undefined {
    return this.logs.at(-1);
  }

  public getCurrentVersion(): string {
    return this.config.version;
  }

  public getProxyName(): string {
    return this.config.name;
  }

  public getStatus(): ProxyStatus {
    return this.status;
  }

  public getBackendById(id: string): BackendServer | undefined {
    const found = this.backendById.get(id);
    return found ? { ...found, ...(found.nodeBridge ? { nodeBridge: { ...found.nodeBridge } } : {}) } : undefined;
  }

  public hasBackend(id: string): boolean {
    return this.backendById.has(id);
  }

  public getPluginBySlug(slug: string): InstalledPlugin | undefined {
    const normalized = slug.trim().toLowerCase();
    const found = this.plugins.find((p) => p.slug.toLowerCase() === normalized);
    return found ? { ...found } : undefined;
  }

  public getLatencyHistory(): LatencyPoint[] {
    return [...this.latencyHistory];
  }

  public getProbeIntervalMs(): number {
    return this.config.probeIntervalMs;
  }

  public getUptimeSeconds(now = Date.now()): number {
    if (this.status !== 'online' || this.onlineSince === null) return 0;
    return Math.max(0, Math.floor((now - this.onlineSince) / 1000));
  }

  public setAppVersion(version: string): void {
    if (version.trim()) {
      this.appVersion = version.trim();
    }
  }

  public setNodeBridgeMeta(
    nodeBridgeUrl: string,
    hasPrebuiltNodeJar: boolean,
    latestNodeBridgeVersion?: string
  ): void {
    this.nodeBridgeUrl = nodeBridgeUrl;
    this.hasPrebuiltNodeJar = hasPrebuiltNodeJar;
    if (latestNodeBridgeVersion) {
      this.latestNodeBridgeVersion = latestNodeBridgeVersion;
    }
  }

  public addNodeLog(
    nodeId: string,
    level: ConsoleLogLevel,
    source: string,
    message: string,
    timestamp = Date.now()
  ): ConsoleLogEntry {
    const cleanSource = sanitizeLogText(source).slice(0, 32) || 'Server';
    const cleanMessage = sanitizeLogText(message).slice(0, 2000);
    const entry: ConsoleLogEntry = {
      id: crypto.randomUUID(),
      timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now(),
      level,
      source: cleanSource,
      message: cleanMessage,
    };
    const prev = this.nodeLogs.get(nodeId) ?? [];
    this.nodeLogs.set(nodeId, [...prev, entry].slice(-250));
    if (this.logPersistListener) {
      this.logPersistListener({
        id: entry.id,
        targetId: nodeId,
        targetType: 'minecraft',
        timestamp: entry.timestamp,
        level: entry.level,
        source: entry.source,
        message: entry.message,
      });
    }
    return entry;
  }

  public clearNodeLogs(nodeId: string): ConsoleLogEntry {
    this.nodeLogs.set(nodeId, []);
    return this.addNodeLog(nodeId, 'INFO', 'Console', 'Backend console log buffer cleared');
  }

  public setNodeBridgeStatus(
    nodeId: string,
    status: NodeBridgeStatus
  ): { messages: WsServerMessage[] } {
    const idx = this.backends.findIndex((b) => b.id === nodeId);
    if (idx === -1) return { messages: [] };
    const prev = this.backends[idx];
    const wasConnected = Boolean(prev.nodeBridge?.connected);
    if (isNodeBridgeStatusMateriallyEqual(prev.nodeBridge, status)) {
      if (prev.nodeBridge) {
        prev.nodeBridge.lastHeartbeatAt = status.lastHeartbeatAt;
      }
      return { messages: [] };
    }
    const updated: BackendServer = {
      ...prev,
      nodeBridge: { ...status },
    };
    this.replaceBackendAt(idx, updated);

    const messages: WsServerMessage[] = [
      {
        type: 'node:bridge:updated',
        payload: { nodeId, status: { ...status } },
      },
      {
        type: 'backends:delta',
        payload: { updated: [{ id: nodeId, nodeBridge: { ...status } }] },
      },
    ];

    if (wasConnected !== status.connected) {
      const logEntry = this.addNodeLog(
        nodeId,
        status.connected ? 'INFO' : 'WARN',
        'NodeBridge',
        status.connected
          ? `Node Bridge connected (${status.serverSoftware || prev.name}) — streaming live console logs`
          : 'Node Bridge disconnected — live console streaming paused until server reconnects'
      );
      messages.push({ type: 'node:log:new', payload: { nodeId, entry: logEntry } });

      const evt = this.addEvent(
        'node',
        status.connected ? 'success' : 'warning',
        status.connected
          ? `Node Bridge connected for ${prev.name} (${status.serverSoftware || 'live console active'})`
          : `Node Bridge disconnected for ${prev.name}`
      );
      messages.push({ type: 'event:new', payload: evt });
      const latestLog = this.getLatestLog();
      if (latestLog) messages.push({ type: 'log:new', payload: latestLog });
    }

    if (wasConnected && !status.connected) {
      this.nodePlayers.delete(nodeId);
      this.nodeRosterHydrated.delete(nodeId);
      if (!this.bridge.connected) {
        messages.push(...this.syncPlayersFromNodeRosters());
      }
    }

    return { messages };
  }

  public getState(): VelocityDashboardState {
    const nodeLogsRecord: Record<string, ConsoleLogEntry[]> = {};
    for (const [nodeId, entries] of this.nodeLogs.entries()) {
      nodeLogsRecord[nodeId] = [...entries];
    }
    const nodePluginsRecord: Record<string, InstalledPlugin[]> = {};
    for (const [nodeId, list] of this.nodePlugins.entries()) {
      nodePluginsRecord[nodeId] = list.map((p) => ({ ...p }));
    }
    const pendingNodeRemovalsRecord: Record<string, PendingPluginRemoval[]> = {};
    for (const [nodeId, list] of this.pendingNodePluginRemovals.entries()) {
      pendingNodeRemovalsRecord[nodeId] = list.map((r) => ({ ...r }));
    }
    return {
      appVersion: this.appVersion,
      proxyConfigured: this.proxyConfigured,
      config: { ...this.config },
      status: this.status,
      onlineSince: this.onlineSince,
      uptimeSeconds: this.getUptimeSeconds(),
      lastProbeAt: this.lastProbeAt,
      lastProbeError: this.lastProbeError,
      metrics: { ...this.metrics },
      latencyHistory: [...this.latencyHistory],
      backends: this.backends.map((b) => ({
        ...b,
        ...(b.nodeBridge ? { nodeBridge: { ...b.nodeBridge, remotePlugins: [...(b.nodeBridge.remotePlugins ?? [])] } } : {}),
      })),
      players: this.players.map((p) => ({ ...p })),
      plugins: this.plugins.map((p) => ({ ...p })),
      pendingPluginRemovals: this.pendingPluginRemovals.map((r) => ({ ...r })),
      nodePlugins: nodePluginsRecord,
      pendingNodePluginRemovals: pendingNodeRemovalsRecord,
      events: [...this.events],
      logs: [...this.logs],
      nodeLogs: nodeLogsRecord,
      velocityUpdate: {
        ...this.velocityUpdate,
        currentVersion: this.config.version,
      },
      bridge: {
        ...this.bridge,
        remotePlugins: [...this.bridge.remotePlugins],
      },
      nodeBridgeUrl: this.nodeBridgeUrl,
      hasPrebuiltNodeJar: this.hasPrebuiltNodeJar,
      latestNodeBridgeVersion: this.latestNodeBridgeVersion,
      telemetryStorage: { ...this.telemetryStorage },
      logStorage: { ...this.logStorage },
    };
  }

  public setBridgeStatus(next: BridgeStatus): { messages: WsServerMessage[] } {
    const wasConnected = this.bridge.connected;
    const materiallyEqual = isBridgeStatusMateriallyEqual(this.bridge, next);
    if (materiallyEqual && !(next.connected && this.status !== 'online')) {
      this.bridge.lastHeartbeatAt = next.lastHeartbeatAt;
      return { messages: [] };
    }

    this.bridge = {
      ...next,
      remotePlugins: [...next.remotePlugins],
    };
    const messages: WsServerMessage[] = materiallyEqual
      ? []
      : [
          {
            type: 'bridge:updated',
            payload: { ...this.bridge, remotePlugins: [...this.bridge.remotePlugins] },
          },
        ];
    if (next.connected && this.status !== 'online') {
      const now = Date.now();
      this.status = 'online';
      this.onlineSince = this.onlineSince ?? now;
      this.lastProbeError = null;
      messages.push({
        type: 'proxy:status',
        payload: {
          status: this.status,
          onlineSince: this.onlineSince,
          lastProbeError: null,
        },
      });
    }
    if (wasConnected && !next.connected) {
      this.bridgeRosterHydrated = false;
      messages.push(...this.syncPlayersFromNodeRosters());
    }
    if (wasConnected !== next.connected) {
      const evt = this.addEvent(
        'proxy',
        next.connected ? 'success' : 'warning',
        next.connected
          ? 'Velocity Management Bridge connected — direct server control active'
          : 'Velocity Management Bridge disconnected — direct management actions paused until bridge reconnects'
      );
      messages.push({ type: 'event:new', payload: evt });
      const latestLog = this.getLatestLog();
      if (latestLog) messages.push({ type: 'log:new', payload: latestLog });
    }
    return { messages };
  }

  public applyBridgePlayers(payload: {
    onlinePlayers?: number;
    players?: BridgePlayerPayload[];
  }): WsServerMessage[] {
    if (!Array.isArray(payload.players)) return [];
    const now = Date.now();
    const seen = new Set<string>();
    const added: ConnectedPlayer[] = [];
    const updated: Array<Partial<ConnectedPlayer> & { uuid: string }> = [];
    const nextPlayers: ConnectedPlayer[] = [];
    let rosterMutated = false;

    for (const bp of payload.players) {
      const uuid = String(bp.uuid || '').trim() || makeFallbackId(String(bp.username || 'player'));
      const username = String(bp.username || 'Player').trim();
      const server = String(bp.server || this.config.name).trim() || this.config.name;
      const latencyMs = Math.max(0, Math.round(Number(bp.latencyMs || 0)));
      const protocolVersion = String(bp.protocolVersion || '—');
      seen.add(uuid);

      const existing = this.playerByUuid.get(uuid);
      if (!existing) {
        const created: ConnectedPlayer = {
          uuid,
          username,
          server,
          latencyMs,
          protocolVersion,
          firstSeenAt: now,
        };
        added.push({ ...created });
        nextPlayers.push(created);
        rosterMutated = true;
      } else {
        const patch: Partial<ConnectedPlayer> & { uuid: string } = { uuid };
        let changed = false;
        if (existing.username !== username) {
          existing.username = username;
          patch.username = username;
          changed = true;
        }
        if (existing.server !== server) {
          existing.server = server;
          patch.server = server;
          changed = true;
        }
        if (existing.latencyMs !== latencyMs) {
          existing.latencyMs = latencyMs;
          patch.latencyMs = latencyMs;
          changed = true;
        }
        if (existing.protocolVersion !== protocolVersion) {
          existing.protocolVersion = protocolVersion;
          patch.protocolVersion = protocolVersion;
          changed = true;
        }
        if (changed) {
          updated.push(patch);
          rosterMutated = true;
        }
        nextPlayers.push(existing);
      }
    }

    const removed: string[] = [];
    const removedPlayers: ConnectedPlayer[] = [];
    for (const existing of this.players) {
      if (!seen.has(existing.uuid)) {
        removed.push(existing.uuid);
        removedPlayers.push(existing);
        rosterMutated = true;
      }
    }

    const messages: WsServerMessage[] = [];
    if (rosterMutated) {
      this.players = nextPlayers;
      this.sortPlayersAlphabetically();
      this.rebuildPlayerIndexes();
      const delta: PlayersDelta = {};
      if (added.length > 0) delta.added = added;
      if (updated.length > 0) delta.updated = updated;
      if (removed.length > 0) delta.removed = removed;
      messages.push({ type: 'players:delta', payload: delta });
    }

    const emitPlayerEvent = (severity: 'info' | 'success', message: string) => {
      const evt = this.addEvent('player', severity, message);
      messages.push({ type: 'event:new', payload: evt });
      const latestLog = this.getLatestLog();
      if (latestLog) {
        messages.push({ type: 'log:new', payload: latestLog });
      }
    };

    if (!this.bridgeRosterHydrated) {
      this.bridgeRosterHydrated = true;
      if (added.length > 0) {
        emitPlayerEvent(
          'info',
          `Synced ${added.length} active player${added.length === 1 ? '' : 's'} on ${this.config.name}`
        );
      }
    } else {
      if (added.length > 10) {
        emitPlayerEvent('success', `${added.length} players joined ${this.config.name}`);
      } else {
        for (const player of added) {
          emitPlayerEvent('success', `${player.username} joined (${player.server})`);
        }
      }

      if (removedPlayers.length > 10) {
        emitPlayerEvent('info', `${removedPlayers.length} players left ${this.config.name}`);
      } else {
        for (const player of removedPlayers) {
          emitPlayerEvent('info', `${player.username} left (${player.server})`);
        }
      }
    }

    const nextCount =
      typeof payload.onlinePlayers === 'number'
        ? Math.max(0, Math.trunc(payload.onlinePlayers))
        : nextPlayers.length;
    if (nextCount !== this.metrics.onlinePlayers) {
      this.metrics = { ...this.metrics, onlinePlayers: nextCount };
      messages.push({
        type: 'proxy:status',
        payload: {
          status: this.status,
          metrics: { onlinePlayers: nextCount },
        },
      });
    }

    return messages;
  }

  public getNodeIdForPlayer(username: string, uuid?: string): string | null {
    const cleanUuid = typeof uuid === 'string' ? uuid.trim() : '';
    const lowerName = username.trim().toLowerCase();

    for (const [nodeId, list] of this.nodePlayers.entries()) {
      const backend = this.backendById.get(nodeId);
      if (!backend?.nodeBridge?.connected) continue;
      if (cleanUuid && list.some((p) => p.uuid === cleanUuid)) {
        return nodeId;
      }
      if (lowerName && list.some((p) => p.username.toLowerCase() === lowerName)) {
        return nodeId;
      }
    }

    const matched =
      (cleanUuid ? this.playerByUuid.get(cleanUuid) : undefined) ??
      this.players.find((p) => p.username.toLowerCase() === lowerName);
    if (matched) {
      if (matched.nodeId && this.backendById.get(matched.nodeId)?.nodeBridge?.connected) {
        return matched.nodeId;
      }
      const backend = this.backendByName.get(matched.server.toLowerCase());
      if (backend?.nodeBridge?.connected) {
        return backend.id;
      }
    }

    return null;
  }

  private syncPlayersFromNodeRosters(eventContext?: {
    nodeName: string;
    added: ConnectedPlayer[];
    removed: ConnectedPlayer[];
    isInitialSync: boolean;
  }): WsServerMessage[] {
    const mergedByUuid = new Map<string, ConnectedPlayer>();
    for (const [nodeId, list] of this.nodePlayers.entries()) {
      const backend = this.backendById.get(nodeId);
      if (!backend?.nodeBridge?.connected) continue;
      for (const player of list) {
        if (!mergedByUuid.has(player.uuid)) {
          mergedByUuid.set(player.uuid, player);
        }
      }
    }

    const nextPlayers = Array.from(mergedByUuid.values());
    const added: ConnectedPlayer[] = [];
    const updated: Array<Partial<ConnectedPlayer> & { uuid: string }> = [];
    const removed: string[] = [];
    let rosterMutated = false;

    for (const next of nextPlayers) {
      const prev = this.playerByUuid.get(next.uuid);
      if (!prev) {
        added.push({ ...next });
        rosterMutated = true;
      } else {
        const patch: Partial<ConnectedPlayer> & { uuid: string } = { uuid: next.uuid };
        let changed = false;
        if (prev.username !== next.username) {
          patch.username = next.username;
          changed = true;
        }
        if (prev.server !== next.server) {
          patch.server = next.server;
          changed = true;
        }
        if (prev.nodeId !== next.nodeId) {
          patch.nodeId = next.nodeId;
          changed = true;
        }
        if (prev.latencyMs !== next.latencyMs) {
          patch.latencyMs = next.latencyMs;
          changed = true;
        }
        if (prev.protocolVersion !== next.protocolVersion) {
          patch.protocolVersion = next.protocolVersion;
          changed = true;
        }
        if (changed) {
          updated.push(patch);
          rosterMutated = true;
        }
      }
    }

    for (const prev of this.players) {
      if (!mergedByUuid.has(prev.uuid)) {
        removed.push(prev.uuid);
        rosterMutated = true;
      }
    }

    const messages: WsServerMessage[] = [];
    if (rosterMutated) {
      this.players = nextPlayers.map((p) => ({ ...p }));
      this.sortPlayersAlphabetically();
      this.rebuildPlayerIndexes();
      const delta: PlayersDelta = {};
      if (added.length > 0) delta.added = added;
      if (updated.length > 0) delta.updated = updated;
      if (removed.length > 0) delta.removed = removed;
      messages.push({ type: 'players:delta', payload: delta });
    }

    if (eventContext) {
      const emitPlayerEvent = (severity: 'info' | 'success', message: string) => {
        const evt = this.addEvent('player', severity, message);
        messages.push({ type: 'event:new', payload: evt });
        const latestLog = this.getLatestLog();
        if (latestLog) {
          messages.push({ type: 'log:new', payload: latestLog });
        }
      };

      if (eventContext.isInitialSync) {
        if (eventContext.added.length > 0) {
          emitPlayerEvent(
            'info',
            `Synced ${eventContext.added.length} active player${eventContext.added.length === 1 ? '' : 's'} on ${eventContext.nodeName}`
          );
        }
      } else {
        if (eventContext.added.length > 10) {
          emitPlayerEvent('success', `${eventContext.added.length} players joined ${eventContext.nodeName}`);
        } else {
          for (const player of eventContext.added) {
            emitPlayerEvent('success', `${player.username} joined (${eventContext.nodeName})`);
          }
        }
        if (eventContext.removed.length > 10) {
          emitPlayerEvent('info', `${eventContext.removed.length} players left ${eventContext.nodeName}`);
        } else {
          for (const player of eventContext.removed) {
            emitPlayerEvent('info', `${player.username} left (${eventContext.nodeName})`);
          }
        }
      }
    }

    return messages;
  }

  public applyNodeBridgePlayers(
    nodeId: string,
    rawPlayers: NodePlayerPayload[]
  ): WsServerMessage[] {
    const backendIdx = this.backends.findIndex((b) => b.id === nodeId);
    if (backendIdx === -1) return [];
    const backend = this.backends[backendIdx];
    const now = Date.now();

    const prevList = this.nodePlayers.get(nodeId) ?? [];
    const prevByUuid = new Map(prevList.map((p) => [p.uuid, p]));
    const nextList: ConnectedPlayer[] = [];
    const seen = new Set<string>();
    const nodeAdded: ConnectedPlayer[] = [];

    for (const bp of rawPlayers) {
      const username = String(bp.username || 'Player').trim();
      const uuid = String(bp.uuid || '').trim() || makeFallbackId(username);
      if (seen.has(uuid)) continue;
      seen.add(uuid);

      const latencyMs = Math.max(0, Math.round(Number(bp.latencyMs || 0)));
      const protocolVersion = String(bp.protocolVersion || '—');
      const prev = prevByUuid.get(uuid);

      const entry: ConnectedPlayer = {
        uuid,
        username,
        server: backend.name,
        nodeId: backend.id,
        latencyMs,
        protocolVersion,
        firstSeenAt: prev?.firstSeenAt ?? now,
      };
      nextList.push(entry);
      if (!prev) {
        nodeAdded.push(entry);
      }
    }

    const nodeRemoved = prevList.filter((p) => !seen.has(p.uuid));
    const isInitialSync = !this.nodeRosterHydrated.has(nodeId);
    this.nodeRosterHydrated.add(nodeId);
    this.nodePlayers.set(nodeId, nextList);

    const messages: WsServerMessage[] = [];
    // Keep backend onlinePlayers fresh even when TCP pings are blocked or stale
    if (backend.onlinePlayers !== nextList.length) {
      this.replaceBackendAt(backendIdx, { ...backend, onlinePlayers: nextList.length });
      messages.push({
        type: 'backends:delta',
        payload: { updated: [{ id: backend.id, onlinePlayers: nextList.length }] },
      });
    }

    // When Velocity Management Bridge is connected, it owns the authoritative proxy roster
    if (this.bridge.connected) {
      return messages;
    }

    messages.push(
      ...this.syncPlayersFromNodeRosters({
        nodeName: backend.name,
        added: nodeAdded,
        removed: nodeRemoved,
        isInitialSync,
      })
    );
    return messages;
  }

  public applyBridgeSnapshot(snapshot: BridgeSnapshotPayload): {
    messages: WsServerMessage[];
    backendsChanged: boolean;
  } {
    const now = Date.now();
    const messages: WsServerMessage[] = [];
    let backendsChanged = false;

    if (typeof snapshot.proxyVersion === 'string' && snapshot.proxyVersion.trim()) {
      this.config.version = snapshot.proxyVersion.trim();
    }
    if (typeof snapshot.motd === 'string' && snapshot.motd.trim()) {
      this.config.motd = snapshot.motd.trim();
    }
    if (typeof snapshot.maxPlayers === 'number' && snapshot.maxPlayers > 0) {
      this.config.maxPlayers = Math.trunc(snapshot.maxPlayers);
      this.metrics.maxPlayers = this.config.maxPlayers;
    }

    if (Array.isArray(snapshot.servers)) {
      const addedBackends: BackendServer[] = [];
      const updatedBackends: Array<Partial<BackendServer> & { id: string }> = [];
      const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1']);
      const normalizeEndpointHost = (rawHost: string): string => {
        const clean = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
        return loopbackHosts.has(clean) ? '127.0.0.1' : clean;
      };

      for (const rs of snapshot.servers) {
        const cleanName = String(rs.name || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-_]/g, '-')
          .slice(0, 32);
        const host = String(rs.host || '').trim();
        const port = Number(rs.port);
        if (!cleanName || !host || !Number.isInteger(port) || port < 1 || port > 65535) continue;

        let existingIdx = this.backends.findIndex(
          (b) => b.name.toLowerCase() === cleanName || b.id.toLowerCase() === cleanName
        );
        const matchedByName = existingIdx !== -1;
        if (existingIdx === -1) {
          const normalizedHost = normalizeEndpointHost(host);
          existingIdx = this.backends.findIndex(
            (b) => b.port === port && normalizeEndpointHost(b.host) === normalizedHost
          );
        }

        if (existingIdx === -1) {
          const node: BackendServer = {
            id: cleanName,
            name: cleanName,
            host,
            port,
            status: 'online',
            onlinePlayers: Math.max(0, Math.trunc(Number(rs.onlinePlayers || 0))),
            maxPlayers: 0,
            latencyMs: 0,
            protocol: 0,
            version: '',
            motd: '',
            lastCheckedAt: 0,
          };
          this.backends.push(node);
          this.backendById.set(node.id, node);
          this.backendByName.set(node.name, node);
          addedBackends.push({ ...node });
          backendsChanged = true;
        } else {
          const prev = this.backends[existingIdx];
          const nextOnline = Math.max(0, Math.trunc(Number(rs.onlinePlayers || 0)));
          const nextHost = matchedByName ? host : prev.host;
          const nextPort = matchedByName ? port : prev.port;
          if (
            prev.host !== nextHost ||
            prev.port !== nextPort ||
            prev.onlinePlayers !== nextOnline
          ) {
            const updated: BackendServer = {
              ...prev,
              host: nextHost,
              port: nextPort,
              onlinePlayers: nextOnline,
            };
            this.replaceBackendAt(existingIdx, updated);
            updatedBackends.push({
              id: updated.id,
              host: updated.host,
              port: updated.port,
              onlinePlayers: updated.onlinePlayers,
            });
            if (prev.host !== nextHost || prev.port !== nextPort) {
              backendsChanged = true;
            }
          }
        }
      }

      if (addedBackends.length > 0 || updatedBackends.length > 0) {
        messages.push({
          type: 'backends:delta',
          payload: {
            ...(addedBackends.length > 0 ? { added: addedBackends } : {}),
            ...(updatedBackends.length > 0 ? { updated: updatedBackends } : {}),
          },
        });
      }
    }

    const playerMessages = this.applyBridgePlayers({
      onlinePlayers: snapshot.onlinePlayers,
      players: snapshot.players,
    });
    messages.push(...playerMessages);

    if (this.status !== 'online') {
      this.status = 'online';
      this.onlineSince = this.onlineSince ?? now;
    }
    this.lastProbeError = null;

    messages.push({
      type: 'proxy:status',
      payload: {
        status: this.status,
        onlineSince: this.onlineSince,
        lastProbeError: null,
        uptimeSeconds: this.getUptimeSeconds(now),
        configPatch: {
          version: this.config.version,
          motd: this.config.motd,
          maxPlayers: this.config.maxPlayers,
        },
        metrics: {
          onlinePlayers: this.metrics.onlinePlayers,
          maxPlayers: this.metrics.maxPlayers,
        },
      },
    });

    return { messages, backendsChanged };
  }

  public setMonitoringPaused(paused: boolean): {
    paused: boolean;
    messages: WsServerMessage[];
  } {
    const nextStatus: ProxyStatus = paused ? 'paused' : 'pending';
    const removedUuids = paused && this.players.length > 0 ? this.players.map((p) => p.uuid) : [];

    this.status = nextStatus;
    if (paused) {
      this.onlineSince = null;
      this.players = [];
      this.bridgeRosterHydrated = false;
      this.rebuildPlayerIndexes();
    }

    const evt = this.addEvent(
      'proxy',
      paused ? 'warning' : 'info',
      this.proxyConfigured
        ? paused
          ? `Paused TCP SLP monitoring for ${this.config.host}:${this.config.port}`
          : `Resumed TCP SLP monitoring for ${this.config.host}:${this.config.port}`
        : paused
        ? 'Paused background health monitoring'
        : 'Resumed background health monitoring'
    );

    const messages: WsServerMessage[] = [
      {
        type: 'proxy:status',
        payload: {
          status: this.status,
          onlineSince: this.onlineSince,
          uptimeSeconds: this.getUptimeSeconds(),
        },
      },
    ];
    if (removedUuids.length > 0) {
      messages.push({ type: 'players:delta', payload: { removed: removedUuids } });
    }
    messages.push({ type: 'event:new', payload: evt });
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    return { paused, messages };
  }

  public async updateConfig(patch: Partial<ProxyConfig>): Promise<{
    config: ProxyConfig;
    targetChanged: boolean;
    messages: WsServerMessage[];
  }> {
    const nextPort = patch.port !== undefined ? Number(patch.port) : this.config.port;
    const nextHost = patch.host !== undefined ? String(patch.host).trim() : this.config.host;
    const requestedInterval =
      patch.probeIntervalMs !== undefined
        ? Number(patch.probeIntervalMs)
        : this.config.probeIntervalMs;
    const nextInterval = Math.min(
      Math.max(
        Number.isFinite(requestedInterval)
          ? requestedInterval
          : VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS,
        VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS
      ),
      VelocityTelemetryEngine.MAX_PROXY_PROBE_INTERVAL_MS
    );

    await validateTargetHost(nextHost, nextPort);

    const wasProxyConfigured = this.proxyConfigured;
    this.proxyConfigured = true;
    const targetChanged =
      !wasProxyConfigured || nextHost !== this.config.host || nextPort !== this.config.port;
    const removedUuids = targetChanged && this.players.length > 0 ? this.players.map((p) => p.uuid) : [];

    this.config = {
      ...this.config,
      name: patch.name ? String(patch.name).trim().slice(0, 64) : this.config.name || 'velocity-proxy',
      host: nextHost,
      port: nextPort,
      probeIntervalMs: nextInterval,
      ...(targetChanged
        ? {
            version: '',
            motd: '',
            maxPlayers: 0,
          }
        : {}),
    };

    const messages: WsServerMessage[] = [{ type: 'config:updated', payload: { ...this.config } }];

    if (targetChanged) {
      this.status = 'pending';
      this.onlineSince = null;
      this.lastProbeAt = null;
      this.lastProbeError = null;
      this.latencyHistory = [];
      this.players = [];
      this.bridgeRosterHydrated = false;
      this.rebuildPlayerIndexes();
      this.lastRtt = null;
      this.percentilesDirty = true;
      this.cachedPercentiles = { p50: 0, p95: 0, p99: 0 };
      this.metrics = {
        onlinePlayers: 0,
        maxPlayers: 0,
        avgLatencyMs: 0,
        p50LatencyMs: 0,
        p95LatencyMs: 0,
        p99LatencyMs: 0,
        protocol: 0,
      };
      messages.push({
        type: 'state:init',
        payload: this.getState(),
      });
      if (removedUuids.length > 0) {
        messages.push({ type: 'players:delta', payload: { removed: removedUuids } });
      }
    }

    const evt = this.addEvent(
      'proxy',
      'info',
      `Configured live TCP SLP target ${this.config.host}:${this.config.port} (${nextInterval}ms interval)`
    );
    messages.push({ type: 'event:new', payload: evt });
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    return { config: { ...this.config }, targetChanged, messages };
  }

  public removeProxyConfig(): { previousName: string; messages: WsServerMessage[] } {
    if (!this.proxyConfigured) {
      throw new Error('No Velocity proxy is currently configured');
    }

    const previousName = this.config.name || 'Velocity Proxy';
    const previousAddress = this.config.host ? `${this.config.host}:${this.config.port}` : '';

    this.proxyConfigured = false;
    this.config = {
      name: 'Velocity Proxy',
      host: '',
      port: 25577,
      motd: '',
      version: '',
      maxPlayers: 0,
      probeIntervalMs: 5000,
    };
    this.status = 'pending';
    this.onlineSince = null;
    this.lastProbeAt = null;
    this.lastProbeError = null;
    this.latencyHistory = [];
    this.bridgeRosterHydrated = false;
    this.lastRtt = null;
    this.percentilesDirty = true;
    this.cachedPercentiles = { p50: 0, p95: 0, p99: 0 };
    this.metrics = {
      onlinePlayers: 0,
      maxPlayers: 0,
      avgLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      p99LatencyMs: 0,
      protocol: 0,
    };
    this.bridge = {
      ...this.bridge,
      connected: false,
      connectedAt: null,
      lastHeartbeatAt: null,
      proxyVersion: null,
      pluginVersion: null,
      updateAvailable: false,
      remoteServerCount: 0,
      remotePlugins: [],
    };
    this.velocityUpdate = {
      ...this.velocityUpdate,
      currentVersion: '',
      outdated: false,
    };

    const playerSyncMessages = this.syncPlayersFromNodeRosters();

    const evt = this.addEvent(
      'proxy',
      'warning',
      previousAddress
        ? `Removed Velocity proxy ${previousName} (${previousAddress}) from monitoring`
        : `Removed Velocity proxy ${previousName} from monitoring`
    );

    const messages: WsServerMessage[] = [
      { type: 'state:init', payload: this.getState() },
      ...playerSyncMessages,
      { type: 'event:new', payload: evt },
    ];
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    return { previousName, messages };
  }

  public async addBackendServer(input: {
    name: string;
    host: string;
    port: number;
    maxPlayers?: number;
  }): Promise<{
    node: BackendServer;
    messages: WsServerMessage[];
    latencySample?: LatencySampleInput;
  }> {
    const cleanName = input.name.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 32);
    if (!cleanName) throw new Error('Backend server name is required');
    if (this.backendByName.has(cleanName)) {
      throw new Error(`Backend node "${cleanName}" already exists`);
    }

    const port = Number(input.port);
    await validateTargetHost(input.host, port);

    const probe = await pingMinecraftServer(input.host.trim(), port);
    const checkedAt = Date.now();
    const status: BackendServer['status'] = probe.online
      ? probe.latencyMs > 120
        ? 'degraded'
        : 'online'
      : 'offline';
    const node: BackendServer = {
      id: cleanName,
      name: cleanName,
      host: input.host.trim(),
      port,
      status,
      onlinePlayers: probe.onlinePlayers,
      maxPlayers: probe.maxPlayers || Math.min(Math.max(Number(input.maxPlayers || 0), 0), 10000),
      latencyMs: probe.latencyMs,
      protocol: probe.protocol,
      version: probe.online ? probe.version : 'Unreachable',
      motd: probe.motd || '',
      lastCheckedAt: checkedAt,
      lastError: probe.error,
    };

    this.backends.push(node);
    this.backendById.set(node.id, node);
    this.backendByName.set(node.name, node);

    const evt = this.addEvent(
      'node',
      probe.online ? 'success' : 'warning',
      probe.online
        ? `Registered backend node ${node.name} (${node.host}:${node.port}) · ${node.latencyMs}ms`
        : `Registered backend node ${node.name} (${node.host}:${node.port}) · currently offline`
    );

    const messages: WsServerMessage[] = [
      { type: 'backends:delta', payload: { added: [{ ...node }] } },
      { type: 'event:new', payload: evt },
    ];
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    const latencySample: LatencySampleInput | undefined = probe.online
      ? {
          serverId: node.id,
          serverType: 'minecraft',
          timestamp: checkedAt,
          latencyMs: node.latencyMs,
          onlinePlayers: node.onlinePlayers,
          status: node.status,
        }
      : undefined;

    return { node: { ...node }, messages, latencySample };
  }

  public removeBackendServer(id: string): { messages: WsServerMessage[] } {
    const target = this.backendById.get(id);
    if (!target) throw new Error('Backend node not found');

    this.backends = this.backends.filter((b) => b.id !== id);
    this.backendById.delete(target.id);
    this.backendByName.delete(target.name);
    this.nodeLogs.delete(target.id);
    this.nodePlayers.delete(target.id);
    this.nodeRosterHydrated.delete(target.id);
    this.nodePlugins.delete(target.id);
    this.pendingNodePluginRemovals.delete(target.id);

    const evt = this.addEvent('node', 'warning', `Removed backend node ${target.name} from monitoring`);
    const messages: WsServerMessage[] = [
      { type: 'backends:delta', payload: { removed: [id] } },
      { type: 'event:new', payload: evt },
    ];
    if (!this.bridge.connected) {
      messages.push(...this.syncPlayersFromNodeRosters());
    }
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    return { messages };
  }

  public async pingBackendServer(id: string): Promise<{
    node: BackendServer;
    messages: WsServerMessage[];
    latencySample?: LatencySampleInput;
  }> {
    const idx = this.backends.findIndex((b) => b.id === id);
    if (idx === -1) throw new Error('Backend node not found');
    const node = this.backends[idx];

    const res = await pingMinecraftServer(node.host, node.port);
    const checkedAt = Date.now();
    const updated: BackendServer = {
      ...node,
      status: res.online ? (res.latencyMs > 120 ? 'degraded' : 'online') : 'offline',
      latencyMs: res.latencyMs,
      onlinePlayers: res.onlinePlayers,
      maxPlayers: res.maxPlayers || node.maxPlayers,
      protocol: res.protocol || node.protocol,
      version: res.online ? res.version : node.version,
      motd: res.motd || node.motd,
      lastCheckedAt: checkedAt,
      lastError: res.error,
    };
    this.replaceBackendAt(idx, updated);

    const evt = this.addEvent(
      'node',
      res.online ? 'info' : 'error',
      res.online
        ? `Probed ${node.name} (${node.host}:${node.port}): ${res.latencyMs}ms · ${res.onlinePlayers} online`
        : `Probe failed for ${node.name}: ${res.error || 'Unreachable'}`
    );

    const patch = diffObjectFields(node, updated);
    const messages: WsServerMessage[] = [];
    if (patch) {
      messages.push({ type: 'backends:delta', payload: { updated: [{ id: updated.id, ...patch }] } });
    }
    messages.push({ type: 'event:new', payload: evt });
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: 'log:new', payload: latestLog });

    const latencySample: LatencySampleInput | undefined = res.online
      ? {
          serverId: updated.id,
          serverType: 'minecraft',
          timestamp: checkedAt,
          latencyMs: updated.latencyMs,
          onlinePlayers: updated.onlinePlayers,
          status: updated.status,
        }
      : undefined;

    return { node: { ...updated }, messages, latencySample };
  }

  private async probeDueBackends(
    now: number,
    backendPatchMap: Map<string, Partial<BackendServer> & { id: string }>,
    recordedSamples: LatencySampleInput[]
  ): Promise<void> {
    const dueNodes = this.backends.filter(
      (b) => now - b.lastCheckedAt >= VelocityTelemetryEngine.BACKEND_PROBE_INTERVAL_MS
    );
    if (dueNodes.length === 0) return;

    const BATCH_SIZE = 4;
    for (let i = 0; i < dueNodes.length; i += BATCH_SIZE) {
      const batch = dueNodes.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async (target) => {
          const res = await pingMinecraftServer(target.host, target.port, 2500);
          const idx = this.backends.findIndex((b) => b.id === target.id);
          if (idx === -1) return;
          const current = this.backends[idx];
          const checkedAt = Date.now();
          const updated: BackendServer = {
            ...current,
            status: res.online ? (res.latencyMs > 120 ? 'degraded' : 'online') : 'offline',
            latencyMs: res.latencyMs,
            onlinePlayers: res.onlinePlayers,
            maxPlayers: res.maxPlayers || current.maxPlayers,
            protocol: res.protocol || current.protocol,
            version: res.online ? res.version : current.version,
            motd: res.motd || current.motd,
            lastCheckedAt: checkedAt,
            lastError: res.error,
          };
          this.replaceBackendAt(idx, updated);
          if (res.online) {
            recordedSamples.push({
              serverId: updated.id,
              serverType: 'minecraft',
              timestamp: checkedAt,
              latencyMs: updated.latencyMs,
              onlinePlayers: updated.onlinePlayers,
              status: updated.status,
            });
          }
          const patch = diffObjectFields(current, updated);
          if (patch) {
            const existing = backendPatchMap.get(updated.id) ?? { id: updated.id };
            backendPatchMap.set(updated.id, { ...existing, ...patch });
          }
        })
      );
    }
  }

  public async tick(options?: { force?: boolean }): Promise<{
    tickDelta: TelemetryTickDelta;
    newEvent?: ServerEvent;
    newLog?: ConsoleLogEntry;
    latencySamples: LatencySampleInput[];
  }> {
    const now = Date.now();
    if (!this.configured || (this.status === 'paused' && !options?.force)) {
      return {
        tickDelta: {
          uptimeSeconds: 0,
        },
        latencySamples: [],
      };
    }

    const prevStatus = this.status;
    const prevOnlineSince = this.onlineSince;
    const prevLastProbeAt = this.lastProbeAt;
    const prevLastProbeError = this.lastProbeError;
    const prevMetrics = { ...this.metrics };
    const prevConfig = { ...this.config };

    if (!this.proxyConfigured && this.backends.length === 0) {
      return {
        tickDelta: {
          uptimeSeconds: 0,
        },
        latencySamples: [],
      };
    }

    const backendPatchMap = new Map<string, Partial<BackendServer> & { id: string }>();
    const latencySamples: LatencySampleInput[] = [];
    let playersDelta: PlayersDelta | undefined;
    let latencyPoint: LatencyPoint | undefined;
    let probeEnd = now;

    if (this.proxyConfigured && this.config.host) {
      const probe = await pingMinecraftServer(this.config.host, this.config.port);
      probeEnd = Date.now();
      this.lastProbeAt = probeEnd;

      if (probe.online) {
        this.status = 'online';
        this.onlineSince = this.onlineSince ?? probeEnd;
        this.lastProbeError = null;
        if (!this.bridge.connected && probe.version) {
          this.config.version = probe.version;
        }
        this.config.motd = probe.motd || this.config.motd;
        this.config.maxPlayers = probe.maxPlayers || this.config.maxPlayers;

        const rtt = probe.latencyMs;
        if (this.percentilesDirty || this.lastRtt !== rtt) {
          this.lastRtt = rtt;
          this.percentilesDirty = false;
          const histCount = Math.min(19, this.latencyHistory.length);
          const histStart = this.latencyHistory.length - histCount;
          this.rttScratch.length = histCount + 1;
          for (let i = 0; i < histCount; i++) {
            this.rttScratch[i] = this.latencyHistory[histStart + i].avgMs;
          }
          this.rttScratch[histCount] = rtt;
          this.rttScratch.sort((a, b) => a - b);
          const len = this.rttScratch.length;
          this.cachedPercentiles = {
            p50: this.rttScratch[Math.floor(len * 0.5)] ?? rtt,
            p95: this.rttScratch[Math.floor(len * 0.95)] ?? rtt,
            p99: this.rttScratch[Math.floor(len * 0.99)] ?? rtt,
          };
        }
        const { p50, p95, p99 } = this.cachedPercentiles;

        this.metrics = {
          onlinePlayers: this.bridge.connected ? this.metrics.onlinePlayers : probe.onlinePlayers,
          maxPlayers: probe.maxPlayers || this.metrics.maxPlayers,
          avgLatencyMs: round1(rtt),
          p50LatencyMs: round1(p50),
          p95LatencyMs: round1(p95),
          p99LatencyMs: round1(p99),
          protocol: probe.protocol,
        };

        latencyPoint = {
          timestamp: probeEnd,
          avgMs: this.metrics.avgLatencyMs,
          p95Ms: this.metrics.p95LatencyMs,
          p99Ms: this.metrics.p99LatencyMs,
          onlinePlayers: this.metrics.onlinePlayers,
        };
        this.pushLatencyHistoryPoint(latencyPoint);

        latencySamples.push({
          serverId: '__proxy__',
          serverType: 'proxy',
          timestamp: probeEnd,
          latencyMs: this.metrics.avgLatencyMs,
          onlinePlayers: this.metrics.onlinePlayers,
          status: this.status,
        });
      } else if (this.bridge.connected) {
        // Bridge is actively connected outbound; keep server status online even if inbound SLP port is firewalled
        this.status = 'online';
        this.onlineSince = this.onlineSince ?? probeEnd;
        this.lastProbeError = probe.error || null;
      } else {
        this.status = 'unreachable';
        this.onlineSince = null;
        this.lastProbeError = probe.error || 'Managed Velocity server unreachable';
        this.metrics = {
          onlinePlayers: 0,
          maxPlayers: this.config.maxPlayers,
          avgLatencyMs: 0,
          p50LatencyMs: 0,
          p95LatencyMs: 0,
          p99LatencyMs: 0,
          protocol: 0,
        };
        const prevUuids = new Set(this.players.map((p) => p.uuid));
        const nodeSyncMsgs = this.syncPlayersFromNodeRosters();
        if (nodeSyncMsgs.length > 0 && this.players.length < prevUuids.size) {
          const nextUuids = new Set(this.players.map((p) => p.uuid));
          const removed = Array.from(prevUuids).filter((id) => !nextUuids.has(id));
          if (removed.length > 0) {
            playersDelta = { removed };
          }
        }
        this.bridgeRosterHydrated = false;
      }
    } else {
      this.status = 'pending';
      this.onlineSince = null;
      this.lastProbeError = null;
      this.lastProbeAt = probeEnd;
    }

    await this.probeDueBackends(probeEnd, backendPatchMap, latencySamples);

    const metricsPatch = diffObjectFields(prevMetrics, this.metrics);
    const configPatch = diffObjectFields(prevConfig, this.config);

    const tickDelta: TelemetryTickDelta = {
      uptimeSeconds: this.getUptimeSeconds(probeEnd),
      ...(latencyPoint ? { latencyPoint } : {}),
      ...(this.status !== prevStatus ? { status: this.status } : {}),
      ...(this.onlineSince !== prevOnlineSince ? { onlineSince: this.onlineSince } : {}),
      ...(this.lastProbeAt !== prevLastProbeAt ? { lastProbeAt: this.lastProbeAt } : {}),
      ...(this.lastProbeError !== prevLastProbeError ? { lastProbeError: this.lastProbeError } : {}),
      ...(metricsPatch ? { metrics: metricsPatch } : {}),
      ...(backendPatchMap.size > 0
        ? { backends: { updated: Array.from(backendPatchMap.values()) } }
        : {}),
      ...(playersDelta ? { players: playersDelta } : {}),
      ...(configPatch ? { configPatch } : {}),
    };

    return { tickDelta, latencySamples };
  }

  public async executeCommand(
    rawInput: string,
    bridgeExecutor?: (command: string) => Promise<BridgeRpcResponse>
  ): Promise<{
    outputLogs: ConsoleLogEntry[];
    clearRequested?: boolean;
    clearInitialLog?: ConsoleLogEntry;
    incrementalMessages: WsServerMessage[];
  }> {
    const trimmed = rawInput.replace(/[\r\n\0]/g, ' ').trim().slice(0, 500);
    if (!trimmed) {
      throw new Error('Command cannot be empty');
    }

    const normalized = trimmed.startsWith('/') ? trimmed.slice(1).trim() : trimmed;
    const parts = normalized.split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    const args = parts.slice(1);
    const outputLogs: ConsoleLogEntry[] = [];
    const incrementalMessages: WsServerMessage[] = [];
    const latestEventIdBefore = this.events[0]?.id;

    const emit = (level: ConsoleLogLevel, source: string, message: string) => {
      const entry = this.addLog(level, source, message);
      outputLogs.push(entry);
    };

    emit('CMD', 'Console', `> ${normalized}`);

    if (cmd === 'clear' || cmd === 'cls') {
      const initialLog = this.clearLogs();
      return {
        outputLogs: [...this.logs],
        clearRequested: true,
        clearInitialLog: initialLog,
        incrementalMessages: [{ type: 'logs:cleared', payload: { initialLog } }],
      };
    }

    const collectNewEventsAndLogs = (extraMessages: WsServerMessage[]) => {
      const newEvents: ServerEvent[] = [];
      for (const evt of this.events) {
        if (evt.id === latestEventIdBefore) break;
        newEvents.push(evt);
      }
      for (let i = newEvents.length - 1; i >= 0; i--) {
        incrementalMessages.push({ type: 'event:new', payload: newEvents[i] });
      }
      for (const entry of outputLogs) {
        incrementalMessages.push({ type: 'log:new', payload: entry });
      }
      const extraLog = this.getLatestLog();
      if (extraLog && !outputLogs.some((l) => l.id === extraLog.id)) {
        incrementalMessages.push({ type: 'log:new', payload: extraLog });
      }
      incrementalMessages.push(...extraMessages);
    };

    if (bridgeExecutor && this.bridge.connected && cmd !== 'ping') {
      try {
        const res = await bridgeExecutor(normalized);
        if (res.output && res.output.length > 0) {
          for (const line of res.output) {
            emit(res.ok ? 'INFO' : 'WARN', 'Velocity', line);
          }
        } else {
          emit(res.ok ? 'INFO' : 'ERROR', 'Velocity', res.message || `Command finished: ${normalized}`);
        }
        collectNewEventsAndLogs([]);
        return { outputLogs, incrementalMessages };
      } catch (err) {
        emit(
          'ERROR',
          'VelocityBridge',
          err instanceof Error ? err.message : 'Failed to execute command via Velocity bridge'
        );
        collectNewEventsAndLogs([]);
        return { outputLogs, incrementalMessages };
      }
    }

    if (cmd === 'help' || cmd === '?') {
      emit('INFO', 'VelocityBridge', 'Available local diagnostic commands (pair Management Bridge to execute live Velocity console commands):');
      emit('INFO', 'VelocityBridge', '  glist               Show connected player summary (requires Management Bridge for roster)');
      emit('INFO', 'VelocityBridge', '  ping [node]         Run an immediate TCP health probe against your Velocity or backend server(s)');
      emit('INFO', 'VelocityBridge', '  velocity info       Display managed server version, bridge status, uptime, and RTT');
      emit('INFO', 'VelocityBridge', '  velocity plugins    List Hangar plugins staged in data/plugins/');
      emit('INFO', 'VelocityBridge', '  clear               Clear console log output');
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }

    if (cmd === 'glist' || cmd === 'list') {
      emit(
        'INFO',
        'VelocityBridge',
        `Server ${this.config.name} (${this.config.host}:${this.config.port}): ${this.metrics.onlinePlayers} / ${this.config.maxPlayers} online`
      );
      if (this.players.length > 0) {
        emit(
          'INFO',
          'VelocityBridge',
          `Roster (${this.players.length}): ${this.players.map((p) => p.username).join(', ')}`
        );
      } else {
        emit('INFO', 'VelocityBridge', 'No players reported (connect Management Bridge for live roster details).');
      }
      for (const b of this.backends) {
        emit(
          b.status === 'offline' ? 'WARN' : 'INFO',
          'HealthProbe',
          `[${b.name}] (${b.onlinePlayers}/${b.maxPlayers}) · ${b.status}`
        );
      }
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }

    if (cmd === 'ping') {
      const target = args[0];
      if (!target && this.backends.length === 0) {
        if (!this.proxyConfigured) {
          emit('INFO', 'HealthProbe', 'No Velocity proxy or Minecraft servers configured yet.');
          collectNewEventsAndLogs([]);
          return { outputLogs, incrementalMessages };
        }
        const tick = await this.tick({ force: true });
        emit(
          this.status === 'online' ? 'INFO' : 'ERROR',
          'HealthProbe',
          this.status === 'online'
            ? `${this.config.name} (${this.config.host}:${this.config.port}) -> ${this.metrics.avgLatencyMs.toFixed(1)} ms · ${this.metrics.onlinePlayers} online`
            : `${this.config.name} (${this.config.host}:${this.config.port}) -> UNREACHABLE (${this.lastProbeError || 'timeout'})`
        );
        collectNewEventsAndLogs([{ type: 'telemetry:tick', payload: tick.tickDelta }]);
        return { outputLogs, incrementalMessages };
      }

      const nodes = target
        ? this.backends.filter((b) => b.name.toLowerCase() === target.toLowerCase())
        : this.backends;
      if (nodes.length === 0) {
        emit('ERROR', 'HealthProbe', `No backend server found matching "${target}"`);
        collectNewEventsAndLogs([]);
        return { outputLogs, incrementalMessages };
      }

      const results = await Promise.all(nodes.map((n) => this.pingBackendServer(n.id)));
      const updatedBackends: Array<Partial<BackendServer> & { id: string }> = [];
      for (const { node: res, messages } of results) {
        emit(
          res.status === 'offline' ? 'ERROR' : 'INFO',
          'HealthProbe',
          res.status === 'offline'
            ? `${res.name} (${res.host}:${res.port}) -> OFFLINE (${res.lastError || 'unreachable'})`
            : `${res.name} (${res.host}:${res.port}) -> ${res.latencyMs.toFixed(1)} ms · ${res.onlinePlayers} online`
        );
        for (const msg of messages) {
          if (msg.type === 'backends:delta' && msg.payload.updated) {
            updatedBackends.push(...msg.payload.updated);
          }
        }
      }
      const extra: WsServerMessage[] = [];
      if (updatedBackends.length > 0) {
        extra.push({ type: 'backends:delta', payload: { updated: updatedBackends } });
      }
      collectNewEventsAndLogs(extra);
      return { outputLogs, incrementalMessages };
    }

    if (cmd === 'plugins' || (cmd === 'velocity' && args[0]?.toLowerCase() === 'plugins')) {
      if (this.plugins.length === 0) {
        emit('INFO', 'PluginManager', 'No plugins are currently staged.');
      } else {
        const list = this.plugins
          .map((p) => `${p.name} v${p.installedVersion} (${p.enabled ? 'enabled' : 'disabled'})`)
          .join(', ');
        emit('INFO', 'PluginManager', `Plugins (${this.plugins.length}): ${list}`);
      }
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }

    if (cmd === 'version' || (cmd === 'velocity' && (!args[0] || args[0].toLowerCase() === 'info'))) {
      if (!this.proxyConfigured) {
        emit(
          'INFO',
          'VelocityBridge',
          `No Velocity proxy configured yet · ${this.backends.length} Minecraft server${this.backends.length === 1 ? '' : 's'} registered`
        );
      } else {
        const upSec = this.getUptimeSeconds();
        emit(
          'INFO',
          'VelocityBridge',
          `${this.config.version || 'Version unknown until connected'} · Status: ${this.status} · Bridge: ${this.bridge.connected ? 'connected' : 'offline'}`
        );
        emit(
          'INFO',
          'VelocityBridge',
          `Server: ${this.config.host}:${this.config.port} · Online Uptime: ${upSec}s · Protocol: ${this.metrics.protocol || '—'} · RTT: ${this.metrics.avgLatencyMs.toFixed(1)}ms`
        );
      }
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }

    emit(
      'WARN',
      'VelocityBridge',
      `Management Bridge is not connected. Open your Velocity server under Servers to pair VortexMCBridge before executing "${normalized}" on your Velocity server (or type "help").`
    );
    collectNewEventsAndLogs([]);
    return { outputLogs, incrementalMessages };
  }

  public async executeNodeCommand(
    nodeId: string,
    rawInput: string,
    nodeExecutor: (command: string) => Promise<NodeRpcResponse>
  ): Promise<{
    outputLogs: ConsoleLogEntry[];
    clearRequested?: boolean;
    clearInitialLog?: ConsoleLogEntry;
    incrementalMessages: WsServerMessage[];
  }> {
    const target = this.backendById.get(nodeId);
    if (!target) {
      throw new Error('Backend server not found');
    }

    const trimmed = rawInput.replace(/[\r\n\0]/g, ' ').trim().slice(0, 500);
    if (!trimmed) {
      throw new Error('Command cannot be empty');
    }

    const normalized = trimmed.startsWith('/') ? trimmed.slice(1).trim() : trimmed;
    const cmd = (normalized.split(/\s+/)[0] || '').toLowerCase();
    const outputLogs: ConsoleLogEntry[] = [];
    const incrementalMessages: WsServerMessage[] = [];

    const emitNode = (level: ConsoleLogLevel, source: string, message: string) => {
      const entry = this.addNodeLog(nodeId, level, source, message);
      outputLogs.push(entry);
      incrementalMessages.push({ type: 'node:log:new', payload: { nodeId, entry } });
    };

    emitNode('CMD', 'Console', `> ${normalized}`);

    if (cmd === 'clear' || cmd === 'cls') {
      const initialLog = this.clearNodeLogs(nodeId);
      return {
        outputLogs: [initialLog],
        clearRequested: true,
        clearInitialLog: initialLog,
        incrementalMessages: [{ type: 'node:logs:cleared', payload: { nodeId, initialLog } }],
      };
    }

    try {
      const res = await nodeExecutor(normalized);
      if (!res.ok) {
        emitNode('WARN', target.name, res.message || `Command rejected: ${normalized}`);
      }
      return { outputLogs, incrementalMessages };
    } catch (err) {
      emitNode(
        'ERROR',
        'NodeBridge',
        err instanceof Error ? err.message : 'Failed to execute command via Node Bridge'
      );
      return { outputLogs, incrementalMessages };
    }
  }
}

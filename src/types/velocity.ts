export type ProxyStatus = 'pending' | 'online' | 'paused' | 'unreachable';

export interface LatencyPoint {
  timestamp: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  onlinePlayers: number;
}

export interface ServerMemorySnapshot {
  usedBytes: number;
  allocatedBytes: number;
  maxBytes: number;
  usedMb: number;
  allocatedMb: number;
  maxMb: number;
  percent: number;
  timestamp: number;
}

export interface MemoryPoint {
  timestamp: number;
  usedMb: number;
  allocatedMb: number;
  maxMb: number;
}

export interface MemoryHistoryQueryResponse {
  serverId: string;
  rangeMinutes: number;
  points: MemoryPoint[];
  summary: {
    avgUsedMb: number;
    minUsedMb: number;
    peakUsedMb: number;
    maxMb: number;
    avgPercent: number;
    sampleCount: number;
  };
}

export interface ProxyMetrics {
  onlinePlayers: number;
  maxPlayers: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  p99LatencyMs: number;
  protocol: number;
}

export interface BackendServer {
  id: string;
  name: string;
  host: string;
  port: number;
  status: 'online' | 'degraded' | 'offline';
  onlinePlayers: number;
  maxPlayers: number;
  latencyMs: number;
  protocol: number;
  version: string;
  motd: string;
  lastCheckedAt: number;
  lastError?: string;
  nodeBridge?: NodeBridgeStatus;
}

export interface ConnectedPlayer {
  uuid: string;
  username: string;
  server: string;
  nodeId?: string;
  latencyMs: number;
  protocolVersion: string;
  firstSeenAt: number;
}

export interface ProxyConfig {
  name: string;
  host: string;
  port: number;
  motd: string;
  version: string;
  maxPlayers: number;
  probeIntervalMs: number;
}

export interface ServerEvent {
  id: string;
  timestamp: number;
  category: 'proxy' | 'player' | 'node' | 'plugin';
  severity: 'info' | 'warning' | 'error' | 'success';
  message: string;
}

export type ConsoleLogLevel = 'INFO' | 'WARN' | 'ERROR' | 'CMD';

export interface ConsoleLogEntry {
  id: string;
  timestamp: number;
  level: ConsoleLogLevel;
  source: string;
  message: string;
}

export type PendingPluginAction = 'install' | 'update' | 'enable' | 'disable';

export interface PendingPluginRemoval {
  slug: string;
  name: string;
  fileName: string;
  version: string;
  removedAt: number;
}

export interface InstalledPlugin {
  slug: string;
  name: string;
  owner: string;
  installedVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  channel: string;
  fileName: string;
  sizeBytes: number;
  sha256Hash: string | null;
  enabled: boolean;
  category: string;
  description: string;
  avatarUrl: string | null;
  hangarUrl: string;
  installedAt: number;
  lastCheckedAt: number;
  pendingAction?: PendingPluginAction | null;
  pendingPreviousVersion?: string | null;
}

export type HangarPlatform = 'VELOCITY' | 'PAPER';

export interface HangarProjectSummary {
  id: number;
  name: string;
  slug: string;
  owner: string;
  category: string;
  description: string;
  downloads: number;
  recentDownloads: number;
  stars: number;
  lastUpdated: string;
  avatarUrl: string | null;
  supportedVelocityVersions: string[];
  tags: string[];
}

export interface HangarVersionInfo {
  id: number;
  name: string;
  createdAt: string;
  description: string;
  author: string;
  channelName: string;
  channelColor: string;
  fileName: string | null;
  sizeBytes: number | null;
  sha256Hash: string | null;
  downloadUrl: string | null;
  externalUrl: string | null;
  dependencies: { name: string; required: boolean }[];
}

export interface BridgeRemotePlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  authors: string;
  fileName?: string;
}

export interface BridgeStatus {
  connected: boolean;
  bridgeUrl: string;
  tokenMasked: string;
  hasPrebuiltJar: boolean;
  connectedAt: number | null;
  lastHeartbeatAt: number | null;
  proxyVersion: string | null;
  pluginVersion: string | null;
  latestPluginVersion: string;
  updateAvailable: boolean;
  remoteServerCount: number;
  remotePlugins: BridgeRemotePlugin[];
  memory?: ServerMemorySnapshot | null;
}

export interface NodeBridgeStatus {
  connected: boolean;
  connectedAt: number | null;
  lastHeartbeatAt: number | null;
  serverSoftware: string | null;
  pluginVersion: string | null;
  latestPluginVersion: string;
  updateAvailable: boolean;
  tokenMasked: string;
  remotePlugins?: BridgeRemotePlugin[];
  memory?: ServerMemorySnapshot | null;
}

export interface SqliteStorageStats {
  sqliteEnabled: boolean;
  retentionHours: number;
  sampleCount: number;
  serverCount: number;
  dbSizeBytes: number;
  oldestTimestamp: number | null;
  newestTimestamp: number | null;
}

export type LogRetentionMode = 'size' | 'age' | 'count';

export interface LogStorageConfig {
  enabled: boolean;
  mode: LogRetentionMode;
  maxSizeMb: number;
  maxAgeHours: number;
  maxEntries: number;
}

export interface LogStorageStats extends LogStorageConfig {
  logCount: number;
  targetCount: number;
  logSizeBytes: number;
  dbSizeBytes: number;
  oldestTimestamp: number | null;
  newestTimestamp: number | null;
}

export interface LogHistoryQueryResponse {
  targetId: string;
  entries: ConsoleLogEntry[];
  hasMore: boolean;
}

export interface LatencyHistoryQueryResponse {
  serverId: string;
  rangeMinutes: number;
  points: LatencyPoint[];
  summary: {
    avgMs: number;
    minMs: number;
    maxMs: number;
    p95Ms: number;
    sampleCount: number;
  };
}

export interface VelocityDashboardState {
  appVersion: string;
  proxyConfigured: boolean;
  config: ProxyConfig;
  status: ProxyStatus;
  onlineSince: number | null;
  uptimeSeconds: number;
  lastProbeAt: number | null;
  lastProbeError: string | null;
  metrics: ProxyMetrics;
  latencyHistory: LatencyPoint[];
  backends: BackendServer[];
  players: ConnectedPlayer[];
  plugins: InstalledPlugin[];
  pendingPluginRemovals: PendingPluginRemoval[];
  nodePlugins: Record<string, InstalledPlugin[]>;
  pendingNodePluginRemovals: Record<string, PendingPluginRemoval[]>;
  events: ServerEvent[];
  logs: ConsoleLogEntry[];
  nodeLogs: Record<string, ConsoleLogEntry[]>;
  velocityUpdate: VelocityUpdateStatus;
  bridge: BridgeStatus;
  nodeBridgeUrl: string;
  hasPrebuiltNodeJar: boolean;
  latestNodeBridgeVersion: string;
  telemetryStorage: {
    sqliteEnabled: boolean;
    retentionHours: number;
  };
  logStorage: LogStorageConfig;
}

export interface VelocityUpdateStatus {
  currentVersion: string;
  latestVersion: string | null;
  latestBranchVersion: string | null;
  outdated: boolean;
  checkedAt: number | null;
  error: string | null;
}

export interface BackendsDelta {
  added?: BackendServer[];
  updated?: Array<Partial<BackendServer> & { id: string }>;
  removed?: string[];
}

export interface PlayersDelta {
  added?: ConnectedPlayer[];
  updated?: Array<Partial<ConnectedPlayer> & { uuid: string }>;
  removed?: string[];
}

export interface PluginsDelta {
  upserted?: InstalledPlugin[];
  removed?: string[];
}

export interface ProxyStatusPayload {
  proxyConfigured?: boolean;
  status: ProxyStatus;
  onlineSince?: number | null;
  uptimeSeconds?: number;
  lastProbeAt?: number | null;
  lastProbeError?: string | null;
  metrics?: Partial<ProxyMetrics>;
  configPatch?: Partial<ProxyConfig>;
}

export interface TelemetryTickDelta {
  proxyConfigured?: boolean;
  status?: ProxyStatus;
  onlineSince?: number | null;
  uptimeSeconds?: number;
  lastProbeAt?: number | null;
  lastProbeError?: string | null;
  metrics?: Partial<ProxyMetrics>;
  latencyPoint?: LatencyPoint;
  backends?: BackendsDelta;
  players?: PlayersDelta;
  configPatch?: Partial<ProxyConfig>;
}

export interface AuthStatusResponse {
  configured: boolean;
  authenticated: boolean;
  username: string | null;
  appVersion: string;
}

export interface SetupTestResult {
  reachable: boolean;
  latencyMs: number;
  version: string;
  protocol: number;
  onlinePlayers: number;
  maxPlayers: number;
  motd: string;
  error?: string;
}

export interface ConfigBackupPayload {
  schemaVersion: 1;
  exportedAt: number;
  proxy: {
    name: string;
    host: string;
    port: number;
    probeIntervalMs: number;
  } | null;
  backends: Array<{
    id: string;
    name: string;
    host: string;
    port: number;
    maxPlayers: number;
  }>;
}

export type WsClientMessage = { type: 'auth'; token: string };

export type WsServerMessage =
  | { type: 'auth:ok'; username: string }
  | { type: 'auth:error'; error: string }
  | { type: 'state:init'; payload: VelocityDashboardState }
  | { type: 'telemetry:tick'; payload: TelemetryTickDelta }
  | { type: 'proxy:status'; payload: ProxyStatusPayload }
  | { type: 'backends:delta'; payload: BackendsDelta }
  | { type: 'players:delta'; payload: PlayersDelta }
  | { type: 'plugins:delta'; payload: PluginsDelta }
  | { type: 'config:updated'; payload: ProxyConfig }
  | { type: 'event:new'; payload: ServerEvent }
  | { type: 'log:new'; payload: ConsoleLogEntry }
  | { type: 'logs:cleared'; payload?: { initialLog?: ConsoleLogEntry } }
  | { type: 'velocityUpdate:updated'; payload: VelocityUpdateStatus }
  | { type: 'bridge:updated'; payload: BridgeStatus }
  | { type: 'node:log:new'; payload: { nodeId: string; entry: ConsoleLogEntry } }
  | { type: 'node:logs:cleared'; payload: { nodeId: string; initialLog?: ConsoleLogEntry } }
  | { type: 'node:bridge:updated'; payload: { nodeId: string; status: NodeBridgeStatus } }
  | { type: 'pendingPluginRemovals:updated'; payload: PendingPluginRemoval[] }
  | { type: 'node:plugins:delta'; payload: { nodeId: string; delta: PluginsDelta } }
  | {
      type: 'node:pendingPluginRemovals:updated';
      payload: { nodeId: string; removals: PendingPluginRemoval[] };
    };

export interface VelocityTomlState {
  content: string;
  hasBackup: boolean;
  backupUpdatedAt: number | null;
  lastModifiedAt: number | null;
  sizeBytes: number;
}

export interface VelocityTomlSaveResult extends VelocityTomlState {
  ok: boolean;
  message: string;
  output?: string[];
}

export type ServerConfigFormat = 'properties' | 'yaml';

export interface ServerConfigFileMeta {
  path: string;
  label: string;
  format: ServerConfigFormat;
  description: string;
  sizeBytes: number;
  lastModifiedAt: number | null;
  hasBackup: boolean;
  backupUpdatedAt: number | null;
}

export interface ServerConfigFilesResponse {
  nodeId: string;
  nodeName: string;
  serverSoftware: string | null;
  files: ServerConfigFileMeta[];
}

export interface ServerConfigState extends ServerConfigFileMeta {
  content: string;
}

export interface ServerConfigSaveResult extends ServerConfigState {
  ok: boolean;
  message: string;
}

export type EmailSmtpSecurity = 'starttls' | 'tls' | 'none';

export type EmailAlertCategory =
  | 'server_status'
  | 'bridge_status'
  | 'updates_available'
  | 'high_latency'
  | 'plugin_changes'
  | 'console_errors'
  | 'suspicious_logons';

export interface EmailAlertCategories {
  server_status: boolean;
  bridge_status: boolean;
  updates_available: boolean;
  high_latency: boolean;
  plugin_changes: boolean;
  console_errors: boolean;
  suspicious_logons: boolean;
}

export interface EmailAlertConfig {
  enabled: boolean;
  host: string;
  port: number;
  security: EmailSmtpSecurity;
  username: string;
  hasPassword: boolean;
  fromEmail: string;
  fromName: string;
  recipients: string[];
  cooldownMinutes: number;
  sendRecoveryEmails: boolean;
  highLatencyThresholdMs: number;
  highLatencyConsecutiveChecks: number;
  suspiciousLogonThreshold: number;
  suspiciousLogonWindowMinutes: number;
  suspiciousWatchedUsernames: string[];
  categories: EmailAlertCategories;
}

export interface EmailAlertUpdatePayload extends Omit<Partial<EmailAlertConfig>, 'hasPassword'> {
  password?: string;
  clearPassword?: boolean;
}

export interface EmailAlertHistoryEntry {
  id: number;
  timestamp: number;
  category: EmailAlertCategory | 'test';
  targetId: string;
  subject: string;
  recipients: string[];
  status: 'sent' | 'failed';
  isRecovery: boolean;
  errorMessage: string | null;
}

export interface EmailTestResult {
  ok: boolean;
  message: string;
  entry?: EmailAlertHistoryEntry;
}

export interface ServerFileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modifiedAt: number;
  isSymlink: boolean;
  protected: boolean;
}

export interface ServerFileListResponse {
  path: string;
  parent: string | null;
  truncated: boolean;
  entries: ServerFileEntry[];
}

export interface ServerFileReadResponse {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  isBinary: boolean;
  content: string;
}

export interface ServerFileSaveResponse {
  ok: boolean;
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  message?: string;
}


import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  AuthStatusResponse,
  BridgeRemotePlugin,
  EmailAlertUpdatePayload,
  InstalledPlugin,
  MemoryPoint,
  ServerConfigFileMeta,
  ServerMemorySnapshot,
  SetupTestResult,
  WsClientMessage,
  WsServerMessage,
} from './src/types/velocity.ts';
import {
  findMatchingRemotePlugin,
  hasExactRemoteFileMatch,
  pluginVersionsMatch,
} from './src/utils/pluginRuntime.ts';
import {
  checkAllPluginUpdates,
  clearAllPendingPluginActions,
  deleteNodePluginsStorage,
  fetchHangarAvatar,
  getAllNodePluginManifests,
  getHangarProjectVersionsWithReleases,
  getInstalledPlugins,
  installHangarPlugin,
  readPluginBinaryForBridge,
  searchHangarProjects,
  setPluginPendingAction,
  togglePluginEnabled,
  uninstallPlugin,
} from './server/hangarService.ts';
import { checkVelocityVersion } from './server/velocityUpdateService.ts';
import { VelocityTelemetryEngine } from './server/velocityEngine.ts';
import { RateLimitedTelemetryScheduler } from './server/telemetryScheduler.ts';
import {
  buildConfigBackup,
  createInitialConfig,
  DEFAULT_EMAIL_ALERT_CONFIG,
  DEFAULT_LOG_STORAGE,
  DEFAULT_TELEMETRY_STORAGE,
  isValidEmailAddress,
  loadAppConfig,
  maskBridgeToken,
  normalizeEmailAlertConfig,
  normalizeLogStorage,
  normalizeRecipientList,
  normalizeTelemetryStorage,
  type PersistedAppConfig,
  rotateBridgeToken,
  rotateNodeBridgeToken,
  SetupAlreadyCompletedError,
  toPublicEmailAlertConfig,
  updateEmailAlertConfig,
  updateLogStorageConfig,
  updatePersistedProxyAndBackends,
  updateTelemetryStorageConfig,
  validateAndNormalizeBackup,
} from './server/configStore.ts';
import { type ConsoleLogRecordInput, StatsDatabase } from './server/statsDb.ts';
import {
  EMAIL_HISTORY_MAX_ENTRIES,
  EmailAlertService,
} from './server/emailAlertService.ts';
import { VelocityBridgeManager } from './server/bridgeManager.ts';
import { BackendNodeBridgeManager } from './server/nodeBridgeManager.ts';
import {
  readAppVersionFromPackageJson,
  stampNodePluginYmlVersion,
  stampPomVersion,
  stampVelocityPluginJavaVersion,
} from './server/bridgeVersion.ts';
import { createZipArchive } from './server/zipBuilder.ts';
import { parseVelocityToml } from './src/utils/velocityToml.ts';
import {
  getAllowedNodeConfigSpec,
  validateNodeConfigContent,
} from './src/utils/serverConfig.ts';
import {
  checkLoginRateLimit,
  extractBearerToken,
  extractCookieValue,
  hashPassword,
  issueSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  validatePassword,
  validateUsername,
  verifyPassword,
  verifySessionToken,
} from './server/authService.ts';
import { pingMinecraftServer, validateTargetHost } from './server/mcPing.ts';

const PORT = Number(process.env.PORT) || 3000;
const PREBUILT_BRIDGE_JAR_PATH = path.resolve(
  process.cwd(),
  'public-assets',
  'vortexmc-proxy.jar'
);
const BRIDGE_PLUGIN_SRC_DIR = path.resolve(process.cwd(), 'bridge-plugin');
const PREBUILT_NODE_BRIDGE_JAR_PATH = path.resolve(
  process.cwd(),
  'public-assets',
  'vortexmc-server.jar'
);
const NODE_BRIDGE_PLUGIN_SRC_DIR = path.resolve(process.cwd(), 'node-bridge-plugin');

function resolveWebSocketEndpointUrl(req?: express.Request | http.IncomingMessage, suffix = '/bridge'): string {
  const hostHeader = req?.headers['x-forwarded-host'] || req?.headers.host;
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (rawHost && typeof rawHost === 'string') {
    const cleanHost = rawHost
      .split(',')[0]
      .trim()
      .replace(/[^a-zA-Z0-9.:\-[\]]/g, '');
    if (cleanHost) {
      const protoHeader = req?.headers['x-forwarded-proto'];
      const proto = Array.isArray(protoHeader)
        ? protoHeader[0]
        : protoHeader || ((req as express.Request | undefined)?.secure ? 'https' : 'http');
      const wsProto = String(proto).toLowerCase().includes('https') ? 'wss' : 'ws';
      return `${wsProto}://${cleanHost}${suffix}`;
    }
  }
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl && /^https?:\/\//i.test(appUrl)) {
    return `${appUrl.replace(/^http/i, 'ws').replace(/\/+$/, '')}${suffix}`;
  }
  return `ws://127.0.0.1:${PORT}${suffix}`;
}

function resolveBridgeUrl(req?: express.Request | http.IncomingMessage): string {
  return resolveWebSocketEndpointUrl(req, '/bridge');
}

function resolveNodeBridgeUrl(req?: express.Request | http.IncomingMessage): string {
  return resolveWebSocketEndpointUrl(req, '/node-bridge');
}

async function bootstrap() {
  const app = express();
  app.set('trust proxy', 1);
  const defaultJsonParser = express.json({ limit: '1mb' });
  const fileContentJsonParser = express.json({ limit: '2mb' });
  const fileUploadJsonParser = express.json({ limit: '12mb' });
  app.use((req, res, next) => {
    if (
      (req.path === '/api/proxy/files/upload' ||
        /^\/api\/nodes\/[^/]+\/files\/upload$/.test(req.path)) &&
      req.method === 'POST'
    ) {
      fileUploadJsonParser(req, res, next);
      return;
    }
    if (
      (req.path === '/api/proxy/files/content' ||
        /^\/api\/nodes\/[^/]+\/files\/content$/.test(req.path)) &&
      req.method === 'PUT'
    ) {
      fileContentJsonParser(req, res, next);
      return;
    }
    defaultJsonParser(req, res, next);
  });

  const hasPrebuiltJar = fsSync.existsSync(PREBUILT_BRIDGE_JAR_PATH);
  const hasPrebuiltNodeJar = fsSync.existsSync(PREBUILT_NODE_BRIDGE_JAR_PATH);
  const appVersion = readAppVersionFromPackageJson(
    path.resolve(process.cwd(), 'package.json'),
    '1.3.1'
  );
  const latestBridgePluginVersion = appVersion;
  const latestNodeBridgeVersion = appVersion;

  const [initialPlugins, initialConfig, initialNodePlugins] = await Promise.all([
    getInstalledPlugins(),
    loadAppConfig(),
    getAllNodePluginManifests(),
  ]);

  let persistedConfig: PersistedAppConfig | null = initialConfig;
  let broadcast: (message: WsServerMessage) => void = () => undefined;

  const bridgeManager = new VelocityBridgeManager();
  const nodeBridgeManager = new BackendNodeBridgeManager();
  const statsDb = new StatsDatabase();
  statsDb.init();

  const engine = new VelocityTelemetryEngine(
    initialPlugins,
    persistedConfig,
    initialNodePlugins
  );
  engine.setAppVersion(appVersion);

  const getStorageConfig = () =>
    normalizeTelemetryStorage(persistedConfig?.telemetryStorage ?? DEFAULT_TELEMETRY_STORAGE);

  const getLogStorageConfig = () =>
    normalizeLogStorage(persistedConfig?.logStorage ?? DEFAULT_LOG_STORAGE);

  const pruneStatsIfEnabled = () => {
    const cfg = getStorageConfig();
    if (!cfg.sqliteEnabled) return;
    try {
      const cutoff = Date.now() - cfg.retentionHours * 3_600_000;
      statsDb.pruneOlderThan(cutoff);
    } catch (err) {
      console.error('SQLite stats prune error:', err);
    }
  };

  const MAX_LIVE_MEMORY_POINTS = 120;
  const liveMemoryBuffers = new Map<string, MemoryPoint[]>();

  const recordMemorySamplePoint = (
    serverId: string,
    serverType: 'proxy' | 'minecraft',
    memory: ServerMemorySnapshot | null | undefined
  ) => {
    if (!memory || !Number.isFinite(memory.maxMb) || memory.maxMb <= 0) return;
    const point: MemoryPoint = {
      timestamp: memory.timestamp,
      usedMb: memory.usedMb,
      allocatedMb: memory.allocatedMb,
      maxMb: memory.maxMb,
    };
    const buf = liveMemoryBuffers.get(serverId) ?? [];
    buf.push(point);
    if (buf.length > MAX_LIVE_MEMORY_POINTS) {
      buf.splice(0, buf.length - MAX_LIVE_MEMORY_POINTS);
    }
    liveMemoryBuffers.set(serverId, buf);

    if (getStorageConfig().sqliteEnabled) {
      try {
        statsDb.recordMemorySample({
          serverId,
          serverType,
          usedMb: memory.usedMb,
          allocatedMb: memory.allocatedMb,
          maxMb: memory.maxMb,
          timestamp: memory.timestamp,
        });
      } catch (err) {
        console.error('SQLite memory sample write error:', err);
      }
    }
  };

  let pendingLogInserts: ConsoleLogRecordInput[] = [];
  let logFlushTimer: NodeJS.Timeout | null = null;
  let logBytesSinceLastPrune = 0;

  const pruneLogsIfEnabled = () => {
    const cfg = getLogStorageConfig();
    if (!cfg.enabled) return;
    try {
      statsDb.pruneLogs(cfg);
      logBytesSinceLastPrune = 0;
    } catch (err) {
      console.error('SQLite log prune error:', err);
    }
  };

  const flushPendingLogs = () => {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    if (pendingLogInserts.length === 0) return;
    const batch = pendingLogInserts;
    pendingLogInserts = [];
    if (!getLogStorageConfig().enabled) return;
    try {
      const insertedBytes = statsDb.recordConsoleLogBatch(batch);
      logBytesSinceLastPrune += insertedBytes;
      // Trigger early pruning when busy consoles push > 512 KB since last check
      if (logBytesSinceLastPrune >= 512 * 1024) {
        pruneLogsIfEnabled();
      }
    } catch (err) {
      console.error('SQLite log batch record error:', err);
    }
  };

  const enqueueLogForPersistence = (entry: ConsoleLogRecordInput) => {
    if (!persistedConfig || !getLogStorageConfig().enabled) return;
    pendingLogInserts.push(entry);
    if (pendingLogInserts.length >= 100) {
      flushPendingLogs();
      return;
    }
    if (!logFlushTimer) {
      logFlushTimer = setTimeout(() => {
        logFlushTimer = null;
        flushPendingLogs();
      }, 150);
      logFlushTimer.unref?.();
    }
  };

  if (persistedConfig && getStorageConfig().sqliteEnabled) {
    try {
      pruneStatsIfEnabled();
      const recentProxy = statsDb.getRecentProxyHistory(
        60,
        getStorageConfig().retentionHours * 3_600_000
      );
      if (recentProxy.length > 0) {
        engine.hydrateLatencyHistory(recentProxy);
      }
    } catch (err) {
      console.error('Failed to hydrate latency history from SQLite:', err);
    }
  }

  if (persistedConfig && getLogStorageConfig().enabled) {
    try {
      pruneLogsIfEnabled();
      const recentProxyLogs = statsDb.getRecentLogs('__proxy__', 250);
      if (recentProxyLogs.length > 0) {
        engine.hydrateLogs(recentProxyLogs);
      }
      for (const b of persistedConfig.backends) {
        const recentNodeLogs = statsDb.getRecentLogs(b.id, 250);
        if (recentNodeLogs.length > 0) {
          engine.hydrateNodeLogs(b.id, recentNodeLogs);
        }
      }
    } catch (err) {
      console.error('Failed to hydrate console logs from SQLite:', err);
    }
  }

  const emailAlertService = new EmailAlertService({
    getConfig: () => persistedConfig?.emailAlerts ?? DEFAULT_EMAIL_ALERT_CONFIG,
    statsDb,
    resolveTargetLabel: (targetId) => {
      if (targetId === '__proxy__') return engine.getProxyName() || 'Velocity Proxy';
      const backend = engine.getBackendById(targetId);
      return backend ? backend.name : targetId;
    },
  });

  const handleEngineLog = (entry: ConsoleLogRecordInput) => {
    enqueueLogForPersistence(entry);
    emailAlertService.observeConsoleLog(entry);
  };

  engine.setLogPersistenceListener(handleEngineLog);

  const buildCurrentBridgeStatus = (req?: express.Request) =>
    bridgeManager.getStatusSnapshot({
      bridgeUrl: resolveBridgeUrl(req),
      tokenMasked: maskBridgeToken(persistedConfig?.bridge?.token),
      hasPrebuiltJar,
      latestPluginVersion: latestBridgePluginVersion,
    });

  const syncAllNodeBridgeStatuses = () => {
    if (!persistedConfig) return;
    for (const b of persistedConfig.backends) {
      const status = nodeBridgeManager.getStatusSnapshot(
        b.id,
        maskBridgeToken(b.bridgeToken),
        latestNodeBridgeVersion
      );
      engine.setNodeBridgeStatus(b.id, status);
    }
  };

  engine.setBridgeStatus(buildCurrentBridgeStatus());
  engine.setNodeBridgeMeta(resolveNodeBridgeUrl(), hasPrebuiltNodeJar, latestNodeBridgeVersion);
  syncAllNodeBridgeStatuses();

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const wssBridge = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024 * 1024 });
  const wssNodeBridge = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

  server.on('upgrade', (request, socket, head) => {
    const reqPath = (request.url || '').split('?')[0];
    if (reqPath === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (reqPath === '/bridge') {
      wssBridge.handleUpgrade(request, socket, head, (ws) => {
        wssBridge.emit('connection', ws, request);
      });
    } else if (reqPath === '/node-bridge') {
      wssNodeBridge.handleUpgrade(request, socket, head, (ws) => {
        wssNodeBridge.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  interface HeartbeatSocket extends WebSocket {
    isAlive?: boolean;
    authenticated?: boolean;
    authTimer?: NodeJS.Timeout | null;
  }

  broadcast = (message: WsServerMessage): void => {
    let raw: string | null = null;
    for (const client of wss.clients) {
      const sock = client as HeartbeatSocket;
      if (sock.authenticated && sock.readyState === WebSocket.OPEN) {
        if (raw === null) raw = JSON.stringify(message);
        sock.send(raw);
      }
    }
  };

  function broadcastAll(messages: WsServerMessage[]): void {
    for (const message of messages) {
      broadcast(message);
    }
  }

  let bridgeRestartedSinceLastSnapshot = false;
  let lastBridgeConnectedAt: number | null = null;
  let reconcilingBridgePlugins = false;
  const reconciledMismatchKeys = new Set<string>();

  function collectSupersededPluginFiles(
    plugin: InstalledPlugin,
    prevPlugin: InstalledPlugin | undefined,
    remotePlugins: BridgeRemotePlugin[]
  ): string[] {
    const currentLower = plugin.fileName.toLowerCase();
    const seenLower = new Set<string>([currentLower]);
    const candidates: string[] = [];

    const addCandidate = (raw?: string | null) => {
      if (!raw) return;
      const base = path.basename(raw.trim()).replace(/\.disabled$/i, '');
      const lower = base.toLowerCase();
      if (!base || !lower.endsWith('.jar') || seenLower.has(lower)) return;
      if (lower.includes('vortexmcbridge')) return;
      seenLower.add(lower);
      candidates.push(base);
    };

    if (prevPlugin) {
      addCandidate(prevPlugin.fileName);
    }
    const matchedNew = findMatchingRemotePlugin(plugin, remotePlugins);
    if (matchedNew?.fileName) {
      addCandidate(matchedNew.fileName);
    }
    if (prevPlugin) {
      const matchedPrev = findMatchingRemotePlugin(prevPlugin, remotePlugins);
      if (matchedPrev?.fileName) {
        addCandidate(matchedPrev.fileName);
      }
    }
    return candidates;
  }

  async function removeRemotePluginFiles(fileNames: string[]): Promise<{
    removed: string[];
    disabled: string[];
    failed: Array<{ fileName: string; reason: string }>;
  }> {
    const removed: string[] = [];
    const disabled: string[] = [];
    const failed: Array<{ fileName: string; reason: string }> = [];

    for (const fileName of fileNames) {
      try {
        const res = await bridgeManager.callRpc('plugin.uninstall', { fileName });
        if (res.ok) {
          removed.push(fileName);
          continue;
        }
        throw new Error(res.message || 'Uninstall RPC returned failure');
      } catch (uninstallErr) {
        // Fallback: rename to .jar.disabled if deletion fails (e.g. locked file)
        try {
          const toggleRes = await bridgeManager.callRpc('plugin.toggle', {
            fileName,
            enabled: false,
          });
          if (toggleRes.ok) {
            disabled.push(fileName);
            continue;
          }
          throw new Error(toggleRes.message || 'Toggle fallback failed');
        } catch {
          const reason =
            uninstallErr instanceof Error ? uninstallErr.message : 'Unable to remove old JAR';
          failed.push({ fileName, reason });
          const warnEvt = engine.addEvent(
            'plugin',
            'warning',
            `Could not remove superseded plugin file ${fileName} on Velocity (${reason}). Delete or disable it in your proxy plugins/ folder before restarting.`
          );
          broadcast({ type: 'event:new', payload: warnEvt });
          const latestLog = engine.getLatestLog();
          if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
        }
      }
    }

    return { removed, disabled, failed };
  }

  async function reconcileStagedPluginsWithBridge(
    remotePlugins: BridgeRemotePlugin[],
    options?: { force?: boolean }
  ): Promise<void> {
    if (!bridgeManager.isConnected() || reconcilingBridgePlugins) return;
    reconcilingBridgePlugins = true;
    try {
      const stagedPlugins = engine.getState().plugins;
      let updatedManifestList: InstalledPlugin[] | null = null;

      for (const plugin of stagedPlugins) {
        const matched = findMatchingRemotePlugin(plugin, remotePlugins);

        if (!plugin.enabled) {
          if (matched?.fileName) {
            const key = `disable:${plugin.slug}:${matched.fileName}`;
            if (options?.force || !reconciledMismatchKeys.has(key)) {
              reconciledMismatchKeys.add(key);
              await bridgeManager
                .callRpc('plugin.toggle', { fileName: matched.fileName, enabled: false })
                .catch(() => undefined);
            }
          } else if (plugin.pendingAction === 'disable') {
            updatedManifestList = await setPluginPendingAction(plugin.slug, null, null).catch(
              () => updatedManifestList
            );
          }
          continue;
        }

        const exactFileMatch = hasExactRemoteFileMatch(plugin, matched);
        const remoteFileDiffers = Boolean(
          matched?.fileName && !exactFileMatch
        );
        const unexpectedVersionMismatch = Boolean(
          matched &&
            !exactFileMatch &&
            !plugin.pendingAction &&
            matched.version &&
            !pluginVersionsMatch(plugin.installedVersion, matched.version)
        );
        const missingFromProxy = !matched;

        // If the exact staged JAR is already loaded (or version matches), clear any lingering pending flag
        if (!remoteFileDiffers && !unexpectedVersionMismatch && !missingFromProxy) {
          if (plugin.pendingAction) {
            updatedManifestList = await setPluginPendingAction(plugin.slug, null, null).catch(
              () => updatedManifestList
            );
          }
          continue;
        }

        const key = `sync:${plugin.slug}:${plugin.installedVersion}:${plugin.fileName}:${matched?.fileName || 'none'}:${matched?.version || 'none'}`;
        if (!options?.force && reconciledMismatchKeys.has(key)) {
          continue;
        }
        reconciledMismatchKeys.add(key);

        const binary = await readPluginBinaryForBridge(plugin).catch(() => null);
        if (binary) {
          const installRes = await bridgeManager
            .callRpc('plugin.install', binary, 60_000)
            .catch(() => ({ ok: false }));
          if (installRes.ok) {
            if (!plugin.pendingAction) {
              updatedManifestList = await setPluginPendingAction(
                plugin.slug,
                matched ? 'update' : 'install',
                matched?.version && matched.version !== 'unknown' ? matched.version : null
              ).catch(() => updatedManifestList);
            }
          }
        }

        if (remoteFileDiffers && matched?.fileName) {
          const cleanup = await removeRemotePluginFiles([matched.fileName]);
          if (cleanup.removed.length > 0 || cleanup.disabled.length > 0) {
            const evt = engine.addEvent(
              'plugin',
              'info',
              `Cleaned up superseded ${plugin.name} JAR (${matched.fileName}) so Velocity loads ${plugin.fileName} on restart`
            );
            broadcast({ type: 'event:new', payload: evt });
            const latestLog = engine.getLatestLog();
            if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
          }
        }
      }

      if (updatedManifestList) {
        const delta = engine.setPlugins(updatedManifestList);
        if (delta) {
          broadcast({ type: 'plugins:delta', payload: delta });
        }
      }
    } finally {
      reconcilingBridgePlugins = false;
    }
  }

  bridgeManager.attachWebSocketServer(wssBridge, {
    getExpectedToken: () =>
      engine.isProxyConfigured() ? persistedConfig?.bridge?.token ?? null : null,
    getProxyName: () => engine.getProxyName(),
    onConnectionChanged: () => {
      const bridgeStatus = buildCurrentBridgeStatus();
      if (!bridgeStatus.connected) {
        bridgeRestartedSinceLastSnapshot = true;
        reconciledMismatchKeys.clear();
      }
      const { messages } = engine.setBridgeStatus(bridgeStatus);
      broadcastAll(messages);
      const proxyLabel = engine.getProxyName() || 'Velocity Proxy';
      emailAlertService.observeBridgeStatus(
        '__proxy__',
        proxyLabel,
        bridgeStatus.connected,
        bridgeStatus.connected
          ? `vortexmc-proxy v${bridgeStatus.pluginVersion || 'unknown'} connected`
          : 'vortexmc-proxy disconnected'
      );
      if (bridgeStatus.connected && bridgeStatus.updateAvailable && bridgeStatus.latestPluginVersion) {
        emailAlertService.notifyUpdateAvailable({
          dedupeKey: 'bridge:velocity',
          targetId: '__proxy__',
          itemName: 'vortexmc-proxy',
          currentVersion: bridgeStatus.pluginVersion || 'Unknown',
          latestVersion: bridgeStatus.latestPluginVersion,
          scopeLabel: proxyLabel,
        });
      }
    },
    onSnapshot: (snapshot) => {
      const prevVersion = engine.getCurrentVersion();
      if (snapshot.memory && 'usedMb' in snapshot.memory && typeof snapshot.memory.usedMb === 'number') {
        recordMemorySamplePoint('__proxy__', 'proxy', snapshot.memory as ServerMemorySnapshot);
      }
      const { messages, backendsChanged } = engine.applyBridgeSnapshot(snapshot);
      broadcastAll(messages);
      emailAlertService.observeBridgePlayers(
        engine.getState().players,
        engine.getProxyName() || 'Velocity Proxy'
      );
      const currentBridgeConnectedAt = buildCurrentBridgeStatus().connectedAt;
      const isNewBridgeSession =
        currentBridgeConnectedAt !== null &&
        lastBridgeConnectedAt !== null &&
        currentBridgeConnectedAt !== lastBridgeConnectedAt;
      if (currentBridgeConnectedAt !== null) {
        lastBridgeConnectedAt = currentBridgeConnectedAt;
      }

      if (bridgeRestartedSinceLastSnapshot || isNewBridgeSession) {
        bridgeRestartedSinceLastSnapshot = false;
        reconciledMismatchKeys.clear();
        const clearedRemovals = engine.clearPendingPluginRemovals();
        if (clearedRemovals.changed) {
          broadcast({
            type: 'pendingPluginRemovals:updated',
            payload: clearedRemovals.removals,
          });
        }
        void clearAllPendingPluginActions()
          .then(({ changed, plugins }) => {
            if (changed) {
              const delta = engine.setPlugins(plugins);
              if (delta) {
                broadcast({ type: 'plugins:delta', payload: delta });
              }
            }
          })
          .catch(() => undefined)
          .finally(() => {
            void reconcileStagedPluginsWithBridge(snapshot.plugins || []).catch(() => undefined);
          });
      } else {
        void reconcileStagedPluginsWithBridge(snapshot.plugins || []).catch(() => undefined);
      }
      const nextVersion = engine.getCurrentVersion();
      if (nextVersion && nextVersion !== prevVersion) {
        checkVelocityVersion(nextVersion)
          .then((velStatus) => {
            engine.setVelocityUpdate(velStatus);
            broadcast({ type: 'velocityUpdate:updated', payload: velStatus });
          })
          .catch(() => undefined);
      }
      if (backendsChanged && persistedConfig) {
        void updatePersistedProxyAndBackends({
          backends: engine.getPersistedSnapshot().backends,
        }).then((updated) => {
          if (updated) {
            persistedConfig = updated;
            syncAllNodeBridgeStatuses();
            broadcast({ type: 'state:init', payload: engine.getState() });
          }
        });
      }
    },
    onPlayersUpdate: (payload) => {
      const messages = engine.applyBridgePlayers(payload);
      broadcastAll(messages);
      emailAlertService.observeBridgePlayers(
        engine.getState().players,
        engine.getProxyName() || 'Velocity Proxy'
      );
    },
    onLog: (log) => {
      const entry = engine.addLog(
        log.level || 'INFO',
        String(log.source || 'Velocity').slice(0, 32),
        String(log.message || '').slice(0, 1000)
      );
      broadcast({ type: 'log:new', payload: entry });
    },
  });

  const nodeRestartedSinceLastCheck = new Set<string>();
  const lastNodeConnectedAt = new Map<string, number>();
  const reconcilingNodePlugins = new Set<string>();
  const reconciledNodeMismatchKeys = new Map<string, Set<string>>();

  async function removeRemoteNodePluginFiles(
    nodeId: string,
    nodeName: string,
    fileNames: string[]
  ): Promise<{
    removed: string[];
    disabled: string[];
    failed: Array<{ fileName: string; reason: string }>;
  }> {
    const removed: string[] = [];
    const disabled: string[] = [];
    const failed: Array<{ fileName: string; reason: string }> = [];

    for (const fileName of fileNames) {
      try {
        const res = await nodeBridgeManager.callRpc(nodeId, 'plugin.uninstall', { fileName });
        if (res.ok) {
          removed.push(fileName);
          continue;
        }
        throw new Error(res.message || 'Uninstall RPC returned failure');
      } catch (uninstallErr) {
        try {
          const toggleRes = await nodeBridgeManager.callRpc(nodeId, 'plugin.toggle', {
            fileName,
            enabled: false,
          });
          if (toggleRes.ok) {
            disabled.push(fileName);
            continue;
          }
          throw new Error(toggleRes.message || 'Toggle fallback failed');
        } catch {
          const reason =
            uninstallErr instanceof Error ? uninstallErr.message : 'Unable to remove old JAR';
          failed.push({ fileName, reason });
          if (!reason.includes('Unsupported node bridge action')) {
            const warnEvt = engine.addEvent(
              'plugin',
              'warning',
              `Could not remove superseded plugin file ${fileName} on ${nodeName} (${reason}). Delete or disable it in plugins/ before restarting.`
            );
            broadcast({ type: 'event:new', payload: warnEvt });
            const latestLog = engine.getLatestLog();
            if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
          }
        }
      }
    }

    return { removed, disabled, failed };
  }

  async function reconcileStagedNodePluginsWithBridge(
    nodeId: string,
    remotePlugins: BridgeRemotePlugin[],
    options?: { force?: boolean }
  ): Promise<void> {
    if (!nodeBridgeManager.isConnected(nodeId) || reconcilingNodePlugins.has(nodeId)) return;
    const backend = engine.getBackendById(nodeId);
    if (!backend) return;

    reconcilingNodePlugins.add(nodeId);
    try {
      const stagedPlugins = engine.getNodePlugins(nodeId);
      if (stagedPlugins.length === 0) return;

      let mismatchSet = reconciledNodeMismatchKeys.get(nodeId);
      if (!mismatchSet) {
        mismatchSet = new Set<string>();
        reconciledNodeMismatchKeys.set(nodeId, mismatchSet);
      }

      let updatedManifestList: InstalledPlugin[] | null = null;
      const scope = { nodeId };

      for (const plugin of stagedPlugins) {
        const matched = findMatchingRemotePlugin(plugin, remotePlugins);

        if (!plugin.enabled) {
          if (matched?.fileName) {
            const key = `disable:${plugin.slug}:${matched.fileName}`;
            if (options?.force || !mismatchSet.has(key)) {
              mismatchSet.add(key);
              await nodeBridgeManager
                .callRpc(nodeId, 'plugin.toggle', { fileName: matched.fileName, enabled: false })
                .catch(() => undefined);
            }
          } else if (plugin.pendingAction === 'disable') {
            updatedManifestList = await setPluginPendingAction(
              plugin.slug,
              null,
              null,
              scope
            ).catch(() => updatedManifestList);
          }
          continue;
        }

        const exactFileMatch = hasExactRemoteFileMatch(plugin, matched);
        const remoteFileDiffers = Boolean(
          matched?.fileName && !exactFileMatch
        );
        const unexpectedVersionMismatch = Boolean(
          matched &&
            !exactFileMatch &&
            !plugin.pendingAction &&
            matched.version &&
            !pluginVersionsMatch(plugin.installedVersion, matched.version)
        );
        const missingFromServer = !matched;

        if (!remoteFileDiffers && !unexpectedVersionMismatch && !missingFromServer) {
          if (plugin.pendingAction) {
            updatedManifestList = await setPluginPendingAction(
              plugin.slug,
              null,
              null,
              scope
            ).catch(() => updatedManifestList);
          }
          continue;
        }

        const key = `sync:${plugin.slug}:${plugin.installedVersion}:${plugin.fileName}:${matched?.fileName || 'none'}:${matched?.version || 'none'}`;
        if (!options?.force && mismatchSet.has(key)) {
          continue;
        }
        mismatchSet.add(key);

        const binary = await readPluginBinaryForBridge(plugin, scope).catch(() => null);
        if (binary) {
          const installRes = await nodeBridgeManager
            .callRpc(nodeId, 'plugin.install', binary, 60_000)
            .catch(() => ({ ok: false, message: undefined }));
          if (installRes.ok) {
            if (!plugin.pendingAction) {
              updatedManifestList = await setPluginPendingAction(
                plugin.slug,
                matched ? 'update' : 'install',
                matched?.version && matched.version !== 'unknown' ? matched.version : null,
                scope
              ).catch(() => updatedManifestList);
            }
          } else if (
            typeof installRes.message === 'string' &&
            installRes.message.includes('Unsupported node bridge action')
          ) {
            break;
          }
        }

        if (remoteFileDiffers && matched?.fileName) {
          const cleanup = await removeRemoteNodePluginFiles(nodeId, backend.name, [
            matched.fileName,
          ]);
          if (cleanup.removed.length > 0 || cleanup.disabled.length > 0) {
            const evt = engine.addEvent(
              'plugin',
              'info',
              `Cleaned up superseded ${plugin.name} JAR (${matched.fileName}) on ${backend.name} so ${plugin.fileName} loads on restart`
            );
            broadcast({ type: 'event:new', payload: evt });
            const latestLog = engine.getLatestLog();
            if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
          }
        }
      }

      if (updatedManifestList) {
        const delta = engine.setNodePlugins(nodeId, updatedManifestList);
        if (delta) {
          broadcast({ type: 'node:plugins:delta', payload: { nodeId, delta } });
        }
      }
    } finally {
      reconcilingNodePlugins.delete(nodeId);
    }
  }

  nodeBridgeManager.attachWebSocketServer(wssNodeBridge, {
    resolveNodeByToken: (candidateToken) => {
      if (!persistedConfig?.backends?.length) return null;
      for (const b of persistedConfig.backends) {
        if (b.bridgeToken && BackendNodeBridgeManager.verifyToken(candidateToken, b.bridgeToken)) {
          return { id: b.id, name: b.name };
        }
      }
      return null;
    },
    onConnectionChanged: (nodeId) => {
      const backend = persistedConfig?.backends.find((b) => b.id === nodeId);
      const status = nodeBridgeManager.getStatusSnapshot(
        nodeId,
        maskBridgeToken(backend?.bridgeToken),
        latestNodeBridgeVersion
      );
      if (!status.connected) {
        nodeRestartedSinceLastCheck.add(nodeId);
        reconciledNodeMismatchKeys.delete(nodeId);
      }
      const { messages } = engine.setNodeBridgeStatus(nodeId, status);
      broadcastAll(messages);
      emailAlertService.observeBridgeStatus(
        nodeId,
        backend?.name || nodeId,
        status.connected,
        status.connected
          ? `vortexmc-server v${status.pluginVersion || 'unknown'} connected`
          : 'vortexmc-server disconnected'
      );
      if (status.connected && status.updateAvailable && status.latestPluginVersion) {
        emailAlertService.notifyUpdateAvailable({
          dedupeKey: `bridge:node:${nodeId}`,
          targetId: nodeId,
          itemName: 'vortexmc-server',
          currentVersion: status.pluginVersion || 'Unknown',
          latestVersion: status.latestPluginVersion,
          scopeLabel: backend?.name || nodeId,
        });
      }

      if (status.connected) {
        const prevConnectedAt = lastNodeConnectedAt.get(nodeId) ?? null;
        const isNewNodeSession =
          status.connectedAt !== null &&
          prevConnectedAt !== null &&
          status.connectedAt !== prevConnectedAt;
        if (status.connectedAt !== null) {
          lastNodeConnectedAt.set(nodeId, status.connectedAt);
        }
        if (nodeRestartedSinceLastCheck.has(nodeId) || isNewNodeSession) {
          nodeRestartedSinceLastCheck.delete(nodeId);
          reconciledNodeMismatchKeys.delete(nodeId);
          const clearedRemovals = engine.clearPendingNodePluginRemovals(nodeId);
          if (clearedRemovals.changed) {
            broadcast({
              type: 'node:pendingPluginRemovals:updated',
              payload: { nodeId, removals: clearedRemovals.removals },
            });
          }
          void clearAllPendingPluginActions({ nodeId })
            .then(({ changed, plugins }) => {
              if (changed) {
                const delta = engine.setNodePlugins(nodeId, plugins);
                if (delta) {
                  broadcast({ type: 'node:plugins:delta', payload: { nodeId, delta } });
                }
              }
            })
            .catch(() => undefined)
            .finally(() => {
              void reconcileStagedNodePluginsWithBridge(
                nodeId,
                status.remotePlugins ?? []
              ).catch(() => undefined);
            });
        } else {
          void reconcileStagedNodePluginsWithBridge(
            nodeId,
            status.remotePlugins ?? []
          ).catch(() => undefined);
        }
      }
    },
    onHeartbeat: (nodeId, memory) => {
      if (memory) {
        recordMemorySamplePoint(nodeId, 'minecraft', memory);
      }
      const backend = persistedConfig?.backends.find((b) => b.id === nodeId);
      const status = nodeBridgeManager.getStatusSnapshot(
        nodeId,
        maskBridgeToken(backend?.bridgeToken),
        latestNodeBridgeVersion
      );
      const { messages } = engine.setNodeBridgeStatus(nodeId, status);
      broadcastAll(messages);
      if (status.connected) {
        void reconcileStagedNodePluginsWithBridge(
          nodeId,
          status.remotePlugins ?? []
        ).catch(() => undefined);
      }
    },
    onPlayersUpdate: (nodeId, players) => {
      const messages = engine.applyNodeBridgePlayers(nodeId, players);
      broadcastAll(messages);
      if (!bridgeManager.isConnected()) {
        const backend = persistedConfig?.backends.find((b) => b.id === nodeId);
        emailAlertService.observeBridgePlayers(
          engine.getState().players,
          backend?.name || 'Minecraft Server'
        );
      }
    },
    onLog: (nodeId, log) => {
      const entry = engine.addNodeLog(
        nodeId,
        log.level,
        log.source,
        log.message,
        log.timestamp
      );
      broadcast({ type: 'node:log:new', payload: { nodeId, entry } });
    },
  });

  const hasAuthenticatedClients = (excluding?: WebSocket): boolean => {
    for (const client of wss.clients) {
      const sock = client as HeartbeatSocket;
      if (
        sock !== excluding &&
        sock.authenticated &&
        (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)
      ) {
        return true;
      }
    }
    return false;
  };

  // Rate-limited recursive scheduler pushing real TCP SLP telemetry deltas;
  // pauses automatically when no authenticated dashboard clients are connected.
  let lastPruneAt = Date.now();
  const telemetryScheduler = new RateLimitedTelemetryScheduler({
    intervalMs: engine.getProbeIntervalMs(),
    minIntervalMs: 5_000,
    onTick: async () => {
      if (!engine.isConfigured()) return;
      const prevVersion = engine.getCurrentVersion();
      const tick = await engine.tick();

      if (tick.latencySamples.length > 0 && getStorageConfig().sqliteEnabled) {
        try {
          statsDb.recordLatencyBatch(tick.latencySamples);
        } catch (err) {
          console.error('SQLite latency record error:', err);
        }
      }

      // Evaluate server status & latency alert rules
      const currentState = engine.getState();
      if (currentState.proxyConfigured) {
        const proxyLabel = currentState.config.name || 'Velocity Proxy';
        emailAlertService.observeServerStatus('__proxy__', proxyLabel, currentState.status, {
          host: currentState.config.host,
          port: currentState.config.port,
          error: currentState.lastProbeError,
        });
        emailAlertService.observeLatency(
          '__proxy__',
          proxyLabel,
          currentState.metrics.avgLatencyMs,
          currentState.status === 'online'
        );
      }
      for (const backend of currentState.backends) {
        emailAlertService.observeServerStatus(backend.id, backend.name, backend.status, {
          host: backend.host,
          port: backend.port,
          error: backend.lastError,
        });
        emailAlertService.observeLatency(
          backend.id,
          backend.name,
          backend.latencyMs,
          backend.status === 'online' || backend.status === 'degraded'
        );
      }

      const now = Date.now();
      if (now - lastPruneAt >= 10 * 60_000) {
        lastPruneAt = now;
        pruneStatsIfEnabled();
        pruneLogsIfEnabled();
      }

      if (hasAuthenticatedClients()) {
        broadcast({
          type: 'telemetry:tick',
          payload: tick.tickDelta,
        });
        if (tick.newEvent) {
          broadcast({ type: 'event:new', payload: tick.newEvent });
        }
        if (tick.newLog) {
          broadcast({ type: 'log:new', payload: tick.newLog });
        }
      }
      const nextVersion = engine.getCurrentVersion();
      if (nextVersion && nextVersion !== prevVersion) {
        checkVelocityVersion(nextVersion)
          .then((velStatus) => {
            engine.setVelocityUpdate(velStatus);
            broadcast({ type: 'velocityUpdate:updated', payload: velStatus });
          })
          .catch(() => undefined);
      }
    },
    onError: (err) => {
      console.error('Telemetry tick error:', err);
    },
  });

  telemetryScheduler.start({ paused: true });

  const runBackgroundUpdateChecks = () => {
    const velocityPromise = engine.isProxyConfigured()
      ? checkVelocityVersion(engine.getCurrentVersion())
      : Promise.resolve(null);
    const nodeIdsWithPlugins = Object.keys(engine.getState().nodePlugins);
    Promise.all([
      velocityPromise,
      checkAllPluginUpdates().catch(() => initialPlugins),
      Promise.all(
        nodeIdsWithPlugins.map(async (nodeId) => {
          const updated = await checkAllPluginUpdates({ platform: 'PAPER', nodeId }).catch(
            () => null
          );
          return { nodeId, updated };
        })
      ),
    ])
      .then(([velStatus, updatedPlugins, nodeUpdateResults]) => {
        if (velStatus) {
          engine.setVelocityUpdate(velStatus);
          broadcast({ type: 'velocityUpdate:updated', payload: velStatus });
          if (velStatus.outdated && velStatus.latestVersion) {
            emailAlertService.notifyUpdateAvailable({
              dedupeKey: 'velocity:proxy',
              targetId: '__proxy__',
              itemName: 'Velocity Proxy',
              currentVersion: velStatus.currentVersion || engine.getCurrentVersion() || 'Unknown',
              latestVersion: velStatus.latestVersion,
              scopeLabel: engine.getProxyName() || 'Velocity Proxy',
            });
          }
        }
        const pluginsDelta = engine.setPlugins(updatedPlugins);
        if (pluginsDelta) {
          broadcast({ type: 'plugins:delta', payload: pluginsDelta });
        }
        for (const p of updatedPlugins) {
          if (p.updateAvailable && p.latestVersion) {
            emailAlertService.notifyUpdateAvailable({
              dedupeKey: `plugin:proxy:${p.slug.toLowerCase()}`,
              targetId: '__proxy__',
              itemName: p.name,
              currentVersion: p.installedVersion,
              latestVersion: p.latestVersion,
              scopeLabel: engine.getProxyName() || 'Velocity Proxy',
            });
          }
        }
        for (const { nodeId, updated } of nodeUpdateResults) {
          if (!updated) continue;
          const delta = engine.setNodePlugins(nodeId, updated);
          if (delta) {
            broadcast({ type: 'node:plugins:delta', payload: { nodeId, delta } });
          }
          const backendName = engine.getBackendById(nodeId)?.name || nodeId;
          for (const p of updated) {
            if (p.updateAvailable && p.latestVersion) {
              emailAlertService.notifyUpdateAvailable({
                dedupeKey: `plugin:${nodeId}:${p.slug.toLowerCase()}`,
                targetId: nodeId,
                itemName: p.name,
                currentVersion: p.installedVersion,
                latestVersion: p.latestVersion,
                scopeLabel: backendName,
              });
            }
          }
        }
      })
      .catch(() => undefined);
  };

  if (persistedConfig) {
    runBackgroundUpdateChecks();
  }

  const isHttpsRequest = (req: http.IncomingMessage): boolean => {
    const forwardedProto = req.headers['x-forwarded-proto'];
    const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
    if (rawProto) {
      return rawProto.split(',')[0].trim().toLowerCase() === 'https';
    }
    return Boolean((req as express.Request).secure);
  };

  const isSameOriginRequest = (req: http.IncomingMessage): boolean => {
    const originHeader = req.headers.origin;
    if (!originHeader || typeof originHeader !== 'string') return false;
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      const forwardedHost = req.headers['x-forwarded-host'];
      const rawHost = Array.isArray(forwardedHost)
        ? forwardedHost[0]
        : forwardedHost || req.headers.host;
      if (!rawHost || typeof rawHost !== 'string') return false;
      const expectedHost = rawHost.split(',')[0].trim().toLowerCase();
      return originHost === expectedHost;
    } catch {
      return false;
    }
  };

  const setSessionCookie = (req: express.Request, res: express.Response, token: string): void => {
    const attrs = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${SESSION_TTL_SECONDS}`,
      'HttpOnly',
      ...(isHttpsRequest(req) ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
    ];
    res.setHeader('Set-Cookie', attrs.join('; '));
  };

  const clearSessionCookie = (req: express.Request, res: express.Response): void => {
    const attrs = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'Max-Age=0',
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
      'HttpOnly',
      ...(isHttpsRequest(req) ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
    ];
    res.setHeader('Set-Cookie', attrs.join('; '));
  };

  wss.on('connection', (ws: HeartbeatSocket, request: http.IncomingMessage) => {
    ws.isAlive = true;
    ws.authenticated = false;

    const cookieToken = extractCookieValue(request.headers.cookie, SESSION_COOKIE_NAME);
    const cookieOriginValid = !request.headers.origin || isSameOriginRequest(request);
    if (cookieToken && cookieOriginValid && persistedConfig) {
      const session = verifySessionToken(cookieToken);
      if (session && session.username === persistedConfig.auth.username) {
        const wasIdle = !hasAuthenticatedClients(ws);
        ws.authenticated = true;
        engine.setNodeBridgeMeta(resolveNodeBridgeUrl(request), hasPrebuiltNodeJar);
        ws.send(JSON.stringify({ type: 'auth:ok', username: session.username } satisfies WsServerMessage));
        ws.send(JSON.stringify({ type: 'state:init', payload: engine.getState() } satisfies WsServerMessage));
        if (wasIdle && engine.isConfigured() && engine.getStatus() !== 'paused') {
          void telemetryScheduler.resume(true);
        }
      }
    }

    if (!ws.authenticated) {
      ws.authTimer = setTimeout(() => {
        ws.authTimer = null;
        if (!ws.authenticated) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Authentication timeout' }));
          ws.close(4001, 'Unauthorized');
        }
      }, 5_000);
    }

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data) => {
      if (ws.authenticated) return;
      try {
        const msg = JSON.parse(data.toString('utf8')) as Partial<WsClientMessage>;
        if (msg?.type !== 'auth' || typeof msg.token !== 'string') {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Authentication required' }));
          ws.close(4001, 'Unauthorized');
          return;
        }
        const session = verifySessionToken(msg.token);
        if (!session || !persistedConfig || session.username !== persistedConfig.auth.username) {
          ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid or expired session' }));
          ws.close(4001, 'Unauthorized');
          return;
        }

        const wasIdle = !hasAuthenticatedClients(ws);
        ws.authenticated = true;
        if (ws.authTimer) {
          clearTimeout(ws.authTimer);
          ws.authTimer = null;
        }

        ws.send(JSON.stringify({ type: 'auth:ok', username: session.username } satisfies WsServerMessage));
        ws.send(JSON.stringify({ type: 'state:init', payload: engine.getState() } satisfies WsServerMessage));

        if (wasIdle && engine.isConfigured() && engine.getStatus() !== 'paused') {
          void telemetryScheduler.resume(true);
        }
      } catch {
        ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid auth payload' }));
        ws.close(4001, 'Unauthorized');
      }
    });

    ws.on('close', () => {
      if (ws.authTimer) {
        clearTimeout(ws.authTimer);
        ws.authTimer = null;
      }
      if (!hasAuthenticatedClients(ws)) {
        telemetryScheduler.pause();
      }
    });
  });

  // Reap stale/half-open WebSocket connections via recursive 30s timeout
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let heartbeatStopped = false;
  const scheduleHeartbeat = () => {
    if (heartbeatStopped) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (heartbeatStopped) return;
      for (const client of wss.clients) {
        const sock = client as HeartbeatSocket;
        if (sock.isAlive === false) {
          sock.terminate();
          continue;
        }
        sock.isAlive = false;
        if (sock.readyState === WebSocket.OPEN) {
          sock.ping();
        }
      }
      if (!hasAuthenticatedClients()) {
        telemetryScheduler.pause();
      }
      scheduleHeartbeat();
    }, 30_000);
  };
  scheduleHeartbeat();

  wss.on('close', () => {
    heartbeatStopped = true;
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  });

  const getAuthContext = (
    req: express.Request
  ): { username: string; viaCookie: boolean } | null => {
    if (!persistedConfig) return null;
    const bearerToken = extractBearerToken(req.headers.authorization);
    if (bearerToken) {
      const session = verifySessionToken(bearerToken);
      if (session && session.username === persistedConfig.auth.username) {
        return { username: session.username, viaCookie: false };
      }
      return null;
    }

    const cookieToken = extractCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    if (!cookieToken) return null;
    const session = verifySessionToken(cookieToken);
    if (!session || session.username !== persistedConfig.auth.username) {
      return null;
    }
    return { username: session.username, viaCookie: true };
  };

  const requireAuth: express.RequestHandler = (req, res, next) => {
    if (!persistedConfig) {
      res.status(409).json({ error: 'Initial setup required' });
      return;
    }
    const auth = getAuthContext(req);
    if (!auth) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (auth.viaCookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
      const hasCustomHeader = req.headers['x-requested-with'] === 'VortexMC';
      if (!hasCustomHeader && !isSameOriginRequest(req)) {
        res.status(403).json({ error: 'Cross-site request validation failed' });
        return;
      }
    }
    res.locals.authUser = auth.username;
    next();
  };

  // Public health & auth/setup inspection
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version: appVersion });
  });

  app.get('/api/auth/status', (req, res) => {
    const configured = Boolean(persistedConfig);
    const auth = configured ? getAuthContext(req) : null;
    const payload: AuthStatusResponse = {
      configured,
      authenticated: Boolean(auth),
      username: auth ? auth.username : null,
      appVersion,
    };
    res.json(payload);
  });

  // First-run setup routes (locked once initial setup completes)
  app.post('/api/setup/test-connection', async (req, res) => {
    if (persistedConfig) {
      res.status(409).json({ error: 'Initial setup has already been completed' });
      return;
    }
    try {
      const host = String(req.body?.host || '').trim();
      const port = Number(req.body?.port || 25577);
      await validateTargetHost(host, port);
      const probe = await pingMinecraftServer(host, port, 4000);
      const result: SetupTestResult = {
        reachable: probe.online,
        latencyMs: probe.latencyMs,
        version: probe.version,
        protocol: probe.protocol,
        onlinePlayers: probe.onlinePlayers,
        maxPlayers: probe.maxPlayers,
        motd: probe.motd,
        error: probe.error,
      };
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid Velocity target host or port',
      });
    }
  });

  app.post('/api/setup/complete', async (req, res) => {
    if (persistedConfig) {
      res.status(409).json({ error: 'Initial setup has already been completed' });
      return;
    }

    try {
      const username = validateUsername(req.body?.username);
      const password = validatePassword(req.body?.password);
      const passwordHash = await hashPassword(password);

      const newConfig: PersistedAppConfig = {
        auth: {
          username,
          passwordHash,
          createdAt: Date.now(),
        },
        proxy: null,
        backends: [],
        updatedAt: Date.now(),
      };

      persistedConfig = await createInitialConfig(newConfig);
      engine.applyInitialSetup(null, []);
      engine.setBridgeStatus(buildCurrentBridgeStatus(req));
      engine.setNodeBridgeMeta(resolveNodeBridgeUrl(req), hasPrebuiltNodeJar);
      syncAllNodeBridgeStatuses();
      telemetryScheduler.configure({
        intervalMs: 5_000,
        minIntervalMs: 5_000,
      });

      const token = issueSessionToken(username);
      setSessionCookie(req, res, token);
      res.status(201).json({
        ok: true,
        token,
        username,
        state: engine.getState(),
      });
    } catch (err) {
      if (err instanceof SetupAlreadyCompletedError) {
        res.status(409).json({ error: err.message });
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to complete setup',
      });
    }
  });

  // Authenticated connectivity check for adding Velocity proxies or Minecraft servers
  app.post('/api/servers/test-connection', requireAuth, async (req, res) => {
    try {
      const host = String(req.body?.host || '').trim();
      const rawPort = Number(req.body?.port ?? 25577);
      const port = Number.isInteger(rawPort) ? rawPort : 25577;
      await validateTargetHost(host, port);
      const probe = await pingMinecraftServer(host, port, 4000);
      const result: SetupTestResult = {
        reachable: probe.online,
        latencyMs: probe.latencyMs,
        version: probe.version,
        protocol: probe.protocol,
        onlinePlayers: probe.onlinePlayers,
        maxPlayers: probe.maxPlayers,
        motd: probe.motd,
        error: probe.error,
      };
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid server host or port',
      });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    if (!persistedConfig) {
      res.status(409).json({ error: 'Initial setup required' });
      return;
    }

    const clientKey = req.ip || 'unknown';
    if (!checkLoginRateLimit(clientKey)) {
      res.status(429).json({ error: 'Too many login attempts. Please wait a few minutes.' });
      return;
    }

    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username || !password) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    const validPassword = await verifyPassword(password, persistedConfig.auth.passwordHash);
    if (username !== persistedConfig.auth.username || !validPassword) {
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    const token = issueSessionToken(persistedConfig.auth.username);
    setSessionCookie(req, res, token);
    res.json({
      ok: true,
      token,
      username: persistedConfig.auth.username,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Protected state & telemetry endpoints
  app.get('/api/state', requireAuth, (req, res) => {
    engine.setNodeBridgeMeta(resolveNodeBridgeUrl(req), hasPrebuiltNodeJar);
    res.json(engine.getState());
  });

  app.post('/api/proxy/probe', requireAuth, async (_req, res) => {
    try {
      await telemetryScheduler.triggerNow({ allowTargetSwitchBurst: true });
      res.json({ ok: true, state: engine.getState() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Probe execution failed',
      });
    }
  });

  app.post('/api/proxy/monitoring', requireAuth, async (req, res) => {
    const paused = Boolean(req.body?.paused);
    const { messages } = engine.setMonitoringPaused(paused);
    broadcastAll(messages);
    if (paused) {
      telemetryScheduler.pause();
    } else if (hasAuthenticatedClients()) {
      await telemetryScheduler.resume(true);
    }
    res.json({ ok: true, state: engine.getState() });
  });

  app.post('/api/updates/check', requireAuth, async (_req, res) => {
    try {
      const currentVersion = engine.getCurrentVersion();
      const [velStatus, allPlugins] = await Promise.all([
        checkVelocityVersion(currentVersion),
        checkAllPluginUpdates(),
      ]);
      engine.setVelocityUpdate(velStatus);
      const pluginsDelta = engine.setPlugins(allPlugins);

      const outdatedPlugins = allPlugins.filter((p) => p.updateAvailable).length;
      const summary = `${
        !velStatus.currentVersion
          ? 'Latest Velocity build fetched from PaperMC'
          : velStatus.outdated
          ? 'Velocity update available'
          : 'Velocity up to date'
      } · ${outdatedPlugins} plugin update${outdatedPlugins === 1 ? '' : 's'} available`;
      const evt = engine.addEvent(
        'proxy',
        velStatus.outdated || outdatedPlugins > 0 ? 'warning' : 'success',
        summary
      );

      broadcast({ type: 'velocityUpdate:updated', payload: velStatus });
      if (pluginsDelta) broadcast({ type: 'plugins:delta', payload: pluginsDelta });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      res.json({ ok: true, velocityUpdate: velStatus, plugins: allPlugins });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to check updates',
      });
    }
  });

  app.put('/api/proxy/config', requireAuth, async (req, res) => {
    try {
      const { config: updated, targetChanged, messages } = await engine.updateConfig(req.body || {});
      persistedConfig =
        (await updatePersistedProxyAndBackends({ proxy: engine.getPersistedSnapshot().proxy })) ??
        persistedConfig;

      telemetryScheduler.configure({
        intervalMs: updated.probeIntervalMs,
        minIntervalMs: 5_000,
      });

      broadcastAll(messages);
      if (hasAuthenticatedClients()) {
        await telemetryScheduler.resume(targetChanged);
      } else if (targetChanged) {
        await telemetryScheduler.triggerNow({ allowTargetSwitchBurst: true });
      }
      res.json({ ok: true, config: updated, state: engine.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid proxy config' });
    }
  });

  app.delete('/api/proxy/config', requireAuth, async (_req, res) => {
    try {
      if (!engine.isProxyConfigured()) {
        res.status(404).json({ error: 'No Velocity proxy is currently configured' });
        return;
      }

      bridgeManager.disconnectActive('Velocity proxy removed from VortexMC');
      const { messages } = engine.removeProxyConfig();
      persistedConfig =
        (await updatePersistedProxyAndBackends({ proxy: null })) ?? persistedConfig;

      broadcastAll(messages);
      res.json({ ok: true, state: engine.getState() });
    } catch (err) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : 'Failed to remove Velocity proxy' });
    }
  });

  app.get('/api/config/backup', requireAuth, (_req, res) => {
    if (!persistedConfig) {
      res.status(409).json({ error: 'Initial setup required' });
      return;
    }
    const backup = buildConfigBackup(persistedConfig);
    const dateSlug = new Date(backup.exportedAt).toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="vortexmc-backup-${dateSlug}.json"`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.send(JSON.stringify(backup, null, 2));
  });

  app.post('/api/config/restore', requireAuth, async (req, res) => {
    try {
      const normalized = await validateAndNormalizeBackup(req.body, validateTargetHost);
      const updatedConfig = await updatePersistedProxyAndBackends({
        proxy: normalized.proxy,
        backends: normalized.backends,
      });
      if (!updatedConfig) {
        res.status(409).json({ error: 'Initial setup required' });
        return;
      }
      persistedConfig = updatedConfig;

      const { messages } = engine.applyRestoredConfig(normalized);
      syncAllNodeBridgeStatuses();
      telemetryScheduler.configure({
        intervalMs: normalized.proxy?.probeIntervalMs ?? 5_000,
        minIntervalMs: 5_000,
      });

      broadcastAll(messages);
      if (normalized.proxy || normalized.backends.length > 0) {
        if (hasAuthenticatedClients()) {
          await telemetryScheduler.resume(true);
        } else {
          await telemetryScheduler.triggerNow({ allowTargetSwitchBurst: true });
        }
      }

      res.json({
        ok: true,
        state: engine.getState(),
        restoredBackends: normalized.backends.length,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid configuration backup file',
      });
    }
  });

  // SQLite latency & statistics storage endpoints
  app.get('/api/stats/storage', requireAuth, (_req, res) => {
    try {
      const cfg = getStorageConfig();
      res.json(statsDb.getStorageStats(cfg));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to inspect SQLite statistics database',
      });
    }
  });

  app.put('/api/stats/storage', requireAuth, async (req, res) => {
    try {
      const rawEnabled = req.body?.sqliteEnabled;
      const rawRetention = req.body?.retentionHours;
      const patch: { sqliteEnabled?: boolean; retentionHours?: number } = {};

      if (rawEnabled !== undefined) {
        if (typeof rawEnabled !== 'boolean') {
          res.status(400).json({ error: 'sqliteEnabled must be a boolean' });
          return;
        }
        patch.sqliteEnabled = rawEnabled;
      }

      if (rawRetention !== undefined) {
        const parsed = Number(rawRetention);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 720) {
          res.status(400).json({ error: 'retentionHours must be between 1 and 720 hours' });
          return;
        }
        patch.retentionHours = Math.trunc(parsed);
      }

      const updated = await updateTelemetryStorageConfig(patch);
      if (!updated) {
        res.status(409).json({ error: 'Initial setup required' });
        return;
      }
      persistedConfig = updated;
      const nextCfg = normalizeTelemetryStorage(updated.telemetryStorage);
      engine.setTelemetryStorageConfig(nextCfg);

      if (nextCfg.sqliteEnabled) {
        pruneStatsIfEnabled();
      }

      const evt = engine.addEvent(
        'proxy',
        'info',
        nextCfg.sqliteEnabled
          ? `SQLite telemetry storage enabled (${nextCfg.retentionHours}h retention)`
          : 'SQLite telemetry storage paused — using live 1-minute in-memory buffer only'
      );
      broadcast({ type: 'state:init', payload: engine.getState() });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      res.json({
        ok: true,
        telemetryStorage: nextCfg,
        stats: statsDb.getStorageStats(nextCfg),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update SQLite storage settings',
      });
    }
  });

  app.get('/api/stats/latency', requireAuth, (req, res) => {
    try {
      const rawServerId = typeof req.query.serverId === 'string' ? req.query.serverId.trim() : 'all';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(rawServerId)) {
        res.status(400).json({ error: 'Invalid serverId parameter' });
        return;
      }

      if (
        rawServerId !== 'all' &&
        rawServerId !== '__proxy__' &&
        !engine.hasBackend(rawServerId)
      ) {
        res.status(404).json({ error: 'Server not found' });
        return;
      }

      const rawRange = Number(req.query.rangeMinutes ?? 60);
      const rangeMinutes = Number.isFinite(rawRange)
        ? Math.min(Math.max(Math.trunc(rawRange), 1), 10_080)
        : 60;

      const cfg = getStorageConfig();
      if (!cfg.sqliteEnabled) {
        const sinceTs = Date.now() - rangeMinutes * 60_000;
        const points =
          rawServerId === 'all' || rawServerId === '__proxy__'
            ? engine.getLatencyHistory().filter((p) => p.timestamp >= sinceTs)
            : [];
        const avgMs =
          points.length > 0
            ? Math.round((points.reduce((sum, p) => sum + p.avgMs, 0) / points.length) * 10) / 10
            : 0;
        const minMs = points.length > 0 ? Math.min(...points.map((p) => p.avgMs)) : 0;
        const maxMs = points.length > 0 ? Math.max(...points.map((p) => p.avgMs)) : 0;
        const sorted = [...points].map((p) => p.avgMs).sort((a, b) => a - b);
        const p95Ms =
          sorted.length > 0 ? sorted[Math.floor((sorted.length - 1) * 0.95)] : 0;

        res.json({
          serverId: rawServerId,
          rangeMinutes,
          points,
          summary: {
            avgMs,
            minMs,
            maxMs,
            p95Ms,
            sampleCount: points.length,
          },
        });
        return;
      }

      const result = statsDb.queryLatencySeries({
        serverId: rawServerId,
        rangeMinutes,
        maxPoints: 120,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to query latency history',
      });
    }
  });

  app.get('/api/stats/memory', requireAuth, (req, res) => {
    try {
      const rawServerId =
        typeof req.query.serverId === 'string' && req.query.serverId.trim()
          ? req.query.serverId.trim()
          : '';
      if (!rawServerId || !/^[a-zA-Z0-9_-]{1,64}$/.test(rawServerId)) {
        res.status(400).json({ error: 'Invalid serverId parameter' });
        return;
      }

      const rawRange = Number(req.query.rangeMinutes ?? 15);
      const rangeMinutes = Number.isFinite(rawRange)
        ? Math.min(Math.max(Math.trunc(rawRange), 1), 10_080)
        : 15;

      const storageCfg = getStorageConfig();
      if (!storageCfg.sqliteEnabled) {
        const sinceTs = Date.now() - rangeMinutes * 60_000;
        const points = (liveMemoryBuffers.get(rawServerId) ?? []).filter(
          (p) => p.timestamp >= sinceTs
        );
        const avgUsedMb =
          points.length > 0
            ? Math.round((points.reduce((sum, p) => sum + p.usedMb, 0) / points.length) * 10) / 10
            : 0;
        const minUsedMb = points.length > 0 ? Math.min(...points.map((p) => p.usedMb)) : 0;
        const peakUsedMb = points.length > 0 ? Math.max(...points.map((p) => p.usedMb)) : 0;
        const maxMb = points.length > 0 ? Math.max(...points.map((p) => p.maxMb)) : 0;
        const avgPercent =
          maxMb > 0 ? Math.min(100, Math.round((avgUsedMb / maxMb) * 1000) / 10) : 0;

        res.json({
          serverId: rawServerId,
          rangeMinutes,
          points,
          summary: {
            avgUsedMb,
            minUsedMb,
            peakUsedMb,
            maxMb,
            avgPercent,
            sampleCount: points.length,
          },
        });
        return;
      }

      const result = statsDb.queryMemorySeries({
        serverId: rawServerId,
        rangeMinutes,
        maxPoints: 120,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to query memory history',
      });
    }
  });

  app.delete('/api/stats/latency', requireAuth, (req, res) => {
    try {
      const rawServerId =
        typeof req.query.serverId === 'string' && req.query.serverId.trim()
          ? req.query.serverId.trim()
          : 'all';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(rawServerId)) {
        res.status(400).json({ error: 'Invalid serverId parameter' });
        return;
      }

      const deleted = statsDb.clearLatencyHistory(rawServerId);
      if (rawServerId === 'all' || rawServerId === '__proxy__') {
        engine.hydrateLatencyHistory([]);
        broadcast({ type: 'state:init', payload: engine.getState() });
      }
      const evt = engine.addEvent(
        'proxy',
        'warning',
        rawServerId === 'all'
          ? `Cleared all stored SQLite latency history (${deleted} sample${deleted === 1 ? '' : 's'})`
          : `Cleared SQLite latency history for "${rawServerId}" (${deleted} sample${deleted === 1 ? '' : 's'})`
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      res.json({
        ok: true,
        deleted,
        stats: statsDb.getStorageStats(getStorageConfig()),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to clear SQLite latency history',
      });
    }
  });

  // SQLite console log history & retention settings endpoints
  app.get('/api/stats/logs/storage', requireAuth, (_req, res) => {
    try {
      flushPendingLogs();
      res.json(statsDb.getLogStorageStats(getLogStorageConfig()));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to inspect SQLite log storage',
      });
    }
  });

  app.put('/api/stats/logs/storage', requireAuth, async (req, res) => {
    try {
      flushPendingLogs();
      const patch: Partial<{
        enabled: boolean;
        mode: 'size' | 'age' | 'count';
        maxSizeMb: number;
        maxAgeHours: number;
        maxEntries: number;
      }> = {};

      if (req.body?.enabled !== undefined) {
        if (typeof req.body.enabled !== 'boolean') {
          res.status(400).json({ error: 'enabled must be a boolean' });
          return;
        }
        patch.enabled = req.body.enabled;
      }

      if (req.body?.mode !== undefined) {
        if (!['size', 'age', 'count'].includes(req.body.mode)) {
          res.status(400).json({ error: 'mode must be "size", "age", or "count"' });
          return;
        }
        patch.mode = req.body.mode;
      }

      if (req.body?.maxSizeMb !== undefined) {
        const parsed = Number(req.body.maxSizeMb);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1024) {
          res.status(400).json({ error: 'maxSizeMb must be between 1 and 1024 MB' });
          return;
        }
        patch.maxSizeMb = Math.trunc(parsed);
      }

      if (req.body?.maxAgeHours !== undefined) {
        const parsed = Number(req.body.maxAgeHours);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 8760) {
          res.status(400).json({ error: 'maxAgeHours must be between 1 and 8760 hours' });
          return;
        }
        patch.maxAgeHours = Math.trunc(parsed);
      }

      if (req.body?.maxEntries !== undefined) {
        const parsed = Number(req.body.maxEntries);
        if (!Number.isFinite(parsed) || parsed < 500 || parsed > 1_000_000) {
          res.status(400).json({ error: 'maxEntries must be between 500 and 1,000,000 entries' });
          return;
        }
        patch.maxEntries = Math.trunc(parsed);
      }

      const updated = await updateLogStorageConfig(patch);
      if (!updated) {
        res.status(409).json({ error: 'Initial setup required' });
        return;
      }
      persistedConfig = updated;
      const nextCfg = normalizeLogStorage(updated.logStorage);
      engine.setLogStorageConfig(nextCfg);

      if (nextCfg.enabled) {
        pruneLogsIfEnabled();
      } else {
        pendingLogInserts = [];
      }

      const policyLabel =
        nextCfg.mode === 'size'
          ? `${nextCfg.maxSizeMb} MB max size`
          : nextCfg.mode === 'age'
          ? `${nextCfg.maxAgeHours}h max age`
          : `${nextCfg.maxEntries.toLocaleString()} max entries`;

      const evt = engine.addEvent(
        'proxy',
        'info',
        nextCfg.enabled
          ? `SQLite console log history enabled (${policyLabel})`
          : 'SQLite console log persistence paused — keeping 250 lines in memory only'
      );
      broadcast({ type: 'state:init', payload: engine.getState() });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      res.json({
        ok: true,
        logStorage: nextCfg,
        stats: statsDb.getLogStorageStats(nextCfg),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update log storage settings',
      });
    }
  });

  app.get('/api/stats/logs', requireAuth, (req, res) => {
    try {
      flushPendingLogs();
      const targetId =
        typeof req.query.targetId === 'string' && req.query.targetId.trim()
          ? req.query.targetId.trim()
          : '__proxy__';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(targetId)) {
        res.status(400).json({ error: 'Invalid targetId parameter' });
        return;
      }
      if (targetId !== '__proxy__' && !engine.hasBackend(targetId)) {
        res.status(404).json({ error: 'Server not found' });
        return;
      }
      const rawLimit = Number(req.query.limit ?? 250);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.trunc(rawLimit), 1), 1000)
        : 250;
      const rawBeforeTs =
        typeof req.query.beforeTs === 'string' && req.query.beforeTs.trim()
          ? Number(req.query.beforeTs)
          : undefined;
      const beforeTs =
        rawBeforeTs !== undefined && Number.isFinite(rawBeforeTs) ? rawBeforeTs : undefined;

      res.json(statsDb.queryLogHistory({ targetId, beforeTs, limit }));
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to query persisted log history',
      });
    }
  });

  app.get('/api/alerts/email/config', requireAuth, (_req, res) => {
    const cfg = persistedConfig?.emailAlerts ?? DEFAULT_EMAIL_ALERT_CONFIG;
    res.json({
      config: toPublicEmailAlertConfig(cfg),
    });
  });

  app.put('/api/alerts/email/config', requireAuth, async (req, res) => {
    try {
      const body = (req.body || {}) as Omit<EmailAlertUpdatePayload, 'recipients'> & {
        recipients?: string | string[];
      };
      const { recipients: rawRecipients, ...restBody } = body;
      const recipientTokens = Array.isArray(rawRecipients)
        ? rawRecipients.map((r) => String(r ?? '').trim()).filter(Boolean)
        : typeof rawRecipients === 'string'
        ? rawRecipients
            .split(/[,;\n]+/)
            .map((r) => r.trim())
            .filter(Boolean)
        : null;

      if (recipientTokens !== null) {
        const invalid = recipientTokens.find((addr) => !isValidEmailAddress(addr));
        if (invalid) {
          res.status(400).json({ error: `Invalid recipient email address: "${invalid}"` });
          return;
        }
      }

      if (restBody.fromEmail !== undefined && String(restBody.fromEmail).trim() !== '') {
        if (!isValidEmailAddress(String(restBody.fromEmail))) {
          res.status(400).json({ error: 'Invalid "From" email address.' });
          return;
        }
      }

      if (restBody.port !== undefined) {
        const portNum = Number(restBody.port);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
          res.status(400).json({ error: 'SMTP port must be an integer between 1 and 65535.' });
          return;
        }
      }

      const patch: EmailAlertUpdatePayload = {
        ...restBody,
        ...(rawRecipients !== undefined ? { recipients: normalizeRecipientList(rawRecipients) } : {}),
      };

      const currentAlerts = normalizeEmailAlertConfig(persistedConfig?.emailAlerts);
      const candidateAlerts = normalizeEmailAlertConfig({
        ...currentAlerts,
        ...patch,
        password: patch.clearPassword
          ? ''
          : typeof patch.password === 'string' && patch.password.length > 0
          ? patch.password
          : currentAlerts.password,
        categories: patch.categories
          ? {
              ...currentAlerts.categories,
              ...patch.categories,
            }
          : currentAlerts.categories,
      });

      if (candidateAlerts.enabled) {
        if (!candidateAlerts.host) {
          res.status(400).json({ error: 'SMTP host is required when email alerts are enabled.' });
          return;
        }
        if (!isValidEmailAddress(candidateAlerts.fromEmail)) {
          res.status(400).json({ error: 'A valid "From" email address is required when alerts are enabled.' });
          return;
        }
        if (candidateAlerts.recipients.length === 0) {
          res.status(400).json({ error: 'Add at least one recipient email address when alerts are enabled.' });
          return;
        }
      }

      const nextPersisted = await updateEmailAlertConfig(patch);
      if (!nextPersisted) {
        res.status(409).json({ error: 'Initial setup has not been completed yet.' });
        return;
      }

      persistedConfig = nextPersisted;
      const savedAlerts = normalizeEmailAlertConfig(nextPersisted.emailAlerts);

      const evt = engine.addEvent(
        'proxy',
        'info',
        savedAlerts.enabled
          ? `Updated SMTP email alert settings (relay: ${savedAlerts.host}:${savedAlerts.port}, ${savedAlerts.recipients.length} recipient${savedAlerts.recipients.length === 1 ? '' : 's'})`
          : 'Disabled SMTP email alerts'
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      res.json({
        ok: true,
        config: toPublicEmailAlertConfig(savedAlerts),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update email alert settings',
      });
    }
  });

  app.post('/api/alerts/email/test', requireAuth, async (req, res) => {
    try {
      const body = (req.body || {}) as Omit<EmailAlertUpdatePayload, 'recipients'> & {
        recipients?: string | string[];
      };
      const { recipients: rawRecipients, ...restBody } = body;
      if (rawRecipients !== undefined) {
        const tokens = Array.isArray(rawRecipients)
          ? rawRecipients.map((r) => String(r ?? '').trim()).filter(Boolean)
          : typeof rawRecipients === 'string'
          ? rawRecipients
              .split(/[,;\n]+/)
              .map((r) => r.trim())
              .filter(Boolean)
          : [];
        const invalid = tokens.find((addr) => !isValidEmailAddress(addr));
        if (invalid) {
          res.status(400).json({ ok: false, message: `Invalid recipient email address: "${invalid}"` });
          return;
        }
      }

      const hasOverride = Object.keys(body).length > 0;
      const result = await emailAlertService.sendTestEmail(
        hasOverride
          ? {
              ...restBody,
              ...(rawRecipients !== undefined
                ? { recipients: normalizeRecipientList(rawRecipients) }
                : {}),
            }
          : undefined
      );

      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        message: err instanceof Error ? err.message : 'Failed to send test email',
      });
    }
  });

  app.get('/api/alerts/email/history', requireAuth, (req, res) => {
    try {
      const rawLimit = Number(req.query.limit ?? EMAIL_HISTORY_MAX_ENTRIES);
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.trunc(rawLimit), 1), EMAIL_HISTORY_MAX_ENTRIES)
        : EMAIL_HISTORY_MAX_ENTRIES;
      res.json({
        entries: statsDb.getEmailAlertHistory(limit),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load email delivery history',
      });
    }
  });

  app.delete('/api/alerts/email/history', requireAuth, (_req, res) => {
    try {
      const deleted = statsDb.clearEmailAlertHistory();
      res.json({ ok: true, deleted });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to clear email delivery history',
      });
    }
  });

  app.delete('/api/stats/logs', requireAuth, (req, res) => {
    try {
      flushPendingLogs();
      const targetId =
        typeof req.query.targetId === 'string' && req.query.targetId.trim()
          ? req.query.targetId.trim()
          : 'all';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(targetId)) {
        res.status(400).json({ error: 'Invalid targetId parameter' });
        return;
      }
      const deleted = statsDb.clearLogHistory(targetId);
      const evt = engine.addEvent(
        'proxy',
        'warning',
        targetId === 'all'
          ? `Cleared all persisted SQLite console logs (${deleted} ${deleted === 1 ? 'entry' : 'entries'})`
          : `Cleared persisted SQLite console logs for "${targetId}" (${deleted} ${deleted === 1 ? 'entry' : 'entries'})`
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      res.json({
        ok: true,
        deleted,
        stats: statsDb.getLogStorageStats(getLogStorageConfig()),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to clear persisted console logs',
      });
    }
  });

  // vortexmc-proxy companion plugin endpoints
  app.get('/api/bridge/status', requireAuth, (req, res) => {
    const status = buildCurrentBridgeStatus(req);
    engine.setBridgeStatus(status);
    res.json(status);
  });

  app.post('/api/bridge/token', requireAuth, (req, res) => {
    if (!persistedConfig?.bridge?.token) {
      res.status(404).json({ error: 'Bridge token is not initialized' });
      return;
    }
    res.json({
      token: persistedConfig.bridge.token,
      bridgeUrl: resolveBridgeUrl(req),
    });
  });

  app.post('/api/bridge/rotate-token', requireAuth, async (req, res) => {
    const updated = await rotateBridgeToken();
    if (!updated) {
      res.status(409).json({ error: 'Initial setup required' });
      return;
    }
    persistedConfig = updated;
    bridgeManager.disconnectActive('Bridge token rotated by administrator');
    const status = buildCurrentBridgeStatus(req);
    const { messages } = engine.setBridgeStatus(status);
    const evt = engine.addEvent('proxy', 'warning', 'Rotated vortexmc-proxy secret token');
    broadcastAll(messages);
    broadcast({ type: 'event:new', payload: evt });
    const latestLog = engine.getLatestLog();
    if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
    res.json({
      ok: true,
      bridge: status,
      token: updated.bridge?.token,
      bridgeUrl: resolveBridgeUrl(req),
    });
  });

  app.get('/api/bridge/plugin/jar', requireAuth, async (_req, res) => {
    if (!hasPrebuiltJar) {
      res.status(404).json({
        error:
          'Prebuilt plugin JAR is not included in dev mode; use Download Maven Kit (.zip) instead.',
      });
      return;
    }
    res.download(PREBUILT_BRIDGE_JAR_PATH, 'vortexmc-proxy.jar');
  });

  app.get('/api/bridge/plugin/config', requireAuth, (req, res) => {
    const token = persistedConfig?.bridge?.token || '';
    const bridgeUrl = resolveBridgeUrl(req);
    const content = [
      '# vortexmc-proxy configuration',
      '# Place inside: plugins/vortexmc-proxy/config.properties',
      `bridge-url=${bridgeUrl}`,
      `bridge-token=${token}`,
      '',
    ].join('\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="config.properties"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(content);
  });

  app.get('/api/bridge/plugin/bundle', requireAuth, async (req, res) => {
    try {
      const token = persistedConfig?.bridge?.token || '';
      const bridgeUrl = resolveBridgeUrl(req);
      const [pomXml, readmeMd, javaSource] = await Promise.all([
        fs.readFile(path.join(BRIDGE_PLUGIN_SRC_DIR, 'pom.xml'), 'utf8').catch(() => null),
        fs.readFile(path.join(BRIDGE_PLUGIN_SRC_DIR, 'README.md'), 'utf8').catch(() => ''),
        fs
          .readFile(
            path.join(
              BRIDGE_PLUGIN_SRC_DIR,
              'src/main/java/dev/vortexmc/bridge/VortexMCBridgePlugin.java'
            ),
            'utf8'
          )
          .catch(() => null),
      ]);

      const configProps = [
        '# vortexmc-proxy configuration',
        '# Copy to plugins/vortexmc-proxy/config.properties on your Velocity host',
        `bridge-url=${bridgeUrl}`,
        `bridge-token=${token}`,
        '',
      ].join('\n');

      const entries: Array<{ name: string; content: string | Buffer }> = [
        ...(pomXml
          ? [{ name: 'vortexmc-proxy/pom.xml', content: stampPomVersion(pomXml, appVersion) }]
          : []),
        ...(readmeMd ? [{ name: 'vortexmc-proxy/README.md', content: readmeMd }] : []),
        ...(javaSource
          ? [
              {
                name: 'vortexmc-proxy/src/main/java/dev/vortexmc/bridge/VortexMCBridgePlugin.java',
                content: stampVelocityPluginJavaVersion(javaSource, appVersion),
              },
            ]
          : []),
        { name: 'vortexmc-proxy/config.properties', content: configProps },
      ];

      if (!pomXml && !hasPrebuiltJar) {
        res.status(500).json({ error: 'vortexmc-proxy source files are missing on the server' });
        return;
      }

      if (hasPrebuiltJar) {
        const jarBuf = await fs.readFile(PREBUILT_BRIDGE_JAR_PATH);
        entries.push({
          name: 'vortexmc-proxy/vortexmc-proxy.jar',
          content: jarBuf,
        });
      }

      const zipBuf = createZipArchive(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="vortexmc-proxy-kit.zip"');
      res.setHeader('Cache-Control', 'no-store');
      res.send(zipBuf);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to package vortexmc-proxy bundle',
      });
    }
  });

  const translateBridgeTomlRpcError = (rawErr: string): string => {
    if (rawErr.includes('Unsupported bridge action')) {
      return `Your Velocity server is running an older vortexmc-proxy plugin JAR. Download the updated plugin JAR / kit (v${latestBridgePluginVersion}+) from your Velocity server details in the Servers tab, replace plugins/vortexmc-proxy.jar on Velocity, and restart Velocity.`;
    }
    return rawErr;
  };

  // Live Proxy Lifecycle & Player Management (via Velocity Bridge)
  app.get('/api/proxy/toml', requireAuth, async (_req, res) => {
    try {
      const result = await bridgeManager.callRpc('config.read', {}, 15_000);
      if (!result.ok || !result.data || typeof result.data.content !== 'string') {
        const rawErr = result.message || 'Unable to read velocity.toml from bridge';
        res.status(400).json({ error: translateBridgeTomlRpcError(rawErr) });
        return;
      }
      res.json({
        content: result.data.content,
        hasBackup: Boolean(result.data.hasBackup),
        backupUpdatedAt:
          typeof result.data.backupUpdatedAt === 'number' ? result.data.backupUpdatedAt : null,
        lastModifiedAt:
          typeof result.data.lastModifiedAt === 'number' ? result.data.lastModifiedAt : null,
        sizeBytes:
          typeof result.data.sizeBytes === 'number'
            ? result.data.sizeBytes
            : Buffer.byteLength(result.data.content, 'utf8'),
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Unable to read velocity.toml',
      });
    }
  });

  app.put('/api/proxy/toml', requireAuth, async (req, res) => {
    try {
      const content = req.body?.content;
      if (typeof content !== 'string' || !content.trim()) {
        res.status(400).json({ error: 'velocity.toml content cannot be empty' });
        return;
      }
      const byteLength = Buffer.byteLength(content, 'utf8');
      if (byteLength > 512 * 1024) {
        res.status(400).json({ error: 'velocity.toml exceeds maximum allowed size (512 KB)' });
        return;
      }

      const parsed = parseVelocityToml(content);
      if (!parsed.ok) {
        const location =
          parsed.line !== undefined
            ? ` (line ${parsed.line}${parsed.column !== undefined ? `, column ${parsed.column}` : ''})`
            : '';
        res.status(400).json({ error: `Invalid TOML syntax${location}: ${parsed.error}` });
        return;
      }

      const result = await bridgeManager.callRpc('config.write', { content }, 20_000);
      const evt = engine.addEvent(
        'proxy',
        result.ok ? 'success' : 'error',
        result.message || 'Updated velocity.toml on Velocity server'
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      if (!result.ok) {
        res.status(400).json({
          error: translateBridgeTomlRpcError(result.message || 'Failed to save velocity.toml'),
          output: result.output,
        });
        return;
      }

      res.json({
        ok: true,
        message: result.message || 'Saved velocity.toml and reloaded Velocity',
        output: result.output,
        content:
          result.data && typeof result.data.content === 'string' ? result.data.content : content,
        hasBackup: result.data ? Boolean(result.data.hasBackup) : true,
        backupUpdatedAt:
          result.data && typeof result.data.backupUpdatedAt === 'number'
            ? result.data.backupUpdatedAt
            : Date.now(),
        lastModifiedAt:
          result.data && typeof result.data.lastModifiedAt === 'number'
            ? result.data.lastModifiedAt
            : Date.now(),
        sizeBytes:
          result.data && typeof result.data.sizeBytes === 'number'
            ? result.data.sizeBytes
            : byteLength,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Failed to update velocity.toml',
      });
    }
  });

  app.post('/api/proxy/toml/restore', requireAuth, async (_req, res) => {
    try {
      const result = await bridgeManager.callRpc('config.restore', {}, 20_000);
      const evt = engine.addEvent(
        'proxy',
        result.ok ? 'warning' : 'error',
        result.message || 'Restored velocity.toml from backup'
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      if (!result.ok || !result.data || typeof result.data.content !== 'string') {
        res.status(400).json({
          error: translateBridgeTomlRpcError(
            result.message || 'Failed to restore velocity.toml backup'
          ),
          output: result.output,
        });
        return;
      }

      res.json({
        ok: true,
        message: result.message || 'Restored velocity.toml from backup and reloaded Velocity',
        output: result.output,
        content: result.data.content,
        hasBackup: Boolean(result.data.hasBackup),
        backupUpdatedAt:
          typeof result.data.backupUpdatedAt === 'number' ? result.data.backupUpdatedAt : null,
        lastModifiedAt:
          typeof result.data.lastModifiedAt === 'number'
            ? result.data.lastModifiedAt
            : Date.now(),
        sizeBytes:
          typeof result.data.sizeBytes === 'number'
            ? result.data.sizeBytes
            : Buffer.byteLength(result.data.content, 'utf8'),
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Failed to restore velocity.toml backup',
      });
    }
  });

  app.post('/api/proxy/reload', requireAuth, async (_req, res) => {
    try {
      const result = await bridgeManager.callRpc('proxy.reload');
      const evt = engine.addEvent(
        'proxy',
        result.ok ? 'success' : 'error',
        result.message || 'Sent reload command to Velocity proxy'
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Failed to reload proxy' });
    }
  });

  app.post('/api/proxy/shutdown', requireAuth, async (req, res) => {
    try {
      const reason =
        typeof req.body?.reason === 'string'
          ? req.body.reason.replace(/[\r\n\0]/g, ' ').trim().slice(0, 200)
          : '';
      await reconcileStagedPluginsWithBridge(engine.getState().bridge.remotePlugins, {
        force: true,
      }).catch(() => undefined);
      const result = await bridgeManager.callRpc('proxy.shutdown', { reason });
      const evt = engine.addEvent(
        'proxy',
        'warning',
        result.message || 'Sent graceful shutdown command to Velocity proxy'
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      res.json(result);
    } catch (err) {
      res.status(409).json({
        error: err instanceof Error ? err.message : 'Failed to shut down Velocity proxy',
      });
    }
  });

  app.post('/api/players/:username/kick', requireAuth, async (req, res) => {
    const username = req.params.username.trim();
    if (!/^[a-zA-Z0-9_]{1,16}$/.test(username)) {
      res.status(400).json({ error: 'Invalid player username' });
      return;
    }
    const reason =
      typeof req.body?.reason === 'string'
        ? req.body.reason.replace(/[\r\n\0]/g, ' ').trim().slice(0, 240)
        : '';
    const uuid = typeof req.body?.uuid === 'string' ? req.body.uuid.trim() : undefined;
    try {
      let result: { ok: boolean; message?: string };
      if (bridgeManager.isConnected()) {
        result = await bridgeManager.callRpc('player.kick', { username, uuid, reason });
      } else {
        const nodeId = engine.getNodeIdForPlayer(username, uuid);
        if (!nodeId || !nodeBridgeManager.isConnected(nodeId)) {
          res.status(409).json({
            error:
              'Connect vortexmc-proxy or install vortexmc-server on the player’s server to kick players.',
          });
          return;
        }
        result = await nodeBridgeManager.callRpc(nodeId, 'player.kick', {
          username,
          uuid,
          reason,
        });
      }
      if (!result.ok) {
        res.status(400).json({ error: result.message || `Unable to kick ${username}` });
        return;
      }
      const evt = engine.addEvent('player', 'warning', result.message || `Kicked ${username}`);
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Bridge unavailable' });
    }
  });

  app.post('/api/players/:username/send', requireAuth, async (req, res) => {
    const username = req.params.username.trim();
    const serverName = typeof req.body?.server === 'string' ? req.body.server.trim() : '';
    const uuid = typeof req.body?.uuid === 'string' ? req.body.uuid.trim() : undefined;
    if (!/^[a-zA-Z0-9_]{1,16}$/.test(username)) {
      res.status(400).json({ error: 'Invalid player username' });
      return;
    }
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(serverName)) {
      res.status(400).json({ error: 'Invalid destination backend server name' });
      return;
    }
    if (!bridgeManager.isConnected()) {
      res.status(409).json({
        error: 'Transferring players between servers requires a connected vortexmc-proxy plugin.',
      });
      return;
    }
    try {
      const result = await bridgeManager.callRpc('player.send', {
        username,
        uuid,
        server: serverName,
      });
      if (!result.ok) {
        res.status(400).json({ error: result.message || `Unable to transfer ${username}` });
        return;
      }
      const evt = engine.addEvent(
        'player',
        'info',
        result.message || `Transferred ${username} to ${serverName}`
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Bridge unavailable' });
    }
  });

  // Backend servers management
  app.post('/api/backends', requireAuth, async (req, res) => {
    try {
      const { node, messages, latencySample } = await engine.addBackendServer({
        name: String(req.body?.name || ''),
        host: String(req.body?.host || ''),
        port: Number(req.body?.port || 25565),
        maxPlayers: Number(req.body?.maxPlayers || 0),
      });
      if (latencySample && getStorageConfig().sqliteEnabled) {
        try {
          statsDb.recordLatencyBatch([latencySample]);
        } catch (err) {
          console.error('SQLite backend add sample error:', err);
        }
      }
      persistedConfig =
        (await updatePersistedProxyAndBackends({
          backends: engine.getPersistedSnapshot().backends,
        })) ?? persistedConfig;

      const savedBackend = persistedConfig?.backends.find((b) => b.id === node.id);
      const initialStatus = nodeBridgeManager.getStatusSnapshot(
        node.id,
        maskBridgeToken(savedBackend?.bridgeToken),
        latestNodeBridgeVersion
      );
      const statusMessages = engine.setNodeBridgeStatus(node.id, initialStatus).messages;

      if (bridgeManager.isConnected()) {
        await bridgeManager
          .callRpc('server.register', {
            name: node.name,
            host: node.host,
            port: node.port,
          })
          .catch(() => undefined);
      }

      broadcastAll([...messages, ...statusMessages]);
      const latestNode = engine.getBackendById(node.id) ?? node;
      res.status(201).json({ ok: true, node: latestNode });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add backend node' });
    }
  });

  app.post('/api/backends/:id/ping', requireAuth, async (req, res) => {
    try {
      const { node, messages, latencySample } = await engine.pingBackendServer(req.params.id);
      if (latencySample && getStorageConfig().sqliteEnabled) {
        try {
          statsDb.recordLatencyBatch([latencySample]);
        } catch (err) {
          console.error('SQLite backend ping sample error:', err);
        }
      }
      broadcastAll(messages);
      res.json({ ok: true, node });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Backend node not found' });
    }
  });

  app.delete('/api/backends/:id', requireAuth, async (req, res) => {
    try {
      const target = engine.getBackendById(req.params.id);
      const { messages } = engine.removeBackendServer(req.params.id);
      nodeBridgeManager.disconnectNode(req.params.id, 'Backend server removed from VortexMC');
      nodeRestartedSinceLastCheck.delete(req.params.id);
      reconciledNodeMismatchKeys.delete(req.params.id);
      await deleteNodePluginsStorage(req.params.id);
      persistedConfig =
        (await updatePersistedProxyAndBackends({
          backends: engine.getPersistedSnapshot().backends,
        })) ?? persistedConfig;

      if (target && bridgeManager.isConnected()) {
        await bridgeManager
          .callRpc('server.unregister', { name: target.name })
          .catch(() => undefined);
      }

      broadcastAll(messages);
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Backend node not found' });
    }
  });

  // vortexmc-server companion plugin pairing, console commands, and log management
  app.post('/api/nodes/:id/bridge/token', requireAuth, (req, res) => {
    const backend = persistedConfig?.backends.find((b) => b.id === req.params.id);
    if (!backend || !backend.bridgeToken) {
      res.status(404).json({ error: 'Backend server or vortexmc-server token not found' });
      return;
    }
    res.json({
      token: backend.bridgeToken,
      nodeBridgeUrl: resolveNodeBridgeUrl(req),
      nodeName: backend.name,
    });
  });

  app.post('/api/nodes/:id/bridge/rotate-token', requireAuth, async (req, res) => {
    const updated = await rotateNodeBridgeToken(req.params.id);
    if (!updated) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    persistedConfig = updated;
    nodeBridgeManager.disconnectNode(req.params.id, 'vortexmc-server token rotated by administrator');
    const saved = updated.backends.find((b) => b.id === req.params.id);
    const status = nodeBridgeManager.getStatusSnapshot(
      req.params.id,
      maskBridgeToken(saved?.bridgeToken),
      latestNodeBridgeVersion
    );
    const { messages } = engine.setNodeBridgeStatus(req.params.id, status);
    const evt = engine.addEvent(
      'node',
      'warning',
      `Rotated vortexmc-server secret token for ${saved?.name || req.params.id}`
    );
    broadcastAll(messages);
    broadcast({ type: 'event:new', payload: evt });
    const latestLog = engine.getLatestLog();
    if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
    res.json({
      ok: true,
      status,
      token: saved?.bridgeToken,
      nodeBridgeUrl: resolveNodeBridgeUrl(req),
    });
  });

  app.get('/api/nodes/:id/bridge/plugin/jar', requireAuth, (req, res) => {
    const backend = persistedConfig?.backends.find((b) => b.id === req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    if (!hasPrebuiltNodeJar) {
      res.status(404).json({
        error:
          'Prebuilt vortexmc-server JAR is not included in dev mode; use Download vortexmc-server Kit (.zip) instead.',
      });
      return;
    }
    res.download(PREBUILT_NODE_BRIDGE_JAR_PATH, 'vortexmc-server.jar');
  });

  app.get('/api/nodes/:id/bridge/plugin/config', requireAuth, (req, res) => {
    const backend = persistedConfig?.backends.find((b) => b.id === req.params.id);
    if (!backend || !backend.bridgeToken) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    const nodeBridgeUrl = resolveNodeBridgeUrl(req);
    const safeUrl = nodeBridgeUrl.replace(/"/g, '');
    const safeToken = backend.bridgeToken.replace(/"/g, '');
    const content = [
      `# vortexmc-server configuration for "${backend.name}"`,
      '# Place inside: plugins/vortexmc-server/config.yml',
      `bridge-url: "${safeUrl}"`,
      `node-token: "${safeToken}"`,
      '',
    ].join('\n');
    res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="config-${backend.id}.yml"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(content);
  });

  app.get('/api/nodes/:id/bridge/plugin/bundle', requireAuth, async (req, res) => {
    const backend = persistedConfig?.backends.find((b) => b.id === req.params.id);
    if (!backend || !backend.bridgeToken) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const nodeBridgeUrl = resolveNodeBridgeUrl(req);
      const safeUrl = nodeBridgeUrl.replace(/"/g, '');
      const safeToken = backend.bridgeToken.replace(/"/g, '');
      const [pomXml, readmeMd, pluginYml, javaSource] = await Promise.all([
        fs.readFile(path.join(NODE_BRIDGE_PLUGIN_SRC_DIR, 'pom.xml'), 'utf8').catch(() => null),
        fs.readFile(path.join(NODE_BRIDGE_PLUGIN_SRC_DIR, 'README.md'), 'utf8').catch(() => ''),
        fs
          .readFile(path.join(NODE_BRIDGE_PLUGIN_SRC_DIR, 'src/main/resources/plugin.yml'), 'utf8')
          .catch(() => null),
        fs
          .readFile(
            path.join(
              NODE_BRIDGE_PLUGIN_SRC_DIR,
              'src/main/java/dev/vortexmc/nodebridge/VortexMCNodeBridgePlugin.java'
            ),
            'utf8'
          )
          .catch(() => null),
      ]);

      const configYml = [
        `# vortexmc-server configuration for "${backend.name}"`,
        '# Copy to plugins/vortexmc-server/config.yml on this backend server',
        `bridge-url: "${safeUrl}"`,
        `node-token: "${safeToken}"`,
        '',
      ].join('\n');

      const entries: Array<{ name: string; content: string | Buffer }> = [
        ...(pomXml
          ? [
              {
                name: 'vortexmc-server/pom.xml',
                content: stampPomVersion(pomXml, appVersion),
              },
            ]
          : []),
        ...(readmeMd ? [{ name: 'vortexmc-server/README.md', content: readmeMd }] : []),
        ...(pluginYml
          ? [
              {
                name: 'vortexmc-server/src/main/resources/plugin.yml',
                content: stampNodePluginYmlVersion(pluginYml, appVersion),
              },
            ]
          : []),
        ...(pomXml
          ? [{ name: 'vortexmc-server/src/main/resources/config.yml', content: configYml }]
          : []),
        ...(javaSource
          ? [
              {
                name: 'vortexmc-server/src/main/java/dev/vortexmc/nodebridge/VortexMCNodeBridgePlugin.java',
                content: javaSource,
              },
            ]
          : []),
        { name: 'vortexmc-server/config.yml', content: configYml },
      ];

      if (!pomXml && !hasPrebuiltNodeJar) {
        res.status(500).json({ error: 'vortexmc-server source files are missing on the server' });
        return;
      }

      if (hasPrebuiltNodeJar) {
        const jarBuf = await fs.readFile(PREBUILT_NODE_BRIDGE_JAR_PATH);
        entries.push({
          name: 'vortexmc-server/vortexmc-server.jar',
          content: jarBuf,
        });
      }

      const zipBuf = createZipArchive(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="vortexmc-server-${backend.id}.zip"`
      );
      res.setHeader('Cache-Control', 'no-store');
      res.send(zipBuf);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to package vortexmc-server bundle',
      });
    }
  });

  app.post('/api/nodes/:id/console/command', requireAuth, async (req, res) => {
    try {
      const command = String(req.body?.command || '');
      const result = await engine.executeNodeCommand(req.params.id, command, (cmd) =>
        nodeBridgeManager.callRpc(req.params.id, 'command.execute', { command: cmd })
      );
      broadcastAll(result.incrementalMessages);
      res.json({ ok: true, logs: result.outputLogs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Backend command execution failed';
      res.status(msg === 'Backend server not found' ? 404 : 400).json({ error: msg });
    }
  });

  app.post('/api/nodes/:id/console/clear', requireAuth, (req, res) => {
    if (!engine.hasBackend(req.params.id)) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    const initialLog = engine.clearNodeLogs(req.params.id);
    broadcast({ type: 'node:logs:cleared', payload: { nodeId: req.params.id, initialLog } });
    res.json({ ok: true });
  });

  const translateNodeConfigRpcError = (rawErr: string, nodeName: string): string => {
    if (rawErr.includes('Unsupported node bridge action')) {
      return `Server "${nodeName}" is running an older vortexmc-server plugin JAR. Download the updated vortexmc-server Kit (v${latestNodeBridgeVersion}+) by clicking ${nodeName} in Servers -> Overview & vortexmc-server, update plugins/vortexmc-server.jar on ${nodeName}, and restart it.`;
    }
    return rawErr;
  };

  const normalizeNodeConfigPayload = (
    specPath: string,
    data: Record<string, unknown>,
    fallbackContent?: string
  ) => {
    const spec = getAllowedNodeConfigSpec(specPath)!;
    const content = typeof data.content === 'string' ? data.content : fallbackContent ?? '';
    return {
      path: typeof data.path === 'string' ? data.path : spec.path,
      label: typeof data.label === 'string' ? data.label : spec.label,
      format: data.format === 'properties' || data.format === 'yaml' ? data.format : spec.format,
      description: typeof data.description === 'string' ? data.description : spec.description,
      content,
      hasBackup: Boolean(data.hasBackup),
      backupUpdatedAt: typeof data.backupUpdatedAt === 'number' ? data.backupUpdatedAt : null,
      lastModifiedAt: typeof data.lastModifiedAt === 'number' ? data.lastModifiedAt : Date.now(),
      sizeBytes:
        typeof data.sizeBytes === 'number' ? data.sizeBytes : Buffer.byteLength(content, 'utf8'),
    };
  };

  app.get('/api/nodes/:id/config/files', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const result = await nodeBridgeManager.callRpc(backend.id, 'config.list', {}, 15_000);
      if (!result.ok || !result.data || !Array.isArray(result.data.files)) {
        const rawErr = result.message || 'Unable to list server configuration files';
        res.status(400).json({ error: translateNodeConfigRpcError(rawErr, backend.name) });
        return;
      }
      const files: ServerConfigFileMeta[] = [];
      for (const item of result.data.files) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const rawPath = typeof record.path === 'string' ? record.path : '';
        const spec = getAllowedNodeConfigSpec(rawPath);
        if (!spec) continue;
        files.push({
          path: spec.path,
          label: typeof record.label === 'string' ? record.label : spec.label,
          format: record.format === 'properties' || record.format === 'yaml' ? record.format : spec.format,
          description:
            typeof record.description === 'string' ? record.description : spec.description,
          sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : 0,
          lastModifiedAt:
            typeof record.lastModifiedAt === 'number' ? record.lastModifiedAt : null,
          hasBackup: Boolean(record.hasBackup),
          backupUpdatedAt:
            typeof record.backupUpdatedAt === 'number' ? record.backupUpdatedAt : null,
        });
      }
      res.json({
        nodeId: backend.id,
        nodeName: backend.name,
        serverSoftware:
          typeof result.data.serverSoftware === 'string'
            ? result.data.serverSoftware
            : backend.nodeBridge?.serverSoftware ?? null,
        files,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Unable to reach vortexmc-server on server',
      });
    }
  });

  app.get('/api/nodes/:id/config', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    const rawFile = typeof req.query.file === 'string' ? req.query.file : 'server.properties';
    const spec = getAllowedNodeConfigSpec(rawFile);
    if (!spec) {
      res.status(400).json({ error: `Unsupported server config file "${rawFile}"` });
      return;
    }
    try {
      const result = await nodeBridgeManager.callRpc(
        backend.id,
        'config.read',
        { path: spec.path },
        15_000
      );
      if (!result.ok || !result.data || typeof result.data.content !== 'string') {
        const rawErr = result.message || `Unable to read ${spec.path} from ${backend.name}`;
        res.status(400).json({ error: translateNodeConfigRpcError(rawErr, backend.name) });
        return;
      }
      res.json(normalizeNodeConfigPayload(spec.path, result.data));
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : `Unable to read ${spec.path}`,
      });
    }
  });

  app.put('/api/nodes/:id/config', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    const rawFile = typeof req.body?.file === 'string' ? req.body.file : '';
    const spec = getAllowedNodeConfigSpec(rawFile);
    if (!spec) {
      res.status(400).json({ error: `Unsupported server config file "${rawFile}"` });
      return;
    }
    const content = req.body?.content;
    if (typeof content !== 'string') {
      res.status(400).json({ error: `${spec.path} content must be a string` });
      return;
    }
    const validation = validateNodeConfigContent(spec.path, content);
    if (!validation.ok) {
      res.status(400).json({ error: validation.error || `Invalid ${spec.path} content` });
      return;
    }
    try {
      const result = await nodeBridgeManager.callRpc(
        backend.id,
        'config.write',
        { path: spec.path, content },
        20_000
      );
      const evt = engine.addEvent(
        'node',
        result.ok ? 'success' : 'error',
        result.ok
          ? `Updated ${spec.path} on ${backend.name}`
          : `Failed updating ${spec.path} on ${backend.name}: ${result.message || 'Unknown error'}`
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      if (!result.ok) {
        res.status(400).json({
          error: translateNodeConfigRpcError(
            result.message || `Failed to save ${spec.path}`,
            backend.name
          ),
        });
        return;
      }

      const payload = normalizeNodeConfigPayload(spec.path, result.data ?? {}, content);
      res.json({
        ok: true,
        message: result.message || `Saved ${spec.path} on ${backend.name}`,
        ...payload,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : `Failed to update ${spec.path}`,
      });
    }
  });

  app.post('/api/nodes/:id/config/restore', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    const rawFile = typeof req.body?.file === 'string' ? req.body.file : '';
    const spec = getAllowedNodeConfigSpec(rawFile);
    if (!spec) {
      res.status(400).json({ error: `Unsupported server config file "${rawFile}"` });
      return;
    }
    try {
      const result = await nodeBridgeManager.callRpc(
        backend.id,
        'config.restore',
        { path: spec.path },
        20_000
      );
      const evt = engine.addEvent(
        'node',
        result.ok ? 'warning' : 'error',
        result.ok
          ? `Restored ${spec.path} backup on ${backend.name}`
          : `Failed restoring ${spec.path} on ${backend.name}: ${result.message || 'Unknown error'}`
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });

      if (!result.ok || !result.data || typeof result.data.content !== 'string') {
        res.status(400).json({
          error: translateNodeConfigRpcError(
            result.message || `Failed to restore ${spec.path} backup`,
            backend.name
          ),
        });
        return;
      }

      const payload = normalizeNodeConfigPayload(spec.path, result.data);
      res.json({
        ok: true,
        message: result.message || `Restored ${spec.path} from backup`,
        ...payload,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : `Failed to restore ${spec.path} backup`,
      });
    }
  });

  // Velocity Console / Terminal commands & log management
  app.post('/api/console/command', requireAuth, async (req, res) => {
    try {
      const command = String(req.body?.command || '');
      const result = await engine.executeCommand(command, (cmd) =>
        bridgeManager.callRpc('command.execute', { command: cmd })
      );
      broadcastAll(result.incrementalMessages);
      res.json({ ok: true, logs: result.outputLogs });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Command execution failed',
      });
    }
  });

  app.post('/api/console/clear', requireAuth, (_req, res) => {
    const initialLog = engine.clearLogs();
    broadcast({ type: 'logs:cleared', payload: { initialLog } });
    res.json({ ok: true });
  });

  // Shared, path-confined file manager routes (vortexmc-proxy & vortexmc-server)
  const MAX_FILE_EDIT_BYTES = 1024 * 1024;
  const MAX_FILE_TRANSFER_BYTES = 8 * 1024 * 1024;

  const validateRelativeFilePath = (raw: unknown, allowEmpty: boolean): string => {
    if (typeof raw !== 'string') {
      if (allowEmpty && (raw === undefined || raw === null)) return '';
      throw new Error('Invalid file path');
    }
    let cleaned = raw.replace(/\\/g, '/').trim();
    if (cleaned.includes('\0') || /[\x00-\x1f]/.test(cleaned)) {
      throw new Error('Invalid characters in file path');
    }
    cleaned = cleaned.replace(/^\/+|\/+$/g, '');
    if (!cleaned) {
      if (allowEmpty) return '';
      throw new Error('File path is required');
    }
    if (cleaned.length > 512 || cleaned.includes(':')) {
      throw new Error('Invalid file path');
    }
    const parts = cleaned.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || part.length > 255) {
        throw new Error('Invalid path segment');
      }
    }
    return parts.join('/');
  };

  const validateSingleFilename = (raw: unknown): string => {
    if (typeof raw !== 'string') throw new Error('Filename is required');
    const name = raw.trim();
    if (
      !name ||
      name.length > 255 ||
      name === '.' ||
      name === '..' ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes(':') ||
      name.includes('\0') ||
      /[\x00-\x1f]/.test(name)
    ) {
      throw new Error('Invalid filename');
    }
    return name;
  };

  const sanitizeDownloadHeaderName = (name: string): string =>
    name.replace(/[^a-zA-Z0-9._+-]/g, '_').slice(0, 200) || 'download';

  const registerFileManagerRoutes = (
    basePath: string,
    resolveTarget: (req: express.Request) =>
      | {
          ok: true;
          label: string;
          eventScope: 'proxy' | 'node';
          pluginName: 'vortexmc-proxy' | 'vortexmc-server';
          callRpc: (
            action: string,
            params?: Record<string, unknown>,
            timeoutMs?: number
          ) => Promise<{ ok: boolean; message?: string; data?: Record<string, unknown> }>;
          translateError: (raw: string) => string;
        }
      | { ok: false; status: number; error: string }
  ) => {
    const isProtectedConfigForPlugin = (relPath: string, pluginName: string) => {
      const lower = relPath.toLowerCase();
      if (pluginName === 'vortexmc-proxy') {
        return (
          lower === 'plugins/vortexmc-proxy/config.properties' ||
          lower.startsWith('plugins/vortexmc-proxy/config.properties.vm.tmp')
        );
      }
      return (
        lower === 'plugins/vortexmc-server/config.yml' ||
        lower.startsWith('plugins/vortexmc-server/config.yml.vm.tmp')
      );
    };

    const isProtectedPathForPlugin = (relPath: string, pluginName: string) => {
      const lower = relPath.toLowerCase();
      const dataDir = `plugins/${pluginName}`;
      return lower === 'plugins' || lower === dataDir || lower.startsWith(`${dataDir}/`);
    };

    const emitFileEvent = (
      scope: 'proxy' | 'node',
      severity: 'info' | 'warning',
      message: string
    ) => {
      const evt = engine.addEvent(scope, severity, message);
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
    };

    const translateFileError = (
      raw: string,
      pluginName: string,
      translateFallback: (r: string) => string
    ): string => {
      if (
        raw.includes('Unsupported bridge action') ||
        raw.includes('Unsupported node bridge action')
      ) {
        return `Your server is running an older ${pluginName} plugin JAR without File Manager support. Download and install the updated ${pluginName} JAR (v${appVersion}+) and restart the server.`;
      }
      return translateFallback(raw);
    };

    app.get(`${basePath}`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let relPath = '';
      try {
        relPath = validateRelativeFilePath(req.query.path ?? '', true);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid path' });
        return;
      }
      try {
        const result = await target.callRpc('file.list', { path: relPath }, 15_000);
        if (!result.ok || !result.data) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to list directory',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        res.json({
          path: typeof result.data.path === 'string' ? result.data.path : relPath,
          parent: typeof result.data.parent === 'string' ? result.data.parent : null,
          truncated: Boolean(result.data.truncated),
          entries: Array.isArray(result.data.entries) ? result.data.entries : [],
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.get(`${basePath}/content`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let relPath = '';
      try {
        relPath = validateRelativeFilePath(req.query.path, false);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid path' });
        return;
      }
      if (isProtectedConfigForPlugin(relPath, target.pluginName)) {
        res.status(403).json({ error: `Access to ${relPath} is protected.` });
        return;
      }
      try {
        const result = await target.callRpc('file.read', { path: relPath }, 20_000);
        if (!result.ok || !result.data) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to read file',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        res.json({
          path: typeof result.data.path === 'string' ? result.data.path : relPath,
          name:
            typeof result.data.name === 'string'
              ? result.data.name
              : path.posix.basename(relPath),
          size: typeof result.data.size === 'number' ? result.data.size : 0,
          modifiedAt:
            typeof result.data.modifiedAt === 'number'
              ? result.data.modifiedAt
              : Date.now(),
          isBinary: Boolean(result.data.isBinary),
          content: typeof result.data.content === 'string' ? result.data.content : '',
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.put(`${basePath}/content`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let relPath = '';
      try {
        relPath = validateRelativeFilePath(req.body?.path, false);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid path' });
        return;
      }
      if (isProtectedConfigForPlugin(relPath, target.pluginName)) {
        res.status(403).json({ error: `Modifying ${relPath} is protected.` });
        return;
      }
      if (typeof req.body?.content !== 'string') {
        res.status(400).json({ error: 'File content must be a string' });
        return;
      }
      const content = req.body.content;
      if (content.includes('\0')) {
        res.status(400).json({ error: 'File content contains invalid null bytes' });
        return;
      }
      const byteLength = Buffer.byteLength(content, 'utf8');
      if (byteLength > MAX_FILE_EDIT_BYTES) {
        res.status(400).json({ error: 'File content exceeds 1 MB limit' });
        return;
      }
      try {
        const result = await target.callRpc('file.write', { path: relPath, content }, 25_000);
        if (!result.ok) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to save file',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        emitFileEvent(target.eventScope, 'info', `Saved ${relPath} on ${target.label}`);
        res.json({
          ok: true,
          path: relPath,
          name:
            result.data && typeof result.data.name === 'string'
              ? result.data.name
              : path.posix.basename(relPath),
          size:
            result.data && typeof result.data.size === 'number'
              ? result.data.size
              : byteLength,
          modifiedAt:
            result.data && typeof result.data.modifiedAt === 'number'
              ? result.data.modifiedAt
              : Date.now(),
          message: result.message || `Saved ${relPath}`,
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.get(`${basePath}/download`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let relPath = '';
      try {
        relPath = validateRelativeFilePath(req.query.path, false);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid path' });
        return;
      }
      if (isProtectedConfigForPlugin(relPath, target.pluginName)) {
        res.status(403).json({ error: `Downloading ${relPath} is protected.` });
        return;
      }
      try {
        const result = await target.callRpc('file.download', { path: relPath }, 45_000);
        if (!result.ok || !result.data || typeof result.data.contentBase64 !== 'string') {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to download file',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        const buf = Buffer.from(result.data.contentBase64, 'base64');
        if (buf.length > MAX_FILE_TRANSFER_BYTES) {
          res.status(400).json({ error: 'File exceeds 8 MB download limit' });
          return;
        }
        const rawName =
          typeof result.data.name === 'string'
            ? result.data.name
            : path.posix.basename(relPath);
        const safeName = sanitizeDownloadHeaderName(rawName);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', String(buf.length));
        res.send(buf);
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.post(`${basePath}/upload`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let dirRel = '';
      let fileName = '';
      try {
        dirRel = validateRelativeFilePath(req.body?.dir ?? '', true);
        fileName = validateSingleFilename(req.body?.name);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid upload path' });
        return;
      }
      const relPath = dirRel ? `${dirRel}/${fileName}` : fileName;
      if (isProtectedConfigForPlugin(relPath, target.pluginName)) {
        res.status(403).json({ error: `Uploading over ${relPath} is protected.` });
        return;
      }
      if (typeof req.body?.contentBase64 !== 'string') {
        res.status(400).json({ error: 'Upload payload is required' });
        return;
      }
      const decoded = Buffer.from(req.body.contentBase64, 'base64');
      if (decoded.length > MAX_FILE_TRANSFER_BYTES) {
        res.status(400).json({ error: 'Uploaded file exceeds 8 MB limit' });
        return;
      }
      try {
        const result = await target.callRpc(
          'file.upload',
          { dir: dirRel, name: fileName, contentBase64: decoded.toString('base64') },
          60_000
        );
        if (!result.ok) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to upload file',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        emitFileEvent(
          target.eventScope,
          'info',
          `Uploaded ${relPath} (${decoded.length} B) to ${target.label}`
        );
        res.json({
          ok: true,
          path: relPath,
          name: fileName,
          size: decoded.length,
          modifiedAt:
            result.data && typeof result.data.modifiedAt === 'number'
              ? result.data.modifiedAt
              : Date.now(),
          message: result.message || `Uploaded ${relPath}`,
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.post(`${basePath}/mkdir`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let relPath = '';
      try {
        relPath = validateRelativeFilePath(req.body?.path, false);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid folder path' });
        return;
      }
      try {
        const result = await target.callRpc('file.mkdir', { path: relPath }, 15_000);
        if (!result.ok) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to create folder',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        emitFileEvent(target.eventScope, 'info', `Created folder ${relPath} on ${target.label}`);
        res.json({
          ok: true,
          path: relPath,
          message: result.message || `Created folder ${relPath}`,
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.post(`${basePath}/rename`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let fromRel = '';
      let toRel = '';
      try {
        fromRel = validateRelativeFilePath(req.body?.from, false);
        toRel = validateRelativeFilePath(req.body?.to, false);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid path' });
        return;
      }
      if (
        isProtectedPathForPlugin(fromRel, target.pluginName) ||
        isProtectedPathForPlugin(toRel, target.pluginName)
      ) {
        res.status(403).json({ error: 'Renaming protected plugin files or folders is not allowed.' });
        return;
      }
      try {
        const result = await target.callRpc('file.rename', { from: fromRel, to: toRel }, 15_000);
        if (!result.ok) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to rename item',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        emitFileEvent(
          target.eventScope,
          'warning',
          `Renamed ${fromRel} to ${toRel} on ${target.label}`
        );
        res.json({
          ok: true,
          from: fromRel,
          to: toRel,
          message: result.message || `Renamed to ${toRel}`,
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });

    app.delete(`${basePath}`, requireAuth, async (req, res) => {
      const target = resolveTarget(req);
      if (!target.ok) {
        res.status(target.status).json({ error: target.error });
        return;
      }
      let relPath = '';
      try {
        relPath = validateRelativeFilePath(req.body?.path ?? req.query.path, false);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid path' });
        return;
      }
      if (isProtectedPathForPlugin(relPath, target.pluginName)) {
        res.status(403).json({ error: 'Deleting protected plugin files or folders is not allowed.' });
        return;
      }
      const recursive = Boolean(req.body?.recursive);
      try {
        const result = await target.callRpc(
          'file.delete',
          { path: relPath, recursive },
          25_000
        );
        if (!result.ok) {
          res.status(400).json({
            error: translateFileError(
              result.message || 'Unable to delete item',
              target.pluginName,
              target.translateError
            ),
          });
          return;
        }
        emitFileEvent(target.eventScope, 'warning', `Deleted ${relPath} on ${target.label}`);
        res.json({
          ok: true,
          path: relPath,
          deletedCount:
            result.data && typeof result.data.deletedCount === 'number'
              ? result.data.deletedCount
              : 1,
          message: result.message || `Deleted ${relPath}`,
        });
      } catch (err) {
        res.status(503).json({
          error: translateFileError(
            err instanceof Error ? err.message : `Unable to reach ${target.pluginName}`,
            target.pluginName,
            target.translateError
          ),
        });
      }
    });
  };

  registerFileManagerRoutes('/api/proxy/files', () => {
    if (!engine.isProxyConfigured()) {
      return { ok: false, status: 404, error: 'Velocity proxy is not configured' };
    }
    return {
      ok: true,
      label: engine.getProxyName() || 'Velocity Proxy',
      eventScope: 'proxy',
      pluginName: 'vortexmc-proxy',
      callRpc: (action, params, timeoutMs) => bridgeManager.callRpc(action, params, timeoutMs),
      translateError: (raw) => translateBridgeTomlRpcError(raw),
    };
  });

  registerFileManagerRoutes('/api/nodes/:id/files', (req) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      return { ok: false, status: 404, error: 'Backend server not found' };
    }
    return {
      ok: true,
      label: backend.name,
      eventScope: 'node',
      pluginName: 'vortexmc-server',
      callRpc: (action, params, timeoutMs) =>
        nodeBridgeManager.callRpc(backend.id, action, params, timeoutMs),
      translateError: (raw) => translateNodeConfigRpcError(raw, backend.name),
    };
  });

  // Hangar API v1 live proxy endpoints (supports both VELOCITY and PAPER platforms)
  app.get('/api/hangar/projects', requireAuth, async (req, res) => {
    try {
      const platform =
        typeof req.query.platform === 'string' && req.query.platform.toUpperCase() === 'PAPER'
          ? 'PAPER'
          : 'VELOCITY';
      const data = await searchHangarProjects({
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        sort: typeof req.query.sort === 'string' ? req.query.sort : undefined,
        category: typeof req.query.category === 'string' ? req.query.category : undefined,
        platform,
        limit: req.query.limit ? Number(req.query.limit) : 18,
        offset: req.query.offset ? Number(req.query.offset) : 0,
      });
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to query Hangar API',
      });
    }
  });

  app.get('/api/hangar/projects/:slug/versions', requireAuth, async (req, res) => {
    try {
      const platform =
        typeof req.query.platform === 'string' && req.query.platform.toUpperCase() === 'PAPER'
          ? 'PAPER'
          : 'VELOCITY';
      const versions = await getHangarProjectVersionsWithReleases(req.params.slug, 15, {
        platform,
      });
      res.json({ versions });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to fetch versions from Hangar',
      });
    }
  });

  app.get('/api/hangar/avatar', requireAuth, async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    try {
      const { contentType, data } = await fetchHangarAvatar(rawUrl);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(data.length));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.status(200).send(data);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch plugin avatar';
      const status =
        message.includes('Disallowed') || message.includes('Unsupported') ? 400 : 502;
      res.status(status).end();
    }
  });

  // Per-server Minecraft plugins lifecycle (local storage + live vortexmc-server push to server plugins/)
  app.post('/api/nodes/:id/plugins/install', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const slug = String(req.body?.slug || '');
      const version = req.body?.version ? String(req.body.version) : undefined;
      const scope = { nodeId: backend.id };
      const prevPlugin = engine.getNodePluginBySlug(backend.id, slug);
      const remotePluginsSnapshot = backend.nodeBridge?.remotePlugins ?? [];
      const { plugin, allPlugins } = await installHangarPlugin(slug, version, {
        platform: 'PAPER',
        nodeId: backend.id,
      });
      let latestPlugins = allPlugins;

      let syncedToServer = false;
      let syncWarning: string | null = null;
      if (nodeBridgeManager.isConnected(backend.id)) {
        const binary = await readPluginBinaryForBridge(plugin, scope);
        if (binary) {
          try {
            const rpcRes = await nodeBridgeManager.callRpc(
              backend.id,
              'plugin.install',
              binary,
              60_000
            );
            syncedToServer = rpcRes.ok;
            if (rpcRes.ok) {
              const superseded = collectSupersededPluginFiles(
                plugin,
                prevPlugin,
                remotePluginsSnapshot
              );
              if (superseded.length > 0) {
                await removeRemoteNodePluginFiles(backend.id, backend.name, superseded);
              }
              if (!plugin.enabled) {
                await nodeBridgeManager
                  .callRpc(backend.id, 'plugin.toggle', {
                    fileName: plugin.fileName,
                    enabled: false,
                  })
                  .catch(() => undefined);
              }
            } else if (rpcRes.message) {
              syncWarning = translateNodeConfigRpcError(rpcRes.message, backend.name);
            }
          } catch (rpcErr) {
            const rawMsg = rpcErr instanceof Error ? rpcErr.message : 'vortexmc-server sync failed';
            syncWarning = translateNodeConfigRpcError(rawMsg, backend.name);
          }
        }
      }

      if (syncedToServer) {
        const removedClear = engine.removePendingNodePluginRemoval(backend.id, plugin.slug);
        if (removedClear.changed) {
          broadcast({
            type: 'node:pendingPluginRemovals:updated',
            payload: { nodeId: backend.id, removals: removedClear.removals },
          });
        }
        const pendingAction = prevPlugin ? 'update' : 'install';
        latestPlugins = await setPluginPendingAction(
          plugin.slug,
          pendingAction,
          prevPlugin ? prevPlugin.installedVersion : null,
          scope
        );
      }

      const delta = engine.setNodePlugins(backend.id, latestPlugins);
      const updatedPlugin =
        latestPlugins.find((p) => p.slug.toLowerCase() === plugin.slug.toLowerCase()) ?? plugin;

      const evt = engine.addEvent(
        'plugin',
        syncWarning ? 'warning' : 'success',
        `Installed ${updatedPlugin.name} v${updatedPlugin.installedVersion} on ${backend.name} from Hangar (${updatedPlugin.fileName})${
          syncedToServer ? ' · synced to server (restart to apply)' : ''
        }`
      );
      if (delta) broadcast({ type: 'node:plugins:delta', payload: { nodeId: backend.id, delta } });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: backend.id,
        targetLabel: backend.name,
        action: 'installed',
        pluginName: updatedPlugin.name,
        version: updatedPlugin.installedVersion,
      });
      res.status(201).json({
        ok: true,
        nodeId: backend.id,
        plugin: updatedPlugin,
        plugins: latestPlugins,
        syncedToServer,
        syncWarning,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to install Hangar plugin',
      });
    }
  });

  app.post('/api/nodes/:id/plugins/:slug/toggle', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const enabled = Boolean(req.body?.enabled);
      const scope = { nodeId: backend.id };
      const { plugin, allPlugins } = await togglePluginEnabled(req.params.slug, enabled, scope);
      let latestPlugins = allPlugins;

      let syncedToServer = false;
      let syncWarning: string | null = null;
      if (nodeBridgeManager.isConnected(backend.id)) {
        try {
          const rpcRes = await nodeBridgeManager.callRpc(backend.id, 'plugin.toggle', {
            fileName: plugin.fileName,
            enabled,
          });
          syncedToServer = rpcRes.ok;
          if (!rpcRes.ok && rpcRes.message) {
            syncWarning = translateNodeConfigRpcError(rpcRes.message, backend.name);
          }
        } catch (rpcErr) {
          const rawMsg = rpcErr instanceof Error ? rpcErr.message : 'vortexmc-server sync failed';
          syncWarning = translateNodeConfigRpcError(rawMsg, backend.name);
        }
      }

      if (syncedToServer) {
        latestPlugins = await setPluginPendingAction(
          plugin.slug,
          enabled ? 'enable' : 'disable',
          null,
          scope
        );
      }

      const delta = engine.setNodePlugins(backend.id, latestPlugins);
      const updatedPlugin =
        latestPlugins.find((p) => p.slug.toLowerCase() === plugin.slug.toLowerCase()) ?? plugin;

      const evt = engine.addEvent(
        'plugin',
        syncWarning ? 'warning' : 'info',
        `${enabled ? 'Enabled' : 'Disabled'} ${updatedPlugin.name} on ${backend.name} (${updatedPlugin.fileName}${
          enabled ? '' : '.disabled'
        })${syncedToServer ? ' · synced to server (restart to apply)' : ''}`
      );
      if (delta) broadcast({ type: 'node:plugins:delta', payload: { nodeId: backend.id, delta } });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: backend.id,
        targetLabel: backend.name,
        action: enabled ? 'enabled' : 'disabled',
        pluginName: updatedPlugin.name,
        version: updatedPlugin.installedVersion,
      });
      res.json({
        ok: true,
        nodeId: backend.id,
        plugin: updatedPlugin,
        plugins: latestPlugins,
        syncedToServer,
        syncWarning,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to toggle plugin',
      });
    }
  });

  app.post('/api/nodes/:id/plugins/:slug/update', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const scope = { nodeId: backend.id };
      const prevPlugin = engine.getNodePluginBySlug(backend.id, req.params.slug);
      const remotePluginsSnapshot = backend.nodeBridge?.remotePlugins ?? [];
      const { plugin, allPlugins } = await installHangarPlugin(req.params.slug, undefined, {
        preferredChannel: prevPlugin?.channel || 'Release',
        platform: 'PAPER',
        nodeId: backend.id,
      });
      let latestPlugins = allPlugins;

      let syncedToServer = false;
      let syncWarning: string | null = null;
      if (nodeBridgeManager.isConnected(backend.id)) {
        const binary = await readPluginBinaryForBridge(plugin, scope);
        if (binary) {
          try {
            const rpcRes = await nodeBridgeManager.callRpc(
              backend.id,
              'plugin.install',
              binary,
              60_000
            );
            syncedToServer = rpcRes.ok;
            if (rpcRes.ok) {
              const superseded = collectSupersededPluginFiles(
                plugin,
                prevPlugin,
                remotePluginsSnapshot
              );
              if (superseded.length > 0) {
                await removeRemoteNodePluginFiles(backend.id, backend.name, superseded);
              }
            } else if (rpcRes.message) {
              syncWarning = translateNodeConfigRpcError(rpcRes.message, backend.name);
            }
          } catch (rpcErr) {
            const rawMsg = rpcErr instanceof Error ? rpcErr.message : 'vortexmc-server sync failed';
            syncWarning = translateNodeConfigRpcError(rawMsg, backend.name);
          }
        }
      }

      if (syncedToServer) {
        latestPlugins = await setPluginPendingAction(
          plugin.slug,
          'update',
          prevPlugin?.installedVersion ?? null,
          scope
        );
      }

      const delta = engine.setNodePlugins(backend.id, latestPlugins);
      const updatedPlugin =
        latestPlugins.find((p) => p.slug.toLowerCase() === plugin.slug.toLowerCase()) ?? plugin;

      const evt = engine.addEvent(
        'plugin',
        syncWarning ? 'warning' : 'success',
        `Updated ${updatedPlugin.name} to v${updatedPlugin.installedVersion} on ${backend.name} from Hangar${
          syncedToServer ? ' · synced to server (restart to apply)' : ''
        }`
      );
      if (delta) broadcast({ type: 'node:plugins:delta', payload: { nodeId: backend.id, delta } });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: backend.id,
        targetLabel: backend.name,
        action: 'updated',
        pluginName: updatedPlugin.name,
        version: updatedPlugin.installedVersion,
      });
      res.json({
        ok: true,
        nodeId: backend.id,
        plugin: updatedPlugin,
        plugins: latestPlugins,
        syncedToServer,
        syncWarning,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update plugin',
      });
    }
  });

  app.post('/api/nodes/:id/plugins/check-updates', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const allPlugins = await checkAllPluginUpdates({
        platform: 'PAPER',
        nodeId: backend.id,
      });
      const delta = engine.setNodePlugins(backend.id, allPlugins);
      const outdated = allPlugins.filter((p) => p.updateAvailable).length;
      const evt = engine.addEvent(
        'plugin',
        outdated > 0 ? 'warning' : 'info',
        `Checked Hangar for updates on ${backend.name} across ${allPlugins.length} plugins (${outdated} update${outdated === 1 ? '' : 's'} available)`
      );
      if (delta) broadcast({ type: 'node:plugins:delta', payload: { nodeId: backend.id, delta } });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      for (const p of allPlugins) {
        if (p.updateAvailable && p.latestVersion) {
          emailAlertService.notifyUpdateAvailable({
            dedupeKey: `plugin:${backend.id}:${p.slug.toLowerCase()}`,
            targetId: backend.id,
            itemName: p.name,
            currentVersion: p.installedVersion,
            latestVersion: p.latestVersion,
            scopeLabel: backend.name,
          });
        }
      }
      res.json({ ok: true, nodeId: backend.id, plugins: allPlugins });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to check Hangar updates',
      });
    }
  });

  app.delete('/api/nodes/:id/plugins/:slug', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    try {
      const scope = { nodeId: backend.id };
      const { removedPlugin, allPlugins } = await uninstallPlugin(req.params.slug, scope);
      const delta = engine.setNodePlugins(backend.id, allPlugins);

      let syncedToServer = false;
      let syncWarning: string | null = null;
      if (nodeBridgeManager.isConnected(backend.id)) {
        try {
          const rpcRes = await nodeBridgeManager.callRpc(backend.id, 'plugin.uninstall', {
            fileName: removedPlugin.fileName,
          });
          syncedToServer = rpcRes.ok;
          if (!rpcRes.ok && rpcRes.message) {
            syncWarning = translateNodeConfigRpcError(rpcRes.message, backend.name);
          }
        } catch (rpcErr) {
          const rawMsg = rpcErr instanceof Error ? rpcErr.message : 'vortexmc-server sync failed';
          syncWarning = translateNodeConfigRpcError(rawMsg, backend.name);
        }
      }

      if (syncedToServer && removedPlugin.enabled) {
        const removals = engine.addPendingNodePluginRemoval(backend.id, {
          slug: removedPlugin.slug,
          name: removedPlugin.name,
          fileName: removedPlugin.fileName,
          version: removedPlugin.installedVersion,
          removedAt: Date.now(),
        });
        broadcast({
          type: 'node:pendingPluginRemovals:updated',
          payload: { nodeId: backend.id, removals },
        });
      }

      const evt = engine.addEvent(
        'plugin',
        'warning',
        `Uninstalled ${removedPlugin.name} from ${backend.name}${
          syncedToServer ? ' · removed from server plugins/ (restart to unload)' : ''
        }`
      );
      if (delta) broadcast({ type: 'node:plugins:delta', payload: { nodeId: backend.id, delta } });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: backend.id,
        targetLabel: backend.name,
        action: 'removed',
        pluginName: removedPlugin.name,
        version: removedPlugin.installedVersion,
      });
      res.json({
        ok: true,
        nodeId: backend.id,
        plugins: allPlugins,
        syncedToServer,
        syncWarning,
      });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Plugin not found',
      });
    }
  });

  app.post('/api/nodes/:id/shutdown', requireAuth, async (req, res) => {
    const backend = engine.getBackendById(req.params.id);
    if (!backend) {
      res.status(404).json({ error: 'Backend server not found' });
      return;
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : '';
    try {
      const result = await nodeBridgeManager.callRpc(backend.id, 'server.shutdown', { reason });
      if (!result.ok) {
        res.status(400).json({
          error: translateNodeConfigRpcError(
            result.message || 'Server shutdown failed',
            backend.name
          ),
        });
        return;
      }
      const evt = engine.addEvent(
        'node',
        'warning',
        `Initiated graceful shutdown on ${backend.name} via vortexmc-server`
      );
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      res.json({ ok: true, message: result.message });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'vortexmc-server is not connected';
      res.status(400).json({ error: translateNodeConfigRpcError(msg, backend.name) });
    }
  });

  // Installed plugins lifecycle (local storage + live bridge push to Velocity plugins/)
  app.post('/api/plugins/install', requireAuth, async (req, res) => {
    try {
      const slug = String(req.body?.slug || '');
      const version = req.body?.version ? String(req.body.version) : undefined;
      const prevPlugin = engine.getPluginBySlug(slug);
      const remotePluginsSnapshot = engine.getState().bridge.remotePlugins;
      const { plugin, allPlugins } = await installHangarPlugin(slug, version);
      let latestPlugins = allPlugins;

      let syncedToProxy = false;
      if (bridgeManager.isConnected()) {
        const binary = await readPluginBinaryForBridge(plugin);
        if (binary) {
          const rpcRes = await bridgeManager
            .callRpc('plugin.install', binary, 60_000)
            .catch(() => ({ ok: false }));
          syncedToProxy = rpcRes.ok;
          if (rpcRes.ok) {
            const superseded = collectSupersededPluginFiles(
              plugin,
              prevPlugin,
              remotePluginsSnapshot
            );
            if (superseded.length > 0) {
              await removeRemotePluginFiles(superseded);
            }
            if (!plugin.enabled) {
              await bridgeManager
                .callRpc('plugin.toggle', { fileName: plugin.fileName, enabled: false })
                .catch(() => undefined);
            }
          }
        }
      }

      if (syncedToProxy) {
        const removedClear = engine.removePendingPluginRemoval(plugin.slug);
        if (removedClear.changed) {
          broadcast({
            type: 'pendingPluginRemovals:updated',
            payload: removedClear.removals,
          });
        }
        const pendingAction = prevPlugin ? 'update' : 'install';
        latestPlugins = await setPluginPendingAction(
          plugin.slug,
          pendingAction,
          prevPlugin ? prevPlugin.installedVersion : null
        );
      }

      const pluginsDelta = engine.setPlugins(latestPlugins);
      const updatedPlugin =
        latestPlugins.find((p) => p.slug.toLowerCase() === plugin.slug.toLowerCase()) ?? plugin;

      const evt = engine.addEvent(
        'plugin',
        'success',
        `Installed ${updatedPlugin.name} v${updatedPlugin.installedVersion} from Hangar (${updatedPlugin.fileName})${
          syncedToProxy ? ' · synced to Velocity proxy (restart to apply)' : ''
        }`
      );
      if (pluginsDelta) broadcast({ type: 'plugins:delta', payload: pluginsDelta });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: '__proxy__',
        targetLabel: engine.getProxyName() || 'Velocity Proxy',
        action: 'installed',
        pluginName: updatedPlugin.name,
        version: updatedPlugin.installedVersion,
      });
      res.status(201).json({
        ok: true,
        plugin: updatedPlugin,
        plugins: latestPlugins,
        syncedToProxy,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to install Hangar plugin',
      });
    }
  });

  app.post('/api/plugins/:slug/toggle', requireAuth, async (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const { plugin, allPlugins } = await togglePluginEnabled(req.params.slug, enabled);
      let latestPlugins = allPlugins;

      let syncedToProxy = false;
      if (bridgeManager.isConnected()) {
        const rpcRes = await bridgeManager
          .callRpc('plugin.toggle', { fileName: plugin.fileName, enabled })
          .catch(() => ({ ok: false }));
        syncedToProxy = rpcRes.ok;
      }

      if (syncedToProxy) {
        latestPlugins = await setPluginPendingAction(
          plugin.slug,
          enabled ? 'enable' : 'disable'
        );
      }

      const pluginsDelta = engine.setPlugins(latestPlugins);
      const updatedPlugin =
        latestPlugins.find((p) => p.slug.toLowerCase() === plugin.slug.toLowerCase()) ?? plugin;

      const evt = engine.addEvent(
        'plugin',
        'info',
        `${enabled ? 'Enabled' : 'Disabled'} plugin ${updatedPlugin.name} (${updatedPlugin.fileName}${
          enabled ? '' : '.disabled'
        })${syncedToProxy ? ' · synced to Velocity proxy (restart to apply)' : ''}`
      );
      if (pluginsDelta) broadcast({ type: 'plugins:delta', payload: pluginsDelta });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: '__proxy__',
        targetLabel: engine.getProxyName() || 'Velocity Proxy',
        action: enabled ? 'enabled' : 'disabled',
        pluginName: updatedPlugin.name,
        version: updatedPlugin.installedVersion,
      });
      res.json({ ok: true, plugin: updatedPlugin, plugins: latestPlugins, syncedToProxy });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to toggle plugin',
      });
    }
  });

  app.post('/api/plugins/:slug/update', requireAuth, async (req, res) => {
    try {
      const prevPlugin = engine.getPluginBySlug(req.params.slug);
      const remotePluginsSnapshot = engine.getState().bridge.remotePlugins;
      const { plugin, allPlugins } = await installHangarPlugin(req.params.slug, undefined, {
        preferredChannel: prevPlugin?.channel || 'Release',
      });
      let latestPlugins = allPlugins;

      let syncedToProxy = false;
      if (bridgeManager.isConnected()) {
        const binary = await readPluginBinaryForBridge(plugin);
        if (binary) {
          const rpcRes = await bridgeManager
            .callRpc('plugin.install', binary, 60_000)
            .catch(() => ({ ok: false }));
          syncedToProxy = rpcRes.ok;
          if (rpcRes.ok) {
            const superseded = collectSupersededPluginFiles(
              plugin,
              prevPlugin,
              remotePluginsSnapshot
            );
            if (superseded.length > 0) {
              await removeRemotePluginFiles(superseded);
            }
          }
        }
      }

      if (syncedToProxy) {
        latestPlugins = await setPluginPendingAction(
          plugin.slug,
          'update',
          prevPlugin?.installedVersion ?? null
        );
      }

      const pluginsDelta = engine.setPlugins(latestPlugins);
      const updatedPlugin =
        latestPlugins.find((p) => p.slug.toLowerCase() === plugin.slug.toLowerCase()) ?? plugin;

      const evt = engine.addEvent(
        'plugin',
        'success',
        `Updated ${updatedPlugin.name} to v${updatedPlugin.installedVersion} from Hangar${
          syncedToProxy ? ' · synced to Velocity proxy (restart to apply)' : ''
        }`
      );
      if (pluginsDelta) broadcast({ type: 'plugins:delta', payload: pluginsDelta });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: '__proxy__',
        targetLabel: engine.getProxyName() || 'Velocity Proxy',
        action: 'updated',
        pluginName: updatedPlugin.name,
        version: updatedPlugin.installedVersion,
      });
      res.json({ ok: true, plugin: updatedPlugin, plugins: latestPlugins, syncedToProxy });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update plugin',
      });
    }
  });

  app.post('/api/plugins/check-updates', requireAuth, async (_req, res) => {
    try {
      const allPlugins = await checkAllPluginUpdates();
      const pluginsDelta = engine.setPlugins(allPlugins);
      const outdated = allPlugins.filter((p) => p.updateAvailable).length;
      const evt = engine.addEvent(
        'plugin',
        outdated > 0 ? 'warning' : 'info',
        `Checked Hangar for updates across ${allPlugins.length} plugins (${outdated} update${outdated === 1 ? '' : 's'} available)`
      );
      if (pluginsDelta) broadcast({ type: 'plugins:delta', payload: pluginsDelta });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      for (const p of allPlugins) {
        if (p.updateAvailable && p.latestVersion) {
          emailAlertService.notifyUpdateAvailable({
            dedupeKey: `plugin:proxy:${p.slug.toLowerCase()}`,
            targetId: '__proxy__',
            itemName: p.name,
            currentVersion: p.installedVersion,
            latestVersion: p.latestVersion,
            scopeLabel: engine.getProxyName() || 'Velocity Proxy',
          });
        }
      }
      res.json({ ok: true, plugins: allPlugins });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to check Hangar updates',
      });
    }
  });

  app.delete('/api/plugins/:slug', requireAuth, async (req, res) => {
    try {
      const { removedPlugin, allPlugins } = await uninstallPlugin(req.params.slug);
      const pluginsDelta = engine.setPlugins(allPlugins);

      let syncedToProxy = false;
      if (bridgeManager.isConnected()) {
        const rpcRes = await bridgeManager
          .callRpc('plugin.uninstall', { fileName: removedPlugin.fileName })
          .catch(() => ({ ok: false }));
        syncedToProxy = rpcRes.ok;
      }

      if (syncedToProxy && removedPlugin.enabled) {
        const removals = engine.addPendingPluginRemoval({
          slug: removedPlugin.slug,
          name: removedPlugin.name,
          fileName: removedPlugin.fileName,
          version: removedPlugin.installedVersion,
          removedAt: Date.now(),
        });
        broadcast({ type: 'pendingPluginRemovals:updated', payload: removals });
      }

      const evt = engine.addEvent(
        'plugin',
        'warning',
        `Uninstalled plugin ${removedPlugin.name}${
          syncedToProxy ? ' · removed from Velocity proxy (restart to unload)' : ''
        }`
      );
      if (pluginsDelta) broadcast({ type: 'plugins:delta', payload: pluginsDelta });
      broadcast({ type: 'event:new', payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: 'log:new', payload: latestLog });
      emailAlertService.notifyPluginChange({
        targetId: '__proxy__',
        targetLabel: engine.getProxyName() || 'Velocity Proxy',
        action: 'removed',
        pluginName: removedPlugin.name,
        version: removedPlugin.installedVersion,
      });
      res.json({ ok: true, plugins: allPlugins, syncedToProxy });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Plugin not found',
      });
    }
  });

  // Mount Vite middleware in development or static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: { server },
        allowedHosts: true,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`VortexMC server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = () => {
    telemetryScheduler.stop();
    bridgeManager.dispose();
    nodeBridgeManager.dispose();
    heartbeatStopped = true;
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    engine.setLogPersistenceListener(null);
    emailAlertService.dispose();
    flushPendingLogs();
    engine.dispose();
    statsDb.close();
    for (const client of wss.clients) {
      client.close(1001, 'Server shutting down');
    }
    wss.close();
    wssBridge.close();
    wssNodeBridge.close();
    const forceTimer = setTimeout(() => process.exit(0), 3000);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});

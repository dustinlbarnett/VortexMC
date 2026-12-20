import crypto from 'node:crypto';
import { WebSocket, type WebSocketServer } from 'ws';
import type {
  BridgeRemotePlugin,
  BridgeStatus,
  ServerMemorySnapshot,
} from '../src/types/velocity.ts';
import { isBridgePluginOutdated } from './bridgeVersion.ts';

export interface BridgePlayerPayload {
  uuid: string;
  username: string;
  server: string;
  latencyMs: number;
  protocolVersion: string;
}

export interface BridgeServerPayload {
  name: string;
  host: string;
  port: number;
  onlinePlayers: number;
}

export interface BridgeSnapshotPayload {
  proxyVersion?: string;
  pluginVersion?: string;
  motd?: string;
  maxPlayers?: number;
  onlinePlayers?: number;
  uptimeSeconds?: number;
  players?: BridgePlayerPayload[];
  servers?: BridgeServerPayload[];
  plugins?: BridgeRemotePlugin[];
  memory?: {
    usedBytes?: unknown;
    allocatedBytes?: unknown;
    maxBytes?: unknown;
  };
}

function normalizeMemorySnapshot(raw: unknown): ServerMemorySnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const usedBytes = Number(obj.usedBytes);
  const allocatedBytes = Number(obj.allocatedBytes);
  const maxBytes = Number(obj.maxBytes);
  if (
    !Number.isFinite(usedBytes) ||
    !Number.isFinite(allocatedBytes) ||
    !Number.isFinite(maxBytes) ||
    usedBytes < 0 ||
    allocatedBytes < 0 ||
    maxBytes <= 0
  ) {
    return null;
  }
  const safeMax = Math.max(maxBytes, allocatedBytes, usedBytes);
  const toMb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
  const percent = safeMax > 0 ? Math.min(100, Math.round((usedBytes / safeMax) * 1000) / 10) : 0;
  return {
    usedBytes: Math.round(usedBytes),
    allocatedBytes: Math.round(allocatedBytes),
    maxBytes: Math.round(safeMax),
    usedMb: toMb(usedBytes),
    allocatedMb: toMb(allocatedBytes),
    maxMb: toMb(safeMax),
    percent,
    timestamp: Date.now(),
  };
}

export interface BridgeLogPayload {
  level?: 'INFO' | 'WARN' | 'ERROR';
  source?: string;
  message?: string;
  timestamp?: number;
}

export interface BridgeRpcResponse {
  ok: boolean;
  message?: string;
  output?: string[];
  data?: Record<string, unknown>;
}

interface BridgeSocket extends WebSocket {
  isAlive?: boolean;
  authenticated?: boolean;
  authTimer?: NodeJS.Timeout | null;
}

interface PendingRpc {
  resolve: (result: BridgeRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function tokensEqualConstantTime(a: string, b: string): boolean {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

export class VelocityBridgeManager {
  private activeSocket: BridgeSocket | null = null;
  private connectedAt: number | null = null;
  private lastHeartbeatAt: number | null = null;
  private proxyVersion: string | null = null;
  private pluginVersion: string | null = null;
  private remoteServerCount = 0;
  private remotePlugins: BridgeRemotePlugin[] = [];
  private memory: ServerMemorySnapshot | null = null;
  private incompatibleActionDetected = false;
  private pendingRpcs = new Map<string, PendingRpc>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  public isConnected(): boolean {
    return Boolean(
      this.activeSocket &&
        this.activeSocket.authenticated &&
        this.activeSocket.readyState === WebSocket.OPEN
    );
  }

  public getStatusSnapshot(options: {
    bridgeUrl: string;
    tokenMasked: string;
    hasPrebuiltJar: boolean;
    latestPluginVersion?: string;
  }): BridgeStatus {
    const connected = this.isConnected();
    const latestPluginVersion = options.latestPluginVersion || '1.3.1';
    const pluginVersion = connected ? this.pluginVersion : null;
    const outdatedByVersion = isBridgePluginOutdated(pluginVersion, latestPluginVersion, {
      treatMissingAsOutdated: true,
    });
    return {
      connected,
      bridgeUrl: options.bridgeUrl,
      tokenMasked: options.tokenMasked,
      hasPrebuiltJar: options.hasPrebuiltJar,
      connectedAt: connected ? this.connectedAt : null,
      lastHeartbeatAt: connected ? this.lastHeartbeatAt : null,
      proxyVersion: connected ? this.proxyVersion : null,
      pluginVersion,
      latestPluginVersion,
      updateAvailable: connected ? this.incompatibleActionDetected || outdatedByVersion : false,
      remoteServerCount: connected ? this.remoteServerCount : 0,
      remotePlugins: connected ? [...this.remotePlugins] : [],
      memory: connected ? this.memory : null,
    };
  }

  public disconnectActive(reason = 'Bridge credentials rotated'): void {
    if (this.activeSocket) {
      const old = this.activeSocket;
      this.activeSocket = null;
      this.clearConnectionState('Bridge disconnected');
      try {
        old.close(4001, reason);
      } catch {
        old.terminate();
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.disconnectActive('Server shutting down');
  }

  private clearConnectionState(rejectReason: string): void {
    this.connectedAt = null;
    this.lastHeartbeatAt = null;
    this.proxyVersion = null;
    this.pluginVersion = null;
    this.remoteServerCount = 0;
    this.remotePlugins = [];
    this.memory = null;
    this.incompatibleActionDetected = false;

    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error(rejectReason));
      this.pendingRpcs.delete(id);
    }
  }

  public attachWebSocketServer(
    wssBridge: WebSocketServer,
    callbacks: {
      getExpectedToken: () => string | null;
      getProxyName: () => string;
      onConnectionChanged: () => void;
      onSnapshot: (snapshot: BridgeSnapshotPayload) => void;
      onPlayersUpdate: (payload: { onlinePlayers?: number; players?: BridgePlayerPayload[] }) => void;
      onLog: (log: BridgeLogPayload) => void;
    }
  ): void {
    const scheduleHeartbeat = () => {
      if (this.disposed) return;
      this.heartbeatTimer = setTimeout(() => {
        this.heartbeatTimer = null;
        if (this.disposed) return;
        for (const client of wssBridge.clients) {
          const sock = client as BridgeSocket;
          if (sock.isAlive === false) {
            sock.terminate();
            continue;
          }
          sock.isAlive = false;
          if (sock.readyState === WebSocket.OPEN) {
            sock.ping();
          }
        }
        scheduleHeartbeat();
      }, 25_000);
    };
    scheduleHeartbeat();

    wssBridge.on('connection', (ws: BridgeSocket) => {
      ws.isAlive = true;
      ws.authenticated = false;

      ws.authTimer = setTimeout(() => {
        ws.authTimer = null;
        if (!ws.authenticated) {
          ws.send(JSON.stringify({ type: 'bridge:auth:error', error: 'Authentication timeout' }));
          ws.close(4001, 'Unauthorized');
        }
      }, 5_000);

      ws.on('pong', () => {
        ws.isAlive = true;
        if (ws === this.activeSocket) {
          this.lastHeartbeatAt = Date.now();
        }
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as {
            type?: string;
            pluginId?: string;
            token?: string;
            pluginVersion?: string;
            id?: string;
            ok?: boolean;
            message?: string;
            output?: unknown;
            data?: unknown;
            payload?: unknown;
          };

          if (!ws.authenticated) {
            if (msg?.type !== 'bridge:auth' || typeof msg.token !== 'string') {
              ws.send(JSON.stringify({ type: 'bridge:auth:error', error: 'vortexmc-proxy auth required' }));
              ws.close(4001, 'Unauthorized');
              return;
            }
            if (msg.pluginId !== 'vortexmc-proxy') {
              ws.send(
                JSON.stringify({
                  type: 'bridge:auth:error',
                  error: 'Incompatible plugin. Please install vortexmc-proxy.',
                })
              );
              ws.close(4002, 'Incompatible plugin');
              return;
            }
            const expected = callbacks.getExpectedToken();
            if (!expected || !tokensEqualConstantTime(msg.token, expected)) {
              ws.send(JSON.stringify({ type: 'bridge:auth:error', error: 'Invalid vortexmc-proxy token' }));
              ws.close(4001, 'Unauthorized');
              return;
            }

            if (ws.authTimer) {
              clearTimeout(ws.authTimer);
              ws.authTimer = null;
            }

            if (this.activeSocket && this.activeSocket !== ws) {
              const previous = this.activeSocket;
              this.activeSocket = null;
              this.clearConnectionState('Replaced by a newer Velocity bridge connection');
              try {
                previous.close(1000, 'Replaced by newer connection');
              } catch {
                previous.terminate();
              }
            }

            ws.authenticated = true;
            this.activeSocket = ws;
            this.connectedAt = Date.now();
            this.lastHeartbeatAt = this.connectedAt;
            if (typeof msg.pluginVersion === 'string' && msg.pluginVersion.trim()) {
              this.pluginVersion = msg.pluginVersion.trim().slice(0, 32);
            }

            ws.send(
              JSON.stringify({
                type: 'bridge:auth:ok',
                proxyName: callbacks.getProxyName(),
              })
            );
            callbacks.onConnectionChanged();
            return;
          }

          this.lastHeartbeatAt = Date.now();

          if (msg.type === 'bridge:rpc:result' && typeof msg.id === 'string') {
            if (
              !msg.ok &&
              typeof msg.message === 'string' &&
              msg.message.includes('Unsupported bridge action') &&
              !this.incompatibleActionDetected
            ) {
              this.incompatibleActionDetected = true;
              callbacks.onConnectionChanged();
            }
            const pending = this.pendingRpcs.get(msg.id);
            if (pending) {
              clearTimeout(pending.timer);
              this.pendingRpcs.delete(msg.id);
              pending.resolve({
                ok: Boolean(msg.ok),
                message: typeof msg.message === 'string' ? msg.message : undefined,
                output: Array.isArray(msg.output)
                  ? msg.output.filter((line): line is string => typeof line === 'string')
                  : undefined,
                data:
                  msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
                    ? (msg.data as Record<string, unknown>)
                    : undefined,
              });
            }
            return;
          }

          if (msg.type === 'bridge:snapshot' && msg.payload && typeof msg.payload === 'object') {
            const snap = msg.payload as BridgeSnapshotPayload;
            if (typeof snap.proxyVersion === 'string' && snap.proxyVersion.trim()) {
              this.proxyVersion = snap.proxyVersion.trim();
            }
            if (typeof snap.pluginVersion === 'string' && snap.pluginVersion.trim()) {
              this.pluginVersion = snap.pluginVersion.trim().slice(0, 32);
            }
            if (Array.isArray(snap.servers)) {
              this.remoteServerCount = snap.servers.length;
            }
            if (Array.isArray(snap.plugins)) {
              this.remotePlugins = snap.plugins.slice(0, 200).map((p) => ({
                id: String(p.id || ''),
                name: String(p.name || p.id || 'Plugin'),
                version: String(p.version || 'unknown'),
                description: String(p.description || ''),
                authors: String(p.authors || ''),
                ...(typeof p.fileName === 'string' && p.fileName.trim()
                  ? { fileName: p.fileName.trim() }
                  : {}),
              }));
              if (!this.pluginVersion) {
                const selfPlugin = this.remotePlugins.find(
                  (p) => p.id.toLowerCase() === 'vortexmc-proxy'
                );
                if (selfPlugin?.version && selfPlugin.version !== 'unknown') {
                  this.pluginVersion = selfPlugin.version.slice(0, 32);
                }
              }
            }
            const normalizedMem = normalizeMemorySnapshot(snap.memory);
            if (normalizedMem) {
              this.memory = normalizedMem;
              snap.memory = normalizedMem;
            }
            callbacks.onSnapshot(snap);
            callbacks.onConnectionChanged();
            return;
          }

          if (msg.type === 'bridge:players' && msg.payload && typeof msg.payload === 'object') {
            callbacks.onPlayersUpdate(
              msg.payload as { onlinePlayers?: number; players?: BridgePlayerPayload[] }
            );
            return;
          }

          if (msg.type === 'bridge:log' && msg.payload && typeof msg.payload === 'object') {
            callbacks.onLog(msg.payload as BridgeLogPayload);
          }
        } catch {
          if (!ws.authenticated) {
            ws.close(4001, 'Invalid auth payload');
          }
        }
      });

      ws.on('close', () => {
        if (ws.authTimer) {
          clearTimeout(ws.authTimer);
          ws.authTimer = null;
        }
        if (this.activeSocket === ws) {
          this.activeSocket = null;
          this.clearConnectionState('Velocity bridge disconnected');
          callbacks.onConnectionChanged();
        }
      });
    });
  }

  public callRpc(
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<BridgeRpcResponse> {
    if (!this.isConnected() || !this.activeSocket) {
      return Promise.reject(
        new Error(
          'vortexmc-proxy is not connected. Install vortexmc-proxy on your Velocity proxy to run live management actions.'
        )
      );
    }

    const id = crypto.randomUUID();
    const sock = this.activeSocket;

    return new Promise<BridgeRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Bridge action "${action}" timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingRpcs.set(id, { resolve, reject, timer });

      try {
        sock.send(JSON.stringify({ type: 'bridge:rpc', id, action, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error('Failed to send command to Velocity bridge'));
      }
    });
  }
}

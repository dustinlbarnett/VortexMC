import crypto from 'node:crypto';
import { WebSocket, type WebSocketServer } from 'ws';
import type {
  BridgeRemotePlugin,
  ConsoleLogLevel,
  NodeBridgeStatus,
  ServerMemorySnapshot,
} from '../src/types/velocity.ts';
import { isBridgePluginOutdated } from './bridgeVersion.ts';

export interface NodeLogPayload {
  level?: 'INFO' | 'WARN' | 'ERROR';
  source?: string;
  message?: string;
  timestamp?: number;
}

export interface NodePlayerPayload {
  uuid?: string;
  username?: string;
  latencyMs?: number;
  protocolVersion?: string;
}

export interface NodeHeartbeatPayload {
  serverSoftware?: string;
  pluginVersion?: string;
  onlinePlayers?: number;
  maxPlayers?: number;
  plugins?: unknown[];
  players?: unknown[];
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

function normalizeNodePlayers(raw: unknown): NodePlayerPayload[] {
  if (!Array.isArray(raw)) return [];
  const result: NodePlayerPayload[] = [];
  for (const item of raw.slice(0, 500)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const username = typeof obj.username === 'string' ? obj.username.trim().slice(0, 32) : '';
    const uuid = typeof obj.uuid === 'string' ? obj.uuid.trim().slice(0, 64) : '';
    if (!username && !uuid) continue;
    result.push({
      uuid: uuid || undefined,
      username: username || 'Player',
      latencyMs: typeof obj.latencyMs === 'number' && Number.isFinite(obj.latencyMs)
        ? Math.max(0, Math.round(obj.latencyMs))
        : 0,
      protocolVersion: typeof obj.protocolVersion === 'string' && obj.protocolVersion.trim()
        ? obj.protocolVersion.trim().slice(0, 48)
        : '—',
    });
  }
  return result;
}

function normalizeRemotePlugins(raw: unknown): BridgeRemotePlugin[] {
  if (!Array.isArray(raw)) return [];
  const result: BridgeRemotePlugin[] = [];
  for (const item of raw.slice(0, 128)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 80) : '';
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 100) : id;
    if (!id && !name) continue;
    result.push({
      id: id || name.toLowerCase(),
      name: name || id,
      version: typeof obj.version === 'string' ? obj.version.trim().slice(0, 64) : 'unknown',
      description: typeof obj.description === 'string' ? obj.description.trim().slice(0, 240) : '',
      authors: typeof obj.authors === 'string' ? obj.authors.trim().slice(0, 160) : '',
      ...(typeof obj.fileName === 'string' && obj.fileName.trim()
        ? { fileName: obj.fileName.trim().slice(0, 160) }
        : {}),
    });
  }
  return result;
}

export interface NodeRpcResponse {
  ok: boolean;
  message?: string;
  data?: Record<string, unknown>;
}

interface NodeBridgeSocket extends WebSocket {
  isAlive?: boolean;
  authenticated?: boolean;
  nodeId?: string;
  authTimer?: NodeJS.Timeout | null;
}

interface ActiveNodeConnection {
  nodeId: string;
  socket: NodeBridgeSocket;
  connectedAt: number;
  lastHeartbeatAt: number;
  serverSoftware: string | null;
  pluginVersion: string | null;
  incompatibleActionDetected: boolean;
  remotePlugins: BridgeRemotePlugin[];
  memory: ServerMemorySnapshot | null;
}

interface PendingNodeRpc {
  nodeId: string;
  resolve: (result: NodeRpcResponse) => void;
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

export class BackendNodeBridgeManager {
  private connections = new Map<string, ActiveNodeConnection>();
  private pendingRpcs = new Map<string, PendingNodeRpc>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  public isConnected(nodeId: string): boolean {
    const conn = this.connections.get(nodeId);
    return Boolean(
      conn &&
        conn.socket.authenticated &&
        conn.socket.readyState === WebSocket.OPEN
    );
  }

  public getStatusSnapshot(
    nodeId: string,
    tokenMasked: string,
    latestPluginVersion = '1.3.0'
  ): NodeBridgeStatus {
    const conn = this.connections.get(nodeId);
    const connected = Boolean(
      conn && conn.socket.authenticated && conn.socket.readyState === WebSocket.OPEN
    );
    const pluginVersion = connected && conn ? conn.pluginVersion : null;
    const outdatedByVersion = isBridgePluginOutdated(pluginVersion, latestPluginVersion, {
      treatMissingAsOutdated: true,
    });
    return {
      connected,
      connectedAt: connected && conn ? conn.connectedAt : null,
      lastHeartbeatAt: connected && conn ? conn.lastHeartbeatAt : null,
      serverSoftware: connected && conn ? conn.serverSoftware : null,
      pluginVersion,
      latestPluginVersion,
      updateAvailable: connected ? Boolean(conn?.incompatibleActionDetected) || outdatedByVersion : false,
      tokenMasked,
      remotePlugins: connected && conn ? [...conn.remotePlugins] : [],
      memory: connected && conn ? conn.memory : null,
    };
  }

  public disconnectNode(nodeId: string, reason = 'Node bridge credentials rotated'): void {
    const conn = this.connections.get(nodeId);
    if (!conn) return;
    this.connections.delete(nodeId);
    this.rejectPendingForNode(nodeId, 'Backend node bridge disconnected');
    try {
      conn.socket.close(4001, reason);
    } catch {
      conn.socket.terminate();
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const nodeId of Array.from(this.connections.keys())) {
      this.disconnectNode(nodeId, 'Server shutting down');
    }
  }

  private rejectPendingForNode(nodeId: string, reason: string): void {
    for (const [rpcId, pending] of this.pendingRpcs) {
      if (pending.nodeId === nodeId) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
        this.pendingRpcs.delete(rpcId);
      }
    }
  }

  public attachWebSocketServer(
    wssNodeBridge: WebSocketServer,
    callbacks: {
      resolveNodeByToken: (token: string) => { id: string; name: string } | null;
      onConnectionChanged: (nodeId: string) => void;
      onLog: (nodeId: string, log: { level: ConsoleLogLevel; source: string; message: string; timestamp?: number }) => void;
      onHeartbeat: (nodeId: string, memory: ServerMemorySnapshot | null) => void;
      onPlayersUpdate?: (nodeId: string, players: NodePlayerPayload[]) => void;
    }
  ): void {
    const scheduleHeartbeat = () => {
      if (this.disposed) return;
      this.heartbeatTimer = setTimeout(() => {
        this.heartbeatTimer = null;
        if (this.disposed) return;
        for (const client of wssNodeBridge.clients) {
          const sock = client as NodeBridgeSocket;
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

    wssNodeBridge.on('connection', (ws: NodeBridgeSocket) => {
      ws.isAlive = true;
      ws.authenticated = false;

      ws.authTimer = setTimeout(() => {
        ws.authTimer = null;
        if (!ws.authenticated) {
          ws.send(JSON.stringify({ type: 'node:auth:error', error: 'Authentication timeout' }));
          ws.close(4001, 'Unauthorized');
        }
      }, 5_000);

      ws.on('pong', () => {
        ws.isAlive = true;
        if (ws.nodeId) {
          const conn = this.connections.get(ws.nodeId);
          if (conn && conn.socket === ws) {
            conn.lastHeartbeatAt = Date.now();
          }
        }
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as {
            type?: string;
            pluginId?: string;
            token?: string;
            serverSoftware?: string;
            pluginVersion?: string;
            plugins?: unknown[];
            players?: unknown[];
            id?: string;
            ok?: boolean;
            message?: string;
            data?: Record<string, unknown>;
            payload?: unknown;
          };

          if (!ws.authenticated) {
            if (msg?.type !== 'node:auth' || typeof msg.token !== 'string') {
              ws.send(JSON.stringify({ type: 'node:auth:error', error: 'vortexmc-server auth required' }));
              ws.close(4001, 'Unauthorized');
              return;
            }
            if (msg.pluginId !== 'vortexmc-server') {
              ws.send(
                JSON.stringify({
                  type: 'node:auth:error',
                  error: 'Incompatible plugin. Please install vortexmc-server.',
                })
              );
              ws.close(4002, 'Incompatible plugin');
              return;
            }
            const matched = callbacks.resolveNodeByToken(msg.token);
            if (!matched) {
              ws.send(JSON.stringify({ type: 'node:auth:error', error: 'Invalid vortexmc-server token' }));
              ws.close(4001, 'Unauthorized');
              return;
            }

            if (ws.authTimer) {
              clearTimeout(ws.authTimer);
              ws.authTimer = null;
            }

            const existing = this.connections.get(matched.id);
            if (existing && existing.socket !== ws) {
              this.connections.delete(matched.id);
              this.rejectPendingForNode(matched.id, 'Replaced by a newer node bridge connection');
              try {
                existing.socket.close(1000, 'Replaced by newer connection');
              } catch {
                existing.socket.terminate();
              }
            }

            const now = Date.now();
            ws.authenticated = true;
            ws.nodeId = matched.id;
            this.connections.set(matched.id, {
              nodeId: matched.id,
              socket: ws,
              connectedAt: now,
              lastHeartbeatAt: now,
              serverSoftware:
                typeof msg.serverSoftware === 'string' && msg.serverSoftware.trim()
                  ? msg.serverSoftware.trim().slice(0, 80)
                  : null,
              pluginVersion:
                typeof msg.pluginVersion === 'string' && msg.pluginVersion.trim()
                  ? msg.pluginVersion.trim().slice(0, 32)
                  : null,
              incompatibleActionDetected: false,
              remotePlugins: normalizeRemotePlugins(msg.plugins),
              memory: null,
            });

            ws.send(
              JSON.stringify({
                type: 'node:auth:ok',
                nodeId: matched.id,
                serverName: matched.name,
              })
            );
            callbacks.onConnectionChanged(matched.id);
            if (Array.isArray(msg.players)) {
              callbacks.onPlayersUpdate?.(matched.id, normalizeNodePlayers(msg.players));
            }
            return;
          }

          const nodeId = ws.nodeId;
          if (!nodeId) return;
          const conn = this.connections.get(nodeId);
          if (!conn || conn.socket !== ws) return;

          conn.lastHeartbeatAt = Date.now();

          if (msg.type === 'node:rpc:result' && typeof msg.id === 'string') {
            if (
              !msg.ok &&
              typeof msg.message === 'string' &&
              msg.message.includes('Unsupported node bridge action') &&
              !conn.incompatibleActionDetected
            ) {
              conn.incompatibleActionDetected = true;
              callbacks.onConnectionChanged(nodeId);
            }
            const pending = this.pendingRpcs.get(msg.id);
            if (pending && pending.nodeId === nodeId) {
              clearTimeout(pending.timer);
              this.pendingRpcs.delete(msg.id);
              pending.resolve({
                ok: Boolean(msg.ok),
                message: typeof msg.message === 'string' ? msg.message : undefined,
                data: msg.data && typeof msg.data === 'object' ? msg.data : undefined,
              });
            }
            return;
          }

          if (msg.type === 'node:heartbeat' && msg.payload && typeof msg.payload === 'object') {
            const hb = msg.payload as NodeHeartbeatPayload;
            if (typeof hb.serverSoftware === 'string' && hb.serverSoftware.trim()) {
              conn.serverSoftware = hb.serverSoftware.trim().slice(0, 80);
            }
            if (typeof hb.pluginVersion === 'string' && hb.pluginVersion.trim()) {
              conn.pluginVersion = hb.pluginVersion.trim().slice(0, 32);
            }
            if (Array.isArray(hb.plugins)) {
              conn.remotePlugins = normalizeRemotePlugins(hb.plugins);
            }
            const normalizedMem = normalizeMemorySnapshot(hb.memory);
            if (normalizedMem) {
              conn.memory = normalizedMem;
            }
            callbacks.onHeartbeat(nodeId, normalizedMem);
            if (Array.isArray(hb.players)) {
              callbacks.onPlayersUpdate?.(nodeId, normalizeNodePlayers(hb.players));
            }
            return;
          }

          if (msg.type === 'node:players' && msg.payload && typeof msg.payload === 'object') {
            const p = msg.payload as { players?: unknown[] };
            if (Array.isArray(p.players)) {
              callbacks.onPlayersUpdate?.(nodeId, normalizeNodePlayers(p.players));
            }
            return;
          }

          if (msg.type === 'node:log' && msg.payload && typeof msg.payload === 'object') {
            const log = msg.payload as NodeLogPayload;
            const level: ConsoleLogLevel =
              log.level === 'WARN' ? 'WARN' : log.level === 'ERROR' ? 'ERROR' : 'INFO';
            const source = String(log.source || 'Server').trim().slice(0, 32) || 'Server';
            const message = String(log.message || '').slice(0, 2000);
            if (message.trim()) {
              callbacks.onLog(nodeId, {
                level,
                source,
                message,
                timestamp: typeof log.timestamp === 'number' ? log.timestamp : undefined,
              });
            }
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
        if (ws.nodeId) {
          const conn = this.connections.get(ws.nodeId);
          if (conn && conn.socket === ws) {
            this.connections.delete(ws.nodeId);
            this.rejectPendingForNode(ws.nodeId, 'Backend node bridge disconnected');
            callbacks.onConnectionChanged(ws.nodeId);
          }
        }
      });
    });
  }

  public callRpc(
    nodeId: string,
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<NodeRpcResponse> {
    const conn = this.connections.get(nodeId);
    if (!conn || !conn.socket.authenticated || conn.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(
          'vortexmc-server is not connected for this backend server. Install vortexmc-server on this server to stream logs and execute commands.'
        )
      );
    }

    const id = crypto.randomUUID();
    const sock = conn.socket;

    return new Promise<NodeRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Node bridge action "${action}" timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingRpcs.set(id, { nodeId, resolve, reject, timer });

      try {
        sock.send(JSON.stringify({ type: 'node:rpc', id, action, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error('Failed to send command to node bridge'));
      }
    });
  }

  public static verifyToken(candidate: string, expected: string): boolean {
    return tokensEqualConstantTime(candidate, expected);
  }
}

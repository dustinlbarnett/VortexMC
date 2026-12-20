import net from 'node:net';
import dns from 'node:dns/promises';
import { performance } from 'node:perf_hooks';

export interface SlpResult {
  online: boolean;
  latencyMs: number;
  version: string;
  protocol: number;
  onlinePlayers: number;
  maxPlayers: number;
  motd: string;
  samplePlayers: { id: string; name: string }[];
  error?: string;
}

const MAX_SLP_BUFFER_BYTES = 512 * 1024; // 512 KB hard cap against malformed/oversized responses
const DNS_CACHE_TTL_MS = 60_000;
const MAX_DNS_CACHE_ENTRIES = 128;

const dnsCache = new Map<string, { address: string; expiresAt: number }>();

function isBlockedMetadataOrLinkLocalIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  // Block cloud metadata IP and IPv4 link-local (169.254.0.0/16) and 0.0.0.0
  if (normalized === '0.0.0.0' || normalized.startsWith('169.254.')) {
    return true;
  }
  // Block IPv6 link-local (fe80::/10) and unspecified (::)
  if (normalized === '::' || normalized.startsWith('fe80:') || normalized.startsWith('::ffff:169.254.')) {
    return true;
  }
  return false;
}

async function resolveAndValidateTarget(
  host: string,
  port: number
): Promise<{ hostname: string; address: string }> {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) {
    throw new Error('Invalid server hostname');
  }
  if (!/^[a-zA-Z0-9.:-]+$/.test(trimmed)) {
    throw new Error('Hostname contains invalid characters');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be between 1 and 65535');
  }

  if (net.isIP(trimmed)) {
    if (isBlockedMetadataOrLinkLocalIp(trimmed)) {
      throw new Error('Target IP address is blocked by network policy');
    }
    return { hostname: trimmed, address: trimmed };
  }

  const now = Date.now();
  const cached = dnsCache.get(trimmed.toLowerCase());
  if (cached && cached.expiresAt > now) {
    return { hostname: trimmed, address: cached.address };
  }

  const resolved = await dns.lookup(trimmed);
  if (isBlockedMetadataOrLinkLocalIp(resolved.address)) {
    throw new Error('Resolved target IP address is blocked by network policy');
  }

  if (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
    const oldestKey = dnsCache.keys().next().value;
    if (oldestKey) dnsCache.delete(oldestKey);
  }
  dnsCache.set(trimmed.toLowerCase(), {
    address: resolved.address,
    expiresAt: now + DNS_CACHE_TTL_MS,
  });

  return { hostname: trimmed, address: resolved.address };
}

export async function validateTargetHost(host: string, port: number): Promise<string> {
  const { hostname } = await resolveAndValidateTarget(host, port);
  return hostname;
}

function writeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) {
      temp |= 0x80;
    }
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buf: Buffer, offset: number): { value: number; bytesRead: number } | null {
  let numRead = 0;
  let result = 0;
  let read: number;
  do {
    if (offset + numRead >= buf.length) return null;
    read = buf[offset + numRead];
    const value = read & 0x7f;
    result |= value << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error('VarInt too big');
  } while ((read & 0x80) !== 0);

  return { value: result, bytesRead: numRead };
}

function packPacket(packetId: number, data: Buffer): Buffer {
  const idBuf = writeVarInt(packetId);
  const payload = Buffer.concat([idBuf, data]);
  const lengthBuf = writeVarInt(payload.length);
  return Buffer.concat([lengthBuf, payload]);
}

function extractMotdText(description: unknown): string {
  if (typeof description === 'string') {
    return description.replace(/§[0-9a-fk-or]/gi, '').trim();
  }
  if (description && typeof description === 'object') {
    const obj = description as { text?: string; extra?: unknown[] };
    let text = typeof obj.text === 'string' ? obj.text : '';
    if (Array.isArray(obj.extra)) {
      text += obj.extra.map((part) => extractMotdText(part)).join('');
    }
    return text.replace(/§[0-9a-fk-or]/gi, '').trim();
  }
  return 'Minecraft Server';
}

export async function pingMinecraftServer(
  host: string,
  port: number,
  timeoutMs = 3500
): Promise<SlpResult> {
  let target: { hostname: string; address: string };
  try {
    target = await resolveAndValidateTarget(host, port);
  } catch (err) {
    return {
      online: false,
      latencyMs: 0,
      version: 'Unknown',
      protocol: 0,
      onlinePlayers: 0,
      maxPlayers: 0,
      motd: '',
      samplePlayers: [],
      error: err instanceof Error ? err.message : 'Invalid target host',
    };
  }

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let stage: 'status' | 'ping' = 'status';
    let buffer = Buffer.alloc(0);
    let pingStart = 0;
    let parsedStatus: {
      version: string;
      protocol: number;
      onlinePlayers: number;
      maxPlayers: number;
      motd: string;
      samplePlayers: { id: string; name: string }[];
    } | null = null;

    let deadlineTimer: NodeJS.Timeout | null = null;

    const finish = (result: SlpResult) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      buffer = Buffer.alloc(0);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    // Hard wall-clock deadline protects against slow-trickle responses
    deadlineTimer = setTimeout(() => {
      finish({
        online: false,
        latencyMs: 0,
        version: 'Unknown',
        protocol: 0,
        onlinePlayers: 0,
        maxPlayers: 0,
        motd: '',
        samplePlayers: [],
        error: `Connection timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    socket.setTimeout(timeoutMs);

    socket.on('timeout', () => {
      finish({
        online: false,
        latencyMs: 0,
        version: 'Unknown',
        protocol: 0,
        onlinePlayers: 0,
        maxPlayers: 0,
        motd: '',
        samplePlayers: [],
        error: `Connection timed out after ${timeoutMs}ms`,
      });
    });

    socket.on('error', (err) => {
      finish({
        online: false,
        latencyMs: 0,
        version: 'Unknown',
        protocol: 0,
        onlinePlayers: 0,
        maxPlayers: 0,
        motd: '',
        samplePlayers: [],
        error: err.message,
      });
    });

    const connectStart = performance.now();

    // Connect directly to the pre-validated IP while passing the hostname in the MC handshake
    socket.connect(port, target.address, () => {
      const hostBuf = Buffer.from(target.hostname, 'utf8');
      const hostLen = writeVarInt(hostBuf.length);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);

      const handshakeData = Buffer.concat([
        writeVarInt(767), // Protocol 1.21+
        hostLen,
        hostBuf,
        portBuf,
        writeVarInt(1), // Next state: status
      ]);

      const handshakePacket = packPacket(0x00, handshakeData);
      const statusRequestPacket = packPacket(0x00, Buffer.alloc(0));

      socket.write(Buffer.concat([handshakePacket, statusRequestPacket]));
    });

    socket.on('data', (chunk) => {
      if (buffer.length + chunk.length > MAX_SLP_BUFFER_BYTES) {
        finish({
          online: false,
          latencyMs: 0,
          version: 'Unknown',
          protocol: 0,
          onlinePlayers: 0,
          maxPlayers: 0,
          motd: '',
          samplePlayers: [],
          error: 'SLP response exceeded 512 KB safety limit',
        });
        return;
      }

      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

      try {
        while (buffer.length > 0) {
          const packetLen = readVarInt(buffer, 0);
          if (!packetLen) break;
          if (packetLen.value < 0 || packetLen.value > MAX_SLP_BUFFER_BYTES) {
            throw new Error('Declared SLP packet size out of safe bounds');
          }
          const totalLen = packetLen.bytesRead + packetLen.value;
          if (buffer.length < totalLen) break;

          const packetBody = buffer.subarray(packetLen.bytesRead, totalLen);
          buffer = buffer.subarray(totalLen);

          const packetId = readVarInt(packetBody, 0);
          if (!packetId) continue;
          const data = packetBody.subarray(packetId.bytesRead);

          if (stage === 'status' && packetId.value === 0x00) {
            const jsonLen = readVarInt(data, 0);
            if (!jsonLen) continue;
            if (jsonLen.value < 0 || jsonLen.bytesRead + jsonLen.value > data.length) {
              throw new Error('Malformed SLP JSON string length');
            }
            const jsonStr = data
              .subarray(jsonLen.bytesRead, jsonLen.bytesRead + jsonLen.value)
              .toString('utf8');
            const parsed = JSON.parse(jsonStr);

            parsedStatus = {
              version: parsed?.version?.name || 'Velocity',
              protocol: Number(parsed?.version?.protocol || 0),
              onlinePlayers: Number(parsed?.players?.online || 0),
              maxPlayers: Number(parsed?.players?.max || 0),
              motd: extractMotdText(parsed?.description),
              samplePlayers: Array.isArray(parsed?.players?.sample)
                ? parsed.players.sample.slice(0, 50).map((p: { id?: string; name?: string }) => ({
                    id: String(p.id || ''),
                    name: String(p.name || 'Player'),
                  }))
                : [],
            };

            stage = 'ping';
            pingStart = performance.now();
            const payload = Buffer.alloc(8);
            payload.writeBigInt64BE(BigInt(Date.now()), 0);
            socket.write(packPacket(0x01, payload));
          } else if (stage === 'ping' && packetId.value === 0x01) {
            const rtt = Math.max(1, Math.round((performance.now() - pingStart) * 10) / 10);
            finish({
              online: true,
              latencyMs: rtt,
              ...(parsedStatus || {
                version: 'Velocity',
                protocol: 0,
                onlinePlayers: 0,
                maxPlayers: 0,
                motd: 'Velocity Proxy',
                samplePlayers: [],
              }),
            });
            return;
          }
        }
      } catch (err) {
        if (parsedStatus) {
          const fallbackRtt = Math.max(1, Math.round((performance.now() - connectStart) * 10) / 10);
          finish({
            online: true,
            latencyMs: fallbackRtt,
            ...parsedStatus,
          });
        } else {
          finish({
            online: false,
            latencyMs: 0,
            version: 'Unknown',
            protocol: 0,
            onlinePlayers: 0,
            maxPlayers: 0,
            motd: '',
            samplePlayers: [],
            error: err instanceof Error ? err.message : 'Malformed SLP response',
          });
        }
      }
    });
  });
}

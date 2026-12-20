import type { ConfigBackupPayload } from '../types/velocity';

const MAX_BACKUP_FILE_BYTES = 256 * 1024;

export async function parseConfigBackupFile(file: File): Promise<ConfigBackupPayload> {
  if (file.size > MAX_BACKUP_FILE_BYTES) {
    throw new Error('Backup file is too large (maximum 256 KB)');
  }

  const rawText = await file.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Selected file is not valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Backup file must contain a JSON configuration object');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) {
    throw new Error(`Unsupported backup schema version (${String(obj.schemaVersion)})`);
  }

  let proxy: ConfigBackupPayload['proxy'] = null;
  if (obj.proxy === null) {
    proxy = null;
  } else {
    if (!obj.proxy || typeof obj.proxy !== 'object' || Array.isArray(obj.proxy)) {
      throw new Error('Backup file is missing a valid "proxy" configuration section');
    }

    const rawProxy = obj.proxy as Record<string, unknown>;
    const name =
      typeof rawProxy.name === 'string' && rawProxy.name.trim()
        ? rawProxy.name.trim().slice(0, 64)
        : 'velocity-proxy';
    const host = typeof rawProxy.host === 'string' ? rawProxy.host.trim() : '';
    const port = Number(rawProxy.port);
    const rawInterval = Number(rawProxy.probeIntervalMs ?? 5000);
    const probeIntervalMs = Math.min(
      Math.max(Number.isFinite(rawInterval) ? Math.trunc(rawInterval) : 5000, 5000),
      30_000
    );

    if (!host) {
      throw new Error('Backup proxy configuration is missing a host address');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Backup proxy configuration has an invalid port number');
    }

    proxy = {
      name,
      host,
      port,
      probeIntervalMs,
    };
  }

  const rawBackends = obj.backends === undefined ? [] : obj.backends;
  if (!Array.isArray(rawBackends)) {
    throw new Error('Backup "backends" field must be an array');
  }
  if (rawBackends.length > 100) {
    throw new Error('Backup file exceeds the 100 backend node limit');
  }

  const backends: ConfigBackupPayload['backends'] = rawBackends.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid backend node entry at index ${idx}`);
    }
    const item = entry as Record<string, unknown>;
    const backendName = typeof item.name === 'string' ? item.name.trim() : '';
    const backendHost = typeof item.host === 'string' ? item.host.trim() : '';
    const backendPort = Number(item.port);
    const maxPlayers = Number(item.maxPlayers ?? 0);

    if (!backendName || !backendHost || !Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535) {
      throw new Error(`Backend node entry #${idx + 1} has missing or invalid host/port/name`);
    }

    return {
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : backendName,
      name: backendName,
      host: backendHost,
      port: backendPort,
      maxPlayers: Number.isFinite(maxPlayers) ? Math.max(0, Math.trunc(maxPlayers)) : 0,
    };
  });

  return {
    schemaVersion: 1,
    exportedAt: typeof obj.exportedAt === 'number' ? obj.exportedAt : Date.now(),
    proxy,
    backends,
  };
}

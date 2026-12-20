import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type {
  HangarPlatform,
  HangarProjectSummary,
  HangarVersionInfo,
  InstalledPlugin,
  PendingPluginAction,
} from '../src/types/velocity.ts';

const HANGAR_API_BASE = 'https://hangar.papermc.io/api/v1';
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'hangar.papermc.io',
  'hangarcdn.papermc.io',
  'download.geysermc.org',
  'cdn.modrinth.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'ci.lucko.me',
  'ci.viaversion.com',
  'ci.codemc.io',
]);
const ALLOWED_AVATAR_HOSTS = new Set([
  'hangarcdn.papermc.io',
  'hangar.papermc.io',
  'cdn.modrinth.com',
]);
const ALLOWED_AVATAR_CONTENT_TYPES = new Set([
  'image/webp',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const PLUGINS_DIR = path.resolve(DATA_DIR, 'plugins');
const MANIFEST_PATH = path.resolve(DATA_DIR, 'plugins-manifest.json');
const NODE_PLUGINS_DIR = path.resolve(DATA_DIR, 'node-plugins');
const AVATAR_CACHE_DIR = path.resolve(DATA_DIR, 'avatars');
const MAX_PLUGIN_JAR_BYTES = 64 * 1024 * 1024; // 64 MB safety cap (Geyser is ~48 MiB)
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB cap for plugin icons

const SAFE_SLUG_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SAFE_NODE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const HANGAR_READ_CACHE_TTL_MS = 60_000;
const HANGAR_READ_CACHE_MAX_ENTRIES = 100;
const AVATAR_MEMORY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AVATAR_MEMORY_CACHE_MAX_ENTRIES = 200;

interface AvatarCacheEntry {
  expiresAt: number;
  contentType: string;
  data: Buffer;
}

const avatarMemoryCache = new Map<string, AvatarCacheEntry>();
const avatarInFlight = new Map<string, Promise<{ contentType: string; data: Buffer }>>();

export interface PluginStorageScope {
  nodeId?: string;
}

interface TtlCacheEntry<T> {
  expiresAt: number;
  value: T;
}

const hangarSearchCache = new Map<
  string,
  TtlCacheEntry<{ total: number; projects: HangarProjectSummary[] }>
>();
const hangarSearchInFlight = new Map<
  string,
  Promise<{ total: number; projects: HangarProjectSummary[] }>
>();
const hangarProjectCache = new Map<string, TtlCacheEntry<HangarProjectSummary>>();
const hangarVersionsCache = new Map<string, TtlCacheEntry<HangarVersionInfo[]>>();
const hangarVersionsInFlight = new Map<string, Promise<HangarVersionInfo[]>>();

function resolvePlatform(raw?: string): HangarPlatform {
  return typeof raw === 'string' && raw.trim().toUpperCase() === 'PAPER' ? 'PAPER' : 'VELOCITY';
}

function assertValidNodeId(nodeId: string): string {
  const trimmed = nodeId.trim();
  if (!SAFE_NODE_ID_RE.test(trimmed)) {
    throw new Error('Invalid server node ID');
  }
  return trimmed;
}

function resolveScopePaths(scope?: PluginStorageScope): {
  pluginsDir: string;
  manifestPath: string;
} {
  if (!scope?.nodeId) {
    return { pluginsDir: PLUGINS_DIR, manifestPath: MANIFEST_PATH };
  }
  const safeNodeId = assertValidNodeId(scope.nodeId);
  const pluginsDir = path.resolve(NODE_PLUGINS_DIR, safeNodeId);
  const manifestPath = path.resolve(NODE_PLUGINS_DIR, `${safeNodeId}-manifest.json`);
  if (
    !pluginsDir.startsWith(NODE_PLUGINS_DIR + path.sep) ||
    !manifestPath.startsWith(NODE_PLUGINS_DIR + path.sep)
  ) {
    throw new Error('Node plugin storage path escapes confined directory');
  }
  return { pluginsDir, manifestPath };
}

function readTtlCache<T>(cache: Map<string, TtlCacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeTtlCache<T>(cache: Map<string, TtlCacheEntry<T>>, key: string, value: T): void {
  if (cache.size >= HANGAR_READ_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, { expiresAt: Date.now() + HANGAR_READ_CACHE_TTL_MS, value });
}

function assertValidSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!SAFE_SLUG_RE.test(trimmed)) {
    throw new Error('Invalid Hangar project slug');
  }
  return trimmed;
}

function confinePluginPath(fileName: string, pluginsDir = PLUGINS_DIR): string {
  const cleanName = path.basename(fileName).replace(/[^a-zA-Z0-9._+-]/g, '_');
  if (!cleanName || cleanName === '.' || cleanName === '..') {
    throw new Error('Invalid plugin filename');
  }
  const resolved = path.resolve(pluginsDir, cleanName);
  if (!resolved.startsWith(pluginsDir + path.sep)) {
    throw new Error('Plugin path escapes confined directory');
  }
  return resolved;
}

function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true;
    }
    if (ip.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function validateDownloadUrl(
  rawUrl: string,
  extraAllowedHosts: Set<string> = new Set()
): Promise<string> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Disallowed download URL protocol or credentials for ${parsed.hostname}`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (net.isIP(hostname)) {
    throw new Error(`Direct IP plugin download hosts are disallowed: ${hostname}`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(hostname) && !extraAllowedHosts.has(hostname)) {
    throw new Error(`Disallowed download host: ${hostname}`);
  }
  const resolved = await dns.lookup(hostname, { all: true });
  if (resolved.length === 0 || resolved.some((entry) => isBlockedIp(entry.address))) {
    throw new Error(`Resolved download host ${hostname} is blocked by network policy`);
  }
  return parsed.toString();
}

async function fetchSafeArtifact(
  initialUrl: string,
  extraAllowedHosts: Set<string>
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  const maxRedirects = 6;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validatedUrl = await validateDownloadUrl(currentUrl, extraAllowedHosts);
    const res = await fetch(validatedUrl, {
      headers: { 'User-Agent': 'VortexMC-Dashboard/1.0' },
      redirect: 'manual',
      signal: AbortSignal.timeout(45_000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`Redirect response (${res.status}) missing Location header`);
      }
      currentUrl = new URL(location, validatedUrl).toString();
      continue;
    }

    return { response: res, finalUrl: validatedUrl };
  }

  throw new Error('Too many redirects while downloading plugin JAR');
}

function extractJarFileNameFromHeaders(res: Response, fallback: string): string {
  const disposition = res.headers.get('content-disposition') || '';
  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = path.basename(decodeURIComponent(utf8Match[1].trim()));
      if (decoded.toLowerCase().endsWith('.jar')) return decoded;
    } catch {
      // Ignore malformed encoding
    }
  }
  const plainMatch = disposition.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
  if (plainMatch?.[1]) {
    const candidate = plainMatch[1].trim();
    if (!candidate.startsWith('=?') && candidate.toLowerCase().endsWith('.jar')) {
      return path.basename(candidate);
    }
  }
  return fallback;
}

async function ensureDirs(pluginsDir = PLUGINS_DIR): Promise<void> {
  await fs.mkdir(pluginsDir, { recursive: true });
}

function normalizeAllowedAvatarRemoteUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (net.isIP(hostname) || !ALLOWED_AVATAR_HOSTS.has(hostname)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function toLocalAvatarUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/api/hangar/avatar?')) {
    return trimmed;
  }
  const normalized = normalizeAllowedAvatarRemoteUrl(trimmed);
  if (!normalized) return null;
  return `/api/hangar/avatar?url=${encodeURIComponent(normalized)}`;
}

async function validateAvatarUrl(rawUrl: string): Promise<string> {
  const normalized = normalizeAllowedAvatarRemoteUrl(rawUrl);
  if (!normalized) {
    throw new Error('Disallowed plugin avatar URL');
  }
  const hostname = new URL(normalized).hostname.toLowerCase();
  const resolved = await dns.lookup(hostname, { all: true });
  if (resolved.length === 0 || resolved.some((entry) => isBlockedIp(entry.address))) {
    throw new Error(`Resolved avatar host ${hostname} is blocked by network policy`);
  }
  return normalized;
}

function getAvatarExtensionForMime(contentType: string): string {
  switch (contentType) {
    case 'image/webp':
      return 'webp';
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/avif':
      return 'avif';
    default:
      return 'ico';
  }
}

function getAvatarMimeFromExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'webp':
      return 'image/webp';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'avif':
      return 'image/avif';
    default:
      return 'image/x-icon';
  }
}

function writeAvatarMemoryCache(key: string, contentType: string, data: Buffer): void {
  if (avatarMemoryCache.size >= AVATAR_MEMORY_CACHE_MAX_ENTRIES) {
    const oldestKey = avatarMemoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      avatarMemoryCache.delete(oldestKey);
    }
  }
  avatarMemoryCache.set(key, {
    expiresAt: Date.now() + AVATAR_MEMORY_CACHE_TTL_MS,
    contentType,
    data,
  });
}

export async function fetchHangarAvatar(
  rawUrl: string
): Promise<{ contentType: string; data: Buffer }> {
  const normalizedUrl = normalizeAllowedAvatarRemoteUrl(rawUrl);
  if (!normalizedUrl) {
    throw new Error('Disallowed plugin avatar URL');
  }

  const hash = crypto.createHash('sha256').update(normalizedUrl).digest('hex');
  const memHit = avatarMemoryCache.get(hash);
  if (memHit && Date.now() <= memHit.expiresAt) {
    return { contentType: memHit.contentType, data: memHit.data };
  }
  if (memHit) {
    avatarMemoryCache.delete(hash);
  }

  const existingPromise = avatarInFlight.get(hash);
  if (existingPromise) {
    return existingPromise;
  }

  const reqPromise = (async (): Promise<{ contentType: string; data: Buffer }> => {
    await fs.mkdir(AVATAR_CACHE_DIR, { recursive: true });
    const metaPath = path.resolve(AVATAR_CACHE_DIR, `${hash}.meta.json`);
    if (metaPath.startsWith(AVATAR_CACHE_DIR + path.sep)) {
      try {
        const metaRaw = await fs.readFile(metaPath, 'utf8');
        const meta = JSON.parse(metaRaw) as { ext?: string; contentType?: string };
        const ext = typeof meta.ext === 'string' && /^[a-z0-9]{2,5}$/.test(meta.ext) ? meta.ext : '';
        const contentType =
          typeof meta.contentType === 'string' && ALLOWED_AVATAR_CONTENT_TYPES.has(meta.contentType)
            ? meta.contentType
            : ext
            ? getAvatarMimeFromExtension(ext)
            : '';
        if (ext && contentType) {
          const filePath = path.resolve(AVATAR_CACHE_DIR, `${hash}.${ext}`);
          if (filePath.startsWith(AVATAR_CACHE_DIR + path.sep)) {
            const diskData = await fs.readFile(filePath);
            if (diskData.length > 0 && diskData.length <= MAX_AVATAR_BYTES) {
              writeAvatarMemoryCache(hash, contentType, diskData);
              return { contentType, data: diskData };
            }
          }
        }
      } catch {
        // Cache miss on disk
      }
    }

    let currentUrl = normalizedUrl;
    let res: Response | null = null;
    const maxRedirects = 4;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const validatedUrl = await validateAvatarUrl(currentUrl);
      const attempt = await fetch(validatedUrl, {
        headers: {
          Accept: 'image/webp,image/png,image/jpeg,image/gif,image/avif,*/*;q=0.5',
          'User-Agent': 'VortexMC-Dashboard/1.0',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });

      if (attempt.status >= 300 && attempt.status < 400) {
        const location = attempt.headers.get('location');
        await attempt.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new Error(`Avatar redirect (${attempt.status}) missing Location header`);
        }
        currentUrl = new URL(location, validatedUrl).toString();
        continue;
      }

      res = attempt;
      break;
    }

    if (!res) {
      throw new Error('Too many redirects while fetching plugin avatar');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Upstream avatar request failed (${res.status})`);
    }

    const rawContentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_AVATAR_CONTENT_TYPES.has(rawContentType)) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Unsupported avatar content type: ${rawContentType || 'unknown'}`);
    }

    const declaredLength = Number(res.headers.get('content-length') || '0');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_AVATAR_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error('Plugin avatar exceeds maximum size limit');
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const reader = res.body?.getReader();
    if (!reader) {
      throw new Error('Upstream avatar response had no body');
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      totalBytes += chunk.length;
      if (totalBytes > MAX_AVATAR_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Plugin avatar exceeds maximum size limit');
      }
      chunks.push(chunk);
    }

    const data = Buffer.concat(chunks, totalBytes);
    if (data.length === 0) {
      throw new Error('Upstream avatar response was empty');
    }

    const ext = getAvatarExtensionForMime(rawContentType);
    const filePath = path.resolve(AVATAR_CACHE_DIR, `${hash}.${ext}`);
    if (filePath.startsWith(AVATAR_CACHE_DIR + path.sep) && metaPath.startsWith(AVATAR_CACHE_DIR + path.sep)) {
      await Promise.all([
        fs.writeFile(filePath, data),
        fs.writeFile(metaPath, JSON.stringify({ ext, contentType: rawContentType }), 'utf8'),
      ]).catch(() => undefined);
    }

    writeAvatarMemoryCache(hash, rawContentType, data);
    return { contentType: rawContentType, data };
  })().finally(() => {
    avatarInFlight.delete(hash);
  });

  avatarInFlight.set(hash, reqPromise);
  return reqPromise;
}

async function readManifest(scope?: PluginStorageScope): Promise<InstalledPlugin[]> {
  const { pluginsDir, manifestPath } = resolveScopePaths(scope);
  await ensureDirs(pluginsDir);
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((entry: InstalledPlugin) => ({
      ...entry,
      avatarUrl: toLocalAvatarUrl(entry.avatarUrl),
    }));
  } catch {
    return [];
  }
}

async function writeManifest(plugins: InstalledPlugin[], scope?: PluginStorageScope): Promise<void> {
  const { pluginsDir, manifestPath } = resolveScopePaths(scope);
  await ensureDirs(pluginsDir);
  await fs.writeFile(manifestPath, JSON.stringify(plugins, null, 2), 'utf8');
}

export async function getAllNodePluginManifests(
  allowedNodeIds?: string[]
): Promise<Record<string, InstalledPlugin[]>> {
  const result: Record<string, InstalledPlugin[]> = {};
  let entries: string[];
  try {
    entries = await fs.readdir(NODE_PLUGINS_DIR);
  } catch {
    return result;
  }

  const allowedSet = allowedNodeIds ? new Set(allowedNodeIds) : null;
  for (const entry of entries) {
    if (!entry.endsWith('-manifest.json')) continue;
    const nodeId = entry.slice(0, -'-manifest.json'.length);
    if (!SAFE_NODE_ID_RE.test(nodeId)) continue;
    if (allowedSet && !allowedSet.has(nodeId)) continue;
    result[nodeId] = await readManifest({ nodeId }).catch(() => []);
  }
  return result;
}

export async function deleteNodePluginsStorage(nodeId: string): Promise<void> {
  const { pluginsDir, manifestPath } = resolveScopePaths({ nodeId });
  await fs.rm(pluginsDir, { recursive: true, force: true }).catch(() => undefined);
  await fs.unlink(manifestPath).catch(() => undefined);
}

export async function searchHangarProjects(params: {
  q?: string;
  sort?: string;
  category?: string;
  platform?: HangarPlatform | string;
  limit?: number;
  offset?: number;
}): Promise<{ total: number; projects: HangarProjectSummary[] }> {
  const platform = resolvePlatform(params.platform);
  const url = new URL(`${HANGAR_API_BASE}/projects`);
  url.searchParams.set('platform', platform);
  url.searchParams.set('limit', String(Math.min(Math.max(params.limit ?? 18, 1), 50)));
  url.searchParams.set('offset', String(Math.max(params.offset ?? 0, 0)));

  const allowedSorts = new Set([
    '-downloads',
    '-stars',
    '-updated',
    '-recent_downloads',
    '-views',
    '-newest',
  ]);
  const sort = params.sort && allowedSorts.has(params.sort) ? params.sort : '-downloads';
  url.searchParams.set('sort', sort);

  if (params.q && params.q.trim()) {
    url.searchParams.set('q', params.q.trim().slice(0, 100));
  }
  if (params.category && params.category !== 'all') {
    url.searchParams.set('category', params.category.trim().slice(0, 40));
  }

  const cacheKey = url.toString();
  const cached = readTtlCache(hangarSearchCache, cacheKey);
  if (cached) {
    return cached;
  }
  const existingReq = hangarSearchInFlight.get(cacheKey);
  if (existingReq) {
    return existingReq;
  }

  const reqPromise = (async () => {
    const res = await fetch(cacheKey, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'VortexMC-Dashboard/1.0',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`Hangar API responded with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      pagination?: { count?: number };
      result?: Array<{
        id: number;
        name: string;
        namespace?: { owner?: string; slug?: string };
        category?: string;
        description?: string;
        stats?: { downloads?: number; recentDownloads?: number; stars?: number };
        lastUpdated?: string;
        avatarUrl?: string;
        supportedPlatforms?: Partial<Record<HangarPlatform, string[]>>;
        settings?: { tags?: string[] };
      }>;
    };

    const projects: HangarProjectSummary[] = (data.result || []).map((item) => ({
      id: item.id,
      name: item.name,
      slug: item.namespace?.slug || item.name,
      owner: item.namespace?.owner || 'Unknown',
      category: item.category || 'misc',
      description: item.description || 'No description provided.',
      downloads: item.stats?.downloads ?? 0,
      recentDownloads: item.stats?.recentDownloads ?? 0,
      stars: item.stats?.stars ?? 0,
      lastUpdated: item.lastUpdated || new Date().toISOString(),
      avatarUrl: toLocalAvatarUrl(item.avatarUrl),
      supportedVelocityVersions: item.supportedPlatforms?.[platform] || [],
      tags: item.settings?.tags || [],
    }));

    const result = {
      total: data.pagination?.count ?? projects.length,
      projects,
    };
    writeTtlCache(hangarSearchCache, cacheKey, result);
    return result;
  })().finally(() => {
    hangarSearchInFlight.delete(cacheKey);
  });

  hangarSearchInFlight.set(cacheKey, reqPromise);
  return reqPromise;
}

export async function getHangarProjectDetails(
  slug: string,
  options?: { bypassCache?: boolean; platform?: HangarPlatform | string }
): Promise<HangarProjectSummary> {
  const safeSlug = assertValidSlug(slug);
  const platform = resolvePlatform(options?.platform);
  const cacheKey = `${platform}:${safeSlug.toLowerCase()}`;
  if (!options?.bypassCache) {
    const cached = readTtlCache(hangarProjectCache, cacheKey);
    if (cached) return cached;
  }

  const res = await fetch(`${HANGAR_API_BASE}/projects/${encodeURIComponent(safeSlug)}`, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'VortexMC-Dashboard/1.0',
    },
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    throw new Error(`Hangar project lookup failed (${res.status})`);
  }

  const item = (await res.json()) as {
    id: number;
    name: string;
    namespace?: { owner?: string; slug?: string };
    category?: string;
    description?: string;
    stats?: { downloads?: number; recentDownloads?: number; stars?: number };
    lastUpdated?: string;
    avatarUrl?: string;
    supportedPlatforms?: Partial<Record<HangarPlatform, string[]>>;
    settings?: { tags?: string[] };
  };

  const summary: HangarProjectSummary = {
    id: item.id,
    name: item.name,
    slug: item.namespace?.slug || safeSlug,
    owner: item.namespace?.owner || 'Unknown',
    category: item.category || 'misc',
    description: item.description || 'No description provided.',
    downloads: item.stats?.downloads ?? 0,
    recentDownloads: item.stats?.recentDownloads ?? 0,
    stars: item.stats?.stars ?? 0,
    lastUpdated: item.lastUpdated || new Date().toISOString(),
    avatarUrl: toLocalAvatarUrl(item.avatarUrl),
    supportedVelocityVersions: item.supportedPlatforms?.[platform] || [],
    tags: item.settings?.tags || [],
  };
  writeTtlCache(hangarProjectCache, cacheKey, summary);
  return summary;
}

interface HangarDownloadEntry {
  fileInfo?: { name?: string; sizeBytes?: number; sha256Hash?: string };
  downloadUrl?: string | null;
  externalUrl?: string | null;
}

export async function getHangarProjectVersions(
  slug: string,
  limit = 12,
  options?: { bypassCache?: boolean; channel?: string; platform?: HangarPlatform | string }
): Promise<HangarVersionInfo[]> {
  const safeSlug = assertValidSlug(slug);
  const platform = resolvePlatform(options?.platform);
  const clampedLimit = Math.min(Math.max(limit, 1), 25);
  const channel = options?.channel?.trim() ? options.channel.trim().slice(0, 40) : '';
  const cacheKey = `${platform}:${safeSlug.toLowerCase()}:${clampedLimit}:${channel.toLowerCase() || '*'}`;

  if (!options?.bypassCache) {
    const cached = readTtlCache(hangarVersionsCache, cacheKey);
    if (cached) return cached;
    const existingReq = hangarVersionsInFlight.get(cacheKey);
    if (existingReq) return existingReq;
  }

  const urlObj = new URL(`${HANGAR_API_BASE}/projects/${encodeURIComponent(safeSlug)}/versions`);
  urlObj.searchParams.set('platform', platform);
  urlObj.searchParams.set('limit', String(clampedLimit));
  if (channel) {
    urlObj.searchParams.set('channel', channel);
  }
  const url = urlObj.toString();

  const reqPromise = (async () => {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'VortexMC-Dashboard/1.0',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch versions from Hangar (${res.status})`);
    }

    const data = (await res.json()) as {
      result?: Array<{
        id: number;
        name: string;
        createdAt: string;
        description?: string;
        author?: string;
        channel?: { name?: string; color?: string };
        downloads?: Partial<Record<HangarPlatform, HangarDownloadEntry>>;
        pluginDependencies?: Partial<
          Record<HangarPlatform, Array<{ name: string; required?: boolean }>>
        >;
      }>;
    };

    const versions = (data.result || []).map((v) => {
      const dl = v.downloads?.[platform];
      return {
        id: v.id,
        name: v.name,
        createdAt: v.createdAt,
        description: v.description || '',
        author: v.author || 'Unknown',
        channelName: v.channel?.name || 'Release',
        channelColor: v.channel?.color || '#10b981',
        fileName: dl?.fileInfo?.name || null,
        sizeBytes: dl?.fileInfo?.sizeBytes ?? null,
        sha256Hash: dl?.fileInfo?.sha256Hash || null,
        downloadUrl: dl?.downloadUrl || null,
        externalUrl: dl?.externalUrl || null,
        dependencies: (v.pluginDependencies?.[platform] || []).map((d) => ({
          name: d.name,
          required: Boolean(d.required),
        })),
      };
    });
    writeTtlCache(hangarVersionsCache, cacheKey, versions);
    return versions;
  })().finally(() => {
    hangarVersionsInFlight.delete(cacheKey);
  });

  if (!options?.bypassCache) {
    hangarVersionsInFlight.set(cacheKey, reqPromise);
  }
  return reqPromise;
}

function pickBestInstallableVersion(versions: HangarVersionInfo[]): HangarVersionInfo | undefined {
  return versions.find((v) => Boolean(v.downloadUrl || v.externalUrl)) || versions[0];
}

function normalizeComparableVersion(version: string | null | undefined): string {
  return (version || '').trim().replace(/^v(?=\d)/i, '').toLowerCase();
}

export async function getHangarProjectVersionsWithReleases(
  slug: string,
  limit = 15,
  options?: { bypassCache?: boolean; platform?: HangarPlatform | string }
): Promise<HangarVersionInfo[]> {
  const [recentVersions, releaseVersions] = await Promise.all([
    getHangarProjectVersions(slug, limit, options),
    getHangarProjectVersions(slug, 5, { ...options, channel: 'Release' }).catch(() => []),
  ]);
  if (releaseVersions.length === 0) return recentVersions;

  const seenIds = new Set(recentVersions.map((v) => v.id));
  const merged = [...recentVersions];
  for (const rel of releaseVersions) {
    if (!seenIds.has(rel.id)) {
      seenIds.add(rel.id);
      merged.push(rel);
    }
  }
  merged.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return merged;
}

export async function resolveTargetLatestVersion(
  slug: string,
  installedChannel?: string | null,
  options?: { bypassCache?: boolean; platform?: HangarPlatform | string }
): Promise<{
  latest: HangarVersionInfo | undefined;
  targetChannel: string;
}> {
  const bypassCache = Boolean(options?.bypassCache);
  const platform = resolvePlatform(options?.platform);
  const cleanChannel = installedChannel?.trim() || 'Release';
  const wantsReleaseOnly = !installedChannel?.trim() || cleanChannel.toLowerCase() === 'release';

  if (wantsReleaseOnly) {
    const releaseVersions = await getHangarProjectVersions(slug, 5, {
      bypassCache,
      channel: 'Release',
      platform,
    });
    const latestRelease = pickBestInstallableVersion(releaseVersions);
    if (latestRelease) {
      return { latest: latestRelease, targetChannel: latestRelease.channelName };
    }

    // Only fall back to non-release builds if the Hangar project has no Release channel builds at all
    const anyVersions = await getHangarProjectVersions(slug, 15, { bypassCache, platform });
    const fallback = pickBestInstallableVersion(anyVersions);
    return {
      latest: fallback,
      targetChannel: fallback?.channelName || cleanChannel,
    };
  }

  // Non-release channel (e.g., Snapshot, Beta, Alpha): check same channel and check if a newer Release superseded it
  const [channelVersions, releaseVersions] = await Promise.all([
    getHangarProjectVersions(slug, 5, { bypassCache, channel: cleanChannel, platform }),
    getHangarProjectVersions(slug, 3, { bypassCache, channel: 'Release', platform }).catch(() => []),
  ]);

  const latestInChannel = pickBestInstallableVersion(channelVersions);
  const latestRelease = pickBestInstallableVersion(releaseVersions);

  if (latestRelease && latestInChannel) {
    const relTs = Date.parse(latestRelease.createdAt);
    const chanTs = Date.parse(latestInChannel.createdAt);
    if (Number.isFinite(relTs) && Number.isFinite(chanTs) && relTs > chanTs) {
      return { latest: latestRelease, targetChannel: latestRelease.channelName };
    }
  }

  if (latestInChannel) {
    return { latest: latestInChannel, targetChannel: latestInChannel.channelName };
  }
  if (latestRelease) {
    return { latest: latestRelease, targetChannel: latestRelease.channelName };
  }

  const anyVersions = await getHangarProjectVersions(slug, 15, { bypassCache, platform });
  const fallback = pickBestInstallableVersion(anyVersions);
  return {
    latest: fallback,
    targetChannel: fallback?.channelName || cleanChannel,
  };
}

export async function getInstalledPlugins(scope?: PluginStorageScope): Promise<InstalledPlugin[]> {
  return readManifest(scope);
}

export async function installHangarPlugin(
  slug: string,
  requestedVersion?: string,
  options?: { preferredChannel?: string; platform?: HangarPlatform | string; nodeId?: string }
): Promise<{ plugin: InstalledPlugin; allPlugins: InstalledPlugin[] }> {
  const safeSlug = assertValidSlug(slug);
  const platform = resolvePlatform(options?.platform ?? (options?.nodeId ? 'PAPER' : 'VELOCITY'));
  const scope: PluginStorageScope | undefined = options?.nodeId
    ? { nodeId: options.nodeId }
    : undefined;
  const { pluginsDir } = resolveScopePaths(scope);
  const platformLabel = platform === 'PAPER' ? 'Paper/Minecraft' : 'Velocity';

  let chosen: HangarVersionInfo | undefined;
  let latestVersion: string;
  let details: HangarProjectSummary;

  if (requestedVersion) {
    const [projectDetails, versions] = await Promise.all([
      getHangarProjectDetails(safeSlug, { platform }),
      getHangarProjectVersionsWithReleases(safeSlug, 20, { platform }),
    ]);
    details = projectDetails;
    chosen = versions.find((v) => v.name === requestedVersion);
    if (!chosen) {
      throw new Error(
        `Requested version ${requestedVersion} was not found on Hangar for ${safeSlug} (${platformLabel})`
      );
    }
    const targetLatest = await resolveTargetLatestVersion(safeSlug, chosen.channelName, { platform });
    latestVersion = targetLatest.latest?.name || chosen.name;
  } else {
    const [projectDetails, targetLatest] = await Promise.all([
      getHangarProjectDetails(safeSlug, { platform }),
      resolveTargetLatestVersion(safeSlug, options?.preferredChannel || 'Release', {
        bypassCache: true,
        platform,
      }),
    ]);
    details = projectDetails;
    chosen = targetLatest.latest;
    if (!chosen) {
      throw new Error(`No ${platformLabel}-compatible versions found on Hangar for ${safeSlug}`);
    }
    latestVersion = chosen.name;
  }

  const extraAllowedHosts = new Set<string>();
  if (chosen.externalUrl) {
    try {
      const extUrl = new URL(chosen.externalUrl);
      if (extUrl.protocol === 'https:' && !net.isIP(extUrl.hostname)) {
        extraAllowedHosts.add(extUrl.hostname.toLowerCase());
      }
    } catch {
      // Ignore malformed externalUrl
    }
  }

  const fallbackJarName = `${safeSlug}-${chosen.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.jar`;
  let targetPath = confinePluginPath(chosen.fileName || fallbackJarName, pluginsDir);
  let actualSizeBytes = chosen.sizeBytes ?? 0;
  let actualSha256 = chosen.sha256Hash;

  // Download from Hangar download endpoint (or direct Hangar CDN / verified externalUrl)
  const downloadTarget =
    chosen.downloadUrl ||
    `${HANGAR_API_BASE}/projects/${encodeURIComponent(safeSlug)}/versions/${encodeURIComponent(
      chosen.name
    )}/${platform}/download`;

  const { response: dlRes } = await fetchSafeArtifact(downloadTarget, extraAllowedHosts);

  if (dlRes.ok) {
    const resolvedFileName =
      chosen.fileName || extractJarFileNameFromHeaders(dlRes, fallbackJarName);
    targetPath = confinePluginPath(
      resolvedFileName.toLowerCase().endsWith('.jar') ? resolvedFileName : `${resolvedFileName}.jar`,
      pluginsDir
    );

    const declaredLength = Number(dlRes.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PLUGIN_JAR_BYTES) {
      await dlRes.body?.cancel().catch(() => undefined);
      throw new Error('Plugin artifact exceeds 64 MB safety limit');
    }

    await ensureDirs(pluginsDir);
    const tempPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
    const hasher = crypto.createHash('sha256');
    let downloadedBytes = 0;
    let checkedMagic = false;

    const handle = await fs.open(tempPath, 'w');
    try {
      if (dlRes.body) {
        const reader = dlRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (!checkedMagic) {
            if (value.byteLength < 2 || value[0] !== 0x50 || value[1] !== 0x4b) {
              await reader.cancel().catch(() => undefined);
              throw new Error(
                'Download URL did not return a valid JAR archive (expected ZIP/JAR binary)'
              );
            }
            checkedMagic = true;
          }
          downloadedBytes += value.byteLength;
          if (downloadedBytes > MAX_PLUGIN_JAR_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new Error('Plugin artifact exceeds 64 MB safety limit');
          }
          hasher.update(value);
          await handle.write(value);
        }
      }
      await handle.close();

      if (downloadedBytes === 0) {
        throw new Error('Downloaded plugin archive was empty');
      }

      actualSizeBytes = downloadedBytes;
      actualSha256 = hasher.digest('hex');

      if (chosen.sha256Hash && actualSha256 !== chosen.sha256Hash.toLowerCase()) {
        throw new Error('SHA-256 verification failed for downloaded plugin JAR');
      }

      await fs.rename(tempPath, targetPath);
    } catch (err) {
      await handle.close().catch(() => undefined);
      await fs.unlink(tempPath).catch(() => undefined);
      throw err;
    }
  } else if (chosen.externalUrl) {
    throw new Error(
      `This version uses an external download link on Hangar (${chosen.externalUrl}) that returned HTTP ${dlRes.status}.`
    );
  } else {
    throw new Error(`Failed to download plugin JAR from Hangar (HTTP ${dlRes.status})`);
  }

  const current = await readManifest(scope);
  const existing = current.find((p) => p.slug.toLowerCase() === safeSlug.toLowerCase());

  // Clean up old jar if replacing version
  if (existing && existing.fileName !== path.basename(targetPath)) {
    const oldPaths = [
      confinePluginPath(existing.fileName, pluginsDir),
      confinePluginPath(`${existing.fileName}.disabled`, pluginsDir),
    ];
    for (const p of oldPaths) {
      await fs.unlink(p).catch(() => undefined);
    }
  }

  const installedRecord: InstalledPlugin = {
    slug: details.slug,
    name: details.name,
    owner: details.owner,
    installedVersion: chosen.name,
    latestVersion,
    updateAvailable:
      normalizeComparableVersion(chosen.name) !== normalizeComparableVersion(latestVersion),
    channel: chosen.channelName,
    fileName: path.basename(targetPath),
    sizeBytes: actualSizeBytes,
    sha256Hash: actualSha256,
    enabled: existing ? existing.enabled : true,
    category: details.category,
    description: details.description,
    avatarUrl: toLocalAvatarUrl(details.avatarUrl),
    hangarUrl: `https://hangar.papermc.io/${encodeURIComponent(details.owner)}/${encodeURIComponent(
      details.slug
    )}`,
    installedAt: Date.now(),
    lastCheckedAt: Date.now(),
  };

  if (!installedRecord.enabled) {
    await fs.rename(
      targetPath,
      confinePluginPath(`${installedRecord.fileName}.disabled`, pluginsDir)
    );
  }

  const nextList = [
    installedRecord,
    ...current.filter((p) => p.slug.toLowerCase() !== safeSlug.toLowerCase()),
  ];
  await writeManifest(nextList, scope);

  return { plugin: installedRecord, allPlugins: nextList };
}

export async function togglePluginEnabled(
  slug: string,
  enabled: boolean,
  scope?: PluginStorageScope
): Promise<{ plugin: InstalledPlugin; allPlugins: InstalledPlugin[] }> {
  const safeSlug = assertValidSlug(slug);
  const { pluginsDir } = resolveScopePaths(scope);
  const current = await readManifest(scope);
  const index = current.findIndex((p) => p.slug.toLowerCase() === safeSlug.toLowerCase());
  if (index === -1) {
    throw new Error(`Plugin ${safeSlug} is not installed`);
  }

  const plugin = current[index];
  const activePath = confinePluginPath(plugin.fileName, pluginsDir);
  const disabledPath = confinePluginPath(`${plugin.fileName}.disabled`, pluginsDir);

  if (enabled && !plugin.enabled) {
    await fs.rename(disabledPath, activePath).catch(() => undefined);
  } else if (!enabled && plugin.enabled) {
    await fs.rename(activePath, disabledPath).catch(() => undefined);
  }

  const updated: InstalledPlugin = {
    ...plugin,
    enabled,
    pendingAction: plugin.pendingAction ?? null,
    pendingPreviousVersion: plugin.pendingPreviousVersion ?? null,
  };
  const nextList = [...current];
  nextList[index] = updated;
  await writeManifest(nextList, scope);
  return { plugin: updated, allPlugins: nextList };
}

export async function setPluginPendingAction(
  slug: string,
  pendingAction: PendingPluginAction | null,
  pendingPreviousVersion: string | null = null,
  scope?: PluginStorageScope
): Promise<InstalledPlugin[]> {
  const safeSlug = assertValidSlug(slug);
  const current = await readManifest(scope);
  let changed = false;
  const nextList = current.map((p) => {
    if (p.slug.toLowerCase() !== safeSlug.toLowerCase()) return p;
    changed = true;
    return {
      ...p,
      pendingAction,
      pendingPreviousVersion: pendingAction === 'update' ? pendingPreviousVersion : null,
    };
  });
  if (changed) {
    await writeManifest(nextList, scope);
  }
  return nextList;
}

export async function clearAllPendingPluginActions(scope?: PluginStorageScope): Promise<{
  changed: boolean;
  plugins: InstalledPlugin[];
}> {
  const current = await readManifest(scope);
  let changed = false;
  const nextList = current.map((p) => {
    if (!p.pendingAction && !p.pendingPreviousVersion) return p;
    changed = true;
    return {
      ...p,
      pendingAction: null,
      pendingPreviousVersion: null,
    };
  });
  if (changed) {
    await writeManifest(nextList, scope);
  }
  return { changed, plugins: nextList };
}

export async function uninstallPlugin(
  slug: string,
  scope?: PluginStorageScope
): Promise<{ removedPlugin: InstalledPlugin; allPlugins: InstalledPlugin[] }> {
  const safeSlug = assertValidSlug(slug);
  const { pluginsDir } = resolveScopePaths(scope);
  const current = await readManifest(scope);
  const target = current.find((p) => p.slug.toLowerCase() === safeSlug.toLowerCase());
  if (!target) {
    throw new Error(`Plugin ${safeSlug} is not installed`);
  }

  await fs.unlink(confinePluginPath(target.fileName, pluginsDir)).catch(() => undefined);
  await fs.unlink(confinePluginPath(`${target.fileName}.disabled`, pluginsDir)).catch(() => undefined);

  const nextList = current.filter((p) => p.slug.toLowerCase() !== safeSlug.toLowerCase());
  await writeManifest(nextList, scope);
  return { removedPlugin: target, allPlugins: nextList };
}

export async function readPluginBinaryForBridge(
  plugin: InstalledPlugin,
  scope?: PluginStorageScope
): Promise<{
  fileName: string;
  contentBase64: string;
  sha256: string;
} | null> {
  const { pluginsDir } = resolveScopePaths(scope);
  const primary = confinePluginPath(
    plugin.enabled ? plugin.fileName : `${plugin.fileName}.disabled`,
    pluginsDir
  );
  const fallback = confinePluginPath(
    plugin.enabled ? `${plugin.fileName}.disabled` : plugin.fileName,
    pluginsDir
  );
  const target = await fs
    .access(primary)
    .then(() => primary)
    .catch(() =>
      fs
        .access(fallback)
        .then(() => fallback)
        .catch(() => null)
    );
  if (!target) return null;

  const bytes = await fs.readFile(target);
  if (bytes.length > MAX_PLUGIN_JAR_BYTES) {
    throw new Error(`Plugin JAR ${plugin.fileName} exceeds maximum bridge transfer size`);
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    fileName: plugin.fileName,
    contentBase64: bytes.toString('base64'),
    sha256,
  };
}

export async function checkAllPluginUpdates(options?: {
  platform?: HangarPlatform | string;
  nodeId?: string;
}): Promise<InstalledPlugin[]> {
  const scope: PluginStorageScope | undefined = options?.nodeId
    ? { nodeId: options.nodeId }
    : undefined;
  const platform = resolvePlatform(options?.platform ?? (options?.nodeId ? 'PAPER' : 'VELOCITY'));
  const current = await readManifest(scope);
  if (current.length === 0) return current;

  const updated: InstalledPlugin[] = new Array(current.length);
  const CONCURRENCY = 4;

  for (let i = 0; i < current.length; i += CONCURRENCY) {
    const batch = current.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (plugin) => {
        try {
          const effectiveChannel =
            plugin.channel?.trim() ||
            (/snapshot/i.test(plugin.installedVersion) ? 'Snapshot' : 'Release');
          const { latest } = await resolveTargetLatestVersion(plugin.slug, effectiveChannel, {
            bypassCache: true,
            platform,
          });
          const latestVersion = latest?.name || plugin.latestVersion;
          const updateAvailable = Boolean(
            latestVersion &&
              normalizeComparableVersion(latestVersion) !==
                normalizeComparableVersion(plugin.installedVersion)
          );
          return {
            ...plugin,
            latestVersion,
            updateAvailable,
            lastCheckedAt: Date.now(),
          };
        } catch {
          return { ...plugin, lastCheckedAt: Date.now() };
        }
      })
    );
    for (let j = 0; j < results.length; j++) {
      updated[i + j] = results[j];
    }
  }

  await writeManifest(updated, scope);
  return updated;
}

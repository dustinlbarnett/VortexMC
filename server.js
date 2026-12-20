// server.ts
import http from "node:http";
import path2 from "node:path";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";

// server/hangarService.ts
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
var HANGAR_API_BASE = "https://hangar.papermc.io/api/v1";
var ALLOWED_DOWNLOAD_HOSTS = /* @__PURE__ */ new Set(["hangar.papermc.io", "hangarcdn.papermc.io"]);
var DATA_DIR = path.resolve(process.cwd(), "data");
var PLUGINS_DIR = path.resolve(DATA_DIR, "plugins");
var MANIFEST_PATH = path.resolve(DATA_DIR, "plugins-manifest.json");
var MAX_PLUGIN_JAR_BYTES = 50 * 1024 * 1024;
var SAFE_SLUG_RE = /^[a-zA-Z0-9_-]{1,80}$/;
function assertValidSlug(slug) {
  const trimmed = slug.trim();
  if (!SAFE_SLUG_RE.test(trimmed)) {
    throw new Error("Invalid Hangar project slug");
  }
  return trimmed;
}
function confinePluginPath(fileName) {
  const cleanName = path.basename(fileName).replace(/[^a-zA-Z0-9._+-]/g, "_");
  if (!cleanName || cleanName === "." || cleanName === "..") {
    throw new Error("Invalid plugin filename");
  }
  const resolved = path.resolve(PLUGINS_DIR, cleanName);
  if (!resolved.startsWith(PLUGINS_DIR + path.sep)) {
    throw new Error("Plugin path escapes confined directory");
  }
  return resolved;
}
function validateDownloadUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error(`Disallowed download host: ${parsed.hostname}`);
  }
  return parsed.toString();
}
async function ensureDirs() {
  await fs.mkdir(PLUGINS_DIR, { recursive: true });
}
async function readManifest() {
  await ensureDirs();
  try {
    const raw = await fs.readFile(MANIFEST_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
async function writeManifest(plugins) {
  await ensureDirs();
  await fs.writeFile(MANIFEST_PATH, JSON.stringify(plugins, null, 2), "utf8");
}
async function searchHangarProjects(params) {
  const url = new URL(`${HANGAR_API_BASE}/projects`);
  url.searchParams.set("platform", "VELOCITY");
  url.searchParams.set("limit", String(Math.min(Math.max(params.limit ?? 18, 1), 50)));
  url.searchParams.set("offset", String(Math.max(params.offset ?? 0, 0)));
  const allowedSorts = /* @__PURE__ */ new Set([
    "-downloads",
    "-stars",
    "-updated",
    "-recent_downloads",
    "-views",
    "-newest"
  ]);
  const sort = params.sort && allowedSorts.has(params.sort) ? params.sort : "-downloads";
  url.searchParams.set("sort", sort);
  if (params.q && params.q.trim()) {
    url.searchParams.set("q", params.q.trim().slice(0, 100));
  }
  if (params.category && params.category !== "all") {
    url.searchParams.set("category", params.category.trim().slice(0, 40));
  }
  const res = await fetch(url.toString(), {
    headers: {
      Accept: "application/json",
      "User-Agent": "VelocityManager-Dashboard/1.0"
    },
    signal: AbortSignal.timeout(1e4)
  });
  if (!res.ok) {
    throw new Error(`Hangar API responded with HTTP ${res.status}`);
  }
  const data = await res.json();
  const projects = (data.result || []).map((item) => ({
    id: item.id,
    name: item.name,
    slug: item.namespace?.slug || item.name,
    owner: item.namespace?.owner || "Unknown",
    category: item.category || "misc",
    description: item.description || "No description provided.",
    downloads: item.stats?.downloads ?? 0,
    recentDownloads: item.stats?.recentDownloads ?? 0,
    stars: item.stats?.stars ?? 0,
    lastUpdated: item.lastUpdated || (/* @__PURE__ */ new Date()).toISOString(),
    avatarUrl: item.avatarUrl || null,
    supportedVelocityVersions: item.supportedPlatforms?.VELOCITY || [],
    tags: item.settings?.tags || []
  }));
  return {
    total: data.pagination?.count ?? projects.length,
    projects
  };
}
async function getHangarProjectDetails(slug) {
  const safeSlug = assertValidSlug(slug);
  const res = await fetch(`${HANGAR_API_BASE}/projects/${encodeURIComponent(safeSlug)}`, {
    headers: {
      Accept: "application/json",
      "User-Agent": "VelocityManager-Dashboard/1.0"
    },
    signal: AbortSignal.timeout(1e4)
  });
  if (!res.ok) {
    throw new Error(`Hangar project lookup failed (${res.status})`);
  }
  const item = await res.json();
  return {
    id: item.id,
    name: item.name,
    slug: item.namespace?.slug || safeSlug,
    owner: item.namespace?.owner || "Unknown",
    category: item.category || "misc",
    description: item.description || "No description provided.",
    downloads: item.stats?.downloads ?? 0,
    recentDownloads: item.stats?.recentDownloads ?? 0,
    stars: item.stats?.stars ?? 0,
    lastUpdated: item.lastUpdated || (/* @__PURE__ */ new Date()).toISOString(),
    avatarUrl: item.avatarUrl || null,
    supportedVelocityVersions: item.supportedPlatforms?.VELOCITY || [],
    tags: item.settings?.tags || []
  };
}
async function getHangarProjectVersions(slug, limit = 12) {
  const safeSlug = assertValidSlug(slug);
  const url = `${HANGAR_API_BASE}/projects/${encodeURIComponent(safeSlug)}/versions?platform=VELOCITY&limit=${Math.min(
    Math.max(limit, 1),
    25
  )}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "VelocityManager-Dashboard/1.0"
    },
    signal: AbortSignal.timeout(1e4)
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch versions from Hangar (${res.status})`);
  }
  const data = await res.json();
  return (data.result || []).map((v) => {
    const velDl = v.downloads?.VELOCITY;
    return {
      id: v.id,
      name: v.name,
      createdAt: v.createdAt,
      description: v.description || "",
      author: v.author || "Unknown",
      channelName: v.channel?.name || "Release",
      channelColor: v.channel?.color || "#10b981",
      fileName: velDl?.fileInfo?.name || null,
      sizeBytes: velDl?.fileInfo?.sizeBytes ?? null,
      sha256Hash: velDl?.fileInfo?.sha256Hash || null,
      downloadUrl: velDl?.downloadUrl || null,
      externalUrl: velDl?.externalUrl || null,
      dependencies: (v.pluginDependencies?.VELOCITY || []).map((d) => ({
        name: d.name,
        required: Boolean(d.required)
      }))
    };
  });
}
async function getInstalledPlugins() {
  return readManifest();
}
async function installHangarPlugin(slug, requestedVersion) {
  const safeSlug = assertValidSlug(slug);
  const [details, versions] = await Promise.all([
    getHangarProjectDetails(safeSlug),
    getHangarProjectVersions(safeSlug, 15)
  ]);
  if (versions.length === 0) {
    throw new Error(`No Velocity-compatible versions found on Hangar for ${safeSlug}`);
  }
  const chosen = (requestedVersion ? versions.find((v) => v.name === requestedVersion) : void 0) || versions.find((v) => v.channelName.toLowerCase() === "release" && v.downloadUrl) || versions.find((v) => Boolean(v.downloadUrl)) || versions[0];
  if (!chosen) {
    throw new Error(`No installable Velocity release found for ${safeSlug}`);
  }
  const latestVersion = versions.find((v) => v.channelName.toLowerCase() === "release")?.name || versions[0].name;
  const fallbackJarName = `${safeSlug}-${chosen.name.replace(/[^a-zA-Z0-9._-]/g, "_")}.jar`;
  const rawFileName = chosen.fileName || fallbackJarName;
  const targetPath = confinePluginPath(rawFileName);
  let actualSizeBytes = chosen.sizeBytes ?? 0;
  let actualSha256 = chosen.sha256Hash;
  const downloadTarget = chosen.downloadUrl || `${HANGAR_API_BASE}/projects/${encodeURIComponent(safeSlug)}/versions/${encodeURIComponent(
    chosen.name
  )}/VELOCITY/download`;
  const validatedUrl = validateDownloadUrl(downloadTarget);
  const dlRes = await fetch(validatedUrl, {
    headers: { "User-Agent": "VelocityManager-Dashboard/1.0" },
    redirect: "follow",
    signal: AbortSignal.timeout(25e3)
  });
  if (dlRes.ok) {
    if (dlRes.url) {
      validateDownloadUrl(dlRes.url);
    }
    const declaredLength = Number(dlRes.headers.get("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PLUGIN_JAR_BYTES) {
      await dlRes.body?.cancel().catch(() => void 0);
      throw new Error("Plugin artifact exceeds 50 MB safety limit");
    }
    await ensureDirs();
    const tempPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
    const hasher = crypto.createHash("sha256");
    let downloadedBytes = 0;
    const handle = await fs.open(tempPath, "w");
    try {
      if (dlRes.body) {
        const reader = dlRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downloadedBytes += value.byteLength;
          if (downloadedBytes > MAX_PLUGIN_JAR_BYTES) {
            await reader.cancel().catch(() => void 0);
            throw new Error("Plugin artifact exceeds 50 MB safety limit");
          }
          hasher.update(value);
          await handle.write(value);
        }
      }
      await handle.close();
      actualSizeBytes = downloadedBytes;
      actualSha256 = hasher.digest("hex");
      if (chosen.sha256Hash && actualSha256 !== chosen.sha256Hash.toLowerCase()) {
        throw new Error("SHA-256 verification failed for downloaded plugin JAR");
      }
      await fs.rename(tempPath, targetPath);
    } catch (err) {
      await handle.close().catch(() => void 0);
      await fs.unlink(tempPath).catch(() => void 0);
      throw err;
    }
  } else if (chosen.externalUrl) {
    throw new Error(
      `This version uses an external download link on Hangar (${chosen.externalUrl}) instead of a direct Hangar artifact.`
    );
  } else {
    throw new Error(`Failed to download plugin JAR from Hangar (HTTP ${dlRes.status})`);
  }
  const current = await readManifest();
  const existing = current.find((p) => p.slug.toLowerCase() === safeSlug.toLowerCase());
  if (existing && existing.fileName !== path.basename(targetPath)) {
    const oldPaths = [
      confinePluginPath(existing.fileName),
      confinePluginPath(`${existing.fileName}.disabled`)
    ];
    for (const p of oldPaths) {
      await fs.unlink(p).catch(() => void 0);
    }
  }
  const installedRecord = {
    slug: details.slug,
    name: details.name,
    owner: details.owner,
    installedVersion: chosen.name,
    latestVersion,
    updateAvailable: chosen.name !== latestVersion,
    channel: chosen.channelName,
    fileName: path.basename(targetPath),
    sizeBytes: actualSizeBytes,
    sha256Hash: actualSha256,
    enabled: existing ? existing.enabled : true,
    category: details.category,
    description: details.description,
    avatarUrl: details.avatarUrl,
    hangarUrl: `https://hangar.papermc.io/${encodeURIComponent(details.owner)}/${encodeURIComponent(
      details.slug
    )}`,
    installedAt: Date.now(),
    lastCheckedAt: Date.now()
  };
  if (!installedRecord.enabled) {
    await fs.rename(targetPath, confinePluginPath(`${installedRecord.fileName}.disabled`));
  }
  const nextList = [
    installedRecord,
    ...current.filter((p) => p.slug.toLowerCase() !== safeSlug.toLowerCase())
  ];
  await writeManifest(nextList);
  return { plugin: installedRecord, allPlugins: nextList };
}
async function togglePluginEnabled(slug, enabled) {
  const safeSlug = assertValidSlug(slug);
  const current = await readManifest();
  const index = current.findIndex((p) => p.slug.toLowerCase() === safeSlug.toLowerCase());
  if (index === -1) {
    throw new Error(`Plugin ${safeSlug} is not installed`);
  }
  const plugin = current[index];
  const activePath = confinePluginPath(plugin.fileName);
  const disabledPath = confinePluginPath(`${plugin.fileName}.disabled`);
  if (enabled && !plugin.enabled) {
    await fs.rename(disabledPath, activePath).catch(() => void 0);
  } else if (!enabled && plugin.enabled) {
    await fs.rename(activePath, disabledPath).catch(() => void 0);
  }
  const updated = { ...plugin, enabled };
  const nextList = [...current];
  nextList[index] = updated;
  await writeManifest(nextList);
  return { plugin: updated, allPlugins: nextList };
}
async function uninstallPlugin(slug) {
  const safeSlug = assertValidSlug(slug);
  const current = await readManifest();
  const target = current.find((p) => p.slug.toLowerCase() === safeSlug.toLowerCase());
  if (!target) {
    throw new Error(`Plugin ${safeSlug} is not installed`);
  }
  await fs.unlink(confinePluginPath(target.fileName)).catch(() => void 0);
  await fs.unlink(confinePluginPath(`${target.fileName}.disabled`)).catch(() => void 0);
  const nextList = current.filter((p) => p.slug.toLowerCase() !== safeSlug.toLowerCase());
  await writeManifest(nextList);
  return nextList;
}
async function checkAllPluginUpdates() {
  const current = await readManifest();
  if (current.length === 0) return current;
  const updated = new Array(current.length);
  const CONCURRENCY = 4;
  for (let i = 0; i < current.length; i += CONCURRENCY) {
    const batch = current.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (plugin) => {
        try {
          const versions = await getHangarProjectVersions(plugin.slug, 8);
          const latest = versions.find((v) => v.channelName.toLowerCase() === "release")?.name || versions[0]?.name || plugin.latestVersion;
          return {
            ...plugin,
            latestVersion: latest,
            updateAvailable: Boolean(latest && latest !== plugin.installedVersion),
            lastCheckedAt: Date.now()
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
  await writeManifest(updated);
  return updated;
}

// server/velocityUpdateService.ts
var PAPERMC_VELOCITY_URL = "https://fill.papermc.io/v3/projects/velocity";
function parseCurrentVelocityString(raw) {
  const cleaned = raw.replace(/^Velocity\s+/i, "").trim();
  const buildMatch = cleaned.match(/(?:\(b?(\d+)\)|#(\d+)|-(\d+))$/i);
  const build = buildMatch ? Number(buildMatch[1] || buildMatch[2] || buildMatch[3]) : null;
  const versionOnly = cleaned.replace(/\s*\(b?\d+\)\s*$/i, "").replace(/\s*#\d+\s*$/i, "").trim();
  const majorMatch = versionOnly.match(/^(\d+)\./);
  return {
    version: versionOnly || cleaned,
    build: Number.isFinite(build) ? build : null,
    major: majorMatch ? `${majorMatch[1]}.0.0` : null
  };
}
function pickLatestStable(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const stable = list.find((v) => !v.toUpperCase().includes("SNAPSHOT"));
  return stable || list[0] || null;
}
async function fetchLatestBuildId(version) {
  try {
    const res = await fetch(
      `${PAPERMC_VELOCITY_URL}/versions/${encodeURIComponent(version)}/builds`,
      {
        headers: {
          Accept: "application/json",
          "User-Agent": "VelocityManager-Dashboard/1.0"
        },
        signal: AbortSignal.timeout(7e3)
      }
    );
    if (!res.ok) return null;
    const builds = await res.json();
    if (!Array.isArray(builds) || builds.length === 0) return null;
    return builds[0]?.id ?? null;
  } catch {
    return null;
  }
}
async function checkVelocityVersion(currentRawVersion) {
  const checkedAt = Date.now();
  const parsed = parseCurrentVelocityString(currentRawVersion);
  try {
    const res = await fetch(PAPERMC_VELOCITY_URL, {
      headers: {
        Accept: "application/json",
        "User-Agent": "VelocityManager-Dashboard/1.0"
      },
      signal: AbortSignal.timeout(8e3)
    });
    if (!res.ok) {
      throw new Error(`PaperMC API responded with HTTP ${res.status}`);
    }
    const data = await res.json();
    const versionsMap = data.versions || {};
    const familyKeys = Object.keys(versionsMap).sort(
      (a, b) => b.localeCompare(a, void 0, { numeric: true })
    );
    const topFamily = familyKeys[0];
    const latestOverallVer = topFamily ? pickLatestStable(versionsMap[topFamily] || []) : null;
    const branchKey = parsed.major && versionsMap[parsed.major] ? parsed.major : topFamily;
    const latestBranchVer = branchKey ? pickLatestStable(versionsMap[branchKey] || []) : null;
    const [overallBuild, branchBuild] = await Promise.all([
      latestOverallVer ? fetchLatestBuildId(latestOverallVer) : Promise.resolve(null),
      latestBranchVer && latestBranchVer !== latestOverallVer ? fetchLatestBuildId(latestBranchVer) : Promise.resolve(null)
    ]);
    const formatVer = (ver, build) => ver ? build !== null ? `${ver} (b${build})` : ver : null;
    const latestFormatted = formatVer(latestOverallVer, overallBuild);
    const branchFormatted = latestBranchVer === latestOverallVer ? latestFormatted : formatVer(latestBranchVer, branchBuild);
    const hasCurrentVersion = Boolean(currentRawVersion.trim());
    const sameVersion = hasCurrentVersion && Boolean(latestOverallVer) && parsed.version.toLowerCase() === latestOverallVer.toLowerCase();
    const sameBuild = sameVersion && (overallBuild === null || parsed.build === null || parsed.build >= overallBuild);
    const outdated = hasCurrentVersion && Boolean(latestOverallVer) && !(sameVersion && sameBuild);
    return {
      currentVersion: currentRawVersion,
      latestVersion: latestFormatted,
      latestBranchVersion: branchFormatted,
      outdated,
      checkedAt,
      error: null
    };
  } catch (err) {
    return {
      currentVersion: currentRawVersion,
      latestVersion: null,
      latestBranchVersion: null,
      outdated: false,
      checkedAt,
      error: err instanceof Error ? err.message : "Unable to reach PaperMC Fill API"
    };
  }
}

// server/velocityEngine.ts
import crypto2 from "node:crypto";

// server/mcPing.ts
import net from "node:net";
import dns from "node:dns/promises";
import { performance } from "node:perf_hooks";
var MAX_SLP_BUFFER_BYTES = 512 * 1024;
var DNS_CACHE_TTL_MS = 6e4;
var MAX_DNS_CACHE_ENTRIES = 128;
var dnsCache = /* @__PURE__ */ new Map();
function isBlockedMetadataOrLinkLocalIp(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === "0.0.0.0" || normalized.startsWith("169.254.")) {
    return true;
  }
  if (normalized === "::" || normalized.startsWith("fe80:") || normalized.startsWith("::ffff:169.254.")) {
    return true;
  }
  return false;
}
async function resolveAndValidateTarget(host, port) {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) {
    throw new Error("Invalid server hostname");
  }
  if (!/^[a-zA-Z0-9.:-]+$/.test(trimmed)) {
    throw new Error("Hostname contains invalid characters");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be between 1 and 65535");
  }
  if (net.isIP(trimmed)) {
    if (isBlockedMetadataOrLinkLocalIp(trimmed)) {
      throw new Error("Target IP address is blocked by network policy");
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
    throw new Error("Resolved target IP address is blocked by network policy");
  }
  if (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
    const oldestKey = dnsCache.keys().next().value;
    if (oldestKey) dnsCache.delete(oldestKey);
  }
  dnsCache.set(trimmed.toLowerCase(), {
    address: resolved.address,
    expiresAt: now + DNS_CACHE_TTL_MS
  });
  return { hostname: trimmed, address: resolved.address };
}
async function validateTargetHost(host, port) {
  const { hostname } = await resolveAndValidateTarget(host, port);
  return hostname;
}
function writeVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let temp = v & 127;
    v >>>= 7;
    if (v !== 0) {
      temp |= 128;
    }
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}
function readVarInt(buf, offset) {
  let numRead = 0;
  let result = 0;
  let read;
  do {
    if (offset + numRead >= buf.length) return null;
    read = buf[offset + numRead];
    const value = read & 127;
    result |= value << 7 * numRead;
    numRead++;
    if (numRead > 5) throw new Error("VarInt too big");
  } while ((read & 128) !== 0);
  return { value: result, bytesRead: numRead };
}
function packPacket(packetId, data) {
  const idBuf = writeVarInt(packetId);
  const payload = Buffer.concat([idBuf, data]);
  const lengthBuf = writeVarInt(payload.length);
  return Buffer.concat([lengthBuf, payload]);
}
function extractMotdText(description) {
  if (typeof description === "string") {
    return description.replace(/§[0-9a-fk-or]/gi, "").trim();
  }
  if (description && typeof description === "object") {
    const obj = description;
    let text = typeof obj.text === "string" ? obj.text : "";
    if (Array.isArray(obj.extra)) {
      text += obj.extra.map((part) => extractMotdText(part)).join("");
    }
    return text.replace(/§[0-9a-fk-or]/gi, "").trim();
  }
  return "Minecraft Server";
}
async function pingMinecraftServer(host, port, timeoutMs = 3500) {
  let target;
  try {
    target = await resolveAndValidateTarget(host, port);
  } catch (err) {
    return {
      online: false,
      latencyMs: 0,
      version: "Unknown",
      protocol: 0,
      onlinePlayers: 0,
      maxPlayers: 0,
      motd: "",
      samplePlayers: [],
      error: err instanceof Error ? err.message : "Invalid target host"
    };
  }
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let stage = "status";
    let buffer = Buffer.alloc(0);
    let pingStart = 0;
    let parsedStatus = null;
    let deadlineTimer = null;
    const finish = (result) => {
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
    deadlineTimer = setTimeout(() => {
      finish({
        online: false,
        latencyMs: 0,
        version: "Unknown",
        protocol: 0,
        onlinePlayers: 0,
        maxPlayers: 0,
        motd: "",
        samplePlayers: [],
        error: `Connection timed out after ${timeoutMs}ms`
      });
    }, timeoutMs);
    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => {
      finish({
        online: false,
        latencyMs: 0,
        version: "Unknown",
        protocol: 0,
        onlinePlayers: 0,
        maxPlayers: 0,
        motd: "",
        samplePlayers: [],
        error: `Connection timed out after ${timeoutMs}ms`
      });
    });
    socket.on("error", (err) => {
      finish({
        online: false,
        latencyMs: 0,
        version: "Unknown",
        protocol: 0,
        onlinePlayers: 0,
        maxPlayers: 0,
        motd: "",
        samplePlayers: [],
        error: err.message
      });
    });
    const connectStart = performance.now();
    socket.connect(port, target.address, () => {
      const hostBuf = Buffer.from(target.hostname, "utf8");
      const hostLen = writeVarInt(hostBuf.length);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      const handshakeData = Buffer.concat([
        writeVarInt(767),
        // Protocol 1.21+
        hostLen,
        hostBuf,
        portBuf,
        writeVarInt(1)
        // Next state: status
      ]);
      const handshakePacket = packPacket(0, handshakeData);
      const statusRequestPacket = packPacket(0, Buffer.alloc(0));
      socket.write(Buffer.concat([handshakePacket, statusRequestPacket]));
    });
    socket.on("data", (chunk) => {
      if (buffer.length + chunk.length > MAX_SLP_BUFFER_BYTES) {
        finish({
          online: false,
          latencyMs: 0,
          version: "Unknown",
          protocol: 0,
          onlinePlayers: 0,
          maxPlayers: 0,
          motd: "",
          samplePlayers: [],
          error: "SLP response exceeded 512 KB safety limit"
        });
        return;
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      try {
        while (buffer.length > 0) {
          const packetLen = readVarInt(buffer, 0);
          if (!packetLen) break;
          if (packetLen.value < 0 || packetLen.value > MAX_SLP_BUFFER_BYTES) {
            throw new Error("Declared SLP packet size out of safe bounds");
          }
          const totalLen = packetLen.bytesRead + packetLen.value;
          if (buffer.length < totalLen) break;
          const packetBody = buffer.subarray(packetLen.bytesRead, totalLen);
          buffer = buffer.subarray(totalLen);
          const packetId = readVarInt(packetBody, 0);
          if (!packetId) continue;
          const data = packetBody.subarray(packetId.bytesRead);
          if (stage === "status" && packetId.value === 0) {
            const jsonLen = readVarInt(data, 0);
            if (!jsonLen) continue;
            if (jsonLen.value < 0 || jsonLen.bytesRead + jsonLen.value > data.length) {
              throw new Error("Malformed SLP JSON string length");
            }
            const jsonStr = data.subarray(jsonLen.bytesRead, jsonLen.bytesRead + jsonLen.value).toString("utf8");
            const parsed = JSON.parse(jsonStr);
            parsedStatus = {
              version: parsed?.version?.name || "Velocity",
              protocol: Number(parsed?.version?.protocol || 0),
              onlinePlayers: Number(parsed?.players?.online || 0),
              maxPlayers: Number(parsed?.players?.max || 0),
              motd: extractMotdText(parsed?.description),
              samplePlayers: Array.isArray(parsed?.players?.sample) ? parsed.players.sample.slice(0, 50).map((p) => ({
                id: String(p.id || ""),
                name: String(p.name || "Player")
              })) : []
            };
            stage = "ping";
            pingStart = performance.now();
            const payload = Buffer.alloc(8);
            payload.writeBigInt64BE(BigInt(Date.now()), 0);
            socket.write(packPacket(1, payload));
          } else if (stage === "ping" && packetId.value === 1) {
            const rtt = Math.max(1, Math.round((performance.now() - pingStart) * 10) / 10);
            finish({
              online: true,
              latencyMs: rtt,
              ...parsedStatus || {
                version: "Velocity",
                protocol: 0,
                onlinePlayers: 0,
                maxPlayers: 0,
                motd: "Velocity Proxy",
                samplePlayers: []
              }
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
            ...parsedStatus
          });
        } else {
          finish({
            online: false,
            latencyMs: 0,
            version: "Unknown",
            protocol: 0,
            onlinePlayers: 0,
            maxPlayers: 0,
            motd: "",
            samplePlayers: [],
            error: err instanceof Error ? err.message : "Malformed SLP response"
          });
        }
      }
    });
  });
}

// server/velocityEngine.ts
function round1(val) {
  return Math.round(val * 10) / 10;
}
function makeFallbackId(name) {
  const hash = crypto2.createHash("md5").update(name).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
function diffObjectFields(prev, next) {
  const patch = {};
  let changed = false;
  for (const key of Object.keys(next)) {
    if (prev[key] !== next[key]) {
      patch[key] = next[key];
      changed = true;
    }
  }
  return changed ? patch : void 0;
}
function diffPlugins(prev, next) {
  const prevMap = new Map(prev.map((p) => [p.slug.toLowerCase(), p]));
  const nextMap = new Map(next.map((p) => [p.slug.toLowerCase(), p]));
  const upserted = [];
  const removed = [];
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
    return void 0;
  }
  const delta = {};
  if (upserted.length > 0) delta.upserted = upserted;
  if (removed.length > 0) delta.removed = removed;
  return delta;
}
var VelocityTelemetryEngine = class _VelocityTelemetryEngine {
  constructor(initialPlugins = []) {
    this.config = {
      name: process.env.VELOCITY_PROXY_NAME?.trim() || "velocity-proxy",
      host: process.env.VELOCITY_PROXY_HOST?.trim() || "127.0.0.1",
      port: Number(process.env.VELOCITY_PROXY_PORT) || 25577,
      motd: "",
      version: "",
      maxPlayers: 0,
      probeIntervalMs: 5e3
    };
    this.status = "pending";
    this.onlineSince = null;
    this.lastProbeAt = null;
    this.lastProbeError = null;
    this.plugins = [];
    this.events = [];
    this.logs = [];
    this.latencyHistory = [];
    this.velocityUpdate = {
      currentVersion: "",
      latestVersion: null,
      latestBranchVersion: null,
      outdated: false,
      checkedAt: null,
      error: null
    };
    this.backends = [];
    this.backendById = /* @__PURE__ */ new Map();
    this.backendByName = /* @__PURE__ */ new Map();
    this.players = [];
    this.playersByServer = /* @__PURE__ */ new Map();
    this.playerByUuid = /* @__PURE__ */ new Map();
    this.rttScratch = [];
    this.lastRtt = null;
    this.cachedPercentiles = { p50: 0, p95: 0, p99: 0 };
    this.percentilesDirty = true;
    this.metrics = {
      onlinePlayers: 0,
      maxPlayers: 0,
      avgLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      p99LatencyMs: 0,
      protocol: 0
    };
    this.lastPlayersSyncAt = 0;
    this.plugins = initialPlugins;
  }
  static {
    this.MIN_PROXY_PROBE_INTERVAL_MS = 5e3;
  }
  static {
    this.MAX_PROXY_PROBE_INTERVAL_MS = 3e4;
  }
  static {
    this.BACKEND_PROBE_INTERVAL_MS = 1e4;
  }
  static {
    this.PLAYER_ROSTER_SYNC_INTERVAL_MS = 1e4;
  }
  dispose() {
  }
  sortPlayersAlphabetically() {
    this.players.sort(
      (a, b) => a.username.localeCompare(b.username, void 0, { sensitivity: "base" })
    );
  }
  replaceBackendAt(idx, updated) {
    const prev = this.backends[idx];
    if (prev && prev.name !== updated.name) {
      this.backendByName.delete(prev.name);
    }
    this.backends[idx] = updated;
    this.backendById.set(updated.id, updated);
    this.backendByName.set(updated.name, updated);
  }
  rebuildPlayerIndexes() {
    this.playersByServer.clear();
    this.playerByUuid.clear();
    for (const player of this.players) {
      this.playerByUuid.set(player.uuid, player);
      let bucket = this.playersByServer.get(player.server);
      if (!bucket) {
        bucket = /* @__PURE__ */ new Map();
        this.playersByServer.set(player.server, bucket);
      }
      bucket.set(player.uuid, player);
    }
  }
  pushLatencyHistoryPoint(point) {
    const evicted = this.latencyHistory.length >= 60 ? this.latencyHistory.shift() : void 0;
    this.latencyHistory.push(point);
    if (!evicted || evicted.avgMs !== point.avgMs) {
      this.percentilesDirty = true;
    }
  }
  addLog(level, source, message) {
    const entry = {
      id: crypto2.randomUUID(),
      timestamp: Date.now(),
      level,
      source,
      message
    };
    this.logs = [...this.logs, entry].slice(-250);
    return entry;
  }
  clearLogs() {
    this.logs = [];
    return this.addLog("INFO", "Console", "Console log buffer cleared");
  }
  addEvent(category, severity, message) {
    const event = {
      id: crypto2.randomUUID(),
      timestamp: Date.now(),
      category,
      severity,
      message
    };
    this.events = [event, ...this.events].slice(0, 40);
    const logLevel = severity === "error" ? "ERROR" : severity === "warning" ? "WARN" : "INFO";
    const sourceMap = {
      proxy: "VelocityProbe",
      player: "RosterSync",
      node: "HealthProbe",
      plugin: "PluginManager"
    };
    this.addLog(logLevel, sourceMap[category], message);
    return event;
  }
  setPlugins(plugins) {
    const delta = diffPlugins(this.plugins, plugins);
    this.plugins = plugins;
    return delta;
  }
  setVelocityUpdate(status) {
    this.velocityUpdate = status;
  }
  getLatestLog() {
    return this.logs.at(-1);
  }
  getCurrentVersion() {
    return this.config.version;
  }
  getProbeIntervalMs() {
    return this.config.probeIntervalMs;
  }
  getUptimeSeconds(now = Date.now()) {
    if (this.status !== "online" || this.onlineSince === null) return 0;
    return Math.max(0, Math.floor((now - this.onlineSince) / 1e3));
  }
  getState() {
    return {
      config: { ...this.config },
      status: this.status,
      onlineSince: this.onlineSince,
      uptimeSeconds: this.getUptimeSeconds(),
      lastProbeAt: this.lastProbeAt,
      lastProbeError: this.lastProbeError,
      metrics: { ...this.metrics },
      latencyHistory: [...this.latencyHistory],
      backends: this.backends.map((b) => ({ ...b })),
      players: this.players.map((p) => ({ ...p })),
      plugins: this.plugins.map((p) => ({ ...p })),
      events: [...this.events],
      logs: [...this.logs],
      velocityUpdate: {
        ...this.velocityUpdate,
        currentVersion: this.config.version
      }
    };
  }
  setMonitoringPaused(paused) {
    const nextStatus = paused ? "paused" : "pending";
    const removedUuids = paused && this.players.length > 0 ? this.players.map((p) => p.uuid) : [];
    this.status = nextStatus;
    if (paused) {
      this.onlineSince = null;
      this.players = [];
      this.rebuildPlayerIndexes();
    }
    const evt = this.addEvent(
      "proxy",
      paused ? "warning" : "info",
      paused ? `Paused TCP SLP monitoring for ${this.config.host}:${this.config.port}` : `Resumed TCP SLP monitoring for ${this.config.host}:${this.config.port}`
    );
    const messages = [
      {
        type: "proxy:status",
        payload: {
          status: this.status,
          onlineSince: this.onlineSince,
          uptimeSeconds: this.getUptimeSeconds()
        }
      }
    ];
    if (removedUuids.length > 0) {
      messages.push({ type: "players:delta", payload: { removed: removedUuids } });
    }
    messages.push({ type: "event:new", payload: evt });
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: "log:new", payload: latestLog });
    return { paused, messages };
  }
  async updateConfig(patch) {
    const nextPort = patch.port !== void 0 ? Number(patch.port) : this.config.port;
    const nextHost = patch.host !== void 0 ? String(patch.host).trim() : this.config.host;
    const requestedInterval = patch.probeIntervalMs !== void 0 ? Number(patch.probeIntervalMs) : this.config.probeIntervalMs;
    const nextInterval = Math.min(
      Math.max(
        Number.isFinite(requestedInterval) ? requestedInterval : _VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS,
        _VelocityTelemetryEngine.MIN_PROXY_PROBE_INTERVAL_MS
      ),
      _VelocityTelemetryEngine.MAX_PROXY_PROBE_INTERVAL_MS
    );
    await validateTargetHost(nextHost, nextPort);
    const targetChanged = nextHost !== this.config.host || nextPort !== this.config.port;
    const removedUuids = targetChanged && this.players.length > 0 ? this.players.map((p) => p.uuid) : [];
    this.config = {
      ...this.config,
      name: patch.name ? String(patch.name).trim().slice(0, 64) : this.config.name,
      host: nextHost,
      port: nextPort,
      probeIntervalMs: nextInterval,
      ...targetChanged ? {
        version: "",
        motd: "",
        maxPlayers: 0
      } : {}
    };
    const messages = [{ type: "config:updated", payload: { ...this.config } }];
    if (targetChanged) {
      this.status = "pending";
      this.onlineSince = null;
      this.lastProbeAt = null;
      this.lastProbeError = null;
      this.latencyHistory = [];
      this.players = [];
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
        protocol: 0
      };
      messages.push({
        type: "state:init",
        payload: this.getState()
      });
      if (removedUuids.length > 0) {
        messages.push({ type: "players:delta", payload: { removed: removedUuids } });
      }
    }
    const evt = this.addEvent(
      "proxy",
      "info",
      `Configured live TCP SLP target ${this.config.host}:${this.config.port} (${nextInterval}ms interval)`
    );
    messages.push({ type: "event:new", payload: evt });
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: "log:new", payload: latestLog });
    return { config: { ...this.config }, targetChanged, messages };
  }
  async addBackendServer(input) {
    const cleanName = input.name.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "-").slice(0, 32);
    if (!cleanName) throw new Error("Backend server name is required");
    if (this.backendByName.has(cleanName)) {
      throw new Error(`Backend node "${cleanName}" already exists`);
    }
    const port = Number(input.port);
    await validateTargetHost(input.host, port);
    const probe = await pingMinecraftServer(input.host.trim(), port);
    const node = {
      id: cleanName,
      name: cleanName,
      host: input.host.trim(),
      port,
      status: probe.online ? probe.latencyMs > 120 ? "degraded" : "online" : "offline",
      onlinePlayers: probe.onlinePlayers,
      maxPlayers: probe.maxPlayers || Math.min(Math.max(Number(input.maxPlayers || 0), 0), 1e4),
      latencyMs: probe.latencyMs,
      protocol: probe.protocol,
      version: probe.online ? probe.version : "Unreachable",
      motd: probe.motd || "",
      lastCheckedAt: Date.now(),
      lastError: probe.error
    };
    this.backends.push(node);
    this.backendById.set(node.id, node);
    this.backendByName.set(node.name, node);
    const evt = this.addEvent(
      "node",
      probe.online ? "success" : "warning",
      probe.online ? `Registered backend node ${node.name} (${node.host}:${node.port}) \xB7 ${node.latencyMs}ms` : `Registered backend node ${node.name} (${node.host}:${node.port}) \xB7 currently offline`
    );
    const messages = [
      { type: "backends:delta", payload: { added: [{ ...node }] } },
      { type: "event:new", payload: evt }
    ];
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: "log:new", payload: latestLog });
    return { node: { ...node }, messages };
  }
  removeBackendServer(id) {
    const target = this.backendById.get(id);
    if (!target) throw new Error("Backend node not found");
    this.backends = this.backends.filter((b) => b.id !== id);
    this.backendById.delete(target.id);
    this.backendByName.delete(target.name);
    const evt = this.addEvent("node", "warning", `Removed backend node ${target.name} from monitoring`);
    const messages = [
      { type: "backends:delta", payload: { removed: [id] } },
      { type: "event:new", payload: evt }
    ];
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: "log:new", payload: latestLog });
    return { messages };
  }
  async pingBackendServer(id) {
    const idx = this.backends.findIndex((b) => b.id === id);
    if (idx === -1) throw new Error("Backend node not found");
    const node = this.backends[idx];
    const res = await pingMinecraftServer(node.host, node.port);
    const updated = {
      ...node,
      status: res.online ? res.latencyMs > 120 ? "degraded" : "online" : "offline",
      latencyMs: res.latencyMs,
      onlinePlayers: res.onlinePlayers,
      maxPlayers: res.maxPlayers || node.maxPlayers,
      protocol: res.protocol || node.protocol,
      version: res.online ? res.version : node.version,
      motd: res.motd || node.motd,
      lastCheckedAt: Date.now(),
      lastError: res.error
    };
    this.replaceBackendAt(idx, updated);
    const evt = this.addEvent(
      "node",
      res.online ? "info" : "error",
      res.online ? `Probed ${node.name} (${node.host}:${node.port}): ${res.latencyMs}ms \xB7 ${res.onlinePlayers} online` : `Probe failed for ${node.name}: ${res.error || "Unreachable"}`
    );
    const patch = diffObjectFields(node, updated);
    const messages = [];
    if (patch) {
      messages.push({ type: "backends:delta", payload: { updated: [{ id: updated.id, ...patch }] } });
    }
    messages.push({ type: "event:new", payload: evt });
    const latestLog = this.getLatestLog();
    if (latestLog) messages.push({ type: "log:new", payload: latestLog });
    return { node: { ...updated }, messages };
  }
  async probeDueBackends(now, backendPatchMap) {
    const dueNodes = this.backends.filter(
      (b) => now - b.lastCheckedAt >= _VelocityTelemetryEngine.BACKEND_PROBE_INTERVAL_MS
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
          const updated = {
            ...current,
            status: res.online ? res.latencyMs > 120 ? "degraded" : "online" : "offline",
            latencyMs: res.latencyMs,
            onlinePlayers: res.onlinePlayers,
            maxPlayers: res.maxPlayers || current.maxPlayers,
            protocol: res.protocol || current.protocol,
            version: res.online ? res.version : current.version,
            motd: res.motd || current.motd,
            lastCheckedAt: Date.now(),
            lastError: res.error
          };
          this.replaceBackendAt(idx, updated);
          const patch = diffObjectFields(current, updated);
          if (patch) {
            const existing = backendPatchMap.get(updated.id) ?? { id: updated.id };
            backendPatchMap.set(updated.id, { ...existing, ...patch });
          }
        })
      );
    }
  }
  async tick(options) {
    const now = Date.now();
    if (this.status === "paused" && !options?.force) {
      return {
        tickDelta: {
          uptimeSeconds: 0
        }
      };
    }
    const prevStatus = this.status;
    const prevOnlineSince = this.onlineSince;
    const prevLastProbeAt = this.lastProbeAt;
    const prevLastProbeError = this.lastProbeError;
    const prevMetrics = { ...this.metrics };
    const prevConfig = { ...this.config };
    const backendPatchMap = /* @__PURE__ */ new Map();
    let playersDelta;
    let latencyPoint;
    const probe = await pingMinecraftServer(this.config.host, this.config.port);
    const probeEnd = Date.now();
    this.lastProbeAt = probeEnd;
    if (probe.online) {
      this.status = "online";
      this.onlineSince = this.onlineSince ?? probeEnd;
      this.lastProbeError = null;
      this.config.version = probe.version || "";
      this.config.motd = probe.motd || "";
      this.config.maxPlayers = probe.maxPlayers || 0;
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
          p99: this.rttScratch[Math.floor(len * 0.99)] ?? rtt
        };
      }
      const { p50, p95, p99 } = this.cachedPercentiles;
      this.metrics = {
        onlinePlayers: probe.onlinePlayers,
        maxPlayers: probe.maxPlayers,
        avgLatencyMs: round1(rtt),
        p50LatencyMs: round1(p50),
        p95LatencyMs: round1(p95),
        p99LatencyMs: round1(p99),
        protocol: probe.protocol
      };
      latencyPoint = {
        timestamp: probeEnd,
        avgMs: this.metrics.avgLatencyMs,
        p95Ms: this.metrics.p95LatencyMs,
        p99Ms: this.metrics.p99LatencyMs,
        onlinePlayers: this.metrics.onlinePlayers
      };
      this.pushLatencyHistoryPoint(latencyPoint);
      const shouldSyncPlayers = this.players.length !== probe.samplePlayers.length || probeEnd - this.lastPlayersSyncAt >= _VelocityTelemetryEngine.PLAYER_ROSTER_SYNC_INTERVAL_MS;
      if (shouldSyncPlayers) {
        this.lastPlayersSyncAt = probeEnd;
        const roundedRtt = Math.round(rtt);
        const protoStr = probe.protocol ? String(probe.protocol) : "\u2014";
        const seenUuids = /* @__PURE__ */ new Set();
        const added = [];
        const updated = [];
        const nextPlayers = [];
        let rosterMutated = false;
        for (let i = 0; i < probe.samplePlayers.length; i++) {
          const sp = probe.samplePlayers[i];
          const uuid = sp.id || makeFallbackId(sp.name);
          seenUuids.add(uuid);
          const existing = this.playerByUuid.get(uuid);
          if (!existing) {
            const created = {
              uuid,
              username: sp.name,
              server: this.config.name,
              latencyMs: roundedRtt,
              protocolVersion: protoStr,
              firstSeenAt: probeEnd
            };
            added.push({ ...created });
            nextPlayers.push(created);
            rosterMutated = true;
          } else {
            const patch = { uuid };
            let hasFieldPatch = false;
            if (existing.username !== sp.name) {
              existing.username = sp.name;
              patch.username = sp.name;
              hasFieldPatch = true;
            }
            if (existing.server !== this.config.name) {
              existing.server = this.config.name;
              patch.server = this.config.name;
              hasFieldPatch = true;
            }
            if (existing.latencyMs !== roundedRtt) {
              existing.latencyMs = roundedRtt;
              patch.latencyMs = roundedRtt;
              hasFieldPatch = true;
            }
            if (existing.protocolVersion !== protoStr) {
              existing.protocolVersion = protoStr;
              patch.protocolVersion = protoStr;
              hasFieldPatch = true;
            }
            if (hasFieldPatch) {
              updated.push(patch);
              rosterMutated = true;
            }
            nextPlayers.push(existing);
          }
        }
        const removed = [];
        for (const existing of this.players) {
          if (!seenUuids.has(existing.uuid)) {
            removed.push(existing.uuid);
            rosterMutated = true;
          }
        }
        if (rosterMutated) {
          this.players = nextPlayers;
          this.sortPlayersAlphabetically();
          this.rebuildPlayerIndexes();
          if (added.length > 0 || updated.length > 0 || removed.length > 0) {
            playersDelta = {};
            if (added.length > 0) playersDelta.added = added;
            if (updated.length > 0) playersDelta.updated = updated;
            if (removed.length > 0) playersDelta.removed = removed;
          }
        }
      }
    } else {
      this.status = "unreachable";
      this.onlineSince = null;
      this.lastProbeError = probe.error || "Target server unreachable";
      this.metrics = {
        onlinePlayers: 0,
        maxPlayers: this.config.maxPlayers,
        avgLatencyMs: 0,
        p50LatencyMs: 0,
        p95LatencyMs: 0,
        p99LatencyMs: 0,
        protocol: 0
      };
      if (this.players.length > 0) {
        playersDelta = { removed: this.players.map((p) => p.uuid) };
        this.players = [];
        this.rebuildPlayerIndexes();
      }
    }
    await this.probeDueBackends(probeEnd, backendPatchMap);
    const metricsPatch = diffObjectFields(prevMetrics, this.metrics);
    const configPatch = diffObjectFields(prevConfig, this.config);
    const tickDelta = {
      uptimeSeconds: this.getUptimeSeconds(probeEnd),
      ...latencyPoint ? { latencyPoint } : {},
      ...this.status !== prevStatus ? { status: this.status } : {},
      ...this.onlineSince !== prevOnlineSince ? { onlineSince: this.onlineSince } : {},
      ...this.lastProbeAt !== prevLastProbeAt ? { lastProbeAt: this.lastProbeAt } : {},
      ...this.lastProbeError !== prevLastProbeError ? { lastProbeError: this.lastProbeError } : {},
      ...metricsPatch ? { metrics: metricsPatch } : {},
      ...backendPatchMap.size > 0 ? { backends: { updated: Array.from(backendPatchMap.values()) } } : {},
      ...playersDelta ? { players: playersDelta } : {},
      ...configPatch ? { configPatch } : {}
    };
    return { tickDelta };
  }
  async executeCommand(rawInput) {
    const trimmed = rawInput.trim().slice(0, 240);
    if (!trimmed) {
      throw new Error("Command cannot be empty");
    }
    const normalized = trimmed.startsWith("/") ? trimmed.slice(1).trim() : trimmed;
    const parts = normalized.split(/\s+/);
    const cmd = (parts[0] || "").toLowerCase();
    const args = parts.slice(1);
    const outputLogs = [];
    const incrementalMessages = [];
    const latestEventIdBefore = this.events[0]?.id;
    const emit = (level, source, message) => {
      const entry = this.addLog(level, source, message);
      outputLogs.push(entry);
    };
    emit("CMD", "Console", `> ${normalized}`);
    if (cmd === "clear" || cmd === "cls") {
      const initialLog = this.clearLogs();
      return {
        outputLogs: [...this.logs],
        clearRequested: true,
        clearInitialLog: initialLog,
        incrementalMessages: [{ type: "logs:cleared", payload: { initialLog } }]
      };
    }
    const collectNewEventsAndLogs = (extraMessages) => {
      const newEvents = [];
      for (const evt of this.events) {
        if (evt.id === latestEventIdBefore) break;
        newEvents.push(evt);
      }
      for (let i = newEvents.length - 1; i >= 0; i--) {
        incrementalMessages.push({ type: "event:new", payload: newEvents[i] });
      }
      for (const entry of outputLogs) {
        incrementalMessages.push({ type: "log:new", payload: entry });
      }
      const extraLog = this.getLatestLog();
      if (extraLog && !outputLogs.some((l) => l.id === extraLog.id)) {
        incrementalMessages.push({ type: "log:new", payload: extraLog });
      }
      incrementalMessages.push(...extraMessages);
    };
    if (cmd === "help" || cmd === "?") {
      emit("INFO", "VelocityProbe", "Available console commands:");
      emit("INFO", "VelocityProbe", "  glist               Show live online player counts and SLP sample roster");
      emit("INFO", "VelocityProbe", "  ping [node]         Run an immediate TCP SLP probe against proxy or backend node(s)");
      emit("INFO", "VelocityProbe", "  velocity info       Display probed proxy version, status, uptime, and RTT");
      emit("INFO", "VelocityProbe", "  velocity plugins    List installed Hangar plugins in data/plugins/");
      emit("INFO", "VelocityProbe", "  clear               Clear console log output");
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }
    if (cmd === "glist" || cmd === "list") {
      emit(
        "INFO",
        "VelocityProbe",
        `Proxy ${this.config.name} (${this.config.host}:${this.config.port}): ${this.metrics.onlinePlayers} / ${this.config.maxPlayers} online`
      );
      if (this.players.length > 0) {
        emit(
          "INFO",
          "VelocityProbe",
          `SLP sample (${this.players.length}): ${this.players.map((p) => p.username).join(", ")}`
        );
      } else {
        emit("INFO", "VelocityProbe", "No sampled player usernames reported in SLP response.");
      }
      for (const b of this.backends) {
        emit(
          b.status === "offline" ? "WARN" : "INFO",
          "HealthProbe",
          `[${b.name}] (${b.onlinePlayers}/${b.maxPlayers}) \xB7 ${b.status}`
        );
      }
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }
    if (cmd === "ping") {
      const target = args[0];
      if (!target && this.backends.length === 0) {
        const tick = await this.tick({ force: true });
        emit(
          this.status === "online" ? "INFO" : "ERROR",
          "HealthProbe",
          this.status === "online" ? `${this.config.name} (${this.config.host}:${this.config.port}) -> ${this.metrics.avgLatencyMs.toFixed(1)} ms \xB7 ${this.metrics.onlinePlayers} online` : `${this.config.name} (${this.config.host}:${this.config.port}) -> UNREACHABLE (${this.lastProbeError || "timeout"})`
        );
        collectNewEventsAndLogs([{ type: "telemetry:tick", payload: tick.tickDelta }]);
        return { outputLogs, incrementalMessages };
      }
      const nodes = target ? this.backends.filter((b) => b.name.toLowerCase() === target.toLowerCase()) : this.backends;
      if (nodes.length === 0) {
        emit("ERROR", "HealthProbe", `No backend node found matching "${target}"`);
        collectNewEventsAndLogs([]);
        return { outputLogs, incrementalMessages };
      }
      const results = await Promise.all(nodes.map((n) => this.pingBackendServer(n.id)));
      const updatedBackends = [];
      for (const { node: res, messages } of results) {
        emit(
          res.status === "offline" ? "ERROR" : "INFO",
          "HealthProbe",
          res.status === "offline" ? `${res.name} (${res.host}:${res.port}) -> OFFLINE (${res.lastError || "unreachable"})` : `${res.name} (${res.host}:${res.port}) -> ${res.latencyMs.toFixed(1)} ms \xB7 ${res.onlinePlayers} online`
        );
        for (const msg of messages) {
          if (msg.type === "backends:delta" && msg.payload.updated) {
            updatedBackends.push(...msg.payload.updated);
          }
        }
      }
      const extra = [];
      if (updatedBackends.length > 0) {
        extra.push({ type: "backends:delta", payload: { updated: updatedBackends } });
      }
      collectNewEventsAndLogs(extra);
      return { outputLogs, incrementalMessages };
    }
    if (cmd === "plugins" || cmd === "velocity" && args[0]?.toLowerCase() === "plugins") {
      if (this.plugins.length === 0) {
        emit("INFO", "PluginManager", "No plugins are currently installed.");
      } else {
        const list = this.plugins.map((p) => `${p.name} v${p.installedVersion} (${p.enabled ? "enabled" : "disabled"})`).join(", ");
        emit("INFO", "PluginManager", `Plugins (${this.plugins.length}): ${list}`);
      }
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }
    if (cmd === "version" || cmd === "velocity" && (!args[0] || args[0].toLowerCase() === "info")) {
      const upSec = this.getUptimeSeconds();
      emit(
        "INFO",
        "VelocityProbe",
        `${this.config.version || "Version unknown until probed"} \xB7 Status: ${this.status}`
      );
      emit(
        "INFO",
        "VelocityProbe",
        `Target: ${this.config.host}:${this.config.port} \xB7 Online Uptime: ${upSec}s \xB7 Protocol: ${this.metrics.protocol || "\u2014"} \xB7 RTT: ${this.metrics.avgLatencyMs.toFixed(1)}ms`
      );
      collectNewEventsAndLogs([]);
      return { outputLogs, incrementalMessages };
    }
    emit("WARN", "VelocityProbe", `Unknown command "${cmd}". Type "help" for a list of commands.`);
    collectNewEventsAndLogs([]);
    return { outputLogs, incrementalMessages };
  }
};

// server/telemetryScheduler.ts
var RateLimitedTelemetryScheduler = class {
  constructor(options) {
    this.timer = null;
    this.stopped = true;
    this.paused = false;
    this.inFlight = null;
    this.lastTickStartedAt = 0;
    this.tickTimestamps = [];
    this.triggerWaiters = [];
    this.pendingImmediateBypass = false;
    this.minIntervalMs = Math.max(250, options.minIntervalMs);
    this.intervalMs = Math.max(this.minIntervalMs, options.intervalMs);
    this.maxTicksPerMinute = Math.max(
      1,
      options.maxTicksPerMinute ?? Math.floor(6e4 / this.minIntervalMs)
    );
    this.onTick = options.onTick;
    this.onError = options.onError;
  }
  start(options) {
    if (!this.stopped) return;
    this.stopped = false;
    this.paused = Boolean(options?.paused);
    if (!this.paused) {
      this.scheduleNext(false);
    }
  }
  pause() {
    if (this.stopped || this.paused) return;
    this.paused = true;
    this.clearTimer();
  }
  resume(triggerImmediate = false) {
    if (this.stopped) return Promise.resolve();
    const wasPaused = this.paused;
    this.paused = false;
    if (triggerImmediate) {
      return this.triggerNow({ allowTargetSwitchBurst: true });
    }
    if (wasPaused && !this.inFlight) {
      this.scheduleNext(false);
    }
    return Promise.resolve();
  }
  isPaused() {
    return this.paused;
  }
  stop() {
    this.stopped = true;
    this.paused = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.resolveTriggerWaiters();
  }
  configure(next) {
    this.minIntervalMs = Math.max(250, next.minIntervalMs);
    this.intervalMs = Math.max(this.minIntervalMs, next.intervalMs);
    this.maxTicksPerMinute = Math.max(
      1,
      next.maxTicksPerMinute ?? Math.floor(6e4 / this.minIntervalMs)
    );
    if (!this.stopped && !this.paused && !this.inFlight) {
      this.scheduleNext(false);
    }
  }
  /**
   * Requests an out-of-band tick subject to rate limiting and serialization.
   * Works even when background polling is paused so explicit API requests can
   * probe targets on demand. When `allowTargetSwitchBurst` is true, permits a
   * faster probe (1s burst floor) after target changes or client reconnects.
   */
  triggerNow(options) {
    if (this.stopped) return Promise.resolve();
    const bypassCooldown = Boolean(options?.allowTargetSwitchBurst);
    if (bypassCooldown) {
      this.pendingImmediateBypass = true;
    }
    return new Promise((resolve) => {
      this.triggerWaiters.push(resolve);
      if (!this.inFlight) {
        this.scheduleNext(true, bypassCooldown);
      }
    });
  }
  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
  resolveTriggerWaiters() {
    if (this.triggerWaiters.length === 0) return;
    const waiters = this.triggerWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }
  pruneWindow(now) {
    const cutoff = now - 6e4;
    while (this.tickTimestamps.length > 0 && this.tickTimestamps[0] <= cutoff) {
      this.tickTimestamps.shift();
    }
  }
  computeNextDelayMs(immediateRequested, allowBurst) {
    const now = Date.now();
    this.pruneWindow(now);
    const floorMs = allowBurst ? Math.min(1e3, this.minIntervalMs) : this.minIntervalMs;
    const targetGapMs = immediateRequested ? floorMs : Math.max(this.intervalMs, this.minIntervalMs);
    const elapsedSinceStart = this.lastTickStartedAt > 0 ? Math.max(0, now - this.lastTickStartedAt) : targetGapMs;
    let delayMs = Math.max(0, targetGapMs - elapsedSinceStart);
    if (this.tickTimestamps.length >= this.maxTicksPerMinute) {
      const windowWaitMs = Math.max(0, this.tickTimestamps[0] + 6e4 - now);
      delayMs = Math.max(delayMs, windowWaitMs);
    }
    return Math.max(immediateRequested ? 0 : 100, delayMs);
  }
  scheduleNext(immediateRequested, allowBurst = false) {
    if (this.stopped || this.paused && !immediateRequested || this.inFlight) return;
    this.clearTimer();
    const delayMs = this.computeNextDelayMs(immediateRequested, allowBurst);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runCycle();
    }, delayMs);
  }
  async runCycle() {
    if (this.stopped || this.inFlight) return;
    const cycleWaiters = this.triggerWaiters.splice(0);
    this.pendingImmediateBypass = false;
    const now = Date.now();
    this.lastTickStartedAt = now;
    this.pruneWindow(now);
    this.tickTimestamps.push(now);
    const execution = (async () => {
      try {
        await this.onTick();
      } catch (err) {
        this.onError?.(err);
      } finally {
        this.inFlight = null;
        for (const resolve of cycleWaiters) {
          resolve();
        }
        if (!this.stopped) {
          const hasQueuedTrigger = this.triggerWaiters.length > 0;
          const allowBurst = this.pendingImmediateBypass;
          this.pendingImmediateBypass = false;
          if (!this.paused || hasQueuedTrigger) {
            this.scheduleNext(hasQueuedTrigger, allowBurst);
          }
        } else {
          this.resolveTriggerWaiters();
        }
      }
    })();
    this.inFlight = execution;
    await execution;
  }
};

// server.ts
var PORT = Number(process.env.PORT) || 3e3;
async function bootstrap() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  const initialPlugins = await getInstalledPlugins();
  let broadcast = () => void 0;
  const engine = new VelocityTelemetryEngine(initialPlugins);
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const reqPath = (request.url || "").split("?")[0];
    if (reqPath === "/ws") {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    }
  });
  broadcast = (message) => {
    if (wss.clients.size === 0) return;
    let raw = null;
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        if (raw === null) raw = JSON.stringify(message);
        client.send(raw);
      }
    }
  };
  function broadcastAll(messages) {
    for (const message of messages) {
      broadcast(message);
    }
  }
  const hasActiveClients = (excluding) => {
    for (const client of wss.clients) {
      if (client !== excluding && (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING)) {
        return true;
      }
    }
    return false;
  };
  const telemetryScheduler = new RateLimitedTelemetryScheduler({
    intervalMs: engine.getProbeIntervalMs(),
    minIntervalMs: 5e3,
    onTick: async () => {
      const prevVersion = engine.getCurrentVersion();
      const tick = await engine.tick();
      if (wss.clients.size > 0) {
        broadcast({
          type: "telemetry:tick",
          payload: tick.tickDelta
        });
        if (tick.newEvent) {
          broadcast({ type: "event:new", payload: tick.newEvent });
        }
        if (tick.newLog) {
          broadcast({ type: "log:new", payload: tick.newLog });
        }
      }
      const nextVersion = engine.getCurrentVersion();
      if (nextVersion && nextVersion !== prevVersion) {
        checkVelocityVersion(nextVersion).then((velStatus) => {
          engine.setVelocityUpdate(velStatus);
          broadcast({ type: "velocityUpdate:updated", payload: velStatus });
        }).catch(() => void 0);
      }
    },
    onError: (err) => {
      console.error("Telemetry tick error:", err);
    }
  });
  telemetryScheduler.start({ paused: true });
  wss.on("connection", (ws) => {
    const wasIdle = !hasActiveClients(ws);
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("close", () => {
      if (!hasActiveClients(ws)) {
        telemetryScheduler.pause();
      }
    });
    const initPayload = {
      type: "state:init",
      payload: engine.getState()
    };
    ws.send(JSON.stringify(initPayload));
    if (wasIdle && engine.getState().status !== "paused") {
      void telemetryScheduler.resume(true);
    }
  });
  let heartbeatTimer = null;
  let heartbeatStopped = false;
  const scheduleHeartbeat = () => {
    if (heartbeatStopped) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (heartbeatStopped) return;
      for (const client of wss.clients) {
        const sock = client;
        if (sock.isAlive === false) {
          sock.terminate();
          continue;
        }
        sock.isAlive = false;
        if (sock.readyState === WebSocket.OPEN) {
          sock.ping();
        }
      }
      if (!hasActiveClients()) {
        telemetryScheduler.pause();
      }
      scheduleHeartbeat();
    }, 3e4);
  };
  scheduleHeartbeat();
  wss.on("close", () => {
    heartbeatStopped = true;
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  });
  Promise.all([
    checkVelocityVersion(engine.getCurrentVersion()),
    checkAllPluginUpdates().catch(() => initialPlugins)
  ]).then(([velStatus, updatedPlugins]) => {
    engine.setVelocityUpdate(velStatus);
    const pluginsDelta = engine.setPlugins(updatedPlugins);
    broadcast({ type: "velocityUpdate:updated", payload: velStatus });
    if (pluginsDelta) {
      broadcast({ type: "plugins:delta", payload: pluginsDelta });
    }
  }).catch(() => void 0);
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, clients: wss.clients.size });
  });
  app.get("/api/state", (_req, res) => {
    res.json(engine.getState());
  });
  app.post("/api/proxy/probe", async (_req, res) => {
    try {
      await telemetryScheduler.triggerNow({ allowTargetSwitchBurst: true });
      res.json({ ok: true, state: engine.getState() });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Probe execution failed"
      });
    }
  });
  app.post("/api/proxy/monitoring", async (req, res) => {
    const paused = Boolean(req.body?.paused);
    const { messages } = engine.setMonitoringPaused(paused);
    broadcastAll(messages);
    if (paused) {
      telemetryScheduler.pause();
    } else if (hasActiveClients()) {
      await telemetryScheduler.resume(true);
    }
    res.json({ ok: true, state: engine.getState() });
  });
  app.post("/api/updates/check", async (_req, res) => {
    try {
      const currentVersion = engine.getCurrentVersion();
      const [velStatus, allPlugins] = await Promise.all([
        checkVelocityVersion(currentVersion),
        checkAllPluginUpdates()
      ]);
      engine.setVelocityUpdate(velStatus);
      const pluginsDelta = engine.setPlugins(allPlugins);
      const outdatedPlugins = allPlugins.filter((p) => p.updateAvailable).length;
      const summary = `${!velStatus.currentVersion ? "Latest Velocity build fetched from PaperMC" : velStatus.outdated ? "Velocity update available" : "Velocity up to date"} \xB7 ${outdatedPlugins} plugin update${outdatedPlugins === 1 ? "" : "s"} available`;
      const evt = engine.addEvent(
        "proxy",
        velStatus.outdated || outdatedPlugins > 0 ? "warning" : "success",
        summary
      );
      broadcast({ type: "velocityUpdate:updated", payload: velStatus });
      if (pluginsDelta) broadcast({ type: "plugins:delta", payload: pluginsDelta });
      broadcast({ type: "event:new", payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: "log:new", payload: latestLog });
      res.json({ ok: true, velocityUpdate: velStatus, plugins: allPlugins });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Failed to check updates"
      });
    }
  });
  app.put("/api/proxy/config", async (req, res) => {
    try {
      const { config: updated, targetChanged, messages } = await engine.updateConfig(req.body || {});
      telemetryScheduler.configure({
        intervalMs: updated.probeIntervalMs,
        minIntervalMs: 5e3
      });
      broadcastAll(messages);
      if (hasActiveClients()) {
        await telemetryScheduler.resume(targetChanged);
      } else if (targetChanged) {
        await telemetryScheduler.triggerNow({ allowTargetSwitchBurst: true });
      }
      res.json({ ok: true, config: updated, state: engine.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid proxy config" });
    }
  });
  app.post("/api/backends", async (req, res) => {
    try {
      const { node, messages } = await engine.addBackendServer({
        name: String(req.body?.name || ""),
        host: String(req.body?.host || ""),
        port: Number(req.body?.port || 25565),
        maxPlayers: Number(req.body?.maxPlayers || 0)
      });
      broadcastAll(messages);
      res.status(201).json({ ok: true, node });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to add backend node" });
    }
  });
  app.post("/api/backends/:id/ping", async (req, res) => {
    try {
      const { node, messages } = await engine.pingBackendServer(req.params.id);
      broadcastAll(messages);
      res.json({ ok: true, node });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : "Backend node not found" });
    }
  });
  app.delete("/api/backends/:id", (req, res) => {
    try {
      const { messages } = engine.removeBackendServer(req.params.id);
      broadcastAll(messages);
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : "Backend node not found" });
    }
  });
  app.post("/api/console/command", async (req, res) => {
    try {
      const command = String(req.body?.command || "");
      const result = await engine.executeCommand(command);
      broadcastAll(result.incrementalMessages);
      res.json({ ok: true, logs: result.outputLogs });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Command execution failed"
      });
    }
  });
  app.post("/api/console/clear", (_req, res) => {
    const initialLog = engine.clearLogs();
    broadcast({ type: "logs:cleared", payload: { initialLog } });
    res.json({ ok: true });
  });
  app.get("/api/hangar/projects", async (req, res) => {
    try {
      const data = await searchHangarProjects({
        q: typeof req.query.q === "string" ? req.query.q : void 0,
        sort: typeof req.query.sort === "string" ? req.query.sort : void 0,
        category: typeof req.query.category === "string" ? req.query.category : void 0,
        limit: req.query.limit ? Number(req.query.limit) : 18,
        offset: req.query.offset ? Number(req.query.offset) : 0
      });
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Failed to query Hangar API"
      });
    }
  });
  app.get("/api/hangar/projects/:slug/versions", async (req, res) => {
    try {
      const versions = await getHangarProjectVersions(req.params.slug, 15);
      res.json({ versions });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to fetch versions from Hangar"
      });
    }
  });
  app.post("/api/plugins/install", async (req, res) => {
    try {
      const slug = String(req.body?.slug || "");
      const version = req.body?.version ? String(req.body.version) : void 0;
      const { plugin, allPlugins } = await installHangarPlugin(slug, version);
      const pluginsDelta = engine.setPlugins(allPlugins);
      const evt = engine.addEvent(
        "plugin",
        "success",
        `Installed ${plugin.name} v${plugin.installedVersion} from Hangar (${plugin.fileName})`
      );
      if (pluginsDelta) broadcast({ type: "plugins:delta", payload: pluginsDelta });
      broadcast({ type: "event:new", payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: "log:new", payload: latestLog });
      res.status(201).json({ ok: true, plugin, plugins: allPlugins });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to install Hangar plugin"
      });
    }
  });
  app.post("/api/plugins/:slug/toggle", async (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const { plugin, allPlugins } = await togglePluginEnabled(req.params.slug, enabled);
      const pluginsDelta = engine.setPlugins(allPlugins);
      const evt = engine.addEvent(
        "plugin",
        "info",
        `${enabled ? "Enabled" : "Disabled"} plugin ${plugin.name} (${plugin.fileName}${enabled ? "" : ".disabled"})`
      );
      if (pluginsDelta) broadcast({ type: "plugins:delta", payload: pluginsDelta });
      broadcast({ type: "event:new", payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: "log:new", payload: latestLog });
      res.json({ ok: true, plugin, plugins: allPlugins });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to toggle plugin"
      });
    }
  });
  app.post("/api/plugins/:slug/update", async (req, res) => {
    try {
      const { plugin, allPlugins } = await installHangarPlugin(req.params.slug);
      const pluginsDelta = engine.setPlugins(allPlugins);
      const evt = engine.addEvent(
        "plugin",
        "success",
        `Updated ${plugin.name} to v${plugin.installedVersion} from Hangar`
      );
      if (pluginsDelta) broadcast({ type: "plugins:delta", payload: pluginsDelta });
      broadcast({ type: "event:new", payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: "log:new", payload: latestLog });
      res.json({ ok: true, plugin, plugins: allPlugins });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to update plugin"
      });
    }
  });
  app.post("/api/plugins/check-updates", async (_req, res) => {
    try {
      const allPlugins = await checkAllPluginUpdates();
      const pluginsDelta = engine.setPlugins(allPlugins);
      const outdated = allPlugins.filter((p) => p.updateAvailable).length;
      const evt = engine.addEvent(
        "plugin",
        outdated > 0 ? "warning" : "info",
        `Checked Hangar for updates across ${allPlugins.length} plugins (${outdated} update${outdated === 1 ? "" : "s"} available)`
      );
      if (pluginsDelta) broadcast({ type: "plugins:delta", payload: pluginsDelta });
      broadcast({ type: "event:new", payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: "log:new", payload: latestLog });
      res.json({ ok: true, plugins: allPlugins });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Failed to check Hangar updates"
      });
    }
  });
  app.delete("/api/plugins/:slug", async (req, res) => {
    try {
      const allPlugins = await uninstallPlugin(req.params.slug);
      const pluginsDelta = engine.setPlugins(allPlugins);
      const evt = engine.addEvent("plugin", "warning", `Uninstalled plugin ${req.params.slug}`);
      if (pluginsDelta) broadcast({ type: "plugins:delta", payload: pluginsDelta });
      broadcast({ type: "event:new", payload: evt });
      const latestLog = engine.getLatestLog();
      if (latestLog) broadcast({ type: "log:new", payload: latestLog });
      res.json({ ok: true, plugins: allPlugins });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : "Plugin not found"
      });
    }
  });
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: { server },
        allowedHosts: true
      },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path2.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path2.join(distDir, "index.html"));
    });
  }
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`VelocityManager server listening on http://0.0.0.0:${PORT}`);
  });
  const shutdown = () => {
    telemetryScheduler.stop();
    heartbeatStopped = true;
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    engine.dispose();
    for (const client of wss.clients) {
      client.close(1001, "Server shutting down");
    }
    wss.close();
    const forceTimer = setTimeout(() => process.exit(0), 3e3);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
bootstrap().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});

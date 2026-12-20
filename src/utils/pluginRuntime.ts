import type { BridgeRemotePlugin, InstalledPlugin } from '../types/velocity';

export type PluginRuntimeState =
  | 'applied'
  | 'pending-install'
  | 'pending-update'
  | 'pending-disable'
  | 'disabled'
  | 'bridge-offline';

export interface PluginRuntimeStatus {
  state: PluginRuntimeState;
  needsRestart: boolean;
  matchedRemote: BridgeRemotePlugin | null;
  runningVersion: string | null;
  label: string;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function stripJarVersionStem(fileName: string): string {
  const base = fileName.replace(/\.disabled$/i, '').replace(/\.jar$/i, '');
  // Strip trailing version/build segments like "-5.4.145", "-1.2.3+build.4", "-b711", "-velocity-2.1.0"
  return base.replace(
    /[-_](?:v?\d+(?:\.\d+)*(?:[-_.+][a-z0-9._-]+)*|b\d+|r\d+)$/i,
    ''
  );
}

export function normalizePluginVersion(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/^v(?=\d)/i, '')
    .replace(/\+[a-z0-9._-]+$/i, '')
    .replace(/[-_](?:velocity|paper|spigot|purpur|folia|bungee(?:cord)?|bukkit|universal|all|release)$/i, '')
    .toLowerCase();
}

export function pluginVersionsMatch(stagedVersion: string, runningVersion: string | null | undefined): boolean {
  const a = normalizePluginVersion(stagedVersion);
  const b = normalizePluginVersion(runningVersion);
  if (!a || !b || b === 'unknown') return false;
  if (a === b) return true;
  // Also tolerate a trailing ".0" difference (e.g. "1.2" vs "1.2.0")
  const trimZero = (v: string) => v.replace(/(\.\d+)\.0$/, '$1');
  return trimZero(a) === trimZero(b);
}

export function hasExactRemoteFileMatch(
  plugin: InstalledPlugin,
  matched: BridgeRemotePlugin | null
): boolean {
  if (!matched?.fileName) return false;
  const stagedJar = plugin.fileName.replace(/\.disabled$/i, '').toLowerCase();
  const remoteJar = matched.fileName.replace(/\.disabled$/i, '').toLowerCase();
  return Boolean(stagedJar && remoteJar && stagedJar === remoteJar);
}

export function findMatchingRemotePlugin(
  plugin: InstalledPlugin,
  remotePlugins: BridgeRemotePlugin[]
): BridgeRemotePlugin | null {
  if (remotePlugins.length === 0) return null;

  const pluginJar = plugin.fileName.replace(/\.disabled$/i, '').toLowerCase();

  // 1. Exact JAR filename match (reported by Velocity bridge)
  for (const rp of remotePlugins) {
    if (rp.fileName && rp.fileName.replace(/\.disabled$/i, '').toLowerCase() === pluginJar) {
      return rp;
    }
  }

  // 2. Exact normalized identifier match against slug, name, or JAR stem
  const stem = stripJarVersionStem(plugin.fileName);
  const candidateKeys = new Set(
    [
      normalizeToken(plugin.slug),
      normalizeToken(plugin.name),
      normalizeToken(stem),
      normalizeToken(stem.replace(/(?:[-_]?velocity)$/i, '')),
      normalizeToken(plugin.slug.replace(/(?:[-_]?velocity)$/i, '')),
    ].filter(Boolean)
  );

  for (const rp of remotePlugins) {
    const rpId = normalizeToken(rp.id);
    const rpName = normalizeToken(rp.name);
    const rpIdBase = normalizeToken(rp.id.replace(/(?:[-_]?velocity)$/i, ''));
    if (
      (rpId && candidateKeys.has(rpId)) ||
      (rpName && candidateKeys.has(rpName)) ||
      (rpIdBase && candidateKeys.has(rpIdBase))
    ) {
      return rp;
    }
  }

  return null;
}

export function evaluatePluginRuntimeStatus(
  plugin: InstalledPlugin,
  bridgeConnected: boolean,
  remotePlugins: BridgeRemotePlugin[],
  targetName = 'Velocity'
): PluginRuntimeStatus {
  if (!bridgeConnected) {
    return {
      state: 'bridge-offline',
      needsRestart: false,
      matchedRemote: null,
      runningVersion: null,
      label: plugin.enabled ? 'Staged locally (Bridge offline)' : 'Disabled locally',
    };
  }

  const matched = findMatchingRemotePlugin(plugin, remotePlugins);
  const runningVersion = matched?.version && matched.version !== 'unknown' ? matched.version : null;

  // Explicit server-tracked pending actions take precedence if the server hasn't restarted yet
  if (plugin.pendingAction === 'disable') {
    return {
      state: 'pending-disable',
      needsRestart: true,
      matchedRemote: matched,
      runningVersion,
      label: runningVersion
        ? `Disabled on disk · Still running v${runningVersion}`
        : `Disabled on disk · Restart ${targetName} to apply`,
    };
  }

  if (plugin.pendingAction === 'update') {
    const prevVer = runningVersion || plugin.pendingPreviousVersion || null;
    return {
      state: 'pending-update',
      needsRestart: true,
      matchedRemote: matched,
      runningVersion: prevVer,
      label: prevVer
        ? `Pending update · Running v${prevVer}`
        : `Update staged · Restart ${targetName} to apply`,
    };
  }

  if (plugin.pendingAction === 'install' || plugin.pendingAction === 'enable') {
    return {
      state: 'pending-install',
      needsRestart: true,
      matchedRemote: matched,
      runningVersion,
      label:
        plugin.pendingAction === 'enable'
          ? `Enabled on disk · Restart ${targetName} to load`
          : `Installed · Restart ${targetName} to apply`,
    };
  }

  // Live runtime comparison fallback (also catches pre-existing / manual JAR state)
  if (!plugin.enabled) {
    if (matched) {
      return {
        state: 'pending-disable',
        needsRestart: true,
        matchedRemote: matched,
        runningVersion,
        label: runningVersion
          ? `Disabled on disk · Still running v${runningVersion}`
          : `Disabled on disk · Restart ${targetName} to unload`,
      };
    }
    return {
      state: 'disabled',
      needsRestart: false,
      matchedRemote: null,
      runningVersion: null,
      label: 'Disabled',
    };
  }

  if (!matched) {
    return {
      state: 'pending-install',
      needsRestart: true,
      matchedRemote: null,
      runningVersion: null,
      label: `Not yet loaded · Restart ${targetName} to apply`,
    };
  }

  if (
    runningVersion &&
    !hasExactRemoteFileMatch(plugin, matched) &&
    !pluginVersionsMatch(plugin.installedVersion, runningVersion)
  ) {
    return {
      state: 'pending-update',
      needsRestart: true,
      matchedRemote: matched,
      runningVersion,
      label: `Running v${runningVersion} · Staged v${plugin.installedVersion}`,
    };
  }

  return {
    state: 'applied',
    needsRestart: false,
    matchedRemote: matched,
    runningVersion: runningVersion || plugin.installedVersion,
    label: `Running v${runningVersion || plugin.installedVersion}`,
  };
}

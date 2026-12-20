import fsSync from 'node:fs';

function parseSemver(raw: string): { tuple: [number, number, number]; prerelease: string | null } | null {
  const withoutPrefix = raw.trim().replace(/^v/i, '');
  const dashIdx = withoutPrefix.indexOf('-');
  const core = (dashIdx >= 0 ? withoutPrefix.slice(0, dashIdx) : withoutPrefix).trim();
  const prerelease = dashIdx >= 0 ? withoutPrefix.slice(dashIdx + 1).trim().toLowerCase() || null : null;
  const match = core.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return {
    tuple: [
      Number(match[1]),
      Number(match[2] ?? 0),
      Number(match[3] ?? 0),
    ],
    prerelease,
  };
}

function comparePrerelease(a: string | null, b: string | null): number {
  if (a === b) return 0;
  // Release version (no prerelease) is newer than any prerelease
  if (a === null) return 1;
  if (b === null) return -1;

  const partsA = a.split('.');
  const partsB = b.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;

    const na = /^\d+$/.test(pa) ? Number(pa) : null;
    const nb = /^\d+$/.test(pb) ? Number(pb) : null;
    if (na !== null && nb !== null) {
      return na - nb;
    }
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return pa.localeCompare(pb);
  }
  return 0;
}

export function compareBridgeVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    for (let i = 0; i < 3; i += 1) {
      if (pa.tuple[i] !== pb.tuple[i]) return pa.tuple[i] - pb.tuple[i];
    }
    return comparePrerelease(pa.prerelease, pb.prerelease);
  }
  return a.trim().localeCompare(b.trim());
}

export function isBridgePluginOutdated(
  installedVersion: string | null | undefined,
  latestVersion: string,
  options?: { treatMissingAsOutdated?: boolean }
): boolean {
  if (!installedVersion || !installedVersion.trim() || installedVersion.trim().toLowerCase() === 'unknown') {
    return Boolean(options?.treatMissingAsOutdated);
  }
  return compareBridgeVersions(installedVersion, latestVersion) < 0;
}

export function readPluginVersionFromPom(pomPath: string, fallback = '1.2.0'): string {
  try {
    const xml = fsSync.readFileSync(pomPath, 'utf8');
    // Match the project's own <version> (before <properties> / <dependencies> / <build>)
    const header = xml.split(/<(?:properties|dependencies|build)\b/i)[0] ?? xml;
    const match = header.match(/<version>\s*([^<\s]+)\s*<\/version>/i);
    if (match?.[1]) {
      return match[1].trim().slice(0, 32);
    }
  } catch {
    // Fallback when pom.xml is absent
  }
  return fallback;
}

export function stampPomVersion(xml: string, version: string): string {
  const splitMatch = xml.match(/<(?:properties|dependencies|build)\b/i);
  if (splitMatch && typeof splitMatch.index === 'number') {
    const head = xml.slice(0, splitMatch.index);
    const tail = xml.slice(splitMatch.index);
    return head.replace(/(<version>\s*)([^<\s]+)(\s*<\/version>)/i, `$1${version}$3`) + tail;
  }
  return xml.replace(/(<version>\s*)([^<\s]+)(\s*<\/version>)/i, `$1${version}$3`);
}

export function stampVelocityPluginJavaVersion(javaSource: string, version: string): string {
  return javaSource
    .replace(/(@Plugin\s*\([\s\S]*?\bversion\s*=\s*")[^"]+(")/, `$1${version}$2`)
    .replace(/(getDescription\(\)\.getVersion\(\)\)?\s*\.orElse\(")[^"]+("\))/, `$1${version}$2`);
}

export function stampNodePluginYmlVersion(yml: string, version: string): string {
  return yml.replace(/^version:[ \t]*[^\r\n]+/m, `version: ${version}`);
}

export function readAppVersionFromPackageJson(pkgPath: string, fallback = '1.2.0'): string {
  try {
    const raw = fsSync.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim().slice(0, 32);
    }
  } catch {
    // Fallback when package.json is absent
  }
  return fallback;
}

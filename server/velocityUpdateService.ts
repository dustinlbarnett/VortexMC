import type { VelocityUpdateStatus } from '../src/types/velocity.ts';

const PAPERMC_VELOCITY_URL = 'https://fill.papermc.io/v3/projects/velocity';

interface FillProjectResponse {
  versions?: Record<string, string[]>;
}

interface FillBuild {
  id: number;
  channel?: string;
  time?: string;
}

interface ParsedVelocityVersion {
  version: string;
  semver: [number, number, number] | null;
  isSnapshot: boolean;
  isProtocolRange: boolean;
  build: number | null;
  major: string | null;
}

function parseSemverTuple(ver: string): [number, number, number] | null {
  const m = ver.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

function compareSemverTuple(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function parseCurrentVelocityString(raw: string): ParsedVelocityVersion {
  const cleaned = raw.replace(/^Velocity\s+/i, '').trim();

  // TCP SLP pings from Velocity report the supported Minecraft client range (e.g. "1.7.2-1.21.11"),
  // not Velocity's own software version/build.
  const isProtocolRange =
    /^\d+\.\d+(?:\.\d+)?-\d+\.\d+(?:\.\d+)?$/i.test(cleaned) ||
    /^1\.\d+(?:\.\d+)?-1\.\d+/i.test(cleaned);

  const gitBuildMatch = cleaned.match(/\(\s*git-[a-z0-9]+-b(\d+)\s*\)$/i);
  const directBuildMatch = cleaned.match(/(?:\(\s*b?(\d+)\s*\)|#(\d+)|-(\d+))$/i);
  const build = gitBuildMatch
    ? Number(gitBuildMatch[1])
    : directBuildMatch
    ? Number(directBuildMatch[1] || directBuildMatch[2] || directBuildMatch[3])
    : null;

  const versionOnly = cleaned
    .replace(/\s*\(\s*git-[a-z0-9]+-b\d+\s*\)\s*$/i, '')
    .replace(/\s*\(\s*b?\d+\s*\)\s*$/i, '')
    .replace(/\s*#\d+\s*$/i, '')
    .replace(/(-\d+)$/i, '')
    .trim();

  const semver = parseSemverTuple(versionOnly);
  const major = semver ? `${semver[0]}.0.0` : null;

  return {
    version: versionOnly || cleaned,
    semver,
    isSnapshot: versionOnly.toUpperCase().includes('SNAPSHOT'),
    isProtocolRange,
    build: build !== null && Number.isFinite(build) ? build : null,
    major,
  };
}

function pickLatestStable(list: string[]): string | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const stable = list.find((v) => !v.toUpperCase().includes('SNAPSHOT'));
  return stable || list[0] || null;
}

function pickLatestAny(list: string[]): string | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  return list[0] || null;
}

async function fetchLatestBuildId(version: string): Promise<number | null> {
  try {
    const res = await fetch(
      `${PAPERMC_VELOCITY_URL}/versions/${encodeURIComponent(version)}/builds`,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'VortexMC-Dashboard/1.0',
        },
        signal: AbortSignal.timeout(7000),
      }
    );
    if (!res.ok) return null;
    const builds = (await res.json()) as FillBuild[];
    if (!Array.isArray(builds) || builds.length === 0) return null;
    return builds[0]?.id ?? null;
  } catch {
    return null;
  }
}

export async function checkVelocityVersion(
  currentRawVersion: string
): Promise<VelocityUpdateStatus> {
  const checkedAt = Date.now();
  const parsed = parseCurrentVelocityString(currentRawVersion);

  try {
    const res = await fetch(PAPERMC_VELOCITY_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'VortexMC-Dashboard/1.0',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      throw new Error(`PaperMC API responded with HTTP ${res.status}`);
    }

    const data = (await res.json()) as FillProjectResponse;
    const versionsMap = data.versions || {};

    // Determine highest major family (e.g. "4.0.0", "3.0.0")
    const familyKeys = Object.keys(versionsMap).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true })
    );
    const topFamily = familyKeys[0];
    const topFamilyList = topFamily ? versionsMap[topFamily] || [] : [];

    // If the user is running a SNAPSHOT build, compare against the latest build in the top family
    // (including snapshot channel if newer); otherwise compare against the latest stable release.
    const latestStableVer = pickLatestStable(topFamilyList);
    const latestOverallVer = parsed.isSnapshot
      ? pickLatestAny(topFamilyList) ?? latestStableVer
      : latestStableVer;

    const branchKey =
      !parsed.isProtocolRange && parsed.major && versionsMap[parsed.major]
        ? parsed.major
        : topFamily;
    const branchList = branchKey ? versionsMap[branchKey] || [] : [];
    const latestBranchVer = parsed.isSnapshot
      ? pickLatestAny(branchList) ?? pickLatestStable(branchList)
      : pickLatestStable(branchList);

    const [overallBuild, branchBuild] = await Promise.all([
      latestOverallVer ? fetchLatestBuildId(latestOverallVer) : Promise.resolve(null),
      latestBranchVer && latestBranchVer !== latestOverallVer
        ? fetchLatestBuildId(latestBranchVer)
        : Promise.resolve(null),
    ]);

    const formatVer = (ver: string | null, build: number | null) =>
      ver ? (build !== null ? `${ver} (b${build})` : ver) : null;

    const latestFormatted = formatVer(latestOverallVer, overallBuild);
    const branchFormatted =
      latestBranchVer === latestOverallVer
        ? latestFormatted
        : formatVer(latestBranchVer, branchBuild);

    const hasCurrentVersion = Boolean(currentRawVersion.trim());
    let outdated = false;

    if (hasCurrentVersion && !parsed.isProtocolRange && latestOverallVer) {
      const targetSemver = parseSemverTuple(latestOverallVer);
      const sameVersionString =
        parsed.version.toLowerCase() === latestOverallVer.toLowerCase();

      if (sameVersionString) {
        outdated =
          overallBuild !== null && parsed.build !== null && parsed.build < overallBuild;
      } else if (parsed.semver && targetSemver) {
        const cmp = compareSemverTuple(parsed.semver, targetSemver);
        if (cmp < 0) {
          outdated = true;
        } else if (cmp > 0) {
          outdated = false;
        } else {
          // Equal X.Y.Z where one is -SNAPSHOT and the other is release:
          // release (4.3.1) is newer than 4.3.1-SNAPSHOT, whereas 4.3.1 is not older than 4.3.1-SNAPSHOT.
          const targetIsSnap = latestOverallVer.toUpperCase().includes('SNAPSHOT');
          outdated = parsed.isSnapshot && !targetIsSnap;
        }
      } else {
        outdated = true;
      }
    }

    return {
      currentVersion: currentRawVersion,
      latestVersion: latestFormatted,
      latestBranchVersion: branchFormatted,
      outdated,
      checkedAt,
      error: null,
    };
  } catch (err) {
    return {
      currentVersion: currentRawVersion,
      latestVersion: null,
      latestBranchVersion: null,
      outdated: false,
      checkedAt,
      error: err instanceof Error ? err.message : 'Unable to reach PaperMC Fill API',
    };
  }
}

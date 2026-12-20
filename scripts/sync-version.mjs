import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readPackageVersion() {
  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error('package.json is missing a valid "version" string');
  }
  return parsed.version.trim();
}

function updateFileIfChanged(relPath, transform) {
  const absPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Expected file not found: ${relPath}`);
  }
  const current = fs.readFileSync(absPath, 'utf8');
  const next = transform(current);
  if (next !== current) {
    fs.writeFileSync(absPath, next, 'utf8');
    return true;
  }
  return false;
}

function stampPomHeaderVersion(xml, version) {
  const splitMatch = xml.match(/<(?:properties|dependencies|build)\b/i);
  if (splitMatch && typeof splitMatch.index === 'number') {
    const head = xml.slice(0, splitMatch.index);
    const tail = xml.slice(splitMatch.index);
    if (!/<version>[^<]+<\/version>/i.test(head)) {
      throw new Error('Could not locate project <version> before <properties>/<dependencies>/<build>');
    }
    return head.replace(/(<version>\s*)([^<\s]+)(\s*<\/version>)/i, `$1${version}$3`) + tail;
  }
  if (!/<version>[^<]+<\/version>/i.test(xml)) {
    throw new Error('Could not locate project <version> in pom.xml');
  }
  return xml.replace(/(<version>\s*)([^<\s]+)(\s*<\/version>)/i, `$1${version}$3`);
}

function main() {
  const version = readPackageVersion();
  const updatedFiles = [];

  const apply = (relPath, transform) => {
    if (updateFileIfChanged(relPath, transform)) {
      updatedFiles.push(relPath);
    }
  };

  apply('bridge-plugin/pom.xml', (xml) => stampPomHeaderVersion(xml, version));

  apply('bridge-plugin/src/main/java/dev/vortexmc/bridge/VortexMCBridgePlugin.java', (java) => {
    let next = java.replace(
      /(@Plugin\s*\([\s\S]*?\bversion\s*=\s*")[^"]+(")/,
      `$1${version}$2`
    );
    next = next.replace(
      /(getDescription\(\)\.getVersion\(\)\)?\s*\.orElse\(")[^"]+("\))/,
      `$1${version}$2`
    );
    return next;
  });

  apply('node-bridge-plugin/pom.xml', (xml) => stampPomHeaderVersion(xml, version));

  apply('node-bridge-plugin/src/main/resources/plugin.yml', (yml) =>
    yml.replace(/^version:[ \t]*[^\r\n]+/m, `version: ${version}`)
  );

  apply('src/utils/appVersion.ts', (src) =>
    src.replace(/(: ')[^']+(';)/, `$1${version}$2`)
  );

  apply('vite.config.ts', (src) =>
    src.replace(/(return ')[^']+(';\s*\}\s*export default defineConfig)/, `$1${version}$2`)
  );

  apply('server/bridgeVersion.ts', (src) =>
    src
      .replace(
        /(readPluginVersionFromPom\(pomPath: string, fallback = ')[^']+('\))/,
        `$1${version}$2`
      )
      .replace(
        /(readAppVersionFromPackageJson\(pkgPath: string, fallback = ')[^']+('\))/,
        `$1${version}$2`
      )
  );

  apply('server/bridgeManager.ts', (src) =>
    src.replace(/(const latestPluginVersion = options\.latestPluginVersion \|\| ')[^']+(';)/, `$1${version}$2`)
  );

  apply('server/nodeBridgeManager.ts', (src) =>
    src.replace(/(latestPluginVersion = ')[^']+(')/, `$1${version}$2`)
  );

  apply('server/velocityEngine.ts', (src) =>
    src
      .replace(/(latestPluginVersion: ')[^']+(',)/, `$1${version}$2`)
      .replace(/(private appVersion = ')[^']+(';)/, `$1${version}$2`)
      .replace(/(private latestNodeBridgeVersion = ')[^']+(';)/, `$1${version}$2`)
  );

  apply('server.ts', (src) =>
    src.replace(
      /(readAppVersionFromPackageJson\(\s*path\.resolve\(process\.cwd\(\), 'package\.json'\),\s*')[^']+('\s*\))/,
      `$1${version}$2`
    )
  );

  if (updatedFiles.length > 0) {
    console.log(`Synced v${version} across ${updatedFiles.length} file(s): ${updatedFiles.join(', ')}`);
  }
}

main();

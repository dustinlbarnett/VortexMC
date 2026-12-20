import type { ServerConfigFormat } from '../types/velocity.ts';

export interface AllowedServerConfigSpec {
  path: string;
  label: string;
  format: ServerConfigFormat;
  description: string;
  restartNote: string;
  quickTips: string[];
}

export const ALLOWED_NODE_CONFIG_FILES: readonly AllowedServerConfigSpec[] = [
  {
    path: 'server.properties',
    label: 'server.properties',
    format: 'properties',
    description: 'Core Minecraft server gameplay, world generation, network, and security settings.',
    restartNote: 'Minecraft reads server.properties on startup. Restart this server after saving for changes to take effect.',
    quickTips: [
      'When behind Velocity, set online-mode=false so the proxy handles Mojang authentication.',
      'Ensure server-port matches the endpoint registered in Velocity.',
    ],
  },
  {
    path: 'config/paper-global.yml',
    label: 'config/paper-global.yml',
    format: 'yaml',
    description: 'Paper modern Velocity forwarding, packet limits, watchdog, and global engine options.',
    restartNote: 'Most paper-global.yml settings require a server restart (or /paper reload where supported).',
    quickTips: [
      'For Velocity modern forwarding, enable proxies.velocity.enabled: true and set proxies.velocity.secret.',
      'Never use Tab characters for indentation in YAML files; always use spaces.',
    ],
  },
  {
    path: 'config/paper-world-defaults.yml',
    label: 'config/paper-world-defaults.yml',
    format: 'yaml',
    description: 'Default Paper chunk, mob spawning, redstone, hopper, and gameplay rules for all worlds.',
    restartNote: 'Restart the server (or run /paper reload) to apply world-defaults changes cleanly.',
    quickTips: [
      'Tuning max-auto-save-chunks-per-tick or spawn-limits here helps keep MSPT low under heavy player load.',
    ],
  },
  {
    path: 'bukkit.yml',
    label: 'bukkit.yml',
    format: 'yaml',
    description: 'Bukkit spawn-limits, end dimension toggle, ticks-per-autosave, and world settings.',
    restartNote: 'Requires a full server restart to apply changes safely.',
    quickTips: [
      'settings.allow-end controls whether Nether/End portals can enter the End dimension.',
    ],
  },
  {
    path: 'spigot.yml',
    label: 'spigot.yml',
    format: 'yaml',
    description: 'Spigot entity activation ranges, item merge radii, and legacy BungeeCord forwarding flag.',
    restartNote: 'Requires a full server restart to take effect cleanly.',
    quickTips: [
      'If using Velocity modern forwarding, keep settings.bungeecord: false here and configure config/paper-global.yml instead.',
    ],
  },
  {
    path: 'purpur.yml',
    label: 'purpur.yml',
    format: 'yaml',
    description: 'Purpur-specific entity behavior, block mechanics, and server gameplay tweaks.',
    restartNote: 'Restart the server or run /purpur reload for supported options.',
    quickTips: ['Always preserve existing 2-space indentation and avoid tab characters.'],
  },
  {
    path: 'pufferfish.yml',
    label: 'pufferfish.yml',
    format: 'yaml',
    description: 'Pufferfish async entity tracking and performance optimization flags.',
    restartNote: 'Requires a full server restart to apply changes.',
    quickTips: ['Keep indentation consistent with spaces only.'],
  },
  {
    path: 'paper.yml',
    label: 'paper.yml',
    format: 'yaml',
    description: 'Legacy Paper configuration file used on Minecraft 1.18.2 and earlier servers.',
    restartNote: 'Requires a server restart to apply changes.',
    quickTips: ['On Paper 1.19+, Velocity settings moved to config/paper-global.yml.'],
  },
];

const ALLOWED_NODE_CONFIG_MAP = new Map<string, AllowedServerConfigSpec>(
  ALLOWED_NODE_CONFIG_FILES.map((spec) => [spec.path, spec])
);

export function getAllowedNodeConfigSpec(filePath: string): AllowedServerConfigSpec | null {
  return ALLOWED_NODE_CONFIG_MAP.get(filePath.trim()) ?? null;
}

export interface ServerPropertiesEntry {
  key: string;
  value: string;
  lineNumber: number;
}

export interface ParsedServerProperties {
  entries: ServerPropertiesEntry[];
  map: Record<string, string>;
}

function unescapePropertyValue(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case '\\':
        out += '\\';
        break;
      case ':':
        out += ':';
        break;
      case '=':
        out += '=';
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
}

function escapePropertyValue(val: string): string {
  // Keep readable Minecraft formatting while escaping backslashes, newlines, and leading whitespace
  let escaped = val
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  if (escaped.startsWith(' ')) {
    escaped = `\\${escaped}`;
  }
  return escaped;
}

function findUnescapedDelimiter(line: string): number {
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '=' || ch === ':') {
      return i;
    }
  }
  return -1;
}

export function parseServerProperties(content: string): ParsedServerProperties {
  const lines = content.split(/\r?\n/);
  const entries: ServerPropertiesEntry[] = [];
  const map: Record<string, string> = {};

  let i = 0;
  while (i < lines.length) {
    const startLine = i + 1;
    let combined = lines[i];
    const trimmedStart = combined.trimStart();

    if (!trimmedStart || trimmedStart.startsWith('#') || trimmedStart.startsWith('!')) {
      i += 1;
      continue;
    }

    // Support Java .properties trailing-backslash continuation
    while (combined.endsWith('\\') && !combined.endsWith('\\\\') && i + 1 < lines.length) {
      combined = combined.slice(0, -1) + lines[i + 1].trimStart();
      i += 1;
    }

    const delimIdx = findUnescapedDelimiter(combined);
    if (delimIdx > 0) {
      const key = combined.slice(0, delimIdx).trim();
      const rawValue = combined.slice(delimIdx + 1).trimStart();
      if (key) {
        const value = unescapePropertyValue(rawValue);
        entries.push({ key, value, lineNumber: startLine });
        map[key] = value;
      }
    }
    i += 1;
  }

  return { entries, map };
}

export function updateServerPropertiesText(
  content: string,
  updates: Record<string, string>
): string {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const applied = new Set<string>();
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
      out.push(line);
      continue;
    }

    const delimIdx = findUnescapedDelimiter(line);
    if (delimIdx <= 0) {
      out.push(line);
      continue;
    }

    const key = line.slice(0, delimIdx).trim();
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      // Consume any continuation lines if we are replacing this key
      let cursor = line;
      while (cursor.endsWith('\\') && !cursor.endsWith('\\\\') && i + 1 < lines.length) {
        i += 1;
        cursor = lines[i];
      }
      out.push(`${key}=${escapePropertyValue(updates[key])}`);
      applied.add(key);
    } else {
      out.push(line);
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!applied.has(key)) {
      out.push(`${key}=${escapePropertyValue(value)}`);
    }
  }

  return out.join(newline);
}

export interface ConfigValidationResult {
  ok: boolean;
  error?: string;
  line?: number;
}

export function validateNodeConfigContent(
  filePath: string,
  content: string
): ConfigValidationResult {
  const spec = getAllowedNodeConfigSpec(filePath);
  if (!spec) {
    return { ok: false, error: `Unsupported server config file "${filePath}".` };
  }
  if (!content || !content.trim()) {
    return { ok: false, error: `${spec.path} cannot be empty.` };
  }
  if (content.includes('\0')) {
    return { ok: false, error: `${spec.path} contains invalid null bytes.` };
  }
  const encoder = new TextEncoder();
  if (encoder.encode(content).byteLength > 512 * 1024) {
    return { ok: false, error: `${spec.path} exceeds maximum allowed size (512 KB).` };
  }

  const lines = content.split(/\r?\n/);

  if (spec.format === 'properties') {
    let i = 0;
    while (i < lines.length) {
      const lineNum = i + 1;
      let combined = lines[i];
      const trimmed = combined.trimStart();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
        i += 1;
        continue;
      }
      while (combined.endsWith('\\') && !combined.endsWith('\\\\') && i + 1 < lines.length) {
        combined = combined.slice(0, -1) + lines[i + 1].trimStart();
        i += 1;
      }
      const delimIdx = findUnescapedDelimiter(combined);
      if (delimIdx <= 0) {
        return {
          ok: false,
          line: lineNum,
          error: `Line ${lineNum} in ${spec.path} must use "key=value" syntax or start with # for comments.`,
        };
      }
      const key = combined.slice(0, delimIdx).trim();
      if (!key || /\s/.test(key)) {
        return {
          ok: false,
          line: lineNum,
          error: `Line ${lineNum} has an invalid property key "${key}".`,
        };
      }
      i += 1;
    }

    const parsed = parseServerProperties(content);
    if (parsed.map['server-port'] !== undefined && parsed.map['server-port'] !== '') {
      const portNum = Number(parsed.map['server-port']);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return { ok: false, error: 'server-port must be an integer between 1 and 65535.' };
      }
    }
    if (parsed.map['max-players'] !== undefined && parsed.map['max-players'] !== '') {
      const maxPlayers = Number(parsed.map['max-players']);
      if (!Number.isInteger(maxPlayers) || maxPlayers < 0 || maxPlayers > 100000) {
        return { ok: false, error: 'max-players must be an integer between 0 and 100000.' };
      }
    }
    for (const distKey of ['view-distance', 'simulation-distance'] as const) {
      const rawDist = parsed.map[distKey];
      if (rawDist !== undefined && rawDist !== '') {
        const val = Number(rawDist);
        if (!Number.isInteger(val) || val < 2 || val > 32) {
          return { ok: false, error: `${distKey} must be an integer between 2 and 32.` };
        }
      }
    }

    return { ok: true };
  }

  // YAML structural safety checks (prevents SnakeYAML tab-indentation crashes)
  let hasContentLine = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    hasContentLine = true;
    if (/^\t+/.test(line) || /^ +\t+/.test(line)) {
      return {
        ok: false,
        line: i + 1,
        error: `Line ${i + 1} uses Tab indentation. Minecraft YAML parsers reject tabs—replace leading tabs with spaces.`,
      };
    }
  }
  if (!hasContentLine) {
    return { ok: false, error: `${spec.path} does not contain any YAML keys.` };
  }

  return { ok: true };
}

import { parse } from 'smol-toml';

export type ForwardingMode = 'none' | 'legacy' | 'bungeeguard' | 'modern';
export type PingPassthroughMode = 'disabled' | 'mods' | 'description' | 'all';

export interface TomlServerEntry {
  name: string;
  address: string;
}

export interface TomlForcedHostEntry {
  host: string;
  servers: string[];
}

export interface VelocityTomlFormValues {
  configVersion: string;
  bind: string;
  motd: string;
  showMaxPlayers: number;
  onlineMode: boolean;
  forceKeyAuthentication: boolean;
  preventClientProxyConnections: boolean;
  playerInfoForwardingMode: ForwardingMode;
  forwardingSecret: string;
  forwardingSecretFile: string;
  announceForge: boolean;
  kickExistingPlayers: boolean;
  pingPassthrough: PingPassthroughMode;
  enablePlayerAddressLogging: boolean;
  servers: TomlServerEntry[];
  tryOrder: string[];
  forcedHosts: TomlForcedHostEntry[];
  advanced: {
    compressionThreshold: number;
    compressionLevel: number;
    loginRatelimit: number;
    connectionTimeout: number;
    readTimeout: number;
    haproxyProtocol: boolean;
    tcpFastOpen: boolean;
    bungeePluginMessageChannel: boolean;
    showPingRequests: boolean;
    failoverOnUnexpectedServerDisconnect: boolean;
  };
  query: {
    enabled: boolean;
    port: number;
    map: string;
    showPlugins: boolean;
  };
}

export type TomlParseResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; line?: number; column?: number };

export function parseVelocityToml(raw: string): TomlParseResult {
  try {
    const parsed = parse(raw) as Record<string, unknown>;
    return { ok: true, data: parsed };
  } catch (err) {
    const e = err as { message?: string; line?: number; column?: number };
    return {
      ok: false,
      error: e?.message || 'Invalid TOML syntax',
      line: typeof e?.line === 'number' ? e.line : undefined,
      column: typeof e?.column === 'number' ? e.column : undefined,
    };
  }
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function extractVelocityTomlForm(parsed: Record<string, unknown>): VelocityTomlFormValues {
  const serversObj = asRecord(parsed.servers);
  const servers: TomlServerEntry[] = [];
  for (const [key, val] of Object.entries(serversObj)) {
    if (key === 'try') continue;
    if (typeof val === 'string') {
      servers.push({ name: key, address: val });
    }
  }

  const forcedObj = asRecord(parsed['forced-hosts']);
  const forcedHosts: TomlForcedHostEntry[] = Object.entries(forcedObj).map(([host, list]) => ({
    host,
    servers: asStringArray(list),
  }));

  const advancedObj = asRecord(parsed.advanced);
  const queryObj = asRecord(parsed.query);

  const rawForwarding = asString(parsed['player-info-forwarding-mode'], 'none').toLowerCase();
  const forwardingMode: ForwardingMode =
    rawForwarding === 'legacy' ||
    rawForwarding === 'bungeeguard' ||
    rawForwarding === 'modern'
      ? rawForwarding
      : 'none';

  const rawPing = asString(parsed['ping-passthrough'], 'disabled').toLowerCase();
  const pingPassthrough: PingPassthroughMode =
    rawPing === 'mods' || rawPing === 'description' || rawPing === 'all'
      ? rawPing
      : 'disabled';

  return {
    configVersion: asString(parsed['config-version'], '2.7'),
    bind: asString(parsed.bind, '0.0.0.0:25577'),
    motd: asString(parsed.motd, '<#09add3>A Velocity Server'),
    showMaxPlayers: asNumber(parsed['show-max-players'], 500),
    onlineMode: asBoolean(parsed['online-mode'], true),
    forceKeyAuthentication: asBoolean(parsed['force-key-authentication'], true),
    preventClientProxyConnections: asBoolean(parsed['prevent-client-proxy-connections'], false),
    playerInfoForwardingMode: forwardingMode,
    forwardingSecret: asString(parsed['forwarding-secret'], ''),
    forwardingSecretFile: asString(parsed['forwarding-secret-file'], ''),
    announceForge: asBoolean(parsed['announce-forge'], false),
    kickExistingPlayers: asBoolean(parsed['kick-existing-players'], false),
    pingPassthrough,
    enablePlayerAddressLogging: asBoolean(parsed['enable-player-address-logging'], true),
    servers,
    tryOrder: asStringArray(serversObj.try),
    forcedHosts,
    advanced: {
      compressionThreshold: asNumber(advancedObj['compression-threshold'], 256),
      compressionLevel: asNumber(advancedObj['compression-level'], -1),
      loginRatelimit: asNumber(advancedObj['login-ratelimit'], 3000),
      connectionTimeout: asNumber(advancedObj['connection-timeout'], 5000),
      readTimeout: asNumber(advancedObj['read-timeout'], 30000),
      haproxyProtocol: asBoolean(advancedObj['haproxy-protocol'], false),
      tcpFastOpen: asBoolean(advancedObj['tcp-fast-open'], false),
      bungeePluginMessageChannel: asBoolean(advancedObj['bungee-plugin-message-channel'], true),
      showPingRequests: asBoolean(advancedObj['show-ping-requests'], false),
      failoverOnUnexpectedServerDisconnect: asBoolean(
        advancedObj['failover-on-unexpected-server-disconnect'],
        true
      ),
    },
    query: {
      enabled: asBoolean(queryObj.enabled, false),
      port: asNumber(queryObj.port, 25577),
      map: asString(queryObj.map, 'Velocity'),
      showPlugins: asBoolean(queryObj['show-plugins'], false),
    },
  };
}

export type TomlValueInput = string | number | boolean | string[];

function formatTomlValue(value: TomlValueInput): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(Math.trunc(value));
  if (Array.isArray(value)) {
    return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
  }
  return JSON.stringify(value);
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function unquoteTomlKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function findSectionRange(lines: string[], section: string | null): {
  headerIndex: number;
  start: number;
  end: number;
} | null {
  const sectionPattern = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/;
  const sections: Array<{ name: string; index: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(sectionPattern);
    if (match) {
      sections.push({ name: match[1].trim(), index: i });
    }
  }

  if (section === null) {
    const end = sections.length > 0 ? sections[0].index : lines.length;
    return { headerIndex: -1, start: 0, end };
  }

  const foundIdx = sections.findIndex((s) => s.name === section);
  if (foundIdx === -1) return null;
  const start = sections[foundIdx].index + 1;
  const end = foundIdx + 1 < sections.length ? sections[foundIdx + 1].index : lines.length;
  return { headerIndex: sections[foundIdx].index, start, end };
}

function findValueSpan(
  lines: string[],
  startLine: number,
  endLine: number,
  targetKey: string
): { lineStart: number; lineEnd: number; indent: string; rawKey: string; trailingComment: string } | null {
  for (let i = startLine; i < endLine; i += 1) {
    const line = lines[i];
    if (/^\s*(?:#|$)/.test(line)) continue;
    const eqMatch = line.match(/^(\s*)("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!eqMatch) continue;
    const keyName = unquoteTomlKey(eqMatch[2]);
    if (keyName !== targetKey) continue;

    // Determine if the value spans multiple lines (e.g. multiline [...] or ''' / """)
    let lineEnd = i;
    const firstRest = eqMatch[3];
    if (firstRest.trimStart().startsWith('[') && !hasBalancedBrackets(firstRest)) {
      for (let j = i + 1; j < endLine; j += 1) {
        const chunk = lines.slice(i, j + 1).join('\n').slice(line.indexOf('=') + 1);
        if (hasBalancedBrackets(chunk)) {
          lineEnd = j;
          break;
        }
      }
    }

    const lastLineText = lineEnd === i ? firstRest : lines[lineEnd];
    const commentMatch = lineEnd === i ? extractTrailingComment(lastLineText) : '';
    return {
      lineStart: i,
      lineEnd,
      indent: eqMatch[1],
      rawKey: eqMatch[2],
      trailingComment: commentMatch,
    };
  }
  return null;
}

function hasBalancedBrackets(input: string): boolean {
  let depth = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (inDouble || inSingle) continue;
    if (ch === '#') {
      // Skip until newline
      const nl = input.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') depth -= 1;
  }
  return depth <= 0;
}

function extractTrailingComment(expr: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (!inDouble && !inSingle && ch === '#') {
      return ` ${expr.slice(i).trimEnd()}`;
    }
  }
  return '';
}

export function patchVelocityTomlKey(
  rawToml: string,
  section: string | null,
  key: string,
  value: TomlValueInput
): string {
  const newline = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawToml.split(/\r?\n/);
  const formattedVal = formatTomlValue(value);
  const range = findSectionRange(lines, section);

  if (!range) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('');
    }
    lines.push(`[${section}]`);
    lines.push(`${formatTomlKey(key)} = ${formattedVal}`);
    return lines.join(newline);
  }

  const existing = findValueSpan(lines, range.start, range.end, key);
  if (existing) {
    const nextLine = `${existing.indent}${existing.rawKey} = ${formattedVal}${existing.trailingComment}`;
    lines.splice(existing.lineStart, existing.lineEnd - existing.lineStart + 1, nextLine);
    return lines.join(newline);
  }

  let insertAt = range.end;
  while (insertAt > range.start && lines[insertAt - 1].trim() === '') {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, `${formatTomlKey(key)} = ${formattedVal}`);
  return lines.join(newline);
}

export function patchVelocityTomlTableEntries(
  rawToml: string,
  section: 'servers' | 'forced-hosts',
  entries: Array<{ key: string; value: TomlValueInput }>,
  preserveKeys: string[] = []
): string {
  const newline = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawToml.split(/\r?\n/);
  const range = findSectionRange(lines, section);
  const preserveSet = new Set(preserveKeys);

  const commentLines: string[] = [];
  const preservedLines: string[] = [];

  if (range) {
    let i = range.start;
    while (i < range.end) {
      const line = lines[i];
      if (/^\s*#/.test(line)) {
        commentLines.push(line);
        i += 1;
        continue;
      }
      if (/^\s*$/.test(line)) {
        i += 1;
        continue;
      }
      const eqMatch = line.match(/^(\s*)("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
      if (eqMatch) {
        const keyName = unquoteTomlKey(eqMatch[2]);
        const span = findValueSpan(lines, i, range.end, keyName);
        const spanEnd = span ? span.lineEnd : i;
        if (preserveSet.has(keyName)) {
          preservedLines.push(...lines.slice(i, spanEnd + 1));
        }
        i = spanEnd + 1;
        continue;
      }
      i += 1;
    }

    const bodyLines: string[] = [
      ...commentLines,
      ...entries.map((entry) => `${formatTomlKey(entry.key)} = ${formatTomlValue(entry.value)}`),
      ...preservedLines,
      '',
    ];
    lines.splice(range.start, range.end - range.start, ...bodyLines);
    return lines.join(newline);
  }

  if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
    lines.push('');
  }
  lines.push(`[${section}]`);
  for (const entry of entries) {
    lines.push(`${formatTomlKey(entry.key)} = ${formatTomlValue(entry.value)}`);
  }
  return lines.join(newline);
}

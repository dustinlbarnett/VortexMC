import nodemailer from 'nodemailer';
import type {
  ConnectedPlayer,
  EmailAlertCategory,
  EmailAlertHistoryEntry,
  EmailTestResult,
} from '../src/types/velocity.ts';
import {
  DEFAULT_EMAIL_ALERT_CONFIG,
  isValidEmailAddress,
  mergeEmailAlertConfig,
  normalizeEmailAlertConfig,
  type PersistedEmailAlertConfig,
} from './configStore.ts';
import type { ConsoleLogRecordInput, StatsDatabase } from './statsDb.ts';

export const EMAIL_HISTORY_MAX_ENTRIES = 200;

export const CATEGORY_LABELS: Record<EmailAlertCategory | 'test', string> = {
  server_status: 'Server Status',
  bridge_status: 'Bridge Status',
  updates_available: 'Updates Available',
  high_latency: 'High Latency',
  plugin_changes: 'Plugin Changes',
  console_errors: 'Console Errors',
  suspicious_logons: 'Suspicious Logons',
  test: 'Test Email',
};

const CONSOLE_ERROR_PATTERN =
  /\b(FATAL|SEVERE|OutOfMemoryError|StackOverflowError|Exception in thread|NullPointerException|Crash report|Stopping the server unexpectedly|Could not pass event|Error occurred while enabling|java\.lang\.[A-Za-z]*Exception|java\.io\.[A-Za-z]*Exception)\b/i;

const SUSPICIOUS_AUTH_PATTERN =
  /(failed to verify username|invalid session|invalid signature|unable to authenticate|unauthenticated|profile public key|spoof|bad packet|illegal characters|invalid player data|protocol error|corrupt)/i;

const SUSPICIOUS_CONFLICT_PATTERN =
  /(logged in from another location|already connected|duplicate login|uuid mismatch|different uuid|name mismatch)/i;

const SUSPICIOUS_BLOCK_PATTERN =
  /(you are banned|is banned|ip is banned|blacklisted|not white-?listed|failed to pass whitelist|kicked for (?:flying|spam|exploit|hack|cheat|illegal|invalid|sending too many packets)|disconnecting .*?(?:banned|blacklist|whitelist|invalid|unauthenticated|exploit|too many|rate limit))/i;

const LOGIN_ACTIVITY_PATTERN =
  /(logged in with entity id|has connected|lost connection|disconnecting|initial connection|game profile|uuid of player|tried to log in|attempted to join|failed to verify username|not white-?listed|banned)/i;

const IPV4_EXTRACT_REGEX = /\b((?:\d{1,3}\.){3}\d{1,3})\b/;
const USERNAME_PATTERNS: RegExp[] = [
  /UUID of player ([a-zA-Z0-9_]{2,20})/i,
  /\[connected player\]\s*([a-zA-Z0-9_]{2,20})\s*\(/i,
  /\[initial connection\]\s*[^:]*:\s*([a-zA-Z0-9_]{2,20})/i,
  /Disconnecting\s+([a-zA-Z0-9_]{2,20})(?:\s|\(|\[|$)/i,
  /Disconnecting\s+com\.mojang\.authlib\.GameProfile@[^\[]*\[.*?name=([a-zA-Z0-9_]{2,20})/i,
  /([a-zA-Z0-9_]{2,20})\[\/(?:\d{1,3}\.){3}\d{1,3}:\d+\]/,
  /player\s+([a-zA-Z0-9_]{2,20})\s+(?:tried|attempted|lost connection|was kicked|logged in)/i,
];

interface AlertEmailPayload {
  category: EmailAlertCategory | 'test';
  targetId: string;
  targetLabel?: string;
  subject: string;
  summary: string;
  severity: 'critical' | 'warning' | 'info' | 'recovery';
  isRecovery?: boolean;
  details: Array<{ label: string; value: string }>;
  excerptLines?: string[];
}

interface PendingLogBatch {
  targetId: string;
  targetLabel: string;
  lines: string[];
  timer: NodeJS.Timeout;
  firstAt: number;
}

interface PendingSuspiciousBatch {
  targetId: string;
  targetLabel: string;
  reasons: Set<string>;
  usernames: Set<string>;
  ips: Set<string>;
  lines: string[];
  hitCount: number;
  watchedHit: boolean;
  timer: NodeJS.Timeout;
}

export function sanitizeHeaderText(value: string): string {
  return String(value ?? '')
    .replace(/[\r\n\0\u0001-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatFromHeader(name: string, email: string): string {
  const safeEmail = sanitizeHeaderText(email);
  const safeName = sanitizeHeaderText(name).replace(/["<>\\]/g, '');
  if (!safeName) return safeEmail;
  return `"${safeName}" <${safeEmail}>`;
}

function extractUsernameFromLog(message: string): string | null {
  for (const regex of USERNAME_PATTERNS) {
    const match = message.match(regex);
    if (match?.[1]) {
      return match[1].slice(0, 32);
    }
  }
  return null;
}

function extractIpFromLog(message: string): string | null {
  const match = message.match(IPV4_EXTRACT_REGEX);
  if (!match?.[1]) return null;
  const octets = match[1].split('.').map(Number);
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
  return match[1];
}

function severityAccentColor(severity: AlertEmailPayload['severity']): string {
  switch (severity) {
    case 'critical':
      return '#dc2626';
    case 'warning':
      return '#d97706';
    case 'recovery':
      return '#059669';
    default:
      return '#334155';
  }
}

export function buildAlertEmailContent(payload: AlertEmailPayload): {
  subject: string;
  text: string;
  html: string;
} {
  const subject = sanitizeHeaderText(payload.subject).slice(0, 200);
  const categoryLabel = CATEGORY_LABELS[payload.category];
  const timestampIso = new Date().toISOString();
  const accent = severityAccentColor(payload.severity);

  const textLines: string[] = [
    `[VortexMC] ${categoryLabel}${payload.isRecovery ? ' (Recovery)' : ''}`,
    '',
    payload.summary,
    '',
    `Time: ${timestampIso}`,
    ...payload.details.map((d) => `${d.label}: ${d.value}`),
  ];

  if (payload.excerptLines && payload.excerptLines.length > 0) {
    textLines.push('', 'Recent Excerpts:', ...payload.excerptLines.map((l) => `  ${l}`));
  }

  textLines.push('', '---', 'Sent via your configured third-party SMTP relay in VortexMC.');

  const detailsRowsHtml = payload.details
    .map(
      (d) => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:600;color:#475569;width:160px;vertical-align:top;">${escapeHtml(d.label)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#0f172a;font-family:monospace;word-break:break-word;">${escapeHtml(d.value)}</td>
      </tr>`
    )
    .join('');

  const excerptsHtml =
    payload.excerptLines && payload.excerptLines.length > 0
      ? `<div style="margin-top:16px;">
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#475569;margin-bottom:6px;">Recent Excerpts</div>
          <pre style="margin:0;padding:12px;background:#0f172a;color:#e2e8f0;font-size:11px;line-height:1.5;overflow-x:auto;white-space:pre-wrap;word-break:break-word;border:1px solid #334155;">${escapeHtml(payload.excerptLines.join('\n'))}</pre>
        </div>`
      : '';

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <div style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #cbd5e1;">
    <div style="padding:14px 20px;border-bottom:2px solid ${accent};background:#f8fafc;">
      <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${accent};">VortexMC · ${escapeHtml(categoryLabel)}${payload.isRecovery ? ' · Recovered' : ''}</div>
      <div style="font-size:16px;font-weight:700;color:#0f172a;margin-top:4px;">${escapeHtml(subject)}</div>
    </div>
    <div style="padding:20px;">
      <p style="margin:0 0 16px 0;font-size:13px;line-height:1.5;color:#334155;">${escapeHtml(payload.summary)}</p>
      <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;">
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:600;color:#475569;width:160px;">Timestamp</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#0f172a;font-family:monospace;">${escapeHtml(timestampIso)}</td>
        </tr>
        ${detailsRowsHtml}
      </table>
      ${excerptsHtml}
    </div>
    <div style="padding:10px 20px;border-top:1px solid #e2e8f0;background:#f8fafc;font-size:11px;color:#64748b;">
      Dispatched via configured third-party SMTP relay. Manage rules in Settings &rarr; Email Alerts (SMTP).
    </div>
  </div>
</body>
</html>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
  };
}

export function validateSmtpConfigForSend(config: PersistedEmailAlertConfig): string | null {
  if (!config.host || !config.host.trim()) {
    return 'SMTP host is required (e.g., smtp.mailgun.org or mail.smtp2go.com).';
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    return 'SMTP port must be between 1 and 65535.';
  }
  if (!isValidEmailAddress(config.fromEmail)) {
    return 'A valid "From" email address is required.';
  }
  if (!Array.isArray(config.recipients) || config.recipients.length === 0) {
    return 'At least one valid recipient email address is required.';
  }
  return null;
}

export function buildSmtpTransportOptions(config: PersistedEmailAlertConfig) {
  const secure = config.security === 'tls';
  const requireTLS = config.security === 'starttls';
  const auth =
    config.username || config.password
      ? {
          user: config.username,
          pass: config.password,
        }
      : undefined;

  return {
    host: config.host,
    port: config.port,
    secure,
    requireTLS,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    ...(auth ? { auth } : {}),
  };
}

export function sanitizeSmtpErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'SMTP delivery failed');
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/(auth|pass(?:word)?|token|secret)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .slice(0, 400);
}

const MAX_SLIDING_KEYS = 2_000;
const MAX_USERNAME_UUID_MAP = 5_000;

export class EmailAlertService {
  private getConfig: () => PersistedEmailAlertConfig;
  private statsDb: StatsDatabase;
  private resolveTargetLabel: (targetId: string) => string;

  private lastSentAt = new Map<string, number>();
  private activeIncidents = new Set<string>();

  // State baselines to avoid startup/false alerts
  private serverStates = new Map<string, 'online' | 'offline'>();
  private bridgeStates = new Map<string, boolean>();
  private bridgeEverConnected = new Set<string>();
  private highLatencyStreaks = new Map<string, number>();
  private notifiedUpdateVersions = new Map<string, string>();

  // Debounced aggregators
  private pendingConsoleErrors = new Map<string, PendingLogBatch>();
  private pendingSuspiciousBatches = new Map<string, PendingSuspiciousBatch>();

  // Suspicious logon tracking (strictly bounded)
  private logonWindowHits = new Map<string, number[]>();
  private seenUsernameToUuid = new Map<string, string>();
  private activeBridgeUuids = new Set<string>();

  // Async delivery queue
  private sendQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: {
    getConfig: () => PersistedEmailAlertConfig;
    statsDb: StatsDatabase;
    resolveTargetLabel?: (targetId: string) => string;
  }) {
    this.getConfig = options.getConfig;
    this.statsDb = options.statsDb;
    this.resolveTargetLabel =
      options.resolveTargetLabel ?? ((id) => (id === '__proxy__' ? 'Velocity Proxy' : id));
  }

  private getEffectiveConfig(): PersistedEmailAlertConfig {
    return normalizeEmailAlertConfig(this.getConfig() ?? DEFAULT_EMAIL_ALERT_CONFIG);
  }

  private incidentKey(category: EmailAlertCategory, targetId: string): string {
    return `${category}:${targetId}`;
  }

  private isCoolingDown(key: string, cooldownMinutes: number, now = Date.now()): boolean {
    const last = this.lastSentAt.get(key);
    if (last === undefined) return false;
    return now - last < cooldownMinutes * 60_000;
  }

  private markSent(key: string, now = Date.now()): void {
    this.lastSentAt.set(key, now);
    if (this.lastSentAt.size > 1_000) {
      const oldestKey = this.lastSentAt.keys().next().value;
      if (oldestKey) this.lastSentAt.delete(oldestKey);
    }
  }

  private enqueueDelivery(
    configSnapshot: PersistedEmailAlertConfig,
    payload: AlertEmailPayload
  ): void {
    if (this.disposed) return;
    this.sendQueue = this.sendQueue
      .then(async () => {
        if (this.disposed) return;
        await this.deliverNow(configSnapshot, payload);
      })
      .catch((err) => {
        console.error('Email alert queue error:', sanitizeSmtpErrorMessage(err));
      });
  }

  private async deliverNow(
    config: PersistedEmailAlertConfig,
    payload: AlertEmailPayload
  ): Promise<EmailAlertHistoryEntry> {
    const validationErr = validateSmtpConfigForSend(config);
    const { subject, text, html } = buildAlertEmailContent(payload);
    const now = Date.now();

    if (validationErr) {
      return this.statsDb.recordEmailAlertHistory(
        {
          timestamp: now,
          category: payload.category,
          targetId: payload.targetId,
          subject,
          recipients: config.recipients,
          status: 'failed',
          isRecovery: Boolean(payload.isRecovery),
          errorMessage: validationErr,
        },
        EMAIL_HISTORY_MAX_ENTRIES
      );
    }

    const transporter = nodemailer.createTransport(buildSmtpTransportOptions(config));
    try {
      await transporter.sendMail({
        from: formatFromHeader(config.fromName, config.fromEmail),
        to: config.recipients.map((r) => sanitizeHeaderText(r)).join(', '),
        subject,
        text,
        html,
      });

      return this.statsDb.recordEmailAlertHistory(
        {
          timestamp: now,
          category: payload.category,
          targetId: payload.targetId,
          subject,
          recipients: config.recipients,
          status: 'sent',
          isRecovery: Boolean(payload.isRecovery),
          errorMessage: null,
        },
        EMAIL_HISTORY_MAX_ENTRIES
      );
    } catch (err) {
      const message = sanitizeSmtpErrorMessage(err);
      return this.statsDb.recordEmailAlertHistory(
        {
          timestamp: now,
          category: payload.category,
          targetId: payload.targetId,
          subject,
          recipients: config.recipients,
          status: 'failed',
          isRecovery: Boolean(payload.isRecovery),
          errorMessage: message,
        },
        EMAIL_HISTORY_MAX_ENTRIES
      );
    } finally {
      try {
        transporter.close();
      } catch {
        // ignore close failures
      }
    }
  }

  private canDispatch(category: EmailAlertCategory): PersistedEmailAlertConfig | null {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) return null;
    if (!cfg.categories[category]) return null;
    if (validateSmtpConfigForSend(cfg) !== null) return null;
    return cfg;
  }

  public async sendTestEmail(override?: Partial<PersistedEmailAlertConfig> & { clearPassword?: boolean }): Promise<EmailTestResult> {
    const saved = this.getEffectiveConfig();
    const candidate = override
      ? mergeEmailAlertConfig(saved, {
          ...override,
          // Keep saved password if user left password field blank
          password: override.password || undefined,
          clearPassword: override.clearPassword,
        })
      : saved;

    const validationErr = validateSmtpConfigForSend(candidate);
    if (validationErr) {
      return { ok: false, message: validationErr };
    }

    const entry = await this.deliverNow(candidate, {
      category: 'test',
      targetId: '__system__',
      subject: '[VortexMC] SMTP Test Email',
      summary:
        'This is a test notification confirming that VortexMC can relay email alerts through your configured third-party SMTP server.',
      severity: 'info',
      details: [
        { label: 'SMTP Relay', value: `${candidate.host}:${candidate.port}` },
        { label: 'Encryption', value: candidate.security.toUpperCase() },
        { label: 'Recipients', value: candidate.recipients.join(', ') },
        { label: 'Cooldown Window', value: `${candidate.cooldownMinutes} min` },
      ],
    });

    if (entry.status === 'sent') {
      return {
        ok: true,
        message: `Test email accepted by ${candidate.host}:${candidate.port} for ${candidate.recipients.length} recipient(s).`,
        entry,
      };
    }

    return {
      ok: false,
      message: entry.errorMessage || 'SMTP relay rejected the test email.',
      entry,
    };
  }

  public observeServerStatus(
    targetId: string,
    targetLabel: string,
    rawStatus: string,
    details?: { host?: string; port?: number; error?: string | null }
  ): void {
    if (rawStatus === 'pending' || rawStatus === 'paused') return;
    const isOnline = rawStatus === 'online' || rawStatus === 'degraded';
    const nextState: 'online' | 'offline' = isOnline ? 'online' : 'offline';
    const prevState = this.serverStates.get(targetId);
    this.serverStates.set(targetId, nextState);

    if (prevState === undefined) {
      // Establish baseline without firing a startup alert
      return;
    }
    if (prevState === nextState) return;

    const key = this.incidentKey('server_status', targetId);
    const cfg = this.canDispatch('server_status');
    const now = Date.now();

    if (nextState === 'offline') {
      if (!cfg) return;
      if (this.isCoolingDown(key, cfg.cooldownMinutes, now)) return;
      this.activeIncidents.add(key);
      this.markSent(key, now);
      this.enqueueDelivery(cfg, {
        category: 'server_status',
        targetId,
        targetLabel,
        subject: `[VortexMC] Server Offline: ${targetLabel}`,
        summary: `${targetLabel} became unreachable or offline during health probing.`,
        severity: 'critical',
        details: [
          { label: 'Server', value: targetLabel },
          ...(details?.host && details?.port
            ? [{ label: 'Address', value: `${details.host}:${details.port}` }]
            : []),
          { label: 'Status', value: rawStatus },
          ...(details?.error ? [{ label: 'Last Error', value: details.error }] : []),
        ],
      });
    } else if (this.activeIncidents.has(key)) {
      this.activeIncidents.delete(key);
      if (!cfg || !cfg.sendRecoveryEmails) return;
      this.markSent(key, now);
      this.enqueueDelivery(cfg, {
        category: 'server_status',
        targetId,
        targetLabel,
        subject: `[VortexMC] Server Recovered: ${targetLabel}`,
        summary: `${targetLabel} is back online and responding normally.`,
        severity: 'recovery',
        isRecovery: true,
        details: [
          { label: 'Server', value: targetLabel },
          ...(details?.host && details?.port
            ? [{ label: 'Address', value: `${details.host}:${details.port}` }]
            : []),
          { label: 'Status', value: rawStatus },
        ],
      });
    }
  }

  public observeLatency(
    targetId: string,
    targetLabel: string,
    latencyMs: number,
    isOnline: boolean
  ): void {
    const key = this.incidentKey('high_latency', targetId);
    if (!isOnline || !Number.isFinite(latencyMs) || latencyMs <= 0) {
      this.highLatencyStreaks.delete(targetId);
      return;
    }

    const cfg = this.getEffectiveConfig();
    const threshold = cfg.highLatencyThresholdMs;
    const needed = cfg.highLatencyConsecutiveChecks;
    const recoveryFloor = threshold * 0.8;

    if (latencyMs >= threshold) {
      const nextStreak = (this.highLatencyStreaks.get(targetId) ?? 0) + 1;
      this.highLatencyStreaks.set(targetId, nextStreak);
      if (nextStreak < needed) return;

      const enabledCfg = this.canDispatch('high_latency');
      if (!enabledCfg) return;
      const now = Date.now();
      if (this.isCoolingDown(key, enabledCfg.cooldownMinutes, now)) return;

      this.activeIncidents.add(key);
      this.markSent(key, now);
      this.enqueueDelivery(enabledCfg, {
        category: 'high_latency',
        targetId,
        targetLabel,
        subject: `[VortexMC] High Latency: ${targetLabel} (${Math.round(latencyMs)} ms)`,
        summary: `${targetLabel} exceeded the ${threshold} ms latency threshold for ${nextStreak} consecutive checks.`,
        severity: 'warning',
        details: [
          { label: 'Server', value: targetLabel },
          { label: 'Measured RTT', value: `${Math.round(latencyMs)} ms` },
          { label: 'Alert Threshold', value: `${threshold} ms` },
          { label: 'Consecutive Checks', value: String(nextStreak) },
        ],
      });
    } else {
      this.highLatencyStreaks.set(targetId, 0);
      if (latencyMs <= recoveryFloor && this.activeIncidents.has(key)) {
        this.activeIncidents.delete(key);
        const enabledCfg = this.canDispatch('high_latency');
        if (!enabledCfg || !enabledCfg.sendRecoveryEmails) return;
        this.markSent(key, Date.now());
        this.enqueueDelivery(enabledCfg, {
          category: 'high_latency',
          targetId,
          targetLabel,
          subject: `[VortexMC] Latency Normalized: ${targetLabel} (${Math.round(latencyMs)} ms)`,
          summary: `${targetLabel} latency dropped back to ${Math.round(latencyMs)} ms (below recovery mark of ${Math.round(recoveryFloor)} ms).`,
          severity: 'recovery',
          isRecovery: true,
          details: [
            { label: 'Server', value: targetLabel },
            { label: 'Measured RTT', value: `${Math.round(latencyMs)} ms` },
            { label: 'Alert Threshold', value: `${threshold} ms` },
          ],
        });
      }
    }
  }

  public observeBridgeStatus(
    targetId: string,
    targetLabel: string,
    connected: boolean,
    detail?: string
  ): void {
    const prev = this.bridgeStates.get(targetId);
    this.bridgeStates.set(targetId, connected);

    if (connected) {
      this.bridgeEverConnected.add(targetId);
    }

    if (prev === undefined || prev === connected) return;

    // Avoid firing disconnect alert before bridge has ever connected in this process
    if (!connected && !this.bridgeEverConnected.has(targetId)) {
      return;
    }

    const key = this.incidentKey('bridge_status', targetId);
    const cfg = this.canDispatch('bridge_status');
    const now = Date.now();

    if (!connected) {
      if (!cfg) return;
      if (this.isCoolingDown(key, cfg.cooldownMinutes, now)) return;
      this.activeIncidents.add(key);
      this.markSent(key, now);
      this.enqueueDelivery(cfg, {
        category: 'bridge_status',
        targetId,
        targetLabel,
        subject: `[VortexMC] Bridge Disconnected: ${targetLabel}`,
        summary: `The management bridge connection for ${targetLabel} dropped.`,
        severity: 'critical',
        details: [
          { label: 'Target', value: targetLabel },
          { label: 'Bridge State', value: 'Disconnected' },
          ...(detail ? [{ label: 'Details', value: detail }] : []),
        ],
      });
    } else if (this.activeIncidents.has(key)) {
      this.activeIncidents.delete(key);
      if (!cfg || !cfg.sendRecoveryEmails) return;
      this.markSent(key, now);
      this.enqueueDelivery(cfg, {
        category: 'bridge_status',
        targetId,
        targetLabel,
        subject: `[VortexMC] Bridge Reconnected: ${targetLabel}`,
        summary: `The management bridge connection for ${targetLabel} has reconnected.`,
        severity: 'recovery',
        isRecovery: true,
        details: [
          { label: 'Target', value: targetLabel },
          { label: 'Bridge State', value: 'Connected' },
          ...(detail ? [{ label: 'Details', value: detail }] : []),
        ],
      });
    }
  }

  public notifyUpdateAvailable(input: {
    dedupeKey: string;
    targetId: string;
    itemName: string;
    currentVersion: string;
    latestVersion: string;
    scopeLabel: string;
  }): void {
    const cleanLatest = sanitizeHeaderText(input.latestVersion);
    if (!cleanLatest) return;

    const prevNotified = this.notifiedUpdateVersions.get(input.dedupeKey);
    if (prevNotified === cleanLatest) return;

    const cfg = this.canDispatch('updates_available');
    if (!cfg) return;

    this.notifiedUpdateVersions.set(input.dedupeKey, cleanLatest);
    if (this.notifiedUpdateVersions.size > 1_000) {
      const oldest = this.notifiedUpdateVersions.keys().next().value;
      if (oldest) this.notifiedUpdateVersions.delete(oldest);
    }

    this.enqueueDelivery(cfg, {
      category: 'updates_available',
      targetId: input.targetId,
      subject: `[VortexMC] Update Available: ${input.itemName} (${cleanLatest})`,
      summary: `A newer version of ${input.itemName} is available for ${input.scopeLabel}.`,
      severity: 'info',
      details: [
        { label: 'Scope', value: input.scopeLabel },
        { label: 'Component', value: input.itemName },
        { label: 'Installed Version', value: input.currentVersion || 'Unknown' },
        { label: 'Latest Version', value: cleanLatest },
      ],
    });
  }

  public notifyPluginChange(input: {
    targetId: string;
    targetLabel: string;
    action: 'installed' | 'updated' | 'enabled' | 'disabled' | 'removed';
    pluginName: string;
    version?: string | null;
  }): void {
    const cfg = this.canDispatch('plugin_changes');
    if (!cfg) return;

    const key = this.incidentKey('plugin_changes', `${input.targetId}:${input.pluginName}:${input.action}`);
    const now = Date.now();
    if (this.isCoolingDown(key, Math.min(cfg.cooldownMinutes, 5), now)) return;
    this.markSent(key, now);

    const actionVerb = input.action.charAt(0).toUpperCase() + input.action.slice(1);
    this.enqueueDelivery(cfg, {
      category: 'plugin_changes',
      targetId: input.targetId,
      subject: `[VortexMC] Plugin ${actionVerb}: ${input.pluginName} (${input.targetLabel})`,
      summary: `Plugin "${input.pluginName}" was ${input.action} on ${input.targetLabel}.`,
      severity: 'info',
      details: [
        { label: 'Server', value: input.targetLabel },
        { label: 'Plugin', value: input.pluginName },
        { label: 'Action', value: actionVerb },
        ...(input.version ? [{ label: 'Version', value: input.version }] : []),
      ],
    });
  }

  public observeConsoleLog(entry: ConsoleLogRecordInput): void {
    if (this.disposed) return;
    const message = String(entry.message ?? '');
    if (!message.trim()) return;

    // 1. Check suspicious player logon patterns first
    this.analyzeLogForSuspiciousLogon(entry, message);

    // 2. Check severe console errors / crashes
    const isErrorLine = entry.level === 'ERROR' || CONSOLE_ERROR_PATTERN.test(message);
    if (!isErrorLine) return;

    // Ignore VortexMC's own informational probes/errors if tagged internally
    if (entry.source === 'VortexMC' && entry.level !== 'ERROR') return;

    const cfg = this.canDispatch('console_errors');
    if (!cfg) return;

    const targetId = entry.targetId || '__proxy__';
    const key = this.incidentKey('console_errors', targetId);
    if (this.isCoolingDown(key, cfg.cooldownMinutes)) return;

    const formatted = `[${entry.level}] [${entry.source}] ${message.slice(0, 400)}`;
    const existing = this.pendingConsoleErrors.get(targetId);
    if (existing) {
      if (existing.lines.length < 15) {
        existing.lines.push(formatted);
      }
      return;
    }

    const targetLabel = this.resolveTargetLabel(targetId);
    const timer = setTimeout(() => {
      this.flushConsoleErrorBatch(targetId);
    }, 8_000);
    timer.unref?.();

    this.pendingConsoleErrors.set(targetId, {
      targetId,
      targetLabel,
      lines: [formatted],
      timer,
      firstAt: Date.now(),
    });
  }

  private flushConsoleErrorBatch(targetId: string): void {
    const batch = this.pendingConsoleErrors.get(targetId);
    if (!batch) return;
    this.pendingConsoleErrors.delete(targetId);

    const cfg = this.canDispatch('console_errors');
    if (!cfg) return;

    const key = this.incidentKey('console_errors', targetId);
    const now = Date.now();
    if (this.isCoolingDown(key, cfg.cooldownMinutes, now)) return;
    this.markSent(key, now);

    this.enqueueDelivery(cfg, {
      category: 'console_errors',
      targetId,
      targetLabel: batch.targetLabel,
      subject: `[VortexMC] Console Error: ${batch.targetLabel} (${batch.lines.length} line${batch.lines.length === 1 ? '' : 's'})`,
      summary: `${batch.targetLabel} logged ${batch.lines.length} error/crash message${batch.lines.length === 1 ? '' : 's'} within the aggregation window.`,
      severity: 'critical',
      details: [
        { label: 'Server', value: batch.targetLabel },
        { label: 'Error Lines Captured', value: String(batch.lines.length) },
        { label: 'Cooldown Window', value: `${cfg.cooldownMinutes} min` },
      ],
      excerptLines: batch.lines,
    });
  }

  private recordSlidingWindowHit(bucketKey: string, now: number, windowMs: number): number {
    const cutoff = now - windowMs;
    const prev = this.logonWindowHits.get(bucketKey) ?? [];
    const pruned = prev.filter((ts) => ts > cutoff);
    pruned.push(now);
    this.logonWindowHits.set(bucketKey, pruned);

    if (this.logonWindowHits.size > MAX_SLIDING_KEYS) {
      // Drop oldest entry to cap memory under sustained bot floods
      const firstKey = this.logonWindowHits.keys().next().value;
      if (firstKey) this.logonWindowHits.delete(firstKey);
    }
    return pruned.length;
  }

  private analyzeLogForSuspiciousLogon(entry: ConsoleLogRecordInput, message: string): void {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled || !cfg.categories.suspicious_logons) return;

    const now = Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now();
    const targetId = entry.targetId || '__proxy__';
    const username = extractUsernameFromLog(message);
    const ip = extractIpFromLog(message);
    const watchedSet = new Set(cfg.suspiciousWatchedUsernames.map((u) => u.toLowerCase()));
    const isWatched = Boolean(username && watchedSet.has(username.toLowerCase()));

    const reasons: string[] = [];

    if (SUSPICIOUS_AUTH_PATTERN.test(message)) {
      reasons.push('Authentication / session anomaly');
    }
    if (SUSPICIOUS_CONFLICT_PATTERN.test(message)) {
      reasons.push('Duplicate logon / identity conflict');
    }
    if (SUSPICIOUS_BLOCK_PATTERN.test(message)) {
      reasons.push('Banned, whitelist, or security kick');
    }

    const windowMs = Math.max(1, cfg.suspiciousLogonWindowMinutes) * 60_000;
    if (LOGIN_ACTIVITY_PATTERN.test(message) || reasons.length > 0) {
      const rateKey = `${targetId}:${ip || username?.toLowerCase() || 'unknown'}`;
      const hitCount = this.recordSlidingWindowHit(rateKey, now, windowMs);
      if (hitCount >= cfg.suspiciousLogonThreshold) {
        reasons.push(
          `Rapid connection burst (${hitCount} attempts in ${cfg.suspiciousLogonWindowMinutes}m)`
        );
      }
    }

    if (isWatched && (reasons.length > 0 || /failed|denied|kick|ban|disconnect/i.test(message))) {
      reasons.push(`Watched account activity (${username})`);
    }

    if (reasons.length === 0) return;

    this.queueSuspiciousEvent({
      targetId,
      reasons,
      username,
      ip,
      watchedHit: isWatched,
      excerpt: `[${entry.level}] [${entry.source}] ${message.slice(0, 350)}`,
    });
  }

  public observeBridgePlayers(players: ConnectedPlayer[], proxyLabel?: string): void {
    const cfg = this.getEffectiveConfig();
    const watchedSet = new Set(cfg.suspiciousWatchedUsernames.map((u) => u.toLowerCase()));
    const nextUuids = new Set<string>();

    for (const p of players) {
      const cleanName = sanitizeHeaderText(p.username || '').slice(0, 32);
      const cleanUuid = sanitizeHeaderText(p.uuid || '').slice(0, 64);
      if (!cleanName || !cleanUuid) continue;
      nextUuids.add(cleanUuid);

      const nameKey = cleanName.toLowerCase();
      const prevUuid = this.seenUsernameToUuid.get(nameKey);
      const isWatched = watchedSet.has(nameKey);

      if (prevUuid && prevUuid !== cleanUuid) {
        this.queueSuspiciousEvent({
          targetId: '__proxy__',
          targetLabelOverride: proxyLabel,
          reasons: ['Username appeared with a different UUID'],
          username: cleanName,
          ip: null,
          watchedHit: isWatched,
          excerpt: `Player "${cleanName}" connected with UUID ${cleanUuid} (previously seen as ${prevUuid}) on server "${p.server || 'proxy'}".`,
        });
      }

      if (isWatched && !this.activeBridgeUuids.has(cleanUuid)) {
        this.queueSuspiciousEvent({
          targetId: '__proxy__',
          targetLabelOverride: proxyLabel,
          reasons: [`Watched account signed in (${cleanName})`],
          username: cleanName,
          ip: null,
          watchedHit: true,
          excerpt: `Watched player "${cleanName}" (${cleanUuid}) joined server "${p.server || 'proxy'}".`,
        });
      }

      this.seenUsernameToUuid.set(nameKey, cleanUuid);
      if (this.seenUsernameToUuid.size > MAX_USERNAME_UUID_MAP) {
        const oldest = this.seenUsernameToUuid.keys().next().value;
        if (oldest) this.seenUsernameToUuid.delete(oldest);
      }
    }

    this.activeBridgeUuids = nextUuids;
  }

  private queueSuspiciousEvent(input: {
    targetId: string;
    targetLabelOverride?: string;
    reasons: string[];
    username: string | null;
    ip: string | null;
    watchedHit: boolean;
    excerpt: string;
  }): void {
    if (this.disposed) return;
    const cfg = this.canDispatch('suspicious_logons');
    if (!cfg) return;

    const key = this.incidentKey('suspicious_logons', input.targetId);
    if (!input.watchedHit && this.isCoolingDown(key, cfg.cooldownMinutes)) {
      return;
    }

    const existing = this.pendingSuspiciousBatches.get(input.targetId);
    if (existing) {
      existing.hitCount += 1;
      existing.watchedHit = existing.watchedHit || input.watchedHit;
      for (const r of input.reasons) {
        if (existing.reasons.size < 10) existing.reasons.add(r);
      }
      if (input.username && existing.usernames.size < 20) {
        existing.usernames.add(input.username);
      }
      if (input.ip && existing.ips.size < 20) {
        existing.ips.add(input.ip);
      }
      if (existing.lines.length < 15) {
        existing.lines.push(input.excerpt);
      }
      return;
    }

    const targetLabel = input.targetLabelOverride || this.resolveTargetLabel(input.targetId);
    const timer = setTimeout(() => {
      this.flushSuspiciousBatch(input.targetId);
    }, 6_000);
    timer.unref?.();

    this.pendingSuspiciousBatches.set(input.targetId, {
      targetId: input.targetId,
      targetLabel,
      reasons: new Set(input.reasons.slice(0, 10)),
      usernames: new Set(input.username ? [input.username] : []),
      ips: new Set(input.ip ? [input.ip] : []),
      lines: [input.excerpt],
      hitCount: 1,
      watchedHit: input.watchedHit,
      timer,
    });
  }

  private flushSuspiciousBatch(targetId: string): void {
    const batch = this.pendingSuspiciousBatches.get(targetId);
    if (!batch) return;
    this.pendingSuspiciousBatches.delete(targetId);

    const cfg = this.canDispatch('suspicious_logons');
    if (!cfg) return;

    const key = this.incidentKey('suspicious_logons', targetId);
    const now = Date.now();
    if (!batch.watchedHit && this.isCoolingDown(key, cfg.cooldownMinutes, now)) {
      return;
    }
    this.markSent(key, now);

    const prefix = batch.watchedHit ? '[Watched Account] ' : '';
    const usernamesText =
      batch.usernames.size > 0 ? Array.from(batch.usernames).join(', ') : 'Unknown';
    const ipsText = batch.ips.size > 0 ? Array.from(batch.ips).join(', ') : 'Not present in log';

    this.enqueueDelivery(cfg, {
      category: 'suspicious_logons',
      targetId,
      targetLabel: batch.targetLabel,
      subject: `[VortexMC] ${prefix}Suspicious Player Logon on ${batch.targetLabel} (${batch.hitCount} event${batch.hitCount === 1 ? '' : 's'})`,
      summary: `Detected ${batch.hitCount} suspicious logon event${batch.hitCount === 1 ? '' : 's'} on ${batch.targetLabel}. Review the matched signals and excerpts below.`,
      severity: 'warning',
      details: [
        { label: 'Server', value: batch.targetLabel },
        { label: 'Matched Signals', value: Array.from(batch.reasons).join('; ') },
        { label: 'Usernames', value: usernamesText },
        { label: 'Source IPs', value: ipsText },
        { label: 'Event Count', value: String(batch.hitCount) },
        { label: 'Cooldown Window', value: `${cfg.cooldownMinutes} min` },
      ],
      excerptLines: batch.lines,
    });
  }

  public dispose(): void {
    this.disposed = true;
    for (const batch of this.pendingConsoleErrors.values()) {
      clearTimeout(batch.timer);
    }
    this.pendingConsoleErrors.clear();
    for (const batch of this.pendingSuspiciousBatches.values()) {
      clearTimeout(batch.timer);
    }
    this.pendingSuspiciousBatches.clear();
  }
}

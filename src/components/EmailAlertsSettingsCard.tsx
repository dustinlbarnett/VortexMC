import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Mail,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import type {
  EmailAlertCategories,
  EmailAlertCategory,
  EmailAlertConfig,
  EmailAlertHistoryEntry,
  EmailAlertUpdatePayload,
  EmailSmtpSecurity,
  EmailTestResult,
} from '../types/velocity';

interface EmailAlertsSettingsCardProps {
  embedded?: boolean;
  onFetchConfig: () => Promise<{ config: EmailAlertConfig }>;
  onUpdateConfig: (
    payload: EmailAlertUpdatePayload
  ) => Promise<{ ok: boolean; config: EmailAlertConfig }>;
  onSendTest: (payload?: EmailAlertUpdatePayload) => Promise<EmailTestResult>;
  onFetchHistory: (limit?: number) => Promise<{ entries: EmailAlertHistoryEntry[] }>;
  onClearHistory: () => Promise<{ ok: boolean; deleted: number }>;
  onEnabledChange?: (enabled: boolean) => void;
}

interface SmtpPreset {
  id: string;
  label: string;
  host: string;
  port: number;
  security: EmailSmtpSecurity;
  hint: string;
}

const SMTP_PRESETS: SmtpPreset[] = [
  {
    id: 'custom',
    label: 'Custom SMTP Relay',
    host: '',
    port: 587,
    security: 'starttls',
    hint: 'Enter your third-party SMTP relay host, port, and encryption mode.',
  },
  {
    id: 'mailgun',
    label: 'Mailgun (US)',
    host: 'smtp.mailgun.org',
    port: 587,
    security: 'starttls',
    hint: 'Use your Mailgun domain SMTP username and password (or EU: smtp.eu.mailgun.org).',
  },
  {
    id: 'smtp2go',
    label: 'SMTP2GO',
    host: 'mail.smtp2go.com',
    port: 587,
    security: 'starttls',
    hint: 'Use your SMTP2GO SMTP user credentials (supports ports 2525, 587, or 465 TLS).',
  },
  {
    id: 'brevo',
    label: 'Brevo (Sendinblue)',
    host: 'smtp-relay.brevo.com',
    port: 587,
    security: 'starttls',
    hint: 'Use your Brevo login email and generated SMTP key.',
  },
  {
    id: 'sendgrid',
    label: 'SendGrid',
    host: 'smtp.sendgrid.net',
    port: 587,
    security: 'starttls',
    hint: 'Set username to "apikey" and password to your SendGrid API key.',
  },
  {
    id: 'ses',
    label: 'Amazon SES (us-east-1)',
    host: 'email-smtp.us-east-1.amazonaws.com',
    port: 587,
    security: 'starttls',
    hint: 'Use IAM SMTP credentials matching your SES region.',
  },
];

const CATEGORY_META: Array<{
  key: EmailAlertCategory;
  title: string;
  description: string;
}> = [
  {
    key: 'server_status',
    title: 'Server Offline & Recovery',
    description: 'Alerts when the Velocity proxy or a Minecraft server stops responding or recovers.',
  },
  {
    key: 'bridge_status',
    title: 'Plugin Disconnected & Reconnected',
    description: 'Alerts when vortexmc-proxy or vortexmc-server drops and when it reconnects.',
  },
  {
    key: 'updates_available',
    title: 'Plugin & Server Updates Available',
    description: 'Sends once per newly detected Velocity, companion plugin, or Hangar plugin release.',
  },
  {
    key: 'high_latency',
    title: 'High Latency / Degraded Performance',
    description: 'Alerts when RTT stays above your threshold for consecutive probes, with recovery.',
  },
  {
    key: 'plugin_changes',
    title: 'Plugin Install, Update & Removal',
    description: 'Tracks installs, updates, enable/disable toggles, and removals across servers.',
  },
  {
    key: 'console_errors',
    title: 'Console Errors & Server Crashes',
    description: 'Aggregates ERROR, FATAL, exception, and crash lines into a single summary email.',
  },
  {
    key: 'suspicious_logons',
    title: 'Suspicious Player Logons',
    description:
      'Flags failed auth, bot/reconnect bursts, banned/whitelist rejections, UUID conflicts, and watched usernames.',
  },
];

const DEFAULT_CATEGORIES: EmailAlertCategories = {
  server_status: true,
  bridge_status: true,
  updates_available: true,
  high_latency: true,
  plugin_changes: true,
  console_errors: true,
  suspicious_logons: true,
};

const HISTORY_CATEGORY_LABELS: Record<EmailAlertCategory | 'test', string> = {
  server_status: 'Server Status',
  bridge_status: 'Bridge Status',
  updates_available: 'Updates',
  high_latency: 'Latency',
  plugin_changes: 'Plugins',
  console_errors: 'Console Error',
  suspicious_logons: 'Suspicious Logon',
  test: 'Test Email',
};

function detectPresetId(host: string): string {
  const lower = host.trim().toLowerCase();
  const matched = SMTP_PRESETS.find((p) => p.id !== 'custom' && p.host.toLowerCase() === lower);
  return matched ? matched.id : 'custom';
}

export function EmailAlertsSettingsCard({
  embedded = false,
  onFetchConfig,
  onUpdateConfig,
  onSendTest,
  onFetchHistory,
  onClearHistory,
  onEnabledChange,
}: EmailAlertsSettingsCardProps) {
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  const [enabled, setEnabled] = useState(false);
  const [presetId, setPresetId] = useState('custom');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('587');
  const [security, setSecurity] = useState<EmailSmtpSecurity>('starttls');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [hasSavedPassword, setHasSavedPassword] = useState(false);
  const [clearPassword, setClearPassword] = useState(false);
  const [fromEmail, setFromEmail] = useState('');
  const [fromName, setFromName] = useState('VortexMC');
  const [recipientsText, setRecipientsText] = useState('');
  const [cooldownMinutes, setCooldownMinutes] = useState('15');
  const [sendRecoveryEmails, setSendRecoveryEmails] = useState(true);
  const [highLatencyThresholdMs, setHighLatencyThresholdMs] = useState('250');
  const [highLatencyConsecutiveChecks, setHighLatencyConsecutiveChecks] = useState('3');
  const [suspiciousLogonThreshold, setSuspiciousLogonThreshold] = useState('5');
  const [suspiciousLogonWindowMinutes, setSuspiciousLogonWindowMinutes] = useState('2');
  const [suspiciousWatchedText, setSuspiciousWatchedText] = useState('');
  const [categories, setCategories] = useState<EmailAlertCategories>({ ...DEFAULT_CATEGORIES });

  const [history, setHistory] = useState<EmailAlertHistoryEntry[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );

  const applyConfigToForm = useCallback((cfg: EmailAlertConfig) => {
    setEnabled(cfg.enabled);
    setHost(cfg.host);
    setPresetId(detectPresetId(cfg.host));
    setPort(String(cfg.port));
    setSecurity(cfg.security);
    setUsername(cfg.username);
    setHasSavedPassword(cfg.hasPassword);
    setPassword('');
    setClearPassword(false);
    setFromEmail(cfg.fromEmail);
    setFromName(cfg.fromName);
    setRecipientsText(cfg.recipients.join(', '));
    setCooldownMinutes(String(cfg.cooldownMinutes));
    setSendRecoveryEmails(cfg.sendRecoveryEmails);
    setHighLatencyThresholdMs(String(cfg.highLatencyThresholdMs));
    setHighLatencyConsecutiveChecks(String(cfg.highLatencyConsecutiveChecks));
    setSuspiciousLogonThreshold(String(cfg.suspiciousLogonThreshold));
    setSuspiciousLogonWindowMinutes(String(cfg.suspiciousLogonWindowMinutes));
    setSuspiciousWatchedText(cfg.suspiciousWatchedUsernames.join(', '));
    setCategories({ ...DEFAULT_CATEGORIES, ...cfg.categories });
    onEnabledChange?.(cfg.enabled);
  }, [onEnabledChange]);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const res = await onFetchHistory(200);
      setHistory(res.entries || []);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to load email history.');
    } finally {
      setLoadingHistory(false);
    }
  }, [onFetchHistory]);

  useEffect(() => {
    let active = true;
    setLoadingConfig(true);
    onFetchConfig()
      .then((res) => {
        if (!active) return;
        applyConfigToForm(res.config);
      })
      .catch((err) => {
        if (!active) return;
        setFeedback({
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to load email alert settings.',
        });
      })
      .finally(() => {
        if (active) setLoadingConfig(false);
      });

    void loadHistory();
    return () => {
      active = false;
    };
  }, [applyConfigToForm, loadHistory, onFetchConfig]);

  const handlePresetChange = (nextPresetId: string) => {
    setPresetId(nextPresetId);
    const preset = SMTP_PRESETS.find((p) => p.id === nextPresetId);
    if (preset && preset.id !== 'custom') {
      setHost(preset.host);
      setPort(String(preset.port));
      setSecurity(preset.security);
    }
  };

  const buildPayload = (): EmailAlertUpdatePayload => {
    const recipientList = recipientsText
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const watchedList = suspiciousWatchedText
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      enabled,
      host: host.trim(),
      port: Number(port),
      security,
      username: username.trim(),
      ...(clearPassword ? { clearPassword: true } : password ? { password } : {}),
      fromEmail: fromEmail.trim(),
      fromName: fromName.trim() || 'VortexMC',
      recipients: recipientList,
      cooldownMinutes: Number(cooldownMinutes),
      sendRecoveryEmails,
      highLatencyThresholdMs: Number(highLatencyThresholdMs),
      highLatencyConsecutiveChecks: Number(highLatencyConsecutiveChecks),
      suspiciousLogonThreshold: Number(suspiciousLogonThreshold),
      suspiciousLogonWindowMinutes: Number(suspiciousLogonWindowMinutes),
      suspiciousWatchedUsernames: watchedList,
      categories,
    };
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const res = await onUpdateConfig(buildPayload());
      applyConfigToForm(res.config);
      setFeedback({
        type: 'success',
        message: res.config.enabled
          ? `Email alerts saved and active via ${res.config.host}:${res.config.port}.`
          : 'Email alert settings saved (currently disabled).',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to save email alert settings.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSendTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await onSendTest(buildPayload());
      setFeedback({
        type: res.ok ? 'success' : 'error',
        message: res.message,
      });
      await loadHistory();
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to send test email.',
      });
      await loadHistory();
    } finally {
      setTesting(false);
    }
  };

  const handleClearHistory = async () => {
    setClearingHistory(true);
    setFeedback(null);
    try {
      const res = await onClearHistory();
      setHistory([]);
      setConfirmClearHistory(false);
      setFeedback({
        type: 'success',
        message: `Cleared ${res.deleted} email delivery history ${
          res.deleted === 1 ? 'record' : 'records'
        }.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to clear email delivery history.',
      });
    } finally {
      setClearingHistory(false);
    }
  };

  const toggleCategory = (key: EmailAlertCategory) => {
    setCategories((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const activePreset = SMTP_PRESETS.find((p) => p.id === presetId) ?? SMTP_PRESETS[0];

  return (
    <form
      onSubmit={handleSave}
      className={
        embedded
          ? 'p-6 space-y-6'
          : 'bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 space-y-6'
      }
    >
      {/* Header */}
      {!embedded && (
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-2xl">
            <div className="flex items-center gap-2">
              <Mail className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Email Alerts (Third-Party SMTP)
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Relay alert emails exclusively through an external SMTP provider (Mailgun, SMTP2GO, Brevo, SendGrid, Amazon SES, or custom relay). VortexMC never sends mail directly.
            </p>
          </div>

          <div className="inline-flex items-center gap-2 text-xs font-medium shrink-0">
            <span
              className={`w-2 h-2 shrink-0 ${
                enabled ? 'bg-emerald-500' : 'bg-slate-400 dark:bg-slate-600'
              }`}
            />
            <span
              className={
                enabled
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-600 dark:text-slate-400'
              }
            >
              {enabled ? 'Alerts Enabled' : 'Disabled'}
            </span>
          </div>
        </div>
      )}

      {feedback && (
        <div
          className={`px-3.5 py-2.5 text-xs flex items-center justify-between gap-3 border ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-current opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            aria-label="Dismiss message"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {loadingConfig ? (
        <div className="py-8 text-xs text-slate-500 text-center border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0A0E17]">
          Loading SMTP email alert configuration...
        </div>
      ) : (
        <>
          {/* Master Enable + Provider Preset */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-3.5 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                  Enable Outbound Email Alerts
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Dispatch enabled categories through your configured SMTP relay.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                onClick={() => setEnabled((prev) => !prev)}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center transition-colors cursor-pointer ${
                  enabled ? 'bg-emerald-600' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform bg-white transition-transform ${
                    enabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                SMTP Provider Preset
              </label>
              <select
                value={presetId}
                onChange={(e) => handlePresetChange(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500 cursor-pointer"
              >
                {SMTP_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-500 mt-1">{activePreset.hint}</p>
            </div>
          </div>

          {/* SMTP Server Connection */}
          <div className="space-y-4">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              SMTP Relay Connection
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
              <div className="md:col-span-6">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  SMTP Host
                </label>
                <input
                  type="text"
                  value={host}
                  onChange={(e) => {
                    setHost(e.target.value);
                    setPresetId(detectPresetId(e.target.value));
                  }}
                  placeholder="smtp.mailgun.org"
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Port
                </label>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Encryption
                </label>
                <select
                  value={security}
                  onChange={(e) => setSecurity(e.target.value as EmailSmtpSecurity)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500 cursor-pointer"
                >
                  <option value="starttls">STARTTLS (Port 587)</option>
                  <option value="tls">TLS / SSL (Port 465)</option>
                  <option value="none">Plain (Private Relay)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  SMTP Username
                </label>
                <input
                  type="text"
                  autoComplete="off"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="postmaster@example.com or apikey"
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    SMTP Password / API Key
                  </label>
                  {hasSavedPassword && !clearPassword && (
                    <button
                      type="button"
                      onClick={() => {
                        setClearPassword(true);
                        setPassword('');
                      }}
                      className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline cursor-pointer"
                    >
                      Clear saved
                    </button>
                  )}
                  {clearPassword && (
                    <button
                      type="button"
                      onClick={() => setClearPassword(false)}
                      className="text-[11px] text-slate-600 dark:text-slate-400 hover:underline cursor-pointer"
                    >
                      Undo clear
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  autoComplete="new-password"
                  disabled={clearPassword}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={
                    clearPassword
                      ? 'Password will be removed on save'
                      : hasSavedPassword
                      ? 'Saved — leave blank to keep current'
                      : 'Enter SMTP password or API key'
                  }
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 disabled:opacity-50 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Stored server-side only and excluded from JSON configuration backups.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  From Email Address
                </label>
                <input
                  type="email"
                  value={fromEmail}
                  onChange={(e) => setFromEmail(e.target.value)}
                  placeholder="alerts@yourdomain.com"
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  From Display Name
                </label>
                <input
                  type="text"
                  value={fromName}
                  onChange={(e) => setFromName(e.target.value)}
                  placeholder="VortexMC"
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Recipient Email Addresses (comma-separated)
              </label>
              <input
                type="text"
                value={recipientsText}
                onChange={(e) => setRecipientsText(e.target.value)}
                placeholder="admin@yourdomain.com, ops@yourdomain.com"
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Separate multiple recipient addresses with commas (up to 25 addresses).
              </p>
            </div>
          </div>

          {/* Anti-flapping & Alert Categories */}
          <div className="pt-4 border-t border-slate-200 dark:border-slate-800/80 space-y-4">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Alert Categories &amp; Noise Control
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Cooldown Window (minutes)
                </label>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={cooldownMinutes}
                  onChange={(e) => setCooldownMinutes(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Suppresses repeat alerts for the same server and category while active.
                </p>
              </div>

              <div className="p-3.5 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-medium text-slate-800 dark:text-slate-200">
                    Send Recovery Emails
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    Notify once when an alerted server, bridge, or latency issue returns to normal.
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={sendRecoveryEmails}
                  onClick={() => setSendRecoveryEmails((prev) => !prev)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center transition-colors cursor-pointer ${
                    sendRecoveryEmails ? 'bg-emerald-600' : 'bg-slate-300 dark:bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform bg-white transition-transform ${
                      sendRecoveryEmails ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {CATEGORY_META.map((cat) => {
                const checked = categories[cat.key];
                const isSuspicious = cat.key === 'suspicious_logons';
                return (
                  <label
                    key={cat.key}
                    className={`p-3.5 border flex items-start gap-3 cursor-pointer transition-colors ${
                      checked
                        ? 'bg-emerald-50/40 dark:bg-emerald-950/15 border-emerald-200 dark:border-emerald-800/60'
                        : 'bg-slate-50 dark:bg-[#0A0E17] border-slate-200 dark:border-slate-800'
                    } ${isSuspicious ? 'md:col-span-2' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleCategory(cat.key)}
                      className="mt-0.5 h-4 w-4 accent-emerald-600 shrink-0 cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {isSuspicious && (
                          <ShieldAlert className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                        )}
                        <span>{cat.title}</span>
                      </div>
                      <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                        {cat.description}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>

            {/* Threshold tuning for Latency & Suspicious Logons */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-4 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  High Latency Threshold
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Threshold (ms)
                    </label>
                    <input
                      type="number"
                      min={50}
                      max={5000}
                      value={highLatencyThresholdMs}
                      onChange={(e) => setHighLatencyThresholdMs(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Consecutive Checks
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={highLatencyConsecutiveChecks}
                      onChange={(e) => setHighLatencyConsecutiveChecks(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
              </div>

              <div className="p-4 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Suspicious Player Logon Rules
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Burst Attempts
                    </label>
                    <input
                      type="number"
                      min={2}
                      max={100}
                      value={suspiciousLogonThreshold}
                      onChange={(e) => setSuspiciousLogonThreshold(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Window (minutes)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={60}
                      value={suspiciousLogonWindowMinutes}
                      onChange={(e) => setSuspiciousLogonWindowMinutes(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-1">
                    Watched Usernames (optional, comma-separated)
                  </label>
                  <input
                    type="text"
                    value={suspiciousWatchedText}
                    onChange={(e) => setSuspiciousWatchedText(e.target.value)}
                    placeholder="AdminPlayer, OwnerName"
                    className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Alerts immediately on joins, UUID mismatches, or failed logons for listed accounts.
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Primary Actions */}
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              disabled={testing || saving}
              onClick={handleSendTest}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Send className={`w-3.5 h-3.5 ${testing ? 'animate-pulse' : ''}`} />
              {testing ? 'Sending Test...' : 'Send Test Email'}
            </button>

            <button
              type="submit"
              disabled={saving || testing}
              className="px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {saving ? 'Saving...' : 'Save Email Settings'}
            </button>
          </div>

          {/* Recent Delivery History (SQLite) */}
          <div className="pt-4 border-t border-slate-200 dark:border-slate-800/80 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Recent Delivery History (SQLite)
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Stores the latest 200 outbound attempts locally with SMTP status and diagnostics.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={loadingHistory}
                  onClick={() => void loadHistory()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingHistory ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
                <button
                  type="button"
                  disabled={clearingHistory || history.length === 0}
                  onClick={() => setConfirmClearHistory((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 border border-rose-500/30 text-rose-700 dark:text-rose-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear History
                </button>
              </div>
            </div>

            {confirmClearHistory && (
              <div className="p-3.5 bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800/60 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2 text-xs text-rose-900 dark:text-rose-200">
                  <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  <span>Permanently delete all saved email delivery history from SQLite?</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={clearingHistory}
                    onClick={() => setConfirmClearHistory(false)}
                    className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={clearingHistory}
                    onClick={() => void handleClearHistory()}
                    className="px-3 py-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white cursor-pointer"
                  >
                    {clearingHistory ? 'Clearing...' : 'Confirm Clear'}
                  </button>
                </div>
              </div>
            )}

            {historyError && (
              <div className="p-3 text-xs bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-300">
                {historyError}
              </div>
            )}

            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-[#0A0E17] border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500">
                    <th className="py-2 px-3 font-medium whitespace-nowrap">Time</th>
                    <th className="py-2 px-3 font-medium whitespace-nowrap">Category</th>
                    <th className="py-2 px-3 font-medium">Subject</th>
                    <th className="py-2 px-3 font-medium">Recipients</th>
                    <th className="py-2 px-3 font-medium whitespace-nowrap">Status</th>
                    <th className="py-2 px-3 font-medium">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800/80">
                  {loadingHistory ? (
                    <tr>
                      <td colSpan={6} className="py-6 px-3 text-center text-slate-500">
                        Loading delivery history...
                      </td>
                    </tr>
                  ) : history.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-6 px-3 text-center text-slate-500">
                        No email delivery attempts recorded yet. Click &quot;Send Test Email&quot; to verify your SMTP relay.
                      </td>
                    </tr>
                  ) : (
                    history.slice(0, 50).map((entry) => (
                      <tr key={entry.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-900/40">
                        <td className="py-2 px-3 font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {new Date(entry.timestamp).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour12: false,
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}
                        </td>
                        <td className="py-2 px-3 text-[11px] text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          {HISTORY_CATEGORY_LABELS[entry.category] ?? entry.category}
                          {entry.isRecovery ? ' (Recovery)' : ''}
                        </td>
                        <td className="py-2 px-3 text-slate-900 dark:text-slate-100 max-w-xs truncate">
                          {entry.subject}
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px] text-slate-600 dark:text-slate-400 max-w-[180px] truncate">
                          {entry.recipients.join(', ')}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`text-[11px] font-medium ${
                              entry.status === 'sent'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {entry.status === 'sent' ? 'Sent' : 'Failed'}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-[11px] text-slate-600 dark:text-slate-400 max-w-xs truncate">
                          {entry.errorMessage || 'Accepted by relay'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </form>
  );
}

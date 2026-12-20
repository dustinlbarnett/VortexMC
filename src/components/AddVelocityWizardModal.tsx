import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Plus,
  RefreshCw,
  Server,
  Upload,
  X,
} from 'lucide-react';
import type { ConfigBackupPayload, ProxyConfig, SetupTestResult } from '../types/velocity';
import { parseConfigBackupFile } from '../utils/backupParser';

interface AddVelocityWizardModalProps {
  open: boolean;
  onClose: () => void;
  onTestConnection: (host: string, port: number) => Promise<SetupTestResult>;
  onSaveProxy: (patch: Partial<ProxyConfig>) => Promise<unknown>;
  onRestoreBackup: (
    backup: ConfigBackupPayload
  ) => Promise<{ ok: boolean; restoredBackends: number }>;
}

export function AddVelocityWizardModal({
  open,
  onClose,
  onTestConnection,
  onSaveProxy,
  onRestoreBackup,
}: AddVelocityWizardModalProps) {
  const [name, setName] = useState('velocity-proxy');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState('25577');
  const [probeIntervalMs, setProbeIntervalMs] = useState('5000');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SetupTestResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importedBackup, setImportedBackup] = useState<{
    fileName: string;
    payload: ConfigBackupPayload;
  } | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setTestResult(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const validateFields = (): boolean => {
    const trimmedHost = host.trim();
    const parsedPort = Number(port);
    if (!name.trim()) {
      setError('Enter a proxy label.');
      return false;
    }
    if (!trimmedHost) {
      setError('Enter the Velocity proxy hostname or IP address.');
      return false;
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError('Port must be a whole number between 1 and 65535.');
      return false;
    }
    return true;
  };

  const handleTestConnection = async () => {
    setError(null);
    setTestResult(null);
    if (!validateFields()) return;
    setTesting(true);
    try {
      const result = await onTestConnection(host.trim(), Number(port));
      setTestResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to test Velocity endpoint');
    } finally {
      setTesting(false);
    }
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setTestResult(null);
    try {
      const parsed = await parseConfigBackupFile(file);
      if (parsed.proxy) {
        setName(parsed.proxy.name);
        setHost(parsed.proxy.host);
        setPort(String(parsed.proxy.port));
        setProbeIntervalMs(String(parsed.proxy.probeIntervalMs));
      }
      setImportedBackup({ fileName: file.name, payload: parsed });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to import backup file');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!validateFields()) return;
    setSubmitting(true);
    try {
      const proxyPayload = {
        name: name.trim(),
        host: host.trim(),
        port: Number(port),
        probeIntervalMs: Number(probeIntervalMs),
      };
      if (importedBackup && importedBackup.payload.backends.length > 0) {
        await onRestoreBackup({
          ...importedBackup.payload,
          proxy: proxyPayload,
        });
      } else {
        await onSaveProxy(proxyPayload);
      }
      setImportedBackup(null);
      setTestResult(null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to configure Velocity proxy');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 dark:bg-black/70"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-velocity-wizard-title"
        className="w-full max-w-xl bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 space-y-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800/80 pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Server className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <h2
                id="add-velocity-wizard-title"
                className="text-lg font-semibold text-slate-900 dark:text-slate-100"
              >
                Add Velocity Proxy
              </h2>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Configure endpoint details and health monitoring for a Velocity server. After adding it, pair <span className="font-mono">vortexmc-proxy</span> for live console, player, plugin, and config control.
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close wizard"
            className="p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5">
          {error && (
            <div className="flex items-center gap-2.5 px-4 py-3 bg-rose-50 dark:bg-rose-950/35 border border-rose-200 dark:border-rose-800/60 text-sm text-rose-800 dark:text-rose-200">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {importedBackup && (
            <div className="flex items-center justify-between gap-3 px-4 py-3 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 text-xs text-emerald-900 dark:text-emerald-100">
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="truncate">
                  Loaded <span className="font-mono">{importedBackup.fileName}</span> (
                  {importedBackup.payload.backends.length} backend server
                  {importedBackup.payload.backends.length === 1 ? '' : 's'})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setImportedBackup(null)}
                className="text-emerald-700 dark:text-emerald-300 hover:underline font-medium shrink-0 cursor-pointer"
              >
                Clear
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Server Name
              </label>
              <input
                type="text"
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="velocity-proxy"
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Health Check Interval
              </label>
              <select
                value={probeIntervalMs}
                onChange={(e) => setProbeIntervalMs(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500 font-mono tabular-nums cursor-pointer"
              >
                <option value="5000">5s (Default)</option>
                <option value="10000">10s</option>
                <option value="15000">15s</option>
                <option value="30000">30s</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Velocity Host / IP
              </label>
              <input
                type="text"
                required
                value={host}
                onChange={(e) => {
                  setHost(e.target.value);
                  setTestResult(null);
                }}
                placeholder="127.0.0.1"
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Velocity Port
              </label>
              <input
                type="number"
                required
                min={1}
                max={65535}
                value={port}
                onChange={(e) => {
                  setPort(e.target.value);
                  setTestResult(null);
                }}
                className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 font-mono tabular-nums focus:outline-none focus:border-emerald-500"
              />
            </div>
          </div>

          {testResult && (
            <div
              className={`p-4 border text-xs space-y-1.5 ${
                testResult.reachable
                  ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-100'
                  : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-100'
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-medium">
                <span className="inline-flex items-center gap-1.5">
                  {testResult.reachable ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                  )}
                  {testResult.reachable
                    ? 'Connected to Velocity endpoint'
                    : 'Endpoint did not respond yet'}
                </span>
                {testResult.reachable && (
                  <span className="font-mono tabular-nums">
                    {testResult.latencyMs.toFixed(1)} ms
                  </span>
                )}
              </div>
              {testResult.reachable ? (
                <div className="text-slate-700 dark:text-slate-300 font-mono tabular-nums">
                  {testResult.version || 'Unknown version'} · {testResult.onlinePlayers}/
                  {testResult.maxPlayers} players
                  {testResult.motd ? ` · ${testResult.motd}` : ''}
                </div>
              ) : (
                <div className="text-slate-700 dark:text-slate-300">
                  {testResult.error || 'Connection failed'}. You can still add this server now and start Velocity afterward.
                </div>
              )}
            </div>
          )}

          <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-800/80">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={backupInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleImportBackup}
                className="hidden"
              />
              <button
                type="button"
                disabled={testing || submitting}
                onClick={handleTestConnection}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
                {testing ? 'Testing...' : 'Test Connection'}
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => backupInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                Import Backup
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                {submitting ? 'Saving...' : 'Add Velocity Proxy'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

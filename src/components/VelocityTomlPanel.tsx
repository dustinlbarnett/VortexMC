import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  Eye,
  EyeOff,
  FileCode2,
  Link2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { VelocityTomlSaveResult, VelocityTomlState } from '../types/velocity';
import {
  extractVelocityTomlForm,
  parseVelocityToml,
  patchVelocityTomlKey,
  patchVelocityTomlTableEntries,
  type ForwardingMode,
  type PingPassthroughMode,
  type TomlForcedHostEntry,
  type TomlServerEntry,
  type TomlValueInput,
} from '../utils/velocityToml';

interface VelocityTomlPanelProps {
  embedded?: boolean;
  bridgeConnected: boolean;
  serverLabel?: string;
  onFetchToml: () => Promise<VelocityTomlState>;
  onSaveToml: (content: string) => Promise<VelocityTomlSaveResult>;
  onRestoreToml: () => Promise<VelocityTomlSaveResult>;
  onNavigateToBridge: () => void;
  onBackToServers?: () => void;
}

type EditorViewMode = 'split' | 'form' | 'raw';

function generateSecretToken(length = 12): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function VelocityTomlPanel({
  embedded = false,
  bridgeConnected,
  serverLabel,
  onFetchToml,
  onSaveToml,
  onRestoreToml,
  onNavigateToBridge,
  onBackToServers,
}: VelocityTomlPanelProps) {
  const [viewMode, setViewMode] = useState<EditorViewMode>('split');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
    output?: string[];
  } | null>(null);

  const [serverMeta, setServerMeta] = useState<Omit<VelocityTomlState, 'content'>>({
    hasBackup: false,
    backupUpdatedAt: null,
    lastModifiedAt: null,
    sizeBytes: 0,
  });
  const [serverContent, setServerContent] = useState('');
  const [draftContent, setDraftContent] = useState('');

  const [newServerName, setNewServerName] = useState('');
  const [newServerAddr, setNewServerAddr] = useState('');
  const [newForcedHost, setNewForcedHost] = useState('');
  const [newForcedServers, setNewForcedServers] = useState('');

  const loadFromBridge = useCallback(async () => {
    if (!bridgeConnected) return;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await onFetchToml();
      setServerContent(data.content);
      setDraftContent(data.content);
      setServerMeta({
        hasBackup: data.hasBackup,
        backupUpdatedAt: data.backupUpdatedAt,
        lastModifiedAt: data.lastModifiedAt,
        sizeBytes: data.sizeBytes,
      });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load velocity.toml');
    } finally {
      setLoading(false);
    }
  }, [bridgeConnected, onFetchToml]);

  useEffect(() => {
    if (bridgeConnected) {
      void loadFromBridge();
    } else {
      setLoadError(null);
      setConfirmRestore(false);
    }
  }, [bridgeConnected, loadFromBridge]);

  const parsedResult = useMemo(() => {
    if (!draftContent.trim()) {
      return { ok: false as const, error: 'velocity.toml cannot be empty' };
    }
    return parseVelocityToml(draftContent);
  }, [draftContent]);

  const formValues = useMemo(() => {
    if (!parsedResult.ok) return null;
    return extractVelocityTomlForm(parsedResult.data);
  }, [parsedResult]);

  const serverBaselineForm = useMemo(() => {
    if (!serverContent.trim()) return null;
    const parsed = parseVelocityToml(serverContent);
    return parsed.ok ? extractVelocityTomlForm(parsed.data) : null;
  }, [serverContent]);

  const isDirty = draftContent !== serverContent;
  const lineCount = useMemo(() => draftContent.split(/\r?\n/).length, [draftContent]);

  const requiresRestartNotice = useMemo(() => {
    if (!formValues || !serverBaselineForm) return false;
    return (
      formValues.bind !== serverBaselineForm.bind ||
      formValues.advanced.haproxyProtocol !== serverBaselineForm.advanced.haproxyProtocol ||
      formValues.advanced.tcpFastOpen !== serverBaselineForm.advanced.tcpFastOpen ||
      formValues.forwardingSecretFile !== serverBaselineForm.forwardingSecretFile ||
      formValues.query.enabled !== serverBaselineForm.query.enabled ||
      formValues.query.port !== serverBaselineForm.query.port
    );
  }, [formValues, serverBaselineForm]);

  const applyKeyPatch = (section: string | null, key: string, value: TomlValueInput) => {
    setStatusMessage(null);
    setDraftContent((prev) => patchVelocityTomlKey(prev, section, key, value));
  };

  const applyServersUpdate = (nextServers: TomlServerEntry[], nextTry: string[]) => {
    setStatusMessage(null);
    setDraftContent((prev) => {
      const cleaned = nextServers
        .filter((s) => s.name.trim() && s.address.trim())
        .map((s) => ({ key: s.name.trim(), value: s.address.trim() }));
      const patchedTable = patchVelocityTomlTableEntries(prev, 'servers', cleaned, ['try']);
      return patchVelocityTomlKey(patchedTable, 'servers', 'try', nextTry);
    });
  };

  const applyForcedHostsUpdate = (nextHosts: TomlForcedHostEntry[]) => {
    setStatusMessage(null);
    setDraftContent((prev) =>
      patchVelocityTomlTableEntries(
        prev,
        'forced-hosts',
        nextHosts
          .filter((entry) => entry.host.trim())
          .map((entry) => ({
            key: entry.host.trim(),
            value: entry.servers.filter((s) => s.trim()),
          }))
      )
    );
  };

  const handleSave = async () => {
    if (!parsedResult.ok || !isDirty) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      const res = await onSaveToml(draftContent);
      setServerContent(res.content);
      setDraftContent(res.content);
      setServerMeta({
        hasBackup: res.hasBackup,
        backupUpdatedAt: res.backupUpdatedAt,
        lastModifiedAt: res.lastModifiedAt,
        sizeBytes: res.sizeBytes,
      });
      setStatusMessage({
        type: 'success',
        text: res.message,
        output: res.output,
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save velocity.toml',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async () => {
    setRestoring(true);
    setStatusMessage(null);
    try {
      const res = await onRestoreToml();
      setServerContent(res.content);
      setDraftContent(res.content);
      setServerMeta({
        hasBackup: res.hasBackup,
        backupUpdatedAt: res.backupUpdatedAt,
        lastModifiedAt: res.lastModifiedAt,
        sizeBytes: res.sizeBytes,
      });
      setConfirmRestore(false);
      setStatusMessage({
        type: 'success',
        text: res.message,
        output: res.output,
      });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to restore velocity.toml backup',
      });
    } finally {
      setRestoring(false);
    }
  };

  const handleSwitchMode = (nextMode: EditorViewMode) => {
    if (nextMode === 'form' && !parsedResult.ok) {
      return;
    }
    setViewMode(nextMode);
  };

  if (!bridgeConnected) {
    return (
      <div className="space-y-6">
        {!embedded && (
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-2">
              {onBackToServers && (
                <button
                  type="button"
                  onClick={onBackToServers}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Back to Servers
                </button>
              )}
              <div>
                <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
                  {serverLabel ? `${serverLabel} — Velocity Config` : 'Velocity Config'}
                </h1>
                <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
                  Inspect, edit, back up, and reload your Velocity server&apos;s <span className="font-mono">velocity.toml</span> directly from the dashboard.
                </p>
              </div>
            </div>
          </div>
        )}

        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-8 text-center space-y-4">
          <div className="mx-auto w-11 h-11 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500 dark:text-slate-400">
            <FileCode2 className="w-5 h-5" />
          </div>
          <div className="max-w-md mx-auto space-y-1.5">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Management Bridge Required to Edit velocity.toml
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Because <span className="font-mono">velocity.toml</span> lives inside your Velocity server directory, pair <span className="font-mono">VortexMCBridge</span> under Proxy &amp; Management Bridge so the dashboard can read, back up, validate, and reload it safely.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {!embedded && onBackToServers && (
              <button
                type="button"
                onClick={onBackToServers}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back to Servers
              </button>
            )}
            <button
              type="button"
              onClick={onNavigateToBridge}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Link2 className="w-3.5 h-3.5" />
              Configure Management Bridge
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          {!embedded && onBackToServers && (
            <button
              type="button"
              onClick={onBackToServers}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Servers
            </button>
          )}
          <div>
            {!embedded && (
              <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
                {serverLabel ? `${serverLabel} — Velocity Config` : 'Velocity Config'}
              </h1>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="font-mono">velocity.toml</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{formatBytes(serverMeta.sizeBytes)}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{lineCount} lines</span>
            <span aria-hidden="true">·</span>
            <span>
              {serverMeta.hasBackup && serverMeta.backupUpdatedAt
                ? `Backup saved ${new Date(serverMeta.backupUpdatedAt).toLocaleTimeString([], {
                    hour12: false,
                    hour: '2-digit',
                    minute: '2-digit',
                  })}`
                : serverMeta.hasBackup
                ? 'Backup ready (.bak)'
                : 'Backup created on first save'}
            </span>
            {isDirty && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-medium text-amber-600 dark:text-amber-400">
                  Unsaved changes
                </span>
              </>
            )}
          </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {/* Segmented View Mode Toggle */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#0D131F] border border-slate-200 dark:border-slate-800">
            {(
              [
                { id: 'split', label: 'Split View' },
                { id: 'form', label: 'Guided Form' },
                { id: 'raw', label: 'Raw TOML' },
              ] as const
            ).map((mode) => {
              const disabled = mode.id === 'form' && !parsedResult.ok;
              const active = viewMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => handleSwitchMode(mode.id)}
                  className={`px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 ${
                    active
                      ? 'bg-white dark:bg-[#111724] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {mode.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={loading || saving || restoring}
            onClick={() => void loadFromBridge()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-[#111724] dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Reload from Server
          </button>

          {serverMeta.hasBackup && (
            <button
              type="button"
              disabled={loading || saving || restoring}
              onClick={() => setConfirmRestore((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-[#111724] dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Restore Backup
            </button>
          )}

          {isDirty && (
            <button
              type="button"
              disabled={saving || restoring}
              onClick={() => {
                setDraftContent(serverContent);
                setStatusMessage(null);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-[#111724] dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Undo2 className="w-3.5 h-3.5" />
              Discard
            </button>
          )}

          <button
            type="button"
            disabled={!isDirty || !parsedResult.ok || saving || restoring || loading}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving & Reloading...' : 'Save & Reload Velocity'}
          </button>
        </div>
      </div>

      {/* Inline Restore Confirmation */}
      {confirmRestore && (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              Restore <span className="font-mono">velocity.toml.bak</span> on your Velocity server and immediately run <span className="font-mono">velocity reload</span>?
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmRestore(false)}
              className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={restoring}
              onClick={() => void handleRestore()}
              className="px-3 py-1.5 text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white cursor-pointer disabled:opacity-50"
            >
              {restoring ? 'Restoring...' : 'Confirm Restore & Reload'}
            </button>
          </div>
        </div>
      )}

      {/* Load / Syntax / Save Status Banners */}
      {loadError && (
        <div className="flex items-center justify-between gap-3 px-4 py-3 bg-rose-50 dark:bg-rose-950/35 border border-rose-200 dark:border-rose-800/60 text-xs text-rose-800 dark:text-rose-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadFromBridge()}
            className="font-medium underline underline-offset-4 cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {!loading && !parsedResult.ok && (
        <div className="flex items-center gap-2.5 px-4 py-3 bg-rose-50 dark:bg-rose-950/35 border border-rose-200 dark:border-rose-800/60 text-xs text-rose-800 dark:text-rose-200">
          <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
          <span>
            TOML syntax error
            {parsedResult.line !== undefined
              ? ` at line ${parsedResult.line}${
                  parsedResult.column !== undefined ? `, column ${parsedResult.column}` : ''
                }`
              : ''}
            : <span className="font-mono">{parsedResult.error}</span>
          </span>
        </div>
      )}

      {requiresRestartNotice && (
        <div className="flex items-center gap-2.5 px-4 py-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-900 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span>
            Changes to socket-level settings (<span className="font-mono">bind</span>, <span className="font-mono">haproxy-protocol</span>, <span className="font-mono">tcp-fast-open</span>, or <span className="font-mono">query</span>) require a full Velocity restart in addition to <span className="font-mono">velocity reload</span>.
          </span>
        </div>
      )}

      {statusMessage && (
        <div
          className={`px-4 py-3 border text-xs space-y-1.5 ${
            statusMessage.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/25 border-emerald-200 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/35 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <div className="flex items-center gap-2 font-medium">
            {statusMessage.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            )}
            <span>{statusMessage.text}</span>
          </div>
          {statusMessage.output && statusMessage.output.length > 0 && (
            <div className="font-mono text-[11px] opacity-90 pl-6 space-y-0.5">
              {statusMessage.output.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && !serverContent ? (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 h-96 animate-pulse"/>
          <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 h-96 animate-pulse"/>
        </div>
      ) : (
        <div
          className={`grid grid-cols-1 gap-6 items-start ${
            viewMode === 'split' ? 'xl:grid-cols-12' : ''
          }`}
        >
          {/* Guided Form Column */}
          {viewMode !== 'raw' && (
            <div className={`${viewMode === 'split' ? 'xl:col-span-6' : ''} space-y-5`}>
              {!formValues ? (
                <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 text-xs text-slate-600 dark:text-slate-400">
                  Fix the TOML syntax error in the Raw TOML editor to resume Guided Form editing.
                </div>
              ) : (
                <>
                  {/* 1. General & Network */}
                  <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        General &amp; Network
                      </h2>
                    </div>

                    <div className="p-5 space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                            Bind Address (<span className="font-mono">bind</span>)
                          </label>
                          <input
                            type="text"
                            value={formValues.bind}
                            onChange={(e) => applyKeyPatch(null, 'bind', e.target.value)}
                            className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                            Max Displayed Players (<span className="font-mono">show-max-players</span>)
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={1000000}
                            value={formValues.showMaxPlayers}
                            onChange={(e) =>
                              applyKeyPatch(
                                null,
                                'show-max-players',
                                Math.max(0, Number(e.target.value) || 0)
                              )
                            }
                            className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                          Server MOTD (<span className="font-mono">motd</span>)
                        </label>
                        <input
                          type="text"
                          value={formValues.motd}
                          onChange={(e) => applyKeyPatch(null, 'motd', e.target.value)}
                          className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                            Ping Passthrough
                          </label>
                          <select
                            value={formValues.pingPassthrough}
                            onChange={(e) =>
                              applyKeyPatch(
                                null,
                                'ping-passthrough',
                                e.target.value as PingPassthroughMode
                              )
                            }
                            className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                          >
                            <option value="disabled">disabled</option>
                            <option value="mods">mods</option>
                            <option value="description">description</option>
                            <option value="all">all</option>
                          </select>
                        </div>

                        <div className="flex flex-col justify-end gap-2 pt-1">
                          <label className="flex items-center justify-between gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                            <span>Online Mode (Mojang Auth)</span>
                            <input
                              type="checkbox"
                              checked={formValues.onlineMode}
                              onChange={(e) => applyKeyPatch(null, 'online-mode', e.target.checked)}
                              className="w-4 h-4 accent-emerald-600 cursor-pointer"
                            />
                          </label>
                          <label className="flex items-center justify-between gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                            <span>Force Key Authentication</span>
                            <input
                              type="checkbox"
                              checked={formValues.forceKeyAuthentication}
                              onChange={(e) =>
                                applyKeyPatch(null, 'force-key-authentication', e.target.checked)
                              }
                              className="w-4 h-4 accent-emerald-600 cursor-pointer"
                            />
                          </label>
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-200/80 dark:border-slate-800/70 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Prevent Client Proxy Connections</span>
                          <input
                            type="checkbox"
                            checked={formValues.preventClientProxyConnections}
                            onChange={(e) =>
                              applyKeyPatch(null, 'prevent-client-proxy-connections', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Kick Existing Players</span>
                          <input
                            type="checkbox"
                            checked={formValues.kickExistingPlayers}
                            onChange={(e) =>
                              applyKeyPatch(null, 'kick-existing-players', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Log Player IP Addresses</span>
                          <input
                            type="checkbox"
                            checked={formValues.enablePlayerAddressLogging}
                            onChange={(e) =>
                              applyKeyPatch(null, 'enable-player-address-logging', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Announce Forge Support</span>
                          <input
                            type="checkbox"
                            checked={formValues.announceForge}
                            onChange={(e) =>
                              applyKeyPatch(null, 'announce-forge', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                      </div>
                    </div>
                  </section>

                  {/* 2. Player Info Forwarding */}
                  <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Player Info Forwarding
                      </h2>
                    </div>
                    <div className="p-5 space-y-4">
                      <div>
                        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                          Forwarding Mode (<span className="font-mono">player-info-forwarding-mode</span>)
                        </label>
                        <select
                          value={formValues.playerInfoForwardingMode}
                          onChange={(e) =>
                            applyKeyPatch(
                              null,
                              'player-info-forwarding-mode',
                              e.target.value as ForwardingMode
                            )
                          }
                          className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                        >
                          <option value="modern">modern (Paper 1.13+ Recommended)</option>
                          <option value="bungeeguard">bungeeguard</option>
                          <option value="legacy">legacy (BungeeCord IP Forwarding)</option>
                          <option value="none">none</option>
                        </select>
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1.5">
                          <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                            Forwarding Secret (<span className="font-mono">forwarding-secret</span>)
                          </label>
                          <button
                            type="button"
                            onClick={() =>
                              applyKeyPatch(null, 'forwarding-secret', generateSecretToken(12))
                            }
                            className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:underline cursor-pointer"
                          >
                            Generate Random
                          </button>
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type={showSecret ? 'text' : 'password'}
                            value={formValues.forwardingSecret}
                            placeholder={
                              formValues.forwardingSecretFile
                                ? `Read from ${formValues.forwardingSecretFile}`
                                : 'Enter forwarding secret'
                            }
                            onChange={(e) =>
                              applyKeyPatch(null, 'forwarding-secret', e.target.value)
                            }
                            className="flex-1 px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                          />
                          <button
                            type="button"
                            onClick={() => setShowSecret((v) => !v)}
                            aria-label={showSecret ? 'Hide secret' : 'Reveal secret'}
                            className="p-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            {showSecret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                        {formValues.forwardingSecretFile && (
                          <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            Your config also references <span className="font-mono">{formValues.forwardingSecretFile}</span>. If a secret file is configured, Velocity reads from that file instead of inline <span className="font-mono">forwarding-secret</span>.
                          </p>
                        )}
                      </div>
                    </div>
                  </section>

                  {/* 3. Servers & Fallback Try Order */}
                  <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-between">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Backend Servers (<span className="font-mono">[servers]</span>)
                      </h2>
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        {formValues.servers.length} configured
                      </span>
                    </div>

                    <div className="p-5 space-y-4">
                      <div className="divide-y divide-slate-200/80 dark:divide-slate-800/70">
                        {formValues.servers.map((srv, idx) => (
                          <div key={idx} className="py-2.5 flex items-center gap-2">
                            <input
                              type="text"
                              value={srv.name}
                              aria-label="Server name"
                              onChange={(e) => {
                                const prevName = srv.name;
                                const nextName = e.target.value;
                                const nextList = formValues.servers.map((item, i) =>
                                  i === idx ? { ...item, name: nextName } : item
                                );
                                const nextTry = formValues.tryOrder.map((t) =>
                                  t === prevName ? nextName : t
                                );
                                applyServersUpdate(nextList, nextTry);
                              }}
                              className="w-32 sm:w-36 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                            />
                            <input
                              type="text"
                              value={srv.address}
                              aria-label="Server address"
                              onChange={(e) => {
                                const nextList = formValues.servers.map((item, i) =>
                                  i === idx ? { ...item, address: e.target.value } : item
                                );
                                applyServersUpdate(nextList, formValues.tryOrder);
                              }}
                              className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const nextList = formValues.servers.filter((_, i) => i !== idx);
                                const nextTry = formValues.tryOrder.filter((t) => t !== srv.name);
                                applyServersUpdate(nextList, nextTry);
                              }}
                              aria-label={`Remove ${srv.name}`}
                              className="p-1.5 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <input
                          type="text"
                          placeholder="name (e.g. survival)"
                          value={newServerName}
                          onChange={(e) => setNewServerName(e.target.value)}
                          className="w-36 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                        />
                        <input
                          type="text"
                          placeholder="host:port (e.g. 127.0.0.1:25566)"
                          value={newServerAddr}
                          onChange={(e) => setNewServerAddr(e.target.value)}
                          className="flex-1 min-w-[160px] px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          disabled={!newServerName.trim() || !newServerAddr.trim()}
                          onClick={() => {
                            const cleanName = newServerName.trim();
                            const cleanAddr = newServerAddr.trim();
                            if (!cleanName || !cleanAddr) return;
                            const nextList = [
                              ...formValues.servers.filter((s) => s.name !== cleanName),
                              { name: cleanName, address: cleanAddr },
                            ];
                            applyServersUpdate(nextList, formValues.tryOrder);
                            setNewServerName('');
                            setNewServerAddr('');
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Add Server
                        </button>
                      </div>

                      {/* Try Priority List */}
                      <div className="pt-3 border-t border-slate-200/80 dark:border-slate-800/70 space-y-2">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            Initial Join &amp; Fallback Order (<span className="font-mono">try</span>)
                          </span>
                          <span className="text-slate-500">Top to bottom</span>
                        </div>
                        <div className="space-y-1.5">
                          {formValues.tryOrder.map((srvName, idx) => (
                            <div
                              key={`${srvName}-${idx}`}
                              className="flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-xs"
                            >
                              <span className="font-mono text-slate-800 dark:text-slate-200">
                                {idx + 1}. {srvName}
                              </span>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={idx === 0}
                                  onClick={() => {
                                    const next = [...formValues.tryOrder];
                                    [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                                    applyKeyPatch('servers', 'try', next);
                                  }}
                                  className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white disabled:opacity-30 cursor-pointer"
                                  aria-label={`Move ${srvName} up`}
                                >
                                  <ArrowUp className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={idx === formValues.tryOrder.length - 1}
                                  onClick={() => {
                                    const next = [...formValues.tryOrder];
                                    [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
                                    applyKeyPatch('servers', 'try', next);
                                  }}
                                  className="p-1 text-slate-500 hover:text-slate-900 dark:hover:text-white disabled:opacity-30 cursor-pointer"
                                  aria-label={`Move ${srvName} down`}
                                >
                                  <ArrowDown className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    applyKeyPatch(
                                      'servers',
                                      'try',
                                      formValues.tryOrder.filter((_, i) => i !== idx)
                                    )
                                  }
                                  className="p-1 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                                  aria-label={`Remove ${srvName} from try order`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                        {formValues.servers.some((s) => !formValues.tryOrder.includes(s.name)) && (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {formValues.servers
                              .filter((s) => !formValues.tryOrder.includes(s.name))
                              .map((s) => (
                                <button
                                  key={s.name}
                                  type="button"
                                  onClick={() =>
                                    applyKeyPatch('servers', 'try', [...formValues.tryOrder, s.name])
                                  }
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-mono bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
                                >
                                  <Plus className="w-3 h-3" />
                                  {s.name}
                                </button>
                              ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </section>

                  {/* 4. Forced Hosts */}
                  <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-between">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Forced Hosts (<span className="font-mono">[forced-hosts]</span>)
                      </h2>
                      <span className="text-xs font-mono tabular-nums text-slate-500">
                        {formValues.forcedHosts.length} rules
                      </span>
                    </div>
                    <div className="p-5 space-y-3">
                      {formValues.forcedHosts.length === 0 ? (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          No forced-host virtual domain mappings configured.
                        </p>
                      ) : (
                        <div className="divide-y divide-slate-200/80 dark:divide-slate-800/70">
                          {formValues.forcedHosts.map((fh, idx) => (
                            <div key={idx} className="py-2.5 flex items-center gap-2">
                              <input
                                type="text"
                                value={fh.host}
                                onChange={(e) => {
                                  const next = formValues.forcedHosts.map((item, i) =>
                                    i === idx ? { ...item, host: e.target.value } : item
                                  );
                                  applyForcedHostsUpdate(next);
                                }}
                                className="w-44 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                              />
                              <input
                                type="text"
                                value={fh.servers.join(', ')}
                                onChange={(e) => {
                                  const next = formValues.forcedHosts.map((item, i) =>
                                    i === idx
                                      ? {
                                          ...item,
                                          servers: e.target.value
                                            .split(',')
                                            .map((s) => s.trim())
                                            .filter(Boolean),
                                        }
                                      : item
                                  );
                                  applyForcedHostsUpdate(next);
                                }}
                                placeholder="lobby, fallback"
                                className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  applyForcedHostsUpdate(
                                    formValues.forcedHosts.filter((_, i) => i !== idx)
                                  )
                                }
                                aria-label={`Remove forced host ${fh.host}`}
                                className="p-1.5 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <input
                          type="text"
                          placeholder="sub.example.com"
                          value={newForcedHost}
                          onChange={(e) => setNewForcedHost(e.target.value)}
                          className="w-44 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                        />
                        <input
                          type="text"
                          placeholder="lobby, survival"
                          value={newForcedServers}
                          onChange={(e) => setNewForcedServers(e.target.value)}
                          className="flex-1 min-w-[140px] px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          disabled={!newForcedHost.trim() || !newForcedServers.trim()}
                          onClick={() => {
                            const host = newForcedHost.trim();
                            const servers = newForcedServers
                              .split(',')
                              .map((s) => s.trim())
                              .filter(Boolean);
                            if (!host || servers.length === 0) return;
                            applyForcedHostsUpdate([
                              ...formValues.forcedHosts.filter((h) => h.host !== host),
                              { host, servers },
                            ]);
                            setNewForcedHost('');
                            setNewForcedServers('');
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 cursor-pointer disabled:opacity-40"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Add Rule
                        </button>
                      </div>
                    </div>
                  </section>

                  {/* 5. Advanced & Query */}
                  <section className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Advanced &amp; GS4 Query
                      </h2>
                    </div>

                    <div className="p-5 space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                            Compression Threshold
                          </label>
                          <input
                            type="number"
                            value={formValues.advanced.compressionThreshold}
                            onChange={(e) =>
                              applyKeyPatch(
                                'advanced',
                                'compression-threshold',
                                Number(e.target.value) || 0
                              )
                            }
                            className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                            Login Ratelimit (ms)
                          </label>
                          <input
                            type="number"
                            min={0}
                            value={formValues.advanced.loginRatelimit}
                            onChange={(e) =>
                              applyKeyPatch(
                                'advanced',
                                'login-ratelimit',
                                Math.max(0, Number(e.target.value) || 0)
                              )
                            }
                            className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                            Connection Timeout (ms)
                          </label>
                          <input
                            type="number"
                            min={100}
                            value={formValues.advanced.connectionTimeout}
                            onChange={(e) =>
                              applyKeyPatch(
                                'advanced',
                                'connection-timeout',
                                Math.max(100, Number(e.target.value) || 5000)
                              )
                            }
                            className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>HAProxy PROXY Protocol</span>
                          <input
                            type="checkbox"
                            checked={formValues.advanced.haproxyProtocol}
                            onChange={(e) =>
                              applyKeyPatch('advanced', 'haproxy-protocol', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Failover on Unexpected Disconnect</span>
                          <input
                            type="checkbox"
                            checked={formValues.advanced.failoverOnUnexpectedServerDisconnect}
                            onChange={(e) =>
                              applyKeyPatch(
                                'advanced',
                                'failover-on-unexpected-server-disconnect',
                                e.target.checked
                              )
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Bungee Plugin Message Channel</span>
                          <input
                            type="checkbox"
                            checked={formValues.advanced.bungeePluginMessageChannel}
                            onChange={(e) =>
                              applyKeyPatch(
                                'advanced',
                                'bungee-plugin-message-channel',
                                e.target.checked
                              )
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                          <span>Log Ping Requests</span>
                          <input
                            type="checkbox"
                            checked={formValues.advanced.showPingRequests}
                            onChange={(e) =>
                              applyKeyPatch('advanced', 'show-ping-requests', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                      </div>

                      <div className="pt-3 border-t border-slate-200/80 dark:border-slate-800/70 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end text-xs">
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 py-2 cursor-pointer">
                          <span>Enable GS4 Query</span>
                          <input
                            type="checkbox"
                            checked={formValues.query.enabled}
                            onChange={(e) =>
                              applyKeyPatch('query', 'enabled', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                            Query Port
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            value={formValues.query.port}
                            onChange={(e) =>
                              applyKeyPatch(
                                'query',
                                'port',
                                Math.min(65535, Math.max(1, Number(e.target.value) || 25577))
                              )
                            }
                            className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                          />
                        </div>
                        <label className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 py-2 cursor-pointer">
                          <span>Show Plugins in Query</span>
                          <input
                            type="checkbox"
                            checked={formValues.query.showPlugins}
                            onChange={(e) =>
                              applyKeyPatch('query', 'show-plugins', e.target.checked)
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer"
                          />
                        </label>
                      </div>
                    </div>
                  </section>
                </>
              )}
            </div>
          )}

          {/* Raw TOML Editor Column */}
          {viewMode !== 'form' && (
            <section
              className={`${
                viewMode === 'split' ? 'xl:col-span-6 xl:sticky xl:top-6' : ''
              } bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden flex flex-col`}
            >
              <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Raw TOML Source
                  </h2>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Synchronized live with the Guided Form · preserves existing comments
                  </p>
                </div>
                <span
                  className={`text-xs font-medium whitespace-nowrap shrink-0 ${
                    parsedResult.ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {parsedResult.ok ? 'Valid TOML' : 'Syntax Error'}
                </span>
              </div>

              <div className="relative flex bg-slate-50 dark:bg-[#0A0E17]">
                <pre
                  aria-hidden="true"
                  className="select-none py-4 pl-4 pr-3 text-right font-mono text-xs leading-6 text-slate-400 dark:text-slate-600 tabular-nums border-r border-slate-200 dark:border-slate-800/80 overflow-hidden"
                >
                  {Array.from({ length: lineCount }, (_, idx) => idx + 1).join('\n')}
                </pre>
                <textarea
                  value={draftContent}
                  onChange={(e) => {
                    setStatusMessage(null);
                    setDraftContent(e.target.value);
                  }}
                  spellCheck={false}
                  aria-label="Raw velocity.toml editor"
                  className="flex-1 min-h-[620px] p-4 font-mono text-xs leading-6 bg-transparent text-slate-900 dark:text-slate-100 resize-y focus:outline-none whitespace-pre overflow-x-auto"
                />
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

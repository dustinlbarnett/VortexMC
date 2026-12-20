import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FileCode2,
  Link2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Undo2,
} from 'lucide-react';
import type {
  BackendServer,
  ServerConfigFileMeta,
  ServerConfigFilesResponse,
  ServerConfigSaveResult,
  ServerConfigState,
} from '../types/velocity';
import {
  getAllowedNodeConfigSpec,
  parseServerProperties,
  updateServerPropertiesText,
  validateNodeConfigContent,
} from '../utils/serverConfig';

interface ServerConfigPanelProps {
  embedded?: boolean;
  node: BackendServer;
  onFetchFiles: (nodeId: string) => Promise<ServerConfigFilesResponse>;
  onFetchFile: (nodeId: string, file: string) => Promise<ServerConfigState>;
  onSaveFile: (nodeId: string, file: string, content: string) => Promise<ServerConfigSaveResult>;
  onRestoreFile: (nodeId: string, file: string) => Promise<ServerConfigSaveResult>;
  onOpenNodeBridgeSetup: (nodeId: string) => void;
  onBackToServers: () => void;
}

type PropertiesViewMode = 'split' | 'form' | 'raw';

const CORE_PROPERTY_KEYS = new Set([
  'motd',
  'server-port',
  'max-players',
  'online-mode',
  'white-list',
  'enforce-whitelist',
  'enforce-secure-profile',
  'enable-status',
  'gamemode',
  'force-gamemode',
  'difficulty',
  'hardcore',
  'pvp',
  'allow-flight',
  'allow-nether',
  'enable-command-block',
  'spawn-protection',
  'level-name',
  'level-seed',
  'level-type',
  'view-distance',
  'simulation-distance',
  'network-compression-threshold',
]);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function boolVal(map: Record<string, string>, key: string, fallback = false): boolean {
  const raw = map[key];
  if (raw === undefined) return fallback;
  return raw.trim().toLowerCase() === 'true';
}

export function ServerConfigPanel({
  embedded = false,
  node,
  onFetchFiles,
  onFetchFile,
  onSaveFile,
  onRestoreFile,
  onOpenNodeBridgeSetup,
  onBackToServers,
}: ServerConfigPanelProps) {
  const bridgeConnected = Boolean(node.nodeBridge?.connected);

  const [files, setFiles] = useState<ServerConfigFileMeta[]>([]);
  const [serverSoftware, setServerSoftware] = useState<string | null>(
    node.nodeBridge?.serverSoftware ?? null
  );
  const [selectedPath, setSelectedPath] = useState<string>('server.properties');
  const [pendingSwitchPath, setPendingSwitchPath] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<PropertiesViewMode>('split');
  const [loadingList, setLoadingList] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const [activeMeta, setActiveMeta] = useState<ServerConfigFileMeta | null>(null);
  const [serverContent, setServerContent] = useState('');
  const [draftContent, setDraftContent] = useState('');

  const [otherSearch, setOtherSearch] = useState('');
  const [newPropKey, setNewPropKey] = useState('');
  const [newPropValue, setNewPropValue] = useState('');

  const loadFileContent = useCallback(
    async (filePath: string) => {
      setLoadingFile(true);
      setLoadError(null);
      setStatusMessage(null);
      setConfirmRestore(false);
      setPendingSwitchPath(null);
      try {
        const data = await onFetchFile(node.id, filePath);
        setSelectedPath(data.path);
        setServerContent(data.content);
        setDraftContent(data.content);
        setActiveMeta({
          path: data.path,
          label: data.label,
          format: data.format,
          description: data.description,
          sizeBytes: data.sizeBytes,
          lastModifiedAt: data.lastModifiedAt,
          hasBackup: data.hasBackup,
          backupUpdatedAt: data.backupUpdatedAt,
        });
        setFiles((prev) =>
          prev.map((f) =>
            f.path === data.path
              ? {
                  ...f,
                  sizeBytes: data.sizeBytes,
                  lastModifiedAt: data.lastModifiedAt,
                  hasBackup: data.hasBackup,
                  backupUpdatedAt: data.backupUpdatedAt,
                }
              : f
          )
        );
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : `Unable to load ${filePath}`);
      } finally {
        setLoadingFile(false);
      }
    },
    [node.id, onFetchFile]
  );

  const loadFileListAndInitial = useCallback(async () => {
    if (!bridgeConnected) return;
    setLoadingList(true);
    setLoadError(null);
    setStatusMessage(null);
    try {
      const res = await onFetchFiles(node.id);
      setFiles(res.files);
      if (res.serverSoftware) {
        setServerSoftware(res.serverSoftware);
      }
      if (res.files.length > 0) {
        const preferred =
          res.files.find((f) => f.path === 'server.properties')?.path ?? res.files[0].path;
        await loadFileContent(preferred);
      } else {
        setServerContent('');
        setDraftContent('');
        setActiveMeta(null);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to discover server config files');
    } finally {
      setLoadingList(false);
    }
  }, [bridgeConnected, loadFileContent, node.id, onFetchFiles]);

  useEffect(() => {
    if (bridgeConnected) {
      void loadFileListAndInitial();
    } else {
      setLoadError(null);
      setConfirmRestore(false);
      setPendingSwitchPath(null);
    }
  }, [bridgeConnected, loadFileListAndInitial]);

  const activeSpec = useMemo(() => getAllowedNodeConfigSpec(selectedPath), [selectedPath]);
  const isPropertiesFile = (activeMeta?.format ?? activeSpec?.format) === 'properties';
  const isDirty = draftContent !== serverContent;
  const lineCount = useMemo(() => draftContent.split(/\r?\n/).length, [draftContent]);

  const validation = useMemo(() => {
    if (!draftContent) {
      return { ok: false, error: `${selectedPath} is empty` };
    }
    return validateNodeConfigContent(selectedPath, draftContent);
  }, [draftContent, selectedPath]);

  const parsedProperties = useMemo(() => {
    if (!isPropertiesFile) return null;
    return parseServerProperties(draftContent);
  }, [draftContent, isPropertiesFile]);

  const propMap = parsedProperties?.map ?? {};

  const otherProperties = useMemo(() => {
    if (!parsedProperties) return [];
    const needle = otherSearch.trim().toLowerCase();
    const seen = new Set<string>();
    const list: Array<{ key: string; value: string }> = [];
    for (const entry of parsedProperties.entries) {
      if (CORE_PROPERTY_KEYS.has(entry.key) || seen.has(entry.key)) continue;
      seen.add(entry.key);
      const latestVal = parsedProperties.map[entry.key] ?? entry.value;
      if (
        !needle ||
        entry.key.toLowerCase().includes(needle) ||
        latestVal.toLowerCase().includes(needle)
      ) {
        list.push({ key: entry.key, value: latestVal });
      }
    }
    return list;
  }, [otherSearch, parsedProperties]);

  const applyPropertyPatch = (updates: Record<string, string>) => {
    setStatusMessage(null);
    setDraftContent((prev) => updateServerPropertiesText(prev, updates));
  };

  const handleSelectFile = (path: string) => {
    if (path === selectedPath || loadingFile) return;
    if (isDirty) {
      setPendingSwitchPath(path);
      return;
    }
    void loadFileContent(path);
  };

  const handleSave = async () => {
    if (!isDirty || !validation.ok) return;
    setSaving(true);
    setStatusMessage(null);
    try {
      const res = await onSaveFile(node.id, selectedPath, draftContent);
      setServerContent(res.content);
      setDraftContent(res.content);
      const nextMeta: ServerConfigFileMeta = {
        path: res.path,
        label: res.label,
        format: res.format,
        description: res.description,
        sizeBytes: res.sizeBytes,
        lastModifiedAt: res.lastModifiedAt,
        hasBackup: res.hasBackup,
        backupUpdatedAt: res.backupUpdatedAt,
      };
      setActiveMeta(nextMeta);
      setFiles((prev) => prev.map((f) => (f.path === res.path ? nextMeta : f)));
      setStatusMessage({ type: 'success', text: res.message });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to save ${selectedPath}`,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async () => {
    setRestoring(true);
    setStatusMessage(null);
    try {
      const res = await onRestoreFile(node.id, selectedPath);
      setServerContent(res.content);
      setDraftContent(res.content);
      const nextMeta: ServerConfigFileMeta = {
        path: res.path,
        label: res.label,
        format: res.format,
        description: res.description,
        sizeBytes: res.sizeBytes,
        lastModifiedAt: res.lastModifiedAt,
        hasBackup: res.hasBackup,
        backupUpdatedAt: res.backupUpdatedAt,
      };
      setActiveMeta(nextMeta);
      setFiles((prev) => prev.map((f) => (f.path === res.path ? nextMeta : f)));
      setConfirmRestore(false);
      setStatusMessage({ type: 'success', text: res.message });
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to restore ${selectedPath}`,
      });
    } finally {
      setRestoring(false);
    }
  };

  if (!bridgeConnected) {
    return (
      <div className="space-y-6">
        {!embedded && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={onBackToServers}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Servers
            </button>
            <div>
              <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
                {node.name} — Server Config
              </h1>
              <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
                Inspect, edit, back up, and restore <span className="font-mono">server.properties</span>,{' '}
                <span className="font-mono">bukkit.yml</span>, <span className="font-mono">spigot.yml</span>,{' '}
                and Paper/Purpur configs remotely.
              </p>
            </div>
          </div>
        )}

        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-8 text-center space-y-4">
          <div className="mx-auto w-11 h-11 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500 dark:text-slate-400">
            <FileCode2 className="w-5 h-5" />
          </div>
          <div className="max-w-lg mx-auto space-y-1.5">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              vortexmc-server Required to Edit {node.name} Files
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              <span className="font-mono">server.properties</span> and Paper/Spigot/Bukkit YAML files live on the{' '}
              <span className="font-mono">{node.host}:{node.port}</span> host. Install and pair{' '}
              <span className="font-mono">vortexmc-server</span> on this server so VortexMC can read, back up, validate, and save config files safely.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {!embedded && (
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
              onClick={() => onOpenNodeBridgeSetup(node.id)}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Link2 className="w-3.5 h-3.5" />
              Setup vortexmc-server for {node.name}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header & Primary Toolbar */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          {!embedded && (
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
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
                  {node.name} — Server Config
                </h1>
                {serverSoftware && (
                  <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                    {serverSoftware}
                  </span>
                )}
              </div>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="font-mono text-slate-900 dark:text-slate-200">{selectedPath}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {formatBytes(activeMeta?.sizeBytes ?? new TextEncoder().encode(draftContent).byteLength)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{lineCount} lines</span>
              <span aria-hidden="true">·</span>
              <span>
                {activeMeta?.hasBackup && activeMeta.backupUpdatedAt
                  ? `Backup saved ${new Date(activeMeta.backupUpdatedAt).toLocaleTimeString([], {
                      hour12: false,
                      hour: '2-digit',
                      minute: '2-digit',
                    })}`
                  : activeMeta?.hasBackup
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
          {isPropertiesFile && (
            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#0D131F] border border-slate-200 dark:border-slate-800">
              {(
                [
                  { id: 'split', label: 'Split View' },
                  { id: 'form', label: 'Guided Form' },
                  { id: 'raw', label: 'Raw File' },
                ] as const
              ).map((mode) => {
                const active = viewMode === mode.id;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => setViewMode(mode.id)}
                    className={`px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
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
          )}

          <button
            type="button"
            disabled={loadingList || loadingFile || saving || restoring}
            onClick={() => void loadFileContent(selectedPath)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-[#111724] dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingFile || loadingList ? 'animate-spin' : ''}`} />
            Reload
          </button>

          {activeMeta?.hasBackup && (
            <button
              type="button"
              disabled={loadingFile || saving || restoring}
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
                setPendingSwitchPath(null);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-[#111724] dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Undo2 className="w-3.5 h-3.5" />
              Discard
            </button>
          )}

          <button
            type="button"
            disabled={!isDirty || !validation.ok || saving || restoring || loadingFile}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : `Save ${selectedPath.split('/').pop()}`}
          </button>
        </div>
      </div>

      {/* Config File Tabs */}
      {files.length > 0 && (
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-2 flex flex-wrap items-center gap-1.5">
          {files.map((file) => {
            const active = file.path === selectedPath;
            return (
              <button
                key={file.path}
                type="button"
                onClick={() => handleSelectFile(file.path)}
                className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-mono transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/40 font-medium'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800/50 border border-transparent'
                }`}
              >
                <span>{file.path}</span>
                <span className="text-[11px] tabular-nums opacity-70">
                  {formatBytes(file.sizeBytes)}
                </span>
                {active && isDirty && (
                  <span
                    className="w-1.5 h-1.5 bg-amber-500 shrink-0"
                    title="Unsaved changes"
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Unsaved Switch Confirmation */}
      {pendingSwitchPath && (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              You have unsaved edits in <span className="font-mono">{selectedPath}</span>. Discard changes and open{' '}
              <span className="font-mono">{pendingSwitchPath}</span>?
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setPendingSwitchPath(null)}
              className="px-3 py-1.5 font-medium bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              Stay Here
            </button>
            <button
              type="button"
              onClick={() => void loadFileContent(pendingSwitchPath)}
              className="px-3 py-1.5 font-medium bg-amber-600 hover:bg-amber-500 text-white cursor-pointer"
            >
              Discard &amp; Switch
            </button>
          </div>
        </div>
      )}

      {/* Restore Backup Confirmation */}
      {confirmRestore && (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              Restore the previous <span className="font-mono">.bak</span> snapshot of{' '}
              <span className="font-mono">{selectedPath}</span> on <span className="font-mono">{node.name}</span>?
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmRestore(false)}
              className="px-3 py-1.5 font-medium bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={restoring}
              onClick={() => void handleRestore()}
              className="px-3 py-1.5 font-medium bg-amber-600 hover:bg-amber-500 text-white cursor-pointer disabled:opacity-50"
            >
              {restoring ? 'Restoring...' : 'Confirm Restore'}
            </button>
          </div>
        </div>
      )}

      {/* Error / Success Messages */}
      {loadError && (
        <div className="bg-rose-50 dark:bg-rose-950/35 border border-rose-200 dark:border-rose-800/60 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-800 dark:text-rose-200">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadFileListAndInitial()}
            className="px-3 py-1.5 font-medium bg-rose-600 hover:bg-rose-500 text-white cursor-pointer whitespace-nowrap shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {statusMessage && (
        <div
          className={`px-4 py-3 border text-xs flex items-center gap-2 ${
            statusMessage.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          {statusMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {!loadingFile && draftContent && !validation.ok && (
        <div className="px-4 py-3 border border-rose-200 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/30 text-xs text-rose-800 dark:text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400" />
          <span>{validation.error}</span>
        </div>
      )}

      {/* Guidance & Restart Notice */}
      {activeSpec && !loadError && (
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 px-4 py-3 text-xs text-slate-600 dark:text-slate-400 space-y-1">
          <div className="font-medium text-slate-800 dark:text-slate-200">
            {activeSpec.description}
          </div>
          <div>{activeSpec.restartNote}</div>
          {activeSpec.quickTips.length > 0 && (
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Tip: {activeSpec.quickTips[0]}
            </div>
          )}
        </div>
      )}

      {/* Loading Skeleton */}
      {(loadingList || loadingFile) && !draftContent ? (
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-6 h-96 animate-pulse"/>
      ) : files.length === 0 && !loadingList && !loadError ? (
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-8 text-center text-xs text-slate-600 dark:text-slate-400">
          No standard server configuration files were found in <span className="font-mono">{node.name}</span>&apos;s root directory.
        </div>
      ) : isPropertiesFile ? (
        <div
          className={`grid gap-6 ${
            viewMode === 'split' ? 'grid-cols-1 xl:grid-cols-12' : 'grid-cols-1'
          }`}
        >
          {/* Guided Form for server.properties */}
          {(viewMode === 'split' || viewMode === 'form') && (
            <div className={`${viewMode === 'split' ? 'xl:col-span-6' : ''} space-y-5`}>
              {/* Identity & Access */}
              <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 space-y-4">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Identity, Network &amp; Security
                </h2>

                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Server MOTD (<span className="font-mono">motd</span>)
                    </label>
                    <input
                      type="text"
                      value={propMap['motd'] ?? ''}
                      onChange={(e) => applyPropertyPatch({ motd: e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Server Port (<span className="font-mono">server-port</span>)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={propMap['server-port'] ?? '25565'}
                        onChange={(e) => applyPropertyPatch({ 'server-port': e.target.value })}
                        className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Max Players (<span className="font-mono">max-players</span>)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={100000}
                        value={propMap['max-players'] ?? '20'}
                        onChange={(e) => applyPropertyPatch({ 'max-players': e.target.value })}
                        className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    {(
                      [
                        { key: 'online-mode', label: 'Online Mode (Mojang Auth)' },
                        { key: 'white-list', label: 'Whitelist Enabled' },
                        { key: 'enforce-whitelist', label: 'Enforce Whitelist' },
                        { key: 'enforce-secure-profile', label: 'Enforce Secure Chat' },
                      ] as const
                    ).map((toggle) => {
                      const checked = boolVal(propMap, toggle.key, toggle.key === 'online-mode');
                      return (
                        <label
                          key={toggle.key}
                          className="flex items-center justify-between gap-3 px-3 py-2 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 cursor-pointer"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                              {toggle.label}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500">{toggle.key}</div>
                          </div>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              applyPropertyPatch({
                                [toggle.key]: e.target.checked ? 'true' : 'false',
                              })
                            }
                            className="w-4 h-4 accent-emerald-600 cursor-pointer shrink-0"
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Gameplay & Rules */}
              <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 space-y-4">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Gameplay &amp; Rules
                </h2>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Gamemode
                    </label>
                    <select
                      value={propMap['gamemode'] ?? 'survival'}
                      onChange={(e) => applyPropertyPatch({ gamemode: e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    >
                      <option value="survival">survival</option>
                      <option value="creative">creative</option>
                      <option value="adventure">adventure</option>
                      <option value="spectator">spectator</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Difficulty
                    </label>
                    <select
                      value={propMap['difficulty'] ?? 'easy'}
                      onChange={(e) => applyPropertyPatch({ difficulty: e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    >
                      <option value="peaceful">peaceful</option>
                      <option value="easy">easy</option>
                      <option value="normal">normal</option>
                      <option value="hard">hard</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Spawn Protection
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={1000}
                      value={propMap['spawn-protection'] ?? '16'}
                      onChange={(e) =>
                        applyPropertyPatch({ 'spawn-protection': e.target.value })
                      }
                      className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {(
                    [
                      { key: 'pvp', label: 'Player vs Player (PvP)' },
                      { key: 'hardcore', label: 'Hardcore Mode' },
                      { key: 'force-gamemode', label: 'Force Gamemode on Join' },
                      { key: 'allow-flight', label: 'Allow Flight' },
                      { key: 'allow-nether', label: 'Allow Nether' },
                      { key: 'enable-command-block', label: 'Command Blocks' },
                    ] as const
                  ).map((toggle) => {
                    const checked = boolVal(
                      propMap,
                      toggle.key,
                      toggle.key === 'pvp' || toggle.key === 'allow-nether'
                    );
                    return (
                      <label
                        key={toggle.key}
                        className="flex items-center justify-between gap-3 px-3 py-2 bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                            {toggle.label}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500">{toggle.key}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            applyPropertyPatch({
                              [toggle.key]: e.target.checked ? 'true' : 'false',
                            })
                          }
                          className="w-4 h-4 accent-emerald-600 cursor-pointer shrink-0"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* World & Performance */}
              <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 space-y-4">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  World &amp; Simulation Distances
                </h2>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Level Name (<span className="font-mono">level-name</span>)
                    </label>
                    <input
                      type="text"
                      value={propMap['level-name'] ?? 'world'}
                      onChange={(e) => applyPropertyPatch({ 'level-name': e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Level Seed (<span className="font-mono">level-seed</span>)
                    </label>
                    <input
                      type="text"
                      value={propMap['level-seed'] ?? ''}
                      onChange={(e) => applyPropertyPatch({ 'level-seed': e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Level Type (<span className="font-mono">level-type</span>)
                    </label>
                    <input
                      type="text"
                      value={propMap['level-type'] ?? 'minecraft:normal'}
                      onChange={(e) => applyPropertyPatch({ 'level-type': e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      View Distance
                    </label>
                    <input
                      type="number"
                      min={2}
                      max={32}
                      value={propMap['view-distance'] ?? '10'}
                      onChange={(e) => applyPropertyPatch({ 'view-distance': e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Simulation Distance
                    </label>
                    <input
                      type="number"
                      min={2}
                      max={32}
                      value={propMap['simulation-distance'] ?? '10'}
                      onChange={(e) =>
                        applyPropertyPatch({ 'simulation-distance': e.target.value })
                      }
                      className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Compression Threshold
                    </label>
                    <input
                      type="number"
                      min={-1}
                      max={65536}
                      value={propMap['network-compression-threshold'] ?? '256'}
                      onChange={(e) =>
                        applyPropertyPatch({ 'network-compression-threshold': e.target.value })
                      }
                      className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>
              </div>

              {/* Searchable Remaining Properties */}
              <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    All Other Properties ({otherProperties.length})
                  </h2>
                  <div className="relative w-56">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={otherSearch}
                      onChange={(e) => setOtherSearch(e.target.value)}
                      placeholder="Filter keys..."
                      className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                </div>

                <div className="max-h-64 overflow-y-auto divide-y divide-slate-200/70 dark:divide-slate-800/70 border border-slate-200 dark:border-slate-800">
                  {otherProperties.length === 0 ? (
                    <div className="px-3 py-4 text-xs text-slate-500 text-center">
                      No matching properties found.
                    </div>
                  ) : (
                    otherProperties.map((entry) => (
                      <div
                        key={entry.key}
                        className="px-3 py-2 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 bg-white dark:bg-[#111724]"
                      >
                        <span className="text-xs font-mono text-slate-700 dark:text-slate-300 truncate sm:w-52 shrink-0">
                          {entry.key}
                        </span>
                        <input
                          type="text"
                          aria-label={entry.key}
                          value={entry.value}
                          onChange={(e) => applyPropertyPatch({ [entry.key]: e.target.value })}
                          className="flex-1 min-w-[140px] px-2.5 py-1 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                        />
                      </div>
                    ))
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    type="text"
                    placeholder="property-key"
                    value={newPropKey}
                    onChange={(e) => setNewPropKey(e.target.value)}
                    className="w-44 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                  />
                  <input
                    type="text"
                    placeholder="value"
                    value={newPropValue}
                    onChange={(e) => setNewPropValue(e.target.value)}
                    className="flex-1 min-w-[140px] px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
                  />
                  <button
                    type="button"
                    disabled={!newPropKey.trim() || /\s/.test(newPropKey.trim())}
                    onClick={() => {
                      const cleanKey = newPropKey.trim();
                      if (!cleanKey || /\s/.test(cleanKey)) return;
                      applyPropertyPatch({ [cleanKey]: newPropValue });
                      setNewPropKey('');
                      setNewPropValue('');
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Set Key
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Raw server.properties Text Editor */}
          {(viewMode === 'split' || viewMode === 'raw') && (
            <div className={`${viewMode === 'split' ? 'xl:col-span-6' : ''}`}>
              <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden flex flex-col h-full">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                    server.properties
                  </span>
                  <span className="text-slate-500 font-mono tabular-nums">
                    {lineCount} lines · UTF-8
                  </span>
                </div>
                <textarea
                  value={draftContent}
                  onChange={(e) => {
                    setStatusMessage(null);
                    setDraftContent(e.target.value);
                  }}
                  spellCheck={false}
                  aria-label="Raw server.properties editor"
                  className="w-full min-h-[620px] flex-1 p-4 font-mono text-xs leading-relaxed bg-slate-50 dark:bg-[#080C14] text-slate-900 dark:text-slate-100 focus:outline-none resize-y"
                />
              </div>
            </div>
          )}
        </div>
      ) : (
        /* YAML Config Editor (bukkit.yml, spigot.yml, config/paper-global.yml, purpur.yml, etc.) */
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden flex flex-col">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <FileCode2 className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
              <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                {selectedPath}
              </span>
            </div>
            <span className="text-slate-500 font-mono tabular-nums">
              {lineCount} lines · YAML · Spaces only
            </span>
          </div>
          <textarea
            value={draftContent}
            onChange={(e) => {
              setStatusMessage(null);
              setDraftContent(e.target.value);
            }}
            spellCheck={false}
            aria-label={`Raw YAML editor for ${selectedPath}`}
            className="w-full min-h-[580px] p-4 font-mono text-xs leading-relaxed bg-slate-50 dark:bg-[#080C14] text-slate-900 dark:text-slate-100 focus:outline-none resize-y"
          />
        </div>
      )}
    </div>
  );
}

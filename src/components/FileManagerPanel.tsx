import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, FormEvent, KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Download,
  File,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  Link2,
  Lock,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ServerFileEntry,
  ServerFileListResponse,
  ServerFileReadResponse,
  ServerFileSaveResponse,
} from '../types/velocity';

interface FileManagerPanelProps {
  baseApiPath: string;
  authToken: string | null;
  onUnauthorized: () => void;
  connected: boolean;
  serverLabel: string;
  pluginName: 'vortexmc-proxy' | 'vortexmc-server';
  onOpenPluginSetup: () => void;
}

const MAX_EDIT_BYTES = 1024 * 1024;
const MAX_TRANSFER_BYTES = 8 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
  'jar',
  'zip',
  'gz',
  'tar',
  'tgz',
  '7z',
  'rar',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'bmp',
  'pdf',
  'mca',
  'mcr',
  'dat',
  'dat_old',
  'nbt',
  'db',
  'sqlite',
  'sqlite3',
  'so',
  'dll',
  'exe',
  'class',
  'woff',
  'woff2',
  'ttf',
  'ogg',
  'mp3',
  'wav',
]);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatModifiedTime(ms: number): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function isProtectedConfigPath(relPath: string, pluginName: 'vortexmc-proxy' | 'vortexmc-server'): boolean {
  const lower = relPath.toLowerCase();
  if (pluginName === 'vortexmc-proxy') {
    return lower === 'plugins/vortexmc-proxy/config.properties';
  }
  return lower === 'plugins/vortexmc-server/config.yml';
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(binary);
}

function joinPath(dir: string, name: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, '');
  const cleanName = name.replace(/^\/+|\/+$/g, '');
  return cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
}

function validateClientName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'Enter a name.';
  if (name.length > 255) return 'Name must be 255 characters or fewer.';
  if (name === '.' || name === '..' || /[\\/:]/.test(name)) {
    return 'Name cannot contain slashes, colons, or be "." / "..".';
  }
  return null;
}

function isTextEditableHint(name: string): boolean {
  const ext = getFileExtension(name);
  return !BINARY_EXTENSIONS.has(ext);
}

function isWorldOrPluginPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.startsWith('world') ||
    lower.includes('/region/') ||
    lower.startsWith('plugins/')
  );
}

export function FileManagerPanel({
  baseApiPath,
  authToken,
  onUnauthorized,
  connected,
  serverLabel,
  pluginName,
  onOpenPluginSetup,
}: FileManagerPanelProps) {
  const [currentPath, setCurrentPath] = useState('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<ServerFileEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');

  // Editor state
  const [editingFile, setEditingFile] = useState<ServerFileReadResponse | null>(null);
  const [draftContent, setDraftContent] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [savingFile, setSavingFile] = useState(false);

  // Action states
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );
  const [createMode, setCreateMode] = useState<'file' | 'folder' | null>(null);
  const [createName, setCreateName] = useState('');
  const [creating, setCreating] = useState(false);

  const [renameTarget, setRenameTarget] = useState<ServerFileEntry | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<ServerFileEntry | null>(null);
  const [deleteRecursive, setDeleteRecursive] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isDirty = editingFile !== null && draftContent !== editingFile.content;

  const requestHeaders = useMemo(
    () => ({
      'X-Requested-With': 'VortexMC',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    }),
    [authToken]
  );

  const fetchJson = useCallback(
    async <T,>(url: string, init?: RequestInit): Promise<T> => {
      const res = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...requestHeaders,
          ...(init?.headers || {}),
        },
      });
      if (res.status === 401) {
        onUnauthorized();
        throw new Error('Session expired. Please sign in again.');
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
      }
      return data as T;
    },
    [onUnauthorized, requestHeaders]
  );

  const loadDirectory = useCallback(
    async (targetPath: string, clearBanner = false) => {
      if (!connected) return;
      setLoadingList(true);
      if (clearBanner) setFeedback(null);
      try {
        const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
        const data = await fetchJson<ServerFileListResponse>(`${baseApiPath}${qs}`);
        setCurrentPath(data.path);
        setParentPath(data.parent);
        setEntries(data.entries);
        setTruncated(Boolean(data.truncated));
      } catch (err) {
        setFeedback({
          type: 'error',
          text: err instanceof Error ? err.message : 'Unable to list files',
        });
      } finally {
        setLoadingList(false);
      }
    },
    [baseApiPath, connected, fetchJson]
  );

  useEffect(() => {
    if (connected) {
      setEditingFile(null);
      setDraftContent('');
      setFilterQuery('');
      loadDirectory('', true);
    } else {
      setEntries([]);
      setEditingFile(null);
      setDraftContent('');
    }
  }, [baseApiPath, connected, loadDirectory]);

  const handleOpenEntry = async (entry: ServerFileEntry) => {
    setFeedback(null);
    if (entry.type === 'directory') {
      if (entry.isSymlink) {
        setFeedback({ type: 'error', text: 'Symbolic link folders cannot be browsed.' });
        return;
      }
      setFilterQuery('');
      await loadDirectory(entry.path);
      return;
    }

    if (isProtectedConfigPath(entry.path, pluginName)) {
      setFeedback({
        type: 'error',
        text: `${entry.path} is protected because it contains the ${pluginName} authentication token.`,
      });
      return;
    }

    if (entry.size > MAX_EDIT_BYTES) {
      setFeedback({
        type: 'error',
        text: `${entry.name} (${formatBytes(entry.size)}) exceeds the 1 MB in-browser editor limit. Use Download instead.`,
      });
      return;
    }

    if (!isTextEditableHint(entry.name)) {
      setFeedback({
        type: 'error',
        text: `${entry.name} looks like a binary file. Use Download to retrieve it.`,
      });
      return;
    }

    setLoadingFile(true);
    try {
      const data = await fetchJson<ServerFileReadResponse>(
        `${baseApiPath}/content?path=${encodeURIComponent(entry.path)}`
      );
      if (data.isBinary) {
        setFeedback({
          type: 'error',
          text: `${entry.name} contains binary data and cannot be edited in the browser. Use Download instead.`,
        });
        return;
      }
      setEditingFile(data);
      setDraftContent(data.content);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : `Unable to open ${entry.name}`,
      });
    } finally {
      setLoadingFile(false);
    }
  };

  const handleSaveFile = useCallback(async () => {
    if (!editingFile || savingFile) return;
    const byteLength = new TextEncoder().encode(draftContent).length;
    if (byteLength > MAX_EDIT_BYTES) {
      setFeedback({
        type: 'error',
        text: `File exceeds 1 MB editor limit (${formatBytes(byteLength)}).`,
      });
      return;
    }
    setSavingFile(true);
    setFeedback(null);
    try {
      const res = await fetchJson<ServerFileSaveResponse>(`${baseApiPath}/content`, {
        method: 'PUT',
        body: JSON.stringify({ path: editingFile.path, content: draftContent }),
      });
      setEditingFile({
        ...editingFile,
        content: draftContent,
        size: res.size,
        modifiedAt: res.modifiedAt,
      });
      setFeedback({ type: 'success', text: res.message || `Saved ${editingFile.path}.` });
      loadDirectory(currentPath);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save file',
      });
    } finally {
      setSavingFile(false);
    }
  }, [baseApiPath, currentPath, draftContent, editingFile, fetchJson, loadDirectory, savingFile]);

  const handleEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      handleSaveFile();
    }
  };

  const handleDownload = async (relPath: string, fileName: string) => {
    if (isProtectedConfigPath(relPath, pluginName)) {
      setFeedback({
        type: 'error',
        text: `${relPath} is protected and cannot be downloaded.`,
      });
      return;
    }
    setDownloadingPath(relPath);
    setFeedback(null);
    try {
      const res = await fetch(
        `${baseApiPath}/download?path=${encodeURIComponent(relPath)}`,
        {
          credentials: 'same-origin',
          headers: requestHeaders,
        }
      );
      if (res.status === 401) {
        onUnauthorized();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error((errData as { error?: string }).error || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to download ${fileName}`,
      });
    } finally {
      setDownloadingPath(null);
    }
  };

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setFeedback(null);
    let uploadedCount = 0;
    try {
      for (const file of Array.from(files)) {
        const validationErr = validateClientName(file.name);
        if (validationErr) {
          throw new Error(`Invalid file name "${file.name}": ${validationErr}`);
        }
        if (file.size > MAX_TRANSFER_BYTES) {
          throw new Error(
            `"${file.name}" (${formatBytes(file.size)}) exceeds the 8 MB upload limit.`
          );
        }
        const buf = await file.arrayBuffer();
        const contentBase64 = arrayBufferToBase64(buf);
        await fetchJson(`${baseApiPath}/upload`, {
          method: 'POST',
          body: JSON.stringify({
            dir: currentPath,
            name: file.name,
            contentBase64,
          }),
        });
        uploadedCount += 1;
      }
      setFeedback({
        type: 'success',
        text: `Uploaded ${uploadedCount} ${uploadedCount === 1 ? 'file' : 'files'} to ${
          currentPath ? `/${currentPath}` : 'server root'
        }.`,
      });
      await loadDirectory(currentPath);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Upload failed',
      });
      if (uploadedCount > 0) await loadDirectory(currentPath);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (!connected || uploading) return;
    await handleUploadFiles(e.dataTransfer.files);
  };

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!createMode) return;
    const err = validateClientName(createName);
    if (err) {
      setFeedback({ type: 'error', text: err });
      return;
    }
    const cleanName = createName.trim();
    const targetPath = joinPath(currentPath, cleanName);
    setCreating(true);
    setFeedback(null);
    try {
      if (createMode === 'folder') {
        await fetchJson(`${baseApiPath}/mkdir`, {
          method: 'POST',
          body: JSON.stringify({ path: targetPath }),
        });
        setFeedback({ type: 'success', text: `Created folder ${cleanName}.` });
        setCreateMode(null);
        setCreateName('');
        await loadDirectory(currentPath);
      } else {
        await fetchJson(`${baseApiPath}/content`, {
          method: 'PUT',
          body: JSON.stringify({ path: targetPath, content: '' }),
        });
        setCreateMode(null);
        setCreateName('');
        setEditingFile({
          path: targetPath,
          name: cleanName,
          size: 0,
          modifiedAt: Date.now(),
          isBinary: false,
          content: '',
        });
        setDraftContent('');
        await loadDirectory(currentPath);
      }
    } catch (submitErr) {
      setFeedback({
        type: 'error',
        text: submitErr instanceof Error ? submitErr.message : 'Failed to create item',
      });
    } finally {
      setCreating(false);
    }
  };

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!renameTarget) return;
    const err = validateClientName(renameValue);
    if (err) {
      setFeedback({ type: 'error', text: err });
      return;
    }
    const newName = renameValue.trim();
    const parent = renameTarget.path.includes('/')
      ? renameTarget.path.slice(0, renameTarget.path.lastIndexOf('/'))
      : '';
    const toPath = joinPath(parent, newName);
    setRenaming(true);
    setFeedback(null);
    try {
      await fetchJson(`${baseApiPath}/rename`, {
        method: 'POST',
        body: JSON.stringify({ from: renameTarget.path, to: toPath }),
      });
      setFeedback({ type: 'success', text: `Renamed ${renameTarget.name} to ${newName}.` });
      setRenameTarget(null);
      setRenameValue('');
      await loadDirectory(currentPath);
    } catch (renameErr) {
      setFeedback({
        type: 'error',
        text: renameErr instanceof Error ? renameErr.message : 'Failed to rename item',
      });
    } finally {
      setRenaming(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setFeedback(null);
    try {
      await fetchJson(baseApiPath, {
        method: 'DELETE',
        body: JSON.stringify({
          path: deleteTarget.path,
          recursive: deleteTarget.type === 'directory' && deleteRecursive,
        }),
      });
      setFeedback({ type: 'success', text: `Deleted ${deleteTarget.name}.` });
      if (editingFile?.path === deleteTarget.path) {
        setEditingFile(null);
        setDraftContent('');
      }
      setDeleteTarget(null);
      setDeleteRecursive(false);
      await loadDirectory(currentPath);
    } catch (delErr) {
      setFeedback({
        type: 'error',
        text: delErr instanceof Error ? delErr.message : 'Failed to delete item',
      });
    } finally {
      setDeleting(false);
    }
  };

  const breadcrumbs = useMemo(() => {
    if (!currentPath) return [];
    const parts = currentPath.split('/');
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join('/'),
    }));
  }, [currentPath]);

  const filteredEntries = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => e.name.toLowerCase().includes(q));
  }, [entries, filterQuery]);

  if (!connected) {
    return (
      <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 p-8 text-center space-y-4">
        <div className="mx-auto w-11 h-11 bg-slate-100 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500 dark:text-slate-400">
          <FolderOpen className="w-5 h-5" />
        </div>
        <div className="max-w-md mx-auto space-y-1.5">
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {pluginName} Required for File Manager
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Connect <span className="font-mono">{pluginName}</span> on {serverLabel} to browse folders, edit text files, upload or download files, and manage directories inside the server root.
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenPluginSetup}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Link2 className="w-3.5 h-3.5" />
          Configure {pluginName}
        </button>
      </div>
    );
  }

  if (editingFile) {
    const lineCount = draftContent.length === 0 ? 0 : draftContent.split('\n').length;
    const byteCount = new TextEncoder().encode(draftContent).length;

    return (
      <div className="space-y-4">
        <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                setEditingFile(null);
                setDraftContent('');
                setFeedback(null);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Files
            </button>
            <FileCode2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="text-xs font-mono text-slate-900 dark:text-slate-100 truncate">
              /{editingFile.path}
            </span>
            {isDirty && (
              <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400 whitespace-nowrap shrink-0">
                Unsaved
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[11px] font-mono tabular-nums text-slate-500 hidden sm:inline">
              {lineCount} lines · {formatBytes(byteCount)}
            </span>
            <button
              type="button"
              disabled={downloadingPath === editingFile.path}
              onClick={() => handleDownload(editingFile.path, editingFile.name)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Download
            </button>
            <button
              type="button"
              disabled={savingFile || !isDirty}
              onClick={handleSaveFile}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white transition-colors cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              {savingFile ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>

        {isWorldOrPluginPath(editingFile.path) && (
          <div className="px-4 py-2.5 bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/60 flex items-center gap-2 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>
              Editing files inside active world or plugin directories may require a reload or restart to take effect.
            </span>
          </div>
        )}

        {feedback && (
          <div
            className={`px-4 py-2.5 border text-xs flex items-center justify-between gap-2 ${
              feedback.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
                : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
            }`}
          >
            <span>{feedback.text}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              aria-label="Dismiss message"
              className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="bg-white dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800/90">
          <textarea
            value={draftContent}
            onChange={(e) => setDraftContent(e.target.value)}
            onKeyDown={handleEditorKeyDown}
            spellCheck={false}
            aria-label={`Edit ${editingFile.name}`}
            className="w-full h-[520px] p-4 bg-transparent text-xs font-mono leading-relaxed text-slate-900 dark:text-slate-100 focus:outline-none resize-y"
          />
        </div>
      </div>
    );
  }

  return (
    <div
      className="space-y-4"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {/* Breadcrumbs & Action Toolbar */}
      <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 min-w-0 text-xs font-mono">
          <button
            type="button"
            onClick={() => {
              setFilterQuery('');
              loadDirectory('');
            }}
            className={`px-2 py-1 transition-colors cursor-pointer ${
              !currentPath
                ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            /
          </button>
          {breadcrumbs.map((crumb, idx) => (
            <div key={crumb.path} className="inline-flex items-center gap-1 min-w-0">
              <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <button
                type="button"
                onClick={() => {
                  setFilterQuery('');
                  loadDirectory(crumb.path);
                }}
                className={`px-2 py-1 truncate max-w-[180px] transition-colors cursor-pointer ${
                  idx === breadcrumbs.length - 1
                    ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {crumb.label}
              </button>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setCreateMode('file');
              setCreateName('');
              setRenameTarget(null);
              setDeleteTarget(null);
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
          >
            <FilePlus2 className="w-3.5 h-3.5" />
            New File
          </button>
          <button
            type="button"
            onClick={() => {
              setCreateMode('folder');
              setCreateName('');
              setRenameTarget(null);
              setDeleteTarget(null);
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            New Folder
          </button>
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white transition-colors cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            {uploading ? 'Uploading...' : 'Upload'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => handleUploadFiles(e.target.files)}
          />
          <button
            type="button"
            disabled={loadingList}
            onClick={() => loadDirectory(currentPath)}
            aria-label="Refresh directory"
            className="p-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Inline Feedback */}
      {feedback && (
        <div
          className={`px-4 py-2.5 border text-xs flex items-center justify-between gap-2 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss message"
            className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Inline New File / Folder Form */}
      {createMode && (
        <form
          onSubmit={handleCreateSubmit}
          className="bg-white dark:bg-[#111724] border border-emerald-500/40 px-4 py-3 flex flex-wrap items-center gap-2.5"
        >
          <span className="text-xs font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
            {createMode === 'folder' ? 'New folder name:' : 'New file name:'}
          </span>
          <input
            type="text"
            autoFocus
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
            placeholder={createMode === 'folder' ? 'e.g. backups' : 'e.g. notes.txt'}
            className="flex-1 min-w-[200px] px-3 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={creating}
            className="px-3 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white cursor-pointer"
          >
            {creating ? 'Creating...' : 'Create'}
          </button>
          <button
            type="button"
            onClick={() => {
              setCreateMode(null);
              setCreateName('');
            }}
            className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Inline Rename Form */}
      {renameTarget && (
        <form
          onSubmit={handleRenameSubmit}
          className="bg-white dark:bg-[#111724] border border-amber-500/40 px-4 py-3 flex flex-wrap items-center gap-2.5"
        >
          <span className="text-xs font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
            Rename <span className="font-mono">{renameTarget.name}</span> to:
          </span>
          <input
            type="text"
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            className="flex-1 min-w-[200px] px-3 py-1.5 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={renaming}
            className="px-3 py-1.5 text-xs font-medium bg-amber-600 hover:bg-amber-500 disabled:opacity-60 text-white cursor-pointer"
          >
            {renaming ? 'Renaming...' : 'Rename'}
          </button>
          <button
            type="button"
            onClick={() => {
              setRenameTarget(null);
              setRenameValue('');
            }}
            className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Inline Delete Confirmation */}
      {deleteTarget && (
        <div className="p-4 bg-rose-50 dark:bg-rose-950/25 border border-rose-200 dark:border-rose-800/60 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1.5 text-xs text-rose-900 dark:text-rose-200">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <span>
                Delete {deleteTarget.type === 'directory' ? 'folder' : 'file'}{' '}
                <span className="font-mono font-semibold">{deleteTarget.path}</span>? This cannot be undone.
              </span>
            </div>
            {deleteTarget.type === 'directory' && (
              <label className="inline-flex items-center gap-2 pl-6 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={deleteRecursive}
                  onChange={(e) => setDeleteRecursive(e.target.checked)}
                  className="accent-rose-600"
                />
                <span>Delete all files and subfolders inside (up to 1,000 items)</span>
              </label>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={deleting}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteRecursive(false);
              }}
              className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={handleConfirmDelete}
              className="px-3 py-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white cursor-pointer"
            >
              {deleting ? 'Deleting...' : 'Confirm Delete'}
            </button>
          </div>
        </div>
      )}

      {/* File Table */}
      <div
        className={`bg-white dark:bg-[#111724] border transition-colors ${
          isDragging
            ? 'border-emerald-500 ring-1 ring-emerald-500/40'
            : 'border-slate-200 dark:border-slate-800/90'
        }`}
      >
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[180px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Filter current folder..."
              className="w-full pl-8 pr-3 py-1 text-xs bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
            />
          </div>
          <div className="text-[11px] font-mono tabular-nums text-slate-500">
            {filteredEntries.length} {filteredEntries.length === 1 ? 'item' : 'items'}
            {truncated ? ' · truncated at 500' : ''}
            {loadingFile ? ' · opening file...' : ''}
            {' · '}drop files to upload (max 8 MB)
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800/80 text-[11px] font-medium uppercase tracking-wider text-slate-500">
                <th className="py-2.5 px-4">Name</th>
                <th className="py-2.5 px-4 w-28 text-right">Size</th>
                <th className="py-2.5 px-4 w-44 hidden md:table-cell">Modified</th>
                <th className="py-2.5 px-4 w-36 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 text-xs">
              {parentPath !== null && (
                <tr
                  onClick={() => {
                    setFilterQuery('');
                    loadDirectory(parentPath);
                  }}
                  className="hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer transition-colors"
                >
                  <td className="py-2.5 px-4 font-mono text-slate-600 dark:text-slate-400" colSpan={4}>
                    <div className="inline-flex items-center gap-2">
                      <Folder className="w-4 h-4 text-slate-400 shrink-0" />
                      <span>..</span>
                    </div>
                  </td>
                </tr>
              )}

              {loadingList && entries.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-10 text-center text-slate-500">
                    Loading directory...
                  </td>
                </tr>
              ) : filteredEntries.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-10 text-center text-slate-500">
                    {filterQuery.trim()
                      ? 'No files or folders match your filter.'
                      : 'This directory is empty.'}
                  </td>
                </tr>
              ) : (
                filteredEntries.map((entry) => {
                  const isProtectedCfg = isProtectedConfigPath(entry.path, pluginName);
                  return (
                    <tr
                      key={entry.path}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-2.5 px-4 max-w-[360px]">
                        <button
                          type="button"
                          onClick={() => handleOpenEntry(entry)}
                          className="inline-flex items-center gap-2.5 text-left min-w-0 max-w-full hover:text-emerald-700 dark:hover:text-emerald-300 cursor-pointer"
                        >
                          {entry.type === 'directory' ? (
                            <Folder className="w-4 h-4 text-amber-500 dark:text-amber-400 shrink-0" />
                          ) : (
                            <File className="w-4 h-4 text-slate-400 shrink-0" />
                          )}
                          <span className="font-mono text-slate-900 dark:text-slate-100 truncate">
                            {entry.name}
                          </span>
                          {(entry.protected || isProtectedCfg) && (
                            <Lock
                              className="w-3 h-3 text-slate-400 shrink-0"
                              aria-label="Protected item"
                            />
                          )}
                        </button>
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                        {entry.type === 'directory' ? '—' : formatBytes(entry.size)}
                      </td>
                      <td className="py-2.5 px-4 hidden md:table-cell font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatModifiedTime(entry.modifiedAt)}
                      </td>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center justify-end gap-1">
                          {entry.type === 'file' && !isProtectedCfg && (
                            <button
                              type="button"
                              disabled={downloadingPath === entry.path}
                              onClick={() => handleDownload(entry.path, entry.name)}
                              aria-label={`Download ${entry.name}`}
                              title="Download"
                              className="p-1.5 text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {!entry.protected && !isProtectedCfg && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setRenameTarget(entry);
                                  setRenameValue(entry.name);
                                  setCreateMode(null);
                                  setDeleteTarget(null);
                                }}
                                aria-label={`Rename ${entry.name}`}
                                title="Rename"
                                className="p-1.5 text-slate-500 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setDeleteTarget(entry);
                                  setDeleteRecursive(false);
                                  setCreateMode(null);
                                  setRenameTarget(null);
                                }}
                                aria-label={`Delete ${entry.name}`}
                                title="Delete"
                                className="p-1.5 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

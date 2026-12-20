import { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Link2, Search, Server, ShieldCheck, Trash2 } from 'lucide-react';
import type {
  BackendServer,
  ConsoleLogEntry,
  ConsoleLogLevel,
  LogHistoryQueryResponse,
  ProxyStatus,
} from '../types/velocity';

interface TerminalPanelProps {
  logs: ConsoleLogEntry[];
  nodeLogs: Record<string, ConsoleLogEntry[]>;
  backends: BackendServer[];
  status: ProxyStatus;
  proxyName: string;
  bridgeConnected: boolean;
  onRunCommand: (command: string) => Promise<unknown>;
  onClearLogs: () => Promise<unknown>;
  onRunNodeCommand: (nodeId: string, command: string) => Promise<unknown>;
  onClearNodeLogs: (nodeId: string) => Promise<unknown>;
  onOpenNodePairing: (nodeId: string) => void;
  onLoadOlderLogs?: (targetId: string, beforeTs?: number) => Promise<LogHistoryQueryResponse>;
}

const LOCAL_QUICK_COMMANDS = [
  'help',
  'glist',
  'ping',
  'velocity info',
  'velocity plugins',
  'clear',
];

const BRIDGE_QUICK_COMMANDS = [
  'velocity info',
  'velocity plugins',
  'velocity reload',
  'glist',
  'ping',
  'clear',
];

const NODE_QUICK_COMMANDS = [
  'list',
  'tps',
  'version',
  'whitelist list',
  'save-all',
  'clear',
];

export function TerminalPanel({
  logs,
  nodeLogs,
  backends,
  status,
  proxyName,
  bridgeConnected,
  onRunCommand,
  onClearLogs,
  onRunNodeCommand,
  onClearNodeLogs,
  onOpenNodePairing,
  onLoadOlderLogs,
}: TerminalPanelProps) {
  const [selectedTargetId, setSelectedTargetId] = useState<string>('proxy');
  const [commandInput, setCommandInput] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [levelFilter, setLevelFilter] = useState<'ALL' | ConsoleLogLevel>('ALL');
  const [search, setSearch] = useState('');
  const [followOutput, setFollowOutput] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [olderLogsByTarget, setOlderLogsByTarget] = useState<Record<string, ConsoleLogEntry[]>>({});
  const [hasMoreByTarget, setHasMoreByTarget] = useState<Record<string, boolean>>({});
  const [loadingOlder, setLoadingOlder] = useState(false);

  const logViewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (selectedTargetId !== 'proxy' && !backends.some((b) => b.id === selectedTargetId)) {
      setSelectedTargetId('proxy');
    }
  }, [backends, selectedTargetId]);

  const selectedBackend = useMemo(
    () => (selectedTargetId === 'proxy' ? null : backends.find((b) => b.id === selectedTargetId) ?? null),
    [backends, selectedTargetId]
  );

  const isProxyTarget = selectedBackend === null;
  const activeStorageTargetId = selectedBackend ? selectedBackend.id : '__proxy__';
  const activeNodeConnected = Boolean(selectedBackend?.nodeBridge?.connected);
  const liveLogs = useMemo(
    () => (selectedBackend ? nodeLogs[selectedBackend.id] ?? [] : logs),
    [selectedBackend, nodeLogs, logs]
  );

  const activeLogs = useMemo(() => {
    const older = olderLogsByTarget[activeStorageTargetId];
    if (!older || older.length === 0) return liveLogs;
    const seen = new Set<string>();
    const merged: ConsoleLogEntry[] = [];
    for (const entry of older) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        merged.push(entry);
      }
    }
    for (const entry of liveLogs) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        merged.push(entry);
      }
    }
    merged.sort((a, b) => a.timestamp - b.timestamp);
    return merged;
  }, [activeStorageTargetId, liveLogs, olderLogsByTarget]);

  const canLoadOlder =
    Boolean(onLoadOlderLogs) &&
    hasMoreByTarget[activeStorageTargetId] !== false;

  const handleLoadOlderLogs = async () => {
    if (!onLoadOlderLogs || loadingOlder) return;
    setLoadingOlder(true);
    setFollowOutput(false);
    const viewport = logViewportRef.current;
    const prevScrollHeight = viewport?.scrollHeight ?? 0;
    const prevScrollTop = viewport?.scrollTop ?? 0;
    try {
      const oldestTimestamp = activeLogs.length > 0 ? activeLogs[0].timestamp : undefined;
      const res = await onLoadOlderLogs(activeStorageTargetId, oldestTimestamp);
      setHasMoreByTarget((prev) => ({ ...prev, [activeStorageTargetId]: res.hasMore }));
      if (res.entries.length > 0) {
        setOlderLogsByTarget((prev) => {
          const existing = prev[activeStorageTargetId] ?? [];
          const seen = new Set(existing.map((e) => e.id));
          const combined = [...res.entries.filter((e) => !seen.has(e.id)), ...existing];
          combined.sort((a, b) => a.timestamp - b.timestamp);
          return { ...prev, [activeStorageTargetId]: combined };
        });
        requestAnimationFrame(() => {
          if (viewport) {
            viewport.scrollTop = viewport.scrollHeight - prevScrollHeight + prevScrollTop;
          }
        });
      }
    } finally {
      setLoadingOlder(false);
    }
  };

  const quickCommands = isProxyTarget
    ? bridgeConnected
      ? BRIDGE_QUICK_COMMANDS
      : LOCAL_QUICK_COMMANDS
    : NODE_QUICK_COMMANDS;

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeLogs.filter((entry) => {
      if (levelFilter !== 'ALL' && entry.level !== levelFilter) return false;
      if (!q) return true;
      return (
        entry.message.toLowerCase().includes(q) ||
        entry.source.toLowerCase().includes(q) ||
        entry.level.toLowerCase().includes(q)
      );
    });
  }, [activeLogs, levelFilter, search]);

  useEffect(() => {
    if (!followOutput || !logViewportRef.current) return;
    logViewportRef.current.scrollTop = logViewportRef.current.scrollHeight;
  }, [filteredLogs, followOutput, selectedTargetId]);

  const execute = async (cmdText: string) => {
    const trimmed = cmdText.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      if (selectedBackend) {
        await onRunNodeCommand(selectedBackend.id, trimmed);
      } else {
        await onRunCommand(trimmed);
      }
      setHistory((prev) => [trimmed, ...prev.filter((c) => c !== trimmed)].slice(0, 40));
      setHistoryIdx(-1);
      setCommandInput('');
    } finally {
      setSubmitting(false);
      inputRef.current?.focus();
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    execute(commandInput);
  };

  const handleClear = async () => {
    if (selectedBackend) {
      await onClearNodeLogs(selectedBackend.id);
    } else {
      await onClearLogs();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (history.length === 0) return;
      const nextIdx = Math.min(historyIdx + 1, history.length - 1);
      setHistoryIdx(nextIdx);
      setCommandInput(history[nextIdx]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdx <= 0) {
        setHistoryIdx(-1);
        setCommandInput('');
      } else {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setCommandInput(history[nextIdx]);
      }
    }
  };

  const formatTimestamp = (ts: number) =>
    new Date(ts).toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

  const levelColor = (level: ConsoleLogLevel) => {
    switch (level) {
      case 'WARN':
        return 'text-amber-600 dark:text-amber-400';
      case 'ERROR':
        return 'text-rose-600 dark:text-rose-400';
      case 'CMD':
        return 'text-emerald-600 dark:text-emerald-400';
      default:
        return 'text-sky-600 dark:text-sky-400';
    }
  };

  const targetOnlineLabel = isProxyTarget
    ? status
    : activeNodeConnected
    ? 'Bridge Online'
    : 'Bridge Offline';

  const canSendNodeCommand = isProxyTarget || activeNodeConnected;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
            {selectedBackend ? `${selectedBackend.name} Server Console` : 'Velocity Server Console'}
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            {selectedBackend ? (
              activeNodeConnected ? (
                <>
                  Streaming live logs from{' '}
                  <span className="font-mono text-slate-800 dark:text-slate-300">
                    {selectedBackend.host}:{selectedBackend.port}
                  </span>
                  {selectedBackend.nodeBridge?.serverSoftware
                    ? ` (${selectedBackend.nodeBridge.serverSoftware})`
                    : ''}
                  {' '}— run any server console command.
                </>
              ) : (
                <>
                  vortexmc-server is offline for{' '}
                  <span className="font-mono text-slate-800 dark:text-slate-300">
                    {selectedBackend.name}
                  </span>{' '}
                  ({selectedBackend.host}:{selectedBackend.port}). Pair vortexmc-server to stream live logs and run commands.
                </>
              )
            ) : (
              <>
                {bridgeConnected ? 'Connected directly to ' : 'Local diagnostics for '}
                <span className="font-mono text-slate-800 dark:text-slate-300">{proxyName}</span>
                {bridgeConnected
                  ? ' via vortexmc-proxy — run any Velocity command.'
                  : ' (open your Velocity server in Servers to pair vortexmc-proxy and execute live Velocity console commands).'}
              </>
            )}
          </p>
        </div>

        <div className="flex items-center gap-3 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
          <span>
            {isProxyTarget ? 'State: ' : 'Node: '}
            <span
              className={
                (isProxyTarget ? status === 'online' : activeNodeConnected)
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : isProxyTarget && (status === 'pending' || status === 'paused')
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-rose-600 dark:text-rose-400'
              }
            >
              {targetOnlineLabel}
            </span>
          </span>
          <span>·</span>
          <span>{activeLogs.length} lines</span>
        </div>
      </div>

      {/* Server Selector Bar */}
      <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 p-2 flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Console target server selector"
          className="flex items-center gap-1.5 overflow-x-auto max-w-full"
        >
          <button
            type="button"
            role="tab"
            aria-selected={isProxyTarget}
            onClick={() => setSelectedTargetId('proxy')}
            className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              isProxyTarget
                ? 'bg-emerald-600 text-white'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>{proxyName} (Proxy)</span>
            <span
              className={`text-[11px] font-mono ${
                isProxyTarget
                  ? 'text-emerald-100'
                  : bridgeConnected
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-500'
              }`}
            >
              · {bridgeConnected ? 'Live' : 'Local'}
            </span>
          </button>

          {backends.map((node) => {
            const selected = selectedTargetId === node.id;
            const nodeConnected = Boolean(node.nodeBridge?.connected);
            return (
              <button
                key={node.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setSelectedTargetId(node.id)}
                className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  selected
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
                }`}
              >
                <Server className="w-3.5 h-3.5 shrink-0" />
                <span>{node.name}</span>
                <span
                  className={`text-[11px] font-mono ${
                    selected
                      ? 'text-emerald-100'
                      : nodeConnected
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-500'
                  }`}
                >
                  · {nodeConnected ? 'Live' : 'Offline'}
                </span>
              </button>
            );
          })}
        </div>

        {backends.length > 0 && (
          <div className="hidden xl:flex items-center gap-2 px-2 text-xs text-slate-500 whitespace-nowrap shrink-0">
            <span>{backends.filter((b) => b.nodeBridge?.connected).length}</span>
            <span>/</span>
            <span>{backends.length}</span>
            <span>nodes streaming</span>
          </div>
        )}
      </div>

      {/* Actionable Pairing Notice when Backend vortexmc-server is Offline */}
      {selectedBackend && !activeNodeConnected && (
        <div className="bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800/60 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200 min-w-0 flex-1">
            <Link2 className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <span>
              To view live console messages and run commands on{' '}
              <span className="font-mono font-semibold">{selectedBackend.name}</span>, install{' '}
              <span className="font-mono">vortexmc-server</span> on that server with its unique node token over WireGuard or LAN.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpenNodePairing(selectedBackend.id)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Configure vortexmc-server
          </button>
        </div>
      )}

      {/* Filter & Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[260px]">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter logs by keyword or source..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="flex items-center gap-1 p-1 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800">
            {(['ALL', 'INFO', 'WARN', 'ERROR', 'CMD'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLevelFilter(lvl)}
                className={`px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  levelFilter === lvl
                    ? 'bg-slate-900 dark:bg-slate-800 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {lvl === 'ALL' ? 'All' : lvl}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setFollowOutput((v) => !v)}
            className={`px-3 py-2 text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              followOutput
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-white dark:bg-[#111724] border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
            }`}
          >
            {followOutput ? 'Auto-Scroll On' : 'Auto-Scroll Off'}
          </button>

          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-white dark:bg-[#111724] hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Clear
          </button>
        </div>
      </div>

      {/* Terminal Viewport + Command Prompt */}
      <div className="bg-slate-50 dark:bg-[#070B12] border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col shadow-xs dark:shadow-none">
        <div
          ref={logViewportRef}
          className="h-[430px] overflow-y-auto p-4 font-mono text-xs leading-6 space-y-0.5 select-text"
        >
          {filteredLogs.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center gap-2 text-slate-500 px-6">
              {selectedBackend && !activeNodeConnected ? (
                <>
                  <p className="text-slate-700 dark:text-slate-300 font-sans text-sm font-medium">
                    No live logs received from {selectedBackend.name} yet
                  </p>
                  <p className="font-sans text-xs text-slate-500 max-w-md">
                    Velocity only forwards player traffic and cannot read backend console output directly. Install <span className="font-mono">vortexmc-server</span> on {selectedBackend.name} to stream console logs here.
                  </p>
                </>
              ) : (
                <span>No console log entries match the active filter.</span>
              )}
            </div>
          ) : (
            <>
              {canLoadOlder && (
                <div className="pb-2 mb-1 border-b border-slate-200 dark:border-slate-800/80 flex items-center justify-center">
                  <button
                    type="button"
                    disabled={loadingOlder}
                    onClick={() => void handleLoadOlderLogs()}
                    className="px-3 py-1 text-[11px] font-sans font-medium bg-white dark:bg-[#111724] hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    {loadingOlder ? 'Loading earlier logs...' : 'Load earlier logs from SQLite'}
                  </button>
                </div>
              )}
              {filteredLogs.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-2.5 px-2 py-0.5 hover:bg-slate-200/50 dark:hover:bg-slate-900/60"
              >
                <span className="text-slate-500 tabular-nums shrink-0">
                  [{formatTimestamp(entry.timestamp)}]
                </span>
                <span className={`font-semibold w-12 shrink-0 ${levelColor(entry.level)}`}>
                  [{entry.level}]
                </span>
                <span className="text-slate-500 dark:text-slate-400 shrink-0">[{entry.source}]:</span>
                <span
                  className={`break-words whitespace-pre-wrap min-w-0 flex-1 ${
                    entry.level === 'CMD'
                      ? 'text-emerald-700 dark:text-emerald-300 font-medium'
                      : entry.level === 'ERROR'
                      ? 'text-rose-700 dark:text-rose-200'
                      : entry.level === 'WARN'
                      ? 'text-amber-800 dark:text-amber-200'
                      : 'text-slate-800 dark:text-slate-200'
                  }`}
                >
                  {entry.message}
                </span>
              </div>
              ))}
            </>
          )}
        </div>

        {/* Quick Commands Bar */}
        <div className="px-4 py-2 bg-slate-100/80 dark:bg-[#0D131F] border-t border-slate-200 dark:border-slate-800/80 flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-slate-500 mr-1">Quick run:</span>
          {quickCommands.map((cmd) => (
            <button
              key={cmd}
              type="button"
              disabled={submitting || (!canSendNodeCommand && cmd !== 'clear')}
              onClick={() => execute(cmd)}
              className="px-2.5 py-1 text-xs font-mono bg-white dark:bg-[#0A0E17] hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-40 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {cmd}
            </button>
          ))}
        </div>

        {/* Command Input Form */}
        <form
          onSubmit={handleSubmit}
          className="px-4 py-3 bg-white dark:bg-[#111724] border-t border-slate-200 dark:border-slate-800 flex items-center gap-3"
        >
          <span className="font-mono text-sm font-semibold text-emerald-600 dark:text-emerald-400 select-none">
            &gt;
          </span>
          <input
            ref={inputRef}
            type="text"
            value={commandInput}
            disabled={!canSendNodeCommand}
            onChange={(e) => setCommandInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              selectedBackend
                ? activeNodeConnected
                  ? `Execute any server command on ${selectedBackend.name} (e.g. "list", "tps", "say Hello")`
                  : `Pair vortexmc-server on ${selectedBackend.name} under Servers to run commands`
                : bridgeConnected
                ? 'Execute any Velocity server command (e.g. "velocity reload", "glist", "send <player> <server>")'
                : 'Enter local diagnostic command (e.g. "help", "ping", "velocity info") — pair vortexmc-proxy for full console'
            }
            className="flex-1 bg-transparent text-sm font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!commandInput.trim() || submitting || !canSendNodeCommand}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <CornerDownLeft className="w-3.5 h-3.5" />
            Run
          </button>
        </form>
      </div>
    </div>
  );
}

import { useMemo, useState } from 'react';
import { ArrowRightLeft, Search, UserMinus, Users, X } from 'lucide-react';
import type { BackendServer, ConnectedPlayer } from '../types/velocity';

interface PlayersPanelProps {
  players: ConnectedPlayer[];
  backends: BackendServer[];
  proxyConfigured: boolean;
  bridgeConnected: boolean;
  onKickPlayer: (
    username: string,
    options?: { uuid?: string; reason?: string }
  ) => Promise<unknown>;
  onSendPlayer: (username: string, server: string, uuid?: string) => Promise<unknown>;
  onNavigateToBridge?: () => void;
  onNavigateToServers?: () => void;
}

const PLAYER_NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m`;
  return '<1m';
}

export function PlayersPanel({
  players,
  backends,
  proxyConfigured,
  bridgeConnected,
  onKickPlayer,
  onSendPlayer,
  onNavigateToBridge,
  onNavigateToServers,
}: PlayersPanelProps) {
  const [search, setSearch] = useState('');
  const [serverFilter, setServerFilter] = useState('all');
  const [selectedTargets, setSelectedTargets] = useState<Record<string, string>>({});
  const [busyPlayer, setBusyPlayer] = useState<string | null>(null);
  const [kickTarget, setKickTarget] = useState<ConnectedPlayer | null>(null);
  const [kickReason, setKickReason] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const connectedNodeBridgeCount = useMemo(
    () => backends.filter((b) => b.nodeBridge?.connected).length,
    [backends]
  );
  const anyBridgeConnected = bridgeConnected || connectedNodeBridgeCount > 0;
  const pingOnlyPlayersTotal = useMemo(
    () => backends.reduce((sum, b) => sum + (b.status !== 'offline' ? b.onlinePlayers : 0), 0),
    [backends]
  );

  const canKickPlayer = (player: ConnectedPlayer): boolean => {
    if (bridgeConnected) return true;
    const match = backends.find(
      (b) =>
        (player.nodeId && b.id === player.nodeId) ||
        b.name.toLowerCase() === player.server.toLowerCase()
    );
    return Boolean(match?.nodeBridge?.connected);
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return players
      .filter((p) => {
        if (serverFilter !== 'all' && p.server !== serverFilter) return false;
        if (!q) return true;
        return (
          p.username.toLowerCase().includes(q) ||
          p.uuid.toLowerCase().includes(q) ||
          p.server.toLowerCase().includes(q) ||
          p.protocolVersion.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => PLAYER_NAME_COLLATOR.compare(a.username, b.username));
  }, [players, search, serverFilter]);

  const handleSendPlayer = async (player: ConnectedPlayer, destServer: string) => {
    if (!destServer || !bridgeConnected) return;
    setBusyPlayer(player.uuid);
    setFeedback(null);
    try {
      await onSendPlayer(player.username, destServer, player.uuid);
      setFeedback({
        type: 'success',
        text: `Sent transfer request for ${player.username} to ${destServer}.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to transfer ${player.username}`,
      });
    } finally {
      setBusyPlayer(null);
    }
  };

  const handleConfirmKick = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kickTarget) return;
    setBusyPlayer(kickTarget.uuid);
    setFeedback(null);
    try {
      await onKickPlayer(kickTarget.username, {
        uuid: kickTarget.uuid,
        reason: kickReason.trim() || undefined,
      });
      setFeedback({
        type: 'success',
        text: bridgeConnected
          ? `Disconnected ${kickTarget.username} from Velocity.`
          : `Disconnected ${kickTarget.username} from ${kickTarget.server}.`,
      });
      setKickTarget(null);
      setKickReason('');
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : `Failed to kick ${kickTarget.username}`,
      });
    } finally {
      setBusyPlayer(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
            Connected Players
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            {bridgeConnected
              ? 'Live player roster from your managed Velocity proxy with server transfer and kick controls.'
              : connectedNodeBridgeCount > 0
              ? 'Live player roster from connected Minecraft server bridges with direct kick controls.'
              : proxyConfigured
              ? 'Pair vortexmc-proxy or vortexmc-server on a backend server to view and manage connected players.'
              : 'Pair vortexmc-server on any Minecraft server (or add a Velocity proxy) to view and manage connected players.'}
          </p>
        </div>

        <div className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
          <span className="text-sm text-slate-900 dark:text-slate-200">
            {anyBridgeConnected ? players.length : pingOnlyPlayersTotal}
          </span>{' '}
          online {(anyBridgeConnected ? players.length : pingOnlyPlayersTotal) === 1 ? 'player' : 'players'} ·{' '}
          {bridgeConnected
            ? 'vortexmc-proxy Active'
            : connectedNodeBridgeCount > 0
            ? `${connectedNodeBridgeCount} vortexmc-server ${connectedNodeBridgeCount === 1 ? 'instance' : 'instances'} Active`
            : 'Plugins Offline'}
        </div>
      </div>

      {feedback && (
        <div
          className={`px-4 py-3 border text-sm flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-800 dark:text-rose-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-slate-500 hover:text-slate-800 dark:hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {kickTarget && (
        <form
          onSubmit={handleConfirmKick}
          className="bg-white dark:bg-[#111724] border border-rose-200 dark:border-rose-800/60 p-4 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
            Disconnect <span className="font-mono">{kickTarget.username}</span>{' '}
            {bridgeConnected ? 'from proxy?' : `from ${kickTarget.server}?`}
          </div>
          <div className="flex flex-wrap items-center gap-2 flex-1 max-w-xl justify-end">
            <input
              type="text"
              value={kickReason}
              onChange={(e) => setKickReason(e.target.value)}
              placeholder="Optional disconnect reason..."
              maxLength={240}
              className="flex-1 min-w-[200px] px-3 py-1.5 text-xs bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:border-rose-500"
            />
            <button
              type="button"
              onClick={() => {
                setKickTarget(null);
                setKickReason('');
              }}
              className="px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busyPlayer === kickTarget.uuid}
              className="px-3.5 py-1.5 text-xs font-medium bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white cursor-pointer"
            >
              {busyPlayer === kickTarget.uuid ? 'Kicking...' : 'Confirm Kick'}
            </button>
          </div>
        </form>
      )}

      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[240px] max-w-sm">
          <Search className="w-4 h-4 text-slate-400 dark:text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by username, UUID, server, or protocol..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
          />
        </div>

        {backends.length > 0 && (
          <div className="flex items-center gap-1 p-1 bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800 overflow-x-auto">
            <button
              type="button"
              onClick={() => setServerFilter('all')}
              className={`px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                serverFilter === 'all'
                  ? 'bg-slate-900 dark:bg-slate-800 text-white'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              All Servers
            </button>
            {backends.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setServerFilter(b.name)}
                className={`px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  serverFilter === b.name
                    ? 'bg-slate-900 dark:bg-slate-800 text-white'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {b.name}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="bg-white dark:bg-[#111724] border border-slate-200 dark:border-slate-800/90 overflow-hidden shadow-xs dark:shadow-none">
        {!anyBridgeConnected ? (
          <div className="p-10 text-center space-y-3">
            <Users className="w-8 h-8 text-slate-400 dark:text-slate-600 mx-auto" />
            <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
              Companion Plugin Required for Live Player Roster &amp; Kick Controls
            </p>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {proxyConfigured
                ? 'VortexMC manages players through either vortexmc-proxy on Velocity or vortexmc-server on individual Minecraft servers.'
                : 'No Velocity proxy is configured. Add a Minecraft server and pair vortexmc-server to view live players and kick players directly — no Velocity proxy required.'}
              {pingOnlyPlayersTotal > 0 &&
                ` (${pingOnlyPlayersTotal} online ${pingOnlyPlayersTotal === 1 ? 'player' : 'players'} currently detected via server ping.)`}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {proxyConfigured && onNavigateToBridge && (
                <button
                  type="button"
                  onClick={onNavigateToBridge}
                  className="inline-flex items-center px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer"
                >
                  Pair vortexmc-proxy
                </button>
              )}
              {onNavigateToServers && (
                <button
                  type="button"
                  onClick={onNavigateToServers}
                  className={`inline-flex items-center px-4 py-2 text-xs font-medium transition-colors cursor-pointer ${
                    proxyConfigured
                      ? 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'
                      : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  }`}
                >
                  {backends.length > 0 ? 'Configure Server Bridges' : 'Manage Servers'}
                </button>
              )}
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center">
            <Users className="w-8 h-8 text-slate-400 dark:text-slate-600 mx-auto mb-3" />
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              No players currently connected
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {players.length === 0
                ? bridgeConnected
                  ? 'Players joining your managed Velocity server will appear here in real time.'
                  : 'Players joining your connected Minecraft servers will appear here in real time.'
                : 'Clear or adjust your search filter to see matching players.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800/80 text-xs text-slate-500 dark:text-slate-400">
                  <th className="py-3 px-5 font-medium">Player</th>
                  <th className="py-3 px-3 font-medium">Server</th>
                  <th className="py-3 px-3 font-medium">Protocol</th>
                  <th className="py-3 px-3 font-medium text-right">Ping</th>
                  <th className="py-3 px-3 font-medium text-right">Observed</th>
                  {anyBridgeConnected && (
                    <th className="py-3 px-5 font-medium text-right">Manage</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800/70">
                {filtered.map((player) => {
                  const defaultTarget =
                    backends.find((b) => b.name !== player.server)?.name || backends[0]?.name || '';
                  const chosenServer = selectedTargets[player.uuid] ?? defaultTarget;
                  const isBusy = busyPlayer === player.uuid;
                  return (
                    <tr
                      key={player.uuid}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/25 transition-colors"
                    >
                      <td className="py-3 px-5">
                        <div className="font-medium text-slate-900 dark:text-slate-100">
                          {player.username}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500">{player.uuid}</div>
                      </td>
                      <td className="py-3 px-3 font-mono text-xs text-slate-700 dark:text-slate-200">
                        {player.server}
                      </td>
                      <td className="py-3 px-3 font-mono text-xs text-slate-600 dark:text-slate-300">
                        {player.protocolVersion}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums">
                        <span
                          className={
                            player.latencyMs > 90
                              ? 'text-rose-600 dark:text-rose-400'
                              : player.latencyMs > 50
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-emerald-600 dark:text-emerald-400'
                          }
                        >
                          {player.latencyMs} ms
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-slate-600 dark:text-slate-400">
                        {formatDuration(Date.now() - player.firstSeenAt)}
                      </td>
                      {anyBridgeConnected && (
                        <td className="py-3 px-5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {bridgeConnected && backends.length > 0 && (
                              <>
                                <select
                                  value={chosenServer}
                                  disabled={isBusy}
                                  onChange={(e) =>
                                    setSelectedTargets((prev) => ({
                                      ...prev,
                                      [player.uuid]: e.target.value,
                                    }))
                                  }
                                  className="px-2 py-1 text-xs font-mono bg-slate-50 dark:bg-[#0A0E17] border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-emerald-500 cursor-pointer"
                                >
                                  {backends.map((b) => (
                                    <option key={b.id} value={b.name}>
                                      {b.name}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  disabled={isBusy || !chosenServer || chosenServer === player.server}
                                  onClick={() => handleSendPlayer(player, chosenServer)}
                                  title="Send player to selected backend server"
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-800 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                                >
                                  <ArrowRightLeft className="w-3 h-3" />
                                  Send
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              disabled={isBusy || !canKickPlayer(player)}
                              onClick={() => {
                                setKickTarget(player);
                                setKickReason('');
                              }}
                              title={
                                bridgeConnected
                                  ? 'Disconnect player from proxy'
                                  : canKickPlayer(player)
                                  ? `Disconnect player from ${player.server}`
                                  : 'Connect vortexmc-server on this server to kick player'
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 disabled:opacity-40 text-rose-700 dark:text-rose-300 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <UserMinus className="w-3 h-3" />
                              Kick
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

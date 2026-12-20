import fsSync from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type {
  ConsoleLogEntry,
  ConsoleLogLevel,
  EmailAlertCategory,
  EmailAlertHistoryEntry,
  LatencyPoint,
  LogStorageConfig,
  LogStorageStats,
  MemoryPoint,
  SqliteStorageStats,
} from '../src/types/velocity.ts';

export type StatsServerType = 'proxy' | 'minecraft';

export interface LatencySampleInput {
  serverId: string;
  serverType: StatsServerType;
  timestamp: number;
  latencyMs: number;
  onlinePlayers: number;
  status: string;
}

export interface ServerMetricInput {
  serverId: string;
  serverType: StatsServerType;
  metricName: string;
  metricValue: number;
  timestamp: number;
}

export interface ConsoleLogRecordInput {
  id: string;
  targetId: string;
  targetType: StatsServerType;
  timestamp: number;
  level: ConsoleLogLevel;
  source: string;
  message: string;
}

export interface EmailAlertHistoryInput {
  timestamp: number;
  category: EmailAlertCategory | 'test';
  targetId: string;
  subject: string;
  recipients: string[];
  status: 'sent' | 'failed';
  isRecovery: boolean;
  errorMessage?: string | null;
}

const LOG_ROW_OVERHEAD_BYTES = 128;

export interface LatencySeriesQueryResult {
  serverId: string;
  rangeMinutes: number;
  points: LatencyPoint[];
  summary: {
    avgMs: number;
    minMs: number;
    maxMs: number;
    p95Ms: number;
    sampleCount: number;
  };
}

export interface MemorySeriesQueryResult {
  serverId: string;
  rangeMinutes: number;
  points: MemoryPoint[];
  summary: {
    avgUsedMb: number;
    minUsedMb: number;
    peakUsedMb: number;
    maxMb: number;
    avgPercent: number;
    sampleCount: number;
  };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.resolve(DATA_DIR, 'vortexmc-stats.db');

if (!DB_PATH.startsWith(DATA_DIR + path.sep)) {
  throw new Error('SQLite database path escapes confined data directory');
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export class StatsDatabase {
  private db: DatabaseSync | null = null;
  private insertLatencyStmt: StatementSync | null = null;
  private insertMetricStmt: StatementSync | null = null;
  private pruneLatencyStmt: StatementSync | null = null;
  private pruneMetricsStmt: StatementSync | null = null;
  private recentProxyHistoryStmt: StatementSync | null = null;
  private summaryAllStmt: StatementSync | null = null;
  private summaryServerStmt: StatementSync | null = null;
  private rawSeriesStmt: StatementSync | null = null;
  private bucketAllStmt: StatementSync | null = null;
  private bucketServerStmt: StatementSync | null = null;
  private memorySummaryStmt: StatementSync | null = null;
  private memoryRawStmt: StatementSync | null = null;
  private memoryBucketStmt: StatementSync | null = null;
  private clearByServerStmt: StatementSync | null = null;
  private clearAllStmt: StatementSync | null = null;
  private storageStatsStmt: StatementSync | null = null;
  private insertConsoleLogStmt: StatementSync | null = null;
  private recentLogsByTargetStmt: StatementSync | null = null;
  private olderLogsByTargetStmt: StatementSync | null = null;
  private logStatsStmt: StatementSync | null = null;
  private pruneLogsByAgeStmt: StatementSync | null = null;
  private deleteOldestLogsBatchStmt: StatementSync | null = null;
  private clearLogsByTargetStmt: StatementSync | null = null;
  private clearAllLogsStmt: StatementSync | null = null;
  private insertEmailHistoryStmt: StatementSync | null = null;
  private listEmailHistoryStmt: StatementSync | null = null;
  private pruneEmailHistoryStmt: StatementSync | null = null;
  private clearEmailHistoryStmt: StatementSync | null = null;

  public init(): void {
    if (this.db) return;
    fsSync.mkdirSync(DATA_DIR, { recursive: true });

    const db = new DatabaseSync(DB_PATH);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS latency_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        server_type TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        latency_ms REAL NOT NULL,
        online_players INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'online'
      );

      CREATE INDEX IF NOT EXISTS idx_latency_server_ts
        ON latency_samples (server_id, timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_latency_ts
        ON latency_samples (timestamp DESC);

      CREATE TABLE IF NOT EXISTS server_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id TEXT NOT NULL,
        server_type TEXT NOT NULL,
        metric_name TEXT NOT NULL,
        metric_value REAL NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_metrics_lookup
        ON server_metrics (server_id, metric_name, timestamp DESC);

      CREATE TABLE IF NOT EXISTS console_logs (
        id TEXT PRIMARY KEY,
        target_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL,
        size_bytes INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_console_logs_target_ts
        ON console_logs (target_id, timestamp DESC);

      CREATE INDEX IF NOT EXISTS idx_console_logs_ts
        ON console_logs (timestamp ASC);

      CREATE TABLE IF NOT EXISTS email_alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        category TEXT NOT NULL,
        target_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        recipients TEXT NOT NULL,
        status TEXT NOT NULL,
        is_recovery INTEGER NOT NULL DEFAULT 0,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_email_history_ts
        ON email_alert_history (timestamp DESC);
    `);

    this.insertLatencyStmt = db.prepare(
      `INSERT INTO latency_samples (server_id, server_type, timestamp, latency_ms, online_players, status)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    this.insertMetricStmt = db.prepare(
      `INSERT INTO server_metrics (server_id, server_type, metric_name, metric_value, timestamp)
       VALUES (?, ?, ?, ?, ?)`
    );
    this.pruneLatencyStmt = db.prepare(
      `DELETE FROM latency_samples WHERE timestamp < ?`
    );
    this.pruneMetricsStmt = db.prepare(
      `DELETE FROM server_metrics WHERE timestamp < ?`
    );
    this.recentProxyHistoryStmt = db.prepare(
      `SELECT timestamp, latency_ms, online_players
       FROM latency_samples
       WHERE server_id = '__proxy__' AND timestamp >= ?
       ORDER BY timestamp DESC
       LIMIT ?`
    );
    this.summaryAllStmt = db.prepare(
      `SELECT COUNT(*) AS cnt, AVG(latency_ms) AS avgMs, MIN(latency_ms) AS minMs, MAX(latency_ms) AS maxMs
       FROM latency_samples
       WHERE timestamp >= ?`
    );
    this.summaryServerStmt = db.prepare(
      `SELECT COUNT(*) AS cnt, AVG(latency_ms) AS avgMs, MIN(latency_ms) AS minMs, MAX(latency_ms) AS maxMs
       FROM latency_samples
       WHERE server_id = ? AND timestamp >= ?`
    );
    this.rawSeriesStmt = db.prepare(
      `SELECT timestamp, latency_ms, online_players
       FROM latency_samples
       WHERE server_id = ? AND timestamp >= ?
       ORDER BY timestamp ASC
       LIMIT ?`
    );
    this.bucketAllStmt = db.prepare(
      `SELECT
         (CAST(timestamp / ? AS INTEGER) * ?) AS bucketTs,
         AVG(latency_ms) AS avgMs,
         MAX(latency_ms) AS maxMs,
         MAX(online_players) AS players
       FROM latency_samples
       WHERE timestamp >= ?
       GROUP BY bucketTs
       ORDER BY bucketTs ASC
       LIMIT ?`
    );
    this.bucketServerStmt = db.prepare(
      `SELECT
         (CAST(timestamp / ? AS INTEGER) * ?) AS bucketTs,
         AVG(latency_ms) AS avgMs,
         MAX(latency_ms) AS maxMs,
         ROUND(AVG(online_players)) AS players
       FROM latency_samples
       WHERE server_id = ? AND timestamp >= ?
       GROUP BY bucketTs
       ORDER BY bucketTs ASC
       LIMIT ?`
    );
    this.memorySummaryStmt = db.prepare(
      `SELECT
         COUNT(*) AS cnt,
         AVG(CASE WHEN metric_name = 'mem_used_mb' THEN metric_value END) AS avgUsedMb,
         MIN(CASE WHEN metric_name = 'mem_used_mb' THEN metric_value END) AS minUsedMb,
         MAX(CASE WHEN metric_name = 'mem_used_mb' THEN metric_value END) AS peakUsedMb,
         MAX(CASE WHEN metric_name = 'mem_max_mb' THEN metric_value END) AS maxMb
       FROM server_metrics
       WHERE server_id = ? AND metric_name IN ('mem_used_mb', 'mem_max_mb') AND timestamp >= ?`
    );
    this.memoryRawStmt = db.prepare(
      `SELECT
         timestamp,
         MAX(CASE WHEN metric_name = 'mem_used_mb' THEN metric_value END) AS usedMb,
         MAX(CASE WHEN metric_name = 'mem_allocated_mb' THEN metric_value END) AS allocatedMb,
         MAX(CASE WHEN metric_name = 'mem_max_mb' THEN metric_value END) AS maxMb
       FROM server_metrics
       WHERE server_id = ? AND metric_name IN ('mem_used_mb', 'mem_allocated_mb', 'mem_max_mb') AND timestamp >= ?
       GROUP BY timestamp
       ORDER BY timestamp ASC
       LIMIT ?`
    );
    this.memoryBucketStmt = db.prepare(
      `SELECT
         (CAST(timestamp / ? AS INTEGER) * ?) AS bucketTs,
         AVG(CASE WHEN metric_name = 'mem_used_mb' THEN metric_value END) AS usedMb,
         AVG(CASE WHEN metric_name = 'mem_allocated_mb' THEN metric_value END) AS allocatedMb,
         MAX(CASE WHEN metric_name = 'mem_max_mb' THEN metric_value END) AS maxMb
       FROM server_metrics
       WHERE server_id = ? AND metric_name IN ('mem_used_mb', 'mem_allocated_mb', 'mem_max_mb') AND timestamp >= ?
       GROUP BY bucketTs
       ORDER BY bucketTs ASC
       LIMIT ?`
    );
    this.clearByServerStmt = db.prepare(`DELETE FROM latency_samples WHERE server_id = ?`);
    this.clearAllStmt = db.prepare(`DELETE FROM latency_samples`);
    this.storageStatsStmt = db.prepare(
      `SELECT
         COUNT(*) AS sampleCount,
         COUNT(DISTINCT server_id) AS serverCount,
         MIN(timestamp) AS oldestTimestamp,
         MAX(timestamp) AS newestTimestamp
       FROM latency_samples`
    );
    this.insertConsoleLogStmt = db.prepare(
      `INSERT OR IGNORE INTO console_logs (id, target_id, target_type, timestamp, level, source, message, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.recentLogsByTargetStmt = db.prepare(
      `SELECT id, timestamp, level, source, message
       FROM console_logs
       WHERE target_id = ?
       ORDER BY timestamp DESC, rowid DESC
       LIMIT ?`
    );
    this.olderLogsByTargetStmt = db.prepare(
      `SELECT id, timestamp, level, source, message
       FROM console_logs
       WHERE target_id = ? AND timestamp < ?
       ORDER BY timestamp DESC, rowid DESC
       LIMIT ?`
    );
    this.logStatsStmt = db.prepare(
      `SELECT
         COUNT(*) AS logCount,
         COUNT(DISTINCT target_id) AS targetCount,
         COALESCE(SUM(size_bytes), 0) AS logSizeBytes,
         MIN(timestamp) AS oldestTimestamp,
         MAX(timestamp) AS newestTimestamp
       FROM console_logs`
    );
    this.pruneLogsByAgeStmt = db.prepare(
      `DELETE FROM console_logs WHERE timestamp < ?`
    );
    this.deleteOldestLogsBatchStmt = db.prepare(
      `DELETE FROM console_logs
       WHERE rowid IN (
         SELECT rowid FROM console_logs ORDER BY timestamp ASC, rowid ASC LIMIT ?
       )`
    );
    this.clearLogsByTargetStmt = db.prepare(`DELETE FROM console_logs WHERE target_id = ?`);
    this.clearAllLogsStmt = db.prepare(`DELETE FROM console_logs`);
    this.insertEmailHistoryStmt = db.prepare(
      `INSERT INTO email_alert_history (timestamp, category, target_id, subject, recipients, status, is_recovery, error_message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    this.listEmailHistoryStmt = db.prepare(
      `SELECT id, timestamp, category, target_id, subject, recipients, status, is_recovery, error_message
       FROM email_alert_history
       ORDER BY timestamp DESC, id DESC
       LIMIT ?`
    );
    this.pruneEmailHistoryStmt = db.prepare(
      `DELETE FROM email_alert_history
       WHERE id NOT IN (
         SELECT id FROM email_alert_history ORDER BY timestamp DESC, id DESC LIMIT ?
       )`
    );
    this.clearEmailHistoryStmt = db.prepare(`DELETE FROM email_alert_history`);

    this.db = db;
  }

  private ensureDb(): DatabaseSync {
    if (!this.db) {
      this.init();
    }
    if (!this.db) {
      throw new Error('SQLite statistics database failed to initialize');
    }
    return this.db;
  }

  public recordLatencyBatch(samples: LatencySampleInput[]): void {
    if (samples.length === 0) return;
    const db = this.ensureDb();
    const stmt = this.insertLatencyStmt;
    if (!stmt) return;

    db.exec('BEGIN');
    try {
      for (const sample of samples) {
        if (!Number.isFinite(sample.latencyMs) || sample.latencyMs < 0) continue;
        stmt.run(
          sample.serverId.slice(0, 64),
          sample.serverType,
          Math.trunc(sample.timestamp),
          round1(sample.latencyMs),
          Math.max(0, Math.trunc(sample.onlinePlayers)),
          sample.status.slice(0, 24)
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  public recordServerMetric(metric: ServerMetricInput): void {
    const db = this.ensureDb();
    if (!this.insertMetricStmt || !Number.isFinite(metric.metricValue)) return;
    this.insertMetricStmt.run(
      metric.serverId.slice(0, 64),
      metric.serverType,
      metric.metricName.slice(0, 64),
      metric.metricValue,
      Math.trunc(metric.timestamp)
    );
    void db;
  }

  public recordMemorySample(sample: {
    serverId: string;
    serverType: StatsServerType;
    usedMb: number;
    allocatedMb: number;
    maxMb: number;
    timestamp: number;
  }): void {
    const db = this.ensureDb();
    const stmt = this.insertMetricStmt;
    if (
      !stmt ||
      !Number.isFinite(sample.usedMb) ||
      !Number.isFinite(sample.allocatedMb) ||
      !Number.isFinite(sample.maxMb) ||
      sample.maxMb <= 0
    ) {
      return;
    }
    const id = sample.serverId.slice(0, 64);
    const ts = Math.trunc(sample.timestamp);
    db.exec('BEGIN');
    try {
      stmt.run(id, sample.serverType, 'mem_used_mb', round1(Math.max(0, sample.usedMb)), ts);
      stmt.run(id, sample.serverType, 'mem_allocated_mb', round1(Math.max(0, sample.allocatedMb)), ts);
      stmt.run(id, sample.serverType, 'mem_max_mb', round1(Math.max(0, sample.maxMb)), ts);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  public queryMemorySeries(options: {
    serverId: string;
    rangeMinutes: number;
    maxPoints?: number;
  }): MemorySeriesQueryResult {
    this.ensureDb();
    const rangeMinutes = Math.min(Math.max(Math.trunc(options.rangeMinutes), 1), 10_080);
    const maxPoints = Math.min(Math.max(Math.trunc(options.maxPoints ?? 120), 10), 300);
    const serverId = options.serverId.trim();
    const rangeMs = rangeMinutes * 60_000;
    const sinceTs = Date.now() - rangeMs;

    const summaryRow = (this.memorySummaryStmt?.get(serverId, sinceTs) ?? {}) as {
      cnt?: number;
      avgUsedMb?: number | null;
      minUsedMb?: number | null;
      peakUsedMb?: number | null;
      maxMb?: number | null;
    };

    const rawCount = Number(summaryRow.cnt || 0);
    // memorySummaryStmt counts both mem_used_mb and mem_max_mb rows
    const sampleCount = Math.round(rawCount / 2);
    if (sampleCount === 0) {
      return {
        serverId,
        rangeMinutes,
        points: [],
        summary: {
          avgUsedMb: 0,
          minUsedMb: 0,
          peakUsedMb: 0,
          maxMb: 0,
          avgPercent: 0,
          sampleCount: 0,
        },
      };
    }

    const bucketMs =
      rangeMinutes <= 15 && sampleCount <= maxPoints
        ? 0
        : Math.max(10_000, Math.ceil(rangeMs / maxPoints));

    let points: MemoryPoint[] = [];
    if (bucketMs === 0) {
      const rows = (this.memoryRawStmt?.all(serverId, sinceTs, maxPoints) ?? []) as Array<{
        timestamp: number;
        usedMb: number | null;
        allocatedMb: number | null;
        maxMb: number | null;
      }>;
      points = rows
        .filter((r) => r.usedMb !== null && r.maxMb !== null)
        .map((r) => ({
          timestamp: Number(r.timestamp),
          usedMb: round1(Number(r.usedMb ?? 0)),
          allocatedMb: round1(Number(r.allocatedMb ?? r.usedMb ?? 0)),
          maxMb: round1(Number(r.maxMb ?? 0)),
        }));
    } else {
      const rows = (this.memoryBucketStmt?.all(bucketMs, bucketMs, serverId, sinceTs, maxPoints) ?? []) as Array<{
        bucketTs: number;
        usedMb: number | null;
        allocatedMb: number | null;
        maxMb: number | null;
      }>;
      points = rows
        .filter((r) => r.usedMb !== null && r.maxMb !== null)
        .map((r) => ({
          timestamp: Number(r.bucketTs),
          usedMb: round1(Number(r.usedMb ?? 0)),
          allocatedMb: round1(Number(r.allocatedMb ?? r.usedMb ?? 0)),
          maxMb: round1(Number(r.maxMb ?? 0)),
        }));
    }

    const avgUsedMb = round1(Number(summaryRow.avgUsedMb || 0));
    const maxMb = round1(Number(summaryRow.maxMb || 0));
    const avgPercent = maxMb > 0 ? Math.min(100, round1((avgUsedMb / maxMb) * 100)) : 0;

    return {
      serverId,
      rangeMinutes,
      points,
      summary: {
        avgUsedMb,
        minUsedMb: round1(Number(summaryRow.minUsedMb || 0)),
        peakUsedMb: round1(Number(summaryRow.peakUsedMb || 0)),
        maxMb,
        avgPercent,
        sampleCount,
      },
    };
  }

  public getRecentProxyHistory(limit = 60, maxAgeMs = 24 * 60 * 60 * 1000): LatencyPoint[] {
    this.ensureDb();
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
    const cutoff = Date.now() - maxAgeMs;
    const rows = (this.recentProxyHistoryStmt?.all(cutoff, safeLimit) ?? []) as Array<{
      timestamp: number;
      latency_ms: number;
      online_players: number;
    }>;

    rows.reverse();
    const rolling: number[] = [];
    const scratch: number[] = [];
    return rows.map((row) => {
      rolling.push(row.latency_ms);
      if (rolling.length > 20) rolling.shift();
      scratch.length = rolling.length;
      for (let i = 0; i < rolling.length; i++) {
        scratch[i] = rolling[i];
      }
      scratch.sort((a, b) => a - b);
      const p95 = scratch[Math.floor((scratch.length - 1) * 0.95)] ?? row.latency_ms;
      const p99 = scratch[Math.floor((scratch.length - 1) * 0.99)] ?? row.latency_ms;
      return {
        timestamp: Number(row.timestamp),
        avgMs: round1(Number(row.latency_ms)),
        p95Ms: round1(Number(p95)),
        p99Ms: round1(Number(p99)),
        onlinePlayers: Number(row.online_players || 0),
      };
    });
  }

  public queryLatencySeries(options: {
    serverId: string;
    rangeMinutes: number;
    maxPoints?: number;
  }): LatencySeriesQueryResult {
    this.ensureDb();
    const rangeMinutes = Math.min(Math.max(Math.trunc(options.rangeMinutes), 1), 10_080);
    const maxPoints = Math.min(Math.max(Math.trunc(options.maxPoints ?? 120), 10), 300);
    const serverId = options.serverId.trim() || 'all';
    const rangeMs = rangeMinutes * 60_000;
    const sinceTs = Date.now() - rangeMs;

    const isAll = serverId === 'all';

    const summaryRow = (isAll
      ? this.summaryAllStmt?.get(sinceTs)
      : this.summaryServerStmt?.get(serverId, sinceTs)) as {
      cnt: number;
      avgMs: number | null;
      minMs: number | null;
      maxMs: number | null;
    };

    const sampleCount = Number(summaryRow?.cnt || 0);
    if (sampleCount === 0) {
      return {
        serverId,
        rangeMinutes,
        points: [],
        summary: { avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0, sampleCount: 0 },
      };
    }

    // Choose bucket size when range > 15m or raw sample count exceeds maxPoints
    const bucketMs =
      !isAll && rangeMinutes <= 15 && sampleCount <= maxPoints
        ? 0
        : Math.max(5_000, Math.ceil(rangeMs / maxPoints));

    let points: LatencyPoint[] = [];

    if (bucketMs === 0 && !isAll) {
      const rows = (this.rawSeriesStmt?.all(serverId, sinceTs, maxPoints) ?? []) as Array<{
        timestamp: number;
        latency_ms: number;
        online_players: number;
      }>;

      const rolling: number[] = [];
      const scratch: number[] = [];
      points = rows.map((row) => {
        rolling.push(Number(row.latency_ms));
        if (rolling.length > 20) rolling.shift();
        scratch.length = rolling.length;
        for (let i = 0; i < rolling.length; i++) {
          scratch[i] = rolling[i];
        }
        scratch.sort((a, b) => a - b);
        const p95 = scratch[Math.floor((scratch.length - 1) * 0.95)] ?? row.latency_ms;
        const p99 = scratch[Math.floor((scratch.length - 1) * 0.99)] ?? row.latency_ms;
        return {
          timestamp: Number(row.timestamp),
          avgMs: round1(Number(row.latency_ms)),
          p95Ms: round1(Number(p95)),
          p99Ms: round1(Number(p99)),
          onlinePlayers: Number(row.online_players || 0),
        };
      });
    } else {
      const bucketRows = (isAll
        ? this.bucketAllStmt?.all(bucketMs, bucketMs, sinceTs, maxPoints) ?? []
        : this.bucketServerStmt?.all(bucketMs, bucketMs, serverId, sinceTs, maxPoints) ?? []) as Array<{
        bucketTs: number;
        avgMs: number;
        maxMs: number;
        players: number | null;
      }>;

      points = bucketRows.map((row) => ({
        timestamp: Number(row.bucketTs),
        avgMs: round1(Number(row.avgMs)),
        p95Ms: round1(Number(row.maxMs)),
        p99Ms: round1(Number(row.maxMs)),
        onlinePlayers: Number(row.players || 0),
      }));
    }

    const sortedAvgs = points.map((p) => p.avgMs).sort((a, b) => a - b);
    const p95Summary =
      sortedAvgs.length > 0
        ? sortedAvgs[Math.floor((sortedAvgs.length - 1) * 0.95)]
        : Number(summaryRow.maxMs || 0);

    return {
      serverId,
      rangeMinutes,
      points,
      summary: {
        avgMs: round1(Number(summaryRow.avgMs || 0)),
        minMs: round1(Number(summaryRow.minMs || 0)),
        maxMs: round1(Number(summaryRow.maxMs || 0)),
        p95Ms: round1(Number(p95Summary || 0)),
        sampleCount,
      },
    };
  }

  public pruneOlderThan(cutoffTimestampMs: number): { deletedLatency: number; deletedMetrics: number } {
    this.ensureDb();
    const deletedLatency = Number(this.pruneLatencyStmt?.run(cutoffTimestampMs).changes ?? 0);
    const deletedMetrics = Number(this.pruneMetricsStmt?.run(cutoffTimestampMs).changes ?? 0);
    return { deletedLatency, deletedMetrics };
  }

  public clearLatencyHistory(serverId?: string): number {
    const db = this.ensureDb();
    let deleted = 0;
    if (serverId && serverId !== 'all') {
      deleted = Number(this.clearByServerStmt?.run(serverId).changes ?? 0);
    } else {
      deleted = Number(this.clearAllStmt?.run().changes ?? 0);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    }
    return deleted;
  }

  public recordConsoleLogBatch(entries: ConsoleLogRecordInput[]): number {
    if (entries.length === 0) return 0;
    const db = this.ensureDb();
    const stmt = this.insertConsoleLogStmt;
    if (!stmt) return 0;

    let insertedBytes = 0;
    db.exec('BEGIN');
    try {
      for (const entry of entries) {
        const targetId = entry.targetId.slice(0, 64);
        const source = entry.source.slice(0, 64);
        const message = entry.message.slice(0, 4000);
        const sizeBytes =
          LOG_ROW_OVERHEAD_BYTES +
          Buffer.byteLength(targetId, 'utf8') +
          Buffer.byteLength(source, 'utf8') +
          Buffer.byteLength(message, 'utf8');
        const info = stmt.run(
          entry.id.slice(0, 64),
          targetId,
          entry.targetType,
          Math.trunc(entry.timestamp),
          entry.level.slice(0, 12),
          source,
          message,
          sizeBytes
        );
        if (Number(info.changes ?? 0) > 0) {
          insertedBytes += sizeBytes;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
    return insertedBytes;
  }

  public getRecentLogs(targetId: string, limit = 250): ConsoleLogEntry[] {
    this.ensureDb();
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
    const rows = (this.recentLogsByTargetStmt?.all(targetId.slice(0, 64), safeLimit) ?? []) as Array<{
      id: string;
      timestamp: number;
      level: ConsoleLogLevel;
      source: string;
      message: string;
    }>;
    rows.reverse();
    return rows.map((row) => ({
      id: String(row.id),
      timestamp: Number(row.timestamp),
      level: row.level,
      source: String(row.source),
      message: String(row.message),
    }));
  }

  public queryLogHistory(options: {
    targetId: string;
    beforeTs?: number;
    limit?: number;
  }): { targetId: string; entries: ConsoleLogEntry[]; hasMore: boolean } {
    this.ensureDb();
    const targetId = options.targetId.trim().slice(0, 64) || '__proxy__';
    const safeLimit = Math.min(Math.max(Math.trunc(options.limit ?? 250), 1), 1000);
    const fetchLimit = safeLimit + 1;
    const rows = (
      typeof options.beforeTs === 'number' && Number.isFinite(options.beforeTs)
        ? this.olderLogsByTargetStmt?.all(targetId, Math.trunc(options.beforeTs), fetchLimit) ?? []
        : this.recentLogsByTargetStmt?.all(targetId, fetchLimit) ?? []
    ) as Array<{
      id: string;
      timestamp: number;
      level: ConsoleLogLevel;
      source: string;
      message: string;
    }>;

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    slice.reverse();

    return {
      targetId,
      entries: slice.map((row) => ({
        id: String(row.id),
        timestamp: Number(row.timestamp),
        level: row.level,
        source: String(row.source),
        message: String(row.message),
      })),
      hasMore,
    };
  }

  public pruneLogs(config: LogStorageConfig): { deletedLogs: number } {
    const db = this.ensureDb();
    if (config.mode === 'age') {
      const cutoff = Date.now() - Math.max(1, config.maxAgeHours) * 3_600_000;
      const deletedLogs = Number(this.pruneLogsByAgeStmt?.run(cutoff).changes ?? 0);
      return { deletedLogs };
    }

    if (config.mode === 'count') {
      const statsRow = this.logStatsStmt?.get() as { logCount: number } | undefined;
      const count = Number(statsRow?.logCount || 0);
      const maxEntries = Math.max(500, Math.trunc(config.maxEntries));
      if (count <= maxEntries) return { deletedLogs: 0 };

      let remainingToDelete = count - maxEntries;
      let deletedLogs = 0;
      db.exec('BEGIN');
      try {
        while (remainingToDelete > 0) {
          const batchSize = Math.min(remainingToDelete, 2000);
          const changes = Number(this.deleteOldestLogsBatchStmt?.run(batchSize).changes ?? 0);
          if (changes === 0) break;
          deletedLogs += changes;
          remainingToDelete -= changes;
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
        throw err;
      }
      return { deletedLogs };
    }

    // Default: size-based retention (prunes down to 90% of cap for hysteresis)
    const maxBytes = Math.max(1, config.maxSizeMb) * 1024 * 1024;
    const statsRow = this.logStatsStmt?.get() as { logSizeBytes: number } | undefined;
    let totalBytes = Number(statsRow?.logSizeBytes || 0);
    if (totalBytes <= maxBytes) return { deletedLogs: 0 };

    const targetBytes = Math.floor(maxBytes * 0.9);
    let deletedLogs = 0;
    const maxIterations = 250;

    db.exec('BEGIN');
    try {
      for (let i = 0; i < maxIterations && totalBytes > targetBytes; i += 1) {
        const changes = Number(this.deleteOldestLogsBatchStmt?.run(1000).changes ?? 0);
        if (changes === 0) break;
        deletedLogs += changes;
        const refreshed = this.logStatsStmt?.get() as { logSizeBytes: number } | undefined;
        totalBytes = Number(refreshed?.logSizeBytes || 0);
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }

    if (deletedLogs >= 5000) {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // non-fatal checkpoint failure
      }
    }
    return { deletedLogs };
  }

  public clearLogHistory(targetId?: string): number {
    const db = this.ensureDb();
    let deleted = 0;
    if (targetId && targetId !== 'all') {
      deleted = Number(this.clearLogsByTargetStmt?.run(targetId.slice(0, 64)).changes ?? 0);
    } else {
      deleted = Number(this.clearAllLogsStmt?.run().changes ?? 0);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    }
    return deleted;
  }

  public recordEmailAlertHistory(
    input: EmailAlertHistoryInput,
    maxEntries = 200
  ): EmailAlertHistoryEntry {
    this.ensureDb();
    const timestamp = Math.trunc(input.timestamp);
    const category = input.category;
    const targetId = input.targetId.slice(0, 128);
    const subject = input.subject.slice(0, 240);
    const recipients = input.recipients.slice(0, 25);
    const recipientsJson = JSON.stringify(recipients);
    const status: 'sent' | 'failed' = input.status === 'sent' ? 'sent' : 'failed';
    const isRecovery = Boolean(input.isRecovery);
    const errorMessage = input.errorMessage ? String(input.errorMessage).slice(0, 500) : null;

    const info = this.insertEmailHistoryStmt?.run(
      timestamp,
      category,
      targetId,
      subject,
      recipientsJson,
      status,
      isRecovery ? 1 : 0,
      errorMessage
    );

    const safeMax = Math.min(Math.max(Math.trunc(maxEntries), 20), 2000);
    this.pruneEmailHistoryStmt?.run(safeMax);

    return {
      id: Number(info?.lastInsertRowid ?? 0),
      timestamp,
      category,
      targetId,
      subject,
      recipients,
      status,
      isRecovery,
      errorMessage,
    };
  }

  public getEmailAlertHistory(limit = 200): EmailAlertHistoryEntry[] {
    this.ensureDb();
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 500);
    const rows = (this.listEmailHistoryStmt?.all(safeLimit) ?? []) as Array<{
      id: number;
      timestamp: number;
      category: EmailAlertCategory | 'test';
      target_id: string;
      subject: string;
      recipients: string;
      status: 'sent' | 'failed';
      is_recovery: number;
      error_message: string | null;
    }>;

    return rows.map((row) => {
      let recipients: string[] = [];
      try {
        const parsed = JSON.parse(row.recipients);
        if (Array.isArray(parsed)) {
          recipients = parsed.map((r) => String(r));
        }
      } catch {
        recipients = row.recipients ? [row.recipients] : [];
      }
      return {
        id: Number(row.id),
        timestamp: Number(row.timestamp),
        category: row.category,
        targetId: String(row.target_id),
        subject: String(row.subject),
        recipients,
        status: row.status === 'sent' ? 'sent' : 'failed',
        isRecovery: Number(row.is_recovery) === 1,
        errorMessage: row.error_message ? String(row.error_message) : null,
      };
    });
  }

  public clearEmailAlertHistory(): number {
    this.ensureDb();
    return Number(this.clearEmailHistoryStmt?.run().changes ?? 0);
  }

  private readDbSizeBytes(): number {
    let dbSizeBytes = 0;
    try {
      dbSizeBytes += fsSync.statSync(DB_PATH).size;
    } catch {
      // ignore
    }
    try {
      dbSizeBytes += fsSync.statSync(`${DB_PATH}-wal`).size;
    } catch {
      // ignore if no WAL sidecar
    }
    return dbSizeBytes;
  }

  public getLogStorageStats(config: LogStorageConfig): LogStorageStats {
    this.ensureDb();
    const row = this.logStatsStmt?.get() as {
      logCount: number;
      targetCount: number;
      logSizeBytes: number;
      oldestTimestamp: number | null;
      newestTimestamp: number | null;
    };

    return {
      ...config,
      logCount: Number(row?.logCount || 0),
      targetCount: Number(row?.targetCount || 0),
      logSizeBytes: Number(row?.logSizeBytes || 0),
      dbSizeBytes: this.readDbSizeBytes(),
      oldestTimestamp:
        row?.oldestTimestamp !== null && row?.oldestTimestamp !== undefined
          ? Number(row.oldestTimestamp)
          : null,
      newestTimestamp:
        row?.newestTimestamp !== null && row?.newestTimestamp !== undefined
          ? Number(row.newestTimestamp)
          : null,
    };
  }

  public getStorageStats(config: {
    sqliteEnabled: boolean;
    retentionHours: number;
  }): SqliteStorageStats {
    this.ensureDb();
    const row = this.storageStatsStmt?.get() as {
      sampleCount: number;
      serverCount: number;
      oldestTimestamp: number | null;
      newestTimestamp: number | null;
    };

    return {
      sqliteEnabled: config.sqliteEnabled,
      retentionHours: config.retentionHours,
      sampleCount: Number(row?.sampleCount || 0),
      serverCount: Number(row?.serverCount || 0),
      dbSizeBytes: this.readDbSizeBytes(),
      oldestTimestamp: row?.oldestTimestamp !== null && row?.oldestTimestamp !== undefined ? Number(row.oldestTimestamp) : null,
      newestTimestamp: row?.newestTimestamp !== null && row?.newestTimestamp !== undefined ? Number(row.newestTimestamp) : null,
    };
  }

  public close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // ignore close errors during shutdown
    } finally {
      this.db = null;
      this.insertLatencyStmt = null;
      this.insertMetricStmt = null;
      this.pruneLatencyStmt = null;
      this.pruneMetricsStmt = null;
      this.recentProxyHistoryStmt = null;
      this.summaryAllStmt = null;
      this.summaryServerStmt = null;
      this.rawSeriesStmt = null;
      this.bucketAllStmt = null;
      this.bucketServerStmt = null;
      this.clearByServerStmt = null;
      this.clearAllStmt = null;
      this.storageStatsStmt = null;
      this.insertConsoleLogStmt = null;
      this.recentLogsByTargetStmt = null;
      this.olderLogsByTargetStmt = null;
      this.logStatsStmt = null;
      this.pruneLogsByAgeStmt = null;
      this.deleteOldestLogsBatchStmt = null;
      this.clearLogsByTargetStmt = null;
      this.clearAllLogsStmt = null;
      this.insertEmailHistoryStmt = null;
      this.listEmailHistoryStmt = null;
      this.pruneEmailHistoryStmt = null;
      this.clearEmailHistoryStmt = null;
    }
  }
}

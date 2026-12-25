import fs from 'fs';
import path from 'path';
import os from 'os';
import { getDb, getDatabasePath, runDatabaseMaintenance } from '../db/index';

export interface StorageTableCount {
  name: string;
  rows: number;
}

export interface StorageReport {
  dbPath: string;
  dbSizeBytes: number;
  walSizeBytes: number;
  shmSizeBytes: number;
  totalDbBytes: number;
  appDataDir: string;
  appDataSizeBytes: number;
  appDataFileCount: number;
  tableCounts: StorageTableCount[];
  processMemory: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  };
  systemMemory: {
    total: number;
    free: number;
  };
  uptimeMs: number;
  timestamp: number;
}

export interface StorageCleanupResult {
  action: string;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  maintenance: Record<string, unknown> | null;
  error?: string;
}

const TRANSIENT_TABLES = [
  'job_queue',
  'sensory_buffer',
  'cache_entries',
  'tool_versions',
  'vec_store',
  'audit_logs',
  'profiles',
  'conversation_turns',
];

function safeStatSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function tableExists(database: any, tableName: string): boolean {
  try {
    return Boolean(
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tableName),
    );
  } catch {
    return false;
  }
}

function rowCount(database: any, tableName: string): number {
  try {
    const row = database.prepare(`SELECT COUNT(*) AS c FROM "${tableName}"`).get() as { c: number };
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

function scanDirectory(dirPath: string, maxFiles = 5000): { size: number; files: number } {
  let size = 0;
  let files = 0;
  const stack: string[] = [dirPath];
  const seen = new Set<string>();
  while (stack.length > 0 && files < maxFiles) {
    const current = stack.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files >= maxFiles) break;
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          const st = fs.statSync(full);
          size += st.size;
          files += 1;
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return { size, files };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

export function getStorageReport(): StorageReport {
  const dbPath = getDatabasePath();
  const dbSizeBytes = safeStatSize(dbPath);
  const walSizeBytes = safeStatSize(`${dbPath}-wal`);
  const shmSizeBytes = safeStatSize(`${dbPath}-shm`);

  const tableCounts: StorageTableCount[] = [];
  try {
    const database = getDb();
    for (const name of TRANSIENT_TABLES) {
      if (tableExists(database, name)) {
        tableCounts.push({ name, rows: rowCount(database, name) });
      }
    }
  } catch {
    // DB may be unavailable (e.g. unit tests); leave counts empty.
  }

  const appDataDir = path.dirname(dbPath);
  const scanned = scanDirectory(appDataDir);

  const mem = process.memoryUsage();

  return {
    dbPath,
    dbSizeBytes,
    walSizeBytes,
    shmSizeBytes,
    totalDbBytes: dbSizeBytes + walSizeBytes + shmSizeBytes,
    appDataDir,
    appDataSizeBytes: scanned.size,
    appDataFileCount: scanned.files,
    tableCounts,
    processMemory: {
      rss: mem.rss,
      heapTotal: mem.heapTotal,
      heapUsed: mem.heapUsed,
      external: mem.external,
      arrayBuffers: mem.arrayBuffers ?? 0,
    },
    systemMemory: {
      total: os.totalmem(),
      free: os.freemem(),
    },
    uptimeMs: Math.round(process.uptime() * 1000),
    timestamp: Date.now(),
  };
}

export function runStorageCleanup(action: string): StorageCleanupResult {
  const dbPath = getDatabasePath();
  const beforeBytes = safeStatSize(dbPath) + safeStatSize(`${dbPath}-wal`) + safeStatSize(`${dbPath}-shm`);

  let maintenance: Record<string, unknown> | null = null;
  let error: string | undefined;

  try {
    const database = getDb();
    switch (action) {
      case 'maintain': {
        maintenance = runDatabaseMaintenance(database) as unknown as Record<string, unknown>;
        break;
      }
      case 'vacuum': {
        database.pragma('incremental_vacuum(1000)');
        database.pragma('wal_checkpoint(TRUNCATE)');
        maintenance = { vacuum: true, walCheckpoint: true };
        break;
      }
      case 'clear-cache': {
        if (tableExists(database, 'cache_entries')) {
          const changes = database.prepare('DELETE FROM cache_entries').run().changes;
          maintenance = { cacheEntriesDeleted: changes };
        } else {
          maintenance = { cacheEntriesDeleted: 0, note: 'cache_entries table not present' };
        }
        database.pragma('incremental_vacuum(200)');
        database.pragma('wal_checkpoint(TRUNCATE)');
        break;
      }
      case 'clear-jobs': {
        if (tableExists(database, 'job_queue')) {
          const changes = database
            .prepare("DELETE FROM job_queue WHERE status IN ('completed', 'failed')")
            .run().changes;
          maintenance = { jobQueueDeleted: changes };
        } else {
          maintenance = { jobQueueDeleted: 0, note: 'job_queue table not present' };
        }
        database.pragma('incremental_vacuum(200)');
        database.pragma('wal_checkpoint(TRUNCATE)');
        break;
      }
      case 'clear-sensory': {
        if (tableExists(database, 'sensory_buffer')) {
          const changes = database.prepare('DELETE FROM sensory_buffer').run().changes;
          maintenance = { sensoryBufferDeleted: changes };
        } else {
          maintenance = { sensoryBufferDeleted: 0, note: 'sensory_buffer table not present' };
        }
        database.pragma('incremental_vacuum(200)');
        database.pragma('wal_checkpoint(TRUNCATE)');
        break;
      }
      default:
        throw new Error(`Unknown cleanup action: ${action}`);
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const afterBytes = safeStatSize(dbPath) + safeStatSize(`${dbPath}-wal`) + safeStatSize(`${dbPath}-shm`);

  return {
    action,
    beforeBytes,
    afterBytes,
    freedBytes: Math.max(0, beforeBytes - afterBytes),
    maintenance,
    error,
  };
}

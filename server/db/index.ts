import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { logger } from '../observability/logger';
import { EMBEDDED_SCHEMA } from './embeddedSchema';

export function getDatabasePath(): string {
  if (process.env.TERRANOETIS_DB_PATH) {
    return process.env.TERRANOETIS_DB_PATH;
  }

  // 1. In dev mode or when running inside source repo, use local realtime.db
  const localDb = path.resolve(import.meta.dirname, '..', 'realtime.db');
  const projectPackage = path.resolve(import.meta.dirname, '..', '..', 'package.json');
  if (fs.existsSync(projectPackage) && (fs.existsSync(localDb) || process.env.NODE_ENV !== 'production')) {
    return localDb;
  }

  // 2. In packaged production app, store in OS Application Data directory
  const platform = process.platform;
  let baseDir: string;
  if (platform === 'darwin') {
    baseDir = path.join(os.homedir(), 'Library', 'Application Support', 'Terranoetis');
  } else if (platform === 'win32') {
    baseDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming', 'Terranoetis');
  } else {
    baseDir = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share', 'terranoetis');
  }

  try {
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  } catch { /* ignore directory creation errors */ }

  return path.join(baseDir, 'realtime.db');
}

export function getSchemaSql(): string {
  const candidates = [
    path.resolve(import.meta.dirname, 'schema.sql'),
    path.resolve(import.meta.dirname, 'db/schema.sql'),
    path.resolve(import.meta.dirname, '../server/db/schema.sql'),
    path.resolve(import.meta.dirname, 'server/db/schema.sql'),
    path.resolve(process.cwd(), 'server/db/schema.sql'),
    path.resolve(process.cwd(), 'dist-server/schema.sql'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try {
        return fs.readFileSync(c, 'utf-8');
      } catch { /* continue */ }
    }
  }
  return EMBEDDED_SCHEMA;
}

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;

  const dbPath = getDatabasePath();
  db = new Database(dbPath);

  // Cap WAL file size (16 MB) and page cache (16 MB) for low-RAM/low-SSD hosts.
  // auto_vacuum=INCREMENTAL applies on fresh DBs and after any one-time VACUUM.
  db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('journal_size_limit = 16777216');
  db.pragma('cache_size = -16000');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  runMigrations(db);
  runDatabaseMaintenance(db);

  return db;
}

export interface DbMaintenanceResult {
  jobQueueDeleted: number;
  jobQueueStaleFailed: number;
  sensoryBufferDeleted: number;
  toolVersionsDeleted: number;
  cacheEntriesDeleted: number;
}

function tableExists(database: Database.Database, tableName: string): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName),
  );
}

/**
 * Keeps SQLite disk footprint bounded by pruning transient operational tables,
 * deduplicating historical tool snapshots, reclaiming freed pages incrementally,
 * and truncating the WAL file. Safe on partial schemas (e.g. unit tests).
 */
export function runDatabaseMaintenance(
  database?: Database.Database,
  opts?: { jobMaxAgeHours?: number; jobMaxRows?: number; sensoryWindowHours?: number; keepToolVersions?: number },
): DbMaintenanceResult {
  const target = database ?? db;
  const result: DbMaintenanceResult = {
    jobQueueDeleted: 0,
    jobQueueStaleFailed: 0,
    sensoryBufferDeleted: 0,
    toolVersionsDeleted: 0,
    cacheEntriesDeleted: 0,
  };
  if (!target) return result;

  const jobMaxAgeHours = opts?.jobMaxAgeHours ?? 24;
  const jobMaxRows = opts?.jobMaxRows ?? 500;
  const sensoryWindowHours = opts?.sensoryWindowHours ?? 24;
  const keepToolVersions = opts?.keepToolVersions ?? 3;

  try {
    if (tableExists(target, 'job_queue')) {
      result.jobQueueStaleFailed = target.prepare(`
        UPDATE job_queue
        SET status = 'failed', processed_at = datetime('now'), error = COALESCE(error, 'Stale running job recovered')
        WHERE status = 'running' AND scheduled_at < datetime('now', '-1 hour')
      `).run().changes;

      result.jobQueueDeleted += target.prepare(`
        DELETE FROM job_queue
        WHERE status IN ('completed', 'failed')
          AND COALESCE(processed_at, created_at) < datetime('now', ?)
      `).run(`-${jobMaxAgeHours} hours`).changes;

      result.jobQueueDeleted += target.prepare(`
        DELETE FROM job_queue
        WHERE id IN (
          SELECT id FROM job_queue
          WHERE status IN ('completed', 'failed')
          ORDER BY id DESC
          LIMIT -1 OFFSET ?
        )
      `).run(jobMaxRows).changes;
    }

    if (tableExists(target, 'sensory_buffer')) {
      const cutoffMs = Date.now() - sensoryWindowHours * 3600000;
      result.sensoryBufferDeleted = target.prepare(
        'DELETE FROM sensory_buffer WHERE timestamp < ?',
      ).run(cutoffMs).changes;
    }

    if (tableExists(target, 'tool_versions')) {
      result.toolVersionsDeleted = target.prepare(`
        DELETE FROM tool_versions
        WHERE id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY tool_name ORDER BY version DESC) AS rn
            FROM tool_versions
          ) WHERE rn <= ?
        )
      `).run(keepToolVersions).changes;
    }

    if (tableExists(target, 'cache_entries')) {
      result.cacheEntriesDeleted = target.prepare(
        "DELETE FROM cache_entries WHERE expires_at < datetime('now')",
      ).run().changes;
    }

    const totalChanged =
      result.jobQueueDeleted +
      result.sensoryBufferDeleted +
      result.toolVersionsDeleted +
      result.cacheEntriesDeleted;

    if (totalChanged > 0) {
      target.pragma('incremental_vacuum(200)');
      target.pragma('wal_checkpoint(TRUNCATE)');
      logger.info(result, '[DB] Maintenance pruned transient rows and checkpointed WAL');
    }
  } catch (err) {
    logger.warn({ err }, '[DB] Maintenance pass skipped or partially failed');
  }

  return result;
}

export function closeDb(): void {
  if (db) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch { /* ignore on read-only/closing connections */ }
    db.close();
    db = null;
  }
}

function runMigrations(database: Database.Database): void {
  const schema = getSchemaSql();

  const currentVersion = database.pragma('user_version', { simple: true }) as number;

  if (currentVersion < 1) {
    database.exec(schema);
    database.pragma('user_version = 1');
    logger.info('[DB] Migrated to schema v1');
  }

  // v2: Add password_hash and role columns to users table for real authentication.
  // Uses table-info introspection to be idempotent (works on fresh and existing DBs).
  if (currentVersion < 2) {
    const userCols = (database.prepare("PRAGMA table_info(users)").all() as { name: string }[]).map(c => c.name);
    if (!userCols.includes('password_hash')) {
      database.exec('ALTER TABLE users ADD COLUMN password_hash TEXT NOT NULL DEFAULT \'\'');
      logger.info('[DB] Added users.password_hash column');
    }
    if (!userCols.includes('role')) {
      database.exec('ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT \'user\'');
      logger.info('[DB] Added users.role column');
    }
    if (!userCols.includes('last_login_at')) {
      database.exec('ALTER TABLE users ADD COLUMN last_login_at TEXT');
      logger.info('[DB] Added users.last_login_at column');
    }
    if (!userCols.includes('failed_attempts')) {
      database.exec('ALTER TABLE users ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0');
      logger.info('[DB] Added users.failed_attempts column');
    }
    if (!userCols.includes('locked_until')) {
      database.exec('ALTER TABLE users ADD COLUMN locked_until TEXT');
      logger.info('[DB] Added users.locked_until column');
    }
    database.pragma('user_version = 2');
    logger.info('[DB] Migrated to schema v2');
  }

  // v3: Enterprise API-key hygiene — purge per-user vault keys stored in
  // profiles.json_data.api_vault. Keys are now resolved from the server .env
  // only (server/routes/vault.ts was removed); any keys persisted in the DB
  // from earlier deployments are stale secrets and must not survive.
  if (currentVersion < 3) {
    const profilesExist = (database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='profiles'").get());
    if (profilesExist) {
      const rows = database.prepare('SELECT user_id, json_data FROM profiles').all() as { user_id: string; json_data: string }[];
      const stripVault = database.prepare('UPDATE profiles SET json_data = ?, updated_at = datetime(\'now\') WHERE user_id = ?');
      let purged = 0;
      for (const row of rows) {
        try {
          const data = JSON.parse(row.json_data || '{}') as Record<string, unknown>;
          if (data && typeof data === 'object' && data.api_vault) {
            delete data.api_vault;
            stripVault.run(JSON.stringify(data), row.user_id);
            purged++;
          }
        } catch {
          /* skip unparseable rows */
        }
      }
      if (purged > 0) logger.info(`[DB] Purged stored API vault keys from ${purged} profile(s)`);
    }
    database.pragma('user_version = 3');
    logger.info('[DB] Migrated to schema v3 (env-only API keys, vault purged)');
  }

  // v4: Ensure idx_vec_store_type_id is UNIQUE so semantic cache ON CONFLICT(entity_type, entity_id) succeeds
  if (currentVersion < 4) {
    try {
      database.exec('DROP INDEX IF EXISTS idx_vec_store_type_id;');
      database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vec_store_type_id ON vec_store(entity_type, entity_id);');
      logger.info('[DB] Created unique index idx_vec_store_type_id on vec_store(entity_type, entity_id)');
    } catch (e) {
      logger.warn({ err: e }, '[DB] Failed to create unique index on vec_store');
    }
    database.pragma('user_version = 4');
  }

  // Tables added after v1 may be missing in existing databases.
  // Re-run any CREATE TABLE IF NOT EXISTS statements for tables that don't exist yet.
  const existingTables = new Set(
    (database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name)
  );
  for (const stmt of extractCreateTableStmts(schema)) {
    if (!existingTables.has(stmt.tableName)) {
      try {
        database.exec(stmt.sql);
        logger.info(`[DB] Created missing table: ${stmt.tableName}`);
      } catch (err) {
        logger.warn({ err }, `[DB] Failed to create table: ${stmt.tableName}`);
      }
    }
  }
}

function extractCreateTableStmts(schema: string): { tableName: string; sql: string }[] {
  const results: { tableName: string; sql: string }[] = [];
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(/gi;
  while (true) {
    const match = re.exec(schema);
    if (!match) break;
    const tableName = match[1];
    const start = match.index;
    // Find the matching closing parenthesis + semicolon
    let depth = 0;
    let end = start;
    for (let i = start; i < schema.length; i++) {
      if (schema[i] === '(') depth++;
      else if (schema[i] === ')') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    // Include trailing semicolon if present
    let sql = schema.slice(start, end);
    const after = schema.slice(end).trimStart();
    if (after.startsWith(';')) sql += ';';
    results.push({ tableName, sql });
  }
  return results;
}


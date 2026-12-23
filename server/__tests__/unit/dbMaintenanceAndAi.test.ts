import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runDatabaseMaintenance } from '../../db/index';
import { buildLlamaServerArgs } from '../../localAiManager';

describe('buildLlamaServerArgs', () => {
  const prevEnv = process.env.LLAMA_CONTEXT_SIZE;

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.LLAMA_CONTEXT_SIZE;
    else process.env.LLAMA_CONTEXT_SIZE = prevEnv;
  });

  it('uses -c 2048 and q8_0 KV cache quantization on <= 8.5 GB hosts', () => {
    delete process.env.LLAMA_CONTEXT_SIZE;
    const args = buildLlamaServerArgs('/tmp/model.gguf', 11436, {
      ramTotalGb: 8.0,
      deviceTier: 'compact',
    });
    expect(args).toContain('-c');
    expect(args[args.indexOf('-c') + 1]).toBe('2048');
    expect(args).toContain('-ctk');
    expect(args[args.indexOf('-ctk') + 1]).toBe('q8_0');
    expect(args).toContain('-ctv');
    expect(args[args.indexOf('-ctv') + 1]).toBe('q8_0');
  });

  it('scales context up on 16 GB and 32 GB hosts and attaches mmproj when present', () => {
    delete process.env.LLAMA_CONTEXT_SIZE;
    const std = buildLlamaServerArgs('/tmp/m.gguf', 11436, {
      ramTotalGb: 16.0,
      deviceTier: 'standard',
    });
    expect(std[std.indexOf('-c') + 1]).toBe('4096');
    expect(std).not.toContain('-ctk');

    const hi = buildLlamaServerArgs(
      '/tmp/v.gguf',
      11436,
      { ramTotalGb: 32.0, deviceTier: 'high-performance' },
      '/tmp/mmproj-v.gguf',
    );
    expect(hi[hi.indexOf('-c') + 1]).toBe('8192');
    expect(hi).toContain('--mmproj');
    expect(hi).toContain('/tmp/mmproj-v.gguf');
  });

  it('respects LLAMA_CONTEXT_SIZE override', () => {
    process.env.LLAMA_CONTEXT_SIZE = '1024';
    const args = buildLlamaServerArgs('/tmp/m.gguf', 11436, {
      ramTotalGb: 16.0,
      deviceTier: 'standard',
    });
    expect(args[args.indexOf('-c') + 1]).toBe('1024');
  });
});

describe('runDatabaseMaintenance', () => {
  let memDb: Database.Database;

  beforeEach(() => {
    memDb = new Database(':memory:');
    memDb.pragma('auto_vacuum = INCREMENTAL');
    memDb.exec(`
      CREATE TABLE job_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        scheduled_at TEXT NOT NULL DEFAULT (datetime('now')),
        processed_at TEXT,
        error TEXT
      );
      CREATE TABLE sensory_buffer (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL
      );
      CREATE TABLE tool_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool_name TEXT NOT NULL,
        version INTEGER NOT NULL,
        schema_json TEXT NOT NULL
      );
      CREATE TABLE cache_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        expires_at TEXT NOT NULL
      );
    `);
  });

  afterEach(() => {
    memDb.close();
  });

  it('prunes stale jobs, expired sensory rows, duplicate tool versions, and expired caches', () => {
    memDb.prepare("INSERT INTO job_queue (type, status, scheduled_at) VALUES ('old_run', 'running', datetime('now', '-3 hours'))").run();
    for (let i = 0; i < 6; i++) {
      memDb.prepare("INSERT INTO job_queue (type, status, processed_at) VALUES ('done', 'completed', datetime('now', '-48 hours'))").run();
    }
    memDb.prepare("INSERT INTO job_queue (type, status, processed_at) VALUES ('recent', 'completed', datetime('now'))").run();

    memDb.prepare('INSERT INTO sensory_buffer (id, timestamp) VALUES (?, ?)').run('old', Date.now() - 48 * 3600000);
    memDb.prepare('INSERT INTO sensory_buffer (id, timestamp) VALUES (?, ?)').run('new', Date.now());

    for (let v = 1; v <= 5; v++) {
      memDb.prepare("INSERT INTO tool_versions (tool_name, version, schema_json) VALUES ('timezone', ?, '{}')").run(v);
    }

    memDb.prepare("INSERT INTO cache_entries (expires_at) VALUES (datetime('now', '-1 hour'))").run();
    memDb.prepare("INSERT INTO cache_entries (expires_at) VALUES (datetime('now', '+1 hour'))").run();

    const res = runDatabaseMaintenance(memDb, {
      jobMaxAgeHours: 24,
      jobMaxRows: 500,
      sensoryWindowHours: 24,
      keepToolVersions: 3,
    });

    expect(res.jobQueueStaleFailed).toBe(1);
    expect(res.jobQueueDeleted).toBe(6); // 6 old rows; newly recovered stale job retained 24h for inspection
    expect(res.sensoryBufferDeleted).toBe(1);
    expect(res.toolVersionsDeleted).toBe(2);
    expect(res.cacheEntriesDeleted).toBe(1);

    expect((memDb.prepare('SELECT COUNT(*) as c FROM job_queue').get() as { c: number }).c).toBe(2);
    expect((memDb.prepare('SELECT COUNT(*) as c FROM sensory_buffer').get() as { c: number }).c).toBe(1);
    expect((memDb.prepare('SELECT COUNT(*) as c FROM tool_versions').get() as { c: number }).c).toBe(3);
    expect((memDb.prepare('SELECT COUNT(*) as c FROM cache_entries').get() as { c: number }).c).toBe(1);
  });
});

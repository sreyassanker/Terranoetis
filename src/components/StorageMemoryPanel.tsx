import React, { useCallback, useEffect, useState } from 'react';
import {
  HardDrive, Database, Cpu, RefreshCw, Trash2, Activity, Server, MemoryStick,
} from 'lucide-react';
import Panel from '@/components/ui/Panel';

interface TableCount { name: string; rows: number; }
interface StorageReport {
  dbPath: string;
  dbSizeBytes: number;
  walSizeBytes: number;
  shmSizeBytes: number;
  totalDbBytes: number;
  appDataDir: string;
  appDataSizeBytes: number;
  appDataFileCount: number;
  tableCounts: TableCount[];
  processMemory: { rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers: number; };
  systemMemory: { total: number; free: number; };
  uptimeMs: number;
  timestamp: number;
}
interface CleanupResult {
  action: string;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  maintenance: Record<string, unknown> | null;
  error?: string;
}

const API = '/api/storage';

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function fmtMs(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

export interface StorageMemoryPanelProps {
  show: boolean;
  onClose: () => void;
  zIndex?: number;
}

export default function StorageMemoryPanel({ show, onClose, zIndex }: StorageMemoryPanelProps) {
  const [report, setReport] = useState<StorageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const [clientHeap, setClientHeap] = useState<{ used: number; total: number; limit: number } | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API}/status`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setReport(await res.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load storage status');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!show) return;
    void refresh();
    const t = setInterval(() => { void refresh(); }, 15000);
    return () => clearInterval(t);
  }, [show, refresh]);

  useEffect(() => {
    if (!show) return;
    const update = () => {
      const m = (performance as any).memory;
      if (m) setClientHeap({ used: m.usedJSHeapSize, total: m.totalJSHeapSize, limit: m.jsHeapSizeLimit });
    };
    update();
    const t = setInterval(update, 5000);
    return () => clearInterval(t);
  }, [show]);

  const runAction = useCallback(async (action: string) => {
    if (busyAction) return;
    setBusyAction(action);
    setResult(null);
    setError(null);
    try {
      const res = await fetch(`${API}/cleanup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setResult(data as CleanupResult);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Cleanup failed');
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, refresh]);

  if (!show) return null;

  const heapPct = report ? Math.round((report.processMemory.heapUsed / Math.max(1, report.processMemory.heapTotal)) * 100) : 0;
  const sysPct = report ? Math.round(((report.systemMemory.total - report.systemMemory.free) / Math.max(1, report.systemMemory.total)) * 100) : 0;

  return (
    <div
      style={{
        position: 'absolute', top: 60, right: 10, zIndex, width: 520,
        maxWidth: 'calc(100vw - 20px)', maxHeight: 'calc(100vh - 92px)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
      }}
    >
    <Panel
      title="STORAGE & MEMORY"
      icon={<HardDrive size={16} />}
      accentColor="#a78bfa"
      iconColor="#c4b5fd"
      titleColor="#ddd6fe"
      onClose={onClose}
      style={{ width: '100%', maxHeight: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
    >
      <div data-testid="storage-panel" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontSize: 10, color: 'var(--text-dim)' }}>
            Monitor disk footprint and memory. Refreshes every 15 s.
          </div>
          <button
            data-testid="storage-refresh"
            onClick={() => void refresh()}
            disabled={loading}
            style={{ background: 'none', border: '1px solid var(--border)', color: '#c4b5fd', cursor: 'pointer', fontSize: 10, padding: '3px 8px', borderRadius: 4, display: 'flex', alignItems: 'center', gap: 4 }}
          >
            <RefreshCw size={10} className={loading ? 'spin' : ''} /> Refresh
          </button>
        </div>

        {loading && !report && <div data-testid="storage-loading" style={{ textAlign: 'center', color: 'var(--text-dim)', padding: 20, fontSize: 10 }}>Loading storage status…</div>}
        {error && <div data-testid="storage-error" style={{ color: '#ef4444', fontSize: 10, padding: 8, border: '1px solid rgba(239,68,68,0.3)', borderRadius: 6 }}>{error}</div>}

        {report && (
          <>
            {/* Storage overview */}
            <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <Database size={12} color="#c4b5fd" />
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Storage</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 10 }}>
                <Metric label="Database file" testid="storage-db-size" value={fmtBytes(report.dbSizeBytes)} sub={report.dbPath} />
                <Metric label="WAL file" testid="storage-wal-size" value={fmtBytes(report.walSizeBytes)} sub="write-ahead log" />
                <Metric label="Total DB" testid="storage-total-size" value={fmtBytes(report.totalDbBytes)} sub="db + wal + shm" />
                <Metric label="App data dir" testid="storage-dir-size" value={fmtBytes(report.appDataSizeBytes)} sub={`${report.appDataFileCount} files`} />
              </div>
              <div data-testid="storage-db-path" style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 6, wordBreak: 'break-all', fontFamily: 'monospace' }}>
                {report.dbPath}
              </div>
            </section>

            {/* Table counts */}
            <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                <Server size={12} color="#c4b5fd" />
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Database tables</span>
              </div>
              {report.tableCounts.length === 0 ? (
                <div style={{ fontSize: 10, color: 'var(--text-dim)' }}>No tables reported.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {report.tableCounts.map(t => (
                    <div key={t.name} data-testid={`storage-table-${t.name}`} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--text-secondary)', padding: '2px 0', borderBottom: '1px solid var(--border)' }}>
                      <span style={{ fontFamily: 'monospace' }}>{t.name}</span>
                      <span>{t.rows.toLocaleString('en-US')} rows</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Memory */}
            <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <MemoryStick size={12} color="#c4b5fd" />
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Memory</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 10, marginBottom: 8 }}>
                <Metric label="Heap used" testid="storage-memory-heap-used" value={fmtBytes(report.processMemory.heapUsed)} sub={`${heapPct}% of heap`} />
                <Metric label="Heap total" testid="storage-memory-heap-total" value={fmtBytes(report.processMemory.heapTotal)} sub="allocated" />
                <Metric label="RSS" testid="storage-memory-rss" value={fmtBytes(report.processMemory.rss)} sub="resident set" />
                <Metric label="Array buffers" testid="storage-memory-arraybuffers" value={fmtBytes(report.processMemory.arrayBuffers)} sub="native" />
              </div>
              <div style={{ fontSize: 10, color: 'var(--text-secondary)', marginBottom: 4 }}>
                System: {fmtBytes(report.systemMemory.total - report.systemMemory.free)} / {fmtBytes(report.systemMemory.total)} used ({sysPct}%)
              </div>
              <div data-testid="storage-memory-system-total" style={{ fontSize: 9, color: 'var(--text-dim)' }}>
                Free {fmtBytes(report.systemMemory.free)} · Uptime {fmtMs(report.uptimeMs)}
              </div>
              {clientHeap && (
                <div data-testid="storage-client-heap" style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 4 }}>
                  Browser heap: {fmtBytes(clientHeap.used)} / {fmtBytes(clientHeap.total)} (limit {fmtBytes(clientHeap.limit)})
                </div>
              )}
            </section>

            {/* Actions */}
            <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <Activity size={12} color="#c4b5fd" />
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Cleanup actions</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <ActionBtn testid="storage-action-maintain" label="Run maintenance" desc="Prune old jobs, sensory buffer, cache, tool versions; checkpoint WAL." busy={busyAction === 'maintain'} onClick={() => void runAction('maintain')} />
                <ActionBtn testid="storage-action-vacuum" label="Vacuum database" desc="Reclaim freed pages and truncate the WAL file." busy={busyAction === 'vacuum'} onClick={() => void runAction('vacuum')} />
                <ActionBtn testid="storage-action-clear-cache" label="Clear cache entries" desc="Delete all cached API responses." busy={busyAction === 'clear-cache'} onClick={() => void runAction('clear-cache')} />
                <ActionBtn testid="storage-action-clear-jobs" label="Clear completed jobs" desc="Delete completed and failed job-queue rows." busy={busyAction === 'clear-jobs'} onClick={() => void runAction('clear-jobs')} />
                <ActionBtn testid="storage-action-clear-sensory" label="Clear sensory buffer" desc="Delete all buffered sensory events." busy={busyAction === 'clear-sensory'} onClick={() => void runAction('clear-sensory')} />
              </div>
              {busyAction && <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 6 }}>Running {busyAction}…</div>}
              {result && (
                <div data-testid="storage-result" style={{ marginTop: 8, fontSize: 10, color: '#34d399', padding: 6, border: '1px solid rgba(52,211,153,0.3)', borderRadius: 6 }}>
                  {result.action}: freed {fmtBytes(result.freedBytes)} ({fmtBytes(result.beforeBytes)} → {fmtBytes(result.afterBytes)})
                  {result.maintenance && <div style={{ color: 'var(--text-dim)', marginTop: 2, fontFamily: 'monospace', fontSize: 9 }}>{JSON.stringify(result.maintenance)}</div>}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </Panel>
    </div>
  );
}

function Metric({ label, value, sub, testid }: { label: string; value: string; sub?: string; testid?: string }) {
  return (
    <div style={{ background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 8px' }}>
      <div style={{ fontSize: 9, color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
      <div data-testid={testid} style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', marginTop: 2 }}>{value}</div>
      {sub && <div style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 1 }}>{sub}</div>}
    </div>
  );
}

function ActionBtn({ testid, label, desc, busy, onClick }: { testid: string; label: string; desc: string; busy: boolean; onClick: () => void }) {
  return (
    <button
      data-testid={testid}
      onClick={onClick}
      disabled={busy}
      style={{
        textAlign: 'left', padding: '8px 10px', borderRadius: 6, cursor: busy ? 'wait' : 'pointer',
        background: 'var(--input-bg)', border: '1px solid var(--border)', color: 'var(--text)', fontFamily: 'inherit',
        display: 'flex', alignItems: 'center', gap: 8, opacity: busy ? 0.6 : 1,
      }}
    >
      <Trash2 size={12} color="#c4b5fd" />
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 11, fontWeight: 600 }}>{label}</div>
        <div style={{ fontSize: 9, color: 'var(--text-dim)' }}>{desc}</div>
      </div>
    </button>
  );
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Newspaper, RefreshCw, Loader2, AlertTriangle, ExternalLink, MapPin } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { authHeaders } from '@/context/AuthContext';
import { openContentFromClick } from '@/store/contentViewerStore';

interface Bbox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

interface Props {
  show: boolean;
  onClose: () => void;
  zIndex?: number;
  studyAreaBbox?: Bbox | null;
}

type Severity = 'high' | 'medium' | 'low' | 'info';

interface BriefingItem {
  id: string;
  title: string;
  detail: string;
  severity: Severity;
  time: string | null;
  lat: number | null;
  lon: number | null;
  url?: string;
  areaNames: string[];
}

interface BriefingSection {
  key: string;
  title: string;
  total: number;
  items: BriefingItem[];
}

interface BriefingResult {
  window: { since: string; until: string; hours: number };
  headline: string;
  sections: BriefingSection[];
  areaNames: string[];
  itemsInAreas: number;
  sources: Array<{ name: string; ok: boolean; note?: string }>;
  generatedAt: number;
}

const LAST_SEEN_KEY = 'terranoetis.briefing.lastSeen';
const MAX_BACK_MS = 7 * 24 * 60 * 60 * 1000;
const SEVERITY_COLOR: Record<Severity, string> = {
  high: '#ef4444',
  medium: '#f59e0b',
  low: '#38bdf8',
  info: '#94a3b8',
};

function readLastSeen(): number | null {
  try {
    const raw = localStorage.getItem(LAST_SEEN_KEY);
    if (!raw) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function writeLastSeen(): void {
  try {
    localStorage.setItem(LAST_SEEN_KEY, new Date().toISOString());
  } catch { /* private mode or full storage: briefing still works without the marker */ }
}

function formatLocal(iso: string | null): string {
  if (!iso) return 'time unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'time unknown';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function windowLabel(result: BriefingResult): string {
  const hours = result.window.hours;
  if (hours >= 47) return `Last ${(hours / 24).toFixed(1)} days (capped at 7 days)`;
  return `Last ${hours} hours`;
}

export default React.memo(function DailyBriefingPanel({ show, onClose, zIndex = 110, studyAreaBbox }: Props) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BriefingResult | null>(null);
  const [sinceText, setSinceText] = useState<string | null>(null);
  const windowSinceRef = useRef<string | null>(null);
  const startedRef = useRef(false);

  const loadBriefing = useCallback(async (sinceIso: string | null, bbox: Bbox | null) => {
    setLoading(true);
    setError(null);
    try {
      // The backend may still be starting on first open (desktop app) or the
      // token may not be ready yet. Retry a few times before giving up.
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const resp = await fetch('/api/briefing', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              since: sinceIso ?? undefined,
              areas: bbox ? [{ name: 'Active study area', ...bbox }] : [],
            }),
          });
          const data = await resp.json().catch(() => null);
          if (!resp.ok) {
            setError(data?.error || `Briefing failed (HTTP ${resp.status}).`);
            return;
          }
          setResult(data as BriefingResult);
          writeLastSeen();
          return;
        } catch (err: unknown) {
          if (attempt < 3) {
            await new Promise(resolve => setTimeout(resolve, 1200 * (attempt + 1)));
            continue;
          }
          setError(`Could not reach the server: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  // Build the briefing once when the panel first opens. Capture the previous
  // open time before the request, then the server stores the new one.
  useEffect(() => {
    if (!show) return;
    if (!startedRef.current) {
      startedRef.current = true;
      const last = readLastSeen();
      const now = Date.now();
      const usable = last !== null && last < now && last >= now - MAX_BACK_MS ? last : null;
      const sinceIso = usable !== null ? new Date(usable).toISOString() : null;
      windowSinceRef.current = sinceIso;
      setSinceText(usable !== null ? new Date(usable).toISOString() : null);
      void loadBriefing(sinceIso, studyAreaBbox ?? null);
    }
  }, [show, loadBriefing, studyAreaBbox]);

  const handleRefresh = useCallback(() => {
    if (loading) return;
    void loadBriefing(windowSinceRef.current, studyAreaBbox ?? null);
  }, [loading, loadBriefing, studyAreaBbox]);

  return (
    <div
      data-testid="daily-briefing-panel"
      style={{
        position: 'absolute', top: 68, right: 10, zIndex, width: 'min(430px, calc(100vw - 20px))',
        maxHeight: 'calc(100vh - 116px)', display: show ? 'flex' : 'none',
        flexDirection: 'column', overflow: 'hidden',
      }}
    >
      <Panel
        title="DAILY BRIEFING"
        icon={<Newspaper size={14} />}
        accentColor="#f59e0b"
        iconColor="#fbbf24"
        titleColor="#fcd34d"
        onClose={onClose}
      >
        <div style={{ padding: '8px 10px', overflowY: 'auto', flex: 1 }}>
          <div data-testid="briefing-window" style={{ fontSize: 10, color: 'var(--text-secondary)', marginBottom: 8, lineHeight: 1.45 }}>
            {sinceText
              ? <>Catching up since your last open: <strong>{formatLocal(sinceText)}</strong></>
              : <>First open: the last 24 hours.</>}
            {studyAreaBbox && <> · Study area filter on</>}
          </div>

          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <button
              type="button"
              data-testid="briefing-refresh"
              className="study-btn primary sm"
              onClick={handleRefresh}
              disabled={loading}
            >
              {loading ? (
                <Loader2 size={10} style={{ marginRight: 4, animation: 'spin 1s linear infinite' }} />
              ) : (
                <RefreshCw size={10} style={{ marginRight: 4 }} />
              )}
              {loading ? 'Building...' : 'Refresh'}
            </button>
          </div>

          {loading && (
            <div data-testid="briefing-loading" className="study-status">
              Checking USGS earthquakes, GDACS alerts, NASA EONET and NOAA storms.
            </div>
          )}

          {error && (
            <div
              data-testid="briefing-error"
              role="alert"
              style={{
                padding: '8px 10px', borderRadius: 6, fontSize: 11, lineHeight: 1.45,
                color: '#fecaca', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)',
                display: 'flex', gap: 6, alignItems: 'flex-start',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{error}</span>
            </div>
          )}

          {result && !loading && !error && (
            <div data-testid="briefing-results">
              <div data-testid="briefing-headline" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', lineHeight: 1.5, marginBottom: 4 }}>
                {result.headline}
              </div>
              <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginBottom: 10 }}>
                {windowLabel(result)} · {formatLocal(result.window.since)} → {formatLocal(result.window.until)}
              </div>

              {result.sections.map(section => (
                <div key={section.key} data-testid={`briefing-section-${section.key}`} style={{ marginBottom: 10 }}>
                  <div style={{
                    fontSize: 9, fontWeight: 700, letterSpacing: '0.06em', color: 'var(--text-secondary)',
                    borderBottom: '1px solid rgba(148,163,184,0.18)', paddingBottom: 3, marginBottom: 5,
                    display: 'flex', justifyContent: 'space-between',
                  }}>
                    <span>{section.title.toUpperCase()}</span>
                    <span>{section.total}</span>
                  </div>
                  {section.items.length === 0 ? (
                    <div style={{ fontSize: 10, color: 'var(--text-secondary)' }}>None in this window.</div>
                  ) : (
                    section.items.map(item => (
                      <div
                        key={item.id}
                        data-testid="briefing-item"
                        style={{
                          padding: '5px 7px', borderRadius: 5, marginBottom: 4,
                          background: 'var(--subtle-bg)', border: '1px solid var(--subtle-border)',
                        }}
                      >
                        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                          <span style={{
                            width: 7, height: 7, borderRadius: '50%', marginTop: 4, flexShrink: 0,
                            background: SEVERITY_COLOR[item.severity],
                          }} />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: 11, color: 'var(--text)', lineHeight: 1.35, wordBreak: 'break-word' }}>
                              {item.url ? (
                                <a
                                  data-in-app-link="true"
                                  href={item.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => openContentFromClick(e, item.url!, item.title)}
                                  style={{ color: 'inherit', textDecoration: 'underline' }}
                                >
                                  {item.title}
                                  <ExternalLink size={9} style={{ marginLeft: 3, verticalAlign: 'baseline' }} />
                                </a>
                              ) : item.title}
                            </div>
                            <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.4 }}>
                              {item.detail} · {formatLocal(item.time)}
                            </div>
                            {item.areaNames.length > 0 && (
                              <div data-testid="briefing-in-area" style={{ fontSize: 9, color: '#fbbf24', marginTop: 2, display: 'flex', alignItems: 'center', gap: 3 }}>
                                <MapPin size={9} /> In {item.areaNames.join(', ')}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                  {section.total > section.items.length && (
                    <div style={{ fontSize: 9, color: 'var(--text-secondary)' }}>
                      Showing {section.items.length} of {section.total}.
                    </div>
                  )}
                </div>
              ))}

              <div data-testid="briefing-sources" style={{ fontSize: 9, color: 'var(--text-secondary)', lineHeight: 1.6, marginTop: 4 }}>
                <div>
                  Sources:{' '}
                  {result.sources.filter(s => s.name !== 'Time window').map((s, i) => (
                    <span key={s.name}>
                      {i > 0 ? ' · ' : ''}
                      <span style={{ color: s.ok ? '#4ade80' : '#f87171' }}>
                        {s.name} {s.ok ? 'OK' : 'failed'}
                      </span>
                    </span>
                  ))}
                </div>
                {result.sources.filter(s => !s.ok).map(s => (
                  <div key={`fail-${s.name}`} style={{ color: '#fca5a5' }}>
                    {s.name}: {s.note ?? 'no answer'}
                  </div>
                ))}
                {result.sources.filter(s => s.ok && s.note).map(s => (
                  <div key={`note-${s.name}`}>{s.note}</div>
                ))}
              </div>
            </div>
          )}

          {!result && !loading && !error && (
            <div style={{ fontSize: 10, color: 'var(--text-secondary)' }}>
              The briefing builds when you open the app. It checks live hazard feeds since your last open.
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
});

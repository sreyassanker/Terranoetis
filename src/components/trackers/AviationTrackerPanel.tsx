import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Plane, Search, Loader2, MapPin, Globe, Radio } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { parseFlightState, type FlightState } from '@/rendering/flights';

// Live-aviation self-refresh cadence: matches OpenSky's public ~10s update
// rate while keeping request volume low enough for the public/whitelisted feed.
const REFRESH_MS = 15000;

const SOURCE_COLOR = '#60a5fa';
const SOURCE_BG = 'rgba(96,165,250,0.15)';

export function AviationTrackerPanel({ onClose, onTravelView, onEnableLayer, zIndex = 1000 }: {
  onClose?: () => void;
  onTravelView?: (f: { id: string; name: string; lat: number; lon: number; altitude: number; velocity: number; heading: number; verticalRate: number }) => void;
  onEnableLayer?: () => void;
  zIndex?: number;
}) {
  const [query, setQuery] = useState('');
  const [allFlights, setAllFlights] = useState<FlightState[]>([]);
  const [loading, setLoading] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [selected, setSelected] = useState<FlightState | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const hasFlightsRef = useRef(false);

  const fetchFlights = useCallback(async (initial = false) => {
    if (initial) {
      setLoading(true);
      setFeedError(null);
    }
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('auth_token') : null;
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const resp = await fetch('/api/flights/all', { headers, signal: AbortSignal.timeout(10000) });
      if (!resp.ok) {
        if (initial || !hasFlightsRef.current) {
          setFeedError(resp.status === 401 ? 'Sign in or enable the ADS-B Flight Tracks layer to view live aircraft.' : `ADS-B feed unavailable (HTTP ${resp.status}).`);
        }
        return;
      }
      const data: { states?: unknown[][] } = await resp.json();
      const flights: FlightState[] = [];
      const states = data.states || [];
      for (let i = 0; i < states.length; i++) {
        const f = parseFlightState(states[i] as unknown[]);
        if (f) flights.push(f);
      }
      hasFlightsRef.current = flights.length > 0;
      setAllFlights(flights);
      setFeedError(flights.length === 0 ? 'No live aircraft returned. Enable the ADS-B Flight Tracks layer or retry.' : null);
    } catch {
      if (initial) setFeedError('ADS-B feed timed out or unreachable. Enable the Flight Tracks layer or retry.');
    } finally {
      if (initial) setLoading(false);
    }
  }, []);

  useEffect(() => {
    inputRef.current?.focus();
    // Loading state is toggled inside fetchFlights (async), not synchronously
    // in this effect body, to avoid a cascading render on mount.
    void fetchFlights(true);
    pollRef.current = setInterval(() => { void fetchFlights(false); }, REFRESH_MS);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [fetchFlights]);

  const suggestions = useMemo(() => {
    if (!query.trim()) return [];
    const q = query.toLowerCase();
    const out: FlightState[] = [];
    for (let i = 0; i < allFlights.length && out.length < 100; i++) {
      const f = allFlights[i];
      if (
        f.callsign.toLowerCase().includes(q) ||
        f.icao24.toLowerCase().includes(q) ||
        (f.country && f.country.toLowerCase().includes(q))
      ) out.push(f);
    }
    return out;
  }, [query, allFlights]);

  const handleSelect = useCallback((f: FlightState) => {
    setSelected(f);
    setQuery(f.callsign);
  }, []);

  const fmt = (v: number | null | undefined, fn: (v: number) => string, fallback = '—') =>
    v != null && isFinite(v) ? fn(v) : fallback;

  const mpsToKts = (v: number) => (v * 1.94384);
  const mpsToKmh = (v: number) => (v * 3.6);
  const mToFt = (v: number) => (v * 3.28084);

  // Remove the old FlightData / parseState — replaced by shared parseFlightState

  return (
    <div style={{ position: 'absolute', top: 60, right: 10, zIndex, width: 340 }}>
      <Panel title="AVIATION TRACKER" icon={<Plane size={16} />} accentColor={SOURCE_COLOR} iconColor={SOURCE_COLOR} titleColor={SOURCE_COLOR} onClose={onClose}>
        <div style={{ padding: '10px 14px', borderBottom: `1px solid ${SOURCE_BG}` }}>
          <div style={{ position: 'relative', display: 'flex', gap: 4 }}>
            <input
              ref={inputRef}
              value={query}
              onChange={e => { setQuery(e.target.value); setSelected(null); }}
              placeholder="Search callsign, ICAO24 or country..."
              style={{
                flex: 1, padding: '6px 8px', background: 'var(--input-bg)',
                border: `1px solid ${SOURCE_BG}`, borderRadius: 4,
                color: 'var(--text)', fontSize: 11, fontFamily: 'monospace',
              }}
            />
            {loading ? <Loader2 size={14} style={{ color: SOURCE_COLOR, alignSelf: 'center', animation: 'spin 1s linear infinite' }} /> : <Search size={14} style={{ color: 'var(--text-dim)', alignSelf: 'center' }} />}
          </div>
          <div style={{ color: feedError && allFlights.length === 0 ? '#fca5a5' : 'var(--text-dim)', fontSize: 9, marginTop: 4 }}>
            {loading
              ? 'Fetching live flights...'
              : allFlights.length > 0
                ? `${allFlights.length.toLocaleString()} live aircraft`
                : (feedError || '0 live aircraft')}
          </div>

          {/* Quick-Pick Featured Presets */}
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 9, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
              Quick Filters
            </div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {[
                { label: '✈️ United', q: 'UAL' },
                { label: '🛫 Emirates', q: 'UAE' },
                { label: '🛬 Lufthansa', q: 'DLH' },
                { label: '✈️ Delta', q: 'DAL' },
                { label: '🌍 British Airways', q: 'BAW' },
                { label: '🛫 Air India', q: 'AIC' },
              ].map(preset => (
                <button
                  key={preset.q}
                  onClick={() => {
                    setQuery(preset.q);
                    setSelected(null);
                  }}
                  style={{
                    padding: '3px 7px',
                    borderRadius: 4,
                    background: query.toLowerCase() === preset.q.toLowerCase() ? 'rgba(96,165,250,0.25)' : 'rgba(255,255,255,0.05)',
                    border: query.toLowerCase() === preset.q.toLowerCase() ? '1px solid #60a5fa' : '1px solid rgba(255,255,255,0.1)',
                    color: query.toLowerCase() === preset.q.toLowerCase() ? '#60a5fa' : 'var(--text)',
                    fontSize: 10,
                    cursor: 'pointer',
                    transition: 'all 0.15s ease',
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {suggestions.length > 0 && !selected && (
            <div style={{ marginTop: 8, maxHeight: 250, overflowY: 'auto', borderRadius: 6, background: 'var(--input-bg)', border: '1px solid rgba(96,165,250,0.2)' }}>
              {suggestions.map(f => (
                <div
                  key={f.icao24}
                  onClick={() => handleSelect(f)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6, padding: '7px 9px',
                    cursor: 'pointer', borderBottom: '1px solid var(--subtle-border)',
                  }}
                  onMouseEnter={e => (e.currentTarget.style.background = 'rgba(96,165,250,0.12)')}
                  onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                >
                  <Plane size={12} style={{ color: f.onGround ? 'var(--text-dim)' : SOURCE_COLOR, flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <span style={{ color: '#f8fafc', fontSize: 10, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.callsign}</span>
                      <span style={{ fontSize: 8, padding: '1px 4px', borderRadius: 3, background: SOURCE_BG, color: SOURCE_COLOR, flexShrink: 0 }}>{f.icao24}</span>
                    </div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: 9 }}>
                      {f.country ?? 'Unknown'}{f.alt != null ? ` · ${Math.round(mToFt(f.alt)).toLocaleString()} ft` : ''}
                    </div>
                  </div>
                  <Globe size={10} style={{ color: 'var(--text-dim)', flexShrink: 0 }} />
                </div>
              ))}
            </div>
          )}

          {/* Empty state guidance when no search active */}
          {!selected && suggestions.length === 0 && !query.trim() && (
            <div style={{
              marginTop: 10,
              padding: '12px 10px',
              borderRadius: 6,
              background: 'rgba(96, 165, 250, 0.04)',
              border: '1px dashed rgba(96, 165, 250, 0.25)',
              textAlign: 'center',
            }}>
              <div style={{ width: 32, height: 32, borderRadius: '50%', background: 'rgba(96, 165, 250, 0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 8px', color: '#60a5fa' }}>
                <Plane size={16} />
              </div>
              <div style={{ color: 'var(--text)', fontSize: 11, fontWeight: 600, marginBottom: 4 }}>
                Live ADS-B Transponder Radar
              </div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 10, lineHeight: 1.4, marginBottom: 8 }}>
                Select an airline filter above or search by callsign, ICAO24 hex code, or country to inspect live altitude, heading, airspeed, and cockpit travel view.
              </div>
              <div style={{ fontSize: 9, color: feedError ? '#fca5a5' : '#60a5fa', fontFamily: 'monospace', marginBottom: feedError || allFlights.length === 0 ? 8 : 0 }}>
                {allFlights.length > 0
                  ? `● ${allFlights.length.toLocaleString()} aircraft tracked in memory`
                  : loading
                    ? 'Listening to ADS-B network...'
                    : (feedError || 'No live aircraft loaded yet.')}
              </div>
              {!loading && allFlights.length === 0 && (
                <div style={{ display: 'flex', gap: 6, justifyContent: 'center', flexWrap: 'wrap' }}>
                  {onEnableLayer && (
                    <button
                      type="button"
                      onClick={() => { onEnableLayer(); void fetchFlights(true); }}
                      style={{
                        padding: '5px 10px', borderRadius: 4, border: '1px solid rgba(96,165,250,0.45)',
                        background: 'rgba(96,165,250,0.2)', color: '#bfdbfe', fontSize: 10, fontWeight: 600, cursor: 'pointer',
                      }}
                    >
                      Enable ADS-B Layer
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { void fetchFlights(true); }}
                    style={{
                      padding: '5px 10px', borderRadius: 4, border: '1px solid rgba(148,163,184,0.35)',
                      background: 'rgba(255,255,255,0.06)', color: 'var(--text)', fontSize: 10, cursor: 'pointer',
                    }}
                  >
                    Retry Feed
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {selected && (
          <div style={{ padding: '12px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <Plane size={18} style={{ color: SOURCE_COLOR }} />
              <div>
                <div style={{ color: 'var(--text)', fontSize: 12, fontWeight: 600 }}>{selected.callsign}</div>
                <div style={{ color: 'var(--text-dim)', fontSize: 9 }}>
                  <span style={{ padding: '1px 4px', borderRadius: 3, background: SOURCE_BG, color: SOURCE_COLOR, fontSize: 8 }}>{selected.icao24}</span>
                  {selected.country ? ` · ${selected.country}` : ''}
                </div>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              {[
                { label: 'Latitude', value: fmt(selected.lat, v => `${v.toFixed(3)}°${v >= 0 ? 'N' : 'S'}`) },
                { label: 'Longitude', value: fmt(selected.lon, v => `${v.toFixed(3)}°${v >= 0 ? 'E' : 'W'}`) },
                { label: 'Altitude', value: fmt(selected.alt, v => `${Math.round(mToFt(v)).toLocaleString()} ft`) },
                { label: 'Status', value: selected.onGround ? 'On Ground' : 'In Flight' },
              ].concat(
                selected.velocity != null ? [{ label: 'Speed (km/h)', value: `${Math.round(mpsToKmh(selected.velocity))} km/h` }, { label: 'Speed (kts)', value: `${Math.round(mpsToKts(selected.velocity))} kts` }] : [],
                selected.heading != null ? [{ label: 'Heading', value: `${selected.heading.toFixed(0)}°` }] : [],
                selected.verticalRate != null ? [{ label: 'V/S', value: `${selected.verticalRate >= 0 ? '+' : ''}${Math.round(selected.verticalRate)} m/s` }] : [],
                selected.squawk ? [{ label: 'Squawk', value: selected.squawk }] : [],
              ).map(d => (
                <div key={d.label} style={{ padding: '6px 8px', borderRadius: 4, background: 'rgba(96,165,250,0.05)', border: '1px solid rgba(96,165,250,0.08)' }}>
                  <div style={{ color: 'var(--text-dim)', fontSize: 8, textTransform: 'uppercase' }}>{d.label}</div>
                  <div style={{ color: 'var(--text)', fontSize: 11, fontFamily: 'monospace' }}>{d.value}</div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
              {onTravelView && (selected.lat != null && selected.lon != null) && (() => {
                const travelLat = selected.lat ?? 0;
                const travelLon = selected.lon ?? 0;
                return (
                <button
                  onClick={() => onTravelView({ id: selected.icao24, name: selected.callsign, lat: travelLat, lon: travelLon, altitude: selected.alt ?? 0, velocity: selected.velocity ?? 0, heading: selected.heading ?? 0, verticalRate: selected.verticalRate ?? 0 })}
                  style={{
                    flex: 1, padding: '6px', borderRadius: 4, border: 'none',
                    cursor: 'pointer', background: 'rgba(96,165,250,0.2)', color: SOURCE_COLOR, fontSize: 9,
                    textTransform: 'uppercase',
                  }}
                >
                  <Radio size={12} style={{ display: 'inline', marginRight: 4 }} />
                  Travel View
                </button>
                );
              })()}
              <button
                onClick={() => { setSelected(null); setQuery(''); }}
                style={{
                  flex: 1, padding: '6px', borderRadius: 4, border: 'none',
                  cursor: 'pointer', background: 'rgba(96,165,250,0.15)', color: SOURCE_COLOR, fontSize: 9,
                  textTransform: 'uppercase',
                }}
              >
                <MapPin size={12} style={{ display: 'inline', marginRight: 4 }} />
                Search another
              </button>
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}

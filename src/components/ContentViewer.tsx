import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Globe, Loader2, X, AlertTriangle, Play } from 'lucide-react';
import { getYoutubeEmbedUrl, isDesktopApp, openInBrowser } from '@/lib/desktop';
import { parseContentView, useContentViewerStore } from '@/store/contentViewerStore';

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function getTauriInvoke(): TauriInvoke | null {
  if (typeof window === 'undefined') return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: TauriInvoke } }).__TAURI_INTERNALS__;
  return internals?.invoke ? internals.invoke.bind(internals) : null;
}

/**
 * In-app content viewer.
 * - YouTube links play in an embedded player (uses the desktop loopback bridge).
 * - Other web pages open in a Tauri child webview in the desktop app, so sites
 *   that block iframes still show. In a normal browser they use an iframe.
 * - Every link keeps an "Open in browser" button as fallback.
 */
export default function ContentViewer() {
  const isOpen = useContentViewerStore(s => s.isOpen);
  const url = useContentViewerStore(s => s.url);
  const title = useContentViewerStore(s => s.title);
  const mode = useContentViewerStore(s => s.mode);
  const closeContent = useContentViewerStore(s => s.closeContent);

  const parsed = useMemo(() => parseContentView(url, mode), [url, mode]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [desktopWebviewActive, setDesktopWebviewActive] = useState(false);
  const [frameError, setFrameError] = useState(false);

  // Escape closes the viewer.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeContent();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, closeContent]);

  useEffect(() => {
    setFrameError(false);
    setDesktopWebviewActive(false);
  }, [url, mode]);

  // Desktop: show pages in a native child webview over the viewer body.
  useEffect(() => {
    const invoke = getTauriInvoke();
    if (!invoke) return;

    if (!isOpen || parsed.kind !== 'page') {
      void invoke('close_content_view').catch(() => {});
      setDesktopWebviewActive(false);
      return;
    }

    let cancelled = false;
    const apply = () => {
      const el = bodyRef.current;
      if (!el || cancelled) return;
      const r = el.getBoundingClientRect();
      void invoke('open_content_view', {
        url: parsed.url,
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
      })
        .then(() => { if (!cancelled) setDesktopWebviewActive(true); })
        .catch(() => { if (!cancelled) setDesktopWebviewActive(false); });
    };

    apply();
    const timer = window.setTimeout(apply, 120);
    window.addEventListener('resize', apply);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.removeEventListener('resize', apply);
    };
  }, [isOpen, parsed.kind, parsed.url]);

  // Close the native child webview when the viewer unmounts.
  useEffect(() => () => {
    const invoke = getTauriInvoke();
    if (invoke) void invoke('close_content_view').catch(() => {});
  }, []);

  if (!isOpen) return null;

  const safeExternal = () => openInBrowser(url);

  return (
    <div
      data-testid="content-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Content viewer'}
      style={{
        position: 'fixed', inset: 0, zIndex: 6000,
        background: 'rgba(2,6,23,0.72)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 24,
      }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) closeContent(); }}
    >
      <div
        style={{
          width: 'min(1100px, 94vw)', height: 'min(820px, 88vh)',
          display: 'flex', flexDirection: 'column',
          background: 'rgba(12,12,30,0.98)',
          border: '1px solid rgba(56,189,248,0.35)',
          borderRadius: 12, overflow: 'hidden',
          boxShadow: '0 20px 60px rgba(0,0,0,0.65), 0 0 0 1px rgba(56,189,248,0.06)',
          fontFamily: 'monospace',
        }}
      >
        {/* Header */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0,
          padding: '10px 12px',
          background: 'linear-gradient(135deg, rgba(14,165,233,0.18), rgba(14,165,233,0.06))',
          borderBottom: '1px solid rgba(56,189,248,0.15)',
        }}>
          <span style={{ color: '#38bdf8', display: 'flex', flexShrink: 0 }}>
            {parsed.kind === 'video' ? <Play size={14} /> : <Globe size={14} />}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div data-testid="content-viewer-title" style={{ fontSize: 12, fontWeight: 600, color: '#7dd3fc', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {title}
            </div>
            <div data-testid="content-viewer-url" style={{ fontSize: 9, color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 }}>
              {url}
            </div>
          </div>
          <button
            type="button"
            data-testid="content-viewer-external"
            onClick={safeExternal}
            title="Open this link in the external browser"
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0,
              padding: '5px 9px', fontSize: 10, borderRadius: 6, cursor: 'pointer',
              background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(148,163,184,0.35)', color: 'var(--text)',
            }}
          >
            <ExternalLink size={11} /> Open in browser
          </button>
          <button
            type="button"
            data-testid="content-viewer-close"
            aria-label="Close content viewer"
            onClick={closeContent}
            title="Close"
            style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
              width: 28, height: 28, borderRadius: 6, cursor: 'pointer',
              background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(148,163,184,0.35)', color: 'var(--text)',
            }}
          >
            <X size={14} />
          </button>
        </div>

        {/* Body */}
        <div ref={bodyRef} data-testid="content-viewer-body" style={{ position: 'relative', flex: 1, minHeight: 0, background: '#020617' }}>
          {parsed.kind === 'unsupported' && (
            <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--text-secondary)', fontSize: 12, padding: 24, textAlign: 'center' }}>
              <AlertTriangle size={20} color="#f59e0b" />
              <span>This link cannot be shown inside the app. Only http and https links are supported.</span>
            </div>
          )}

          {parsed.kind === 'video' && parsed.videoId && (
            <>
              <iframe
                data-testid="content-viewer-video"
                src={getYoutubeEmbedUrl(parsed.videoId)}
                title={title || 'YouTube video'}
                referrerPolicy="strict-origin-when-cross-origin"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 'none', background: '#000' }}
              />
              <div style={{ position: 'absolute', left: 8, bottom: 8, padding: '3px 7px', borderRadius: 4, background: 'rgba(2,6,23,0.72)', border: '1px solid rgba(148,163,184,0.25)', fontSize: 9, color: 'var(--text-secondary)', pointerEvents: 'none' }}>
                Video: {parsed.videoId}
              </div>
            </>
          )}

          {parsed.kind === 'page' && (
            <>
              {isDesktopApp && desktopWebviewActive ? (
                <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--text-secondary)', fontSize: 11 }}>
                  <Loader2 size={18} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>Loading page inside the app…</span>
                </div>
              ) : frameError ? (
                <div data-testid="content-viewer-fallback" style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: 'var(--text-secondary)', fontSize: 12, padding: 24, textAlign: 'center' }}>
                  <AlertTriangle size={20} color="#f59e0b" />
                  <span>This page could not be shown inside the app.</span>
                  <button
                    type="button"
                    onClick={safeExternal}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 12px', fontSize: 11, borderRadius: 6, cursor: 'pointer', background: 'rgba(56,189,248,0.18)', border: '1px solid rgba(56,189,248,0.45)', color: '#7dd3fc' }}
                  >
                    <ExternalLink size={11} /> Open in browser
                  </button>
                </div>
              ) : (
                <iframe
                  data-testid="content-viewer-frame"
                  key={url}
                  src={url}
                  title={title || 'Web page'}
                  referrerPolicy="strict-origin-when-cross-origin"
                  sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
                  onError={() => setFrameError(true)}
                  style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 'none', background: '#fff' }}
                />
              )}
            </>
          )}
        </div>

        {/* Footer hint */}
        {parsed.kind === 'page' && !(isDesktopApp && desktopWebviewActive) && (
          <div style={{ flexShrink: 0, padding: '5px 12px', fontSize: 9, color: 'var(--text-dim)', borderTop: '1px solid rgba(148,163,184,0.15)', background: 'rgba(12,12,30,0.9)' }}>
            Some sites block being shown inside the app. If the page stays blank, use "Open in browser".
          </div>
        )}
      </div>
    </div>
  );
}

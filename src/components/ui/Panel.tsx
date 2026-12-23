import type { ReactNode, CSSProperties } from 'react';
import { X } from 'lucide-react';

interface PanelProps {
  title?: string;
  icon?: ReactNode;
  accentColor?: string;
  iconColor?: string;
  titleColor?: string;
  onClose?: () => void;
  children: ReactNode;
  headerExtra?: ReactNode;
  headerActions?: ReactNode;
  style?: CSSProperties;
  headerHeight?: string;
  hideHeader?: boolean;
  headerBackground?: string;
  width?: number;
  className?: string;
  forceDark?: boolean;
}

export default function Panel({
  title,
  icon,
  accentColor = '#6366f1',
  iconColor = '#818cf8',
  titleColor = '#a5b4fc',
  onClose,
  children,
  headerExtra,
  headerActions,
  style,
  headerHeight,
  hideHeader,
  headerBackground,
  width,
  className,
  forceDark,
}: PanelProps) {
  return (
    <div
      className={`${forceDark ? 'tn-panel-dark' : 'tn-panel'}${className ? ` ${className}` : ''}`}
      style={{
        background: 'rgba(12,12,30,0.94)',
        border: `1px solid rgba(${hexToRgb(accentColor)},0.25)`,
        borderRadius: 12,
        overflow: 'hidden',
        isolation: 'isolate',
        boxSizing: 'border-box',
        fontFamily: 'monospace', fontSize: 12,
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        boxShadow: `0 8px 32px rgba(0,0,0,0.5), 0 0 0 1px rgba(${hexToRgb(accentColor)},0.05)`,
        display: 'flex', flexDirection: 'column',
        ...(width !== undefined ? { width } : {}),
        ...style,
      }}
    >
      {!hideHeader && (
        <div
          className="tn-panel-header"
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            flexShrink: 0,
            padding: '10px 14px',
          background: headerBackground ?? `linear-gradient(135deg, rgba(${hexToRgb(accentColor)},0.18), rgba(${hexToRgb(accentColor)},0.06))`,
          borderBottom: `1px solid rgba(${hexToRgb(accentColor)},0.15)`,
          minHeight: headerHeight ?? 'auto',
          gap: 8,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, overflow: 'hidden' }}>
            {icon && <span style={{ color: iconColor, flexShrink: 0, display: 'flex' }}>{icon}</span>}
            <span style={{ color: titleColor, fontWeight: 600, fontSize: 11, letterSpacing: 1, whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>
              {title}
            </span>
            {headerExtra}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {headerActions}
            {onClose && (
              <button
                type="button"
                className="panel-close"
                onClick={onClose}
                aria-label={`Close ${title ?? 'panel'}`}
                title="Close"
              >
                <X size={14} strokeWidth={1.5} />
              </button>
            )}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}

function hexToRgb(hex: string): string {
  const h = hex.replace('#', '');
  return `${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)}`;
}

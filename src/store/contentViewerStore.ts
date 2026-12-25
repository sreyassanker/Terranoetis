import { create } from 'zustand';
import { openInBrowser } from '@/lib/desktop';

export type ContentViewMode = 'auto' | 'page' | 'video';

export interface OpenContentInput {
  url: string;
  title?: string;
  mode?: ContentViewMode;
}

interface ContentViewerState {
  isOpen: boolean;
  url: string;
  title: string;
  mode: ContentViewMode;
  openContent: (input: OpenContentInput) => void;
  closeContent: () => void;
}

export const useContentViewerStore = create<ContentViewerState>((set) => ({
  isOpen: false,
  url: '',
  title: '',
  mode: 'auto',
  openContent: (input) => {
    const url = (input.url || '').trim();
    if (!isSafeExternalUrl(url)) return;
    set({
      isOpen: true,
      url,
      title: (input.title || '').trim() || guessTitleFromUrl(url),
      mode: input.mode ?? 'auto',
    });
  },
  closeContent: () => set({ isOpen: false }),
}));

export interface ParsedContentLink {
  kind: 'video' | 'page' | 'unsupported';
  url: string;
  videoId?: string;
}

/** Accept only http(s) URLs. Reject javascript:, file:, data: and local app URLs. */
export function isSafeExternalUrl(raw: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Find a YouTube video ID in watch, share, shorts, live or embed URLs. */
export function extractYouTubeId(raw: string): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1).split('/')[0];
      return isYouTubeId(id) ? id : undefined;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v && isYouTubeId(v)) return v;
      const match = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{5,25})/);
      if (match && isYouTubeId(match[1])) return match[1];
    }
  } catch {
    /* not a URL */
  }
  return undefined;
}

function isYouTubeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{5,25}$/.test(id);
}

export function parseContentView(raw: string, mode: ContentViewMode = 'auto'): ParsedContentLink {
  if (!isSafeExternalUrl(raw)) return { kind: 'unsupported', url: raw || '' };
  const videoId = extractYouTubeId(raw);
  if (videoId && mode !== 'page') return { kind: 'video', url: raw, videoId };
  return { kind: 'page', url: raw };
}

function guessTitleFromUrl(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, '');
  } catch {
    return 'Content';
  }
}

/** Open link inside the app. Modifier-click (Cmd/Ctrl/Shift/Alt) still opens the external browser. */
export function openContentFromClick(
  event: { preventDefault: () => void; stopPropagation: () => void; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; button?: number },
  url: string,
  title?: string,
): void {
  if (!isSafeExternalUrl(url)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || (event.button !== undefined && event.button !== 0)) {
    openInBrowser(url);
    return;
  }
  useContentViewerStore.getState().openContent({ url, title });
}

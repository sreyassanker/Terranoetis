import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, History, Plus, RotateCcw, Trash2, Send, Square, Paperclip,
  Image as ImageIcon, FileSpreadsheet, Volume2, Link, FileDown,
  CheckCircle, Mic, ChevronDown, ChevronUp, Check, X, Sparkles, Eraser,
  Crosshair, GitFork
} from 'lucide-react';

import Panel from '@/components/ui/Panel';
import { useChatStore } from '@/store/chatStore';
import type { ChatMessage, PlanCard } from '@/lib/chatStore';
import { isOnline } from '@/lib/offlineChat';
import { HumanOverrideBanner } from '@/components/explainability/index';
import { exportConversationAsPDF } from '@/lib/pdfReport';
import ChatPanelContent from './ChatPanelContent';
import { ChatTabs } from './ChatTabs';
import { ModelSelector } from './ModelSelector';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { useChatPanelState, useStreamingRenderer } from '@/hooks/useChatSelectors';
import type { VirtualizedMessageListHandle } from './VirtualizedMessageList';
import { SlashCommandMenu } from './SlashCommandMenu';
import { QuickActions } from './QuickActions';
import { useOfflineChat } from '@/hooks/useOfflineChat';
import { SLASH_COMMANDS, type SlashCommand } from './slashCommands';

// Resize bounds (kept in sync with store/chatStore.ts loadPanelState).
const MIN_PANEL_W = 320;
const MAX_PANEL_W = 600;
const DEFAULT_PANEL_W = 400;
const MIN_PANEL_H = 340;
const PANEL_H_OFFSET = 120;

function useIsLightTheme(): boolean {
  const [isLight, setIsLight] = useState<boolean>(
    () => typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'light',
  );
  useEffect(() => {
    const el = document.documentElement;
    const sync = () => setIsLight(el.getAttribute('data-theme') === 'light');
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(el, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  return isLight;
}

export function ChatPanel({
  getPanelZIndex,
  focusLocation,
  toggleLayer,
  activeLayers,
  sendAI,
  handleFileUpload,
  handleImageUpload,
  handleDataFileUpload,
  toggleVoiceInput,
  voiceSupported,
  buildSessionShareLink,
  showNotification,
  newChat,
  agentActionCount = 0,
  undoLastAgentAction,
  clearAllAgentActions,
  deleteCurrentChat,
  cleanupThinkingSteps,
  abortControllerRef,
  virtualizedChatRef,
  speakResponse,
  stopSpeaking,
  executePlanFromCard,
  togglePlanStep,
  rerunWithParam,
  resumeMessage,
}: {
  getPanelZIndex: (id: string, base: number) => number;
  focusLocation: (lat: number, lon: number, opts?: { label?: string; color?: string; height?: number; duration?: number }) => void;
  toggleLayer: (id: string) => void;
  activeLayers: Array<{ id: string; label: string }>;
  sendAI: (msg?: string, opts?: { force?: boolean; regen?: boolean }) => Promise<void>;
  handleFileUpload: (file: File) => void;
  handleImageUpload: (file: File) => void;
  handleDataFileUpload: (file: File) => void;
  toggleVoiceInput: () => void;
  voiceSupported: boolean;
  buildSessionShareLink: () => Promise<string>;
  showNotification: (msg: string, type: string) => void;
  newChat: () => void;
  agentActionCount?: number;
  undoLastAgentAction: () => void;
  clearAllAgentActions: () => void;
  deleteCurrentChat: () => void | Promise<void>;
  cleanupThinkingSteps: (force?: boolean) => void;
  abortControllerRef: React.MutableRefObject<AbortController | null>;
  virtualizedChatRef: React.MutableRefObject<VirtualizedMessageListHandle | null>;
  speakResponse: (text: string) => void;
  stopSpeaking: () => void;
  executePlanFromCard: (plan: PlanCard, msgId: number) => void | Promise<void>;
  togglePlanStep: (msgId: number, stepId: string) => void;
  rerunWithParam: (msg: ChatMessage, param: string, value: number) => void;
  resumeMessage: (msg: ChatMessage) => void | Promise<void>;
}) {
  const {
    showAI, setShowAI, aiMessages, aiTyping, aiInput, setAiInput,
    editingMessageId,
    showChatHistory, setShowChatHistory,
    adaptiveSuggestions,
    pdfExporting, setPdfExporting,
    sandboxWorkspaceId, uploadedFiles,
    isListening, speaking,
    sessionId, selectedTier,
    showShareDialog, setShowShareDialog, shareUrl, setShareUrl,
    agentSteps, pipelineProgress,
    chatImages, setChatImages,
    chatCollapsed, setChatCollapsed,
    chatPanelWidth, setChatPanelWidth,
    chatPanelHeight, setChatPanelHeight,
  } = useChatPanelState();

  const streamingRenderer = useStreamingRenderer();
  const { isOnline: browserOnline, queuedCount } = useOfflineChat();
  const activeFork = useChatStore(s => s.activeFork);
  const setActiveFork = useChatStore(s => s.setActiveFork);
  const setStudyAreaBbox = useChatStore(s => s.setStudyAreaBbox);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const attachMenuRef = useRef<HTMLDivElement>(null);

  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);

  const isSlashActive = Boolean(
    aiInput.startsWith('/') &&
    !aiInput.includes(' ') &&
    !slashDismissed
  );

  const filteredSlashCommands = useMemo(() => {
    if (!aiInput.startsWith('/')) return [];
    const q = aiInput.slice(1).toLowerCase();
    return SLASH_COMMANDS.filter(cmd =>
      cmd.label.toLowerCase().includes(q) ||
      cmd.description.toLowerCase().includes(q)
    );
  }, [aiInput]);

  const safeSlashIndex = slashSelectedIndex < filteredSlashCommands.length ? slashSelectedIndex : 0;

  const handleSelectSlashCommand = (cmd: SlashCommand) => {
    setAiInput(cmd.template);
    setSlashDismissed(false);
    setTimeout(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(cmd.template.length, cmd.template.length);
      }
    }, 10);
  };

  const hasMessages = aiMessages.length > 0;
  const canUndo = agentActionCount > 0;

  const handleNewChat = useCallback(() => {
    if (aiMessages.length === 0 && !aiInput.trim()) {
      inputRef.current?.focus();
      return;
    }
    newChat();
  }, [aiMessages.length, aiInput, newChat]);

  // Two-step inline delete confirmation (replaces window.confirm).
  const [confirmDelete, setConfirmDelete] = useState(false);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current); }, []);

  const isConfirmingDelete = Boolean(hasMessages && confirmDelete);

  const handleDeleteClick = () => {
    if (!hasMessages) return;
    if (isConfirmingDelete) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmDelete(false);
      void deleteCurrentChat();
      return;
    }
    setConfirmDelete(true);
    confirmTimerRef.current = setTimeout(() => setConfirmDelete(false), 4000);
  };

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
    };
  }, []);

  // Close attach menu when clicking outside
  useEffect(() => {
    if (!showAttachMenu) return;
    const onDown = (e: MouseEvent) => {
      if (attachMenuRef.current && !attachMenuRef.current.contains(e.target as Node)) {
        setShowAttachMenu(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [showAttachMenu]);

  // Collapse the composer back to one line after input is cleared
  useEffect(() => {
    if (aiInput === '' && inputRef.current) {
      inputRef.current.style.height = 'auto';
    }
  }, [aiInput]);

  const handleEditMessage = useCallback((content: string, messageId: number) => {
    setAiInput(content);
    useChatStore.getState().setEditingMessageId(messageId);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [setAiInput]);

  // Persist panel layout
  useEffect(() => {
    try {
      window.localStorage.setItem('chat-panel-state', JSON.stringify({
        width: chatPanelWidth,
        height: chatPanelHeight,
        collapsed: chatCollapsed,
      }));
    } catch { /* ignore quota */ }
  }, [chatPanelWidth, chatPanelHeight, chatCollapsed]);

  // Never let width exceed viewport
  useEffect(() => {
    const clamp = () => {
      const maxW = Math.max(MIN_PANEL_W, Math.min(MAX_PANEL_W, window.innerWidth - 40));
      if (chatPanelWidth > maxW) setChatPanelWidth(maxW);
    };
    clamp();
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, [chatPanelWidth, setChatPanelWidth]);

  // Drag-to-resize handles
  const dragRef = useRef<{ kind: 'width' | 'height'; start: number; startValue: number } | null>(null);

  const onHandlePointerDown = useCallback((kind: 'width' | 'height') => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startValue = kind === 'width'
      ? chatPanelWidth
      : (chatPanelHeight ?? Math.max(window.innerHeight - 160, MIN_PANEL_H));
    dragRef.current = { kind, start: kind === 'width' ? e.clientX : e.clientY, startValue };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    document.body.classList.add('chat-resizing', kind === 'width' ? 'chat-resizing-w' : 'chat-resizing-h');
  }, [chatPanelWidth, chatPanelHeight]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === 'width') {
        const cap = Math.max(MIN_PANEL_W, Math.min(MAX_PANEL_W, window.innerWidth - 40));
        const next = Math.min(cap, Math.max(MIN_PANEL_W, d.startValue + (d.start - e.clientX)));
        setChatPanelWidth(next);
      } else {
        const next = Math.min(Math.max(MIN_PANEL_H, window.innerHeight - PANEL_H_OFFSET), Math.max(MIN_PANEL_H, d.startValue + (e.clientY - d.start)));
        setChatPanelHeight(next);
      }
    };
    const onUp = () => {
      dragRef.current = null;
      document.body.classList.remove('chat-resizing', 'chat-resizing-w', 'chat-resizing-h');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      document.body.classList.remove('chat-resizing', 'chat-resizing-w', 'chat-resizing-h');
    };
  }, [setChatPanelWidth, setChatPanelHeight]);

  const handleStop = () => {
    const activeTabId = useChatStore.getState().activeTabId;
    if (activeTabId) useChatStore.getState().abortTabStream(activeTabId);
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    cleanupThinkingSteps(true);
  };

  const handleShare = async () => {
    try {
      setShowShareDialog(true);
      const url = await buildSessionShareLink();
      await navigator.clipboard.writeText(url);
      setShareUrl(url);
      setTimeout(() => setShowShareDialog(false), 2500);
    } catch (e) {
      setShowShareDialog(false);
      showNotification(`Share failed: ${e}`, 'error');
    }
  };

  const handlePdfExport = async () => {
    setPdfExporting(true);
    try {
      exportConversationAsPDF(aiMessages, {
        title: 'Earth Intelligence Report',
        subtitle: 'AI Conversation Transcript',
        author: 'Earth Intelligence AI',
        sessionId,
        modelTier: selectedTier,
      });
    } catch (e) {
      showNotification(`PDF export failed: ${e}`, 'error');
    }
    setTimeout(() => setPdfExporting(false), 500);
  };

  const isLight = useIsLightTheme();

  if (!showAI) return null;

  return (
    <div
      className={isLight ? 'ai-panel-light' : 'ai-panel-light ai-panel-dark-override'}
      style={{
        position: 'absolute',
        top: 60,
        right: 12,
        zIndex: getPanelZIndex('ai', 110),
        width: chatPanelWidth,
      }}
    >
      {!isLight && (
        <style>{`
          .ai-panel-dark-override {
            --text: #e2e8f0;
            --text-dim: #94a3b8;
            --text-secondary: #cbd5e1;
            --text-muted: #94a3b8;
            --subtle-bg: rgba(148, 163, 184, 0.08);
            --subtle-border: rgba(148, 163, 184, 0.18);
            --input-bg: rgba(15, 23, 42, 0.72);
            --border: rgba(148, 163, 184, 0.22);
            --border-subtle: rgba(148, 163, 184, 0.12);
            --accent: #38bdf8;
            --accent-hover: #7dd3fc;
            --accent-subtle: rgba(56, 189, 248, 0.14);
          }
          .ai-panel-dark-override .ai-msg.user {
            background: rgba(30, 41, 59, 0.9);
            border-color: rgba(148, 163, 184, 0.22);
            color: #f1f5f9;
          }
          .ai-panel-dark-override .ai-msg.assistant {
            background: rgba(15, 23, 42, 0.85);
            border-color: rgba(56, 189, 248, 0.18);
            color: #e2e8f0;
          }
          .ai-panel-dark-override.ai-panel-light .ai-msg.assistant p,
          .ai-panel-dark-override.ai-panel-light .ai-msg.assistant li,
          .ai-panel-dark-override.ai-panel-light .rich-content p,
          .ai-panel-dark-override.ai-panel-light .rich-content li {
            text-align: justify;
            hyphens: auto;
            overflow-wrap: break-word;
          }
          .ai-panel-dark-override.ai-panel-light .ai-msg.assistant pre,
          .ai-panel-dark-override.ai-panel-light .rich-content .rich-code-block,
          .ai-panel-dark-override.ai-panel-light .rich-content .rich-code-block pre {
            background: rgba(2, 6, 23, 0.85);
            border-color: rgba(148, 163, 184, 0.22);
            color: #e2e8f0;
          }
          .ai-panel-dark-override.ai-panel-light .ai-msg.assistant code,
          .ai-panel-dark-override.ai-panel-light .rich-content .rich-code {
            background: rgba(30, 41, 59, 0.92);
            border: 1px solid rgba(56, 189, 248, 0.26);
            color: #7dd3fc;
            border-radius: 5px;
            padding: 1px 5px;
          }
          .ai-panel-dark-override.ai-panel-light .rich-content .rich-code-block code {
            background: transparent;
            border: none;
            color: #e2e8f0;
            padding: 0;
          }
          .ai-panel-dark-override.ai-panel-light .rich-content .code-lang {
            color: #94a3b8;
            background: rgba(15, 23, 42, 0.8);
          }
          .ai-panel-dark-override .chat-composer-card {
            background: rgba(15, 23, 42, 0.95);
            border-color: rgba(148, 163, 184, 0.25);
          }
          .ai-panel-dark-override .chat-composer-input {
            color: #f1f5f9;
          }
          .ai-panel-dark-override .chat-composer-input::placeholder {
            color: #94a3b8;
          }
          .ai-panel-dark-override .chat-composer-icon-btn {
            color: #cbd5e1;
          }
          .ai-panel-dark-override .chat-composer-icon-btn:hover {
            background: rgba(148, 163, 184, 0.14);
            color: #f8fafc;
          }
          .ai-panel-dark-override .chat-welcome {
            background: rgba(15, 23, 42, 0.72);
            border-color: rgba(148, 163, 184, 0.18);
            color: #e2e8f0;
          }
          .ai-panel-dark-override .chat-welcome-head {
            color: #f8fafc;
          }
          .ai-panel-dark-override .chat-welcome-sub {
            color: #94a3b8;
          }
          .ai-panel-dark-override .chat-quick-action {
            background: rgba(30, 41, 59, 0.85);
            border-color: rgba(148, 163, 184, 0.24);
            color: #cbd5e1;
          }
          .ai-panel-dark-override .chat-quick-action:hover {
            background: rgba(56, 189, 248, 0.18);
            border-color: rgba(56, 189, 248, 0.45);
            color: #e0f2fe;
          }
          .ai-panel-dark-override .model-selector-pill {
            background: rgba(30, 41, 59, 0.88);
            border-color: rgba(148, 163, 184, 0.26);
            color: #e2e8f0;
          }
          .ai-panel-dark-override .model-selector-pill:hover {
            background: rgba(51, 65, 85, 0.92);
            border-color: rgba(56, 189, 248, 0.45);
            color: #f8fafc;
          }
          .ai-panel-dark-override .model-selector-dropdown {
            background: rgba(15, 23, 42, 0.98);
            border-color: rgba(148, 163, 184, 0.26);
            color: #e2e8f0;
          }
          .ai-panel-dark-override .model-dropdown-option {
            color: #e2e8f0;
          }
          .ai-panel-dark-override .model-dropdown-option:hover,
          .ai-panel-dark-override .model-dropdown-option.focused,
          .ai-panel-dark-override .model-dropdown-option.active {
            background: rgba(56, 189, 248, 0.16);
          }
          .ai-panel-dark-override .model-option-title {
            color: #f1f5f9;
          }
          .ai-panel-dark-override .model-option-subtitle {
            color: #94a3b8;
          }
          .ai-panel-dark-override .ai-chip {
            background: rgba(30, 41, 59, 0.85);
            border-color: rgba(148, 163, 184, 0.25);
            color: #cbd5e1;
          }
          .ai-panel-dark-override .ai-chip:hover {
            background: rgba(56, 189, 248, 0.18);
            border-color: rgba(56, 189, 248, 0.45);
            color: #e0f2fe;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-actions {
            background: rgba(15, 23, 42, 0.78);
            border: 1px solid rgba(148, 163, 184, 0.2);
            box-shadow: none;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn {
            color: #cbd5e1;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn svg {
            color: #cbd5e1;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn:hover:not(:disabled) {
            background: rgba(148, 163, 184, 0.16);
            color: #f8fafc;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn:hover:not(:disabled) svg {
            color: #f8fafc;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.active {
            background: rgba(56, 189, 248, 0.2);
            color: #7dd3fc;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.active svg {
            color: #7dd3fc;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn:disabled {
            opacity: 0.35;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.danger-hover:hover:not(:disabled) {
            background: rgba(239, 68, 68, 0.2);
            color: #fca5a5;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.danger-hover:hover:not(:disabled) svg {
            color: #fca5a5;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-confirm {
            background: rgba(127, 29, 29, 0.38);
            border: 1px solid rgba(248, 113, 113, 0.45);
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.confirm-yes {
            background: rgba(239, 68, 68, 0.28);
            color: #fecaca;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.confirm-yes:hover {
            background: rgba(239, 68, 68, 0.48);
            color: #fff;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.confirm-no {
            color: #cbd5e1;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-btn.confirm-no:hover {
            background: rgba(148, 163, 184, 0.22);
            color: #f8fafc;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-group {
            background: transparent;
            border-color: transparent;
          }
          .ai-panel-dark-override.ai-panel-light .chat-header-divider {
            background: rgba(148, 163, 184, 0.22);
          }
          .ai-panel-dark-override.ai-panel-light .tool-event {
            background: rgba(15, 23, 42, 0.85);
            border: 1px solid rgba(148, 163, 184, 0.22);
            color: #e2e8f0;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event.success {
            background: rgba(6, 78, 59, 0.28);
            border-color: rgba(52, 211, 153, 0.36);
          }
          .ai-panel-dark-override.ai-panel-light .tool-event.success .te-icon {
            color: #34d399;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event.error {
            background: rgba(127, 29, 29, 0.28);
            border-color: rgba(248, 113, 113, 0.38);
          }
          .ai-panel-dark-override.ai-panel-light .tool-event.error .te-icon {
            color: #f87171;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event.unknown {
            background: rgba(120, 53, 15, 0.25);
            border-color: rgba(251, 191, 36, 0.36);
          }
          .ai-panel-dark-override.ai-panel-light .tool-event.unknown .te-icon {
            color: #fbbf24;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event .te-name {
            color: #f1f5f9;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event .te-wrench {
            color: #94a3b8;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event .te-arg {
            background: rgba(30, 41, 59, 0.9);
            border-color: rgba(148, 163, 184, 0.22);
          }
          .ai-panel-dark-override.ai-panel-light .tool-event .te-arg-k {
            color: #7dd3fc;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event .te-arg-v {
            color: #cbd5e1;
          }
          .ai-panel-dark-override.ai-panel-light .tool-event .te-error {
            color: #fca5a5;
          }
          .ai-panel-dark-override.ai-panel-light .msg-tier-badge {
            background: rgba(30, 41, 59, 0.88);
            border: 1px solid rgba(148, 163, 184, 0.24);
            color: #cbd5e1;
          }
          .ai-panel-dark-override.ai-panel-light .msg-replayed-badge {
            background: rgba(120, 53, 15, 0.3);
            border: 1px solid rgba(251, 191, 36, 0.35);
            color: #fde68a;
          }
          .ai-panel-dark-override.ai-panel-light .msg-save-recipe {
            background: rgba(14, 116, 144, 0.24);
            border: 1px solid rgba(56, 189, 248, 0.38);
            color: #7dd3fc;
          }
          .ai-panel-dark-override.ai-panel-light .msg-save-recipe:hover {
            background: rgba(14, 116, 144, 0.42);
            border-color: rgba(56, 189, 248, 0.65);
            color: #e0f2fe;
          }
          .ai-panel-dark-override.ai-panel-light .msg-recipe-saved {
            background: rgba(6, 78, 59, 0.32);
            border: 1px solid rgba(52, 211, 153, 0.38);
            color: #6ee7b7;
          }
          .ai-panel-dark-override.ai-panel-light .msg-resume-btn {
            background: rgba(14, 116, 144, 0.24);
            border: 1px solid rgba(56, 189, 248, 0.38);
            color: #7dd3fc;
          }
          .ai-panel-dark-override.ai-panel-light .chat-submit-btn.send {
            background: rgba(30, 41, 59, 0.85);
            border: 1px solid rgba(148, 163, 184, 0.25);
            color: #94a3b8;
          }
          .ai-panel-dark-override.ai-panel-light .chat-submit-btn.send.ready {
            background: #0284c7;
            border-color: #38bdf8;
            color: #ffffff;
          }
          .ai-panel-dark-override.ai-panel-light .chat-submit-btn.send.ready:hover {
            background: #0369a1;
          }
          .ai-panel-dark-override .chat-attach-menu {
            background: rgba(15, 23, 42, 0.98);
            border-color: rgba(148, 163, 184, 0.25);
            color: #e2e8f0;
          }
          .ai-panel-dark-override .panel-close {
            color: #cbd5e1;
          }
          .ai-panel-dark-override .panel-close:hover {
            color: #f8fafc;
            background: rgba(148, 163, 184, 0.18);
          }
          .ai-panel-dark-override .live-process-count {
            background: rgba(30, 41, 59, 0.85);
            border-color: rgba(148, 163, 184, 0.22);
            color: #cbd5e1;
          }
        `}</style>
      )}
      {!chatCollapsed && (
        <>
          <div
            className="chat-resize-handle chat-resize-w"
            onPointerDown={onHandlePointerDown('width')}
            onDoubleClick={() => setChatPanelWidth(DEFAULT_PANEL_W)}
            aria-hidden="true"
            title="Drag to resize width · double-click to reset"
          />
          <div
            className="chat-resize-handle chat-resize-h"
            onPointerDown={onHandlePointerDown('height')}
            onDoubleClick={() => setChatPanelHeight(null)}
            aria-hidden="true"
            title="Drag to resize height · double-click to reset"
          />
        </>
      )}

      <Panel
        title="Earth Copilot"
        icon={<Bot size={15} strokeWidth={1.6} />}
        accentColor={isLight ? '#0284c7' : '#38bdf8'}
        iconColor={isLight ? '#0284c7' : '#38bdf8'}
        titleColor={isLight ? '#0f172a' : '#f1f5f9'}
        headerBackground={isLight ? '#f8fafc' : 'rgba(15, 23, 42, 0.98)'}
        onClose={() => setShowAI(false)}
        headerActions={
          <div className="chat-header-actions" role="toolbar" aria-label="AI Copilot actions">
            {chatCollapsed && aiTyping && <span className="chat-collapsed-indicator" aria-hidden="true" />}

            {/* Group 1: Session Navigation */}
            <div className="chat-header-group" role="group" aria-label="Conversation controls">
              <button
                type="button"
                className={`chat-header-btn ${showChatHistory ? 'active' : ''}`}
                onClick={() => setShowChatHistory(!showChatHistory)}
                title={showChatHistory ? 'Close chat history' : 'Chat history'}
                aria-label="Chat history"
                aria-pressed={showChatHistory}
              >
                <History size={13.5} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                className="chat-header-btn"
                onClick={handleNewChat}
                title="New chat"
                aria-label="New chat"
              >
                <Plus size={13.5} strokeWidth={1.5} />
              </button>
            </div>

            <span className="chat-header-divider" aria-hidden="true" />

            {/* Group 2: Globe AI Canvas Actions */}
            <div className="chat-header-group" role="group" aria-label="Globe AI actions">
              <button
                type="button"
                className="chat-header-btn"
                onClick={undoLastAgentAction}
                disabled={!canUndo}
                title={canUndo ? `Undo last globe action (${agentActionCount})` : 'No globe actions to undo'}
                aria-label="Undo last globe action"
              >
                <RotateCcw size={13.5} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                className="chat-header-btn"
                onClick={clearAllAgentActions}
                disabled={!canUndo}
                title={canUndo ? 'Clear AI layers & markers from globe' : 'No AI items on globe to clear'}
                aria-label="Clear AI layers and markers from globe"
              >
                <Eraser size={13.5} strokeWidth={1.5} />
              </button>
            </div>

            <span className="chat-header-divider" aria-hidden="true" />

            {/* Group 3: Destructive Deletion */}
            <div className="chat-header-group" role="group" aria-label="Delete conversation">
              {isConfirmingDelete ? (
                <span className="chat-header-confirm" role="group" aria-label="Confirm delete conversation">
                  <button
                    type="button"
                    className="chat-header-btn confirm-yes"
                    onClick={handleDeleteClick}
                    title="Confirm delete conversation"
                    aria-label="Confirm delete conversation"
                  >
                    <Check size={13} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    className="chat-header-btn confirm-no"
                    onClick={() => {
                      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
                      setConfirmDelete(false);
                    }}
                    title="Cancel"
                    aria-label="Cancel"
                  >
                    <X size={13} strokeWidth={1.8} />
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="chat-header-btn danger-hover"
                  onClick={handleDeleteClick}
                  disabled={!hasMessages}
                  title={hasMessages ? 'Delete current conversation' : 'No messages to delete'}
                  aria-label="Delete current conversation"
                >
                  <Trash2 size={13.5} strokeWidth={1.5} />
                </button>
              )}
            </div>

            <span className="chat-header-divider" aria-hidden="true" />

            {/* Group 4: Panel Collapse Toggle */}
            <button
              type="button"
              className="chat-header-btn"
              onClick={() => setChatCollapsed(!chatCollapsed)}
              title={chatCollapsed ? 'Expand chat panel' : 'Minimize chat panel'}
              aria-label={chatCollapsed ? 'Expand chat panel' : 'Minimize chat panel'}
              aria-expanded={!chatCollapsed}
            >
              {chatCollapsed ? <ChevronUp size={13.5} strokeWidth={1.5} /> : <ChevronDown size={13.5} strokeWidth={1.5} />}
            </button>
          </div>
        }
        style={{
          height: chatCollapsed ? 46 : (chatPanelHeight ? `min(${chatPanelHeight}px, calc(100vh - 116px))` : 'calc(100vh - 128px)'),
          maxHeight: chatCollapsed ? 46 : 'calc(100vh - 116px)',
          background: isLight ? '#ffffff' : 'rgba(12, 18, 36, 0.96)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
          border: isLight ? '1px solid #e2e8f0' : '1px solid rgba(56, 189, 248, 0.25)',
          boxShadow: isLight
            ? '0 16px 40px rgba(15, 23, 42, 0.10), 0 0 1px rgba(0, 0, 0, 0.06)'
            : '0 16px 40px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(56, 189, 248, 0.08)',
          color: isLight ? '#0f172a' : '#e2e8f0',
          borderRadius: '14px',
        }}
      >
        {!chatCollapsed && (
          <>
            <ChatTabs
              onBeforeTabSwitch={() => {
                const activeTabId = useChatStore.getState().activeTabId;
                if (activeTabId) useChatStore.getState().abortTabStream(activeTabId);
                abortControllerRef.current?.abort();
                abortControllerRef.current = null;
                useChatStore.getState().setAiTyping(false);
                cleanupThinkingSteps(true);
              }}
            />

            <ErrorBoundary label="Chat Content">
              <ChatPanelContent
                aiMessages={aiMessages}
                aiTyping={aiTyping}
                streamingRenderer={streamingRenderer}
                virtualizedChatRef={virtualizedChatRef}
                agentSteps={agentSteps}
                pipelineProgress={pipelineProgress}
                focusLocation={focusLocation}
                toggleLayer={toggleLayer}
                executePlanFromCard={executePlanFromCard}
                togglePlanStep={togglePlanStep}
                rerunWithParam={rerunWithParam}
                resumeMessage={resumeMessage}
                sendAI={sendAI}
                onEditMessage={handleEditMessage}
              />
            </ErrorBoundary>

            <HumanOverrideBanner />

            {activeFork && (
              <div
                className="ai-active-fork-banner"
                style={{
                  margin: '8px 12px 6px',
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: 'linear-gradient(135deg, rgba(245, 158, 11, 0.14), rgba(249, 115, 22, 0.08))',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <GitFork size={13} color="#b45309" />
                    <span style={{ fontWeight: 800, fontSize: '11px', color: '#b45309', letterSpacing: '0.04em' }}>
                      PARALLEL REALITY FOCUS
                    </span>
                    <span style={{
                      fontSize: '9px',
                      background: 'rgba(245, 158, 11, 0.25)',
                      color: '#b45309',
                      padding: '1px 6px',
                      borderRadius: '4px',
                      fontWeight: 700,
                      textTransform: 'uppercase',
                    }}>
                      {activeFork.disruptionType || 'Simulation'}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => { setActiveFork(null); setStudyAreaBbox(null); }}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: '#92400e',
                      cursor: 'pointer',
                      fontSize: '11px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 2,
                      padding: '2px 4px',
                      borderRadius: 4,
                      fontWeight: 600,
                    }}
                    title="Unlock Copilot from this dome and return to global scope"
                  >
                    <X size={12} /> Clear Focus
                  </button>
                </div>

                <div style={{ fontSize: '11px', color: '#451a03', fontWeight: 600, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>{activeFork.name}</span>
                  <span style={{ color: '#78350f', fontSize: '10px' }}>
                    {activeFork.lat.toFixed(2)}°, {activeFork.lon.toFixed(2)}° · {(activeFork.radiusM / 1000).toFixed(0)} km buffer
                  </span>
                </div>

                <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '2px' }}>
                  <button
                    type="button"
                    onClick={() => focusLocation(activeFork.lat, activeFork.lon, { height: Math.max(80000, activeFork.radiusM * 2.8) })}
                    style={{
                      background: '#ffffff',
                      border: '1px solid rgba(245, 158, 11, 0.35)',
                      color: '#b45309',
                      padding: '3px 8px',
                      borderRadius: '5px',
                      fontSize: '10px',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      fontWeight: 600,
                    }}
                  >
                    <Crosshair size={11} /> Fly to Dome
                  </button>
                  <button
                    type="button"
                    onClick={() => sendAI(`Assess the immediate hazard risk and critical infrastructure impact inside parallel reality "${activeFork.name}" (${(activeFork.radiusM / 1000).toFixed(0)}km buffer around ${activeFork.lat.toFixed(2)}°, ${activeFork.lon.toFixed(2)}°).`)}
                    style={{
                      background: '#ffffff',
                      border: '1px solid rgba(245, 158, 11, 0.35)',
                      color: '#b45309',
                      padding: '3px 8px',
                      borderRadius: '5px',
                      fontSize: '10px',
                      cursor: 'pointer',
                      fontWeight: 600,
                    }}
                  >
                    ⚡ Assess Dome Hazards
                  </button>
                  <button
                    type="button"
                    onClick={() => sendAI(`What maritime vessels, flights, and population centers are disrupted within this ${activeFork.name} simulation?`)}
                    style={{
                      background: '#ffffff',
                      border: '1px solid rgba(245, 158, 11, 0.35)',
                      color: '#b45309',
                      padding: '3px 8px',
                      borderRadius: '5px',
                      fontSize: '10px',
                      cursor: 'pointer',
                      fontWeight: 600,
                    }}
                  >
                    🚢 Disrupted Assets
                  </button>
                </div>
              </div>
            )}

            {activeLayers.length > 0 && (
              <div className="ai-active-layers">
                <span className="ai-active-layers-label">Active layers</span>
                <div className="ai-active-layers-list">
                  {activeLayers.map(layer => (
                    <button
                      key={layer.id}
                      className="ai-active-layer-chip"
                      onClick={() => toggleLayer(layer.id)}
                      title={`Click to close ${layer.label}`}
                    >
                      {layer.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {sandboxWorkspaceId && uploadedFiles.length > 0 && (
              <div className="sandbox-file-upload">
                <span className="sandbox-workspace-badge">Workspace active</span>
                <span className="sandbox-file-name">{uploadedFiles.length} file(s)</span>
              </div>
            )}

            {aiMessages.length === 0 && (
              <div className="chat-welcome" role="note" style={{ maxHeight: 220, overflowY: 'auto', flexShrink: 1, minHeight: 0 }}>
                <div className="chat-welcome-head">
                  <Sparkles size={14} style={{ color: isLight ? '#0284c7' : '#38bdf8' }} />
                  <span>Earth Intelligence Copilot</span>
                </div>
                <div className="chat-welcome-sub">
                  {activeFork
                    ? `Copilot spatial intelligence is locked to parallel reality "${activeFork.name}" (${(activeFork.radiusM / 1000).toFixed(0)} km buffer). All queries analyze the counterfactual simulation inside this dome.`
                    : 'Query 106 live scientific data layers, global flight radar, satellite orbits, or upload datasets for instant spatial synthesis.'}
                </div>
                <div className="ai-suggestion-chips">
                  {(activeFork ? [
                    `Assess ${activeFork.name} Hazards`,
                    'Disrupted Maritime & Aviation Assets',
                    'Critical Infrastructure Exposure',
                    'Compare Divergence with Ground Truth',
                  ] : (adaptiveSuggestions.length > 0 ? adaptiveSuggestions : [
                    'Show earthquake data', 'Show flight tracks', 'Aircraft near Delhi',
                    'Analyze quake stats', 'Active wildfires', 'Storm tracking',
                  ])).map(chip => (
                    <button key={chip} className="ai-chip" onClick={() => sendAI(chip)}>{chip}</button>
                  ))}
                </div>
              </div>
            )}

            {/* Fixed quick actions — one clear intent per button so the small
                local model needs a single tool round. */}
            <QuickActions onPick={prompt => sendAI(prompt)} disabled={aiTyping} />

            {/* Integrated chat composer */}
            <div className="chat-composer-card" style={{ position: 'relative' }}>
              {isSlashActive && filteredSlashCommands.length > 0 && (
                <SlashCommandMenu
                  query={aiInput}
                  selectedIndex={safeSlashIndex}
                  onSelect={handleSelectSlashCommand}
                  onClose={() => setSlashDismissed(true)}
                />
              )}

              {chatImages.length > 0 && (
                <div className="chat-image-previews" aria-label="Pending image uploads">
                  {chatImages.map(img => (
                    <div key={img.id} className="chat-image-preview">
                      <img src={img.dataUrl} alt={img.fileName} />
                      <button
                        type="button"
                        onClick={() => setChatImages(prev => prev.filter(i => i.id !== img.id))}
                        aria-label={`Remove ${img.fileName}`}
                        title="Remove image"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <textarea
                ref={inputRef}
                className="chat-composer-input"
                placeholder={editingMessageId != null ? 'Edit your message — press Enter to apply and regenerate…' : 'Ask anything, explore layers, or type / for commands…'}
                value={aiInput}
                rows={1}
                onChange={e => {
                  const val = e.target.value;
                  setAiInput(val);
                  if (slashDismissed && !val.startsWith('/')) {
                    setSlashDismissed(false);
                  } else if (val.startsWith('/') && slashDismissed && val.length === 1) {
                    setSlashDismissed(false);
                  }
                }}
                onInput={e => {
                  const el = e.currentTarget;
                  el.style.height = 'auto';
                  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
                }}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (isSlashActive && filteredSlashCommands.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setSlashSelectedIndex(prev => (prev + 1) % filteredSlashCommands.length);
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setSlashSelectedIndex(prev => (prev - 1 + filteredSlashCommands.length) % filteredSlashCommands.length);
                      return;
                    }
                    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                      e.preventDefault();
                      const chosen = filteredSlashCommands[safeSlashIndex] || filteredSlashCommands[0];
                      if (chosen) {
                        handleSelectSlashCommand(chosen);
                        return;
                      }
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setSlashDismissed(true);
                      return;
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAI(); }
                }}
                aria-label="Chat message input"
              />

              <div className="chat-composer-toolbar">
                <div className="chat-composer-left">
                  {/* Unified Attachment menu */}
                  <div className="chat-attach-wrap" ref={attachMenuRef}>
                    <button
                      type="button"
                      className={`chat-composer-icon-btn ${showAttachMenu ? 'active' : ''}`}
                      onClick={() => setShowAttachMenu(v => !v)}
                      title="Attach file, image, or dataset"
                      aria-label="Attach file"
                    >
                      <Paperclip size={14} />
                    </button>
                    {showAttachMenu && (
                      <div className="chat-attach-menu">
                        <label className="chat-attach-menu-item">
                          <ImageIcon size={14} />
                          <span>Upload Image (Vision)</span>
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/gif"
                            style={{ display: 'none' }}
                            onChange={e => {
                              const f = e.target.files?.[0];
                              if (f) handleImageUpload(f);
                              setShowAttachMenu(false);
                            }}
                          />
                        </label>
                        <label className="chat-attach-menu-item">
                          <FileSpreadsheet size={14} />
                          <span>Analyze Dataset (.csv, .json, .geojson)</span>
                          <input
                            type="file"
                            accept=".csv,.json,.geojson"
                            style={{ display: 'none' }}
                            onChange={e => {
                              const f = e.target.files?.[0];
                              if (f) handleDataFileUpload(f);
                              setShowAttachMenu(false);
                            }}
                          />
                        </label>
                        <label className="chat-attach-menu-item">
                          <Paperclip size={14} />
                          <span>General File Upload</span>
                          <input
                            type="file"
                            style={{ display: 'none' }}
                            onChange={e => {
                              const f = e.target.files?.[0];
                              if (f) handleFileUpload(f);
                              setShowAttachMenu(false);
                            }}
                          />
                        </label>
                      </div>
                    )}
                  </div>

                  {/* Clean Model Selector Pill */}
                  <ModelSelector />

                  {sandboxWorkspaceId && <span className="sandbox-workspace-pill">Workspace</span>}
                </div>

                <div className="chat-composer-right">
                  {/* Voice input button */}
                  {voiceSupported && (
                    <button
                      type="button"
                      className={`chat-composer-icon-btn voice-btn ${isListening ? 'listening' : ''}`}
                      onClick={toggleVoiceInput}
                      title={isListening ? 'Listening… click to stop' : 'Voice input'}
                      aria-label={isListening ? 'Stop voice input' : 'Start voice input'}
                    >
                      {isListening ? <Square size={12} fill="currentColor" /> : <Mic size={15} />}
                    </button>
                  )}

                  {/* Read last response aloud */}
                  <button
                    type="button"
                    className={`chat-composer-icon-btn ${speaking ? 'active' : ''}`}
                    title={speaking ? 'Stop reading' : 'Read aloud last reply'}
                    aria-label={speaking ? 'Stop reading response' : 'Read aloud last reply'}
                    onClick={speaking ? stopSpeaking : () => speakResponse(aiMessages.filter(m => m.role === 'assistant').slice(-1)[0]?.content || '')}
                  >
                    {speaking ? <Square size={12} fill="currentColor" /> : <Volume2 size={14} />}
                  </button>

                  {/* Share transcript */}
                  <button
                    type="button"
                    className="chat-composer-icon-btn"
                    title="Share session transcript"
                    aria-label="Share session"
                    disabled={aiMessages.length === 0 || !isOnline()}
                    onClick={handleShare}
                  >
                    <Link size={14} />
                  </button>

                  {/* PDF Export */}
                  <button
                    type="button"
                    className={`chat-composer-icon-btn ${pdfExporting ? 'active' : ''}`}
                    onClick={handlePdfExport}
                    title="Export conversation as PDF report"
                    aria-label="Export conversation as PDF report"
                    disabled={aiMessages.length === 0}
                  >
                    {pdfExporting ? <CheckCircle size={14} /> : <FileDown size={14} />}
                  </button>

                  {/* Send / Stop button */}
                  {aiTyping ? (
                    <button
                      type="button"
                      className="chat-submit-btn stop"
                      onClick={handleStop}
                      title="Stop generating"
                      aria-label="Stop generating"
                    >
                      <Square size={11} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`chat-submit-btn send ${aiInput.trim() || chatImages.length > 0 ? 'ready' : ''}`}
                      onClick={() => sendAI()}
                      disabled={!aiInput.trim() && chatImages.length === 0}
                      title="Send message"
                      aria-label="Send message"
                    >
                      <Send size={13} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {showShareDialog && (
              <div className="chat-share-toast">
                {shareUrl ? 'Share link copied to clipboard!' : 'Generating shareable link…'}
              </div>
            )}

            {!browserOnline && (
              <div className="chat-offline-banner">
                Offline — {queuedCount > 0 ? `${queuedCount} question${queuedCount === 1 ? '' : 's'} queued. ` : ''}they send when the connection returns
              </div>
            )}
          </>
        )}
      </Panel>
    </div>
  );
}

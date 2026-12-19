/**
 * @file TerminalPane
 * @description Self-contained terminal pane for the desktop grid layout.
 *   Owns its own WebSocket, xterm.js instance, and attach/detach lifecycle so
 *   multiple panes can be live at once — each streaming a different tmux
 *   session. The single-pane mobile TerminalScreen keeps its own code path.
 *   Chrome is one 28px strip: state glyph, name, a server chip when not on
 *   the main box, "Waiting 4m", and (focused pane only) the answer chips
 *   read from the prompt on screen, first chip accented; pane actions show
 *   on hover. A 2px rail on the left edge carries the waiting state; the
 *   focused pane gets the accent hairline (styles: .pl-pane). The terminal
 *   is fitted to whole rows and sits on the bottom edge. Files dropped on a
 *   pane upload to the server and offer "Insert path".
 */

import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { WebLinksAddon } from '@xterm/addon-web-links';
import type { ServerMessage, SessionInfo, TmuxWindowInfo } from '@persalink/shared/protocol';
import { WSClient } from '../lib/ws';
import { useAppStore } from '../stores/appStore';
import { handleOsc52 } from '../lib/clipboardBridge';
import { useTerminalStyleStore, getTheme, getFontStack } from '../stores/terminalStyleStore';
import { useVoiceInput, voiceSupported } from '../lib/voiceInput';
import { getInitialDims, saveDims } from '../lib/terminalDims';
import { createSwipeAutoSpacer, listenForCommits } from '../lib/swipeAutoSpace';
import { uploadFiles } from '../lib/upload';
import { cleanTerminalCopy } from '@persalink/shared/cleanCopy';
import { openExternal, promptOpen } from '../lib/linkOpen';
import { ClaudeReplyPanel } from './ClaudeReplyPanel';
import { Composer, wrapForPaste } from './Composer';
import type { ClaudeReplyState } from '../stores/appStore';
import { PANE_COMMAND_EVENT, type PaneCommandDetail } from '../lib/paneCommands';
import { answerOptions, chipLabel, isRedirectOption, isTick, NEXT_KEY, promptOnScreen, samePromptState, type ClaudePrompt, type PromptOption } from '../lib/claudePrompt';
import { rowInset } from '../lib/terminalDims';
import { sentSentence } from '../lib/statusLine';
import { sessionTitle, stateKey, stateWord } from '../lib/sessionState';
import { useUiStore } from '../stores/uiStore';
import { SessionIcon } from './ui/ProfileTile';
import { AnswerChips } from './ui/AnswerChips';
import { IconButton } from './ui/IconButton';
import { ClipboardCopy, Link2, MessageSquare, Mic, Paperclip, X } from 'lucide-react';

interface TerminalPaneProps {
  paneId: string;
  paneNumber: number;
  sessionId: string | null;
  serverUrl: string;
  authToken: string;
  /** Label shown when this pane is bound to a NON-active server (multi-server
   *  phase 2) — null for active-server panes. */
  serverBadge?: string | null;
  isFocused: boolean;
  /** A right panel is open and this pane is not the focused one: strip only
   *  (still live; a click brings it up). */
  collapsed?: boolean;
  /** Flex order in the right-panel column (focused pane first). */
  order?: number;
  onFocus: () => void;
  onClear: () => void;
  onPickSession: () => void;
}

function WindowTab({ w, onSelect, onRename }: {
  w: TmuxWindowInfo;
  onSelect: () => void;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(w.name);
  const inputRef = useRef<HTMLInputElement>(null);

  const startEditing = () => {
    setEditName(w.name);
    setEditing(true);
    setTimeout(() => inputRef.current?.select(), 0);
  };

  const commitRename = () => {
    const trimmed = editName.trim();
    if (trimmed && trimmed !== w.name) onRename(trimmed);
    setEditing(false);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={editName}
        onChange={(e) => setEditName(e.target.value)}
        onBlur={commitRename}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commitRename();
          if (e.key === 'Escape') setEditing(false);
        }}
        className="shrink-0 w-24 px-2 py-0.5 bg-zinc-800 border border-zinc-600 rounded text-[11px] text-zinc-100 outline-none"
        autoFocus
      />
    );
  }

  return (
    <button
      onClick={onSelect}
      onDoubleClick={startEditing}
      title="Double-click to rename"
      className={`shrink-0 px-2 py-0.5 text-[11px] rounded transition-colors ${
        w.active ? 'bg-zinc-700 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
      }`}
    >
      {w.name}
    </button>
  );
}

export function TerminalPane({
  paneId, sessionId, serverUrl, authToken, serverBadge = null, isFocused, collapsed = false, order, onFocus, onClear, onPickSession,
}: TerminalPaneProps) {
  // The numbered prompt on screen (focused + waiting only), for answer chips.
  const [prompt, setPrompt] = useState<ClaudePrompt | null>(null);
  // Files dropped on the pane: dragging over it, and the paths just uploaded.
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const [dropped, setDropped] = useState<string[] | null>(null);
  const promptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read by the socket handler, which is mounted once.
  const watchPromptRef = useRef(false);
  const [attachedSession, setAttachedSession] = useState<SessionInfo | null>(null);
  const [windows, setWindows] = useState<TmuxWindowInfo[]>([]);
  const [connState, setConnState] = useState<'connecting' | 'ready' | 'reconnecting' | 'disconnected'>('connecting');

  const [uploading, setUploading] = useState(false);
  const filesDisabled = useAppStore((s) => s.filesDisabled);
  // Harvested links — non-null shows the in-pane panel (server rejoins
  // tmux-wrapped URLs via capture-pane -J; see LinkSheet in TerminalScreen).
  const [paneLinks, setPaneLinks] = useState<string[] | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  // "Copy from Claude" dropdown — null = closed.
  const [claudeReply, setClaudeReply] = useState<ClaudeReplyState | null>(null);
  const claudeReplyOpenRef = useRef(false);
  useEffect(() => { claudeReplyOpenRef.current = claudeReply !== null; }, [claudeReply]);
  const [composerOpen, setComposerOpen] = useState(false);
  // Which session's frame xterm is currently showing. A reconnect re-attaches
  // the same session: keep that frame on screen (no reset, no history
  // prefill) and let tmux's redraw paint over it, instead of flashing black.
  const renderedSessionRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const wsRef = useRef<WSClient | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string | null>(sessionId);
  // A collapsed pane (a right panel is open) has a 0px terminal box; fitting
  // it would shrink its tmux window to one row for every attached client.
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // Set when an attach landed while collapsed: the next fit sends its size.
  const owesResizeRef = useRef(false);
  // The attached session, for handlers registered once (digit answers).
  const attachedRef = useRef<SessionInfo | null>(null);
  const pendingRef = useRef<Array<{ data: string; sessionId: string }>>([]);
  const authedRef = useRef(false);
  const resizeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Composition state needs to be resettable from outside the xterm-mount
  // effect (on session change, on pane blur), so it lives in refs the
  // mount effect closes over.
  const compositionResetRef = useRef<(() => void) | null>(null);
  // Hold callbacks in refs so the xterm effect can stay mounted across
  // re-renders that only change parent callbacks (e.g. focus shifting).
  const onFocusRef = useRef(onFocus);
  useEffect(() => { onFocusRef.current = onFocus; }, [onFocus]);
  const onClearRef = useRef(onClear);
  useEffect(() => { onClearRef.current = onClear; }, [onClear]);

  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);

  // Puts back the space between swiped words (lib/swipeAutoSpace). It hears
  // every send, so it knows what is before the cursor.
  const [autoSpacer] = useState(createSwipeAutoSpacer);
  const sendInput = useCallback((data: string) => {
    autoSpacer.noteSent(data);
    wsRef.current?.send({ type: 'session.input', data });
  }, [autoSpacer]);
  // A key that answers a question is not text on the prompt.
  const sendAnswerKey = useCallback((key: string) => {
    sendInput(key);
    autoSpacer.reset();
  }, [sendInput, autoSpacer]);

  const sendResize = useCallback((cols: number, rows: number) => {
    wsRef.current?.send({ type: 'session.resize', cols, rows });
  }, []);

  // The pane's mic types each finished phrase straight into the session, like
  // a keyboard; nothing is sent until Enter. The composer has its own mic.
  const canDictate = useMemo(() => voiceSupported(), []);
  const voice = useVoiceInput(useCallback((text: string) => {
    sendInput(text);
  }, [sendInput]));
  useEffect(() => {
    if (!voice.error) return;
    useAppStore.getState().pushNotification('error', voice.error, 'voice');
  }, [voice.error]);

  // Toggles read the open state through refs: a socket send doesn't belong
  // inside a setState updater (React may run updaters twice).
  const paneLinksOpenRef = useRef(false);
  useEffect(() => { paneLinksOpenRef.current = paneLinks !== null; }, [paneLinks]);

  const toggleLinks = useCallback(() => {
    if (paneLinksOpenRef.current) {
      setPaneLinks(null);
      return;
    }
    wsRef.current?.send({ type: 'session.links' });
  }, []);

  const toggleClaudeReply = useCallback(() => {
    if (claudeReplyOpenRef.current) {
      setClaudeReply(null);
      return;
    }
    claudeReplyOpenRef.current = true; // the reply may land before the next render
    setClaudeReply('loading');
    wsRef.current?.send({ type: 'claude.reply' });
  }, []);

  // Composer → session: one bracketed paste (when the program enabled it, as
  // Claude Code does), then Enter as its own write so the program sees the
  // paste end before the submit.
  const sendComposed = useCallback((text: string) => {
    const bracketed = termRef.current?.modes.bracketedPasteMode ?? false;
    sendInput(wrapForPaste(text, bracketed));
    setTimeout(() => sendInput('\r'), 60);
  }, [sendInput]);

  const closeComposer = useCallback(() => {
    setComposerOpen(false);
    termRef.current?.focus();
  }, []);

  // Keyboard shortcuts addressed to this pane (see lib/paneCommands).
  useEffect(() => {
    const onCommand = (e: Event) => {
      const { paneId: target, command, data } = (e as CustomEvent<PaneCommandDetail>).detail;
      if (target !== paneId || !sessionIdRef.current) return;
      if (command === 'composer') setComposerOpen((open) => !open);
      else if (command === 'links') toggleLinks();
      else if (command === 'claude') toggleClaudeReply();
      else if (command === 'upload') fileInputRef.current?.click();
      else if (command === 'insert' && data) { sendInput(data); termRef.current?.focus(); }
      else if (command === 'answer' && data) {
        // Only an agent that is waiting, with a numbered prompt on screen,
        // takes a digit; anything else is left alone (a numbered list in a
        // finished reply is not a question, and the key was not meant for a shell).
        const att = attachedRef.current;
        if (!att || stateKey(att) !== 'waiting') return;
        const option = termRef.current ? promptOnScreen(termRef.current)?.options.find((o) => o.key === data) : undefined;
        if (!option) return;
        answerRef.current(option);
      } else return;
      e.preventDefault();
    };
    window.addEventListener(PANE_COMMAND_EVENT, onCommand);
    return () => window.removeEventListener(PANE_COMMAND_EVENT, onCommand);
  }, [paneId, toggleLinks, toggleClaudeReply, sendInput]);

  // A closed composer hands typing back to the terminal.
  useEffect(() => {
    if (!composerOpen) termRef.current?.focus();
  }, [composerOpen]);

  const selectWindow = useCallback((index: number) => {
    wsRef.current?.send({ type: 'window.select', windowIndex: index });
  }, []);

  const renameWindow = useCallback((index: number, name: string) => {
    wsRef.current?.send({ type: 'window.rename', windowIndex: index, name });
  }, []);

  const renameSession = useCallback((sessionId: string, name: string) => {
    wsRef.current?.send({ type: 'session.rename', sessionId, name });
  }, []);

  const [renamingSession, setRenamingSession] = useState(false);
  const [sessionEditName, setSessionEditName] = useState('');
  const sessionNameInputRef = useRef<HTMLInputElement>(null);

  const handleFileUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const paths = await uploadFiles(files, { serverUrl, authToken });
      // Paste all uploaded paths space-separated, with a trailing space so the
      // user can keep typing (e.g. a command in front of the file list).
      if (paths.length > 0) sendInput(paths.join(' ') + ' ');
    } catch (err) {
      // Surface upload failures instead of leaving an unhandled rejection.
      useAppStore.getState().pushNotification(
        'error',
        `Upload failed: ${err instanceof Error ? err.message : err}`,
        'upload',
      );
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      // The file picker stole focus — hand it back so typing resumes.
      termRef.current?.focus();
    }
  }, [serverUrl, authToken, sendInput]);

  // ------------------------------------------------------------------
  // Answer chips: read the prompt on screen shortly after output settles,
  // only for the focused pane while its agent waits.
  // ------------------------------------------------------------------
  const readPrompt = useCallback(() => {
    const t = termRef.current;
    const next = t && watchPromptRef.current ? promptOnScreen(t) : null;
    setPrompt((cur) => (cur && next && samePromptState(cur, next) ? cur : next));
  }, []);
  const schedulePromptCheckRef = useRef<() => void>(() => {});
  schedulePromptCheckRef.current = () => {
    if (promptTimerRef.current) clearTimeout(promptTimerRef.current);
    promptTimerRef.current = setTimeout(readPrompt, 180);
  };
  useEffect(() => () => { if (promptTimerRef.current) clearTimeout(promptTimerRef.current); }, []);

  // ------------------------------------------------------------------
  // WebSocket lifecycle — one connection per pane, reused across sessions
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!serverUrl || !authToken) return;

    const hostOnly = serverUrl.trim().replace(/^(wss?|https?):\/\//i, '');
    const scheme = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    const wsUrl = `${scheme}${hostOnly}`;

    const client = new WSClient({
      url: wsUrl,
      onMessage: (msg: ServerMessage) => {
        switch (msg.type) {
          case 'auth.required':
            client.send({ type: 'auth.token', token: authToken });
            break;
          case 'auth.ok': {
            authedRef.current = true;
            setConnState('ready');
            const target = sessionIdRef.current;
            if (target) {
              const resuming = renderedSessionRef.current === target;
              const lines = resuming ? 0 : useTerminalStyleStore.getState().historyOnAttach;
              const t = termRef.current;
              const fallback = getInitialDims();
              client.send({
                type: 'session.attach',
                sessionId: target,
                cols: t?.cols ?? fallback.cols,
                rows: t?.rows ?? fallback.rows,
                scrollbackLines: lines,
              });
            }
            break;
          }
          case 'auth.failed':
            setConnState('disconnected');
            break;
          case 'session.attached': {
            if (msg.session.id !== sessionIdRef.current) break;
            setAttachedSession(msg.session);
            setWindows(msg.session.windows);
            const term = termRef.current;
            if (term) {
              // Same session coming back after a reconnect with no history
              // prefill: keep the last frame and scrollback; tmux's attach
              // redraw repaints the screen in place.
              const resuming = renderedSessionRef.current === msg.session.id && !msg.scrollback;
              renderedSessionRef.current = msg.session.id;
              if (!resuming) term.reset();
              // Optional history prefill — controlled by the
              // historyOnAttach setting (0 = skip). Sequence is critical:
              //   1. Write captured plain-text history (cursor advances)
              //   2. End on a newline so the next paint starts cleanly
              //   3. Clear the visible viewport with \e[2J and home the
              //      cursor with \e[H — this preserves the scrollback
              //      buffer above but gives the incoming PTY redraw a
              //      clean slate, avoiding the ANSI/plain-text collision
              //      that produced cursor corruption before.
              if (msg.scrollback) {
                term.write(
                  msg.scrollback.endsWith('\n') ? msg.scrollback : msg.scrollback + '\n'
                );
                term.write('\x1b[2J\x1b[H');
              }
              for (const entry of pendingRef.current) {
                if (entry.sessionId === msg.session.id) term.write(entry.data);
              }
              pendingRef.current = [];
              // Force tmux to redraw at our current size. Without this, if
              // the tmux session was sized by a prior client, the screen
              // paints at the wrong dimensions and content wraps into the
              // top-left corner of the pane.
              // A collapsed pane skips this: its 0px box would fit to one
              // row. It sends its real size when it expands (doFit).
              const box = containerRef.current;
              if (!collapsedRef.current && box && box.clientHeight >= 1 && box.clientWidth >= 1) {
                try { fitRef.current?.fit(); } catch { /* detached */ }
                client.send({ type: 'session.resize', cols: term.cols, rows: term.rows });
              } else {
                owesResizeRef.current = true;
              }
              // Repaint after the attach burst settles. Panes reuse ONE
              // terminal across session switches (reset → scrollback prefill
              // → tmux redraw), and the WebGL renderer sometimes leaves a
              // black frame after that sequence until the next viewport
              // change — users were scrolling up/down to force a paint.
              const repaint = () => {
                try { term.refresh(0, term.rows - 1); } catch { /* detached */ }
              };
              requestAnimationFrame(repaint);
              setTimeout(repaint, 350);
            }
            break;
          }
          case 'session.output': {
            if (msg.sessionId !== sessionIdRef.current) break;
            if (termRef.current) termRef.current.write(msg.data);
            else pendingRef.current.push({ data: msg.data, sessionId: msg.sessionId });
            if (watchPromptRef.current) schedulePromptCheckRef.current();
            break;
          }
          case 'session.ended':
            if (msg.sessionId === sessionIdRef.current) {
              renderedSessionRef.current = null;
              setAttachedSession(null);
              setWindows([]);
              // Clear the dead session's last frame immediately, and vacate
              // the pane slot ourselves. Active-server panes would also be
              // reconciled by the store's sessions.list, but a pane bound to
              // a REMOTE server has no reconcile — its own socket is the only
              // thing that knows the session died.
              termRef.current?.reset();
              onClearRef.current();
            }
            break;
          case 'session.detached':
            renderedSessionRef.current = null;
            setAttachedSession(null);
            setWindows([]);
            break;
          case 'sessions.list': {
            // Pick up rename / metadata changes for the session this pane
            // is currently attached to. Without this, custom names set via
            // session.rename never reach the pane's local state.
            const current = sessionIdRef.current;
            if (!current) break;
            const updated = msg.sessions.find((s) => s.id === current);
            if (updated) setAttachedSession(updated);
            break;
          }
          case 'windows.list':
            setWindows(msg.windows);
            break;
          case 'session.scrollback':
            if (termRef.current) termRef.current.write(msg.data);
            break;
          case 'session.links':
            setPaneLinks(msg.links);
            break;
          case 'claude.reply':
            // Ignore a late reply after the dropdown was closed.
            if (claudeReplyOpenRef.current) setClaudeReply(msg);
            break;
          case 'link.open':
            promptOpen(msg.url);
            break;
        }
      },
      onStateChange: (state) => {
        if (state === 'reconnecting') setConnState('reconnecting');
        else if (state === 'disconnected') setConnState('disconnected');
        else if (state === 'connecting') setConnState('connecting');
        // 'connected' / 'authenticated' handled via message flow
      },
    });

    wsRef.current = client;
    client.connect();

    return () => {
      client.disconnect();
      wsRef.current = null;
      authedRef.current = false;
      // A new socket may point at another server whose session has the same
      // name (pl-claude exists everywhere) — never "resume" across sockets.
      // WSClient's own reconnects don't run this cleanup, so they still do.
      renderedSessionRef.current = null;
    };
  }, [serverUrl, authToken]);

  // ------------------------------------------------------------------
  // Attach/detach when sessionId prop changes
  // ------------------------------------------------------------------
  useEffect(() => {
    // Drop any partial-composition residue carried over from the previous
    // session — otherwise the first keystroke into the new session can
    // re-send the prior session's buffered text.
    compositionResetRef.current?.();
    autoSpacer.reset();
    const client = wsRef.current;
    if (!client || !authedRef.current) return;
    pendingRef.current = [];
    setPaneLinks(null); // links belong to the previous session
    setClaudeReply(null);
    setComposerOpen(false); // a draft never follows the pane to another session
    if (sessionId) {
      const lines = useTerminalStyleStore.getState().historyOnAttach;
      const t = termRef.current;
      const fallback = getInitialDims();
      client.send({
        type: 'session.attach',
        sessionId,
        cols: t?.cols ?? fallback.cols,
        rows: t?.rows ?? fallback.rows,
        scrollbackLines: lines,
      });
    } else {
      client.send({ type: 'session.detach' });
      setAttachedSession(null);
      setWindows([]);
      termRef.current?.reset();
    }
  }, [sessionId]);

  // ------------------------------------------------------------------
  // xterm.js lifecycle — one terminal per pane, reused across sessions
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!containerRef.current) return;

    const initialStyle = useTerminalStyleStore.getState();
    const term = new Terminal({
      cursorBlink: true,
      fontSize: initialStyle.fontSize,
      fontFamily: getFontStack(initialStyle.fontFamily),
      fontWeight: initialStyle.fontWeight,
      fontWeightBold: '700',
      theme: getTheme(initialStyle.theme),
      allowProposedApi: true,
      scrollback: 10000,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    // Links open on Ctrl/Cmd+click (plain clicks belong to the program and to
    // pane focus), like Windows Terminal and VS Code. Two kinds: URLs xterm
    // spots in the text, and OSC 8 hyperlinks a program marks up itself —
    // those survive wrapping across rows, which plain-text detection can't.
    // The tooltip shows the real target: an OSC 8 link's visible text can
    // differ from where it goes.
    const linkHint = (uri: string | null) => {
      const el = containerRef.current;
      if (el) el.title = uri ? `${uri}\nCtrl+click to open` : '';
    };
    const activateLink = (event: MouseEvent, uri: string) => {
      if (event.ctrlKey || event.metaKey) openExternal(uri);
    };
    term.loadAddon(new WebLinksAddon(activateLink, {
      hover: (_e, uri) => linkHint(uri),
      leave: () => linkHint(null),
    }));
    term.options.linkHandler = {
      activate: activateLink,
      hover: (_e, uri) => linkHint(uri),
      leave: () => linkHint(null),
      allowNonHttpProtocols: false,
    };
    term.open(containerRef.current);

    // OSC 52 passthrough — same handler as TerminalScreen: in-session copies
    // (tmux copy-mode, vim) land on this device's clipboard. Write-only.
    const osc52Disp = term.parser.registerOscHandler(52, handleOsc52);

    // WebGL with context-loss recovery. Desktop panes stay open for days; the
    // browser evicts GPU contexts under memory pressure / GPU reset / long
    // backgrounding, and without a loss handler the pane's canvas stays
    // permanently blank while output keeps streaming into a dead context. On
    // loss, dispose the addon (xterm swaps to the DOM renderer and repaints)
    // and re-acquire WebGL next time the tab is visible. (Ported from
    // TerminalScreen, which already handled this.)
    let webgl: WebglAddon | null = null;
    const loadWebgl = () => {
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => { addon.dispose(); webgl = null; });
        term.loadAddon(addon);
        webgl = addon;
      } catch {
        webgl = null; /* DOM renderer fallback */
      }
    };
    loadWebgl();
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (!webgl) loadWebgl();
      // Repaint unconditionally — a context lost while backgrounded can leave
      // stale or blank pixels even after the renderer swap.
      term.refresh(0, term.rows - 1);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    termRef.current = term;
    fitRef.current = fit;

    // Copy: copy xterm's selection to the clipboard. The modern API works
    // on https/localhost; on insecure HTTP we fall back to a textarea +
    // execCommand('copy') trick. Trigger on mouseup/touchend so we run
    // once per selection in user-gesture context (execCommand needs that).
    const legacyCopy = (text: string): boolean => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    };
    const notify = (kind: 'info' | 'error', message: string) => {
      try {
        useAppStore.getState().pushNotification(kind, message, 'copy');
      } catch { /* store unavailable */ }
    };
    // Success is silent — copy toasts were noise (user call, 2026-08-14).
    // Only a BLOCKED copy speaks up, because that one needs the user to act.
    const clipboardWrite = (text: string) => {
      if (!text) return;
      if (navigator.clipboard?.writeText && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(
          () => undefined,
          () => {
            if (!legacyCopy(text)) notify('error', 'Copy blocked by browser');
          },
        );
        return;
      }
      if (!legacyCopy(text)) notify('error', 'Copy blocked by browser');
    };
    // Track "has a new selection been made since the last copy?" so a stale
    // xterm selection doesn't re-fire copy on every subsequent click. xterm
    // keeps the selection alive across clicks, so without this guard each
    // mouseup re-reads the same text and toasts "Copied" again.
    let hasFreshSelection = false;
    const selectionChangeDisposable = term.onSelectionChange(() => {
      if (term.hasSelection()) hasFreshSelection = true;
    });
    const onSelectionEnd = () => {
      if (!hasFreshSelection) return;
      hasFreshSelection = false;
      const sel = term.getSelection();
      if (sel) clipboardWrite(cleanTerminalCopy(sel, term.cols));
    };
    // Mouse only — touch selections copy via explicit buttons (see
    // TerminalScreen); Android blocks background clipboard writes anyway.
    document.addEventListener('mouseup', onSelectionEnd);

    const onPaste = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData('text');
      if (text) {
        e.preventDefault();
        sendInput(text);
      }
    };
    containerRef.current!.addEventListener('paste', onPaste as EventListener);

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      // Ctrl+Shift+C: copy the selection exactly as it appears on screen.
      // Never reaches the program (terminals can't tell it from Ctrl+C).
      if (mod && e.shiftKey && key === 'c') {
        const sel = term.getSelection();
        if (sel) clipboardWrite(sel);
        e.preventDefault();
        return false;
      }
      // Ctrl/Cmd+C: copy if there's a selection — cleaned of the TUI's gutter
      // and mid-URL wraps — otherwise let it through as SIGINT.
      if (mod && !e.shiftKey && key === 'c' && term.hasSelection()) {
        const sel = term.getSelection();
        if (sel) clipboardWrite(cleanTerminalCopy(sel, term.cols));
        e.preventDefault();
        return false;
      }
      // Ctrl+V and Ctrl+Shift+V (Windows Terminal's paste) both paste.
      if (mod && key === 'v') {
        document.execCommand('paste');
        return false;
      }
      return true;
    });

    // ------------------------------------------------------------------
    // Input handling — guards against the textarea-accumulation bug where
    // xterm's hidden <textarea> retains value across keystrokes (Chrome IME,
    // Android GBoard/SwiftKey autocorrect/suggestions, browser autocomplete).
    // Without this, each keystroke fires onData with the FULL accumulated
    // buffer; symptom is typed text repeating itself or showing prior content
    // each new word ("hello" prints "hhehelhellhello"; suggestion taps
    // produce "hello world hello world how are").
    //
    // Strategy: always-on delta tracking. Compare each onData payload to
    // what we last forwarded — if it's a prefix-extension, send only the
    // new chars; if it's a prefix-shrink, send DELs for the removed chars;
    // otherwise treat as fresh input. Equal-length payloads bypass the
    // delta path so repeated identical keystrokes ("h","h") aren't dropped.
    // ------------------------------------------------------------------
    let composing = false;
    let sentSoFar = '';
    // Generic dedup: drop identical onData fired within 2ms — defense
    // against any path that might double-fire.
    let lastSentData = '';
    let lastSentTime = 0;

    // Watchdog against a dropped compositionend (IME quirk, app backgrounding)
    // leaving `composing` stuck true — which makes onData swallow every
    // keystroke. Blur already recovers, but a focused pane could otherwise
    // wedge until the user clicks away; this force-clears on a composing stall.
    let stopCommits: (() => void) | null = null;

    let compositionWatchdog: ReturnType<typeof setTimeout> | null = null;
    const resetComposition = () => {
      composing = false;
      sentSoFar = '';
      lastSentData = '';
      lastSentTime = 0;
      if (compositionWatchdog) { clearTimeout(compositionWatchdog); compositionWatchdog = null; }
      // Drain any stale value sitting in the helper textarea so the next
      // burst starts from a clean slate.
      const ta = term.textarea;
      if (ta) ta.value = '';
    };
    compositionResetRef.current = resetComposition;
    const kickCompositionWatchdog = () => {
      if (compositionWatchdog) clearTimeout(compositionWatchdog);
      compositionWatchdog = setTimeout(() => { composing = false; compositionWatchdog = null; }, 1500);
    };

    const textarea = term.textarea;
    const onCompositionStart = () => { composing = true; kickCompositionWatchdog(); };
    const onCompositionUpdate = () => { kickCompositionWatchdog(); };
    const onCompositionEnd = () => {
      composing = false;
      autoSpacer.noteCommit();
      if (compositionWatchdog) { clearTimeout(compositionWatchdog); compositionWatchdog = null; }
    };
    if (textarea) {
      textarea.addEventListener('compositionstart', onCompositionStart);
      textarea.addEventListener('compositionupdate', onCompositionUpdate);
      textarea.addEventListener('compositionend', onCompositionEnd);
      stopCommits = listenForCommits(term.element!, textarea, {
        onCommit: (fresh) => {
          // An empty field has nothing accumulated: "them" then "the" is a
          // new word, not a shrunken buffer.
          if (fresh) sentSoFar = '';
          autoSpacer.noteCommit();
        },
        deliver: (text) => term.input(text),
        onDeadKey: () => {
          const erase = autoSpacer.eraseWord();
          if (erase) term.input(erase);
          // Or the next single backspace reads as this burst shrinking.
          sentSoFar = '';
          return erase !== '';
        },
      });
      // Suppress mobile keyboard suggestions / browser autocomplete on the
      // hidden input — reduces trigger frequency for the bug above.
      textarea.setAttribute('autocomplete', 'off');
      textarea.setAttribute('autocorrect', 'off');
      textarea.setAttribute('autocapitalize', 'none');
      textarea.setAttribute('spellcheck', 'false');
    }

    const safeSend = (data: string) => {
      const now = performance.now();
      if (data === lastSentData && now - lastSentTime < 2) return;
      lastSentData = data;
      lastSentTime = now;
      sendInput(autoSpacer.process(data));
    };

    term.onData((data) => {
      if (composing) return;

      if (data.length > sentSoFar.length && sentSoFar && data.startsWith(sentSoFar)) {
        // Textarea accumulated — data is prev + new chars. Send only delta.
        const delta = data.slice(sentSoFar.length);
        if (delta) safeSend(delta);
      } else if (data.length < sentSoFar.length && sentSoFar.startsWith(data)) {
        // Buffer shrank (backspace during composition / autocorrect undo) —
        // send DEL for each removed char.
        const removed = sentSoFar.length - data.length;
        for (let i = 0; i < removed; i++) safeSend('\x7f');
      } else {
        // Fresh input — equal-length payloads, prefix mismatches, mid-buffer
        // mutations, or first keystroke. Send as-is.
        safeSend(data);
      }
      sentSoFar = data;

      // Belt-and-suspenders: clear the helper textarea after every emission.
      // Setting value programmatically does NOT fire an input event (per
      // DOM spec), so this is safe and doesn't loop. Combined with the
      // delta logic above this prevents the textarea-accumulation bug
      // regardless of which keyboard/autocorrect path got us here.
      const ta = term.textarea;
      if (ta && ta.value !== '') ta.value = '';
    });

    // Focus tracking — mark pane focused on user interaction.
    // Use the ref so identity changes from the parent don't rebuild the term.
    // Reset composition on (re)focus too, not just blur — guarantees a pane
    // that wedged while focused becomes typable again the moment it's focused.
    const focusHandler = () => { resetComposition(); onFocusRef.current(); };
    // Blur clears composition state so the next time this pane is focused
    // and typed into, the textarea doesn't replay accumulated text.
    const blurHandler = () => { resetComposition(); autoSpacer.forgetWord(); };
    term.textarea?.addEventListener('focus', focusHandler);
    term.textarea?.addEventListener('blur', blurHandler);

    // Gate the first fit on the container actually having a non-zero size.
    // Fitting synchronously at mount (before flex/grid layout settles) can
    // produce 80x24 defaults against a 0-width box, pinning tmux to the
    // wrong dimensions for the session.
    let lastCols = 0;
    let lastRows = 0;
    const doFit = () => {
      // Never fit a collapsed or unlaid-out pane: FitAddon floors at one row
      // and the resize reaches tmux. The ResizeObserver refits on expand.
      const box = containerRef.current;
      if (collapsedRef.current || !box || box.clientHeight < 1 || box.clientWidth < 1) return;
      try { fit.fit(); } catch { /* may fail if detached */ }
      // Whole rows only: the leftover sliver goes above the terminal, so
      // the prompt sits on the bottom edge and no row is ever cut.
      const screen = term.element?.querySelector('.xterm-screen') as HTMLElement | null;
      if (box && screen) box.style.setProperty('--pl-row-inset', `${rowInset(box.clientHeight, screen.offsetHeight)}px`);
      useUiStore.getState().setPaneDims(paneId, term.cols, term.rows);
      if (term.cols !== lastCols || term.rows !== lastRows || owesResizeRef.current) {
        owesResizeRef.current = false;
        lastCols = term.cols;
        lastRows = term.rows;
        sendResize(term.cols, term.rows);
        saveDims(term.cols, term.rows);
      }
    };
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width === 0 || height === 0) return;
      if (resizeDebounceRef.current) clearTimeout(resizeDebounceRef.current);
      resizeDebounceRef.current = setTimeout(doFit, 80);
    });
    ro.observe(containerRef.current);

    // Poll fit for the first 2s. The first RO event may fire before the
    // xterm renderer has measured its cell size (WebGL + custom monospace
    // font), which would pin fit() to 80x24. Polling catches that window.
    const settle = setInterval(doFit, 200);
    const stopSettle = setTimeout(() => clearInterval(settle), 2000);

    // Re-fit once fonts are ready — cell metrics change when the fallback
    // font is swapped for Cascadia Code / JetBrains Mono.
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => doFit()).catch(() => {});
    }

    // Live-apply user style changes (font family/size/weight, theme).
    // Any change that affects cell metrics triggers a refit + resize.
    const unsubStyle = useTerminalStyleStore.subscribe((next, prev) => {
      const metricsChanged =
        next.fontFamily !== prev.fontFamily ||
        next.fontSize !== prev.fontSize ||
        next.fontWeight !== prev.fontWeight;
      term.options.fontFamily = getFontStack(next.fontFamily);
      term.options.fontSize = next.fontSize;
      term.options.fontWeight = next.fontWeight;
      term.options.theme = getTheme(next.theme);
      if (metricsChanged) {
        // Give xterm a frame to re-measure its cell before refitting
        requestAnimationFrame(() => doFit());
      }
    });

    return () => {
      unsubStyle();
      ro.disconnect();
      clearInterval(settle);
      clearTimeout(stopSettle);
      if (resizeDebounceRef.current) clearTimeout(resizeDebounceRef.current);
      containerRef.current?.removeEventListener('paste', onPaste as EventListener);
      document.removeEventListener('mouseup', onSelectionEnd);
      selectionChangeDisposable.dispose();
      term.textarea?.removeEventListener('focus', focusHandler);
      term.textarea?.removeEventListener('blur', blurHandler);
      if (textarea) {
        textarea.removeEventListener('compositionstart', onCompositionStart);
        textarea.removeEventListener('compositionupdate', onCompositionUpdate);
        textarea.removeEventListener('compositionend', onCompositionEnd);
      }
      if (compositionWatchdog) clearTimeout(compositionWatchdog);
      stopCommits?.();
      compositionResetRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      osc52Disp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // Mount-once: sendInput/sendResize are stable useCallbacks and onFocus is
    // read through a ref. Rebuilding xterm on parent re-render would clear the
    // scrollback and drop the live attach.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------
  // Custom session names (set via double-click rename) come back from the
  // server in attachedSession.name and should win over the profile name —
  // otherwise multi-instance panes can't be visually distinguished.
  const label = attachedSession?.name || attachedSession?.profileName || null;

  const startSessionRename = () => {
    if (!attachedSession) return;
    setSessionEditName(label || '');
    setRenamingSession(true);
    setTimeout(() => sessionNameInputRef.current?.select(), 0);
  };
  const commitSessionRename = () => {
    if (!attachedSession) { setRenamingSession(false); return; }
    const trimmed = sessionEditName.trim();
    if (trimmed && trimmed !== label) {
      renameSession(attachedSession.id, trimmed);
    }
    setRenamingSession(false);
  };
  attachedRef.current = attachedSession;
  const k = attachedSession ? stateKey(attachedSession) : null;
  const nameNow = attachedSession ? sessionTitle(attachedSession) : null;

  const answer = (o: PromptOption) => {
    if (o.key === NEXT_KEY || isTick(o)) {
      // Next, or a tick in a multi-select: the form stays, so read it again soon.
      sendAnswerKey(o.key);
      if (o.key === NEXT_KEY) setPrompt(null);
      setTimeout(() => { if (watchPromptRef.current) readPrompt(); }, o.key === NEXT_KEY ? 600 : 250);
      return;
    }
    sendAnswerKey(o.key);
    setPrompt(null);
    if (isRedirectOption(o)) {
      // That option opens Claude's own reply field: write the reply here.
      setComposerOpen(true);
      useUiStore.getState().say(`Tell ${nameNow ?? 'Claude'} what to do differently, then send`, { ttl: 4000 });
      return;
    }
    // Look again once the agent has had time to move on: if the prompt is
    // still there (the key did not take), the chips come back.
    setTimeout(() => { if (watchPromptRef.current) readPrompt(); }, 1500);
    useUiStore.getState().say(sentSentence(chipLabel(o), nameNow), {
      ttl: 3000,
      action: { label: 'Stop', title: 'Press Esc in the session to interrupt what was just approved', run: () => sendInput('\x1b') },
    });
  };
  const answerRef = useRef(answer);
  answerRef.current = answer;

  // Watch for a prompt only on the focused pane while its agent waits.
  const watching = isFocused && !collapsed && k === 'waiting';
  useEffect(() => {
    watchPromptRef.current = watching;
    if (watching) readPrompt();
    else setPrompt(null);
  }, [watching, readPrompt]);

  // Drop to upload.
  const acceptsFiles = (e: React.DragEvent) =>
    !filesDisabled && !!attachedSession && Array.from(e.dataTransfer.types).includes('Files');
  const uploadDropped = async (files: FileList) => {
    if (files.length === 0) return;
    setUploading(true);
    try {
      const paths = await uploadFiles(files, { serverUrl, authToken });
      if (paths.length === 0) throw new Error('the server kept none of them (too large?)');
      setDropped(paths);
      useUiStore.getState().say(
        paths.length === 1 ? `Uploaded ${files[0].name}` : `Uploaded ${paths.length} files`,
        { ttl: 4000 },
      );
    } catch (err) {
      useAppStore.getState().pushNotification('error', `Upload failed: ${err instanceof Error ? err.message : err}`, 'upload');
    } finally {
      setUploading(false);
    }
  };
  useEffect(() => {
    if (!dropped) return;
    const t = setTimeout(() => setDropped(null), 30_000);
    return () => clearTimeout(t);
  }, [dropped]);
  const insertDropped = () => {
    if (!dropped) return;
    sendInput(dropped.join(' ') + ' ');
    setDropped(null);
    termRef.current?.focus();
  };

  const stripIcon = 'w-3.5 h-3.5';

  return (
    <section
      className={`pl-pane${isFocused ? ' focused' : ''}${collapsed ? ' collapsed' : ''}`}
      data-st={k ?? undefined}
      style={order !== undefined ? { order } : undefined}
      onMouseDown={onFocus}
      onDragEnter={(e) => { if (!acceptsFiles(e)) return; e.preventDefault(); dragDepth.current++; setDragOver(true); }}
      onDragOver={(e) => { if (!acceptsFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false); }}
      onDrop={(e) => {
        if (!acceptsFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        void uploadDropped(e.dataTransfer.files);
      }}
      aria-label={nameNow ? `${nameNow} pane` : 'Empty pane'}
    >
      <span className="pl-prail" aria-hidden />
      <header className="pl-pstrip" title={collapsed ? 'Click to bring this pane up' : undefined}>
        <input ref={fileInputRef} type="file" multiple onChange={handleFileUpload} className="hidden" />
        {attachedSession && label ? (
          <>
            <span className="ttl pl-slide" key={attachedSession.id}>
              <SessionIcon session={attachedSession} size={16} />
              {renamingSession ? (
                <input
                  ref={sessionNameInputRef}
                  value={sessionEditName}
                  onChange={(e) => setSessionEditName(e.target.value)}
                  onBlur={commitSessionRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitSessionRename();
                    if (e.key === 'Escape') setRenamingSession(false);
                  }}
                  aria-label="Session name"
                  className="flex-1 min-w-0 h-5 px-1.5 bg-bg-0 border border-line-3 rounded-[4px] text-meta text-fg-1 outline-none"
                  autoFocus
                />
              ) : (
                <span className="nm" onDoubleClick={startSessionRename} title={`${label}. Double-click to rename.`}>{label}</span>
              )}
              {serverBadge && <span className="sv" title={`Session on ${serverBadge}`}>{serverBadge}</span>}
              {connState === 'reconnecting' && <span className="note text-st-disconnected">reconnecting</span>}
              {connState === 'disconnected' && <span className="note text-danger">offline</span>}
              {uploading && <span className="note">Uploading…</span>}
            </span>
            {k === 'waiting' && <span className="wst">{stateWord(attachedSession, k)}</span>}
            {isFocused && !collapsed && prompt && (
              <AnswerChips
                className="ans"
                options={answerOptions(prompt)}
                accent={!prompt.multi}
                onAnswer={answer}
                onOpenQuestion={() => termRef.current?.focus()}
              />
            )}
            {isFocused && !collapsed && k === 'waiting' && (
              <IconButton size="xs" label="Reply in your own words" onClick={() => setComposerOpen(true)} className="!w-[26px]">
                <MessageSquare className={stripIcon} strokeWidth={1.75} />
              </IconButton>
            )}
            {!collapsed && !filesDisabled && (
              // Always visible: upload into ~/shared/persalink-uploads and
              // type the path(s) into this session, to tell the agent about it.
              <button
                type="button"
                className="pl-attach"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                title="Attach a file: uploads it and types its path here (or drop it on the pane)"
              >
                <Paperclip className={stripIcon} strokeWidth={1.75} />
                <span className="lb">Attach</span>
              </button>
            )}
            {!collapsed && (
              <span className="hov">
                {!(isFocused && k === 'waiting') && (
                  <IconButton label="Write a message (Ctrl+Shift+M)" pressed={composerOpen} onClick={() => setComposerOpen((v) => !v)}>
                    <MessageSquare className={stripIcon} strokeWidth={1.75} />
                  </IconButton>
                )}
                <IconButton label="Copy from Claude (Ctrl+Shift+Y)" pressed={claudeReply !== null} onClick={toggleClaudeReply}>
                  <ClipboardCopy className={stripIcon} strokeWidth={1.75} />
                </IconButton>
                <IconButton label="Links in this session (Ctrl+Shift+L)" pressed={paneLinks !== null} onClick={toggleLinks}>
                  <Link2 className={stripIcon} strokeWidth={1.75} />
                </IconButton>
                <IconButton label="Take the session out of this pane (it keeps running)" onClick={onClear}>
                  <X className={stripIcon} strokeWidth={1.75} />
                </IconButton>
              </span>
            )}
          </>
        ) : (
          <span className="ttl">
            <span className="nm" style={{ color: 'var(--color-fg-3)' }}>
              {sessionId
                ? (connState === 'reconnecting' ? 'Reconnecting…' : connState === 'disconnected' ? 'Offline' : 'Opening…')
                : 'Empty pane'}
            </span>
          </span>
        )}
      </header>

      {/* Window tabs — when session has multiple windows */}
      {windows.length > 1 && (
        <div className="pl-wtabs shrink-0 flex items-center gap-0.5 h-6 px-1.5 bg-bg-1 border-b border-line overflow-x-auto">
          {windows.map((w) => (
            <WindowTab
              key={w.index}
              w={w}
              onSelect={() => selectWindow(w.index)}
              onRename={(name) => renameWindow(w.index, name)}
            />
          ))}
        </div>
      )}

      {/* Terminal area (empty-state overlay when no session) */}
      <div className="pl-pterm" onClick={() => termRef.current?.focus()}>
        <div ref={containerRef} className="absolute inset-0 overflow-hidden" />
        {/* Harvested-links panel — anchored to the top so it reads like a
            dropdown from the header button that opened it. */}
        {paneLinks !== null && (
          <div
            className="absolute inset-x-2 top-2 z-20 max-h-[70%] overflow-y-auto bg-zinc-900/95 border border-zinc-700 rounded-lg shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 bg-zinc-900 px-3 pt-2 pb-1.5 border-b border-zinc-800 flex items-center justify-between rounded-t-lg">
              <span className="text-[11px] font-semibold text-zinc-400">Recent links</span>
              <button
                onClick={() => setPaneLinks(null)}
                className="px-1.5 text-zinc-600 hover:text-zinc-300 text-xs"
              >
                &times;
              </button>
            </div>
            <div className="px-2 py-1.5">
              {paneLinks.length === 0 && (
                <div className="px-2 py-4 text-center text-xs text-zinc-600">
                  No links found in recent output
                </div>
              )}
              {paneLinks.map((url, i) => (
                <div key={`${url}-${i}`} className="flex items-center gap-1">
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 min-w-0 px-2 py-1.5 text-xs text-sky-400 hover:bg-zinc-800 rounded break-all leading-snug"
                  >
                    {url}
                  </a>
                  <button
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(url);
                        setCopiedIdx(i);
                        setTimeout(() => setCopiedIdx(null), 1200);
                      } catch { /* clipboard denied — the anchor still works */ }
                    }}
                    className="shrink-0 p-1.5 text-zinc-600 hover:text-zinc-200 transition-colors"
                    title="Copy link"
                  >
                    {copiedIdx === i ? (
                      <svg className="w-3.5 h-3.5 text-emerald-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    ) : (
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                      </svg>
                    )}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        {claudeReply !== null && (
          <ClaudeReplyPanel state={claudeReply} onClose={() => setClaudeReply(null)} variant="pane" />
        )}
        {attachedSession && canDictate && !composerOpen && (
          <button
            // onMouseDown preventDefault stops the browser from moving focus
            // from xterm's textarea to the button (else Ctrl+C stops reaching xterm).
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { voice.toggle(); termRef.current?.focus(); }}
            className={`absolute right-3 bottom-3 z-10 w-9 h-9 rounded-full grid place-items-center border transition-colors duration-(--d-press) ${
              voice.isListening
                ? 'pl-live-mic'
                : 'bg-bg-2/90 text-fg-2 border-line-2 hover:text-fg-1'
            }`}
            title={voice.isListening ? 'Stop dictation' : 'Start dictation'}
            aria-label={voice.isListening ? 'Stop dictation' : 'Start dictation'}
            aria-pressed={voice.isListening}
          >
            <Mic className="w-4 h-4" strokeWidth={1.75} />
          </button>
        )}
        {!attachedSession && (
          // z-10: xterm's canvas layers carry explicit z-indexes, so without
          // one this overlay can lose the stacking fight and the button
          // becomes unclickable (canvas intercepts the pointer).
          <div className="absolute inset-0 z-10 grid place-items-center bg-bg-term pointer-events-auto">
            <div className="flex flex-col items-center gap-3 text-center">
              <p className="text-body text-fg-3">{sessionId ? 'Opening the session…' : 'Nothing in this pane yet'}</p>
              {!sessionId && (
                <button type="button" className="pl-btn sm" onClick={onPickSession} title="Ctrl+Alt+T">
                  Pick a session
                </button>
              )}
            </div>
          </div>
        )}
        {dragOver && (
          <div className="pl-drop" aria-hidden>
            <div className="text-center">
              <div>Drop to upload to the server</div>
              <div className="text-meta text-fg-3">then insert its path here</div>
            </div>
          </div>
        )}
        {dropped && (
          <div className="pl-dropped" role="status" onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
            <span className="p" title={dropped.join('\n')}>{dropped.length === 1 ? dropped[0] : `${dropped.length} files uploaded`}</span>
            <button type="button" className="pl-chip first" onClick={insertDropped} title="Type the path into the session">Insert path</button>
            <IconButton size="xs" label="Dismiss" onClick={() => setDropped(null)}>
              <X className="w-3.5 h-3.5" strokeWidth={1.75} />
            </IconButton>
          </div>
        )}
      </div>
      {composerOpen && attachedSession && (
        <Composer onSend={sendComposed} onClose={closeComposer} variant="pane" />
      )}
    </section>
  );
}

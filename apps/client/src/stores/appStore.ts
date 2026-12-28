/**
 * @file App Store
 * @description Zustand store for PersaLink client state. Manages connection,
 *   auth, sessions, profiles, and terminal state.
 */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { setVoiceLogSender } from '../lib/voiceLog';
import type {
  SessionInfo, Profile, HealthStatus, ServerMessage, TmuxWindowInfo, Snippet,
} from '@persalink/shared/protocol';
import { WSClient, type ConnectionState } from '../lib/ws';
import { subscribeToPush, unsubscribeFromPush } from '../lib/push';
import {
  isBiometricAvailable, verifyBiometric, saveCredentials,
  getCredentials, clearCredentials,
} from '../lib/biometric';
import { getInitialDims } from '../lib/terminalDims';
import { pageHost, schemesFor } from '../lib/platform';
import { useLayoutStore } from './layoutStore';
import { isPublicDoor } from '../lib/door';
import { promptOpen } from '../lib/linkOpen';
import { APP_BASE, isDesktopViewport, persistName } from '../lib/platform';
import { nextWaiting, opensFirst } from '../lib/sessionOrder';
import { answeredBook } from '../lib/answered';

export type ClaudeReplyMessage = Extract<ServerMessage, { type: 'claude.reply' }>;
export type ClaudeReplyState = ClaudeReplyMessage | 'loading';

// ============================================================================
// Types
// ============================================================================

export type View = 'locked' | 'connect' | 'auth' | 'home' | 'terminal' | 'settings' | 'profile-editor' | 'files';

/** One saved PersaLink server. `useOrigin` entries resolve their host from
 *  window.location at connect time — that's the entry representing "the server
 *  this page was loaded from", which must keep working across all its aliases
 *  (LAN IP, ts.net, mDNS). Manually added entries connect to the typed host. */
export interface ServerEntry {
  id: string;
  label: string;
  host: string;
  useOrigin: boolean;
  /** Explicit scheme choice from the typed host (https/wss → true, http/ws →
   *  false). Undefined = legacy entry, scheme falls back per platform. */
  tls?: boolean;
  authToken: string | null;
  serverName: string | null;
  lastConnectedAt: number | null;
}

/** The session you were viewing when it ended. The terminal stays on it,
 *  showing a tombstone (Restart / Dismiss), instead of jumping to another
 *  session you might then type into by mistake. */
export interface EndedSession {
  id: string;
  name: string;
  profileId?: string;
  endedAt: number;
}

export interface SessionTab {
  sessionId: string;
  name: string;
  color?: string;
  icon?: string;
  profileId?: string;
}

interface AppState {
  // Server registry — source of truth. The scalar fields below it are live
  // MIRRORS of the active entry so every pre-registry consumer (panes,
  // uploads, settings) keeps reading the same keys it always did.
  servers: ServerEntry[];
  activeServerId: string | null;

  // Connection (mirrors of the active ServerEntry + live socket state)
  serverUrl: string;
  connectionState: ConnectionState;
  /** Last ping round trip on the active socket, ms; null until measured. */
  rttMs: number | null;
  serverName: string | null;
  setupMode: boolean;
  authToken: string | null;
  authError: string | null;
  /** Public door: second steps the server offers after the password. */
  secondFactor: { push: boolean; totp: boolean; codeOnly?: boolean } | null;
  /** Public door: waiting on the phone; the number to match. */
  approvalNumber: string | null;
  /** This connection may not browse/upload files (server's disableFiles). */
  filesDisabled: boolean;

  // Biometric
  biometricAvailable: boolean;
  biometricLocked: boolean;
  deviceName: string;

  // Navigation
  view: View;

  // Sessions & Profiles
  sessions: SessionInfo[];
  profiles: Profile[];
  healthStatuses: HealthStatus[];
  discoveredProfiles: Profile[];

  // Profile editor
  editingProfile: Profile | null;

  // Terminal
  attachedSession: SessionInfo | null;
  initialScrollback: string | null;
  windows: TmuxWindowInfo[];

  // Last-attached session id, persisted across reloads so the PWA / tab
  // re-opens directly into the session you were on. pendingAutoAttach is
  // the transient handshake: set on auth, consumed once sessions.list
  // confirms the session still exists.
  lastActiveSessionId: string | null;
  /** When lastActiveSessionId was last on screen (ms). opensFirst() keeps it
   *  on a cold open only while this is recent. Persisted with it. */
  lastActiveAt: number | null;
  pendingAutoAttach: string | null;
  /** Armed by a first sign-in (not a reconnect): the next sessions.list
   *  picks where to land through opensFirst(). One-shot. */
  pendingColdOpen: boolean;
  /** Non-null while the terminal shows an Exited tombstone. */
  endedSession: EndedSession | null;
  /** Profile deep link (/?profile=<id> — PWA shortcuts). Consumed one-shot on
   *  the first post-auth sessions.list: attach the profile's live session or
   *  create one. */
  pendingProfileLaunch: string | null;

  // Session tabs (derived from live sessions when in terminal view)
  activeTabId: string | null;
  switchingToId: string | null;  // guards against rapid tab switches
  showTabPicker: boolean;

  // Quick action results
  actionResult: { actionId: string; profileId?: string; output: string; exitCode: number; timedOut?: boolean; truncated?: boolean; spawnError?: boolean } | null;

  // Harvested links — non-null opens the link sheet (set when the server's
  // session.links response arrives, cleared on close/detach).
  sessionLinks: string[] | null;

  // Claude's last reply for the copy sheet — 'loading' while the request is
  // in flight, null when the sheet is closed.
  claudeReply: ClaudeReplyState | null;

  // True when the server is serving a newer client bundle than the one
  // running — drives the "Update ready" pill. A plain reload picks it up
  // (the SW is network-first on the shell).
  updateAvailable: boolean;

  // Server-side session logs (per-profile opt-in). List for the Settings
  // section; logView non-null opens the viewer overlay.
  sessionLogs: Array<{ name: string; size: number; mtime: number }> | null;
  logView: { name: string; data: string; truncated: boolean } | null;

  // Shell history (suggestion bar) + global snippet library — both fetched
  // after auth and kept fresh via broadcasts.
  shellHistory: string[];
  snippets: Snippet[];
  // Detached exec results keyed by client-chosen tag (snippet runs).
  execResults: Record<string, { output: string; exitCode: number; timedOut?: boolean; spawnError?: boolean }>;

  // Toast notifications — server-side errors and other transient messages.
  // Without this, a 'window.create' or 'profile.save' failure on the server
  // produces no visible signal on the client.
  notifications: { id: string; kind: 'error' | 'info'; message: string; op?: string; createdAt: number }[];

  // Web Push — VAPID key arrives after auth; enabled flag is persisted so the
  // UI reflects the saved preference.
  vapidPublicKey: string | null;
  notificationsEnabled: boolean;
  /** This device's subscription endpoint (needed to update prefs later). */
  pushEndpoint: string | null;
  /** Per-event delivery toggles, persisted per device. */
  pushEvents: { finished: boolean; waiting: boolean; error: boolean };

  // Actions
  addServer: (label: string, host: string) => void;
  removeServer: (id: string) => void;
  selectServer: (id: string) => void;
  openServers: () => void;
  connect: () => void;
  /** Retry the dropped link now, skipping the backoff wait (Retry now). */
  reconnectNow: () => void;
  disconnect: () => void;
  /** End this browser's PersaLink login: revoke it on the server and wipe
   *  local state. Leaves the Cloudflare Access sign-in alone. */
  signOut: () => Promise<void>;
  authenticate: (password: string, tokenName?: string, second?: { totp?: string; approval?: boolean }) => void;
  authenticateWithToken: () => void;
  createSession: (profileId?: string, cols?: number, rows?: number) => void;
  attachSession: (sessionId: string, cols?: number, rows?: number) => void;
  detachSession: () => void;
  killSession: (sessionId: string) => void;
  /** Open the session that has waited longest for you (skipping the one on
   *  screen). Phone: attach it. Desktop: focus its pane, or put it in the
   *  focused pane. Returns the session id, or null when nobody waits. */
  openNextWaiting: () => string | null;
  /** Tombstone: start a fresh session from the ended one's profile. */
  restartEnded: () => void;
  /** Tombstone: leave it and go Home. */
  dismissEnded: () => void;
  renameSession: (sessionId: string, name: string) => void;
  sendInput: (data: string) => void;
  exitScroll: () => void;
  enableNotifications: () => Promise<boolean>;
  disableNotifications: () => Promise<void>;
  setPushEvents: (events: { finished: boolean; waiting: boolean; error: boolean }) => void;
  testNotification: () => void;
  resize: (cols: number, rows: number) => void;
  selectWindow: (index: number) => void;
  createWindow: (name?: string) => void;
  killWindow: (windowIndex: number) => void;
  renameWindow: (windowIndex: number, name: string) => void;
  runAction: (profileId: string, actionId: string) => void;
  saveProfile: (profile: Profile) => void;
  deleteProfile: (profileId: string) => void;
  discoverProfiles: () => void;
  refresh: () => Promise<void>;
  acceptDiscoveredProfile: (profile: Profile) => void;
  editProfile: (profile: Profile | null) => void;
  reorderProfiles: (profileIds: string[]) => void;
  goBack: () => void;
  requestScrollback: (lines?: number) => void;
  requestLinks: () => void;
  clearSessionLinks: () => void;
  requestClaudeReply: () => void;
  clearClaudeReply: () => void;
  requestLogs: () => void;
  readLog: (name: string) => void;
  closeLogView: () => void;
  saveSnippet: (snippet: Snippet) => void;
  deleteSnippet: (id: string) => void;
  execCommand: (command: string, tag: string) => void;
  clearExecResult: (tag: string) => void;
  clearActionResult: () => void;
  initBiometric: () => Promise<void>;
  unlockWithBiometric: () => Promise<boolean>;
  switchTab: (sessionId: string) => void;
  closeTab: (sessionId: string) => void;
  setShowTabPicker: (show: boolean) => void;
  getTabs: () => SessionTab[];
  pushNotification: (kind: 'error' | 'info', message: string, op?: string) => void;
  dismissNotification: (id: string) => void;

  // Intent-named view transitions — replace direct setView mutation so
  // components express what they want, not how the state changes. Each
  // validates that the transition is sensible from the current view.
  // (editProfile() and goBack() are pre-existing intent transitions.)
  openSettings: () => void;
  openFiles: () => void;
  closeOverlay: () => void;
}

// ============================================================================
// Store
// ============================================================================

let wsClient: WSClient | null = null;
let switchDebounce: ReturnType<typeof setTimeout> | null = null;

// Connection generation — bumped on every connect/switch. Callbacks from a
// superseded socket check their generation and drop themselves, so a late
// sessions.list from server A can never land after we've switched to server B.
let wsGeneration = 0;
/** Resolves when the server confirms auth.logout (see signOut). */
let onLoggedOut: (() => void) | null = null;

// Ask the server which client build it's serving; flag when it's newer than
// the one running. Fired after every auth.ok — reconnects happen right after a
// deploy (the server restart drops the socket), so the pill appears within
// seconds of an update landing without any polling. Any failure (dev server
// has no version.json, offline, old server) just means no pill.
async function checkForUpdate(): Promise<void> {
  try {
    // Base-aware: the preview build lives at /beta/ and must compare against
    // its own version.json, not the live client's at the origin root.
    const res = await fetch(`${APP_BASE}version.json`, { cache: 'no-store' });
    if (!res.ok) return;
    const { build } = await res.json() as { build?: string };
    if (build && typeof __BUILD_ID__ !== 'undefined' && build !== __BUILD_ID__) {
      useAppStore.setState({ updateAvailable: true });
    }
  } catch { /* offline or dev — check again on next auth */ }
}

// A client-only rebuild doesn't restart the server, so no reconnect happens
// and the auth.ok check above never fires. Also check when the window comes
// back into view and every minute while it's visible (a tiny no-store JSON).
if (typeof window !== 'undefined') {
  const recheck = () => {
    if (document.visibilityState !== 'visible' || useAppStore.getState().updateAvailable) return;
    void checkForUpdate();
  };
  document.addEventListener('visibilitychange', recheck);
  window.addEventListener('focus', recheck);
  setInterval(recheck, 60_000);
}

// Read-only debug handle for automated tests / console triage. Same-origin
// scripts only (strict CSP) — the page already runs with full store access.
declare global { interface Window { __plStore?: typeof useAppStore } }

// Sessions the user just killed locally. The server snapshots tmux per WS
// message and its handlers interleave (ws.on('message') is async, not awaited
// between messages), so an older sessions.list snapshot — taken before a kill
// completed — can arrive AFTER we've optimistically dropped the session. That
// stale broadcast would otherwise resurrect the dead session in the Live list
// and, worse, the desktop pane router (App.tsx) would treat the ghost id as
// "newly created" and drop it into the pane meant for a different session
// ("killed X, opened Y, X reappeared on top"). Suppress these ids from incoming
// lists for a short window; an explicit re-attach (session.attached) clears the
// guard so an intentional recreate of the same id shows immediately.
const recentlyKilled = new Map<string, number>();
const KILL_GUARD_MS = 4000;

function guardKilled(sessionId: string): void {
  recentlyKilled.set(sessionId, Date.now() + KILL_GUARD_MS);
}

function filterKilled<T extends { id: string }>(sessions: T[]): T[] {
  if (recentlyKilled.size === 0) return sessions;
  const now = Date.now();
  for (const [id, expiry] of recentlyKilled) {
    if (expiry <= now) recentlyKilled.delete(id);
  }
  if (recentlyKilled.size === 0) return sessions;
  return sessions.filter((s) => !recentlyKilled.has(s.id));
}

/** The active server's explicit-scheme choice, for HTTP calls (upload, files)
 *  that build URLs from the bare `serverUrl` host. Undefined = legacy/origin
 *  entry → schemesFor falls back per platform. */
export function activeServerTls(): boolean | undefined {
  const s = useAppStore.getState();
  return s.servers.find((e) => e.id === s.activeServerId)?.tls;
}

// When the client is served by the server itself (plain browser, not the
// Capacitor shell and not the Vite dev server on a different port), default
// to the current origin's host so users don't have to re-enter it.
// pageHost() is already empty in the native shell and on non-http pages.
function inferDefaultServerUrl(): string {
  if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) return '';
  return pageHost();
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      // Initial state
      servers: [],
      activeServerId: null,
      serverUrl: inferDefaultServerUrl(),
      connectionState: 'disconnected',
      rttMs: null,
      serverName: null,
      setupMode: false,
      authToken: null,
      authError: null,
      secondFactor: null,
      approvalNumber: null,
      // Until auth.ok says otherwise, assume the outside door keeps files off.
      filesDisabled: isPublicDoor,
      biometricAvailable: false,
      biometricLocked: false,
      deviceName: '',
      view: 'connect',
      sessions: [],
      profiles: [],
      healthStatuses: [],
      discoveredProfiles: [],
      editingProfile: null,
      attachedSession: null,
      initialScrollback: null,
      windows: [],
      activeTabId: null,
      switchingToId: null,
      showTabPicker: false,
      actionResult: null,
      sessionLinks: null,
      claudeReply: null,
      updateAvailable: false,
      sessionLogs: null,
      logView: null,
      shellHistory: [],
      snippets: [],
      execResults: {},
      notifications: [],
      lastActiveSessionId: null,
      lastActiveAt: null,
      pendingAutoAttach: null,
      pendingColdOpen: false,
      endedSession: null,
      pendingProfileLaunch: null,
      vapidPublicKey: null,
      notificationsEnabled: false,
      pushEndpoint: null,
      pushEvents: { finished: true, waiting: true, error: true },

      pushNotification: (kind, message, op) => set((s) => ({
        notifications: [
          ...s.notifications.slice(-4), // cap at 5 visible
          { id: crypto.randomUUID(), kind, message, op, createdAt: Date.now() },
        ],
      })),
      dismissNotification: (id) => set((s) => ({
        notifications: s.notifications.filter((n) => n.id !== id),
      })),

      addServer: (label, host) => {
        const raw = host.trim();
        // A typed scheme pins the transport (needed in the native shell where
        // there's no page protocol to infer from).
        const tls = /^(https|wss):\/\//i.test(raw) ? true
          : /^(http|ws):\/\//i.test(raw) ? false
          : undefined;
        const cleaned = raw.replace(/^(wss?|https?):\/\//i, '').replace(/\/+$/, '');
        if (!cleaned) return;
        const ph = pageHost();
        const entry: ServerEntry = {
          id: crypto.randomUUID(),
          label: label.trim() || cleaned,
          host: cleaned,
          useOrigin: !!ph && cleaned === ph,
          tls,
          authToken: null,
          serverName: null,
          lastConnectedAt: null,
        };
        set((s) => ({ servers: [...s.servers, entry] }));
        get().selectServer(entry.id);
      },

      removeServer: (id) => {
        const wasActive = get().activeServerId === id;
        set((s) => ({ servers: s.servers.filter((e) => e.id !== id) }));
        if (wasActive) {
          wsClient?.disconnect();
          wsClient = null;
          wsGeneration++;
          set({
            activeServerId: null, serverUrl: '', authToken: null, serverName: null,
            connectionState: 'disconnected', view: 'connect',
            sessions: [], profiles: [], healthStatuses: [], discoveredProfiles: [],
            attachedSession: null, windows: [], activeTabId: null, switchingToId: null,
            lastActiveSessionId: null, pendingAutoAttach: null, pendingColdOpen: false, endedSession: null,
            sessionLinks: null, claudeReply: null,
          });
        }
      },

      selectServer: (id) => {
        const { servers, activeServerId, connectionState } = get();
        const entry = servers.find((e) => e.id === id);
        if (!entry) return;
        // Already live on this server — just leave the servers screen.
        if (id === activeServerId && connectionState === 'authenticated') {
          set({ view: 'home' });
          return;
        }
        wsClient?.disconnect();
        wsClient = null;
        wsGeneration++; // invalidate in-flight callbacks from the old socket
        const ph = pageHost();
        set({
          activeServerId: id,
          serverUrl: entry.useOrigin && ph ? ph : entry.host,
          authToken: entry.authToken,
          serverName: entry.serverName,
          // Everything below is per-server state from the previous server.
          sessions: [], profiles: [], healthStatuses: [], discoveredProfiles: [],
          attachedSession: null, windows: [], activeTabId: null, switchingToId: null,
          lastActiveSessionId: null, pendingAutoAttach: null, pendingColdOpen: false, endedSession: null,
          sessionLinks: null, claudeReply: null,
          authError: null, view: 'connect',
        });
        get().connect();
      },

      openServers: () => {
        const v = get().view;
        if (v === 'locked' || v === 'auth') return;
        set({ view: 'connect' });
      },

      connect: () => {
        const { servers, activeServerId } = get();
        const entry = servers.find((e) => e.id === activeServerId) ?? servers[0] ?? null;
        if (!entry) return;
        if (entry.id !== activeServerId) set({ activeServerId: entry.id, authToken: entry.authToken });

        // useOrigin entries follow the page host so the SPA keeps working via
        // every alias of its own server (mDNS / Tailscale / LAN IP) and the WS
        // origin check stays happy. Added entries connect to the typed host.
        const ph = pageHost();
        const hostOnly = entry.useOrigin && ph
          ? ph
          : entry.host.trim().replace(/^(wss?|https?):\/\//i, '');
        if (!hostOnly) return;

        const wsUrl = `${schemesFor(entry.tls).ws}${hostOnly}`;
        console.log('[PersaLink] connecting to', wsUrl);

        if (wsClient) wsClient.disconnect();
        set({ serverUrl: hostOnly });

        const gen = ++wsGeneration;
        wsClient = new WSClient({
          url: wsUrl,
          onMessage: (msg) => {
            if (gen !== wsGeneration) return; // superseded socket — drop
            handleServerMessage(msg, set, get);
          },
          onRtt: (ms) => {
            if (gen !== wsGeneration) return;
            set({ rttMs: ms });
          },
          onStateChange: (state, closeCode) => {
            if (gen !== wsGeneration) return;
            set(state === 'connected' || state === 'authenticated' ? { connectionState: state } : { connectionState: state, rttMs: null });
            // Public door: login timed out (4000) or idle sign-out (4003).
            // Go straight back to a fresh sign-in, keeping the reason the
            // server sent, instead of the server list (which means nothing
            // on term.brobata.com).
            if (state === 'disconnected' && isPublicDoor && (closeCode === 4000 || closeCode === 4003)) {
              set({ view: 'auth', attachedSession: null, authToken: null });
              setTimeout(() => { if (gen === wsGeneration) get().connect(); }, 300);
              return;
            }
            if (state === 'disconnected') {
              set({ view: 'connect', attachedSession: null });
            }
            // reconnecting: keep the current view and just update state.
            // The UI reconnects in place (components/ui/Reconnect.tsx).
          },
        });

        wsClient.connect();
      },

      reconnectNow: () => {
        wsClient?.forceReconnect();
      },

      disconnect: () => {
        // Sign-out semantics for the ACTIVE server: drop the socket and its
        // saved token; other servers' tokens are untouched.
        wsClient?.disconnect();
        wsClient = null;
        wsGeneration++;
        clearCredentials().catch(() => {});
        set((s) => ({
          connectionState: 'disconnected',
          view: 'connect',
          attachedSession: null,
          serverName: null,
          authToken: null,
          servers: s.servers.map((e) => e.id === s.activeServerId ? { ...e, authToken: null } : e),
        }));
      },

      signOut: async () => {
        if (wsClient && get().connectionState === 'authenticated') {
          // Wait for the revoke to land; navigating away first can drop it.
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1500);
            onLoggedOut = () => { clearTimeout(t); resolve(); };
            wsClient?.send({ type: 'auth.logout' });
          });
          onLoggedOut = null;
        }
        get().disconnect();
        if (isPublicDoor) {
          // PersaLink only — the Cloudflare sign-in is left to run out on its
          // own (12h), so signing back in is just the PersaLink password.
          try { sessionStorage.clear(); } catch { /* storage blocked */ }
          window.location.reload();
        }
      },

      authenticate: (password, tokenName, second) => {
        set({ authError: null, approvalNumber: null });
        wsClient?.send({ type: 'auth', ...(password ? { password } : {}), tokenName, ...second });
      },

      authenticateWithToken: () => {
        const { authToken } = get();
        if (authToken) {
          wsClient?.send({ type: 'auth.token', token: authToken });
        }
      },

      createSession: (profileId, cols, rows) => {
        wsClient?.send({ type: 'session.create', profileId, cols, rows });
      },

      attachSession: (sessionId, cols, rows) => {
        // Track the in-flight target so the session.attached handler accepts
        // THIS attach's response. Self-healing: a previously stuck switchingToId
        // (e.g. an attach whose response was lost on a dropped socket) is
        // overwritten here, so a tap always opens instead of being filtered out
        // forever — the bug behind "taps highlight but nothing opens".
        set({ switchingToId: sessionId });
        // Always send dimensions — without them the server defaults to 120x40
        // and the first PTY redraw arrives sized for a desktop terminal,
        // wrapping into a ~40-col mobile xterm as visual garbage.
        const fallback = (cols === undefined || rows === undefined) ? getInitialDims() : null;
        wsClient?.send({
          type: 'session.attach',
          sessionId,
          cols: cols ?? fallback!.cols,
          rows: rows ?? fallback!.rows,
        });
      },

      detachSession: () => {
        wsClient?.send({ type: 'session.detach' });
        set({ attachedSession: null, view: 'home', windows: [], initialScrollback: null, activeTabId: null, lastActiveSessionId: null, switchingToId: null, sessionLinks: null, claudeReply: null, endedSession: null });
      },

      killSession: (sessionId) => {
        wsClient?.send({ type: 'session.kill', sessionId });
        // Optimistically vacate the session locally so it never lingers on
        // screen. The server's session.detached can be dropped (e.g. gated by
        // an in-flight switch), and the desktop pane assignment is persisted —
        // both leave the killed session visible without this. A racing/stale
        // sessions.list can also try to resurrect it; guardKilled blocks that.
        guardKilled(sessionId);
        useLayoutStore.getState().clearSession(sessionId, get().activeServerId);
        if (get().attachedSession?.id === sessionId) {
          set({ attachedSession: null, view: 'home', windows: [], activeTabId: null, switchingToId: null, endedSession: null });
        }
        set(s => ({
          sessions: s.sessions.filter(x => x.id !== sessionId),
          // Drop a dangling auto-reattach target so a later reconnect doesn't
          // try to re-open the session we just killed.
          lastActiveSessionId: s.lastActiveSessionId === sessionId ? null : s.lastActiveSessionId,
        }));
      },

      renameSession: (sessionId, name) => {
        wsClient?.send({ type: 'session.rename', sessionId, name });
      },

      sendInput: (data) => {
        // Keys typed at a tombstone go nowhere — never into another session.
        if (get().endedSession) return;
        wsClient?.send({ type: 'session.input', data });
      },

      openNextWaiting: () => {
        const { sessions, attachedSession, activeServerId } = get();
        if (isDesktopViewport()) {
          const layout = useLayoutStore.getState();
          const onActive = (serverId: string | null) => !serverId || serverId === activeServerId;
          const focused = layout.panes.find((p) => p.id === layout.focusedPaneId);
          const current = focused && onActive(focused.serverId) ? focused.sessionId : null;
          const next = nextWaiting(sessions, current);
          if (!next) return null;
          const shown = layout.panes.find((p) => p.sessionId === next.id && onActive(p.serverId));
          if (shown) layout.setFocusedPane(shown.id);
          else layout.assignSession(layout.focusedPaneId, next.id, activeServerId);
          get().closeOverlay();
          return next.id;
        }
        const next = nextWaiting(sessions, attachedSession?.id ?? null);
        if (!next) return null;
        get().attachSession(next.id);
        return next.id;
      },

      restartEnded: () => {
        const ended = get().endedSession;
        if (!ended) return;
        // The server auto-attaches a created session; session.attached then
        // clears the tombstone. A deleted profile falls back to a plain shell
        // server-side.
        const { cols, rows } = getInitialDims();
        set({ switchingToId: null });
        wsClient?.send({ type: 'session.create', profileId: ended.profileId, cols, rows });
      },

      dismissEnded: () => {
        get().detachSession();
      },

      // Drop the pane out of tmux copy-mode (scrollback) back to the live
      // prompt. Typing already auto-exits server-side; this powers the
      // explicit "jump to live" button.
      exitScroll: () => {
        wsClient?.send({ type: 'session.exitScroll' });
      },

      // Request notification permission, subscribe via the SW PushManager, and
      // register the subscription with the server. Returns whether it stuck.
      enableNotifications: async () => {
        const key = get().vapidPublicKey;
        if (!key) {
          get().pushNotification('error', 'Notifications not ready — reconnect and try again.', 'push');
          return false;
        }
        try {
          const subscription = await subscribeToPush(key);
          if (!subscription) {
            get().pushNotification('error', 'Notification permission denied.', 'push');
            set({ notificationsEnabled: false });
            return false;
          }
          wsClient?.send({ type: 'push.subscribe', subscription, events: get().pushEvents });
          set({ notificationsEnabled: true, pushEndpoint: subscription.endpoint });
          return true;
        } catch (err) {
          get().pushNotification('error', `Could not enable notifications: ${err instanceof Error ? err.message : err}`, 'push');
          return false;
        }
      },

      disableNotifications: async () => {
        try {
          const endpoint = await unsubscribeFromPush();
          if (endpoint) wsClient?.send({ type: 'push.unsubscribe', endpoint });
        } catch { /* best effort — still flip the flag off */ }
        set({ notificationsEnabled: false, pushEndpoint: null });
      },

      // Per-event toggles: store locally (persisted) and tell the server which
      // events this device's subscription still wants.
      setPushEvents: (events) => {
        set({ pushEvents: events });
        const endpoint = get().pushEndpoint;
        if (endpoint) wsClient?.send({ type: 'push.prefs', endpoint, events });
      },

      testNotification: () => {
        wsClient?.send({ type: 'push.test' });
      },

      resize: (cols, rows) => {
        wsClient?.send({ type: 'session.resize', cols, rows });
      },

      selectWindow: (index) => {
        wsClient?.send({ type: 'window.select', windowIndex: index });
      },

      createWindow: (name) => {
        wsClient?.send({ type: 'window.create', name });
      },

      killWindow: (windowIndex) => {
        wsClient?.send({ type: 'window.kill', windowIndex });
      },

      renameWindow: (windowIndex, name) => {
        wsClient?.send({ type: 'window.rename', windowIndex, name });
      },

      runAction: (profileId, actionId) => {
        set({ actionResult: null });
        wsClient?.send({ type: 'action.run', profileId, actionId });
      },

      saveProfile: (profile) => {
        wsClient?.send({ type: 'profile.save', profile });
      },

      deleteProfile: (profileId) => {
        wsClient?.send({ type: 'profile.delete', profileId });
      },

      discoverProfiles: () => {
        wsClient?.send({ type: 'profile.discover' });
      },

      refresh: async () => {
        wsClient?.send({ type: 'sessions.list' });
        wsClient?.send({ type: 'profiles.list' });
        wsClient?.send({ type: 'health.status' });
        wsClient?.send({ type: 'profile.discover' });
        // Hold the spinner long enough that the gesture feels acknowledged
        // even when the server replies in <50ms.
        await new Promise<void>((resolve) => setTimeout(resolve, 600));
      },

      acceptDiscoveredProfile: (profile) => {
        wsClient?.send({ type: 'profile.save', profile });
        set(s => ({
          discoveredProfiles: s.discoveredProfiles.filter(p => p.id !== profile.id),
        }));
      },

      editProfile: (profile) => {
        set({ editingProfile: profile, view: 'profile-editor' });
      },

      reorderProfiles: (profileIds) => {
        wsClient?.send({ type: 'profile.reorder', profileIds });
      },

      switchTab: (sessionId) => {
        const { activeTabId } = get();
        if (activeTabId === sessionId) return;
        // Debounce: rapid clicks collapse into one attach for the final target.
        // Only the last click within 150ms fires the actual server message.
        if (switchDebounce) clearTimeout(switchDebounce);
        set({ switchingToId: sessionId, initialScrollback: null });
        switchDebounce = setTimeout(() => {
          switchDebounce = null;
          get().attachSession(sessionId);
        }, 150);
      },

      closeTab: (sessionId) => {
        const { sessions, activeTabId } = get();
        wsClient?.send({ type: 'session.kill', sessionId });
        guardKilled(sessionId);
        useLayoutStore.getState().clearSession(sessionId, get().activeServerId);
        set({ sessions: sessions.filter(x => x.id !== sessionId), endedSession: null });
        if (activeTabId === sessionId) {
          const remaining = sessions.filter(s => s.id !== sessionId);
          if (remaining.length > 0) {
            const switchTo = remaining[remaining.length - 1];
            // Server auto-detaches on attach — no separate detach needed
            get().attachSession(switchTo.id);
            set({ switchingToId: switchTo.id });
          } else {
            wsClient?.send({ type: 'session.detach' });
            set({ attachedSession: null, view: 'home', windows: [], activeTabId: null, switchingToId: null });
          }
        }
      },

      setShowTabPicker: (show) => set({ showTabPicker: show }),

      getTabs: () => {
        const { sessions } = get();
        return sessions.map(s => ({
          sessionId: s.id,
          name: s.profileName || s.name,
          color: s.profileColor,
          icon: s.profileIcon,
          profileId: s.profileId,
        }));
      },

      goBack: () => {
        const { view } = get();
        if (view === 'profile-editor' || view === 'settings' || view === 'files') {
          set({ view: 'home' });
        } else if (view === 'terminal') {
          // detach instead of going back
          get().detachSession();
        }
      },

      requestScrollback: (lines) => {
        wsClient?.send({ type: 'session.scrollback', lines });
      },

      requestLinks: () => {
        wsClient?.send({ type: 'session.links' });
      },

      clearSessionLinks: () => set({ sessionLinks: null }),

      requestClaudeReply: () => {
        set({ claudeReply: 'loading' });
        wsClient?.send({ type: 'claude.reply' });
      },

      clearClaudeReply: () => set({ claudeReply: null }),

      requestLogs: () => {
        wsClient?.send({ type: 'logs.list' });
      },

      readLog: (name) => {
        wsClient?.send({ type: 'logs.read', name });
      },

      closeLogView: () => set({ logView: null }),

      saveSnippet: (snippet) => {
        wsClient?.send({ type: 'snippet.save', snippet });
      },

      deleteSnippet: (id) => {
        wsClient?.send({ type: 'snippet.delete', snippetId: id });
      },

      execCommand: (command, tag) => {
        wsClient?.send({ type: 'exec.run', command, tag });
      },

      clearExecResult: (tag) => set((s) => {
        const next = { ...s.execResults };
        delete next[tag];
        return { execResults: next };
      }),

      openSettings: () => {
        // Allowed from any post-auth view (home/terminal/settings — re-entering
        // settings is a no-op). Disallowed during pre-auth (locked/connect/auth).
        const v = get().view;
        if (v === 'locked' || v === 'connect' || v === 'auth') return;
        set({ view: 'settings' });
      },

      openFiles: () => {
        const v = get().view;
        if (v === 'locked' || v === 'connect' || v === 'auth' || get().filesDisabled) return;
        set({ view: 'files' });
      },

      closeOverlay: () => {
        const v = get().view;
        if (v === 'settings' || v === 'profile-editor' || v === 'files') {
          set({ view: 'home', editingProfile: null });
        }
      },

      clearActionResult: () => set({ actionResult: null }),

      initBiometric: async () => {
        const available = await isBiometricAvailable();
        set({ biometricAvailable: available });
        // If biometrics available and we have a saved token, lock the app
        if (available) {
          const creds = await getCredentials();
          if (creds) {
            set({ biometricLocked: true, view: 'locked', deviceName: creds.deviceName });
          }
        }
      },

      unlockWithBiometric: async () => {
        const verified = await verifyBiometric();
        if (!verified) return false;
        const creds = await getCredentials();
        if (creds) {
          set((s) => ({
            biometricLocked: false,
            authToken: creds.token,
            deviceName: creds.deviceName,
            // Keychain holds the active server's token — sync it back onto
            // the entry so a reconnect after unlock uses it.
            servers: s.servers.map((e) => e.id === s.activeServerId ? { ...e, authToken: creds.token } : e),
          }));
          return true;
        }
        return false;
      },
    }),
    {
      name: persistName('persalink-storage'),
      version: 1,
      // Public door (a work/borrowed computer): keep the login only until the
      // browser closes. Nothing persists on that machine's disk.
      storage: createJSONStorage(() => (isPublicDoor ? sessionStorage : localStorage)),
      // v0 → v1: lift the scalar serverUrl/authToken into the server registry.
      // useOrigin is true whenever a page host exists because that IS the old
      // behavior — connect() always preferred window.location.host, whatever
      // the stored url said. Nobody re-authenticates, nobody gets pointed at
      // a host they weren't already using.
      migrate: (persisted: unknown, version: number) => {
        const p = persisted as Record<string, unknown> & { servers?: ServerEntry[] };
        if (version === 0 && p && !p.servers && (p.serverUrl || p.authToken)) {
          const ph = pageHost();
          const host = typeof p.serverUrl === 'string' ? p.serverUrl.trim() : '';
          const entry: ServerEntry = {
            id: crypto.randomUUID(),
            label: host || ph || 'My server',
            host: host || ph,
            useOrigin: !!ph,
            authToken: typeof p.authToken === 'string' ? p.authToken : null,
            serverName: null,
            lastConnectedAt: null,
          };
          p.servers = [entry];
          p.activeServerId = entry.id;
        }
        return p;
      },
      partialize: (state) => ({
        servers: state.servers,
        activeServerId: state.activeServerId,
        serverUrl: state.serverUrl,
        authToken: state.authToken,
        deviceName: state.deviceName,
        lastActiveSessionId: state.lastActiveSessionId,
        lastActiveAt: state.lastActiveAt,
        notificationsEnabled: state.notificationsEnabled,
        pushEndpoint: state.pushEndpoint,
        pushEvents: state.pushEvents,
      }),
    }
  )
);

if (typeof window !== 'undefined') window.__plStore = useAppStore;

// ============================================================================
// Message Handler
// ============================================================================

/** Put the terminal into its Exited tombstone for `session`: stay on screen,
 *  stop sending keys, and forget it as the auto-reattach target. */
function markEnded(
  session: SessionInfo,
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void,
  known: SessionInfo[] = [],
): void {
  // attachedSession is a snapshot from attach time; the list carries renames.
  const latest = known.find((k) => k.id === session.id) ?? session;
  set((s) => ({
    endedSession: {
      id: session.id,
      name: latest.name || latest.profileName || session.id,
      profileId: latest.profileId,
      endedAt: Date.now(),
    },
    switchingToId: null,
    lastActiveSessionId: s.lastActiveSessionId === session.id ? null : s.lastActiveSessionId,
  }));
}

function handleServerMessage(
  msg: ServerMessage,
  set: (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void,
  get: () => AppState,
): void {
  switch (msg.type) {
    case 'auth.required':
      set({ setupMode: msg.setupMode, secondFactor: msg.secondFactor ?? null, approvalNumber: null });
      // Try token auth first
      const { authToken } = get();
      if (authToken) {
        wsClient?.send({ type: 'auth.token', token: authToken });
      } else {
        set({ view: 'auth' });
      }
      break;

    case 'auth.ok': {
      setVoiceLogSender((m) => {
        if (!wsClient?.isOpen()) return false;
        wsClient.send(m);
        return true;
      });
      // The server says this is the public door but the page didn't know
      // (pl_door cookie blocked/cleared, or an offline shell). Never let the
      // login reach localStorage on that machine: mark the door, wipe, reload.
      if (msg.door === 'public' && !isPublicDoor) {
        try {
          document.cookie = 'pl_door=public; Path=/; Secure; SameSite=Strict';
          localStorage.removeItem(persistName('persalink-storage'));
        } catch { /* storage blocked — nothing persisted either */ }
        window.location.reload();
        return;
      }
      // On a RECONNECT the user is already past auth (in a terminal or on home)
      // — forcing view:'home' yanked them out of their session every time the
      // socket blipped. Only land on home from a pre-auth view (first login).
      const preAuthViews = ['connect', 'auth', 'locked'];
      const currentView = get().view;
      const coldOpen = preAuthViews.includes(currentView);
      set((s) => ({
        connectionState: 'authenticated',
        serverName: msg.serverName,
        view: coldOpen ? 'home' : currentView,
        authError: null,
        approvalNumber: null,
        filesDisabled: !!msg.disableFiles,
        // A first sign-in picks where to land through opensFirst() (the
        // waiting agent beats a stale last session; no last session = Home). A reconnect re-attaches
        // the session already on screen — never jump mid-work.
        pendingColdOpen: coldOpen,
        pendingAutoAttach: coldOpen ? null : s.lastActiveSessionId,
        // Reflect the successful auth onto the active registry entry.
        servers: s.servers.map((e) => e.id === s.activeServerId
          ? { ...e, serverName: msg.serverName, lastConnectedAt: Date.now(), ...(msg.token ? { authToken: msg.token } : {}) }
          : e),
      }));
      void checkForUpdate();
      // Suggestion-bar history + snippet library — cheap one-shots per auth.
      wsClient?.send({ type: 'history.list' });
      wsClient?.send({ type: 'snippets.list' });
      if (msg.token) {
        set({ authToken: msg.token });
        // Save token to device keychain for biometric unlock
        const { deviceName, biometricAvailable } = get();
        if (biometricAvailable && !isPublicDoor) {
          saveCredentials(msg.token, deviceName).catch(() => {});
        }
      }
      break;
    }

    case 'auth.pending':
      set({ approvalNumber: msg.number });
      break;

    case 'auth.failed':
      // This server's token is bad — clear it here AND on its registry entry
      // (other servers keep theirs).
      set((s) => ({
        authError: msg.message, authToken: null, view: 'auth', approvalNumber: null,
        servers: s.servers.map((e) => e.id === s.activeServerId ? { ...e, authToken: null } : e),
      }));
      break;

    case 'sessions.list': {
      // Drop sessions the user just killed — a stale snapshot from an
      // interleaved server handler can still list them (see recentlyKilled).
      // An answer typed from Home is not visible to the server yet; the
      // book shows those agents as moving on until the server catches up.
      const live = answeredBook.apply(filterKilled(msg.sessions));
      const previous = get().sessions;
      set({ sessions: live });
      // Authoritative reconcile: drop any persisted desktop pane assignment
      // whose session is no longer live. Without this, killed sessions (or a
      // name-reused successor after reopen) keep showing in a pane.
      useLayoutStore.getState().reconcile(live.map((s) => s.id), get().activeServerId);
      // Consume the auto-reattach handshake if it's armed and the target
      // session is still alive. One-shot: clear pendingAutoAttach so we
      // never re-attach on subsequent broadcasts.
      const { pendingAutoAttach, pendingColdOpen, pendingProfileLaunch } = get();
      if (pendingProfileLaunch) {
        // Profile deep link (PWA shortcut): attach the profile's live session
        // if one exists, otherwise start one. One-shot, and it outranks the
        // other handshakes (an explicit shortcut tap is explicit intent).
        set({ pendingProfileLaunch: null, pendingAutoAttach: null, pendingColdOpen: false });
        const existing = live.find((s) => s.profileId === pendingProfileLaunch);
        if (existing) get().attachSession(existing.id);
        else get().createSession(pendingProfileLaunch);
      } else if (pendingColdOpen) {
        set({ pendingColdOpen: false, pendingAutoAttach: null });
        const { lastActiveSessionId, lastActiveAt } = get();
        // Desktop restores its saved panes, so the main socket only re-attaches
        // what it had (unchanged behaviour). The phone shows one session: the
        // opensFirst() rule picks it.
        const target = isDesktopViewport()
          ? live.find((s) => s.id === lastActiveSessionId) ?? null
          : opensFirst(live, lastActiveSessionId, lastActiveAt);
        if (target) get().attachSession(target.id);
      } else if (pendingAutoAttach) {
        const stillAlive = live.some((s) => s.id === pendingAutoAttach);
        set({ pendingAutoAttach: null });
        if (stillAlive) get().attachSession(pendingAutoAttach);
      }
      // Dead-session reconciliation (mobile has no pane-reconcile to lean on
      // like desktop does). If we're still showing a session that has vanished
      // from the live list — it exited or was killed elsewhere during an
      // outage, or a session.ended got dropped — transition out instead of
      // wedging on the dead session's last frame with keystrokes going nowhere.
      // Skip while a switch is in flight (switchingToId): the target may not be
      // in this snapshot yet, and session.attached will resolve it.
      const { attachedSession: att, switchingToId, endedSession } = get();
      if (att && !switchingToId && endedSession?.id !== att.id && !live.some((s) => s.id === att.id)) {
        markEnded(att, set, previous);
      }
      break;
    }

    case 'profiles.list':
      set({ profiles: msg.profiles });
      break;

    case 'profiles.discovered':
      set({ discoveredProfiles: msg.profiles });
      break;

    case 'health.status':
      set({ healthStatuses: msg.statuses });
      break;

    case 'push.key':
      set({ vapidPublicKey: msg.publicKey });
      break;

    case 'session.attached': {
      const { switchingToId } = get();
      // Stale attach response from a session we've already moved past — ignore it.
      // Don't send detach here; the next attach auto-detaches on the server side.
      if (switchingToId && msg.session.id !== switchingToId) break;
      // We explicitly opened this session — it's unambiguously alive and wanted,
      // so lift any kill-guard (e.g. a quick recreate of the same id).
      recentlyKilled.delete(msg.session.id);
      set({
        attachedSession: msg.session,
        initialScrollback: msg.scrollback || null,
        view: 'terminal',
        windows: msg.session.windows,
        activeTabId: msg.session.id,
        switchingToId: null,  // switch complete
        showTabPicker: false,
        lastActiveSessionId: msg.session.id,
        lastActiveAt: Date.now(),
        endedSession: null,
      });
      break;
    }

    case 'session.output':
      // Handled by terminal component via event (tagged with sessionId for routing)
      window.dispatchEvent(new CustomEvent('persalink:output', {
        detail: { data: msg.data, sessionId: msg.sessionId },
      }));
      break;

    case 'session.ended': {
      // Stay on the ended session behind a tombstone. Jumping to another one
      // (the old behaviour) let you type into an agent you never chose.
      const { attachedSession: att, switchingToId } = get();
      if (att?.id === msg.sessionId && !switchingToId) markEnded(att, set, get().sessions);
      wsClient?.send({ type: 'sessions.list' });
      break;
    }

    case 'session.detached': {
      // If we're mid-switch, ignore — the upcoming session.attached will take over
      if (get().switchingToId) break;
      // Our own detach/kill already cleared attachedSession. Still holding one
      // here means the session was killed from another device: tombstone it.
      const { attachedSession: att, view } = get();
      if (att && view === 'terminal') {
        markEnded(att, set, get().sessions);
        break;
      }
      set({ attachedSession: null, view: 'home', windows: [], activeTabId: null, endedSession: null });
      break;
    }

    case 'session.scrollback':
      window.dispatchEvent(new CustomEvent('persalink:scrollback', { detail: msg.data }));
      break;

    case 'session.links':
      set({ sessionLinks: msg.links });
      break;

    case 'claude.reply':
      // Ignore a late reply after the sheet was closed.
      if (get().claudeReply !== null) set({ claudeReply: msg });
      break;

    case 'link.open':
      promptOpen(msg.url);
      break;

    case 'logs.list':
      set({ sessionLogs: msg.logs });
      break;

    case 'logs.read':
      set({ logView: { name: msg.name, data: msg.data, truncated: msg.truncated } });
      break;

    case 'history.list':
      set({ shellHistory: msg.commands });
      break;

    case 'snippets.list':
      set({ snippets: msg.snippets });
      break;

    case 'exec.result':
      set((s) => ({
        execResults: {
          ...s.execResults,
          [msg.tag]: { output: msg.output, exitCode: msg.exitCode, timedOut: msg.timedOut, spawnError: msg.spawnError },
        },
      }));
      break;

    case 'windows.list':
      set({ windows: msg.windows });
      break;

    case 'action.result':
      set({
        actionResult: {
          actionId: msg.actionId,
          profileId: msg.profileId,
          output: msg.output,
          exitCode: msg.exitCode,
          timedOut: msg.timedOut,
          truncated: msg.truncated,
          spawnError: msg.spawnError,
        },
      });
      break;

    case 'error':
      console.warn('[PersaLink]', msg.op ? `[${msg.op}]` : '', msg.message);
      useAppStore.getState().pushNotification('error', msg.message, msg.op);
      break;

    case 'pong':
      break;

    case 'auth.loggedOut':
      onLoggedOut?.();
      break;
  }
}

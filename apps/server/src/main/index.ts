/**
 * @file PersaLink Server — Main Entry Point
 * @description Tmux session orchestrator. WebSocket transport for terminal I/O,
 *   JSON control messages for session/profile management. Each client gets one
 *   attached tmux session at a time, relayed through a PTY bridge.
 */

import * as http from 'http';
import * as path from 'path';
import * as crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { loadConfig, saveConfig, resolvePublicListener, type ServerConfig, type PublicListenerConfig, CONFIG_DIR } from '../config';
import { TmuxManager, type TmuxSessionBridge } from '../tmuxManager';
import { ProfileManager } from '../profileManager';
import { HealthChecker } from '../healthChecker';
import { createHttpHandler, type ServerInfo } from '../httpServer';
import { TokenStore, hashPassword, verifyPassword, validatePassword, needsRehash, type Door } from '../auth';
import { createAccessVerifier, type AccessVerifier, type AccessIdentity } from '../accessJwt';
import { ApprovalManager } from '../approvals';
import { verifyCode, isUsedCode } from '../totp';
import { RateLimiter } from '../rateLimiter';
import { audit } from '../auditLog';
import type { ClientMessage, ServerMessage, SessionInfo } from '@persalink/shared/protocol';
import { classifyPane, contentLine, questionOnScreen, type Attention } from '../attention';
import { describePending, readClaudeStatuses, TranscriptReader, type ClaudeStatus } from '../claudeStatus';
import { findAsk, headline } from '../finalMessage';
import { PushManager } from '../pushManager';
import { PROTOCOL_VERSION, parseClientMessage } from '@persalink/shared/protocol';
import { extractLinks } from '@persalink/shared/links';
import { LogManager } from '../logManager';
import { SnippetManager } from '../snippetManager';
import { LinkBridge, linkBridgeEnv, type OpenRequest } from '../linkBridge';
import { getClaudeReply, getClaudeText } from '../claudeSessions';
import * as fs from 'fs';
import * as os from 'os';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ConnectedClient {
  id: string;
  ws: WebSocket;
  authenticated: boolean;
  ip: string;
  authTimeout: ReturnType<typeof setTimeout> | null;
  tokenName: string | null;
  /** Active PTY bridge to a tmux session (one per client) */
  bridge: TmuxSessionBridge | null;
  /** Which tmux session this client is attached to */
  attachedSession: string | null;
  /** True once this client scrolled the pane up (wheel-up forwarded to tmux),
   *  until the next real keystroke or explicit exit. Lets session.input cancel
   *  copy-mode so typing lands at the prompt instead of navigating scrollback. */
  scrolledBack: boolean;
  /** Latest terminal dims this client reported. Message handlers run
   *  concurrently, so a session.resize can arrive while attachToSession is
   *  still awaiting setup (bridge === null) — it used to be dropped silently,
   *  leaving tmux at a stale size until the next viewport change. Stashing it
   *  lets the attach flow apply the freshest size once the bridge exists. */
  lastResize: { cols: number; rows: number } | null;
  /** Listener this socket arrived on (see PublicListenerConfig). */
  door: Door;
  /** Cloudflare Access identity — public door only. */
  accessEmail: string | null;
  /** Public door: Access session expiry (epoch ms) from the upgrade JWT. */
  accessExpiresAt: number | null;
  /** Public door: closes the socket when the Access session or login ends. */
  expiryTimer: ReturnType<typeof setTimeout> | null;
  /** The stored token this connection authenticated with (or was issued). */
  tokenId: string | null;
  /** Last login or keystroke (public door idle sign-out). */
  lastActivityAt: number;
}

// SGR mouse wheel-up report: ESC [ < 64 ; col ; row M. This is what the client
// forwards to tmux when the user scrolls up, which can drop the pane into
// copy-mode.
function isWheelUp(data: string): boolean {
  return /\x1b\[<64;/.test(data);
}

// "Live typing" = printable text or Enter — the inputs that should yank the user
// out of scrollback back to the prompt. Escape sequences (arrows, fn keys, mouse
// reports all contain ESC), bare control chars, and backspace are excluded, so
// arrow-key navigation within copy-mode still works.
function isLiveTypingInput(data: string): boolean {
  if (data === '\r' || data === '\n' || data === '\r\n') return true;
  if (data.includes('\x1b')) return false;
  for (const ch of data) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x20 && c !== 0x7f) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Global state
// ---------------------------------------------------------------------------

let config: ServerConfig;
let tmuxManager: TmuxManager;
let profileManager: ProfileManager;
let healthChecker: HealthChecker;
const logManager = new LogManager();
const snippetManager = new SnippetManager();

/** Shell history for the suggestion bar: bash + zsh, deduped keep-last,
 *  newest first, capped. Read fresh per request — it's one small file and
 *  staleness would defeat the purpose. */
function readShellHistory(): string[] {
  const home = process.env.HOME || os.homedir();
  const commands: string[] = [];
  for (const file of ['.bash_history', '.zsh_history']) {
    try {
      const raw = fs.readFileSync(path.join(home, file), 'utf-8');
      for (let line of raw.split('\n')) {
        // zsh extended history: ": 1699999999:0;command"
        const m = line.match(/^: \d+:\d+;(.*)$/);
        if (m) line = m[1];
        line = line.trim();
        if (line && line.length >= 2 && line.length <= 300) commands.push(line);
      }
    } catch { /* that shell isn't used here */ }
  }
  const lastIndex = new Map<string, number>();
  commands.forEach((c, i) => lastIndex.set(c, i));
  return [...lastIndex.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 500)
    .map(([c]) => c);
}
let tokenStore: TokenStore;
let rateLimiter: RateLimiter;
let pushManager: PushManager;
const clients: Map<string, ConnectedClient> = new Map();

// Per-session "last viewed" epoch seconds: a finished session counts as unseen
// when it stopped after this and nobody has it open.
const lastSeen = new Map<string, number>();

/** What the monitor last found out about a session. */
interface SessionStatus {
  attention: Attention;
  /** Epoch seconds when it entered this state (shells: its last output). */
  since: number;
  /** One line: the question, what it asked for, or what it last said. */
  preview: string;
  /** Finished, and its last message asks the user for something. */
  ask?: string;
  /** Claude is at its prompt while a job it started still runs. */
  background?: boolean;
}
// Refreshed by the monitor loop and folded into every sessions.list, so badges
// and notifications stay consistent.
const statusCache = new Map<string, SessionStatus>();
const transcripts = new TranscriptReader();
// Output time a screen was last read at, so quiet panes are not captured again.
const lastReadOutput = new Map<string, number>();

let linkBridge: LinkBridge | null = null;
/** Non-null when the public door is enabled (see resolvePublicListener). */
let publicDoor: PublicListenerConfig | null = null;
const approvals = new ApprovalManager();
/** Last accepted authenticator step — a code can't be used twice. */
let lastTotpStep = -1;
/** Public logins with no open tab: revoked unless a tab reconnects in time. */
const pendingRevokes = new Map<string, ReturnType<typeof setTimeout>>();
// Env overrides exist for the integration tests only.
const PUBLIC_RECONNECT_GRACE_MS = Number(process.env.PERSALINK_PUBLIC_GRACE_MS) || 2 * 60_000;
const PUBLIC_AUTH_TIMEOUT_MS = 90_000;

/** The authenticator secret, whether or not the public door is enabled
 *  (tailnet code-only uses it too). */
function totpSecret(): string | undefined {
  return config.publicListener?.totpSecret;
}

/** Second steps on a door. Phone approval is internet-door only: on the
 *  tailnet anything that reaches localhost could send the prompt, and one
 *  stray tap would open a shell. */
function publicSecondFactors(door: Door = 'public'): { push: boolean; totp: boolean; codeOnly: boolean } {
  return { push: door === 'public' && pushManager.hasSubscribers(), totp: !!totpSecret(), codeOnly: isCodeOnly(door) };
}

/** Code-only login on this door: the authenticator code (or, on the
 *  internet door, a phone approval) is the whole login. */
function isCodeOnly(door: Door): boolean {
  return door === 'public' ? !!publicDoor?.codeOnly : !!config.security.codeOnly;
}

/**
 * Revoke a public login after a short grace unless a tab picks it back up
 * (token auth clears the entry). Used when the last tab closes, and at boot
 * for every surviving public token — the in-memory timers died with the old
 * process, and tokens minted before the second step existed must not live on.
 */
function schedulePublicRevoke(tokenId: string, reason: string): void {
  if (pendingRevokes.has(tokenId)) return;
  pendingRevokes.set(tokenId, setTimeout(() => {
    pendingRevokes.delete(tokenId);
    if (![...clients.values()].some((c) => c.tokenId === tokenId) && tokenStore.revoke(tokenId)) {
      audit('token_revoked', { tokenId, door: 'public', reason });
    }
  }, PUBLIC_RECONNECT_GRACE_MS));
}

/**
 * The door password (and codeOnly) is owned by scripts/host/set-password.mjs and may change
 * on disk while this process runs on an older copy: mirror the disk value
 * (set, changed or removed) before writing, so a save here never undoes it.
 */
function saveServerConfig(): void {
  try {
    const onDisk = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'config.json'), 'utf-8'));
    const disk = onDisk?.publicListener;
    if (config.publicListener) {
      if (disk?.passwordHash) config.publicListener.passwordHash = disk.passwordHash;
      else delete config.publicListener.passwordHash;
      if (disk?.codeOnly === true) config.publicListener.codeOnly = true;
      else delete config.publicListener.codeOnly;
    }
    if (onDisk?.security?.codeOnly === true) config.security.codeOnly = true;
    else delete config.security.codeOnly;
  } catch { /* unreadable: keep what we have */ }
  saveConfig(config);
}

/** Sign out a public login everywhere: revoke it and close its sockets. */
function endPublicLogin(tokenId: string, reason: string, code: number, message: string): void {
  const t = pendingRevokes.get(tokenId);
  if (t) { clearTimeout(t); pendingRevokes.delete(tokenId); }
  if (tokenStore.revoke(tokenId)) audit('token_revoked', { tokenId, door: 'public', reason });
  for (const c of clients.values()) {
    if (c.tokenId === tokenId) {
      send(c, { type: 'auth.failed', message });
      c.ws.close(code, message.slice(0, 120));
    }
  }
}

/**
 * Public door: after the password, the login needs an authenticator code or
 * an approval from the owner's phone. Returns true when the second step
 * passed; on false the caller has already been told why.
 */
async function passSecondFactor(client: ConnectedClient, message: Extract<ClientMessage, { type: 'auth' }>): Promise<boolean> {
  const factors = publicSecondFactors(client.door);
  if (awaitingApproval.has(client)) {
    send(client, { type: 'auth.failed', message: 'Already waiting for your phone' });
    return false;
  }
  if (message.totp) {
    const secret = totpSecret();
    if (!secret) {
      send(client, { type: 'auth.failed', message: 'Authenticator codes are not set up on this server' });
      return false;
    }
    const step = verifyCode(secret, message.totp, Date.now(), lastTotpStep);
    if (step === null) {
      // A real code that was just used isn't a guess: don't count it toward the lock.
      if (isUsedCode(secret, message.totp, Date.now(), lastTotpStep)) {
        send(client, { type: 'auth.failed', message: 'That code was just used — wait for the next one' });
        return false;
      }
      handleFailedAuth(client, 'password', 'Wrong or expired code');
      return false;
    }
    lastTotpStep = step;
    audit('second_factor_ok', { ip: client.ip, email: client.accessEmail, method: 'totp' });
    return true;
  }
  if (message.approval && factors.push) {
    awaitingApproval.add(client);
    try {
      return await requestPhoneApproval(client);
    } finally {
      awaitingApproval.delete(client);
    }
  }
  send(client, {
    type: 'auth.failed',
    message: factors.push || factors.totp
      ? 'A second step is required'
      : 'No second step is set up — turn on notifications in PersaLink on your phone, or run set-totp on the server',
  });
  return false;
}

const awaitingApproval = new WeakSet<ConnectedClient>();

// Phone prompts are capped (all doors, all IPs — there is one owner) so
// someone holding the password can't keep buzzing the phone until a tired
// thumb taps Approve.
const APPROVAL_LIMIT = 3;
const APPROVAL_WINDOW_MS = 10 * 60_000;
let approvalTimes: number[] = [];

/** (Re)start the pre-auth clock. Public logins get longer: password, then a
 *  code from another app or a phone tap. Every expiry says why. */
function armAuthTimeout(client: ConnectedClient, ms = client.door === 'public' ? PUBLIC_AUTH_TIMEOUT_MS : 30_000): void {
  if (client.authTimeout) clearTimeout(client.authTimeout);
  client.authTimeout = setTimeout(() => {
    if (!client.authenticated) {
      send(client, { type: 'auth.failed', message: 'Sign-in timed out — try again' });
      client.ws.close(4000, 'Auth timeout');
    }
  }, ms);
}

async function requestPhoneApproval(client: ConnectedClient): Promise<boolean> {
  const now = Date.now();
  approvalTimes = approvalTimes.filter((t) => now - t < APPROVAL_WINDOW_MS);
  if (approvalTimes.length >= APPROVAL_LIMIT) {
    audit('approval_requested', { ip: client.ip, email: client.accessEmail, reason: 'rate_limited' });
    send(client, { type: 'auth.failed', message: 'Too many phone requests — use an authenticator code, or wait a few minutes' });
    return false;
  }
  approvalTimes.push(now);
  const req = approvals.create();
  // Outlast the approval window so the phone's answer can still land.
  armAuthTimeout(client, 75_000);
  const onClose = () => req.cancel();
  client.ws.once('close', onClose);
  try {
    const delivered = await pushManager.sendApproval({
      id: req.id, secret: req.secret, number: req.number,
      ip: client.ip, email: client.accessEmail, at: new Date().toISOString(),
    });
    if (delivered === 0) {
      req.cancel();
      send(client, { type: 'auth.failed', message: "Couldn't reach your phone — use an authenticator code" });
      return false;
    }
    audit('approval_requested', { ip: client.ip, email: client.accessEmail, count: delivered });
    send(client, { type: 'auth.pending', number: req.number, expiresInMs: 60_000 });
    const outcome = await req.outcome;
    audit('approval_answered', { ip: client.ip, email: client.accessEmail, reason: outcome });
    if (outcome === 'approved') return true;
    if (outcome === 'denied') handleFailedAuth(client, 'password', 'Sign-in was denied on your phone');
    else if (outcome === 'expired') send(client, { type: 'auth.failed', message: 'No answer from your phone — try again' });
    return false;
  } finally {
    client.ws.off('close', onClose);
  }
}

/** Show a link-open prompt on whoever is viewing the session that asked.
 *  Nobody attached (or the request came from outside a pl- session) → every
 *  authenticated client, so the link is never silently lost. */
function deliverOpenRequest(req: OpenRequest): void {
  const message: ServerMessage = { type: 'link.open', url: req.url, sessionId: req.sessionId };
  const viewers = [...clients.values()].filter(
    (c) => c.authenticated && req.sessionId !== null && c.attachedSession === req.sessionId,
  );
  audit('link_open_request', { sessionId: req.sessionId ?? undefined, reason: viewers.length > 0 ? 'viewers' : 'broadcast' });
  if (viewers.length > 0) {
    for (const c of viewers) send(c, message);
  } else {
    broadcastToAuthenticated(message);
  }
}

function markSeen(sessionId: string): void {
  lastSeen.set(sessionId, Math.floor(Date.now() / 1000));
}

/** Fold the monitor's findings into the raw tmux session list. */
function enrichSessions(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.map((s) => {
    const st = statusCache.get(s.id);
    if (!st) return { ...s, unseen: false };
    // tmux stops counting a session's activity once nobody has it open, so
    // that clock doubles as "last viewed" across a server restart.
    const seen = Math.max(lastSeen.get(s.id) ?? 0, s.activityAt ?? 0);
    return {
      ...s,
      unseen: !s.attached && st.since > seen,
      attention: st.attention,
      preview: st.preview,
      ask: st.ask,
      background: st.background,
      activityAt: st.since,
      idleSeconds: Math.max(0, Math.floor(Date.now() / 1000) - st.since),
    };
  });
}

const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024;
let settingUpPassword = false;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveClientIp(req: http.IncomingMessage, door: Door = 'tailnet'): string {
  if (door === 'public') {
    // Set by Cloudflare at the edge; this listener is loopback-only and
    // JWT-gated, so the only way in is through the tunnel.
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
  }
  if (config.security.trustProxy) {
    // Assumes exactly ONE trusted proxy hop (tailscale serve). Right-most hop =
    // the address that proxy appended. A second local hop would make this
    // 127.0.0.1 for everyone — revisit if one is ever added. The first
    // entry is whatever the client sent, so trusting it let a spoofed header
    // dodge per-IP rate limiting.
    const fwd = (req.headers['x-forwarded-for'] as string || '').split(',').pop()!.trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

function countConnectionsByIp(ip: string): number {
  let n = 0;
  for (const c of clients.values()) {
    if (c.ip === ip) n++;
  }
  return n;
}

function isLocalhostIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function send(client: ConnectedClient, message: ServerMessage): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (client.ws.bufferedAmount > MAX_BUFFERED_AMOUNT) {
    if (message.type === 'session.output') return;
  }
  try {
    client.ws.send(JSON.stringify(message));
  } catch (err) {
    // Silently dropping was masking real bugs (JSON.stringify on a circular
    // ref, ws library error, etc.). Disconnects are normal and rate-limited
    // by the early readyState check above; anything past it is suspicious.
    console.error(`[ws send] failed for client ${client.id} type=${message.type}:`, err);
  }
}

function broadcastToAuthenticated(message: ServerMessage): void {
  for (const client of clients.values()) {
    if (client.authenticated) {
      send(client, message);
    }
  }
}

async function sendSessionsList(client: ConnectedClient): Promise<void> {
  const sessions = await tmuxManager.listSessions(profileManager.getMap());
  send(client, { type: 'sessions.list', sessions: enrichSessions(sessions) });
}

// Serialized broadcast chain. `ws.on('message')` runs handlers concurrently
// (it's async and not awaited between messages), so two handlers can each call
// broadcastSessionsList and run `listSessions()` at the same time. Those async
// snapshots can resolve OUT OF ORDER — an older one (taken before a kill
// completed) landing last would leave every client stuck showing a session that
// no longer exists. Chaining each broadcast behind the previous one guarantees
// snapshots are taken and delivered in submission order, so the final broadcast
// always reflects the latest tmux state.
let broadcastChain: Promise<void> = Promise.resolve();

function broadcastSessionsList(): Promise<void> {
  broadcastChain = broadcastChain.then(async () => {
    const sessions = await tmuxManager.listSessions(profileManager.getMap());
    broadcastToAuthenticated({ type: 'sessions.list', sessions: enrichSessions(sessions) });
  }).catch((err) => {
    // Keep the chain alive: a rejected link would wedge every later broadcast.
    console.error('[broadcastSessionsList] failed:', err);
  });
  return broadcastChain;
}

function detachClient(client: ConnectedClient): void {
  if (client.bridge) {
    // Mark bridge as intentionally detached so onExit doesn't send session.ended
    client.bridge.intentionalDetach = true;
    try { client.bridge.ptyProcess.kill(); } catch { /* best effort */ }
    client.bridge = null;
  }
  // You just looked at this session — clear its unseen state on the way out.
  if (client.attachedSession) markSeen(client.attachedSession);
  client.attachedSession = null;
  client.scrolledBack = false;
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

function sendRateLimited(client: ConnectedClient, rate: { retryAfterMs?: number; permanentLock?: boolean }): void {
  if (rate.permanentLock) {
    send(client, {
      type: 'auth.failed',
      message: 'Server locked after too many failed attempts. Delete ~/.persalink/rate-limits.json on the server to reset, or reinstall.',
      permanentLock: true,
    });
  } else {
    send(client, { type: 'auth.failed', message: 'Too many attempts', retryAfterMs: rate.retryAfterMs });
  }
}

function handleFailedAuth(client: ConnectedClient, method: 'password' | 'token', userMessage: string): void {
  const rate = rateLimiter.recordFailure(client.ip);
  audit('auth_failed', { ip: client.ip, method, failures: rate.failures, permanentLock: rate.permanentLock });
  if (rate.permanentLock) {
    // The per-IP permanent lock IS the defense — this IP can never auth again
    // without clearing rate-limits.json. Do NOT revokeAll() here: that let any
    // single unauthenticated IP (LAN/tailnet) force-log-out every paired device
    // globally just by failing the password 10 times — a griefing DoS that
    // punished the legitimate owner, not the attacker (whose IP is already
    // dead). Real credential compromise is handled by password.change, which
    // still rotates all tokens deliberately.
    audit('permanent_lock', { ip: client.ip, failures: rate.failures });
    sendRateLimited(client, rate);
    return;
  }
  if (!rate.allowed) {
    sendRateLimited(client, rate);
    return;
  }
  send(client, { type: 'auth.failed', message: userMessage });
}

async function handleAuth(client: ConnectedClient, message: ClientMessage): Promise<void> {
  if (message.type === 'auth') {
    const rateResult = rateLimiter.check(client.ip);
    if (!rateResult.allowed) {
      sendRateLimited(client, rateResult);
      return;
    }

    // Code-only public door: no password; the second step is the login.
    // Only once the server has a password (never a setup path).
    if (isCodeOnly(client.door) && config.passwordHash) {
      if (!(await passSecondFactor(client, message))) {
        if (!client.authenticated && client.ws.readyState === client.ws.OPEN) armAuthTimeout(client);
        return;
      }
      if (client.authenticated) return;
      rateLimiter.recordSuccess(client.ip);
      completeAuth(client, message.tokenName);
      return;
    }
    const password = message.password;
    if (!password) {
      send(client, { type: 'auth.failed', message: 'Enter your password' });
      return;
    }

    // Setup mode: first connection sets the password.
    if (!config.passwordHash && !settingUpPassword) {
      // Never through the public door, whatever allowRemoteSetup says: every
      // tunnel connection arrives from 127.0.0.1 and would pass the
      // localhost check below.
      if (client.door === 'public') {
        audit('setup_rejected_public', { ip: client.ip, email: client.accessEmail });
        send(client, { type: 'auth.failed', message: 'This server has no password set. Set it up from the server itself.' });
        return;
      }
      // Default policy: only localhost can claim the password. Without this,
      // the first attacker to reach an unconfigured server takes ownership.
      if (!config.security.allowRemoteSetup && !isLocalhostIp(client.ip)) {
        audit('setup_rejected_remote', { ip: client.ip });
        send(client, { type: 'auth.failed', message: 'First-run setup must be performed from localhost. Set security.allowRemoteSetup=true in ~/.persalink/config.json to allow remote setup.' });
        return;
      }

      settingUpPassword = true;
      try {
        const validationError = validatePassword(password);
        if (validationError) {
          send(client, { type: 'auth.failed', message: validationError });
          return;
        }
        config.passwordHash = await hashPassword(password);
        saveServerConfig();
        audit('password_set', { ip: client.ip });
      } finally {
        // Always clear the flag — a thrown saveConfig must not leave the
        // server permanently stuck in "setup in progress" mode.
        settingUpPassword = false;
      }
    } else if (!config.passwordHash && settingUpPassword) {
      send(client, { type: 'auth.failed', message: 'Password setup in progress, try again' });
      return;
    }

    // Public door with its own password: only that one works there.
    const doorHash = client.door === 'public' ? publicDoor?.passwordHash : undefined;
    if (doorHash) {
      if (!(await verifyPassword(password, doorHash))) {
        handleFailedAuth(client, 'password', 'Incorrect password');
        return;
      }
    } else if (config.passwordHash) {
      // Normal password verification
      const valid = await verifyPassword(password, config.passwordHash);
      if (!valid) {
        handleFailedAuth(client, 'password', 'Incorrect password');
        return;
      }
      // Transparent strength upgrade: if this hash predates a params bump,
      // re-derive at the current cost now that we hold the plaintext. Best
      // effort — a failure here must not block a valid login.
      if (needsRehash(config.passwordHash)) {
        try {
          config.passwordHash = await hashPassword(password);
          saveServerConfig();
          audit('password_set', { ip: client.ip });
        } catch (err) {
          console.error('[auth] password rehash failed:', err);
        }
      }
    }

    if (client.door === 'public') {
      if (!(await passSecondFactor(client, message))) {
        if (!client.authenticated && client.ws.readyState === client.ws.OPEN) armAuthTimeout(client);
        return;
      }
      // Messages are handled concurrently: a code typed while the phone was
      // pending may already have logged this socket in. One login per socket.
      if (client.authenticated) return;
    }

    rateLimiter.recordSuccess(client.ip);
    completeAuth(client, message.tokenName);

  } else if (message.type === 'auth.token') {
    // A valid saved login always works: every tailnet device shares one IP
    // (127.0.0.1 behind tailscale serve), so a lock earned by wrong
    // passwords/codes must not sign out devices that already hold a login.
    // Tokens are 256-bit, so the limiter only matters for bad ones.
    const stored = tokenStore.validateToken(message.token, client.door);
    if (!stored) {
      const rateResult = rateLimiter.check(client.ip);
      if (!rateResult.allowed) {
        sendRateLimited(client, rateResult);
        return;
      }
      handleFailedAuth(client, 'token', 'Invalid or expired token');
      return;
    }
    rateLimiter.recordSuccess(client.ip);
    tokenStore.touch(stored.tokenHash);
    client.tokenName = stored.name;
    client.tokenId = stored.id;
    const pending = pendingRevokes.get(stored.id);
    if (pending) { clearTimeout(pending); pendingRevokes.delete(stored.id); }
    completeAuth(client, stored.name, true, stored.expiresAt);
  }
}

function completeAuth(client: ConnectedClient, tokenName?: string, skipTokenCreate?: boolean, tokenExpiresAt?: string | null): void {
  client.authenticated = true;
  if (client.authTimeout) {
    clearTimeout(client.authTimeout);
    client.authTimeout = null;
  }
  client.tokenName = tokenName || client.ip;

  const isPublic = client.door === 'public' && publicDoor !== null;
  client.lastActivityAt = Date.now();
  let token: string | undefined;
  if (!skipTokenCreate) {
    const name = tokenName || client.ip;
    const { stored, plaintext } = isPublic
      ? tokenStore.createPublicToken(`${name} (public)`, publicDoor!.sessionTokenTtlHours)
      : tokenStore.createAccessToken(name, config.security.tokenTtlDays);
    token = plaintext;
    tokenExpiresAt = stored.expiresAt;
    client.tokenId = stored.id;
    audit('token_created', { ip: client.ip, name: stored.name, tokenId: stored.id, door: client.door });
  }

  audit('auth_success', { ip: client.ip, tokenName: client.tokenName, door: client.door, email: client.accessEmail });

  // A public socket must not outlive the Access session or its own login —
  // otherwise a tab left open on a work PC is a shell forever. The client's
  // "Sign in again" handles the reconnect.
  if (client.door === 'public') {
    const ends = [client.accessExpiresAt, tokenExpiresAt ? new Date(tokenExpiresAt).getTime() : null]
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
    const deadline = ends.length ? Math.min(...ends) : Date.now();
    // setTimeout overflows past ~24.8 days; public sessions are hours.
    const delay = Math.min(Math.max(deadline - Date.now(), 0), 2 ** 31 - 1);
    client.expiryTimer = setTimeout(() => {
      send(client, { type: 'auth.failed', message: 'Session expired — sign in again' });
      client.ws.close(4001, 'Session expired');
    }, delay);
  }

  send(client, {
    type: 'auth.ok',
    serverName: config.serverName,
    setupMode: false,
    token,
    protocolVersion: PROTOCOL_VERSION,
    door: client.door,
    disableFiles: isPublic ? publicDoor!.disableFiles : false,
  });

  // Send current state
  sendSessionsList(client);
  send(client, { type: 'profiles.list', profiles: profileManager.list() });
  send(client, { type: 'health.status', statuses: healthChecker.getStatuses() });
  send(client, { type: 'push.key', publicKey: pushManager.getPublicKey() });
}

// ---------------------------------------------------------------------------
// Message handling (authenticated clients only)
// ---------------------------------------------------------------------------

async function handleMessage(client: ConnectedClient, message: ClientMessage): Promise<void> {
  switch (message.type) {
    // ---- Session management ----
    case 'session.create': {
      const profile = message.profileId ? profileManager.get(message.profileId) : undefined;
      const cols = Math.max(10, Math.min(500, message.cols || 120));
      const rows = Math.max(2, Math.min(200, message.rows || 40));

      try {
        // Enforce the configured cap so an authenticated client can't spawn
        // tmux sessions until the box runs out of memory.
        const liveSessions = await tmuxManager.listSessions();
        if (liveSessions.length >= config.security.maxTotalSessions) {
          send(client, { type: 'error', message: `Session limit reached (${config.security.maxTotalSessions}). Close a session before creating a new one.` });
          break;
        }

        const sessionName = await tmuxManager.createSession(profile || undefined, cols, rows);
        audit('tmux_session_created', { ip: client.ip, sessionId: sessionName, profileId: message.profileId });

        // Per-profile opt-in output logging (server-local, capped retention).
        if (profile?.logOutput) {
          try {
            logManager.ensureDir();
            await tmuxManager.startPipeLog(sessionName, logManager.fileFor(sessionName));
          } catch (err) {
            console.warn('[PersaLink] pipe-pane failed:', err instanceof Error ? err.message : err);
          }
        }

        // Auto-attach after creation
        detachClient(client);
        await attachToSession(client, sessionName, cols, rows);
        await broadcastSessionsList();
      } catch (err) {
        send(client, { type: 'error', message: `Failed to create session: ${err instanceof Error ? err.message : err}` });
      }
      break;
    }

    case 'session.attach': {
      if (!message.sessionId.startsWith('pl-')) {
        send(client, { type: 'error', message: 'Cannot attach to non-PersaLink sessions' });
        break;
      }
      const cols = Math.max(10, Math.min(500, message.cols || 120));
      const rows = Math.max(2, Math.min(200, message.rows || 40));
      // 0 = no prefill (fastest, current default); cap at tmux history-limit.
      const scrollbackLines = Math.max(0, Math.min(10000, message.scrollbackLines ?? 0));

      try {
        detachClient(client);
        markSeen(message.sessionId);
        await attachToSession(client, message.sessionId, cols, rows, scrollbackLines);
      } catch (err) {
        send(client, { type: 'error', message: `Failed to attach: ${err instanceof Error ? err.message : err}` });
      }
      break;
    }

    case 'session.detach': {
      detachClient(client);
      send(client, { type: 'session.detached' });
      break;
    }

    case 'session.exitScroll': {
      client.scrolledBack = false;
      if (client.attachedSession) {
        await tmuxManager.exitCopyMode(client.attachedSession);
      }
      break;
    }

    case 'session.input': {
      client.lastActivityAt = Date.now();
      if (client.bridge) {
        // Copy-mode escape. Scrolling up forwards a wheel-up to tmux, which can
        // drop the pane into copy-mode where keystrokes navigate scrollback
        // instead of reaching the shell — the "I can't type" trap. Track the
        // scroll, then when the user types a real character cancel copy-mode
        // FIRST (awaited, so it completes before the write — no race) so the
        // keystroke lands at the live prompt.
        if (isWheelUp(message.data)) {
          client.scrolledBack = true;
        } else if (client.scrolledBack && isLiveTypingInput(message.data)) {
          client.scrolledBack = false;
          if (client.attachedSession) {
            await tmuxManager.exitCopyMode(client.attachedSession);
          }
        }
        try {
          client.bridge.ptyProcess.write(message.data);
        } catch (err) {
          // PTY died and onExit hasn't fired yet (or was missed). Tell the
          // client the session is gone so the UI re-routes — silent drop
          // means the user types into a void.
          console.error('[session.input] write failed:', err);
          const sessionId = client.attachedSession;
          client.bridge = null;
          client.attachedSession = null;
          if (sessionId) send(client, { type: 'session.ended', sessionId });
        }
      }
      break;
    }

    case 'session.resize': {
      const cols = Math.max(10, Math.min(500, message.cols));
      const rows = Math.max(2, Math.min(200, message.rows));
      client.lastResize = { cols, rows };
      if (client.bridge) {
        try {
          client.bridge.ptyProcess.resize(cols, rows);
        } catch {
          // Resize on a dead PTY is non-fatal; input handler above will
          // surface session.ended on the next keystroke.
        }
      }
      break;
    }

    case 'session.kill': {
      try {
        // If this client is attached to the session being killed, detach first
        if (client.attachedSession === message.sessionId) {
          detachClient(client);
          send(client, { type: 'session.detached' });
        }
        // Also detach any other clients attached to this session
        for (const c of clients.values()) {
          if (c.attachedSession === message.sessionId) {
            detachClient(c);
            send(c, { type: 'session.detached' });
          }
        }
        await tmuxManager.killSession(message.sessionId);
        audit('tmux_session_killed', { ip: client.ip, sessionId: message.sessionId });
        await broadcastSessionsList();
      } catch (err) {
        send(client, { type: 'error', message: `Failed to kill session: ${err instanceof Error ? err.message : err}` });
      }
      break;
    }

    case 'session.rename': {
      try {
        await tmuxManager.renameSession(message.sessionId, message.name);
        audit('tmux_session_renamed', { ip: client.ip, sessionId: message.sessionId, name: message.name });
        await broadcastSessionsList();
      } catch (err) {
        send(client, { type: 'error', message: `Failed to rename session: ${err instanceof Error ? err.message : err}` });
      }
      break;
    }

    case 'sessions.list': {
      await sendSessionsList(client);
      break;
    }

    // ---- Scrollback ----
    case 'session.scrollback': {
      if (client.attachedSession) {
        // Clamp non-negative — a negative `lines` made tmux capture forward
        // from the buffer instead of backward.
        const lines = Math.max(0, Math.min(message.lines || 2000, 10000));
        const data = await tmuxManager.captureScrollback(client.attachedSession, lines);
        send(client, { type: 'session.scrollback', data });
      }
      break;
    }

    // ---- Shell history (suggestion bar) ----
    case 'history.list': {
      send(client, { type: 'history.list', commands: readShellHistory() });
      break;
    }

    // ---- Snippets ----
    case 'snippets.list': {
      send(client, { type: 'snippets.list', snippets: snippetManager.list() });
      break;
    }

    case 'snippet.save': {
      snippetManager.save(message.snippet);
      audit('snippet_saved', { ip: client.ip, snippetId: message.snippet.id });
      broadcastToAuthenticated({ type: 'snippets.list', snippets: snippetManager.list() });
      break;
    }

    case 'snippet.delete': {
      snippetManager.delete(message.snippetId);
      audit('snippet_deleted', { ip: client.ip, snippetId: message.snippetId });
      broadcastToAuthenticated({ type: 'snippets.list', snippets: snippetManager.list() });
      break;
    }

    // Detached execution for snippet runs — same trust boundary and limits
    // as profile quick actions (authed users have shell access by design).
    case 'exec.run': {
      audit('exec_run', { ip: client.ip, tag: message.tag });
      const result = await tmuxManager.runAction(message.command, undefined);
      send(client, {
        type: 'exec.result',
        tag: message.tag,
        output: result.output,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        truncated: result.truncated,
        spawnError: result.spawnError,
      });
      break;
    }

    // ---- Session output logs ----
    case 'logs.list': {
      send(client, { type: 'logs.list', logs: logManager.list() });
      break;
    }

    case 'logs.read': {
      const log = logManager.read(message.name);
      if (!log) {
        send(client, { type: 'error', message: 'Log not found', op: 'logs.read' });
        break;
      }
      audit('log_read', { ip: client.ip, name: message.name });
      send(client, { type: 'logs.read', name: message.name, data: log.data, truncated: log.truncated });
      break;
    }

    // ---- Link harvest ----
    case 'session.links': {
      if (client.attachedSession) {
        const sessionId = client.attachedSession;
        const lines = Math.max(0, Math.min(message.lines || 2000, 10000));
        const screen = await tmuxManager.captureJoined(sessionId, lines);
        // Claude's transcript first: its URLs are whole even when the
        // terminal wrapped them mid-token with a gutter (which -J can't
        // rejoin). extractLinks ranks later text as newer, so the screen
        // text goes last — what's visible right now sorts to the top.
        const claude = getClaudeText(sessionId, await tmuxManager.activePaneId(sessionId));
        send(client, { type: 'session.links', links: extractLinks(`${claude}\n${screen}`) });
      }
      break;
    }

    case 'claude.reply': {
      if (!client.attachedSession) {
        send(client, { type: 'claude.reply', found: false, reason: 'No session attached.' });
        break;
      }
      const sessionId = client.attachedSession;
      send(client, { type: 'claude.reply', ...getClaudeReply(sessionId, await tmuxManager.activePaneId(sessionId)) });
      break;
    }

    // ---- Window management ----
    case 'window.select': {
      if (client.attachedSession) {
        await tmuxManager.selectWindow(client.attachedSession, message.windowIndex);
        const windows = await tmuxManager.listWindows(client.attachedSession);
        send(client, { type: 'windows.list', windows });
      }
      break;
    }

    case 'window.rename': {
      if (client.attachedSession) {
        await tmuxManager.renameWindow(client.attachedSession, message.windowIndex, message.name);
        const windows = await tmuxManager.listWindows(client.attachedSession);
        send(client, { type: 'windows.list', windows });
      }
      break;
    }

    case 'window.create': {
      if (client.attachedSession) {
        await tmuxManager.createWindow(client.attachedSession, message.name);
        const windows = await tmuxManager.listWindows(client.attachedSession);
        send(client, { type: 'windows.list', windows });
      }
      break;
    }

    case 'window.kill': {
      if (client.attachedSession) {
        try {
          await tmuxManager.killWindow(client.attachedSession, message.windowIndex);
          const windows = await tmuxManager.listWindows(client.attachedSession);
          if (windows.length === 0) {
            // Last window killed — session is gone. Capture the id BEFORE
            // detachClient nulls attachedSession, otherwise session.ended ships
            // sessionId: null and the client can't reconcile which pane closed.
            const endedSession = client.attachedSession;
            detachClient(client);
            send(client, { type: 'session.ended', sessionId: endedSession });
            await broadcastSessionsList();
          } else {
            send(client, { type: 'windows.list', windows });
          }
        } catch (err) {
          send(client, { type: 'error', message: `Failed to close tab: ${err instanceof Error ? err.message : err}` });
        }
      }
      break;
    }

    // ---- Quick actions ----
    case 'action.run': {
      const profile = profileManager.get(message.profileId);
      if (!profile?.actions) {
        send(client, { type: 'error', message: 'Profile has no actions' });
        break;
      }
      const action = profile.actions.find(a => a.id === message.actionId);
      if (!action) {
        send(client, { type: 'error', message: 'Action not found' });
        break;
      }
      audit('action_executed', { ip: client.ip, profileId: message.profileId, actionId: message.actionId });
      const result = await tmuxManager.runAction(action.command, profile.cwd);
      send(client, {
        type: 'action.result',
        actionId: action.id,
        profileId: message.profileId,
        output: result.output,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        truncated: result.truncated,
        spawnError: result.spawnError,
      });
      break;
    }

    // ---- Profile management ----
    case 'profiles.list': {
      send(client, { type: 'profiles.list', profiles: profileManager.list() });
      break;
    }

    case 'profile.save': {
      const error = profileManager.upsert(message.profile);
      if (error) {
        send(client, { type: 'error', message: error });
      } else {
        broadcastToAuthenticated({ type: 'profiles.list', profiles: profileManager.list() });
        healthChecker.start(profileManager.list());
      }
      break;
    }

    case 'profile.delete': {
      profileManager.delete(message.profileId);
      broadcastToAuthenticated({ type: 'profiles.list', profiles: profileManager.list() });
      healthChecker.start(profileManager.list());
      break;
    }

    case 'profile.reorder': {
      profileManager.reorder(message.profileIds);
      broadcastToAuthenticated({ type: 'profiles.list', profiles: profileManager.list() });
      break;
    }

    case 'profile.discover': {
      const discovered = await profileManager.discover();
      send(client, { type: 'profiles.discovered', profiles: discovered });
      audit('profiles_discovered', { ip: client.ip, count: discovered.length });
      break;
    }

    // ---- Health ----
    case 'health.status': {
      send(client, { type: 'health.status', statuses: healthChecker.getStatuses() });
      break;
    }

    // ---- Token management ----
    case 'token.list': {
      // The public door only sees its own logins, never the owner's devices.
      const tokens = tokenStore.list()
        .filter((t) => client.door !== 'public' || t.door === 'public')
        .map(t => ({
        id: t.id, name: t.name, createdAt: t.createdAt,
        lastUsedAt: t.lastUsedAt, expiresAt: t.expiresAt,
      }));
      send(client, { type: 'token.list', tokens });
      break;
    }

    case 'token.create': {
      // Long-lived device tokens are minted from trusted devices only.
      if (client.door === 'public') {
        send(client, { type: 'error', message: 'Device tokens can only be created over the private connection', op: 'token.create' });
        break;
      }
      const name = (message.name || '').slice(0, 100) || `Token (${client.ip})`;
      const { stored, plaintext } = tokenStore.createAccessToken(name, message.ttlDays);
      send(client, {
        type: 'token.created', token: plaintext, tokenId: stored.id,
        name: stored.name, expiresAt: stored.expiresAt,
      });
      audit('token_created', { ip: client.ip, name: stored.name, tokenId: stored.id });
      break;
    }

    case 'token.revoke': {
      const target = tokenStore.list().find((t) => t.id === message.tokenId);
      if (client.door === 'public' && target?.door !== 'public') {
        send(client, { type: 'error', message: 'Device logins can only be managed over the private connection', op: 'token.revoke' });
        break;
      }
      const revoked = tokenStore.revoke(message.tokenId);
      if (revoked) {
        send(client, { type: 'token.revoked', tokenId: message.tokenId });
        audit('token_revoked', { ip: client.ip, tokenId: message.tokenId });
      }
      break;
    }

    // ---- Password management ----
    case 'password.change': {
      // Changing it logs out every device — never from the internet-facing door.
      if (client.door === 'public') {
        send(client, { type: 'error', message: 'The password can only be changed over the private connection', op: 'password.change' });
        break;
      }
      if (!config.passwordHash) {
        send(client, { type: 'error', message: 'No password set' });
        break;
      }
      const valid = await verifyPassword(message.currentPassword, config.passwordHash);
      if (!valid) {
        send(client, { type: 'error', message: 'Current password is incorrect' });
        break;
      }
      const validationError = validatePassword(message.newPassword);
      if (validationError) {
        send(client, { type: 'error', message: validationError });
        break;
      }
      // The work-laptop password must never also unlock the home devices.
      const doorHash = publicDoor?.passwordHash;
      if (doorHash && await verifyPassword(message.newPassword, doorHash)) {
        send(client, { type: 'error', message: 'That is your term.brobata.com password. Pick a different one.' });
        break;
      }
      config.passwordHash = await hashPassword(message.newPassword);
      saveServerConfig();
      tokenStore.revokeAll();
      const name = client.tokenName || client.ip;
      const { stored, plaintext } = tokenStore.createAccessToken(name, config.security.tokenTtlDays);
      client.tokenId = stored.id;
      send(client, { type: 'password.changed', token: plaintext });
      for (const c of clients.values()) {
        if (c.id !== client.id && c.authenticated) {
          send(c, { type: 'auth.failed', message: 'Password changed — please re-authenticate' });
          c.ws.close(4001, 'Password changed');
        }
      }
      audit('password_changed', { ip: client.ip });
      break;
    }

    // ---- Keepalive ----
    // ---- Web Push notifications ----
    case 'push.getKey': {
      send(client, { type: 'push.key', publicKey: pushManager.getPublicKey() });
      break;
    }

    case 'push.subscribe': {
      // Don't register a borrowed/work browser for notifications.
      if (client.door === 'public') {
        send(client, { type: 'error', message: 'Notifications are not available on this connection', op: 'push.subscribe' });
        break;
      }
      pushManager.subscribe({ ...message.subscription, events: message.events });
      break;
    }

    case 'push.unsubscribe': {
      pushManager.unsubscribe(message.endpoint);
      break;
    }

    case 'push.prefs': {
      pushManager.setPrefs(message.endpoint, message.events);
      break;
    }

    case 'push.test': {
      pushManager
        .send({ title: '🔔 PersaLink', body: 'Test notification — push is working.', tag: 'pl-test' })
        .catch((err) => console.error('[push] test send failed:', err));
      break;
    }

    case 'ping': {
      send(client, { type: 'pong' });
      break;
    }

    case 'auth.logout': {
      const id = client.tokenId;
      if (id && tokenStore.revoke(id)) {
        audit('token_revoked', { ip: client.ip, tokenId: id, door: client.door, reason: 'logout' });
      }
      // Other tabs/panes signed in with the same login go too.
      if (id) {
        for (const c of clients.values()) {
          if (c.id !== client.id && c.tokenId === id) {
            send(c, { type: 'auth.failed', message: 'Signed out' });
            c.ws.close(4002, 'Signed out');
          }
        }
      }
      client.tokenId = null;
      send(client, { type: 'auth.loggedOut' });
      client.ws.close(4002, 'Signed out');
      break;
    }

    default: {
      send(client, { type: 'error', message: `Unknown message type: ${(message as any).type}` });
    }
  }
}

// ---------------------------------------------------------------------------
// Tmux Attach Bridge
// ---------------------------------------------------------------------------

async function attachToSession(
  client: ConnectedClient,
  sessionName: string,
  cols: number,
  rows: number,
  scrollbackLines: number = 0,
): Promise<void> {
  // Tmux can need a tick to register a freshly-created session under load.
  // Retry briefly before declaring it gone — fixes the phantom-session bug
  // where session.create succeeded but the immediate attach failed.
  let exists = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    exists = await tmuxManager.sessionExists(sessionName);
    if (exists) break;
    if (attempt < 2) await new Promise(r => setTimeout(r, 50));
  }
  if (!exists) {
    throw new Error(`Session ${sessionName} does not exist`);
  }

  let bridge: ReturnType<typeof tmuxManager.attachBridge> | null = null;
  try {
    // Set aggressive resize so our PTY size wins
    await tmuxManager.resizeSession(sessionName);

    // Capture only what the client asked for. 0 = skip the tmux call entirely.
    const scrollback = scrollbackLines > 0
      ? await tmuxManager.captureScrollback(sessionName, scrollbackLines)
      : '';

    // Get session info BEFORE spawning the PTY bridge, so we can send
    // session.attached first. Previously the PTY started emitting redraw
    // bytes (session.output) before session.attached reached the client,
    // and any output that arrived before TerminalScreen mounted its event
    // listener was silently dropped — visible as missing initial content
    // or jumbled redraw on cold open.
    const sessions = await tmuxManager.listSessions(profileManager.getMap());
    const session = sessions.find(s => s.id === sessionName);
    if (!session) {
      throw new Error(`Session info not found for ${sessionName}`);
    }

    send(client, { type: 'session.attached', session, scrollback: scrollback || undefined });

    // Now spawn the PTY bridge. Any output it emits will arrive at the
    // client after session.attached, by which point React has scheduled
    // the TerminalScreen mount and its output listener.
    bridge = tmuxManager.attachBridge(
      sessionName,
      cols,
      rows,
      // onData: relay terminal output to client (tagged so client routes to correct terminal)
      (data: string) => {
        if (bridge!.intentionalDetach) return; // bridge is dying, don't send stale output
        send(client, { type: 'session.output', data, sessionId: sessionName });
      },
      // onExit: tmux attach exited (session killed or detached externally)
      () => {
        const wasIntentional = bridge!.intentionalDetach;
        client.bridge = null;
        client.attachedSession = null;
        if (!wasIntentional) {
          send(client, { type: 'session.ended', sessionId: sessionName });
          broadcastSessionsList();
        }
      },
    );

    client.bridge = bridge;
    client.attachedSession = sessionName;

    // A session.resize that raced this attach (handlers aren't serialized) was
    // stashed instead of applied — the bridge didn't exist yet. Apply it now so
    // tmux ends up at the client's real size, not the attach-time estimate.
    const stashed = client.lastResize;
    if (stashed && (stashed.cols !== cols || stashed.rows !== rows)) {
      try {
        bridge.ptyProcess.resize(stashed.cols, stashed.rows);
      } catch { /* dead PTY surfaces via onExit */ }
    }

    // Reopening the app should land at the live bottom, not wherever the
    // pane's program was last scrolled (Claude Code keeps its internal scroll
    // position across detach/reattach). After the attach redraw + resize
    // reflow settle, if the pane still shows Claude's scrolled-up indicator,
    // nudge it with its own jump-to-latest key. Best-effort; skipped when the
    // client has already moved on (detach/switch).
    const snapBridge = bridge;
    setTimeout(() => {
      if (client.bridge !== snapBridge || snapBridge.intentionalDetach) return;
      void tmuxManager.snapToLatestIfScrolled(sessionName);
    }, 600);

    audit('tmux_session_attached', { ip: client.ip, sessionId: sessionName });
  } catch (err) {
    // Bridge spawned but a downstream step (listSessions, etc.) failed.
    // Without this cleanup, the PTY would stay alive holding a tmux client slot
    // while the UI thinks attach failed.
    if (bridge) {
      bridge.intentionalDetach = true;
      try { bridge.ptyProcess.kill(); } catch { /* best-effort */ }
      client.bridge = null;
      client.attachedSession = null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// WebSocket server
// ---------------------------------------------------------------------------

// Identity verified during the public-door upgrade, read back in 'connection'.
const accessIdentityByReq = new WeakMap<http.IncomingMessage, AccessIdentity>();

function setupWebSocket(server: http.Server, door: Door = 'tailnet', verifyAccess?: AccessVerifier): void {
  const wss = new WebSocketServer({
    server,
    verifyClient: (info, cb) => {
      const req = info.req;
      const ip = resolveClientIp(req, door);

      // Origin allowlist — empty list means same-origin only (the default).
      // Without this, a malicious LAN page can hijack a saved-token session
      // via a regular browser fetch / DNS rebinding.
      const origin = req.headers.origin;
      const allowed = config.security.allowedOrigins;
      if (origin) {
        const sameOrigin = origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`;
        // The Capacitor shell (Play Store app) serves its bundled client from
        // a localhost webview — that origin is first-party, not a hostile
        // page. Browsers never let a remote page claim a localhost origin, so
        // this doesn't weaken the DNS-rebinding defense.
        const nativeShell = origin === 'https://localhost' || origin === 'http://localhost'
          || origin === 'capacitor://localhost';
        if (!sameOrigin && !nativeShell && (allowed.length === 0 || !allowed.includes(origin))) {
          audit('ws_rejected_origin', { ip, origin });
          cb(false, 403, 'Origin not allowed');
          return;
        }
      }

      // Per-IP concurrent connection cap — blunts pre-auth flood.
      const liveFromIp = countConnectionsByIp(ip);
      if (liveFromIp >= config.security.maxConnectionsPerIp) {
        audit('ws_rejected_per_ip_cap', { ip, liveFromIp });
        cb(false, 429, 'Too many connections');
        return;
      }

      if (door === 'public') {
        if (!verifyAccess) { cb(false, 403, 'Forbidden'); return; }
        const jwt = req.headers['cf-access-jwt-assertion'];
        verifyAccess(typeof jwt === 'string' ? jwt : undefined).then((result) => {
          if ('reason' in result) {
            audit('public_ws_rejected', { ip, reason: result.reason });
            cb(false, 403, 'Forbidden');
            return;
          }
          accessIdentityByReq.set(req, result.identity);
          cb(true);
        }, () => cb(false, 403, 'Forbidden'));
        return;
      }

      cb(true);
    },
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const ip = resolveClientIp(req, door);

    const clientId = crypto.randomUUID();
    const client: ConnectedClient = {
      id: clientId,
      ws,
      authenticated: false,
      ip,
      authTimeout: null,
      tokenName: null,
      bridge: null,
      attachedSession: null,
      scrolledBack: false,
      lastResize: null,
      door,
      accessEmail: accessIdentityByReq.get(req)?.email ?? null,
      accessExpiresAt: accessIdentityByReq.get(req)?.expiresAt ?? null,
      expiryTimer: null,
      tokenId: null,
      lastActivityAt: Date.now(),
    };

    clients.set(clientId, client);
    audit('ws_connected', { ip, clientId, door, email: client.accessEmail });

    armAuthTimeout(client);

    send(client, {
      type: 'auth.required',
      setupMode: !config.passwordHash,
      protocolVersion: PROTOCOL_VERSION,
      ...(door === 'public' || isCodeOnly(door) ? { secondFactor: publicSecondFactors(door) } : {}),
    });

    ws.on('message', async (raw: Buffer | string) => {
      const str = typeof raw === 'string' ? raw : raw.toString('utf-8');
      if (str.length > 1_000_000) {
        send(client, { type: 'error', message: 'Message too large' });
        return;
      }

      // Parse first — JSON errors are distinct from handler errors.
      // Previously both fell through one catch and emitted "Invalid message",
      // hiding all real failures behind a misleading label.
      let json: unknown;
      try {
        json = JSON.parse(str);
      } catch {
        send(client, { type: 'error', message: 'Malformed JSON' });
        return;
      }

      // Schema-validate at the boundary — old hand-rolled checks happened
      // ad-hoc inside handlers and missed cases (negative scrollback lines,
      // wrong types, etc.). Zod gives us a structured rejection with the
      // offending field name.
      let message: ClientMessage;
      try {
        message = parseClientMessage(json);
      } catch (err) {
        const detail = err instanceof Error ? err.message : 'Invalid message shape';
        const op = (json as { type?: unknown })?.type;
        send(client, { type: 'error', message: detail, op: typeof op === 'string' ? op : undefined });
        return;
      }

      try {
        if (!client.authenticated) {
          if (message.type === 'auth' || message.type === 'auth.token') {
            await handleAuth(client, message);
          } else if (message.type === 'ping') {
            send(client, { type: 'pong' });
          } else {
            send(client, { type: 'error', message: 'Not authenticated' });
          }
          return;
        }
        await handleMessage(client, message);
      } catch (err) {
        const op = (message as { type?: string }).type;
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`[ws] handler ${op} failed for client ${clientId}:`, err);
        send(client, { type: 'error', message: detail, op });
      }
    });

    ws.on('close', () => {
      if (client.authTimeout) clearTimeout(client.authTimeout);
      if (client.expiryTimer) clearTimeout(client.expiryTimer);
      detachClient(client);
      clients.delete(clientId);
      // Last tab of a public login closed: give it a short grace to reconnect
      // (network blip, page reload), then revoke — so "reopen closed tab" on
      // a shared computer later restores nothing usable.
      const tid = client.door === 'public' && client.authenticated ? client.tokenId : null;
      if (tid && ![...clients.values()].some((c) => c.tokenId === tid)) schedulePublicRevoke(tid, 'all_tabs_closed');
      audit('ws_disconnected', { ip, clientId });
    });

    ws.on('error', () => { /* handled by close */ });
  });
}

// ---------------------------------------------------------------------------
// Watchdog
// ---------------------------------------------------------------------------

/** Public logins idle past publicDoor.idleMinutes are signed out everywhere. */
function signOutIdlePublicLogins(now = Date.now()): void {
  if (!publicDoor) return;
  const idleMs = (publicDoor.idleMinutes ?? 30) * 60_000;
  const lastByToken = new Map<string, number>();
  for (const c of clients.values()) {
    if (c.door !== 'public' || !c.authenticated || !c.tokenId) continue;
    lastByToken.set(c.tokenId, Math.max(lastByToken.get(c.tokenId) ?? 0, c.lastActivityAt));
  }
  for (const [tokenId, last] of lastByToken) {
    if (now - last > idleMs) {
      endPublicLogin(tokenId, 'idle', 4003, `Signed out after ${publicDoor.idleMinutes ?? 30} minutes without typing`);
    }
  }
}

function startWatchdog(): void {
  setInterval(async () => {
    tokenStore.purgeExpired();
    signOutIdlePublicLogins();

    // Skip the tmux fan-out entirely when nobody is connected — saves
    // N tmux invocations every 60s on an idle server.
    if (clients.size === 0) return;

    // Broadcast updated sessions list periodically (picks up externally created/killed sessions)
    await broadcastSessionsList();

    const mem = process.memoryUsage();
    const sessions = await tmuxManager.listSessions();
    audit('watchdog', {
      heap_mb: Math.round(mem.heapUsed / 1024 / 1024),
      rss_mb: Math.round(mem.rss / 1024 / 1024),
      sessions: sessions.length,
      clients: clients.size,
    });
  }, 60_000).unref();
}

// Noteworthy attention transitions → an agent notification. Delivery (web push)
// is attached in the notifications slice; for now it's audited.
//
// "finished" is DEBOUNCED: Claude flickers working→idle→working between the
// sub-steps of one turn, and each flicker used to push "✅ Finished" — constant
// low-value noise. Only a session that stays settled for the window is done.
// waiting/error send immediately — those block on the user.
const FINISHED_SETTLE_MS = 12_000;
const pendingFinished = new Map<string, ReturnType<typeof setTimeout>>();

/** The state notifications go by: a turn that ended is finished, even while a
 *  job it started (a dev server, a long build) keeps the row at work. */
function turnState(st: SessionStatus | undefined): Attention | undefined {
  return st?.background && st.attention === 'working' ? 'idle' : st?.attention;
}

function onAttentionTransition(session: SessionInfo, prev: Attention, next: Attention): void {
  // Any state change invalidates a not-yet-sent "finished" for this session.
  const pending = pendingFinished.get(session.id);
  if (pending) { clearTimeout(pending); pendingFinished.delete(session.id); }

  let event: string | null = null;
  if (prev === 'working' && next === 'idle') event = 'finished';
  else if (next === 'waiting' && prev !== 'waiting') event = 'waiting';
  else if (next === 'error' && prev !== 'error') event = 'error';
  if (!event) return;
  const name = session.name || session.profileName || session.id;
  audit('attention', { sessionId: session.id, name, reason: `${prev}->${next} (${event})` });

  const copy: Record<string, { title: string; body: string }> = {
    finished: { title: `✅ ${name}`, body: 'Finished — back at the prompt.' },
    waiting: { title: `⏳ ${name}`, body: 'Needs your input (waiting on a prompt).' },
    error: { title: `❌ ${name}`, body: 'Hit an error.' },
  };
  const c = copy[event];
  const deliver = () => {
    // Read when it goes out: what it asked for is known once it settles.
    const st = statusCache.get(session.id);
    const body = event !== 'finished' ? c.body
      : st?.ask ? 'Finished, and asked you for something.'
      : st?.background ? 'Finished its turn. A job it started is still running.'
      : c.body;
    // Tag includes the event so a "finished" doesn't silently replace a pending
    // "waiting" for the same session. Kind lets per-subscription prefs filter.
    pushManager
      .send({ ...c, body, tag: `pl-${session.id}-${event}`, sessionId: session.id }, event as 'finished' | 'waiting' | 'error')
      .catch((err) => console.error('[push] send failed:', err));
  };

  if (event === 'finished') {
    const t = setTimeout(() => {
      pendingFinished.delete(session.id);
      // Still idle after the settle window (and still alive) → genuinely done.
      if (turnState(statusCache.get(session.id)) === 'idle') deliver();
    }, FINISHED_SETTLE_MS);
    t.unref?.();
    pendingFinished.set(session.id, t);
    return;
  }
  deliver();
}

/** Status of a session whose Claude reports its own state. */
async function claudeSessionStatus(id: string, c: ClaudeStatus): Promise<SessionStatus> {
  if (c.state === 'busy') {
    return { attention: 'working', since: c.since, preview: '' };
  }
  const turn = await transcripts.lastTurn(c.sessionId);
  if (c.state === 'waiting') {
    // The screen knows which question of a form is up; a permission prompt
    // only says "Do you want to proceed?", so the pending call names it.
    const pane = await tmuxManager.captureVisible(id);
    const asked = questionOnScreen(pane);
    const preview = asked && !/^do you want to /i.test(asked)
      ? asked
      : describePending(turn?.pending, pane) ?? asked ?? 'Waiting for your answer';
    return { attention: 'waiting', since: c.since, preview };
  }
  const background = c.state === 'shell';
  if (turn?.failed) {
    return { attention: 'error', since: c.since, preview: headline(turn.text ?? ''), background };
  }
  const ask = turn?.text ? findAsk(turn.text) ?? undefined : undefined;
  return {
    // A job it started is still running and nothing is asked: still at work.
    attention: background && !ask ? 'working' : 'idle',
    since: c.since,
    preview: ask ?? headline(turn?.text ?? ''),
    ask,
    background,
  };
}

/** Status of anything else (a shell, another tool), read from its screen. */
async function screenStatus(s: SessionInfo, known: SessionStatus | undefined): Promise<SessionStatus> {
  const output = Math.max(s.activityAt ?? 0, ...s.windows.map((w) => w.activityAt ?? 0));
  const age = Math.floor(Date.now() / 1000) - output;
  // Every state change draws something. A pane that just drew is read once
  // more when it has settled: "still streaming" depends on the clock.
  if (known && lastReadOutput.get(s.id) === output) return known;
  const pane = await tmuxManager.captureVisible(s.id);
  if (age >= 2) lastReadOutput.set(s.id, output);
  return { attention: classifyPane(pane, age), since: output, preview: contentLine(pane) };
}

// Fast monitor loop — drives live unseen badges + attention detection (and the
// notifications built on top). Runs only while clients are connected.
function startSessionMonitor(): void {
  // Reentrancy guard: this tick does a tmux fan-out (list + per-session
  // capture) that normally finishes in well under 4s, but if the tmux server
  // gets slow (heavy box, many sessions, a wedged pane hitting the 10s command
  // timeout) a tick can outlast the interval. setInterval doesn't wait, so
  // without this guard ticks stack — each new one piling more concurrent tmux
  // calls onto an already-struggling server, a feedback loop that only gets
  // worse. Skip a tick whenever the previous one is still in flight.
  let running = false;
  setInterval(async () => {
    if (clients.size === 0 || running) return;
    running = true;
    try {
      const sessions = await tmuxManager.listSessions(profileManager.getMap());
      const claudes = await readClaudeStatuses();
      for (const s of sessions) {
        const known = statusCache.get(s.id);
        const c = claudes.get(s.id);
        const next = c ? await claudeSessionStatus(s.id, c) : await screenStatus(s, known);
        if (c) lastReadOutput.delete(s.id);
        statusCache.set(s.id, next);
        const was = turnState(known);
        const now = turnState(next);
        if (was && now && was !== now) onAttentionTransition(s, was, now);
      }
      transcripts.prune(new Set([...claudes.values()].map((c) => c.sessionId)));
      // Drop tracking state for sessions that no longer exist.
      const live = new Set(sessions.map((s) => s.id));
      for (const id of [...statusCache.keys()]) {
        if (!live.has(id)) {
          statusCache.delete(id);
          lastReadOutput.delete(id);
          lastSeen.delete(id);
        }
      }
      // Also prune custom display names for sessions killed outside PersaLink
      // (killSession cleans its own, but a `tmux kill-session` from another
      // client, or a crashed pane, would otherwise leak a customNames entry
      // forever). This sweep is the single place that sees the full live set.
      tmuxManager.pruneNames(live);
      broadcastToAuthenticated({ type: 'sessions.list', sessions: enrichSessions(sessions) });
    } catch (err) {
      console.error('[monitor] tick failed:', err);
    } finally {
      running = false;
    }
  }, 4_000).unref();
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  config = loadConfig();
  tmuxManager = new TmuxManager();
  await tmuxManager.init();
  // OSC 52 clipboard passthrough (best-effort; guarded against user config).
  await tmuxManager.ensureClipboardPassthrough();
  await tmuxManager.ensureHyperlinkPassthrough();
  // $BROWSER inside sessions → "Open link" prompt on the viewing device.
  tmuxManager.setSessionEnv(linkBridgeEnv());
  linkBridge = new LinkBridge(deliverOpenRequest);
  try {
    linkBridge.start();
  } catch (err) {
    console.warn('[PersaLink] link bridge unavailable:', err instanceof Error ? err.message : err);
  }
  // Session-log retention: prune at boot and every 6 hours.
  logManager.prune();
  setInterval(() => logManager.prune(), 6 * 3600 * 1000).unref();
  snippetManager.load();

  profileManager = new ProfileManager();

  healthChecker = new HealthChecker(tmuxManager);
  healthChecker.start(profileManager.list());

  // profiles.json is edited out-of-band often enough to matter (scripts, a
  // hand-edit while retiring a project). Until this watcher existed the
  // running server never re-read the file, so a new group stayed missing from
  // the home screen and the editor's group chips until a restart — and the
  // next UI save silently wrote the stale in-memory list back over the edit.
  profileManager.onExternalChange(() => {
    const profiles = profileManager.list();
    audit('profiles_reloaded', { count: profiles.length });
    broadcastToAuthenticated({ type: 'profiles.list', profiles });
    healthChecker.start(profiles);
  });
  profileManager.watch();

  tokenStore = new TokenStore(config.security.tokenIdleDays);
  rateLimiter = new RateLimiter();
  pushManager = new PushManager();
  pushManager.init();

  // Use cwd (PM2 sets it to project root via ecosystem.config.js)
  const staticDir = path.join(process.cwd(), 'apps', 'client', 'dist');

  const getServerInfo = (): ServerInfo => ({
    serverName: config.serverName,
    port: config.port,
    tmuxVersion: tmuxManager.getVersion(),
    activeSessions: 0, // Will be populated async
  });

  const tokenValidator = (door: Door) => (token: string): boolean => {
    const stored = tokenStore.validateToken(token, door);
    // HTTP use (uploads, file browser) counts as activity for idle expiry.
    if (stored) tokenStore.touch(stored.tokenHash);
    return stored !== null;
  };
  const fileAuth = (door: Door) => ({
    resolveToken: (token: string) => {
      const stored = tokenStore.validateToken(token, door);
      if (!stored) return null;
      tokenStore.touch(stored.tokenHash);
      return { id: stored.id, hash: stored.tokenHash };
    },
    liveTokenHash: (id: string) => tokenStore.liveHashById(id, door),
  });
  const pinnedProfiles = () => profileManager.list().filter((p) => p.pinned).map((p) => ({ id: p.id, name: p.name }));

  const server = http.createServer(
    createHttpHandler(staticDir, getServerInfo, tokenValidator('tailnet'), pinnedProfiles, {
      fileAuth: fileAuth('tailnet'),
      onApproval: (id, secret, decision) => approvals.answer(id, secret, decision),
      betaDir: path.join(process.cwd(), 'apps', 'client', 'dist-beta'),
    }),
  );

  setupWebSocket(server);

  // Public door — throws (refusing to boot) if enabled but misconfigured.
  publicDoor = resolvePublicListener(config);
  if (publicDoor) {
    const door = publicDoor;
    // Every public login that outlived the last process gets the same short
    // grace as a closed tab: an open tab reconnects and keeps it, anything
    // else (a closed tab on a shared laptop, a pre-second-step login) dies.
    for (const t of tokenStore.list()) {
      if (t.door === 'public') schedulePublicRevoke(t.id, 'server_restart');
    }
    const verifyAccess = createAccessVerifier({
      teamDomain: door.accessTeamDomain,
      aud: door.accessAud,
      allowedEmails: door.allowedEmails,
    });
    const inner = createHttpHandler(staticDir, getServerInfo, tokenValidator('public'), pinnedProfiles, {
      disableFiles: door.disableFiles,
      fileAuth: fileAuth('public'),
      cacheFiles: false,
    });
    const publicServer = http.createServer((req, res) => {
      const jwt = req.headers['cf-access-jwt-assertion'];
      verifyAccess(typeof jwt === 'string' ? jwt : undefined).then((result) => {
        if ('reason' in result) {
          audit('public_http_rejected', { ip: resolveClientIp(req, 'public'), reason: result.reason, path: (req.url || '').split('?')[0] });
          res.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          res.end('Forbidden');
          return;
        }
        // Readable by the client before it connects, so it can keep this
        // browser's login in session storage only (see client lib/door.ts).
        res.setHeader('Set-Cookie', 'pl_door=public; Path=/; Secure; SameSite=Strict');
        inner(req, res);
      }, () => {
        res.writeHead(403);
        res.end('Forbidden');
      });
    });
    setupWebSocket(publicServer, 'public', verifyAccess);
    publicServer.listen(door.port, '127.0.0.1', () => {
      console.log(`[PersaLink] Public door on 127.0.0.1:${door.port} (Cloudflare Access ${door.accessTeamDomain}, ${door.allowedEmails.length} allowed email(s))`);
    });
  }
  startWatchdog();
  startSessionMonitor();

  const bindHost = config.security.bindHost || '0.0.0.0';
  server.listen(config.port, bindHost, () => {
    console.log(`[PersaLink] Server running on ${bindHost}:${config.port}`);
    console.log(`[PersaLink] Config dir: ~/.persalink/`);
    console.log(`[PersaLink] ${profileManager.list().length} profiles loaded`);
    if (bindHost === '0.0.0.0') {
      console.log('[PersaLink] Bound to all interfaces — reachable over plaintext HTTP on the LAN.');
      console.log('[PersaLink] For loopback-only (TLS front door proxies from localhost), set security.bindHost="127.0.0.1" in ~/.persalink/config.json.');
    }
  });

  // Graceful shutdown
  const shutdown = (signal: string) => {
    console.log(`[PersaLink] Shutting down (${signal})...`);
    healthChecker.dispose();
    rateLimiter.dispose();
    linkBridge?.dispose();
    for (const client of clients.values()) {
      detachClient(client);
      try { client.ws.close(1001, 'Server shutting down'); } catch { /* best effort */ }
    }
    server.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function printTmuxMissingHelp(): void {
  console.error('\n  ✗ PersaLink cannot start — tmux is not installed.\n');
  console.error('    PersaLink bridges tmux sessions to your browser, so tmux must');
  console.error('    be installed on this machine. Install it with:\n');
  console.error('      Debian/Ubuntu:  sudo apt install tmux');
  console.error('      macOS:          brew install tmux');
  console.error('      Arch:           sudo pacman -S tmux');
  console.error('      Fedora/RHEL:    sudo dnf install tmux\n');
  console.error('    Then run `persalink` again.\n');
}

main().catch((err) => {
  if (err instanceof Error && /tmux is not installed/i.test(err.message)) {
    printTmuxMissingHelp();
    process.exit(1);
  }
  console.error('[PersaLink] Fatal error:', err);
  process.exit(1);
});

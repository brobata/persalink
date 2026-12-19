/**
 * @file TmuxManager — The Session Engine
 * @description All tmux interaction goes through this module. Provides a clean API
 *   for listing, creating, attaching, killing, and querying tmux sessions.
 *   The data plane uses a PTY running `tmux attach` to relay I/O to clients.
 *   The control plane uses `child_process.execFile` (safe, no shell injection).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as pty from 'node-pty';
import type { SessionInfo, TmuxWindowInfo, Profile } from '@persalink/shared/protocol';
import { atomicWriteFileSync } from './atomicWrite';
import { CONFIG_DIR } from './config';

const execFileAsync = promisify(execFile);

const TMUX_BIN = 'tmux';
const SESSION_PREFIX = 'pl-';
// Custom display names survive server restarts here. tmux holds the real
// session (and its immutable pl- id); this is presentation state, so it
// can't live in tmux and dies with the process unless persisted.
const NAMES_FILE = path.join(CONFIG_DIR, 'session-names.json');

// ============================================================================
// Control Plane — tmux CLI wrapper (uses execFile, not exec — no shell injection)
// ============================================================================

export interface ActionRunResult {
  output: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
  spawnError: boolean;
}

function runShell(
  command: string,
  cwd: string | undefined,
  opts: { timeoutMs: number; maxBuffer: number },
): Promise<ActionRunResult> {
  return new Promise((resolve) => {
    const cwdResolved = cwd?.replace(/^~/, process.env.HOME || '/home');
    execFile('bash', ['-c', command], {
      timeout: opts.timeoutMs,
      maxBuffer: opts.maxBuffer,
      cwd: cwdResolved || process.env.HOME,
      env: process.env,
    }, (err, stdout, stderr) => {
      // execFile augments err with `killed`, `signal`, and `code` at runtime;
      // the Node typings declare only the ErrnoException subset.
      const e = err as (Error & { killed?: boolean; signal?: string; code?: string | number }) | null;
      const timedOut = !!e && e.killed === true && e.signal === 'SIGTERM';
      const truncated = !!e && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      // Spawn error = bash binary missing, cwd nonexistent, etc. (not an exit-code failure)
      const spawnError = !!e && !timedOut && !truncated && typeof e.code === 'string';

      let output = stdout + (stderr ? '\n' + stderr : '');
      if (timedOut) output += `\n[timed out after ${opts.timeoutMs}ms]`;
      if (truncated) output += `\n[output truncated at ${opts.maxBuffer} bytes]`;
      if (spawnError) output += `\n[spawn error: ${(err as Error).message}]`;

      resolve({
        output,
        exitCode: e ? (typeof e.code === 'number' ? e.code : 1) : 0,
        timedOut,
        truncated,
        spawnError,
      });
    });
  });
}

async function tmux(...args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(TMUX_BIN, args, { timeout: 10_000 });
    return stdout.trim();
  } catch (err: any) {
    // tmux exits 1 when no sessions exist — that's not an error
    if (err.code === 1 && args[0] === 'list-sessions') return '';
    throw err;
  }
}

function parseSessionLine(line: string): { name: string; windows: number; created: number; attached: boolean; activity: number } | null {
  // Uses | separator to avoid collision with colons in tmux session names
  const parts = line.split('|');
  if (parts.length < 4) return null;
  return {
    name: parts[0],
    windows: parseInt(parts[1], 10) || 1,
    created: parseInt(parts[2], 10) || 0,
    attached: parseInt(parts[3], 10) > 0,
    activity: parseInt(parts[4], 10) || 0,
  };
}

function parseWindowLine(line: string): TmuxWindowInfo | null {
  // Uses | separator to avoid collision with colons in window names
  const parts = line.split('|');
  if (parts.length < 4) return null;
  return {
    index: parseInt(parts[0], 10),
    name: parts[1],
    active: parts[2] === '1',
    paneCount: parseInt(parts[3], 10) || 1,
    activityAt: parseInt(parts[4], 10) || undefined,
  };
}

// ============================================================================
// TmuxManager
// ============================================================================

export interface TmuxSessionBridge {
  ptyProcess: pty.IPty;
  sessionName: string;
  profileId?: string;
  onData: (data: string) => void;
  onExit: () => void;
  /** Set by detachClient to suppress session.ended on intentional detach */
  intentionalDetach?: boolean;
}

export class TmuxManager {
  private tmuxVersion: string = 'unknown';
  /** Custom display names set by clients (sessionId → displayName) */
  private customNames = new Map<string, string>();

  async init(): Promise<void> {
    try {
      const version = await tmux('-V');
      this.tmuxVersion = version;
      console.log(`[PersaLink] Tmux detected: ${version}`);
    } catch {
      throw new Error('tmux is not installed or not in PATH');
    }
    this.loadNames();
  }

  /** Restore persisted custom names. Corrupt/missing file → start empty;
   *  losing display names is never worth failing startup over. */
  private loadNames(): void {
    try {
      if (!fs.existsSync(NAMES_FILE)) return;
      const parsed: unknown = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf-8'));
      if (!parsed || typeof parsed !== 'object') return;
      for (const [id, name] of Object.entries(parsed)) {
        if (id.startsWith(SESSION_PREFIX) && typeof name === 'string' && name.trim()) {
          this.customNames.set(id, name);
        }
      }
    } catch (err) {
      console.warn('[PersaLink] Could not load session names:', err instanceof Error ? err.message : err);
    }
  }

  private saveNames(): void {
    try {
      atomicWriteFileSync(NAMES_FILE, JSON.stringify(Object.fromEntries(this.customNames), null, 2));
    } catch (err) {
      // Rename still works for this server's lifetime — just won't survive
      // a restart. Don't fail the rename over it.
      console.warn('[PersaLink] Could not save session names:', err instanceof Error ? err.message : err);
    }
  }

  getVersion(): string {
    return this.tmuxVersion;
  }

  /** List all PersaLink-managed tmux sessions */
  async listSessions(profileMap?: Map<string, Profile>): Promise<SessionInfo[]> {
    // Fold session_activity into the format string so we don't need a
    // per-session display-message call. Was N+1 queries; now 1 + N (windows).
    const raw = await tmux('list-sessions', '-F',
      '#{session_name}|#{session_windows}|#{session_created}|#{session_attached}|#{session_activity}');
    if (!raw) return [];

    const parsedSessions = raw
      .split('\n')
      .filter(Boolean)
      .map(parseSessionLine)
      .filter((p): p is NonNullable<typeof p> => !!p)
      .filter(p => p.name.startsWith(SESSION_PREFIX));

    // Run window lookups in parallel rather than serially.
    const windowsPerSession = await Promise.all(
      parsedSessions.map(p => this.listWindows(p.name)),
    );

    const nowSec = Math.floor(Date.now() / 1000);
    return parsedSessions.map((parsed, i) => {
      const profileId = this.extractProfileId(parsed.name, profileMap);
      const profile = profileId && profileMap ? profileMap.get(profileId) : undefined;
      const idleSeconds = parsed.activity > 0 ? nowSec - parsed.activity : undefined;

      return {
        id: parsed.name,
        name: this.customNames.get(parsed.name) || this.instanceName(parsed.name, profileId, profile) || parsed.name.replace(SESSION_PREFIX, ''),
        profileId,
        profileName: profile?.name,
        profileColor: profile?.color ?? undefined,
        profileIcon: profile?.icon,
        windows: windowsPerSession[i],
        createdAt: parsed.created * 1000,
        attached: parsed.attached,
        idleSeconds,
        activityAt: parsed.activity > 0 ? parsed.activity : undefined,
      };
    });
  }

  /** List windows within a tmux session */
  async listWindows(sessionName: string): Promise<TmuxWindowInfo[]> {
    try {
      const raw = await tmux('list-windows', '-t', sessionName, '-F',
        '#{window_index}|#{window_name}|#{window_active}|#{window_panes}|#{window_activity}');
      if (!raw) return [];

      const windows: TmuxWindowInfo[] = [];
      for (const line of raw.split('\n')) {
        if (!line) continue;
        const parsed = parseWindowLine(line);
        if (parsed) windows.push(parsed);
      }
      return windows;
    } catch {
      return [];
    }
  }

  /** Environment applied to every PersaLink session (link bridge etc.).
   *  Profile env wins on a key collision. */
  private sessionEnv: Record<string, string> = {};
  /** Sessions already stamped with sessionEnv (cleared on server restart,
   *  which is when the env itself can change). */
  private envStamped = new Set<string>();

  setSessionEnv(env: Record<string, string>): void {
    this.sessionEnv = { ...env };
  }

  /** `new-session -e` arrived in tmux 3.2. */
  private supportsNewSessionEnv(): boolean {
    const m = this.getVersion().match(/(\d+)\.(\d+)/);
    if (!m) return false;
    const [major, minor] = [Number(m[1]), Number(m[2])];
    return major > 3 || (major === 3 && minor >= 2);
  }

  /** Stamp the PersaLink session env onto an existing session so windows
   *  opened from now on get it (running shells keep their own env). */
  async applySessionEnv(sessionName: string): Promise<void> {
    if (this.envStamped.has(sessionName)) return;
    this.envStamped.add(sessionName);
    for (const [key, value] of Object.entries(this.sessionEnv)) {
      try {
        await tmux('set-environment', '-t', sessionName, key, value);
      } catch { /* session vanished */ }
    }
  }

  /** The active pane's id (e.g. "%92") in a session, or null. */
  async activePaneId(sessionName: string): Promise<string | null> {
    try {
      const id = (await tmux('display-message', '-p', '-t', sessionName, '#{pane_id}')).trim();
      return /^%\d+$/.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  /** Create a new tmux session from a profile (or bare) */
  async createSession(profile?: Profile, cols: number = 120, rows: number = 40): Promise<string> {
    let sessionName: string;
    if (profile) {
      const base = `${SESSION_PREFIX}${profile.id}`;
      sessionName = base;
      let counter = 2;
      while (await this.sessionExists(sessionName)) {
        sessionName = `${base}-${counter++}`;
      }
    } else {
      sessionName = `${SESSION_PREFIX}${Date.now()}`;
    }

    const args = [
      'new-session', '-d',
      '-s', sessionName,
      '-x', String(Math.max(10, Math.min(500, cols))),
      '-y', String(Math.max(2, Math.min(200, rows))),
    ];
    // Environment must be on new-session itself (-e, tmux >= 3.2): the first
    // pane's shell is already running by the time set-environment could act,
    // so set-environment alone only reaches windows opened later.
    const env = { ...this.sessionEnv, ...(profile?.env ?? {}) };
    if (this.supportsNewSessionEnv()) {
      for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`);
    }

    const cwd = profile?.cwd
      ? profile.cwd.replace(/^~/, process.env.HOME || '/home')
      : process.env.HOME;
    if (cwd) args.push('-c', cwd);

    await tmux(...args);

    // Keep the tmux server alive when its last session is killed. If the
    // server exits (default exit-empty on), the next createSession boots a
    // fresh server — and on hosts running tmux-continuum with auto-restore,
    // that boot resurrects the session the user just deliberately killed and
    // switches attached clients to it (killed session reappears, new tab
    // shows the wrong session's content). Server-scoped and idempotent.
    try {
      await tmux('set-option', '-s', 'exit-empty', 'off');
    } catch { /* ignore — tmux < 2.7 lacks exit-empty */ }

    // Increase per-session scrollback buffer. tmux defaults to 2000 lines
    // which makes long Claude/build outputs unreadable after a refresh or
    // reattach. 50k gives plenty of headroom (~20MB per session worst case).
    try {
      await tmux('set-option', '-t', sessionName, 'history-limit', '10000');
    } catch { /* ignore */ }

    // tmux's default status-left-length (10) truncates "[pl-claude-2]" to
    // "[pl-claude" — the two instances look identical in the status bar.
    try {
      await tmux('set-option', '-t', sessionName, 'status-left-length', '30');
    } catch { /* ignore */ }

    // Mouse mode lets tmux interpret wheel events as scrollback navigation
    // (and pass them through to inner apps that requested mouse tracking).
    // Without this, our mobile touch-to-wheel translation is dead on arrival.
    try {
      await tmux('set-option', '-t', sessionName, 'mouse', 'on');
    } catch { /* ignore */ }

    await this.applyMouseBindings();

    // Also record the env on the session (safe — no shell) so windows opened
    // later inherit it, and so pre-3.2 tmux at least covers those.
    for (const [key, value] of Object.entries(env)) {
      await tmux('set-environment', '-t', sessionName, key, value);
    }

    // Run startup command via tmux send-keys (delivered to the tmux pane, not a shell exec)
    if (profile?.command) {
      await tmux('send-keys', '-t', sessionName, profile.command, 'Enter');
    }

    return sessionName;
  }

  /** Check if a tmux session exists */
  async sessionExists(sessionName: string): Promise<boolean> {
    try {
      await tmux('has-session', '-t', sessionName);
      return true;
    } catch {
      return false;
    }
  }

  /** Rename a session's display name */
  async renameSession(sessionName: string, newName: string): Promise<void> {
    if (!sessionName.startsWith(SESSION_PREFIX)) {
      throw new Error('Cannot rename non-PersaLink sessions');
    }
    const trimmed = newName.trim();
    if (!trimmed) {
      this.customNames.delete(sessionName);
    } else {
      this.customNames.set(sessionName, trimmed);
    }
    this.saveNames();
  }

  /** Drop custom display names for sessions no longer alive. Called by the
   *  monitor's dead-session sweep so names set on sessions that vanished
   *  outside PersaLink (external kill, crashed pane) don't accumulate. */
  pruneNames(liveSessionIds: Set<string>): void {
    let changed = false;
    for (const id of this.customNames.keys()) {
      if (!liveSessionIds.has(id)) {
        this.customNames.delete(id);
        changed = true;
      }
    }
    if (changed) this.saveNames(); // sweep runs often — only touch disk on change
  }

  /** Kill a tmux session */
  async killSession(sessionName: string): Promise<void> {
    if (!sessionName.startsWith(SESSION_PREFIX)) {
      throw new Error('Cannot kill non-PersaLink sessions');
    }
    // Ensure the server outlives its last session (see createSession) even if
    // this session was created by an older build or outside PersaLink.
    try {
      await tmux('set-option', '-s', 'exit-empty', 'off');
    } catch { /* ignore — tmux < 2.7 lacks exit-empty */ }
    await tmux('kill-session', '-t', sessionName);
    if (this.customNames.delete(sessionName)) this.saveNames();
  }

  /** Capture scrollback from the current pane.
   *  Throws on real tmux errors — empty string here used to be ambiguous with
   *  "session has no output" and made users think their work was lost. */
  async captureScrollback(sessionName: string, lines: number = 2000): Promise<string> {
    if (lines <= 0) return '';
    return tmux('capture-pane', '-t', sessionName, '-p', '-S', `-${lines}`);
  }

  /** Start piping a session's output to a log file. `-o` makes it a no-op if
   *  the pane is already piping, so re-attach flows can call this freely. */
  async startPipeLog(sessionName: string, file: string): Promise<void> {
    await tmux('pipe-pane', '-t', sessionName, '-o', `cat >> '${file.replace(/'/g, "'\\''")}'`);
  }

  /** One-time tmux server setup so OSC 52 clipboard writes from inside
   *  sessions (tmux copy-mode `y`, vim, etc.) reach the attached client.
   *  tmux only emits OSC 52 when the outer terminal advertises the Ms
   *  capability — append the override once, never clobbering user config. */
  async ensureClipboardPassthrough(): Promise<void> {
    try {
      await tmux('set-option', '-s', 'set-clipboard', 'on');
    } catch { /* ignore */ }
    try {
      const current = await tmux('show-options', '-sv', 'terminal-overrides').catch(() => '');
      if (!/Ms=/.test(current)) {
        await tmux('set-option', '-as', 'terminal-overrides', ',xterm*:Ms=\\E]52;%p1%s;%p2%s\\007');
      }
    } catch { /* ignore */ }
  }

  /** One-time tmux server setup so OSC 8 hyperlinks from inside sessions
   *  reach xterm.js. tmux strips them unless the outer terminal is declared
   *  to support them (verified: tmux 3.4 drops OSC 8 without the feature).
   *  Append once, never clobbering user config. */
  async ensureHyperlinkPassthrough(): Promise<void> {
    try {
      const current = await tmux('show-options', '-sv', 'terminal-features').catch(() => '');
      if (!/xterm-256color:hyperlinks/.test(current)) {
        await tmux('set-option', '-as', 'terminal-features', ',xterm-256color:hyperlinks');
      }
    } catch { /* ignore — tmux < 3.2 has no terminal-features */ }
  }

  /** Capture pane text with tmux's wrapped lines rejoined (-J), so a URL that
   *  was hard-wrapped at the pane width comes back whole. Raw material for the
   *  session.links harvester. */
  async captureJoined(sessionName: string, lines: number = 2000): Promise<string> {
    if (lines <= 0) return '';
    return tmux('capture-pane', '-t', sessionName, '-p', '-J', '-S', `-${lines}`);
  }

  /** Resize a tmux session — sets aggressive-resize so our PTY size wins */
  async resizeSession(sessionName: string): Promise<void> {
    try {
      await tmux('set-option', '-t', sessionName, 'aggressive-resize', 'on');
    } catch { /* ignore */ }
    // Also bump history-limit on every attach. Cheap, idempotent, and
    // covers sessions that were created before this option was added.
    try {
      await tmux('set-option', '-t', sessionName, 'history-limit', '10000');
    } catch { /* ignore */ }
    try {
      await tmux('set-option', '-t', sessionName, 'mouse', 'on');
    } catch { /* ignore */ }
    // Mouse bindings are server-level (`-T root`), so re-establish them on
    // every attach in case anything else (or an old build) overrode them.
    await this.applyMouseBindings();
    // Sessions created before the session env existed pick it up for any
    // window opened from now on.
    await this.applySessionEnv(sessionName);
  }

  /** Root-table mouse bindings PersaLink depends on. Server-wide, idempotent. */
  private async applyMouseBindings(): Promise<void> {
    const bindings: string[][] = [
      // Restore tmux's *default* wheel bindings explicitly. An earlier build
      // forced copy-mode on every wheel-up, which made scrollback useless
      // inside alt-screen apps like Claude Code. Default is correct: forward
      // to the inner app if it uses the mouse (Claude/vim/less), otherwise
      // enter tmux copy-mode (shell users get tmux's 10k history).
      ['WheelUpPane',
        'if-shell -F -t = "#{?pane_in_mode,1,#{mouse_any_flag}}" "send-keys -M" "select-pane -t=; copy-mode -e; send-keys -M"'],
      ['WheelDownPane',
        'if-shell -F -t = "#{?pane_in_mode,1,#{mouse_any_flag}}" "send-keys -M" "select-pane -t="'],
      // Right-click belongs to the browser's context menu (Paste). tmux's
      // default pops its own display-menu at the same moment, and that menu
      // swallows the pasted text as menu keystrokes — Paste "does nothing".
      // Keep forwarding to mouse-aware apps; otherwise just focus the pane.
      // Alt+right-click (M-MouseDown3*) still opens tmux's menus.
      ['MouseDown3Pane',
        'if-shell -F -t = "#{||:#{mouse_any_flag},#{&&:#{pane_in_mode},#{?#{m/r:(copy|view)-mode,#{pane_mode}},0,1}}}" "select-pane -t=; send-keys -M" "select-pane -t="'],
      ['MouseDown3Status', 'select-window -t='],
      ['MouseDown3StatusLeft', 'select-window -t='],
    ];
    for (const [key, command] of bindings) {
      try {
        await tmux('bind-key', '-T', 'root', key, command);
      } catch { /* ignore */ }
    }
  }

  /** Capture only the visible pane (current screen) for attention detection —
   *  cheaper than scrollback and best-effort (returns '' on error). */
  async captureVisible(sessionName: string): Promise<string> {
    try {
      return await tmux('capture-pane', '-p', '-t', sessionName);
    } catch {
      return '';
    }
  }

  /** If the pane's program is showing Claude Code's scrolled-up indicator
   *  ("Jump to bottom (ctrl+End) ↓" / "N new messages (ctrl+End) ↓"), send
   *  Ctrl+End to snap its viewport to the live bottom. Claude Code keeps its
   *  internal scroll position across detach/reattach, so without this a phone
   *  reopening the app lands mid-conversation with no fast way down (its 2.x
   *  input loop drops large wheel bursts). Only fires when the app itself
   *  advertises the key on screen, so other TUIs are never poked. */
  async snapToLatestIfScrolled(sessionName: string): Promise<boolean> {
    const visible = await this.captureVisible(sessionName);
    if (!/\(ctrl\+End\)/i.test(visible)) return false;
    try {
      await tmux('send-keys', '-t', sessionName, 'C-End');
      return true;
    } catch {
      return false; // session gone — nothing to snap
    }
  }

  /** Cancel tmux copy-mode (scrollback) on a session, returning the pane to the
   *  live prompt. A no-op if the pane isn't in copy-mode, so it's always safe to
   *  call — used to rescue a user who scrolled up and then started typing. */
  async exitCopyMode(sessionName: string): Promise<void> {
    try {
      await tmux('send-keys', '-X', '-t', sessionName, 'cancel');
    } catch { /* not in copy-mode, or session gone — nothing to cancel */ }
  }

  /** Select a window within the attached session */
  async selectWindow(sessionName: string, windowIndex: number): Promise<void> {
    await tmux('select-window', '-t', `${sessionName}:${windowIndex}`);
  }

  /** Create a new window in the session */
  async createWindow(sessionName: string, name?: string): Promise<void> {
    const args = ['new-window', '-t', sessionName];
    if (name) args.push('-n', name);
    await tmux(...args);
  }

  /** Rename a window within a session */
  async renameWindow(sessionName: string, windowIndex: number, name: string): Promise<void> {
    await tmux('rename-window', '-t', `${sessionName}:${windowIndex}`, name);
  }

  /** Kill a window within a session */
  async killWindow(sessionName: string, windowIndex: number): Promise<void> {
    await tmux('kill-window', '-t', `${sessionName}:${windowIndex}`);
  }

  /**
   * Create a PTY bridge to an existing tmux session.
   * This spawns `tmux attach -t <session>` inside a PTY, giving us
   * full terminal I/O that we relay over WebSocket to the client.
   */
  attachBridge(
    sessionName: string,
    cols: number,
    rows: number,
    onData: (data: string) => void,
    onExit: () => void,
  ): TmuxSessionBridge {
    const ptyProcess = pty.spawn(TMUX_BIN, ['attach-session', '-t', sessionName], {
      name: 'xterm-256color',
      cols: Math.max(10, Math.min(500, cols)),
      rows: Math.max(2, Math.min(200, rows)),
      env: { ...process.env, TERM: 'xterm-256color' },
    });

    ptyProcess.onData(onData);
    ptyProcess.onExit(onExit);

    return {
      ptyProcess,
      sessionName,
      onData,
      onExit,
    };
  }

  /**
   * Run a quick action command. These are user-defined commands from server-side
   * profiles (trusted input — not client-supplied). Uses execFile with bash -c
   * because profile commands may use shell features (pipes, redirects).
   */
  async runAction(command: string, cwd?: string): Promise<ActionRunResult> {
    return runShell(command, cwd, { timeoutMs: 30_000, maxBuffer: 4 * 1024 * 1024 });
  }

  /** Run a health check command (trusted, from server-side profile config) */
  async runHealthCheck(command: string, cwd?: string): Promise<ActionRunResult> {
    const r = await runShell(command, cwd, { timeoutMs: 10_000, maxBuffer: 256 * 1024 });
    return { ...r, output: r.output.slice(0, 4096) };
  }

  /** Extract profile ID from tmux session name */
  /**
   * Display name for a profile-backed session. The first instance is just the
   * profile name; duplicates (`pl-<id>-2`, `-3`, …) get a ` · N` suffix so two
   * "Claude" sessions are distinguishable everywhere the name is shown.
   */
  private instanceName(sessionName: string, profileId: string | undefined, profile?: Profile): string | undefined {
    if (!profile || !profileId) return undefined;
    const rest = sessionName.slice(SESSION_PREFIX.length);
    if (rest === profileId) return profile.name;
    const m = rest.slice(profileId.length).match(/^-(\d+)$/);
    return m ? `${profile.name} \u00b7 ${m[1]}` : profile.name;
  }

  private extractProfileId(sessionName: string, profileMap?: Map<string, Profile>): string | undefined {
    if (!sessionName.startsWith(SESSION_PREFIX)) return undefined;
    const rest = sessionName.slice(SESSION_PREFIX.length);
    // Bare timestamp session — no profile
    if (/^\d+$/.test(rest)) return undefined;
    // Exact match against a known profile
    if (profileMap?.has(rest)) return rest;
    // Match `<profileId>-<n>` (duplicate instance). Profile IDs may contain
    // dashes, so prefer the longest match from the map; fall back to stripping
    // trailing -N when the prefix isn't a known profile.
    const m = rest.match(/^(.+)-(\d+)$/);
    if (m && profileMap?.has(m[1])) return m[1];
    return m ? m[1] : rest;
  }
}

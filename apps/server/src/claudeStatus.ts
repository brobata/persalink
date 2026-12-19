/**
 * @file claudeStatus.ts
 * @description Claude Code's own account of what each session is doing. Every
 *   running Claude keeps `~/.claude/sessions/<pid>.json` up to date with its
 *   status (busy, waiting, shell = a background job is still running, idle),
 *   when that last changed, and the tmux session it lives in. That beats
 *   reading the screen. What it last said comes from its transcript.
 *
 *   The files are internal to Claude Code, not a documented API, so anything
 *   missing or unfamiliar returns nothing and the caller falls back to
 *   classifying the screen (attention.ts).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
/** How much of a transcript's end is read; a single long entry can be large. */
const TAIL_BYTES = 512 * 1024;

export type ClaudeState = 'busy' | 'waiting' | 'shell' | 'idle';
/** One tmux session can hold two Claudes; the most pressing one speaks for it. */
const URGENCY: Record<ClaudeState, number> = { waiting: 3, busy: 2, shell: 1, idle: 0 };

export interface ClaudeStatus {
  sessionId: string;
  state: ClaudeState;
  /** Epoch seconds when it entered this state. */
  since: number;
  /** When this Claude started: the older of two is the pane's own. */
  startedAt: number;
}

/** True when `pid` is still the process that wrote the file (pids get reused). */
function isAlive(pid: number, procStart: unknown): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== 'linux' || typeof procStart !== 'string') return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    // Field 22, counted after the command name (which may hold spaces).
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === procStart;
  } catch {
    return false;
  }
}

/** Live Claude status by tmux session name. */
export async function readClaudeStatuses(dir = CLAUDE_DIR): Promise<Map<string, ClaudeStatus>> {
  const out = new Map<string, ClaudeStatus>();
  const folder = path.join(dir, 'sessions');
  const files = await fs.promises.readdir(folder).catch(() => [] as string[]);
  await Promise.all(files.filter((f) => /^\d+\.json$/.test(f)).map(async (f) => {
    try {
      const d = JSON.parse(await fs.promises.readFile(path.join(folder, f), 'utf-8'));
      if (typeof d.tmux !== 'string' || typeof d.sessionId !== 'string' || !SESSION_ID.test(d.sessionId)) return;
      if (!Object.hasOwn(URGENCY, d.status) || typeof d.statusUpdatedAt !== 'number') return;
      if (!isAlive(Number(d.pid), d.procStart)) return;
      const name = d.tmux.split(':')[0];
      const next: ClaudeStatus = { sessionId: d.sessionId, state: d.status, since: Math.floor(d.statusUpdatedAt / 1000), startedAt: Number(d.startedAt) || 0 };
      const cur = out.get(name);
      if (!cur || URGENCY[next.state] > URGENCY[cur.state]
        || (next.state === cur.state && next.startedAt < cur.startedAt)) out.set(name, next);
    } catch { /* half-written or gone: the next tick reads it */ }
  }));
  return out;
}

export interface PendingCall {
  tool: string;
  /** The command or file itself, never the model's description of it. */
  target: string;
}

export interface LastTurn {
  /** The agent's last words, when nothing came from the user after them. */
  text: string | null;
  /** The turn died on an API error or a usage limit. */
  failed: boolean;
  /** The one tool call still without a result; null when there are several,
   *  because then nothing here says which one is being asked about. */
  pending: PendingCall | null;
}

interface Entry {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isApiErrorMessage?: boolean;
  message?: { content?: unknown };
}
interface Block { type?: string; id?: string; tool_use_id?: string; text?: string; name?: string; input?: Record<string, unknown> }

const blocks = (e: Entry): Block[] => {
  const c = e.message?.content;
  return Array.isArray(c) ? c as Block[] : typeof c === 'string' ? [{ type: 'text', text: c }] : [];
};

function pendingCall(b: Block): PendingCall | null {
  const target = [b.input?.command, b.input?.file_path, b.input?.url].find((v) => typeof v === 'string' && v.trim());
  return b.name && target ? { tool: b.name, target: (target as string).trim() } : null;
}

/**
 * "Bash: git push", only when the dialog on screen shows that very command.
 * The prompt may belong to a subagent, and a card must never name one command
 * while its Yes button approves another.
 */
export function describePending(call: PendingCall | null | undefined, pane: string): string | null {
  if (!call) return null;
  const lines = call.target.split('\n');
  const first = lines[0].trim();
  // Only the dialog counts: from its top rule (first column; the command's own
  // text is indented) to the question above option 1.
  const raw = pane.split('\n');
  const rows = raw.map((l) => l.replace(/^[\s│┃▎▏]+|[\s│┃]+$/g, ''));
  let end = rows.length - 1;
  while (end >= 0 && !/^do you want to /i.test(rows[end])) end--;
  let top = end;
  while (top >= 0 && !/^[╭─]─{10,}/.test(raw[top])) top--;
  if (top < 0) return null;
  // Under the title: perhaps a description, then the command, then Claude's own
  // notice. The last block before the notice has to be the command, all of it,
  // wrapped or not; any further block means the dialog holds something else.
  const squash = (t: string) => t.replace(/\s+/g, '');
  const blocks = rows.slice(top + 2, end).map((l) => (/^[╌┄]*$/.test(l) ? '\0' : squash(l))).join('').split('\0')
    .filter((t) => t && !/^(⚠\S*)?ClaudeCode(can't|willautomatically)/.test(t));
  if (blocks.length > 2 || blocks[blocks.length - 1] !== squash(call.target)) return null;
  const cut = first.length > 140;
  const more = lines.length > 1 ? ` … (${lines.length} lines)` : '';
  return `${call.tool}: ${cut ? `${first.slice(0, 140)}…` : first}${more}`;
}

/** The end of a conversation, from transcript lines (oldest first). */
export function parseLastTurn(lines: readonly string[]): LastTurn {
  const none: LastTurn = { text: null, failed: false, pending: null };
  const answered = new Set<string>();
  const open: Block[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: Entry;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.isSidechain || e.isMeta) continue;
    if (e.type === 'user') {
      const results = blocks(e).filter((b) => b.type === 'tool_result');
      // Anything else from the user after the agent spoke: the ball is not
      // with them, and no older call is still open.
      if (results.length === 0) break;
      for (const r of results) if (r.tool_use_id) answered.add(r.tool_use_id);
      continue;
    }
    if (e.type !== 'assistant') continue;
    const bs = blocks(e);
    const tools = bs.filter((b) => b.type === 'tool_use');
    if (tools.length === 0 && answered.size === 0 && open.length === 0) {
      const text = bs.filter((b) => b.type === 'text' && b.text?.trim()).map((b) => b.text).join('\n');
      if (text) return { text, failed: e.isApiErrorMessage === true, pending: null };
      continue;
    }
    open.push(...tools.filter((t) => !t.id || !answered.has(t.id)));
  }
  return open.length === 1 ? { ...none, pending: pendingCall(open[0]) } : none;
}

/** Reads transcripts' ends, again only when a file changed. */
export class TranscriptReader {
  private paths = new Map<string, string>();
  private cache = new Map<string, { stamp: string; turn: LastTurn }>();

  constructor(private dir = CLAUDE_DIR) {}

  async lastTurn(sessionId: string): Promise<LastTurn | null> {
    try {
      const file = await this.find(sessionId);
      if (!file) return null;
      const st = await fs.promises.stat(file);
      const stamp = `${st.size}:${st.mtimeMs}`;
      const hit = this.cache.get(sessionId);
      if (hit?.stamp === stamp) return hit.turn;
      const start = Math.max(0, st.size - TAIL_BYTES);
      const buf = Buffer.alloc(st.size - start);
      const fh = await fs.promises.open(file, 'r');
      try { await fh.read(buf, 0, buf.length, start); } finally { await fh.close(); }
      const lines = buf.toString('utf-8').split('\n');
      if (start > 0) lines.shift(); // cut mid-entry
      const turn = parseLastTurn(lines);
      this.cache.set(sessionId, { stamp, turn });
      return turn;
    } catch {
      this.paths.delete(sessionId);
      return null;
    }
  }

  /** Forget conversations that are no longer running. */
  prune(live: ReadonlySet<string>): void {
    for (const id of [...this.cache.keys()]) if (!live.has(id)) this.cache.delete(id);
    for (const id of [...this.paths.keys()]) if (!live.has(id)) this.paths.delete(id);
  }

  private async find(sessionId: string): Promise<string | null> {
    const known = this.paths.get(sessionId);
    if (known) return known;
    const root = path.join(this.dir, 'projects');
    for (const d of await fs.promises.readdir(root)) {
      const p = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) { this.paths.set(sessionId, p); return p; }
    }
    return null;
  }
}

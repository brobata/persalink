/**
 * @file attention.ts
 * @description Heuristic classifier that turns a tmux pane's visible content
 *   into a coarse attention state: working / idle / waiting / error. Drives the
 *   session-list badges and the agent notifications. Tuned for the Claude Code
 *   TUI with generic shell fallbacks, and used only when Claude Code does not
 *   report its own state (claudeStatus.ts): shells, other tools; intentionally
 *   conservative on `error` to avoid false-positive notifications.
 */

export type Attention = 'working' | 'idle' | 'waiting' | 'error';

/** The last visible line with words in it: TUI borders and blanks skipped. */
export function contentLine(pane: string): string {
  const line = pane.split('\n').reverse().map((l) => l.trim()).find((l) => /[a-zA-Z0-9]/.test(l));
  return (line ?? '').slice(0, 120);
}

/**
 * What a numbered prompt asks, in its own words. A question form gives its
 * question. A permission prompt always asks the same thing, so it gives the
 * dialog above the question: the command or file it is about. The dialog
 * starts under a rule at the first column (its own text is indented).
 */
export function promptText(pane: string): string | null {
  const raw = pane.split('\n');
  const rows = raw.map((l) => l.replace(/[│┃▎▏╭╮╰╯]+/g, ' ').trim());
  const worded = (l: string) => /[^\s─╌┄-]/.test(l);
  let q = rows.length - 1;
  while (q >= 0 && !/^[❯›>]?\s*1\.\s/.test(rows[q])) q--;
  if (q < 0) return null;
  const form = /enter to select/i.test(rows.slice(q).join(' '));
  for (q--; q >= 0 && !worded(rows[q]);) q--;
  if (q < 0) return null;
  let top = q;
  while (top >= 0 && !/^[╭─]─{10,}/.test(raw[top])) top--;
  const body = form || top < 0 ? '' : rows.slice(top + 1, q).filter(worded).join(' ')
    // Its countdown ticks every second; the list should not.
    .replace(/(automatically block this request in) \d+:\d\d/, '$1 a moment');
  const text = body || rows[q];
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/**
 * Classify the visible pane text. `idleSeconds` is tmux's time-since-last-
 * activity, used to disambiguate a still-streaming pane from a settled prompt.
 */
export function classifyPane(raw: string, idleSeconds: number): Attention {
  const lines = raw.split('\n').map((l) => l.replace(/\s+$/, ''));
  const text = lines.slice(-30).join('\n');
  const lower = text.toLowerCase();

  // WAITING — blocked on the user's choice. Checked first: a paused Claude that
  // needs approval isn't "working". Matches Claude's permission dialog
  // (numbered Yes/No options, "Do you want to proceed/allow…") and common shell
  // confirmation prompts, plus Claude's multiple-choice question form.
  if (
    /\bdo you want to (proceed|continue|create|run|make|allow|trust|overwrite)\b/i.test(text) ||
    (/❯\s*1\.\s/.test(text) && /\b(yes|no|allow|proceed)\b/i.test(lower)) ||
    (/\b1\.\s*yes\b/i.test(lower) && /(\b2\.\s*no|don'?t)\b/i.test(lower)) ||
    /\[y\/n\]|\(y\/n\)|\[yes\/no\]|\(yes\/no\)/i.test(lower) ||
    /press (enter|any key) to (continue|proceed)/i.test(lower) ||
    // Claude's question form (AskUserQuestion) footer.
    /enter to (select|confirm)\b.*\besc to cancel/i.test(lower)
  ) {
    return 'waiting';
  }

  // WORKING — Claude prints "esc to interrupt" only while generating; braille
  // spinners and a pane that's actively streaming (very recent activity, not
  // sitting at a prompt) also count.
  if (
    /esc to interrupt/i.test(lower) ||
    /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]/.test(text) ||
    (idleSeconds < 2 && !/[$%#❯]\s*$/.test(text))
  ) {
    return 'working';
  }

  // ERROR — conservative: a clear failure marker anchored at the start of a
  // line near the bottom, while otherwise settled. Avoids matching inline
  // mentions of "error" in normal prose/output.
  if (
    /(^|\n)\s*(error:|fatal:|traceback \(most recent call last\)|.+: command not found|panic:|unhandled (exception|rejection)|segmentation fault)/i.test(text) &&
    !/\b0 errors?\b/i.test(lower)
  ) {
    return 'error';
  }

  return 'idle';
}

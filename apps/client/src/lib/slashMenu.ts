/**
 * @file Claude Code slash-menu taps
 * @description Typing "/" in Claude Code lists matching commands next to the
 *   prompt, one highlighted (❯). The list has no mouse support, so a tap on a
 *   row becomes keys: arrow from the highlighted row to the tapped one, then
 *   Tab to fill it into the prompt (Enter is left to the user, so commands
 *   that take arguments still get them). Pure: reads screen lines only.
 */

// "  ❯ /copy    Copy the last…" (highlighted) or "    /color   Set the…".
const ITEM = /^ {2}(❯[ \u00a0]| {2})\/\S/;
// A wrapped description: deeply indented, never a slash command itself.
const CONT = /^ {6,}[^\s/]/;
// Claude Code's own input line while a slash command is being typed. It
// draws a no-break space after the ❯.
const PROMPT = /^❯[ \u00a0]\/\S*/;

/**
 * Arrow presses (negative = up) that move the highlight onto the command at
 * `row`, or null when that row is not part of a slash menu next to a "❯ /"
 * prompt. `lines` are the visible screen rows, top to bottom.
 */
export function slashMenuSteps(lines: readonly string[], row: number): number | null {
  const kind = (i: number) => {
    const l = lines[i];
    if (l === undefined) return null;
    if (ITEM.test(l)) return 'item';
    if (CONT.test(l)) return 'cont';
    return null;
  };
  if (!kind(row)) return null;
  // The command a tap on a wrapped description belongs to.
  let at = row;
  while (kind(at) === 'cont') at--;
  if (kind(at) !== 'item') return null;
  // The whole menu block around it.
  let top = at;
  while (kind(top - 1)) top--;
  let bottom = row;
  while (kind(bottom + 1)) bottom++;
  if (kind(top) !== 'item') return null;
  // Only Claude Code's menu: a "❯ /…" prompt within a few rows of the block
  // (the menu sits above or below it, a ─ rule in between).
  const near = (i: number) => i >= 0 && i < lines.length && PROMPT.test(lines[i]);
  let promptNear = false;
  for (let d = 1; d <= 3; d++) if (near(top - d) || near(bottom + d)) promptNear = true;
  if (!promptNear) return null;
  let index = 0;
  let tapped = -1;
  let current = -1;
  for (let i = top; i <= bottom; i++) {
    if (kind(i) !== 'item') continue;
    if (i === at) tapped = index;
    if (lines[i].startsWith('  ❯')) current = index;
    index++;
  }
  if (tapped < 0 || current < 0) return null;
  return tapped - current;
}

/** The keys for a tap: arrows onto the command, then Tab to fill it in. */
export function slashMenuKeys(steps: number): string {
  return (steps < 0 ? '\x1b[A' : '\x1b[B').repeat(Math.abs(steps)) + '\t';
}

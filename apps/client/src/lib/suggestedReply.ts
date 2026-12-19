/**
 * @file Suggested reply
 * @description Claude Code drafts your likely next message as dim text in its
 *   empty prompt, and Right arrow accepts it. A phone often has no arrow key
 *   on screen, so this reads the draft off the terminal and the caller offers
 *   it as a button. Dim is the only thing that tells a draft from typed words
 *   (the first letter sits under the block cursor, which is not dim). No DOM.
 */

interface CellLike { getChars(): string; getWidth(): number; isDim(): number }
interface LineLike { length: number; getCell(x: number): CellLike | undefined; translateToString(trimRight?: boolean): string }
export interface StyledBufferLike {
  rows: number;
  buffer: { active: { length: number; baseY: number; getLine(i: number): LineLike | undefined } };
}

/** The key that accepts the draft into the prompt. */
export const ACCEPT_KEY = '\x1b[C';

/** Dim prompt text that is a hint, not a reply to send. */
const HINT = /^(Try "|Press |Message @|Type )/;

/** The draft in Claude's prompt right now, or null. */
export function suggestedReply(term: StyledBufferLike): string | null {
  const b = term.buffer.active;
  const bottom = Math.min(b.length, b.baseY + term.rows) - 1;
  // The prompt box is the last thing drawn: a rule, the prompt, a rule and a
  // few hint rows. In a fresh session blank rows follow it, so only written
  // rows count.
  let row = bottom;
  for (let written = 0; row >= 1; row--) {
    const text = b.getLine(row)?.translateToString(true) ?? '';
    if (/^❯([\s\u00a0]|$)/.test(text)) break;
    if (text.trim() && ++written > 14) return null;
  }
  if (row < 1) return null;
  if (!/^─{3}/.test(b.getLine(row - 1)?.translateToString(true) ?? '')) return null;

  const parts: string[] = [];
  let dim = 0;
  let first = true;
  for (let y = row; y <= bottom; y++) {
    const line = b.getLine(y);
    if (!line) return null;
    if (/^─{3}/.test(line.translateToString(true))) {
      const text = parts.join(' ').replace(/[\s\u00a0]+/g, ' ').trim();
      return dim > 0 && text && !HINT.test(text) ? text : null;
    }
    let s = '';
    for (let x = y === row ? 1 : 0; x < line.length; x++) {
      const c = line.getCell(x);
      if (!c || c.getWidth() === 0) continue;
      const ch = c.getChars() || ' ';
      s += ch;
      if (!ch.trim()) continue;
      if (c.isDim()) dim++;
      else if (!first) return null; // typed words
      first = false;
    }
    parts.push(s.trim());
  }
  return null;
}

/**
 * @file finalMessage.ts
 * @description Reads what an agent last said: the sentence that asks the user
 *   for something, if there is one, or else its headline. Pure text rules, so
 *   a finished agent that wants a "go" can be told apart from one that is
 *   simply done. Tuned to miss an offer rather than flag a plain report: a
 *   list where everything claims to need you is no use.
 */

const MAX_LINE = 160;
/** Only the end of a message is searched: that is where an ask is put. */
const TAIL_CHARS = 900;

const clip = (s: string) => (s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1).trimEnd()}…` : s);

/** Markdown to plain text, code blocks and tables dropped, one item per line. */
function plainLines(text: string): string[] {
  return text
    .replace(/```[\s\S]*?(```|$)/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*\|/.test(l) && !/^\s*([-*_]\s*){3,}$/.test(l))
    .map((l) => l
      .replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,2}[.)]\s+)+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .replace(/(^|\s)[*_](\S[^*_]*)[*_](?=\W|$)/g, '$1$2')
      .trim())
    .filter(Boolean);
}

function sentences(line: string): string[] {
  return line.split(/(?<=[.!?]["”')]?)\s+(?=["“'(]?[A-Z0-9])/).map((s) => s.trim()).filter(Boolean);
}

/** The agent says outright that there is nothing to do. */
const NOTHING = /\b(nothing (\w+ ){0,2}(needs|is waiting on|for) you\b|nothing needs doing|no action (is )?needed|nothing (is )?(left|needed) (for|from) you)/i;

const ASKS: readonly RegExp[] = [
  // "Say "go" and I'll start", "Tell me which one", "Once it's in, send me the file"
  // (the verb needs its object: "Reply emails now work" is a report)
  /^(?:(?:or|then|and|just|please|(?:once|when|after) [^,]+,)\s+)*(?:(?:tell|send|paste|give) me\b|say (?:["“'‘]|(?:go|yes|no|when|if|so|which|the word)\b)|reply (?:["“'‘]|(?:with|yes|no|go|here)\b)|confirm (?:that|the|what|which|whether|it|you|how|if)\b|approve (?:it|the|them|this|these|both|each|all|#|PR)(?!\w))/i,
  /\b(?:and|then) (?:tell|send|paste|give) me\b/i,
  /\b(say|reply with|reply) ["“'](go|yes|ok|do it)/i,
  /\b(should I|want me to|do you want|would you like me to)\b.*\?/i,
  /\b(waiting (on|for) (you|your)\b|still need your\b|(?<!anything that )needs? your (ok|okay|go|approval|answer|decision|sign-off|login)\b|like your call\b|(is|it's|that's) your call\b|^your (part|turn|asks?|move)\b\s*[:,(.])/i,
];
/** Offers and closers that only sound like asks. */
const SOFT = /\b(let me know if|tell me if (anything|something|you)|if you (ever|later) |what would you like to (do|work on)|something (else )?you want to work on|anything else)/i;

/** The sentence that asks the user for something, or null. */
export function findAsk(text: string): string | null {
  const lines = plainLines(text);
  const all: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0 && size < TAIL_CHARS; i--) {
    size += lines[i].length;
    all.unshift(...sentences(lines[i]));
  }
  if (all.length === 0) return null;
  if (all.slice(-3).some((s) => NOTHING.test(s))) return null;
  // A question closing the message (a short note may follow it).
  for (let i = all.length - 1; i >= Math.max(0, all.length - 2); i--) {
    if (!/\?["”')]*$/.test(all[i]) || SOFT.test(all[i])) continue;
    // Followed by its own answer ("Why did it fail? The token expired.")
    // unless it is put to someone.
    if (i === all.length - 1 || /\b(you|your|I|me|we)\b/i.test(all[i])) return clip(withContext(all, i));
  }
  for (let i = all.length - 1; i >= 0; i--) {
    if (!SOFT.test(all[i]) && ASKS.some((r) => r.test(all[i]))) return clip(withContext(all, i));
  }
  return null;
}

/** "Waiting on you:" needs what follows it; "Which ones?" what came before. */
function withContext(all: readonly string[], i: number): string {
  if (all[i].endsWith(':') && all[i + 1]) return `${all[i]} ${all[i + 1]}`;
  if (all[i].length < 20 && all[i].endsWith('?') && i > 0) return `${all[i - 1]} ${all[i]}`;
  return all[i];
}

/** The first sentence of a message: what happened. */
export function headline(text: string): string {
  const first = plainLines(text)[0];
  return first ? clip(sentences(first)[0] ?? first) : '';
}

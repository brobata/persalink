/**
 * @file Soft-keyboard commits and swipe-typing auto-space
 * @description Two fixes for phone keyboards typing into xterm's hidden
 * textarea, which we empty after every keystroke.
 *
 * 1. Auto-space. Glide (swipe) keyboards add the space between words by
 *    reading the text before the cursor. They see an empty field, so the
 *    space never comes. The spacer remembers the tail of what was sent and
 *    puts the space back.
 * 2. Lost letters. xterm reads the textarea one timer after keydown 229; when
 *    the keyboard's text lands after that timer, nothing sends it.
 *    `listenForCommits` hands it over the moment it lands.
 *
 * Gboard commits a swiped word in one of two ways, depending on version: as a
 * composition, or (traced on Gboard 15.1 + Chrome 133) as a bare
 * `insertText` with no composition events at all. Both count as a commit.
 */

/** The word must be sent within this window of the keyboard committing it. */
const COMMIT_WINDOW_MS = 400;

/** A swiped word: Latin letters/apostrophes only, 2+ chars (a tapped key
 * commits one letter). Intentionally excludes CJK: those IMEs commit words
 * too, and must never get spaces injected. */
const SWIPED_WORD = /^[\p{Script=Latin}'’]{2,}$/u;

/** Text after which a swipe keyboard would auto-space. */
const WANTS_SPACE_AFTER = /[\p{Script=Latin}\p{Nd}.,!?;)"'’”]$/u;

/** Mouse reports (touch scrolling) and paste markers do not move the cursor. */
// eslint-disable-next-line no-control-regex
const CURSOR_NEUTRAL = /\x1b\[<[\d;]+[Mm]|\x1b\[20[01]~/g;

/** Enough to backspace through a word or two and still know what is left. */
const TAIL_CHARS = 64;

export interface SwipeAutoSpacer {
  /** The keyboard just committed text (compositionend or insertText). */
  noteCommit(): void;
  /** Run every typed chunk through this; returns the chunk to send. */
  process(chunk: string): string;
  /** Report everything sent to the session, by any route (typing, key row,
   * Send, dictation), so the spacer knows what sits before the cursor. */
  noteSent(data: string): void;
  /** Forget everything: another session is attached. */
  reset(): void;
}

export function createSwipeAutoSpacer(now: () => number = () => performance.now()): SwipeAutoSpacer {
  let tail = '';
  let committedAt = -Infinity;
  return {
    noteCommit() {
      committedAt = now();
    },
    process(chunk) {
      const swiped = now() - committedAt < COMMIT_WINDOW_MS && SWIPED_WORD.test(chunk);
      return swiped && WANTS_SPACE_AFTER.test(tail) ? ` ${chunk}` : chunk;
    },
    noteSent(data) {
      for (const ch of data.replace(CURSOR_NEUTRAL, '')) {
        if (ch === '\x7f') tail = tail.slice(0, -1);
        // Enter, arrows, Tab, Ctrl keys: what precedes the cursor is unknown.
        else if (ch < ' ') tail = '';
        else tail += ch;
      }
      // An escape sequence's printable rest ("[A") is not typed text.
      if (data.replace(CURSOR_NEUTRAL, '').includes('\x1b')) tail = '';
      tail = tail.slice(-TAIL_CHARS);
    },
    reset() {
      tail = '';
      committedAt = -Infinity;
    },
  };
}

/** keyCode Android and desktop IMEs put on a keydown that only says "text is coming". */
const IME_KEYCODE = 229;

/**
 * Watch xterm's textarea for text the soft keyboard commits without a
 * composition. `onCommit` runs before the text lands (`fresh`: the field was
 * empty, so nothing is accumulated in it); `deliver` gets the text xterm has
 * not sent itself. Returns the cleanup.
 *
 * Only a keydown 229 makes a commit ours. After a real key xterm has already
 * sent the character (capitals and space go out on keypress, and the browser
 * still inserts them), so what lands is dropped, never sent again.
 */
export function listenForCommits(
  textarea: HTMLTextAreaElement,
  { onCommit, deliver }: { onCommit: (fresh: boolean) => void; deliver: (text: string) => void },
): () => void {
  let fromIme = false;
  const isText = (e: Event) => (e as InputEvent).inputType === 'insertText' && !(e as InputEvent).isComposing;
  const keydown = (e: KeyboardEvent) => { fromIme = e.keyCode === IME_KEYCODE; };
  const before = (e: Event) => { if (fromIme && isText(e)) onCommit(textarea.value === ''); };
  const after = (e: Event) => {
    if (!isText(e) || !textarea.value) return;
    if (fromIme) deliver(textarea.value);
    else textarea.value = '';
  };
  // Capture: xterm stops a keydown it handles from reaching bubble listeners.
  textarea.addEventListener('keydown', keydown, true);
  textarea.addEventListener('beforeinput', before);
  textarea.addEventListener('input', after);
  return () => {
    textarea.removeEventListener('keydown', keydown, true);
    textarea.removeEventListener('beforeinput', before);
    textarea.removeEventListener('input', after);
  };
}

/**
 * How much of the screen a soft keyboard covers, measured from the visual viewport against
 * the tallest it has been at this width.
 *
 * Tracked from app load (module scope), not from when a screen mounts: a screen that mounts
 * with Gboard already up would otherwise take the keyboard-open height as "full" and read
 * zero cover. After a rotation the full height is unknown until the viewport grows (the
 * keyboard closes); until then `known` is false and callers must not draw conclusions.
 */
const state = { width: 0, full: 0, known: false };
/** Full heights already measured with the keyboard down, per width: rotating back is known. */
const knownFull = new Map<number, number>();

function update(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  if (window.innerWidth !== state.width) {
    const first = state.width === 0;
    if (state.known) knownFull.set(state.width, state.full);
    state.width = window.innerWidth;
    const seen = knownFull.get(state.width);
    if (seen !== undefined) {
      state.full = Math.max(seen, vv.height);
      state.known = true;
      return;
    }
    // A width never measured: whether the keyboard is up right now can't be told, so the
    // new full height is only trusted once the viewport grows.
    state.full = vv.height;
    state.known = first; // app load: the keyboard is down before anything is focused
    return;
  }
  if (vv.height > state.full) {
    if (vv.height - state.full > 120) state.known = true; // a keyboard just closed
    state.full = vv.height;
  }
}

if (typeof window !== 'undefined' && window.visualViewport) {
  update();
  window.visualViewport.addEventListener('resize', update);
}

/** Share of the full height a soft keyboard covers now (0–1), or null while unknown. */
export function softKeyboardCover(): number | null {
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  if (!vv) return null;
  update();
  if (!state.known || state.full <= 0) return null;
  return Math.max(0, (state.full - vv.height) / state.full);
}

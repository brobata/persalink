/**
 * @file Swipe auto-space tests
 * @description lib/swipeAutoSpace: which keyboard commits get the space back.
 *   Chunks follow a Gboard 15.1 trace (bare insertText, no composition).
 *   Run with `npm test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSwipeAutoSpacer, listenForCommits } from '../src/lib/swipeAutoSpace.ts';

function session() {
  let t = 0;
  let out = '';
  const spacer = createSwipeAutoSpacer(() => t);
  const send = (data: string) => { out += data; spacer.noteSent(data); };
  return {
    spacer,
    send,
    /** The keyboard commits `text` (a swiped word or a tapped key). */
    commit: (text: string) => { t += 1000; spacer.noteCommit(); send(spacer.process(text)); },
    later: (text: string) => { t += 1000; send(spacer.process(text)); },
    out: () => out,
  };
}

test('swiped words are spaced, and a space the keyboard adds is not doubled', () => {
  const s = session();
  for (const w of ['this', ' is', 'the', 'example']) s.commit(w);
  assert.equal(s.out(), 'this is the example');
});

test('tapped letters are never spaced; a swipe after them is', () => {
  const s = session();
  for (const w of ['h', 'i', '.', 'then', ' ', 'go']) s.commit(w);
  assert.equal(s.out(), 'hi. then go');
});

test('no space after Enter, a path or flag, or keys that move the cursor', () => {
  for (const before of ['\r', '/', '-', '\t', '\x1b[D', '\x03']) {
    const s = session();
    s.commit('word');
    s.send(before);
    s.commit('next');
    assert.equal(s.out(), `word${before}next`);
  }
});

test('backspace uncovers what is left before the cursor', () => {
  const s = session();
  s.commit('the');
  s.send('\x7f');
  s.commit('word');
  assert.equal(s.out(), 'the\x7f word');
  const t = session();
  t.commit('ab');
  t.send('\x7f\x7f');
  t.commit('word');
  assert.equal(t.out(), 'ab\x7f\x7fword');
});

test('dictated text and touch scrolling count as context', () => {
  const s = session();
  s.send('dictated words');
  s.send('\x1b[<65;1;1M\x1b[<65;1;1M');
  s.commit('then');
  assert.ok(s.out().endsWith('M then'));
});

test('text that is not a keyboard commit, and CJK, are left alone', () => {
  const s = session();
  s.commit('word');
  s.later('pasted');
  s.commit('漢字');
  assert.equal(s.out(), 'wordpasted漢字');
});

test('another session starts clean', () => {
  const s = session();
  s.commit('word');
  s.spacer.reset();
  s.commit('next');
  assert.equal(s.out(), 'wordnext');
});

/** A textarea stand-in: key() presses, then the browser inserts the text. */
function field(dead = () => false) {
  const el = Object.assign(new EventTarget(), { value: '', setSelectionRange() {} });
  const sent: string[] = [];
  const stop = listenForCommits(el as unknown as HTMLElement, el as unknown as HTMLTextAreaElement, {
    onCommit: () => {},
    onDeadKey: dead,
    deliver: (text) => { sent.push(text); el.value = ''; },
  });
  const key = (keyCode: number, data: string) => {
    el.dispatchEvent(Object.assign(new Event('keydown'), { keyCode }));
    const ev = (type: string) => Object.assign(new Event(type), { inputType: 'insertText', data, isComposing: false });
    el.dispatchEvent(ev('beforeinput'));
    el.value += data;
    el.dispatchEvent(ev('input'));
    el.dispatchEvent(Object.assign(new Event('keyup'), { keyCode }));
  };
  /** A press that changes nothing in the field. */
  const bare = (keyCode: number) => {
    for (const t of ['keydown', 'keyup']) el.dispatchEvent(Object.assign(new Event(t), { keyCode }));
  };
  return { el, sent, stop, key, bare };
}

test('soft-keyboard text is handed over once, as it lands', () => {
  const f = field();
  f.key(229, 'a');
  f.key(229, 'b');
  f.key(229, 'word');
  assert.deepEqual(f.sent, ['a', 'b', 'word']);
});

test('a real key, which xterm sends itself, is never sent again', () => {
  const f = field();
  f.key(72, 'H');
  f.key(32, ' ');
  assert.deepEqual(f.sent, []);
  f.key(229, 'word');
  assert.deepEqual(f.sent, ['word']);
});

test('cleanup stops listening', () => {
  const f = field();
  f.stop();
  f.key(229, 'a');
  assert.deepEqual(f.sent, []);
});

test('only the swiped word just sent can be erased, not its space', () => {
  const s = session();
  s.commit('this');
  s.commit('then');
  assert.equal(s.spacer.eraseWord(), '\x7f'.repeat(4));
  s.send(s.spacer.eraseWord());
  assert.equal(s.spacer.eraseWord(), '', 'one press erases once');
  s.commit('next');
  assert.ok(s.out().endsWith('\x7fnext'), 'the space is still there');
  s.commit(' is');
  assert.equal(s.spacer.eraseWord().length, 2);
  s.commit('word');
  s.spacer.forgetWord();
  assert.equal(s.spacer.eraseWord(), '');
  for (const other of ['a', '\r', 'dictated words']) {
    s.commit('word');
    s.send(other);
    assert.equal(s.spacer.eraseWord(), '');
  }
});

test('a dead 229 press wakes the keyboard, and the next key finds a clean field', async () => {
  let presses = 0;
  const f = field(() => { presses += 1; return true; });
  f.key(229, 'word');
  f.bare(8);
  assert.equal(presses, 0);
  for (const type of ['compositionupdate', 'compositionend']) {
    f.el.dispatchEvent(Object.assign(new Event('keydown'), { keyCode: 229 }));
    f.el.dispatchEvent(new Event(type));
    f.el.dispatchEvent(Object.assign(new Event('keyup'), { keyCode: 229 }));
  }
  f.el.dispatchEvent(Object.assign(new Event('keydown'), { keyCode: 229, code: 'ShiftLeft' }));
  f.el.dispatchEvent(Object.assign(new Event('keyup'), { keyCode: 229, code: 'ShiftLeft' }));
  assert.equal(presses, 0, 'a finished composition or a physical key is not a backspace');
  f.bare(229);
  assert.equal(presses, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.el.value, ' ');
  f.key(229, 'next');
  assert.deepEqual(f.sent, ['word', 'next']);
  f.bare(229);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(f.el.value, '');
});

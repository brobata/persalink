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
function field() {
  const el = Object.assign(new EventTarget(), { value: '' });
  const sent: string[] = [];
  const stop = listenForCommits(el as unknown as HTMLTextAreaElement, {
    onCommit: () => {},
    deliver: (text) => { sent.push(text); el.value = ''; },
  });
  const key = (keyCode: number, data: string) => {
    el.dispatchEvent(Object.assign(new Event('keydown'), { keyCode }));
    const ev = (type: string) => Object.assign(new Event(type), { inputType: 'insertText', data, isComposing: false });
    el.dispatchEvent(ev('beforeinput'));
    el.value += data;
    el.dispatchEvent(ev('input'));
  };
  return { el, sent, stop, key };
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

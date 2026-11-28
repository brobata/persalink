/**
 * @file Slash-menu tap tests
 * @description lib/slashMenu: which arrow presses a tap on Claude Code's
 *   slash-command list turns into. Screens are real captures from a 46-column
 *   pane. Run with `npm test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slashMenuKeys, slashMenuSteps } from '../src/lib/slashMenu.ts';

const RULE = '─'.repeat(46);
const SCREEN = [
  'some earlier output',
  '',
  '  ❯ /copy                 Copy the last response to',
  '                          clipboard (/copy 2 for the …',
  '    /color                Set the prompt bar color for',
  '                          this session',
  '    /config               Open settings',
  RULE,
  '❯ /co',
  RULE,
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
];

test('a tap on a command counts arrows from the highlighted one', () => {
  assert.equal(slashMenuSteps(SCREEN, 2), 0);
  assert.equal(slashMenuSteps(SCREEN, 4), 1);
  assert.equal(slashMenuSteps(SCREEN, 6), 2);
});

test('a tap on a wrapped description picks its command', () => {
  assert.equal(slashMenuSteps(SCREEN, 3), 0);
  assert.equal(slashMenuSteps(SCREEN, 5), 1);
});

test('the highlight can sit below the tapped command', () => {
  const s = [...SCREEN];
  s[2] = '    /copy                 Copy the last response to';
  s[6] = '  ❯ /config               Open settings';
  assert.equal(slashMenuSteps(s, 2), -2);
});

test('rows outside the menu, and look-alikes with no "❯ /" prompt, are not picks', () => {
  assert.equal(slashMenuSteps(SCREEN, 0), null);
  assert.equal(slashMenuSteps(SCREEN, 8), null);
  assert.equal(slashMenuSteps(SCREEN, 10), null);
  const noPrompt = SCREEN.map((l) => (l === '❯ /co' ? '❯ hello' : l));
  assert.equal(slashMenuSteps(noPrompt, 4), null);
});

test('the prompt as Claude Code draws it, with a no-break space', () => {
  const s = SCREEN.map((l) => (l === '❯ /co' ? '❯\u00a0/co' : l));
  assert.equal(slashMenuSteps(s, 6), 2);
});

test('keys: arrows then Tab', () => {
  assert.equal(slashMenuKeys(0), '\t');
  assert.equal(slashMenuKeys(2), '\x1b[B\x1b[B\t');
  assert.equal(slashMenuKeys(-1), '\x1b[A\t');
});

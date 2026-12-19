/**
 * @file Inline answer tests
 * @description The pure rules behind answering from Home (lib/inlineAnswer):
 *   only PersaLink session names and digit keys ever reach a command, the
 *   session is matched exactly, the prompt is read from captured pane text,
 *   and a key is typed only while the same question is still on screen.
 *   Also the answered book (lib/answered): an agent answered from Home
 *   reads as moving on until the server's own snapshot of it changes.
 *   Run with `npm test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureCommand, confirmOption, isAnswerableSession, peekKey, promptFromCapture, samePrompt, sendKeyCommand,
} from '../src/lib/inlineAnswer.ts';
import { createAnsweredBook, ANSWERED_HOLD_MS } from '../src/lib/answered.ts';
import type { SessionInfo } from '@persalink/shared/protocol';

const SCREEN = [
  '● Bash(npm run migrate -- --prod)',
  '',
  '╭──────────────────────────────────────────╮',
  '│ npm run migrate -- --prod                │',
  '│ Do you want to proceed?                  │',
  '│ ❯ 1. Yes                                 │',
  "│   2. Yes, and don't ask again for npm    │",
  '│   3. No, and tell Claude what to do differently (esc) │',
  '╰──────────────────────────────────────────╯',
  '',
  '',
].join('\n');

test('commands: only pl- session names, matched exactly', () => {
  assert.equal(captureCommand('pl-ops-suite-2'), "tmux capture-pane -p -J -t '=pl-ops-suite-2:' -S -40");
  assert.equal(sendKeyCommand('pl-ops', '2'), "tmux send-keys -t '=pl-ops:' -l '2'");
  for (const bad of ['ops', "pl-x'; rm -rf ~", 'pl-a b', 'pl-$(id)', 'pl-', '']) {
    assert.equal(isAnswerableSession(bad), false, bad);
    assert.equal(captureCommand(bad), null, bad);
    assert.equal(sendKeyCommand(bad, '1'), null, bad);
  }
});

test('commands: only a digit or two is ever typed', () => {
  for (const bad of ['', 'y', '1\n', '123', '\x1b', "1'"]) {
    assert.equal(sendKeyCommand('pl-ops', bad), null, JSON.stringify(bad));
  }
});

test('capture: reads the prompt at the bottom, frames and trailing blanks ignored', () => {
  const p = promptFromCapture(SCREEN);
  assert.ok(p);
  assert.equal(p.question, 'Do you want to proceed?');
  assert.deepEqual(p.options.map((o) => o.key), ['1', '2', '3']);
  assert.equal(p.options[2].label, 'No, and tell Claude what to do differently');
  assert.equal(promptFromCapture('$ ls\nREADME.md\n$ '), null);
});

test('confirm: types only while the same question is on screen', () => {
  const asked = promptFromCapture(SCREEN)!;
  const yes = asked.options[0];
  assert.equal(confirmOption(asked, promptFromCapture(SCREEN), yes)?.key, '1');
  // Claude moved on: nothing to confirm.
  assert.equal(confirmOption(asked, null, yes), null);
  // A different question with the same keys must not get the old answer.
  const other = promptFromCapture(SCREEN.replace('Do you want to proceed?', 'Delete the prod table?'));
  assert.equal(samePrompt(asked, other), false);
  assert.equal(confirmOption(asked, other, yes), null);
});

test('confirm: the same question about another command is not the same question', () => {
  const dialog = (cmd: string, left = '1:16') => [
    'earlier talk', '─'.repeat(40), ' Bash command', ` │ ${cmd}`, '╌'.repeat(40),
    ` ⚠ Claude Code will automatically block this request in ${left}, to avoid`, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' esc to cancel',
  ].join('\n');
  const asked = promptFromCapture(dialog('ls'))!;
  assert.match(asked.body!, /^Bash command\nls\n/);
  assert.equal(confirmOption(asked, promptFromCapture(dialog('rm -rf build')), asked.options[0]), null);
  assert.equal(confirmOption(asked, promptFromCapture(dialog('ls', '0:58')), asked.options[0])?.key, '1');
  // A time inside the command is part of the command.
  const at = promptFromCapture(dialog('at 10:30 job'))!;
  assert.equal(confirmOption(at, promptFromCapture(dialog('at 11:45 job')), at.options[0]), null);
  // A rule drawn by the command does not hide what comes before it.
  const sly = promptFromCapture(dialog(`rm -rf build\n ${'─'.repeat(40)}\n Bash command\n ls`))!;
  assert.match(sly.body!, /rm -rf build/);
  // A line in the command that reads like a question hides nothing after it.
  for (const line of ['Review your answers', 'Do you want to proceed?']) {
    const got = promptFromCapture(dialog(`echo\n ${line}\n rm -rf build`));
    assert.ok(got === null || /rm -rf build/.test(got.body!), line);
  }
  // Nothing says what a Yes approves, whatever the wording; a form needs no more.
  const bare = [ '─'.repeat(40), ' Allow this action?', ' ❯ 1. Yes', '   2. No', ''];
  assert.equal(promptFromCapture([...bare, ' esc to cancel'].join('\n')), null);
  assert.equal(promptFromCapture([...bare, ' enter to select · esc to cancel'].join('\n'))?.form, true);
  assert.equal(promptFromCapture([' rm -rf build', ' Allow this command?', ' ❯ 1. Yes', '   2. No'].join('\n')), null);
  // The top of the dialog is off screen: no answer is offered.
  assert.equal(promptFromCapture(dialog('ls').split('\n').slice(2).join('\n')), null);
});

test('peek key: moves with the preview and the activity', () => {
  const a = peekKey({ id: 'pl-a', preview: 'x', activityAt: 1 });
  assert.notEqual(a, peekKey({ id: 'pl-a', preview: 'y', activityAt: 1 }));
  assert.notEqual(a, peekKey({ id: 'pl-a', preview: 'x', activityAt: 2 }));
  assert.equal(a, peekKey({ id: 'pl-a', preview: 'x', activityAt: 1 }));
});

function sess(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name: id, windows: [], createdAt: 0, attached: false, attention: 'waiting', activityAt: 100, preview: '3. No, and tell Claude', ...over };
}

test('answered: patched until the server snapshot changes, then the server wins', () => {
  const book = createAnsweredBook();
  const a = sess('pl-a');
  const b = sess('pl-b');
  book.mark(a, 'Yes', 1_000_000);
  const out = book.apply([a, b], 1_000_500);
  assert.equal(out[0].attention, 'working');
  assert.equal(out[0].preview, 'Answered: Yes');
  assert.equal(out[1], b, 'other sessions untouched');
  // Re-applying an already patched list keeps the patch (the store re-applies after a mark).
  assert.equal(book.apply(out, 1_000_600)[0].attention, 'working');
  // The server saw something new: its word stands, and the entry is gone.
  const fresh = sess('pl-a', { activityAt: 200, preview: 'Do you want to run git push?' });
  assert.equal(book.apply([fresh], 1_000_700)[0], fresh);
  assert.equal(book.apply([sess('pl-a')])[0].attention, 'waiting', 'forgotten after the server caught up');
});

test('answered: an answer that did not land brings the question back', () => {
  const book = createAnsweredBook();
  book.mark(sess('pl-a'), 'Yes', 1_000_000);
  assert.equal(book.apply([sess('pl-a')], 1_000_000 + ANSWERED_HOLD_MS - 1)[0].attention, 'working');
  assert.equal(book.apply([sess('pl-a')], 1_000_000 + ANSWERED_HOLD_MS)[0].attention, 'waiting');
});

test('answered: a session that is gone is forgotten', () => {
  const book = createAnsweredBook();
  book.mark(sess('pl-a'), 'Yes');
  book.apply([]);
  assert.equal(book.apply([sess('pl-a')])[0].attention, 'waiting');
});

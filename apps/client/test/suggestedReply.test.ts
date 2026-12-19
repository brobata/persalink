/** Claude's drafted reply, read from styled terminal cells. `~x~` marks dim. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestedReply } from '../src/lib/suggestedReply.ts';

const COLS = 40;
const RULE = '─'.repeat(COLS);
function term(...rows: string[]) {
  const lines = rows.map((r) => {
    const cells: { ch: string; dim: boolean }[] = [];
    let dim = false;
    for (const ch of r) { if (ch === '~') dim = !dim; else cells.push({ ch, dim }); }
    while (cells.length < COLS) cells.push({ ch: ' ', dim: false });
    return {
      length: COLS,
      getCell: (x: number) => cells[x] && { getChars: () => cells[x].ch, getWidth: () => 1, isDim: () => (cells[x].dim ? 1 : 0) },
      translateToString: (trim?: boolean) => { const s = cells.map((c) => c.ch).join(''); return trim ? s.trimEnd() : s; },
    };
  });
  return { rows: rows.length, buffer: { active: { length: rows.length, baseY: 0, getLine: (i: number) => lines[i] } } };
}

test('reads a draft whose first letter is under the cursor', () => {
  assert.equal(suggestedReply(term('● Done.', RULE, '❯ o~k keep going~', RULE, '  ~bypass permissions on~')), 'ok keep going');
  // A fresh session: the box is near the top, blank rows under it.
  assert.equal(suggestedReply(term('● Hi.', RULE, '❯ o~k~', RULE, ...Array(30).fill(''), '[tmux]')), 'ok');
});

test('reads a draft nobody has the cursor on, and one that wraps', () => {
  assert.equal(suggestedReply(term(RULE, '❯ ~go ahead with the mac updates~', RULE)), 'go ahead with the mac updates');
  assert.equal(suggestedReply(term(RULE, '❯ o~k keep going, ping me~', '  ~when both are live~', RULE)), 'ok keep going, ping me when both are live');
});

test('typed words, an empty prompt and hints are not drafts', () => {
  assert.equal(suggestedReply(term(RULE, '❯ o', RULE)), null);
  assert.equal(suggestedReply(term(RULE, '❯ ok go', RULE)), null);
  assert.equal(suggestedReply(term(RULE, '❯ /mo~del~', RULE)), null);
  assert.equal(suggestedReply(term(RULE, '❯ ', RULE)), null);
  assert.equal(suggestedReply(term(RULE, '❯ T~ry "fix lint errors"~', RULE)), null);
});

test('an earlier message and a question form are not the prompt', () => {
  assert.equal(suggestedReply(term('❯ ~old message~', '● Working', '$ ls')), null);
  assert.equal(suggestedReply(term(RULE, 'Do you want to proceed?', '❯ 1. Yes', '  2. No')), null);
});

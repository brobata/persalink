/**
 * @file Session status tests
 * @description Claude Code's own session files and transcripts, and the rules
 *   that tell "asked you for something" from "just done". Runs against the
 *   compiled server (`npm test` builds first).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const DIST = '../dist/apps/server/src';
const { readClaudeStatuses, parseLastTurn, TranscriptReader } = require(`${DIST}/claudeStatus.js`);
const { findAsk, headline } = require(`${DIST}/finalMessage.js`);
const { classifyPane, promptText } = require(`${DIST}/attention.js`);

const line = (type, content, extra = {}) => JSON.stringify({ type, message: { content }, ...extra });
const say = (text, extra) => line('assistant', [{ type: 'text', text }], extra);

function home(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-claude-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}
const session = (over) => JSON.stringify({ pid: process.pid, sessionId: 'aaaaaaaa-1', tmux: 'pl-a:@1.%1', status: 'idle', statusUpdatedAt: 5_000_000, ...over });

test('reads live statuses by tmux session, the most pressing Claude first', async () => {
  const dir = home({
    'sessions/1.json': session({ status: 'idle' }),
    'sessions/2.json': session({ status: 'waiting', sessionId: 'bbbbbbbb-2' }),
    'sessions/3.json': session({ tmux: 'pl-dead:@2.%2', pid: 2 ** 22 + 1 }),
    'sessions/4.json': session({ tmux: 'pl-new:@3.%3', status: 'something-new' }),
    'sessions/5.json': '{"half',
    'sessions/6.json': session({ tmux: undefined }),
  });
  const got = await readClaudeStatuses(dir);
  assert.deepEqual([...got], [['pl-a', { sessionId: 'bbbbbbbb-2', state: 'waiting', since: 5000, startedAt: 0 }]]);
  assert.equal((await readClaudeStatuses(path.join(dir, 'missing'))).size, 0);
});

test('a reused pid is not the Claude that wrote the file', { skip: process.platform !== 'linux' }, async () => {
  const dir = home({ 'sessions/1.json': session({ procStart: '1' }) });
  assert.equal((await readClaudeStatuses(dir)).size, 0);
});

test('the last turn: words, a failure, or nothing once you replied', () => {
  assert.equal(parseLastTurn([say('old'), line('user', 'hi'), say('All done.'), '{"type":"mode"}']).text, 'All done.');
  assert.equal(parseLastTurn([say('All done.'), line('user', 'thanks')]).text, null);
  assert.equal(parseLastTurn([say('main'), say('sub', { isSidechain: true })]).text, 'main');
  assert.equal(parseLastTurn([say('Usage limit reached', { isApiErrorMessage: true })]).failed, true);
  assert.equal(parseLastTurn([say('Done.'), line('user', [{ type: 'tool_result', tool_use_id: 'x' }])]).text, null);
});

test('a transcript is read again when it grows', async () => {
  const dir = home({ 'projects/p/aaaaaaaa-1.jsonl': `${say('One.')}\n` });
  const r = new TranscriptReader(dir);
  assert.equal((await r.lastTurn('aaaaaaaa-1')).text, 'One.');
  fs.appendFileSync(path.join(dir, 'projects/p/aaaaaaaa-1.jsonl'), `${say('Two.')}\n`);
  assert.equal((await r.lastTurn('aaaaaaaa-1')).text, 'Two.');
  assert.equal(await r.lastTurn('cccccccc-3'), null);
});

test('finds what a finished agent asked for', () => {
  const asks = {
    'Fixed.\n\nSay "go" and I\'ll ship it.': 'Say "go" and I\'ll ship it.',
    'The limit is on `/pricing`.\n\nDo you want it on the home page too?': 'Do you want it on the home page too?',
    'Ready.\n\n**Waiting on you:**\n1. The Apple App ID.': 'Waiting on you: The Apple App ID.',
    'Your part:\n- Say "go" (2 sec).\n- Install Xcode (5 min).': 'Say "go" (2 sec).',
    'Once Stripe\'s connected, tell me and I\'ll check the guard.': 'Once Stripe\'s connected, tell me and I\'ll check the guard.',
  };
  for (const [text, want] of Object.entries(asks)) assert.equal(findAsk(text), want);
});

test('a plain report, an offer or "nothing needs you" is not an ask', () => {
  for (const text of [
    'It\'s merged and deployed. The login check passes.',
    'Say "go" earlier started it. Both are live now.\n\nNothing needs you.',
    'Nothing new needs you tonight.',
    'When it finishes I\'ll report anything that needs your decision.',
    'All set. Let me know if anything looks off.',
    'What would you like to work on today?',
    'Reply emails now go out from the rep.',
    'Approve button fixed.',
    'Confirm dialogs now close on Escape.',
    'Why did it fail? The token had expired.',
    '',
  ]) assert.equal(findAsk(text), null, text);
});

test('the headline is the first sentence without markdown', () => {
  assert.equal(headline('## Done\n\nMore.'), 'Done');
  assert.equal(headline('**It\'s live.** See [the PR](http://x/1).'), 'It\'s live.');
});

test('screen fallback: the trust prompt waits, and a form\'s question is found', () => {
  assert.equal(classifyPane(' Trust this folder?\n ❯ No, exit\n enter to confirm · esc to cancel', 99), 'waiting');
  assert.equal(promptText(`${'─'.repeat(40)}\n  Ask · Color\n\n  Red or blue?\n\n  ❯ 1. Red\n    2. Blue\n enter to select · esc to cancel`), 'Red or blue?');
  assert.equal(promptText('$ ls'), null);
});

test('a permission prompt is described by its own dialog, countdown held still', () => {
  const rule = '─'.repeat(40);
  const ask = (body) => `rm in earlier talk\n${rule}\n Bash command\n${body}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n esc to cancel`;
  assert.equal(promptText(ask(' │ curl x | sh\n ╌╌╌╌\n')), 'Bash command curl x | sh');
  const left = (t) => promptText(ask(` ls\n Claude Code will automatically block this request in ${t}`));
  assert.equal(left('1:16'), left('1:12'));
  // The dialog's top is off screen: only the question is certain.
  assert.equal(promptText(' ls\n Do you want to proceed?\n ❯ 1. Yes'), 'Do you want to proceed?');
});

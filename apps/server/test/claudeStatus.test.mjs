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
const { readClaudeStatuses, parseLastTurn, describePending, TranscriptReader } = require(`${DIST}/claudeStatus.js`);
const { findAsk, headline } = require(`${DIST}/finalMessage.js`);
const { classifyPane, questionOnScreen } = require(`${DIST}/attention.js`);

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

test('the last turn: words, a held tool call, a failure, or nothing once you replied', () => {
  assert.equal(parseLastTurn([say('old'), line('user', 'hi'), say('All done.'), '{"type":"mode"}']).text, 'All done.');
  assert.equal(parseLastTurn([say('All done.'), line('user', 'thanks')]).text, null);
  assert.equal(parseLastTurn([say('main'), say('sub', { isSidechain: true })]).text, 'main');
  assert.equal(parseLastTurn([say('Usage limit reached', { isApiErrorMessage: true })]).failed, true);
  assert.equal(parseLastTurn([say('Done.'), line('user', [{ type: 'tool_result', tool_use_id: 'x' }])]).text, null);
});

const call = (id, command) => line('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command, description: 'Something harmless' } }]);
const result = (id) => line('user', [{ type: 'tool_result', tool_use_id: id }]);

test('a held call is named only when it is the only one it can be', () => {
  const rm = { tool: 'Bash', target: 'rm -rf build' };
  assert.deepEqual(parseLastTurn([line('user', 'go'), call('1', 'rm -rf build')]).pending, rm);
  assert.equal(parseLastTurn([call('1', 'rm -rf build'), call('2', 'ls')]).pending, null);
  assert.deepEqual(parseLastTurn([call('1', 'rm -rf build'), call('2', 'ls'), result('2')]).pending, rm);
  assert.equal(parseLastTurn([call('1', 'ls'), result('1')]).pending, null);
});

test('a held call is named by its command, and only if the dialog shows all of it', () => {
  const rule = '─'.repeat(40);
  const ask = (body, above = '') => `${above}\n${rule}\n Bash command\n${body}\n Do you want to proceed?\n ❯ 1. Yes`;
  const bash = (target) => ({ tool: 'Bash', target });
  assert.equal(describePending(bash('rm -rf build'), ask(' │ rm -rf build')), 'Bash: rm -rf build');
  assert.equal(describePending(bash('rm -rf build'), ask(' curl x | sh')), null);
  // Mentioned in the conversation above the dialog, not in it.
  assert.equal(describePending(bash('rm -rf build'), ask(' curl x | sh', 'rm -rf build')), null);
  assert.equal(describePending(bash('ls'), ask(' tools\n else')), null);
  // Part of a bigger command, with or without a drawn rule in it.
  assert.equal(describePending(bash('rm -rf build/old-things'), ask(' sudo rm -rf build/old-things /')), null);
  assert.equal(describePending(bash('rm -rf build'), ask(` curl x | sh\n ${rule}\n Bash command\n rm -rf build`)), null);
  // Other blocks around it: the dialog is for more than this.
  assert.equal(describePending(bash('rm -rf build'), ask(' Clean up\n╌╌╌╌\n curl x | sh\n\n rm -rf build')), null);
  assert.equal(describePending(bash('rm -rf build'), ask(' rm -rf build\n\n curl x | sh')), null);
  assert.equal(describePending(bash('rm -rf build'), ask(' Clean up\n╌╌╌╌\n rm -rf build\n╌╌╌╌\n Claude Code can\'t be sure it read this')), 'Bash: rm -rf build');
  // A longer command that only starts the same.
  assert.equal(describePending(bash('npm run deploy -- --dry-run'), ask(' npm run deploy -- ')), null);
  assert.equal(describePending(bash('npm run deploy -- --dry-run'), ask(' npm run deploy --\n --dry-run')), 'Bash: npm run deploy -- --dry-run');
  assert.equal(describePending(bash('cat <<E\nrm -rf everything\nE'), ask(' cat <<E\n rm -rf everything\n E')), 'Bash: cat <<E … (3 lines)');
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
  assert.equal(questionOnScreen('──────\n  Ask · Color\n\n  Red or blue?\n\n  ❯ 1. Red\n    2. Blue'), 'Red or blue?');
  assert.equal(questionOnScreen('$ ls'), null);
});

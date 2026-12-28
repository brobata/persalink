/**
 * @file Dictation diagnostics log
 * @description Appends the client's speech-engine events to
 *   ~/.persalink/voice.log (JSON lines), so a dictation failure on a phone can
 *   be read on the server afterwards. Events and counts only — the client
 *   never sends what was said. Rolls over to voice.log.1 at 1 MB.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_DIR } from './config';

const LOG_FILE = path.join(CONFIG_DIR, 'voice.log');
const MAX_BYTES = 1_000_000;

// Writes are chained so batches from several clients never interleave.
let chain: Promise<void> = Promise.resolve();

export function appendVoiceLog(
  clientId: string,
  device: string,
  entries: Array<{ t: number; ev: string; d?: string }>,
): void {
  if (entries.length === 0) return;
  const lines = entries
    .map((e) => JSON.stringify({ at: new Date(e.t).toISOString(), client: clientId.slice(0, 8), ev: e.ev, d: e.d, device }))
    .join('\n') + '\n';
  chain = chain.then(async () => {
    try {
      const size = await fs.promises.stat(LOG_FILE).then((s) => s.size, () => 0);
      if (size > MAX_BYTES) await fs.promises.rename(LOG_FILE, LOG_FILE + '.1');
      await fs.promises.appendFile(LOG_FILE, lines, { mode: 0o600 });
    } catch (err) {
      console.error('[voiceLog] write failed:', err);
    }
  });
}

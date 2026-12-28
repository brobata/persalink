/**
 * @file Dictation diagnostics recorder
 * @description Collects what the speech engine does (start, end, errors,
 *   taps) and ships it to the server's ~/.persalink/voice.log, so a dictation
 *   failure on the phone can be read afterwards. Events and character counts
 *   only, never the words. Purely observational: nothing here changes how
 *   dictation behaves.
 */
import type { ClientMessage } from '@persalink/shared/protocol';

type Entry = { t: number; ev: string; d?: string };

const MAX_BUFFER = 200;
const FLUSH_MS = 3000;
let buffer: Entry[] = [];
let sender: ((msg: ClientMessage) => boolean) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function device(): string {
  try {
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ? 'touch' : 'mouse';
    const standalone = window.matchMedia?.('(display-mode: standalone)').matches ? 'pwa' : 'tab';
    return `${coarse} ${standalone} ${navigator.userAgent}`.slice(0, 300);
  } catch { return 'unknown'; }
}

function flush(): void {
  timer = null;
  if (!sender || buffer.length === 0) return;
  const entries = buffer;
  if (sender({ type: 'client.voiceLog', device: device(), entries })) buffer = [];
  else schedule(); // not connected: keep them and try again
}

function schedule(): void {
  if (!timer) timer = setTimeout(flush, FLUSH_MS);
}

/** Record one dictation event. `d` is a short detail (an error code, a count). */
export function voiceLog(ev: string, d?: string): void {
  buffer.push({ t: Date.now(), ev, d: d?.slice(0, 200) });
  if (buffer.length > MAX_BUFFER) buffer = buffer.slice(-MAX_BUFFER);
  schedule();
}

/** Set by the store once the socket is authenticated. Returns false if it couldn't send. */
export function setVoiceLogSender(fn: ((msg: ClientMessage) => boolean) | null): void {
  sender = fn;
  if (fn) schedule();
}

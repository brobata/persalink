/**
 * @file WaitCard
 * @description The one Needs-you card, on phone Home, the Titan and desktop
 *   Home. Name and how long it has waited (tap to open), the question, and
 *   its answers inline: the agent's own options as chips, read from its
 *   screen (lib/useInlineAnswer), so most prompts are answered without
 *   opening anything. "No, explain" and the reply chip open the session with
 *   the composer. An error, or a prompt that cannot be read, offers Open.
 *
 *   Send rule: on desktop a click sends at once and the status bar says so.
 *   On touch a tap is held for 3s first ("Sending 'Yes' in 3s · Undo", with
 *   a draining line), because a pocket tap on a list is the real mis-tap
 *   risk; nothing is typed until it lands, and the hold lives outside the
 *   card (lib/heldAnswers) so leaving the screen does not drop it. Either way the screen is read
 *   again right before typing, and nothing is sent if the question changed.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronRight, Mic } from 'lucide-react';
import type { SessionInfo } from '@persalink/shared/protocol';
import { AnswerChips } from './AnswerChips';
import { SessionIcon } from './ProfileTile';
import { chipLabel, displayOptions, type PromptOption } from '../../lib/claudePrompt';
import { peekKey } from '../../lib/inlineAnswer';
import { cancelHeld, holdAnswer, useHeldAnswer } from '../../lib/heldAnswers';
import { sendInlineAnswer, useWaitingPrompt } from '../../lib/useInlineAnswer';
import { waitAge } from '../../lib/sessionOrder';
import { useAppStore } from '../../stores/appStore';
import { previewLine, sessionTitle, stateKey, stateWord } from '../../lib/sessionState';

const GRACE_MS = 3000;
/** After a send the card says so at least this long, even if the screen ticks. */
const SENT_HOLD_MS = 6000;

export interface WaitCardProps {
  session: SessionInfo;
  /** 'touch' = phone and Titan (44px chips, held send); 'desktop' = sends at once. */
  variant: 'touch' | 'desktop';
  /** This card carries the screen's one accent (its first chip, or Open). */
  accent: boolean;
  onOpen: (s: SessionInfo) => void;
  /** Open with the composer up (reply in your own words, "No, explain"). */
  onReply: (s: SessionInfo) => void;
  /** An answer was typed: "Sent 'Yes' to Olive". */
  onSent?: (s: SessionInfo, label: string) => void;
  /** Nothing was typed, and why. */
  onNotSent?: (s: SessionInfo, reason: 'changed' | 'failed') => void;
}

export function WaitCard({ session: s, variant, accent, onOpen, onReply, onSent, onNotSent }: WaitCardProps) {
  const k = stateKey(s);
  const { prompt } = useWaitingPrompt(s);
  const touch = variant === 'touch';
  const key = peekKey(s);

  // Held answer (touch): what, and when it lands. Kept outside the card
  // (lib/heldAnswers) so leaving the screen does not drop it.
  const heldAnswer = useHeldAnswer(s.id);
  const held = heldAnswer ? { o: heldAnswer.option, until: heldAnswer.until } : null;
  const [left, setLeft] = useState(0);
  // Typed, until the session's screen moves on.
  const [sent, setSent] = useState<{ label: string; key: string; at: number } | null>(null);
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const live = useRef(true);
  useEffect(() => () => {
    live.current = false;
    if (timer.current) clearTimeout(timer.current);
  }, []);
  // The countdown while an answer is held (also after this card remounts).
  const heldUntil = heldAnswer?.until ?? null;
  useEffect(() => {
    if (heldUntil === null) return;
    const update = () => setLeft(Math.max(0, heldUntil - Date.now()));
    update();
    const id = setInterval(update, 250);
    return () => clearInterval(id);
  }, [heldUntil]);

  const commit = useCallback(async (o: PromptOption) => {
    if (!prompt) return;
    // `key` is from the tap: if the agent asks about another call by now, the
    // answer is not for it, even when both say "Do you want to proceed?".
    const now = useAppStore.getState().sessions.find((x) => x.id === s.id);
    if (!now || peekKey(now) !== key) { onNotSent?.(s, 'changed'); return; }
    setBusy(true);
    const r = await sendInlineAnswer(s.id, prompt, o);
    // Report first: a sent answer moves the agent out of Needs you, so this
    // card may already be gone.
    if (r === 'sent') onSent?.(s, chipLabel(o));
    else onNotSent?.(s, r);
    if (!live.current) return;
    setBusy(false);
    if (r === 'sent') {
      setSent({ label: chipLabel(o), key, at: Date.now() });
      // Re-render when the hold ends, so the chips can come back if the
      // agent is still asking (a new question, or the key did not land).
      timer.current = setTimeout(() => { if (live.current) setTick((n) => n + 1); }, SENT_HOLD_MS);
    }
  }, [prompt, s, key, onSent, onNotSent]);

  const answer = (o: PromptOption) => {
    if (busy || held) return;
    if (!touch) { void commit(o); return; }
    setLeft(GRACE_MS);
    // commit reports through onSent / onNotSent before it touches this
    // card, so the result still shows if the card is gone by then.
    holdAnswer(s.id, o, GRACE_MS, () => { void commit(o); });
  };

  const undo = () => cancelHeld(s.id);

  const showSent = !!sent && (sent.key === key || Date.now() - sent.at < SENT_HOLD_MS);
  // "Do you want to proceed?" says nothing on a card, so show the dialog it
  // sits under: the same text the send checks again (lib/inlineAnswer).
  const body = prompt?.body?.replace(/\s+/g, ' ') ?? '';
  const dialog = prompt && /^do you want to /i.test(prompt.question) && body
    ? (body.length > 300 ? `${body.slice(0, 300)}… (open to read it all)` : body)
    : '';
  const question = dialog || prompt?.question || previewLine(s, k) || (k === 'error' ? 'Stopped on an error' : 'Waiting for you');
  const title = sessionTitle(s);
  const age = k === 'error' ? 'Error' : waitAge(s);

  let answers;
  if (held) {
    answers = (
      <div className="pl-sending" role="status">
        <span className="tx">
          Sending “{chipLabel(held.o)}” in <span className="tnum">{Math.max(1, Math.ceil(left / 1000))}s</span>
        </span>
        <button type="button" className="ub" onClick={undo}>Undo</button>
        <i className="bar" style={{ animationDuration: `${GRACE_MS}ms` }} aria-hidden />
      </div>
    );
  } else if (busy || showSent) {
    answers = (
      <div className="pl-sending" role="status">
        <span className="tx">{busy ? 'Sending…' : `Sent “${sent!.label}”`}</span>
      </div>
    );
  } else if (prompt && k === 'waiting') {
    answers = (
      <AnswerChips
        className="pl-wc-ans"
        options={displayOptions(prompt)}
        accent={accent}
        onAnswer={answer}
        onReply={() => onReply(s)}
        onOpenQuestion={() => onOpen(s)}
        replyIcon={touch ? <Mic className="w-4 h-4" strokeWidth={1.75} /> : undefined}
      />
    );
  } else {
    answers = (
      <button type="button" className={`pl-btn${touch ? '' : ' sm'}${accent ? ' pri' : ''} pl-wc-open`} onClick={() => onOpen(s)}>
        Open and answer<ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
      </button>
    );
  }

  return (
    <article className={`pl-wc${touch ? ' touch' : ''}`} data-flip={s.id}>
      <button
        type="button"
        className="pl-wc-r1"
        onClick={() => onOpen(s)}
        title={[title, s.profileName && s.profileName !== title ? s.profileName : '', s.id].filter(Boolean).join(' · ')}
        aria-label={`Open ${title}, ${stateWord(s, k).toLowerCase()}`}
      >
        <SessionIcon session={s} size={20} />
        <span className="nm">{title}</span>
        <span className="age tnum">{age}</span>
        {touch
          ? <ChevronRight className="go w-3.5 h-3.5" strokeWidth={1.75} aria-hidden />
          : <span className="go">Open<ChevronRight className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden /></span>}
      </button>
      <p className="pl-wc-q" title={s.preview || undefined}>{question}</p>
      <div className="pl-wc-a">{answers}</div>
    </article>
  );
}

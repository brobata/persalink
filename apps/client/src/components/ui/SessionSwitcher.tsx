/**
 * @file SessionSwitcher
 * @description The one session switcher sheet (phone terminal, phone Home):
 *   every live session in the named groups (Needs you, Done, Working, Idle,
 *   Ended), longest wait first, each row renamable in place; and the one
 *   "New session" sheet that starts a session from a profile. Moved out of
 *   TerminalScreen so Home mounts the same two sheets.
 */

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, Pencil, Plus, SquareTerminal } from 'lucide-react';
import { getInitialDims } from '../../lib/terminalDims';
import type { Profile, SessionInfo } from '@persalink/shared/protocol';
import { useAppStore } from '../../stores/appStore';
import { orderSessions, useHeldWhilePressed } from '../../lib/sessionOrder';
import { startProfile } from '../../lib/openSession';
import { countStates, groupSessions, needsSentence, sessionTitle, stateKey, type GroupId } from '../../lib/sessionState';
import { Sheet } from './Sheet';
import { SessionRow } from './SessionRow';
import { StateGlyph } from './StateGlyph';
import { ProfileTile } from './ProfileTile';
import { IconButton } from './IconButton';

// One switcher row: the shared SessionRow plus a rename pencil. The pencil
// swaps the row into an inline rename input — the only way to rename a
// session from inside the terminal on a phone.
// The text being typed lives in the sheet: a row moves section when its agent
// changes state, and that must not throw the rename away.
interface Rename { id: string; text: string }

function SwitcherRow({ s, active, rename, onRename, onPick }: {
  s: SessionInfo;
  active: boolean;
  rename: Rename | null;
  onRename: (r: Rename | null) => void;
  onPick: (id: string) => void;
}) {
  const renameSession = useAppStore((st) => st.renameSession);
  const startEdit = () => onRename({ id: s.id, text: s.name || s.profileName || '' });

  if (rename?.id === s.id) {
    const commitEdit = () => {
      const trimmed = rename.text.trim();
      if (trimmed && trimmed !== s.name) renameSession(s.id, trimmed);
      onRename(null);
    };
    return (
      <div className="flex items-center gap-2.5 min-h-(--pl-row-h) px-2.5 rounded-[10px] bg-bg-3">
        <StateGlyph state={stateKey(s)} />
        <input
          value={rename.text}
          onChange={(e) => onRename({ id: s.id, text: e.target.value })}
          onBlur={commitEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitEdit();
            if (e.key === 'Escape') { e.stopPropagation(); onRename(null); }
          }}
          aria-label="Session name"
          className="flex-1 min-w-0 h-9 px-2.5 bg-bg-1 border border-line-2 rounded-[6px] text-body text-fg-1 outline-none focus:border-line-3"
          autoFocus
        />
      </div>
    );
  }

  return (
    <SessionRow
      session={s}
      current={active}
      detail="auto"
      onOpen={() => onPick(s.id)}
      onLongPress={startEdit}
      trailing={(
        <IconButton label={`Rename ${sessionTitle(s)}`} onClick={startEdit}>
          <Pencil className="w-3.5 h-3.5" strokeWidth={1.75} />
        </IconButton>
      )}
    />
  );
}

// Quick session switcher: sections in the order you would act on them. Rows
// do change section as agents work, so the whole list holds still while a
// finger is down.
const HEAD: Partial<Record<GroupId, { hint?: string; cls: string }>> = {
  needs: { cls: 'text-st-waiting' },
  done: { hint: 'not opened yet', cls: 'text-fg-1' },
  working: { cls: 'text-accent-hi' },
};

export function SessionSwitcher({ sessions, currentId, onPick, onNew, onClose }: {
  sessions: SessionInfo[];
  currentId: string | null;
  onPick: (id: string) => void;
  onNew: () => void;
  onClose: () => void;
}) {
  const [rename, setRename] = useState<Rename | null>(null);
  // Who sits where is held under a finger and during a rename; what each row
  // says is always live, and a session that ended drops out at once.
  const live = useMemo(() => groupSessions(orderSessions(sessions)), [sessions]);
  const pressed = useHeldWhilePressed(live);
  const settled = useRef(pressed);
  if (!rename) settled.current = pressed;
  const byId = new Map(sessions.map((s) => [s.id, s] as const));
  const groups = settled.current
    .map((g) => ({ ...g, items: g.items.flatMap((s) => byId.get(s.id) ?? []) }))
    .filter((g) => g.items.length > 0);
  const c = countStates(sessions);
  return (
    <Sheet
      title="Sessions"
      sub={`${needsSentence(c.waiting)} · ${sessions.length} live`}
      tall
      onClose={onClose}
      headExtra={(
        <button
          type="button"
          onClick={onNew}
          className="shrink-0 inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[6px] border border-line-2 text-meta font-medium text-fg-1 active:bg-bg-3"
        >
          <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
          New
        </button>
      )}
    >
      {sessions.length === 0 && (
        <div className="px-3 py-8 text-center text-body text-fg-3">No live sessions</div>
      )}
      {groups.map((g) => (
        <SwitcherGroup key={g.id} label={g.label} hint={HEAD[g.id]?.hint} tone={HEAD[g.id]?.cls ?? 'text-fg-2'} count={g.items.length} startFolded={g.id === 'ended'}>
          {g.items.map((s) => (
            <SwitcherRow key={s.id} s={s} active={s.id === currentId} rename={rename} onRename={setRename} onPick={(id) => { onPick(id); onClose(); }} />
          ))}
        </SwitcherGroup>
      ))}
    </Sheet>
  );
}

function SwitcherGroup({ label, hint, tone, count, startFolded, children }: {
  label: string;
  hint?: string;
  /** Text colour of the heading: the state's own. */
  tone: string;
  count: number;
  startFolded: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(!startFolded);
  return (
    <section className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full h-8 flex items-center gap-1.5 px-2 text-left text-meta font-semibold"
      >
        <ChevronRight className={`w-3.5 h-3.5 text-fg-4 transition-transform duration-(--d-move) ${open ? 'rotate-90' : ''}`} strokeWidth={1.75} />
        <span className={tone}>{label}</span>
        <span className="font-medium text-fg-3 tnum">{count}</span>
        {hint && <span className="font-normal text-fg-3">{hint}</span>}
      </button>
      {open && <div>{children}</div>}
    </section>
  );
}

export function NewSessionSheet({ onClose }: { onClose: () => void }) {
  const { profiles, sessions, createSession } = useAppStore();

  const grouped = useMemo(() => {
    const groups = new Map<string, Profile[]>();
    for (const p of profiles) {
      const g = p.group || 'Other';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(p);
    }
    return groups;
  }, [profiles]);

  return (
    <Sheet
      title="New session"
      sub="From a profile, or a plain shell"
      onClose={onClose}
      footer={(
        <div className="flex gap-2 px-3 py-2.5 border-t border-line">
          <button type="button" className="pl-btn flex-1" onClick={() => { const { cols, rows } = getInitialDims(); createSession(undefined, cols, rows); }}>
            <SquareTerminal className="w-4 h-4" strokeWidth={1.75} />Plain shell
          </button>
          <button type="button" className="pl-btn flex-1" onClick={() => { onClose(); useAppStore.getState().editProfile(null); }}>
            <Plus className="w-4 h-4" strokeWidth={1.75} />New profile
          </button>
        </div>
      )}
    >
      {profiles.length === 0 && (
        <p className="px-3 py-8 text-center text-body text-fg-3">No profiles yet.</p>
      )}
      {Array.from(grouped.entries()).map(([group, profs]) => (
        <section key={group} className="mt-1.5">
          <h3 className="h-8 flex items-center px-2 text-meta font-semibold text-fg-2">{group}</h3>
          {profs.map((p) => {
            const live = sessions.filter((x) => x.profileId === p.id).length;
            return (
              <button
                key={p.id}
                type="button"
                // The store closes the picker when the new session attaches.
                onClick={() => startProfile(p.id)}
                className="w-full flex items-center gap-3 min-h-(--pl-row-h) px-2.5 rounded-[10px] text-left active:bg-bg-3 hover:bg-bg-3/60 transition-colors duration-(--d-press)"
              >
                <ProfileTile name={p.name} icon={p.icon} color={p.color} />
                <span className="flex-1 min-w-0 truncate text-[14px] font-medium text-fg-1">{p.name}</span>
                {live > 0 && <span className="shrink-0 text-micro text-fg-3 tnum">{live} live</span>}
              </button>
            );
          })}
        </section>
      ))}
    </Sheet>
  );
}

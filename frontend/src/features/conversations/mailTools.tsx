/** Around a mail: saving what is being written, archive/delete/star/snooze/label, and the drafts list. */
import { useEffect, useRef, useState } from 'react';
import { api, type DraftInput, type ThreadAction } from '../../api/client';
import { ErrorBanner, Loading, relativeTime } from '../../components/common';
import type { EmailThread, SavedDraft } from '../../types';
import { useMail } from './mailContext';

/**
 * Saves a mail as it is written, a moment after each pause and when leaving. `draft` null = nothing worth
 * keeping (an earlier save is then removed). Call `forget` once it was sent.
 */
export function useDraftSaver(key: string, draft: DraftInput | null, exists = false) {
  const json = draft ? JSON.stringify(draft) : '';
  const latest = useRef(json);
  latest.current = json;
  const stored = useRef<string | null>(exists ? null : '');
  const inFlight = useRef<Promise<unknown>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Sent: nothing is left to save. */
  const done = useRef(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);

  const push = () => {
    const now = latest.current;
    if (now === stored.current) return;
    stored.current = now;
    inFlight.current = inFlight.current
      .then(() => (now ? api.saveDraft(key, JSON.parse(now) as DraftInput) : api.discardDraft(key)))
      .then(() => setSavedAt(now ? new Date() : null))
      .catch(() => {
        stored.current = null; // tried again at the next change
      });
  };
  useEffect(() => {
    done.current = false; // written on after it was sent
    if (json === stored.current) return;
    timer.current = setTimeout(push, 1200);
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [json]);
  // Leaving the page: what is not saved yet is saved now.
  useEffect(
    () => () => {
      if (!done.current) push();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return {
    savedAt,
    forget: async () => {
      clearTimeout(timer.current);
      done.current = true;
      latest.current = '';
      await inFlight.current;
      stored.current = '';
      await api.discardDraft(key).catch(() => {});
    },
  };
}

// --- Archive, snooze, delete… ---------------------------------------------------------------------------

const at8 = (d: Date) => (d.setHours(8, 0, 0, 0), d);
const SNOOZES: Array<[string, () => Date]> = [
  ['3 hours', () => new Date(Date.now() + 3 * 3_600_000)],
  ['Tomorrow, 8 am', () => at8(new Date(Date.now() + 86_400_000))],
  ['In 3 days', () => at8(new Date(Date.now() + 3 * 86_400_000))],
  [
    'Monday, 8 am',
    () => {
      const d = new Date();
      d.setDate(d.getDate() + (((8 - d.getDay()) % 7) || 7));
      return at8(d);
    },
  ],
  ['In a month', () => at8(new Date(Date.now() + 30 * 86_400_000))],
];

// --- Labels ---

export function LabelTags({ labels }: { labels?: string[] }) {
  return (
    <>
      {labels?.map((l) => (
        <span key={l} className="mail-label">
          {l}
        </span>
      ))}
    </>
  );
}

/** Puts a label on, or takes it off one that has it. */
export function LabelMenu({ current = [], disabled, onPick }: { current?: string[]; disabled?: boolean; onPick: (label: string, on: boolean) => void }) {
  const { labels } = useMail();
  const all = [...new Set([...labels, ...current])].sort((a, b) => a.localeCompare(b));
  return (
    <select
      className="snooze"
      value=""
      disabled={disabled}
      aria-label="Label"
      title="Gmail labels"
      onChange={(e) => {
        const name = e.target.value === 'new' ? window.prompt('New label')?.trim().slice(0, 100) : all[Number(e.target.value)];
        if (name) onPick(name, !current.includes(name));
      }}
    >
      <option value="" disabled>
        Label
      </option>
      {all.map((l, i) => (
        <option key={l} value={i}>
          {current.includes(l) ? `✓ ${l}` : l}
        </option>
      ))}
      <option value="new">New label…</option>
    </select>
  );
}

/** Buttons for a conversation. `onDone` hears which one was used. */
export function ThreadActions({ thread: t, onDone, onError }: { thread: { id: string; folder?: EmailThread['folder']; starredAt?: string; labels?: string[]; canUnread?: boolean }; onDone: (action: ThreadAction | 'label') => void; onError: (message: string) => void }) {
  const { reloadLabels } = useMail();
  const [busy, setBusy] = useState(false);
  const act = async (action: ThreadAction | 'label', how: { until?: Date; label?: string; on?: boolean } = {}) => {
    setBusy(true);
    try {
      if (action === 'label') {
        await api.mailBulk({ ids: [t.id], label: how.label, on: how.on });
        reloadLabels();
      } else await api.threadAction(t.id, action, how.until);
      onDone(action);
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Could not do that');
    } finally {
      setBusy(false);
    }
  };
  if (t.folder === 'trash')
    return (
      <button className="btn btn-sm" disabled={busy} onClick={() => void act('restore')}>
        Restore
      </button>
    );
  const away = t.folder === 'archived' || t.folder === 'snoozed';
  return (
    <span className="thread-actions">
      <button data-key="star" className={`icon-btn star${t.starredAt ? ' on' : ''}`} disabled={busy} onClick={() => void act(t.starredAt ? 'unstar' : 'star')} title={t.starredAt ? 'Remove star' : 'Star'} aria-label={t.starredAt ? 'Remove star' : 'Star'}>
        {t.starredAt ? '★' : '☆'}
      </button>
      {away ? (
        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('inbox')}>
          Move to inbox
        </button>
      ) : (
        <>
          <button data-key="archive" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('archive')} title="Out of the list, kept in Gmail. A new mail brings it back.">
            Archive
          </button>
          <select
            className="snooze"
            value=""
            disabled={busy}
            aria-label="Snooze until"
            title="Hide until later"
            onChange={(e) => {
              const pick = SNOOZES[Number(e.target.value)];
              if (pick) void act('snooze', { until: pick[1]() });
            }}
          >
            <option value="" disabled>
              Snooze
            </option>
            {SNOOZES.map(([label], i) => (
              <option key={label} value={i}>
                {label}
              </option>
            ))}
          </select>
        </>
      )}
      <LabelMenu current={t.labels} disabled={busy} onPick={(label, on) => void act('label', { label, on })} />
      {t.canUnread && (
        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('unread')}>
          Mark unread
        </button>
      )}
      <button data-key="spam" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('spam')} title="Moves only this conversation to spam; the sender's other mail still comes in">
        Spam
      </button>
      <button data-key="delete" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('trash')} title="Moves it to Gmail's Trash (Gmail erases it there after 30 days)">
        Delete
      </button>
    </span>
  );
}

// --- Drafts ---------------------------------------------------------------------------------------------

export function DraftsList({ tick, onOpen }: { tick: number; onOpen: (d: SavedDraft) => void }) {
  const [items, setItems] = useState<SavedDraft[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api
      .drafts()
      .then((r) => (setItems(r.items), setError(null)))
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load'));
  }, [tick, reload]);
  const discard = async (d: SavedDraft) => {
    if (!window.confirm('Discard this draft?')) return;
    try {
      await api.discardDraft(d.key);
      setReload((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not discard it');
    }
  };
  return (
    <>
      {error && <ErrorBanner message={error} />}
      {!items && !error && <Loading />}
      {items?.length === 0 && <p className="muted">No drafts. Mail you start writing is kept here until you send it.</p>}
      <ul className="other-mail-list">
        {items?.map((d) => (
          <li key={d.key} className="other-mail-row draft-row">
            <button className="other-mail-head" onClick={() => onOpen(d)}>
              <span className="other-from">{d.person ?? (d.to.join(', ') || '(no recipient)')}</span>
              <span className="other-subject">
                {d.subject || '(no subject)'} <span className="muted">— {d.text.replace(/\s+/g, ' ').slice(0, 90)}</span>
              </span>
              <span className="muted small other-when">{d.updatedAt ? relativeTime(d.updatedAt) : ''}</span>
            </button>
            <button className="pill-x" onClick={() => void discard(d)} aria-label="Discard draft" title="Discard">
              ×
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

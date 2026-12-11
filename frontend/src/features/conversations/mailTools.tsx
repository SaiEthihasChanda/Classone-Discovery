/** Around a mail: saving what is being written, archive/delete/star/snooze, the drafts list and the signature. */
import { useEffect, useRef, useState } from 'react';
import { api, type DraftInput, type ThreadAction } from '../../api/client';
import { ErrorBanner, Loading, relativeTime } from '../../components/common';
import { Modal } from '../../components/ui';
import type { EmailThread, SavedDraft } from '../../types';
import { cleanHtml, EMPTY, RichEditor, type RichValue } from './richText';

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
    if (json === stored.current) return;
    timer.current = setTimeout(push, 1200);
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [json]);
  // Leaving the page: what is not saved yet is saved now.
  const done = useRef(false);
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
      done.current = false;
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

/** Buttons for a conversation. `onDone` hears which one was used. */
export function ThreadActions({ thread: t, onDone, onError }: { thread: { id: string; folder?: EmailThread['folder']; starredAt?: string; canUnread?: boolean }; onDone: (action: ThreadAction) => void; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const act = async (action: ThreadAction, until?: Date) => {
    setBusy(true);
    try {
      await api.threadAction(t.id, action, until);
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
      <button className={`icon-btn star${t.starredAt ? ' on' : ''}`} disabled={busy} onClick={() => void act(t.starredAt ? 'unstar' : 'star')} title={t.starredAt ? 'Remove star' : 'Star'} aria-label={t.starredAt ? 'Remove star' : 'Star'}>
        {t.starredAt ? '★' : '☆'}
      </button>
      {away ? (
        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('inbox')}>
          Move to inbox
        </button>
      ) : (
        <>
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('archive')} title="Out of the list, kept in Gmail. A new mail brings it back.">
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
              if (pick) void act('snooze', pick[1]());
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
      {t.canUnread && (
        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('unread')}>
          Mark unread
        </button>
      )}
      <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void act('trash')} title="Moves it to Gmail's Trash (Gmail erases it there after 30 days)">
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

// --- Signature ------------------------------------------------------------------------------------------

export function SignatureModal({ onClose }: { onClose: () => void }) {
  const [value, setValue] = useState<RichValue | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .signature()
      .then((r) => setValue(r.signature ?? EMPTY))
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load'));
  }, []);
  const save = async () => {
    if (!value) return;
    setBusy(true);
    try {
      await api.setSignature({ html: cleanHtml(value.html), text: value.text.trim() });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose}>
      <h2 style={{ marginTop: 0 }}>Signature</h2>
      <p className="muted small">Added under every mail you send from here: new messages, replies, forwards and AI drafts you approve. Not under automatic mail or campaigns. Leave it empty for none.</p>
      {error && <ErrorBanner message={error} />}
      {value ? <RichEditor value={value} onChange={setValue} placeholder="Your name, title, phone…" autoFocus /> : !error && <p className="muted">Loading…</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={busy || !value} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}

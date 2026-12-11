/** Shared by everything on the Conversations page: mail on its way out (undo, scheduled, failed), the labels, and the saved replies. */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type SendWhen } from '../../api/client';
import type { OutboxItem, Queued, SavedDraft, SavedReply } from '../../types';

interface MailTools {
  outbox: OutboxItem[];
  /** A mail was put in the outbox: shows "Sending… Undo". */
  queued: (q: Queued, w: SendWhen) => void;
  takeBack: (id: string) => Promise<void>;
  sendNow: (id: string) => Promise<void>;
  labels: string[];
  reloadLabels: () => void;
  replies: SavedReply[];
  saveReplies: (items: SavedReply[]) => Promise<void>;
}

const Context = createContext<MailTools>({ outbox: [], queued: () => {}, takeBack: async () => {}, sendNow: async () => {}, labels: [], reloadLabels: () => {}, replies: [], saveReplies: async () => {} });
export const useMail = () => useContext(Context);

const when = (iso: string) => new Date(iso).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const said = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/** `onTaken` hears what a mail that was taken back became. */
export function MailProvider({ tick, refresh, onTaken, children }: { tick: number; refresh: () => void; onTaken: (r: { draft: SavedDraft | null; threadId?: string }, was?: OutboxItem) => void; children: ReactNode }) {
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [replies, setReplies] = useState<SavedReply[]>([]);
  const [toast, setToast] = useState<{ id?: string; text: string } | null>(null);
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const later = (fn: () => void, ms: number) => timers.current.push(setTimeout(fn, ms));
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const load = () => void api.outbox().then((r) => setOutbox(r.items)).catch(() => {});
  useEffect(load, [tick]);
  const reloadLabels = () => void api.mailLabels().then((r) => setLabels(r.items)).catch(() => {});
  useEffect(() => {
    reloadLabels();
    void api.savedReplies().then((r) => setReplies(r.items)).catch(() => {});
  }, []);

  const tell = (text: string) => {
    setToast({ text });
    later(() => setToast((t) => (t?.text === text ? null : t)), 5000);
  };
  const queued = (q: Queued, w: SendWhen) => {
    const { id, sendAt } = q.queued;
    setToast({ id, text: w.sendAt ? `Will be sent ${when(sendAt)}` : 'Sending…' });
    load();
    later(() => setToast((t) => (t?.id === id ? null : t)), 10_000);
    // It goes out ten seconds after Send; then it shows in the conversation.
    if (!w.sendAt) later(refresh, 14_000);
  };
  const takeBack = async (id: string) => {
    try {
      const was = outbox.find((o) => o.id === id);
      const r = await api.takeBack(id);
      setToast(null);
      load();
      onTaken(r, was);
    } catch (e) {
      tell(said(e, 'Could not undo'));
      refresh();
    }
  };
  const sendNow = async (id: string) => {
    try {
      await api.sendNow(id);
    } catch (e) {
      tell(said(e, 'Could not send'));
    }
    load();
    later(refresh, 4000);
  };
  const saveReplies = async (items: SavedReply[]) => {
    await api.setSavedReplies(items);
    setReplies(items);
  };

  return (
    <Context.Provider value={{ outbox, queued, takeBack, sendNow, labels, reloadLabels, replies, saveReplies }}>
      {outbox
        .filter((o) => o.status === 'failed')
        .map((o) => (
          <div key={o.id} className="outbox-failed" role="alert">
            <span>
              <strong>Not sent</strong> to {o.to.join(', ') || 'them'} — {o.subject}: {o.error}
            </span>
            <button className="btn btn-sm" onClick={() => void takeBack(o.id)}>
              {o.kind === 'draft' ? 'Dismiss' : 'Edit'}
            </button>
            <button className="btn btn-sm" onClick={() => void sendNow(o.id)}>
              Try again
            </button>
          </div>
        ))}
      {children}
      {toast && (
        <div className="mail-toast" role="status">
          <span>{toast.text}</span>
          {toast.id && <button onClick={() => void takeBack(toast.id!)}>Undo</button>}
        </div>
      )}
    </Context.Provider>
  );
}

/** Mail waiting to go out. */
export function OutboxRows({ items }: { items: OutboxItem[] }) {
  const { takeBack, sendNow } = useMail();
  return (
    <>
      {items.map((o) => (
        <div key={o.id} className="outbox-row">
          <div className="outbox-text">
            <strong>{o.scheduled ? `Will be sent ${when(o.sendAt)}` : 'Sending…'}</strong>{' '}
            <span className="muted">
              to {o.to.join(', ')} · {o.subject}
            </span>
            <div className="muted small">{o.preview}</div>
          </div>
          <button className="btn btn-sm" onClick={() => void takeBack(o.id)}>
            {o.scheduled ? (o.kind === 'draft' ? 'Cancel' : 'Edit') : 'Undo'}
          </button>
          {o.scheduled && (
            <button className="btn btn-sm" onClick={() => void sendNow(o.id)}>
              Send now
            </button>
          )}
        </div>
      ))}
    </>
  );
}

export function ScheduledList() {
  const { outbox } = useMail();
  const items = outbox.filter((o) => o.status !== 'failed');
  if (!items.length) return <p className="muted">Nothing scheduled. Use the arrow next to Send to send a mail later.</p>;
  return <OutboxRows items={items} />;
}

// --- Send, now or later ---------------------------------------------------------------------------------

const at8 = (d: Date) => (d.setHours(8, 0, 0, 0), d);
const LATER: Array<[string, () => Date]> = [
  ['In 1 hour', () => new Date(Date.now() + 3_600_000)],
  ['Tomorrow, 8 am', () => at8(new Date(Date.now() + 86_400_000))],
  [
    'Monday, 8 am',
    () => {
      const d = new Date();
      d.setDate(d.getDate() + (((8 - d.getDay()) % 7) || 7));
      return at8(d);
    },
  ],
];
/** As a datetime-local input has it. */
const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function SendButton({ label = 'Send', busy, disabled, small, onSend }: { label?: string; busy?: boolean; disabled?: boolean; small?: boolean; onSend: (w: SendWhen) => void }) {
  const [picking, setPicking] = useState<string | null>(null);
  const size = small ? ' btn-sm' : '';
  if (picking !== null) {
    const at = new Date(picking);
    return (
      <span className="send-pick">
        <input type="datetime-local" value={picking} min={local(new Date())} max={local(new Date(Date.now() + 27 * 86_400_000))} onChange={(e) => setPicking(e.target.value)} aria-label="Send at" autoFocus />
        <button type="button" className={`btn btn-primary${size}`} disabled={disabled || !(at.getTime() > Date.now())} onClick={() => (setPicking(null), onSend({ sendAt: at }))}>
          Schedule
        </button>
        <button type="button" className={`btn btn-ghost${size}`} onClick={() => setPicking(null)}>
          Cancel
        </button>
      </span>
    );
  }
  return (
    <span className="send-group">
      <button type="button" data-key="send" className={`btn btn-primary${size}`} disabled={disabled} onClick={() => onSend({ undo: true })}>
        {busy ? 'Sending…' : label}
      </button>
      <select
        className="send-later"
        value=""
        disabled={disabled}
        aria-label="Send later"
        title="Send later"
        onChange={(e) => {
          const pick = LATER[Number(e.target.value)];
          if (pick) onSend({ sendAt: pick[1]() });
          else setPicking(local(at8(new Date(Date.now() + 86_400_000))));
        }}
      >
        <option value="" disabled>
          Send later
        </option>
        {LATER.map(([l], i) => (
          <option key={l} value={i}>
            {l}
          </option>
        ))}
        <option value="pick">Pick a time…</option>
      </select>
    </span>
  );
}

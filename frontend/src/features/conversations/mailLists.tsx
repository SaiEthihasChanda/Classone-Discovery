/** The mailbox as plain lists: the conversations (or what was sent) with bulk actions, and the other mail. */
import { useEffect, useRef, useState } from 'react';
import { api, type ThreadAction } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { ErrorBanner, Loading } from '../../components/common';
import type { MailBox, MailRow, OtherMail, OtherMailCategory, OtherMailOpened } from '../../types';
import { FilePills } from './filePreview';
import { useMail } from './mailContext';
import { LabelMenu, LabelTags } from './mailTools';
import { MailBody } from './richText';

const said = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

/** Like Gmail: the time today, the day this year, else the date. */
function shortWhen(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  return d.getFullYear() === now.getFullYear() ? d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

/** Rows ticked in a list. */
function usePicked(reset: string) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  useEffect(() => setPicked(new Set()), [reset]);
  return {
    picked,
    setPicked,
    toggle: (id: string) =>
      setPicked((cur) => {
        const next = new Set(cur);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
  };
}

function SelectAll({ ids, picked, onChange }: { ids: string[]; picked: Set<string>; onChange: (s: Set<string>) => void }) {
  return (
    <label className="switch-row">
      <input type="checkbox" checked={picked.size > 0 && picked.size === ids.length} onChange={(e) => onChange(new Set(e.target.checked ? ids : []))} />
      {picked.size ? `${picked.size} selected` : 'Select all'}
    </label>
  );
}

export function MailList({ box, q, label, tick, onOpen }: { box: MailBox; q: string; label: string; tick: number; onOpen: (person: string, threadId: string) => void }) {
  const { can } = useAuth();
  const { reloadLabels } = useMail();
  const [items, setItems] = useState<MailRow[] | null>(null);
  const [more, setMore] = useState(false);
  const { picked, setPicked, toggle } = usePicked(`${box}|${q}|${label}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const loaded = useRef(50);
  // Sent has a row per mail, while every action is on the whole conversation.
  const acting = can('sales') && box !== 'sent';

  useEffect(() => {
    setItems(null);
    loaded.current = 50;
  }, [box, q, label]);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(
      () =>
        api
          .mailList({ box, q, label, limit: Math.min(loaded.current, 200) })
          .then((r) => alive && (setItems(r.items), setMore(r.more), setError(null)))
          .catch((e) => alive && setError(said(e, 'Could not load'))),
      q ? 250 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // Read far back, the list stays as it is until something is done in it: refreshing would fold it up.
  }, [box, q, label, loaded.current > 200 ? 0 : tick, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    const last = items?.at(-1);
    if (!last) return;
    setBusy(true);
    try {
      const r = await api.mailList({ box, q, label, before: last.at });
      loaded.current = (items?.length ?? 0) + r.items.length;
      setItems((cur) => [...(cur ?? []), ...r.items]);
      setMore(r.more);
    } catch (e) {
      setError(said(e, 'Could not load'));
    } finally {
      setBusy(false);
    }
  };
  const run = async (ids: string[], what: { action?: ThreadAction; label?: string; on?: boolean }) => {
    setBusy(true);
    setError(null);
    try {
      let failed = 0;
      for (let i = 0; i < ids.length; i += 25) failed += (await api.mailBulk({ ids: ids.slice(i, i + 25), ...what })).failed;
      if (failed) setError(`${failed} could not be changed.`);
      setPicked(new Set());
    } catch (e) {
      setError(said(e, 'Could not do that'));
    } finally {
      setBusy(false);
      setReload((n) => n + 1);
      if (what.label) reloadLabels();
    }
  };
  const ids = [...picked];
  const away = box === 'archived' || box === 'snoozed';
  const actions: Array<[string, ThreadAction]> =
    box === 'trash'
      ? [['Restore', 'restore']]
      : [
          away ? ['Move to inbox', 'inbox'] : ['Archive', 'archive'],
          ['Mark read', 'read'],
          ['Mark unread', 'unread'],
          ['Spam', 'spam'],
          ['Delete', 'trash'],
        ];

  return (
    <div className="mail-list">
      {error && <ErrorBanner message={error} />}
      {!items && !error && <Loading />}
      {items?.length === 0 && <p className="muted">{q || label ? 'Nothing matches.' : 'Nothing here.'}</p>}
      {items && items.length > 0 && acting && (
        <div className="bulk-bar">
          <SelectAll ids={items.map((r) => r.threadId)} picked={picked} onChange={setPicked} />
          {picked.size > 0 && (
            <>
              {actions.map(([name, action]) => (
                <button key={action} className="btn btn-sm" disabled={busy} onClick={() => void run(ids, { action })}>
                  {name}
                </button>
              ))}
              {box !== 'trash' && <LabelMenu disabled={busy} onPick={(l, on) => void run(ids, { label: l, on })} />}
            </>
          )}
          {busy && <span className="muted small">Working…</span>}
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="other-mail-list">
          {items.map((r) => (
            <li key={r.id} data-nav tabIndex={-1} className={`mail-row${r.unread ? ' unread' : ''}${picked.has(r.threadId) ? ' picked' : ''}`}>
              {acting && (
                <>
                  <input type="checkbox" data-key="select" aria-label={`Select ${r.subject}`} checked={picked.has(r.threadId)} onChange={() => toggle(r.threadId)} />
                  {box !== 'trash' && (
                    <button className={`icon-btn star${r.starred ? ' on' : ''}`} data-key="star" aria-label={r.starred ? 'Remove star' : 'Star'} onClick={() => void run([r.threadId], { action: r.starred ? 'unstar' : 'star' })}>
                      {r.starred ? '★' : '☆'}
                    </button>
                  )}
                </>
              )}
              <button className="mail-open" data-key="open" onClick={() => onOpen(r.person, r.threadId)}>
                <span className="mail-who">
                  {box === 'sent' ? `To: ${r.name}` : r.name}
                  {r.messages > 1 && box !== 'sent' && <span className="muted"> {r.messages}</span>}
                </span>
                <span className="mail-what">
                  <LabelTags labels={r.labels} />
                  <span className="mail-subject">{r.subject}</span> <span className="muted">— {r.snippet}</span>
                </span>
                <span className="muted small mail-when">
                  {r.files > 0 && '📎 '}
                  {shortWhen(r.at)}
                </span>
              </button>
              {/* For the keyboard. */}
              {acting && box !== 'trash' && (
                <span hidden>
                  <button data-key="archive" onClick={() => void run([r.threadId], { action: away ? 'inbox' : 'archive' })} />
                  <button data-key="delete" onClick={() => void run([r.threadId], { action: 'trash' })} />
                  <button data-key="spam" onClick={() => void run([r.threadId], { action: 'spam' })} />
                  <button data-key="reply" onClick={() => onOpen(r.person, r.threadId)} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {more && (
        <button className="btn btn-sm" style={{ marginTop: 10 }} disabled={busy} onClick={() => void loadMore()}>
          Load older
        </button>
      )}
    </div>
  );
}

// --- Other mail -----------------------------------------------------------------------------------------

const CATEGORY_LABEL: Record<OtherMailCategory, string> = { promotion: 'Promotion', notification: 'Notification', spam: 'Spam' };

/** Promotions, notifications and spam: readable, never a conversation unless moved. "Always from…" teaches the sorter. */
export function OtherMailList({ q, tick, onOpen }: { q: string; tick: number; onOpen: (person: string, threadId: string) => void }) {
  const { can } = useAuth();
  const [category, setCategory] = useState<OtherMailCategory | ''>('');
  const [items, setItems] = useState<OtherMail[] | null>(null);
  const [counts, setCounts] = useState<Partial<Record<OtherMailCategory, number>>>({});
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const { picked, setPicked, toggle } = usePicked(`${category}|${q}`);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(
      () => {
        api
          .otherMail({ category: category || undefined, q })
          .then((r) => alive && (setItems(r.items), setCounts(r.counts), setMore(r.items.length === 50), setError(null)))
          .catch((e) => alive && setError(said(e, 'Could not load')));
      },
      q ? 250 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // Not on every tick once older ones were loaded: that would fold the list up.
  }, [category, q, (items?.length ?? 0) > 50 ? 0 : tick, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = async () => {
    const last = items?.at(-1);
    if (!last) return;
    try {
      const r = await api.otherMail({ category: category || undefined, q, before: last.receivedAt });
      setItems((cur) => [...(cur ?? []), ...r.items]);
      setMore(r.items.length === 50);
    } catch (e) {
      setError(said(e, 'Could not load'));
    }
  };
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setPicked(new Set());
      setReload((n) => n + 1);
    } catch (e) {
      setError(said(e, 'Could not do that'));
    } finally {
      setBusy(false);
    }
  };
  const remove = (ids: string[]) =>
    void run(async () => {
      for (let i = 0; i < ids.length; i += 100) await api.otherTrash(ids.slice(i, i + 100));
    });
  const keep = (m: OtherMail) =>
    void run(async () => {
      const r = await api.otherKeep(m.id);
      onOpen(r.person, r.threadId);
    });

  const total = (counts.promotion ?? 0) + (counts.notification ?? 0) + (counts.spam ?? 0);
  return (
    <div className="other-mail">
      <div className="chips-row" style={{ marginBottom: 10 }}>
        <button className={`chip${category === '' ? ' active' : ''}`} onClick={() => setCategory('')}>
          Everything · {total}
        </button>
        {(['promotion', 'notification', 'spam'] as const).map((c) => (
          <button key={c} className={`chip${category === c ? ' active' : ''}`} onClick={() => setCategory(c)}>
            {c === 'spam' ? 'Spam' : `${CATEGORY_LABEL[c]}s`} · {counts[c] ?? 0}
          </button>
        ))}
      </div>
      {error && <ErrorBanner message={error} />}
      {!items && !error && <Loading />}
      {items?.length === 0 && <p className="muted">{q ? 'Nothing matches.' : 'No other mail.'}</p>}
      {items && items.length > 0 && can('sales') && (
        <div className="bulk-bar">
          <SelectAll ids={items.map((i) => i.id)} picked={picked} onChange={setPicked} />
          {picked.size > 0 && (
            <button className="btn btn-sm" disabled={busy} onClick={() => remove([...picked])}>
              {busy ? 'Deleting…' : 'Delete'}
            </button>
          )}
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="other-mail-list">
          {items.map((m) => (
            <li key={m.id} data-nav tabIndex={-1} className={`other-mail-row${open === m.id ? ' open' : ''}`}>
              <div className="other-mail-line">
                {can('sales') && <input type="checkbox" data-key="select" aria-label={`Select ${m.subject}`} checked={picked.has(m.id)} onChange={() => toggle(m.id)} />}
                <button className="other-mail-head" data-key="open" onClick={() => setOpen(open === m.id ? null : m.id)}>
                  <span className={`other-cat other-cat-${m.category}`}>{CATEGORY_LABEL[m.category]}</span>
                  <span className="other-from">{m.fromName || m.from}</span>
                  <span className="other-subject">{m.subject || '(no subject)'}</span>
                  <span className="muted small other-when">{shortWhen(m.receivedAt)}</span>
                </button>
              </div>
              {can('sales') && (
                <span hidden>
                  <button data-key="delete" onClick={() => remove([m.id])} />
                  <button data-key="reply" onClick={() => keep(m)} />
                </span>
              )}
              {open === m.id && <OtherMailBody m={m} busy={busy} onKeep={() => keep(m)} onDelete={() => remove([m.id])} onGenuine={(scope) => void run(() => api.markSender(m.from, 'genuine', scope))} />}
            </li>
          ))}
        </ul>
      )}
      {more && (
        <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => void loadMore()}>
          Load older
        </button>
      )}
    </div>
  );
}

function OtherMailBody({ m, busy, onKeep, onDelete, onGenuine }: { m: OtherMail; busy: boolean; onKeep: () => void; onDelete: () => void; onGenuine: (scope: 'sender' | 'domain') => void }) {
  const { can } = useAuth();
  const [opened, setOpened] = useState<OtherMailOpened | null>(null);
  const [left, setLeft] = useState<string | null>(null);
  const loading = useRef<Promise<OtherMailOpened>>();
  const load = () => (loading.current ??= api.otherMailOpen(m.id));
  useEffect(() => {
    let alive = true;
    load()
      .then((r) => alive && setOpened(r))
      .catch(() => {}); // its text is already there
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.id]);
  const way = opened?.unsubscribe;
  const unsubscribe = async () => {
    if (!way) return;
    if (way.link) {
      window.open(way.link, '_blank', 'noopener,noreferrer');
      return;
    }
    if (!window.confirm(`Unsubscribe from ${m.fromName || m.from}?`)) return;
    setLeft('Unsubscribing…');
    try {
      // The sender's own one-click address (RFC 8058); it does not say whether it worked.
      if (way.post) await fetch(way.post, { method: 'POST', mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer', body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }) });
      else await api.otherUnsubscribe(m.id);
      setLeft('Asked to unsubscribe. It can take a few days.');
    } catch {
      setLeft('Could not reach them.');
    }
  };
  return (
    <div className="other-mail-body">
      <div className="muted small">
        {m.from}
        {m.reason ? ` · ${m.reason}` : ''}
      </div>
      <MailBody id={`other:${m.id}`} text={m.bodyText || '(empty)'} load={() => load().then((r) => r.html)} />
      {opened && <FilePills files={opened.attachments} load={(i) => api.otherAttachment(m.id, i)} />}
      {can('sales') && (
        <>
          <div className="chips-row">
            <button className="btn btn-sm btn-primary" disabled={busy} onClick={onKeep} title="Moves this mail to the conversations, where you can answer it. The sender's other mail stays here.">
              Reply
            </button>
            <button className="btn btn-sm" disabled={busy} onClick={onDelete}>
              Delete
            </button>
            {way && !left && (
              <button className="btn btn-sm" onClick={() => void unsubscribe()}>
                Unsubscribe
              </button>
            )}
            {left && <span className="muted small">{left}</span>}
          </div>
          <div className="chips-row">
            <span className="muted small">Sorted wrong? Keep in Conversations:</span>
            <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onGenuine('sender')}>
              this sender
            </button>
            <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onGenuine('domain')}>
              everyone at @{m.from.split('@')[1]}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

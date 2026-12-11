/** Mail settings: the signature, saved replies, out-of-office replies and the keyboard shortcuts. */
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import { ErrorBanner } from '../../components/common';
import { Modal, Segmented } from '../../components/ui';
import type { SavedReply, Vacation } from '../../types';
import { useMail } from './mailContext';
import { cleanHtml, EMPTY, RichEditor, type RichValue } from './richText';
import { SHORTCUTS } from './shortcuts';

export type SettingsTab = 'signature' | 'replies' | 'away' | 'keys';
const TABS: Array<{ key: SettingsTab; label: string }> = [
  { key: 'signature', label: 'Signature' },
  { key: 'replies', label: 'Saved replies' },
  { key: 'away', label: 'Out of office' },
  { key: 'keys', label: 'Shortcuts' },
];
const said = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

export function MailSettings({ tab: first, onClose }: { tab: SettingsTab; onClose: () => void }) {
  const [tab, setTab] = useState(first);
  return (
    <Modal onClose={onClose}>
      <h2 style={{ marginTop: 0 }}>Mail settings</h2>
      <div className="settings-tabs">
        <Segmented label="Mail settings" items={TABS} value={tab} onChange={setTab} />
      </div>
      {tab === 'signature' ? <Signature onClose={onClose} /> : tab === 'replies' ? <Replies onClose={onClose} /> : tab === 'away' ? <Away onClose={onClose} /> : <Keys onClose={onClose} />}
    </Modal>
  );
}

/** One page of the settings; saving closes it. */
function Page({ about, ready, error: problem, onSave, onClose, children }: { about: string; ready: boolean; error?: string | null; onSave: () => Promise<unknown>; onClose: () => void; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave();
      onClose();
    } catch (e) {
      setError(said(e, 'Could not save'));
      setBusy(false);
    }
  };
  return (
    <>
      <p className="muted small">{about}</p>
      {(error ?? problem) && <ErrorBanner message={(error ?? problem)!} />}
      {children}
      <div className="foot-row">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={busy || !ready} onClick={() => void save()}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </>
  );
}

function Signature({ onClose }: { onClose: () => void }) {
  const [value, setValue] = useState<RichValue | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .signature()
      .then((r) => setValue(r.signature ?? EMPTY))
      .catch((e) => setError(said(e, 'Could not load')));
  }, []);
  return (
    <Page
      about="Added under every mail you send from here: new messages, replies, forwards and AI drafts you approve. Not under automatic mail or campaigns. Leave it empty for none."
      error={error}
      ready={value !== null}
      onSave={() => api.setSignature({ html: cleanHtml(value!.html, true), text: value!.text.trim() })}
      onClose={onClose}
    >
      {value ? <RichEditor value={value} onChange={setValue} placeholder="Your name, title, phone, logo…" autoFocus images plain /> : !error && <p className="muted">Loading…</p>}
    </Page>
  );
}

function Replies({ onClose }: { onClose: () => void }) {
  const { replies, saveReplies } = useMail();
  const [items, setItems] = useState<SavedReply[]>(replies);
  const [at, setAt] = useState<number | null>(null);
  const current = at === null ? undefined : items[at];
  const patch = (p: Partial<SavedReply>) => setItems(items.map((r, i) => (i === at ? { ...r, ...p } : r)));
  const ready = items.every((r) => r.name.trim() && r.text.trim());
  return (
    <Page
      about="Text you send often. Put one into a mail from the menu above the text box."
      ready={ready}
      onSave={() => saveReplies(items.map((r) => ({ name: r.name.trim(), html: cleanHtml(r.html), text: r.text.trim() })))}
      onClose={onClose}
    >
      <div className="chips-row" style={{ marginBottom: 12 }}>
        {items.map((r, i) => (
          <button key={i} className={`chip${at === i ? ' active' : ''}`} onClick={() => setAt(i)}>
            {r.name || 'Untitled'}
          </button>
        ))}
        <button className="chip" onClick={() => (setItems([...items, { name: '', html: '', text: '' }]), setAt(items.length))}>
          + New
        </button>
      </div>
      {current && (
        <div key={at} style={{ display: 'grid', gap: 10 }}>
          <label className="field" style={{ margin: 0 }}>
            <span>Name</span>
            <input value={current.name} maxLength={80} onChange={(e) => patch({ name: e.target.value })} autoFocus />
          </label>
          <RichEditor value={current} onChange={patch} placeholder="The text" rows={6} plain />
          <div>
            <button className="btn btn-sm btn-ghost" onClick={() => (setItems(items.filter((_, i) => i !== at)), setAt(null))}>
              Remove
            </button>
          </div>
        </div>
      )}
      {!ready && <p className="muted small">Give each one a name and some text.</p>}
    </Page>
  );
}

function Away({ onClose }: { onClose: () => void }) {
  const [v, setV] = useState<Vacation | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .vacation()
      .then((r) => setV(r.vacation ?? { on: false, html: '', text: '' }))
      .catch((e) => setError(said(e, 'Could not load')));
  }, []);
  return (
    <Page
      about="Answers new mail while you are away: once to each person every four days, never to newsletters or automatic mail. Their mail still waits for you in Needs you."
      error={error}
      ready={v !== null && (!v.on || Boolean(v.text.trim()))}
      onSave={() => api.setVacation({ on: v!.on, from: v!.from, until: v!.until, html: cleanHtml(v!.html), text: v!.text.trim() })}
      onClose={onClose}
    >
      {v ? (
        <div style={{ display: 'grid', gap: 10 }}>
          <label className="switch-row">
            <input type="checkbox" checked={v.on} onChange={(e) => setV({ ...v, on: e.target.checked })} />
            Out-of-office replies on
          </label>
          <div className="chips-row">
            <label className="field" style={{ margin: 0 }}>
              <span>First day (optional)</span>
              <input type="date" value={v.from ?? ''} onChange={(e) => setV({ ...v, from: e.target.value || undefined })} />
            </label>
            <label className="field" style={{ margin: 0 }}>
              <span>Last day (optional)</span>
              <input type="date" value={v.until ?? ''} min={v.from} onChange={(e) => setV({ ...v, until: e.target.value || undefined })} />
            </label>
          </div>
          <RichEditor value={v} onChange={(r) => setV({ ...v, ...r })} placeholder="I am away until … For anything urgent, write to …" plain />
        </div>
      ) : (
        !error && <p className="muted">Loading…</p>
      )}
    </Page>
  );
}

function Keys({ onClose }: { onClose: () => void }) {
  return (
    <>
      <dl className="keys">
        {SHORTCUTS.map(([key, what]) => (
          <div key={key}>
            <dt>
              <kbd>{key}</kbd>
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
      <div className="foot-row">
        <button className="btn" onClick={onClose}>
          Close
        </button>
      </div>
    </>
  );
}

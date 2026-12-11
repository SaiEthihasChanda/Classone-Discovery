/**
 * What goes on a mail besides its text: reply-all, Cc, Bcc and attached files. One hook holds it, one
 * component shows it, and every place that writes a mail (reply box, queue card, new message) uses both.
 */
import { useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { api, type MailExtrasInput } from '../../api/client';
import type { ReplyRecipients, SavedDraft } from '../../types';

/** Gmail's limit for all files on one mail. */
const MAX_BYTES = 25 * 1024 * 1024;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface AttachedFile {
  key: number;
  name: string;
  size: number;
  /** The upload's id, once it is on the server. */
  id?: string;
  error?: string;
}

export const fileSize = (bytes?: number): string => (!bytes ? '' : bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

let nextKey = 1;

export function useMailExtras(saved?: SavedDraft) {
  const [replyAll, setReplyAll] = useState(saved?.replyAll ?? false);
  const [cc, setCc] = useState<string[]>(saved?.cc ?? []);
  const [bcc, setBcc] = useState<string[]>(saved?.bcc ?? []);
  const [files, setFiles] = useState<AttachedFile[]>(() => (saved?.files ?? []).map((f) => ({ key: nextKey++, ...f })));

  const patch = (key: number, p: Partial<AttachedFile>) => setFiles((cur) => cur.map((f) => (f.key === key ? { ...f, ...p } : f)));
  const add = (list: Iterable<File>) => {
    let total = files.reduce((n, f) => n + (f.error ? 0 : f.size), 0);
    for (const file of list) {
      const key = nextKey++;
      const tooBig = total + file.size > MAX_BYTES;
      setFiles((cur) => [...cur, { key, name: file.name, size: file.size, error: tooBig ? 'Over 25 MB together: too big for Gmail' : undefined }]);
      if (tooBig) continue;
      total += file.size;
      api
        .uploadAttachment(file)
        .then((r) => patch(key, { id: r.id }))
        .catch((e) => patch(key, { error: e instanceof Error ? e.message : 'Could not upload' }));
    }
  };

  const uploading = files.some((f) => !f.id && !f.error);
  const problem = files.some((f) => f.error) ? 'Remove the file that could not be attached.' : [...cc, ...bcc].some((a) => !EMAIL.test(a)) ? 'One of the addresses is not valid.' : null;
  return {
    replyAll,
    setReplyAll,
    cc,
    setCc,
    bcc,
    setBcc,
    files,
    add,
    remove: (key: number) => setFiles((cur) => cur.filter((f) => f.key !== key)),
    uploading,
    problem,
    /** Not ready to send yet: a file is uploading, or something has to be put right first. */
    blocked: uploading || problem !== null,
    payload: (): MailExtrasInput => ({
      ...(replyAll ? { replyAll } : {}),
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(files.length ? { attachments: files.flatMap((f) => (f.id ? [f.id] : [])) } : {}),
    }),
    /** For saving an unsent mail. */
    snapshot: () => ({ replyAll, cc, bcc, files: files.flatMap((f) => (f.id ? [{ id: f.id, name: f.name, size: f.size }] : [])) }),
    clear: () => (setReplyAll(false), setCc([]), setBcc([]), setFiles([])),
  };
}

export type MailExtrasState = ReturnType<typeof useMailExtras>;

/** Files dropped on, or pasted into, the box being written in are attached. */
export function DropZone({ x, children }: { x: MailExtrasState; children: ReactNode }) {
  const [over, setOver] = useState(false);
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  return (
    <div
      className={`drop-zone${over ? ' over' : ''}`}
      onDragOver={(e) => hasFiles(e) && (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setOver(false);
        x.add(e.dataTransfer.files);
      }}
      onPaste={(e: ClipboardEvent) => {
        // Copied from Word or Excel, text comes with a picture of itself: that is a text paste.
        if (!e.clipboardData.files.length || e.clipboardData.types.includes('text/plain')) return;
        e.preventDefault();
        x.add(e.clipboardData.files);
      }}
    >
      {children}
    </div>
  );
}

/** Who a reply goes to, Cc/Bcc, and the files. Without `reply` (a new message) only Cc/Bcc and files. */
export function MailExtras({ x, reply }: { x: MailExtrasState; reply?: ReplyRecipients }) {
  const [copies, setCopies] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const showCopies = copies || x.cc.length > 0 || x.bcc.length > 0;
  return (
    <div className="mail-extras">
      {reply?.to && (
        <div className="reply-to small">
          <span className="muted">
            To <strong>{reply.name && reply.name !== reply.to ? `${reply.name} <${reply.to}>` : reply.to}</strong>
          </span>
          {reply.cc.length > 0 && (
            <label className="switch-row">
              <input type="checkbox" checked={x.replyAll} onChange={(e) => x.setReplyAll(e.target.checked)} />
              Reply all: also {reply.cc.join(', ')}
            </label>
          )}
        </div>
      )}
      {showCopies && (
        <>
          <AddressField label="Cc" value={x.cc} onChange={x.setCc} />
          <AddressField label="Bcc" value={x.bcc} onChange={x.setBcc} />
        </>
      )}
      {x.files.length > 0 && (
        <div className="attach-list">
          {x.files.map((f) => (
            <span key={f.key} className={`file-pill${f.error ? ' bad' : ''}`} title={f.error}>
              📎 {f.name} <span className="muted">{f.error ?? (f.id ? fileSize(f.size) : 'uploading…')}</span>
              <button type="button" className="pill-x" onClick={() => x.remove(f.key)} aria-label={`Remove ${f.name}`}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => picker.current?.click()}>
          📎 Attach files
        </button>
        {!showCopies && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCopies(true)}>
            Cc / Bcc
          </button>
        )}
        {x.problem && <span className="small" style={{ color: 'var(--danger)' }}>{x.problem}</span>}
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            x.add([...(e.target.files ?? [])]);
            e.target.value = ''; // the same file can be picked again after removing it
          }}
        />
      </div>
    </div>
  );
}

/** Email addresses as chips. Enter, comma, space or leaving the field adds what was typed; people already written to are suggested. */
export function AddressField({ label, value, onChange, autoFocus }: { label: string; value: string[]; onChange: (v: string[]) => void; autoFocus?: boolean }) {
  const [text, setText] = useState('');
  const [known, setKnown] = useState<Array<{ email: string; name: string }>>([]);
  const listId = `addr-${label.toLowerCase()}`;
  const commit = (raw: string) => {
    const found = raw
      .split(/[,;\s]+/)
      .map((s) => s.replace(/[<>"]/g, '').trim().toLowerCase())
      .filter(Boolean);
    // Pasted as 'Name <a@b.c>': keep the addresses, not the names.
    const list = found.some((a) => a.includes('@')) ? found.filter((a) => a.includes('@')) : found;
    if (list.length) onChange([...new Set([...value, ...list])]);
    setText('');
  };
  return (
    <div className="addr-field">
      <span className="addr-label">{label}</span>
      {value.map((a) => (
        <span key={a} className={`addr-chip${EMAIL.test(a) ? '' : ' bad'}`}>
          {a}
          <button type="button" className="pill-x" onClick={() => onChange(value.filter((v) => v !== a))} aria-label={`Remove ${a}`}>
            ×
          </button>
        </span>
      ))}
      <input
        value={text}
        list={listId}
        autoFocus={autoFocus}
        inputMode="email"
        autoCapitalize="none"
        aria-label={label}
        placeholder={value.length ? '' : 'name@institute.ac.in'}
        onFocus={() => {
          if (!known.length) void api.people('all', '', 500).then((r) => setKnown(r.items)).catch(() => {});
        }}
        onChange={(e) => {
          const v = e.target.value;
          if (known.some((k) => k.email === v) || /[,;\n]/.test(v)) commit(v);
          else setText(v);
        }}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || (e.key === ' ' && EMAIL.test(text))) && text.trim()) {
            e.preventDefault();
            commit(text);
          } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => text.trim() && commit(text)}
      />
      <datalist id={listId}>
        {known.map((k) => (
          <option key={k.email} value={k.email}>
            {k.name}
          </option>
        ))}
      </datalist>
    </div>
  );
}

export const allValid = (list: string[]): boolean => list.length > 0 && list.every((a) => EMAIL.test(a));

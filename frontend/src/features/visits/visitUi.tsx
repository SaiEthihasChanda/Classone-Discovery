/** Shared pieces for visits: status labels, the history list, and the "record what they said" dialog. */
import { useState } from 'react';
import { api } from '../../api/client';
import { ErrorBanner } from '../../components/common';
import { Modal } from '../../components/ui';
import type { InterestDetails, RequestAction, RequestStatus, VisitRequest } from '../../types';

export const STATUS: Record<RequestStatus, { label: string; cls: string }> = {
  waiting: { label: 'Waiting', cls: 'waiting' },
  planned: { label: 'On a trip — not told yet', cls: 'planned' },
  invited: { label: 'Told — no answer yet', cls: 'invited' },
  confirmed: { label: 'Confirmed', cls: 'confirmed' },
  declined: { label: "Can't make it — waiting", cls: 'declined' },
  met: { label: 'Met', cls: 'met' },
  not_met: { label: 'Not met — waiting', cls: 'declined' },
  withdrawn: { label: 'No longer wants a visit', cls: 'withdrawn' },
};
export const SOURCE: Record<VisitRequest['source'], string> = { interest_page: 'Interest page', email: 'Email', website_enquiry: 'Website enquiry', team: 'Added by the team' };
const VIA: Record<string, string> = { web: 'online', email: 'by email', phone: 'by phone', app: 'in the app', system: 'by the app' };

export function RequestStatusPill({ r }: { r: VisitRequest }) {
  return (
    <span className={`rstat ${STATUS[r.status].cls}`}>
      {STATUS[r.status].label}
      {r.answeredByPhone && (r.status === 'confirmed' || r.status === 'declined') ? ' · by phone' : ''}
    </span>
  );
}

export const fmtDate = (d: string | Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
export const fmtRange = (a: string, b: string) => (fmtDate(a) === fmtDate(b) ? new Date(a).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }) : `${fmtDate(a)} – ${fmtDate(b)}`);
export const waitedFor = (d: string) => {
  const days = Math.floor((Date.now() - new Date(d).getTime()) / 86_400_000);
  return days < 1 ? 'today' : days < 14 ? `${days} day${days === 1 ? '' : 's'}` : `${Math.floor(days / 7)} weeks`;
};

export function History({ r }: { r: VisitRequest }) {
  return (
    <ol className="vhistory">
      {[...r.history].reverse().map((h, i) => (
        <li key={i}>
          <span className="muted small">{new Date(h.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span> {h.action} <span className={`via ${h.via}`}>{VIA[h.via]}</span>
          {h.byName || h.by ? <span className="muted small"> · {h.byName ?? h.by}</span> : null}
          {h.note && <div className="small vhist-note">“{h.note}”</div>}
        </li>
      ))}
    </ol>
  );
}

/** Which changes make sense now. */
export function actionsFor(r: VisitRequest): Array<{ action: RequestAction; label: string }> {
  const onTrip = Boolean(r.tripId) && ['planned', 'invited', 'confirmed', 'declined'].includes(r.status);
  const out: Array<{ action: RequestAction; label: string }> = [];
  if (onTrip && r.status !== 'confirmed') out.push({ action: 'confirm', label: 'Confirmed they can meet' });
  if (onTrip && r.status !== 'declined') out.push({ action: 'decline', label: "Can't make this trip" });
  if (['waiting', 'planned', 'invited', 'declined', 'not_met'].includes(r.status)) out.push({ action: 'preferred_weeks', label: 'Wants another week' });
  if (r.status === 'confirmed' || r.status === 'invited') out.push({ action: 'met', label: 'Met' }, { action: 'not_met', label: 'Not met' });
  if (r.status !== 'withdrawn' && r.status !== 'met') out.push({ action: 'withdraw', label: 'No longer wants a visit' });
  if (r.status === 'withdrawn' || r.status === 'met') out.push({ action: 'reopen', label: 'Wants a visit again' });
  out.push({ action: 'edit', label: 'Correct details' });
  return out;
}

/** Record a change — usually what the customer said on the phone. */
export function ActionDialog({ r, initial, onClose, onDone }: { r: VisitRequest; initial?: RequestAction; onClose: () => void; onDone: (r: VisitRequest) => void }) {
  const options = actionsFor(r);
  const [action, setAction] = useState<RequestAction>(initial ?? options[0]!.action);
  const [via, setVia] = useState<'phone' | 'app' | 'email'>('phone');
  const [note, setNote] = useState('');
  const [weeks, setWeeks] = useState(r.preferredWeeks ?? '');
  const [sendEmail, setSendEmail] = useState(false);
  const [d, setD] = useState<InterestDetails>({ name: r.name, email: r.email ?? '', phone: r.phone ?? '', institution: r.institution ?? '', department: r.department ?? '', address: r.address ?? '', city: r.city ?? '', state: r.state ?? '', pincode: r.pincode ?? '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await api.visitAction(r.id, { action, via: ['met', 'not_met', 'edit'].includes(action) ? 'app' : via, note: note.trim() || undefined, sendEmail: action === 'confirm' && via === 'phone' ? sendEmail : undefined, preferredWeeks: action === 'preferred_weeks' ? weeks : undefined, details: action === 'edit' ? d : undefined }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };
  const field = (k: keyof InterestDetails, label: string) => (
    <label className="field">
      {label}
      <input value={(d[k] as string) ?? ''} onChange={(e) => setD({ ...d, [k]: e.target.value })} />
    </label>
  );
  return (
    <Modal onClose={onClose}>
      <h2>{r.name}</h2>
      <p className="muted small" style={{ marginTop: 0 }}>
        {[r.institution, [r.city, r.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ')} · <RequestStatusPill r={r} />
      </p>
      {error && <ErrorBanner message={error} />}
      <div className="field">
        What happened
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {options.map((o) => (
            <button key={o.action} className={`chip${action === o.action ? ' active' : ''}`} onClick={() => setAction(o.action)}>
              {o.label}
            </button>
          ))}
        </div>
      </div>
      {action !== 'edit' && action !== 'met' && action !== 'not_met' && (
        <div className="field">
          How did they tell us?
          <div className="row" style={{ gap: 6 }}>
            {(['phone', 'email', 'app'] as const).map((v) => (
              <button key={v} className={`chip${via === v ? ' active' : ''}`} onClick={() => setVia(v)}>
                {v === 'phone' ? '📞 Phone call' : v === 'email' ? 'Email' : 'In person / other'}
              </button>
            ))}
          </div>
        </div>
      )}
      {action === 'preferred_weeks' && (
        <label className="field">
          Weeks that suit them
          <input value={weeks} onChange={(e) => setWeeks(e.target.value)} placeholder="e.g. after 15 January" />
          <span className="muted small">If they are on a trip they cannot make, they go back on the waiting list for a later one.</span>
        </label>
      )}
      {action === 'edit' && (
        <div className="edit-grid">
          {field('name', 'Name')}
          {field('email', 'Email')}
          {field('phone', 'Phone')}
          {field('institution', 'Institute')}
          {field('department', 'Department')}
          {field('address', 'Address')}
          {field('city', 'City')}
          {field('state', 'State')}
          {field('pincode', 'PIN code')}
        </div>
      )}
      <label className="field">
        {action === 'met' || action === 'not_met' ? 'How it went / why not' : 'Note (what they said)'}
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      {action === 'confirm' && via === 'phone' && r.email && (
        <label className="row small" style={{ gap: 8, margin: '0 0 12px', fontWeight: 400 }}>
          <input type="checkbox" checked={sendEmail} onChange={(e) => setSendEmail(e.target.checked)} style={{ width: 'auto' }} /> Also email them a short written confirmation of the date
        </label>
      )}
      {via === 'phone' && action !== 'edit' && <p className="muted small">Recorded as “by phone” under your name. No confirmation emails or reminders go to them for this trip.</p>}
      <div className="modal-foot">
        <span />
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={onClose}>
            Close
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
      <h3 className="section-title" style={{ marginTop: 18 }}>
        History
      </h3>
      <History r={r} />
    </Modal>
  );
}

/** Add someone who wants a visit — a lead (by id) or someone new — often after a phone call. */
export function NewRequestDialog({ lead, onClose, onDone }: { lead?: { id: string; name: string }; onClose: () => void; onDone: () => void }) {
  const [d, setD] = useState<InterestDetails>({ name: '', email: '', phone: '', institution: '', department: '', address: '', city: '', state: '', pincode: '', interest: '', preferredWeeks: '' });
  const [via, setVia] = useState<'phone' | 'app'>('phone');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const clean = Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v === 'string' && v.trim())) as InterestDetails;
      await api.addVisitRequest({ ...clean, leadId: lead?.id, via, note: note.trim() || undefined });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
      setBusy(false);
    }
  };
  const field = (k: keyof InterestDetails, label: string, req = false) => (
    <label className="field">
      {label}
      {req && ' *'}
      <input value={(d[k] as string) ?? ''} onChange={(e) => setD({ ...d, [k]: e.target.value })} />
    </label>
  );
  return (
    <Modal onClose={onClose}>
      <h2>{lead ? `${lead.name} wants a visit` : 'New visit request'}</h2>
      <p className="muted small" style={{ marginTop: 0 }}>
        {lead ? 'Their details come from the CRM; add anything new below (it fills in what the CRM is missing).' : 'Someone new becomes a lead to review.'}
      </p>
      {error && <ErrorBanner message={error} />}
      <div className="edit-grid">
        {!lead && field('name', 'Name', true)}
        {!lead && field('email', 'Email')}
        {field('phone', 'Phone')}
        {field('institution', 'Institute')}
        {field('department', 'Department')}
        {field('address', 'Address')}
        {field('city', 'City')}
        {field('state', 'State')}
        {field('pincode', 'PIN code')}
        {field('preferredWeeks', 'Weeks that suit them')}
      </div>
      <label className="field">
        What they want to see
        <textarea rows={2} value={d.interest} onChange={(e) => setD({ ...d, interest: e.target.value })} />
      </label>
      <div className="field">
        How did they ask?
        <div className="row" style={{ gap: 6 }}>
          <button className={`chip${via === 'phone' ? ' active' : ''}`} onClick={() => setVia('phone')}>
            📞 Phone call
          </button>
          <button className={`chip${via === 'app' ? ' active' : ''}`} onClick={() => setVia('app')}>
            In person / other
          </button>
        </div>
      </div>
      <label className="field">
        Note
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="modal-foot">
        <span className="muted small">If the city is left empty, it is looked up from the institute.</span>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Add to the waiting list'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

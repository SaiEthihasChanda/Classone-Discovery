import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import { api } from '../../api/client';
import { ErrorBanner } from '../../components/common';
import { useAsync } from '../../hooks/useAsync';
import type { Conference, ConferenceCapture } from '../../types';

/** The visitor form's public address: the website, even when staff are in the Android app. */
export const formUrl = (token: string) => `${Capacitor.isNativePlatform() ? 'https://classone-conferences.web.app' : location.origin}/f/${token}`;

const EMPTY = { name: '', email: '', phone: '', institution: '', department: '', designation: '', interestedIn: '', note: '' };

/**
 * Conferences: define one, switch it on while the team is at the stall, then capture each interested
 * person with notes. Everyone captured lands in the CRM waiting for approval.
 */
export function ConferencesPage() {
  const navigate = useNavigate();
  const { data, error, reload } = useAsync(() => api.conferences(), []);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: '', venue: '', city: '', startsOn: '', endsOn: '', notes: '' });
  const [err, setErr] = useState<string | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const c = await api.createConference({ ...draft, startsOn: draft.startsOn || undefined, endsOn: draft.endsOn || undefined, active: true });
      setAdding(false);
      setDraft({ name: '', venue: '', city: '', startsOn: '', endsOn: '', notes: '' });
      await reload();
      setOpenId(c.id);
    } catch (x) {
      setErr(x instanceof Error ? x.message : 'Could not create');
    }
  }

  const items = data?.items ?? [];
  const open = items.find((c) => c.id === openId);

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Conferences</h1>
          <p>Turn a conference on while you are at the stall, and note down everyone who shows interest. They go to the CRM for approval.</p>
        </div>
        <button className="btn btn-primary" onClick={() => setAdding((v) => !v)}>
          {adding ? 'Cancel' : 'New conference'}
        </button>
      </div>
      {(error || err) && <ErrorBanner message={String(err ?? error)} />}

      {adding && (
        <form className="card card-pad" onSubmit={create} style={{ maxWidth: 760, marginBottom: 16 }}>
          <div className="form-grid">
            <label className="field"><span>Name *</span><input required value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label className="field"><span>Venue</span><input value={draft.venue} onChange={(e) => setDraft({ ...draft, venue: e.target.value })} /></label>
            <label className="field"><span>City</span><input value={draft.city} onChange={(e) => setDraft({ ...draft, city: e.target.value })} /></label>
            <label className="field"><span>Starts</span><input type="date" value={draft.startsOn} onChange={(e) => setDraft({ ...draft, startsOn: e.target.value })} /></label>
            <label className="field"><span>Ends</span><input type="date" value={draft.endsOn} onChange={(e) => setDraft({ ...draft, endsOn: e.target.value })} /></label>
          </div>
          <label className="field"><span>Notes</span><textarea rows={2} value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} /></label>
          <button className="btn btn-primary" type="submit">Create and switch on</button>
        </form>
      )}

      <div className="card card-pad" style={{ marginBottom: 16 }}>
        {items.length === 0 && <p>No conferences yet.</p>}
        {items.map((c) => (
          <div key={c.id} className="conf-row">
            <div className="conf-row-main">
              <strong>{c.name}</strong> {c.active && <span className="badge">On now</span>}
              <div style={{ opacity: 0.7, fontSize: 13 }}>
                {[c.venue, c.city, c.startsOn && new Date(c.startsOn).toLocaleDateString()].filter(Boolean).join(' · ')} · {c.captured} captured
              </div>
            </div>
            {c.token && <button className="btn" onClick={() => void navigator.clipboard.writeText(formUrl(c.token!)).then(() => setErr(null))} title={formUrl(c.token)}>Copy form link</button>}
            {c.token && c.active && <button className="btn" onClick={() => navigate(`/f/${c.token}?kiosk=1`)} title="Hand this device to visitors: the form fills the screen and resets after each one">Visitor mode</button>}
            <button className="btn" onClick={async () => { await api.updateConference(c.id, { active: !c.active }); await reload(); }}>{c.active ? 'Switch off' : 'Switch on'}</button>
            <button className="btn btn-primary" onClick={() => setOpenId(openId === c.id ? null : c.id)}>{openId === c.id ? 'Close' : 'Open'}</button>
          </div>
        ))}
      </div>

      {open && <Capture conference={open} onSaved={reload} />}
    </>
  );
}

function Capture({ conference, onSaved }: { conference: Conference; onSaved: () => void }) {
  const [form, setForm] = useState(EMPTY);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const { data, reload } = useAsync(() => api.conferenceCaptures(conference.id), [conference.id]);
  const set = (k: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setMsg(null);
    try {
      const r = await api.captureConference(conference.id, {
        ...form,
        interestedIn: form.interestedIn.split(',').map((s) => s.trim()).filter(Boolean),
      });
      setMsg(r.created ? 'Saved. Added to the CRM, waiting for approval.' : 'Saved. Already in the CRM, note added to their record.');
      setForm(EMPTY);
      void reload();
      onSaved();
    } catch (x) {
      setErr(x instanceof Error ? x.message : 'Could not save');
    }
  }

  return (
    <div className="card card-pad">
      <h2 style={{ marginTop: 0 }}>{conference.name}: add a person</h2>
      {msg && <div className="alert alert-info">{msg}</div>}
      {err && <ErrorBanner message={err} />}
      <form onSubmit={save} style={{ maxWidth: 760 }}>
        <div className="form-grid">
          <label className="field"><span>Name *</span><input required value={form.name} onChange={set('name')} /></label>
          <label className="field"><span>Email</span><input type="email" value={form.email} onChange={set('email')} /></label>
          <label className="field"><span>Phone</span><input value={form.phone} onChange={set('phone')} /></label>
          <label className="field"><span>Designation</span><input value={form.designation} onChange={set('designation')} /></label>
          <label className="field"><span>Institution</span><input value={form.institution} onChange={set('institution')} /></label>
          <label className="field"><span>Department</span><input value={form.department} onChange={set('department')} /></label>
        </div>
        <label className="field"><span>Interested in (comma separated)</span><input value={form.interestedIn} onChange={set('interestedIn')} placeholder="Sample prep, HPLC" /></label>
        <label className="field"><span>Notes and comments</span><textarea rows={3} value={form.note} onChange={set('note')} /></label>
        <p style={{ opacity: 0.7, fontSize: 13 }}>An email or a phone number is needed.</p>
        <button className="btn btn-primary" type="submit">Save</button>
      </form>

      <h3>Captured here ({data?.items.length ?? 0})</h3>
      {(data?.items ?? []).map((c: ConferenceCapture) => (
        <div key={c.leadId} style={{ padding: '6px 0', borderBottom: '1px solid var(--line, #e5e7eb)' }}>
          <strong>{c.name}</strong> · {c.institution ?? 'no institution'} · {c.email ?? c.phone} <span className="badge">{c.status === 'pending_review' ? 'awaiting approval' : c.status}</span>
          {c.note && <div style={{ opacity: 0.75, fontSize: 13 }}>{c.note}</div>}
        </div>
      ))}
    </div>
  );
}

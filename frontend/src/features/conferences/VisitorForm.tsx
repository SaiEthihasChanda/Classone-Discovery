import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../api/client';
import { useAsync } from '../../hooks/useAsync';

const EMPTY = { name: '', email: '', phone: '', designation: '', institution: '', department: '', interestedIn: '', note: '', website: '' };

/** What a stall visitor sees: the form, then a thank-you. No navigation, no sign-in, nothing else. */
export function VisitorForm() {
  const { token = '' } = useParams<{ token: string }>();
  // Visitor mode: the stall's own phone or tablet, handed to one visitor after another.
  const kiosk = useSearchParams()[0].get('kiosk') === '1';
  const navigate = useNavigate();
  const { data, error } = useAsync(() => api.conferenceForm(token), [token]);
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const next = () => {
    setForm(EMPTY);
    setDone(false);
    window.scrollTo(0, 0);
  };
  // In visitor mode the thank-you clears itself for the next person.
  useEffect(() => {
    if (!kiosk || !done) return;
    const t = setTimeout(next, 8000);
    return () => clearTimeout(t);
  }, [kiosk, done]);
  const set = (k: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!form.email.trim() && !form.phone.trim()) return setErr('Please give an email or a phone number so we can get back to you.');
    setBusy(true);
    try {
      await api.submitConferenceForm(token, { ...form, interestedIn: form.interestedIn.split(',').map((s) => s.trim()).filter(Boolean) });
      setDone(true);
    } catch (x) {
      setErr(x instanceof Error ? x.message : 'Could not send. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-card" style={{ maxWidth: 560, width: '100%', textAlign: 'left' }}>
        <img src="/brand/conf-app-icon.svg" alt="" className="auth-logo" />
        {error && <p>This form link is not valid.</p>}
        {data && !data.open && <><h1>{data.name}</h1><p className="muted">This form is closed. Thank you for visiting us.</p></>}
        {data?.open && done && (
          <>
            <h1>Thank you</h1>
            <p>Your details are with the Class One Systems team. We will be in touch soon.</p>
            {kiosk && <button className="btn btn-primary" onClick={next}>Next visitor</button>}
          </>
        )}
        {data?.open && !done && (
          <form onSubmit={submit}>
            <h1>{data.name}</h1>
            <p className="muted">{[data.venue, data.city].filter(Boolean).join(' · ')} Tell us about yourself and what you are looking for.</p>
            <label className="field"><span>Name *</span><input required value={form.name} onChange={set('name')} autoComplete="name" /></label>
            <label className="field"><span>Email</span><input type="email" value={form.email} onChange={set('email')} autoComplete="email" /></label>
            <label className="field"><span>Phone</span><input type="tel" value={form.phone} onChange={set('phone')} autoComplete="tel" /></label>
            <label className="field"><span>Designation</span><input value={form.designation} onChange={set('designation')} /></label>
            <label className="field"><span>Institution</span><input value={form.institution} onChange={set('institution')} autoComplete="organization" /></label>
            <label className="field"><span>Department</span><input value={form.department} onChange={set('department')} /></label>
            <label className="field"><span>Instruments you are interested in</span><input value={form.interestedIn} onChange={set('interestedIn')} placeholder="Sample prep, HPLC" /></label>
            <label className="field"><span>Anything else we should know</span><textarea rows={3} value={form.note} onChange={set('note')} /></label>
            {/* Honeypot: people never see it, bots fill it. */}
            <input tabIndex={-1} autoComplete="off" aria-hidden="true" value={form.website} onChange={set('website')} style={{ position: 'absolute', left: -9999, height: 0, width: 0, opacity: 0 }} />
            <p className="muted" style={{ fontSize: 13 }}>An email or a phone number is needed.</p>
            {err && <p style={{ color: '#b42318' }}>{err}</p>}
            <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Sending…' : 'Submit'}</button>
          </form>
        )}
        {kiosk && (
          <button className="link-btn kiosk-exit" onClick={() => window.confirm('Leave visitor mode?') && navigate('/')}>
            Staff: leave visitor mode
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The public "register interest" page (/book): no sign-in. Customers say they would like a visit and
 * where they are — we plan visits by area and write to them with a date. They do not pick a time.
 */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';

const STATES = ['Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal', 'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry'];

const EMPTY = { name: '', email: '', phone: '', institution: '', department: '', address: '', city: '', state: '', pincode: '', interest: '', preferredWeeks: '', website: '' };

export function InterestPage() {
  const [f, setF] = useState(EMPTY);
  const [pos, setPos] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const set = (k: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  useEffect(() => {
    document.title = 'Request a visit — Class One Systems';
  }, []);

  /** One location reading, turned into city / state / PIN (OpenStreetMap) — only when they press the button. */
  const useLocation = () => {
    if (!('geolocation' in navigator)) return setLocating('This device cannot share its location — please type your city.');
    setLocating('Finding your location…');
    navigator.geolocation.getCurrentPosition(
      async (p) => {
        const lat = p.coords.latitude;
        const lng = p.coords.longitude;
        setPos({ lat, lng });
        try {
          const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${lat}&lon=${lng}`, { headers: { Accept: 'application/json' } });
          const a = ((await r.json()) as { address?: Record<string, string> }).address ?? {};
          setF((cur) => ({ ...cur, city: cur.city || a.city || a.town || a.county || a.state_district || '', state: cur.state || a.state || '', pincode: cur.pincode || a.postcode || '' }));
          setLocating('Location added — please check the city and state.');
        } catch {
          setLocating('Location saved — please type your city and state.');
        }
      },
      () => setLocating('Location was not shared — please type your city and state.'),
      { enableHighAccuracy: false, timeout: 12_000, maximumAge: 300_000 },
    );
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = Object.fromEntries(Object.entries(f).filter(([, v]) => v.trim())) as Record<string, string>;
      await api.registerInterest({ ...body, ...(pos ?? {}) });
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send — please try again or email us.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="book-page">
      <div className="book-card">
        <img className="book-logo" src="/classone-logo.png" alt="Class One Systems" />
        {done ? (
          <div className="book-done">
            <div className="book-tick" aria-hidden>
              ✓
            </div>
            <h1>Thank you</h1>
            <p>
              We plan visits by area. When our team is next coming to <strong>{f.city || 'your city'}</strong>, we will write to <strong>{f.email}</strong> with the date — and you can confirm or choose another visit.
            </p>
          </div>
        ) : (
          <>
            <h1>Request a visit</h1>
            <p className="muted">Tell us where you are and what you would like to see. Our team visits each area regularly; we will write to you with a date when we are coming to you.</p>
            {error && <p className="book-error">{error}</p>}
            <form className="book-form interest-form" onSubmit={(e) => void submit(e)}>
              <h2>About you</h2>
              <div className="if-row">
                <input required placeholder="Your name *" value={f.name} onChange={set('name')} autoComplete="name" />
                <input required type="email" placeholder="Email *" value={f.email} onChange={set('email')} autoComplete="email" />
              </div>
              <div className="if-row">
                <input placeholder="Phone" value={f.phone} onChange={set('phone')} autoComplete="tel" />
                <input required placeholder="Institute or company *" value={f.institution} onChange={set('institution')} autoComplete="organization" />
              </div>
              <input placeholder="Department or lab" value={f.department} onChange={set('department')} />
              <h2>Where to visit</h2>
              <button type="button" className="btn btn-sm if-locate" onClick={useLocation}>
                📍 Use my current location
              </button>
              {locating && <p className="muted small" style={{ margin: 0 }}>{locating}</p>}
              <textarea rows={2} placeholder="Address (building, street, campus)" value={f.address} onChange={set('address')} autoComplete="street-address" />
              <div className="if-row three">
                <input required placeholder="City *" value={f.city} onChange={set('city')} autoComplete="address-level2" />
                <select required value={f.state} onChange={set('state')} aria-label="State">
                  <option value="">State *</option>
                  {STATES.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                <input placeholder="PIN code" value={f.pincode} onChange={set('pincode')} autoComplete="postal-code" inputMode="numeric" />
              </div>
              <h2>Your visit</h2>
              <textarea rows={3} placeholder="What would you like to see or discuss? (optional)" value={f.interest} onChange={set('interest')} />
              <input placeholder="Weeks that suit you (optional), e.g. “not before 15 January”" value={f.preferredWeeks} onChange={set('preferredWeeks')} />
              {/* Hidden from people; bots fill it in. */}
              <input className="book-hp" tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.website} onChange={set('website')} />
              <button className="btn btn-primary" disabled={busy}>
                {busy ? 'Sending…' : 'Request a visit'}
              </button>
              <p className="muted small" style={{ margin: 0 }}>
                We use these details only to arrange the visit. “Use my current location” sends your position to OpenStreetMap to find your city.
              </p>
            </form>
          </>
        )}
      </div>
      <p className="book-foot">Class One Systems · classonesystems.in</p>
    </div>
  );
}

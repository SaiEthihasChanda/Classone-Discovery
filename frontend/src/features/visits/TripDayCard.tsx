/**
 * A trip on the executive's phone (Schedules → My visits): everyone to meet, with Check in / Check out
 * (time + one location reading each) and "Not met". Confirmed people first.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import type { Trip, VisitRequest } from '../../types';
import { currentPosition, mapSearch } from '../schedules/scheduleUtils';
import { RequestStatusPill, fmtRange } from './visitUi';

const ORDER: Record<string, number> = { confirmed: 0, invited: 1, planned: 2, met: 3, not_met: 4, declined: 5 };

export function TripDayCard({ trip, onChanged }: { trip: Trip; onChanged: () => void }) {
  const people = [...(trip.people ?? [])].filter((p) => p.status !== 'withdrawn').sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9));
  const met = people.filter((p) => p.status === 'met').length;
  const toMeet = people.filter((p) => ['confirmed', 'invited', 'planned'].includes(p.status)).length;
  return (
    <article className="card card-pad visit-card trip-day">
      <div className="visit-head">
        <div>
          <div className="visit-time">{fmtRange(trip.startDate, trip.endDate)}</div>
          <h4>{trip.title}</h4>
          <div className="muted small">
            {met} met · {toMeet} to meet
          </div>
        </div>
      </div>
      {trip.notes && <p className="visit-notes">{trip.notes}</p>}
      <div className="trip-day-people">
        {people.map((p) => (
          <Person key={p.id} p={p} onChanged={onChanged} />
        ))}
      </div>
    </article>
  );
}

function Person({ p, onChanged }: { p: VisitRequest; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const here = Boolean(p.checkIn && !p.checkOut);
  const open = ['confirmed', 'invited', 'planned'].includes(p.status);
  const step = async (s: 'check-in' | 'check-out') => {
    setBusy(true);
    setMsg(null);
    try {
      const pos = await currentPosition();
      await api.visitStep(p.id, s, { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, note: s === 'check-out' ? note.trim() || undefined : undefined });
      if (pos.problem) setMsg(pos.problem);
      onChanged();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Could not record that');
    } finally {
      setBusy(false);
    }
  };
  const notMet = async () => {
    // Cancel leaves them as they are; an empty answer still records "not met".
    const why = window.prompt(`Mark ${p.name} as not met? They go back on the waiting list.

Why couldn't you meet? (optional)`);
    if (why === null) return;
    await api.visitAction(p.id, { action: 'not_met', via: 'app', note: why || undefined });
    onChanged();
  };
  const where = [p.address, p.institution, p.city].filter(Boolean).join(', ');
  return (
    <div className={`tday-person${here ? ' here' : ''}`}>
      <div className="tday-top">
        <div>
          <strong>{p.leadId ? <Link to={`/leads?status=all&open=${p.leadId}`}>{p.name}</Link> : p.name}</strong>
          <div className="muted small">{[p.department, p.institution].filter(Boolean).join(', ')}</div>
        </div>
        <RequestStatusPill r={p} />
      </div>
      <div className="small tday-links">
        {where && (
          <a href={mapSearch(where)} target="_blank" rel="noreferrer">
            📍 {where}
          </a>
        )}
        {p.phone && <a href={`tel:${p.phone.replace(/\s+/g, '')}`}>📞 {p.phone}</a>}
      </div>
      {p.outcome && <p className="small" style={{ margin: '4px 0 0' }}>Outcome: {p.outcome}</p>}
      {open && (
        <>
          {here && <textarea className="visit-outcome" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="How did it go? Next steps (optional)" />}
          <div className="visit-actions">
            <button className="btn btn-primary visit-btn" disabled={busy} onClick={() => void step(here ? 'check-out' : 'check-in')}>
              {busy ? 'Recording…' : here ? 'Check out' : 'Check in'}
            </button>
            {!here && (
              <button className="btn visit-btn" disabled={busy} onClick={() => void notMet()}>
                Not met
              </button>
            )}
          </div>
        </>
      )}
      {msg && <p className="small visit-msg">{msg}</p>}
    </div>
  );
}

/**
 * Schedules → Trips: every trip, and one trip's people — who has been told, who confirmed (online or by
 * phone), who can't make it, who was met. Admins email the date, send reminders, finish or cancel.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { ErrorBanner, Loading } from '../../components/common';
import type { Trip, VisitRequest } from '../../types';
import { ActionDialog, History, RequestStatusPill, fmtRange } from './visitUi';

const TRIP_STATUS: Record<Trip['status'], string> = { planned: 'Planned — nobody told yet', invited: 'People told', in_progress: 'Under way', done: 'Done', cancelled: 'Cancelled' };

export function TripsTab({ tripId, onOpen }: { tripId: string | null; onOpen: (id: string | null) => void }) {
  return tripId ? <TripDetail id={tripId} onBack={() => onOpen(null)} /> : <TripList onOpen={onOpen} />;
}

function TripList({ onOpen }: { onOpen: (id: string) => void }) {
  const [trips, setTrips] = useState<Trip[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.trips().then((r) => setTrips(r.items)).catch((e) => setError(e instanceof Error ? e.message : 'Could not load trips'));
  }, []);
  if (error) return <ErrorBanner message={error} />;
  if (!trips) return <Loading />;
  if (!trips.length) return <div className="empty">No trips yet — plan one from Visit requests.</div>;
  return (
    <div className="trip-list">
      {trips.map((t) => {
        const c = t.counts ?? {};
        const total = Object.values(c).reduce((a, b) => a + (b ?? 0), 0);
        return (
          <button key={t.id} className={`card trip-card ${t.status}`} onClick={() => onOpen(t.id)}>
            <div className="trip-card-head">
              <strong>{t.title}</strong>
              <span className={`tstat ${t.status}`}>{TRIP_STATUS[t.status]}</span>
            </div>
            <div className="muted small">
              {fmtRange(t.startDate, t.endDate)} · {t.assigneeName ?? t.assignee}
            </div>
            <div className="trip-counts small">
              <span>{total} {total === 1 ? 'person' : 'people'}</span>
              {c.confirmed ? <span className="ok">{c.confirmed} confirmed</span> : null}
              {c.invited ? <span>{c.invited} not answered</span> : null}
              {c.declined ? <span className="warn">{c.declined} can't make it</span> : null}
              {c.met ? <span className="ok">{c.met} met</span> : null}
            </div>
          </button>
        );
      })}
    </div>
  );
}

function TripDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const { can, me } = useAuth();
  const isAdmin = can('admin');
  const [trip, setTrip] = useState<Trip | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [acting, setActing] = useState<VisitRequest | null>(null);
  const [showHistory, setShowHistory] = useState<string | null>(null);
  const load = useCallback(() => {
    api.trip(id).then(setTrip).catch((e) => setError(e instanceof Error ? e.message : 'Could not load the trip'));
  }, [id]);
  useEffect(load, [load]);

  const op = async (name: 'invite' | 'remind' | 'finish' | 'cancel', body: Record<string, unknown> = {}) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const r = await api.tripOp(id, name, body);
      if (name === 'invite' || name === 'remind') setNote(`${r.sent ?? 0} ${r.sent === 1 ? 'email' : 'emails'} sent.`);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not do that');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (r: VisitRequest) => {
    if (!window.confirm(`Take ${r.name} off this trip? They go back on the waiting list.`)) return;
    await api.visitAction(r.id, { action: 'remove_from_trip', via: 'app' });
    load();
  };

  if (error && !trip) return <ErrorBanner message={error} />;
  if (!trip) return <Loading />;
  const people = trip.people ?? [];
  const n = (s: VisitRequest['status']) => people.filter((p) => p.status === s).length;
  const toTell = people.filter((p) => p.status === 'planned' && p.email && !p.answeredByPhone).length;
  const toRemind = people.filter((p) => p.status === 'invited' && p.email && !p.answeredByPhone).length;
  const active = ['planned', 'invited', 'in_progress'].includes(trip.status);
  const isExec = me?.email?.toLowerCase() === trip.assignee;

  return (
    <div className="trip-detail">
      <button className="btn btn-sm btn-ghost" onClick={onBack}>
        ← All trips
      </button>
      <div className="trip-detail-head">
        <div>
          <h2>{trip.title}</h2>
          <p className="muted" style={{ margin: 0 }}>
            {fmtRange(trip.startDate, trip.endDate)} · {trip.assigneeName ?? trip.assignee} · <span className={`tstat ${trip.status}`}>{TRIP_STATUS[trip.status]}</span>
          </p>
          {trip.notes && <p className="small" style={{ margin: '6px 0 0' }}>Notes: {trip.notes}</p>}
        </div>
        {isAdmin && active && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-primary btn-sm" disabled={busy || !toTell} onClick={() => window.confirm(`Email the date to ${toTell} ${toTell === 1 ? 'person' : 'people'}? Each gets “Yes, I can meet” / “I can't make it” buttons. People already answered by phone are skipped.`) && void op('invite')}>
              Email the date{toTell ? ` (${toTell})` : ''}
            </button>
            <button className="btn btn-sm" disabled={busy || !toRemind} onClick={() => void op('remind')}>
              Remind{toRemind ? ` (${toRemind})` : ''}
            </button>
            <button className="btn btn-sm" disabled={busy} onClick={() => window.confirm('Finish the trip? Anyone confirmed but not met goes back on the waiting list as “not met”.') && void op('finish')}>
              Finish trip
            </button>
            <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => window.confirm('Cancel this trip? Everyone on it goes back on the waiting list.') && void op('cancel', { emailPeople: window.confirm('Also email the people who were told the date that it is cancelled?') })}>
              Cancel trip
            </button>
          </div>
        )}
      </div>
      {error && <ErrorBanner message={error} />}
      {note && <p className="small" style={{ color: 'var(--success)' }}>{note}</p>}
      <div className="trip-summary">
        {([
          ['planned', 'Not told yet'],
          ['invited', 'No answer yet'],
          ['confirmed', 'Confirmed'],
          ['declined', "Can't make it"],
          ['met', 'Met'],
          ['not_met', 'Not met'],
        ] as const).map(([s, l]) => (
          <div key={s}>
            <strong>{n(s)}</strong>
            <span>{l}</span>
          </div>
        ))}
      </div>
      <div className="card trip-people">
        {people.map((p) => (
          <div key={p.id} className="trip-person">
            <div className="trip-person-main">
              <strong>{p.leadId ? <Link to={`/leads?status=all&open=${p.leadId}`}>{p.name}</Link> : p.name}</strong>
              <span className="muted small">{[p.department, p.institution].filter(Boolean).join(', ')}</span>
              <span className="muted small">{[p.address, p.city && !p.address?.toLowerCase().includes(p.city.toLowerCase()) ? p.city : '', p.pincode].filter(Boolean).join(', ')}</span>
              <span className="small">{[p.phone && `📞 ${p.phone}`, p.email].filter(Boolean).join(' · ')}</span>
              {p.outcome && <span className="small">Outcome: {p.outcome}</span>}
              {p.checkIn && <span className="muted small">Checked in {new Date(p.checkIn.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}{p.checkOut && ` – out ${new Date(p.checkOut.at).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`}{p.checkIn.lat != null && <> · <a href={`https://www.google.com/maps?q=${p.checkIn.lat},${p.checkIn.lng}`} target="_blank" rel="noreferrer">map</a></>}</span>}
            </div>
            <div className="trip-person-side">
              <RequestStatusPill r={p} />
              <div className="row" style={{ gap: 4 }}>
                {(isAdmin || isExec || can('sales')) && (
                  <button className="btn btn-sm" onClick={() => setActing(p)}>
                    Update…
                  </button>
                )}
                <button className="btn btn-sm btn-ghost" onClick={() => setShowHistory(showHistory === p.id ? null : p.id)}>
                  History
                </button>
                {isAdmin && active && ['planned', 'invited', 'confirmed', 'declined'].includes(p.status) && (
                  <button className="btn btn-sm btn-ghost" onClick={() => void remove(p)}>
                    Remove
                  </button>
                )}
              </div>
            </div>
            {showHistory === p.id && (
              <div className="trip-history">
                <History r={p} />
              </div>
            )}
          </div>
        ))}
      </div>
      {acting && <ActionDialog r={acting} onClose={() => setActing(null)} onDone={() => (setActing(null), load())} />}
    </div>
  );
}

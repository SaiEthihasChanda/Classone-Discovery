/**
 * Schedules → Visit requests: everyone waiting for a visit, grouped by state and city. Areas with enough
 * people (or a long wait) are flagged. Admins tick people and plan a trip; anyone records phone calls.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { ErrorBanner, Loading } from '../../components/common';
import { Modal } from '../../components/ui';
import type { VisitPool, VisitRequest, VisitSettings } from '../../types';
import { ActionDialog, NewRequestDialog, RequestStatusPill, SOURCE, waitedFor } from './visitUi';

export function RequestsTab({ onPlanned }: { onPlanned: (tripId: string) => void }) {
  const { can } = useAuth();
  const isAdmin = can('admin');
  const [pools, setPools] = useState<VisitPool[] | null>(null);
  const [settings, setSettings] = useState<VisitSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [acting, setActing] = useState<VisitRequest | null>(null);
  const [adding, setAdding] = useState(false);
  const [planning, setPlanning] = useState(false);

  const load = useCallback(() => {
    api
      .visitPools()
      .then((r) => {
        setPools(r.pools);
        setSettings(r.settings);
        setOpen((cur) => {
          if (cur.size) return cur;
          // Areas ready for a trip open first; with none ready, everything opens.
          const ready = r.pools.filter((p) => p.flagged || p.cities.some((c) => c.flagged)).map((p) => p.state);
          return new Set(ready.length ? ready : r.pools.map((p) => p.state));
        });
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load the waiting lists'));
  }, []);
  useEffect(load, [load]);

  const toggle = (ids: string[], on: boolean) =>
    setPicked((cur) => {
      const next = new Set(cur);
      ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
      return next;
    });
  const all = (pools ?? []).flatMap((p) => p.cities.flatMap((c) => c.requests));
  const total = all.length;

  return (
    <div className="vreq">
      <div className="vreq-head">
        <p className="muted" style={{ margin: 0 }}>
          {total} {total === 1 ? 'person is' : 'people are'} waiting for a visit. {isAdmin ? 'Tick people in an area and plan a trip.' : 'Admins plan the trips.'}
        </p>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn-sm" onClick={() => setAdding(true)}>
            + New request
          </button>
          {isAdmin && (
            <button className="btn btn-sm btn-primary" disabled={!picked.size} onClick={() => setPlanning(true)}>
              Plan a trip{picked.size ? ` (${picked.size})` : ''}
            </button>
          )}
        </div>
      </div>
      {settings && isAdmin && <Thresholds s={settings} onChange={(s) => (setSettings(s), load())} />}
      {error && <ErrorBanner message={error} />}
      {!pools ? (
        <Loading />
      ) : !pools.length ? (
        <div className="empty">Nobody is waiting for a visit right now.</div>
      ) : (
        pools.map((p) => (
          <section key={p.state} className={`card vstate${p.flagged ? ' flagged' : ''}`}>
            <button className="vstate-head" onClick={() => setOpen((cur) => { const n = new Set(cur); n.has(p.state) ? n.delete(p.state) : n.add(p.state); return n; })} aria-expanded={open.has(p.state)}>
              <span className="vchev">{open.has(p.state) ? '▾' : '▸'}</span>
              <strong>{p.state}</strong>
              <span className="muted small">
                {p.count} waiting · {p.cities.length} {p.cities.length === 1 ? 'city' : 'cities'} · oldest {waitedFor(p.oldest)}
              </span>
              {p.flagged && <span className="vflag">Ready for a trip — {p.flagged}</span>}
            </button>
            {open.has(p.state) &&
              p.cities.map((c) => {
                const ids = c.requests.map((r) => r.id);
                const allOn = ids.every((id) => picked.has(id));
                return (
                  <div key={c.city} className="vcity">
                    <div className="vcity-head">
                      {isAdmin && <input type="checkbox" checked={allOn} onChange={(e) => toggle(ids, e.target.checked)} aria-label={`Pick everyone in ${c.city}`} />}
                      <strong>{c.city}</strong>
                      <span className="muted small">
                        {c.count} · oldest {waitedFor(c.oldest)}
                      </span>
                      {c.flagged && <span className="vflag">{c.flagged}</span>}
                    </div>
                    {c.requests.map((r) => (
                      <div key={r.id} className="vrow">
                        {isAdmin && <input type="checkbox" checked={picked.has(r.id)} onChange={(e) => toggle([r.id], e.target.checked)} aria-label={`Pick ${r.name}`} />}
                        <div className="vrow-main">
                          <strong>{r.name}</strong>
                          <span className="muted small">{[r.department, r.institution].filter(Boolean).join(', ') || r.email}</span>
                          {r.interest && <span className="small vint">“{r.interest}”</span>}
                        </div>
                        <div className="vrow-meta">
                          <span className="muted small">
                            {SOURCE[r.source]} · {waitedFor(r.createdAt)}
                            {r.preferredWeeks ? ` · prefers ${r.preferredWeeks}` : ''}
                          </span>
                          {r.status !== 'waiting' && <RequestStatusPill r={r} />}
                        </div>
                        <button className="btn btn-sm btn-ghost" onClick={() => setActing(r)}>
                          Update…
                        </button>
                      </div>
                    ))}
                  </div>
                );
              })}
          </section>
        ))
      )}
      {acting && <ActionDialog r={acting} onClose={() => setActing(null)} onDone={() => (setActing(null), load())} />}
      {adding && <NewRequestDialog onClose={() => setAdding(false)} onDone={() => (setAdding(false), load())} />}
      {planning && <PlanTripDialog people={all.filter((r) => picked.has(r.id))} onClose={() => setPlanning(false)} onDone={(id) => (setPlanning(false), setPicked(new Set()), onPlanned(id))} />}
    </div>
  );
}

function Thresholds({ s, onChange }: { s: VisitSettings; onChange: (s: VisitSettings) => void }) {
  const save = async (patch: Partial<VisitSettings>) => onChange(await api.setVisitSettings(patch));
  const num = (k: keyof VisitSettings, opts: number[], suffix: string) => (
    <select value={s[k]} onChange={(e) => void save({ [k]: Number(e.target.value) })} style={{ width: 'auto' }}>
      {opts.map((n) => (
        <option key={n} value={n}>
          {n} {suffix}
        </option>
      ))}
    </select>
  );
  return (
    <div className="vthresh small">
      Flag an area when a city has {num('cityThreshold', [2, 3, 4, 5, 6, 8, 10, 15], 'people')} or a state {num('stateThreshold', [3, 5, 8, 10, 15, 20, 30], 'people')} waiting, or anyone has waited {num('maxWaitWeeks', [1, 2, 3, 4, 6, 8, 12], 'weeks')}.
    </div>
  );
}

function PlanTripDialog({ people, onClose, onDone }: { people: VisitRequest[]; onClose: () => void; onDone: (id: string) => void }) {
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const [start, setStart] = useState(day(7));
  const [end, setEnd] = useState(day(7));
  const [assignee, setAssignee] = useState('');
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [execs, setExecs] = useState<Array<{ email: string; name: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.schedulePeople().then((r) => setExecs(r.people)).catch(() => {});
  }, []);
  const cities = [...new Set(people.map((p) => p.city).filter(Boolean))];
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const t = await api.createTrip({ requestIds: people.map((p) => p.id), startDate: new Date(`${start}T09:00:00`).toISOString(), endDate: new Date(`${end}T18:00:00`).toISOString(), assignee, title: title.trim() || undefined, notes: notes.trim() || undefined });
      onDone(t.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not plan the trip');
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose}>
      <h2>Plan a trip</h2>
      <p className="muted small" style={{ marginTop: 0 }}>
        {people.length} {people.length === 1 ? 'person' : 'people'} in {cities.join(', ') || 'the chosen area'}.
      </p>
      {error && <ErrorBanner message={error} />}
      <div className="event-row">
        <label className="field">
          From
          <input type="date" value={start} onChange={(e) => (setStart(e.target.value), e.target.value > end && setEnd(e.target.value))} />
        </label>
        <label className="field">
          To
          <input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      <label className="field">
        Who goes
        <select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
          <option value="">Choose an executive…</option>
          {execs.map((x) => (
            <option key={x.email} value={x.email}>
              {x.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Name (optional)
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`Trip — ${cities.length === 1 ? cities[0] : cities.slice(0, 3).join(', ')}`} />
      </label>
      <label className="field">
        Notes for the executive
        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Demo kit to carry, who to call first…" />
      </label>
      <ul className="vplan-list small">
        {people.map((p) => (
          <li key={p.id}>
            {p.name} — {[p.institution, p.city].filter(Boolean).join(', ')}
          </li>
        ))}
      </ul>
      <p className="muted small">The executive is emailed the list. Nobody else is told until you choose “Email the date” on the trip.</p>
      <div className="modal-foot">
        <span />
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !assignee} onClick={() => void save()}>
            {busy ? 'Planning…' : 'Plan the trip'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** On a lead's record: "Wants a visit", "Log a call", and their visit requests with history. */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { Modal } from '../../components/ui';
import type { VisitRequest } from '../../types';
import { ActionDialog, History, NewRequestDialog, RequestStatusPill, SOURCE } from './visitUi';

export function LeadVisitButtons({ lead, onChanged }: { lead: { id: string; name: string }; onChanged: () => void }) {
  const { can } = useAuth();
  const [adding, setAdding] = useState(false);
  const [calling, setCalling] = useState(false);
  if (!can('sales')) return null;
  return (
    <>
      <button className="btn btn-sm" onClick={() => setAdding(true)}>
        Wants a visit
      </button>
      <button className="btn btn-sm btn-ghost" onClick={() => setCalling(true)}>
        📞 Log a call
      </button>
      {adding && <NewRequestDialog lead={lead} onClose={() => setAdding(false)} onDone={() => (setAdding(false), onChanged())} />}
      {calling && <LogCallDialog lead={lead} onClose={() => setCalling(false)} />}
    </>
  );
}

function LogCallDialog({ lead, onClose }: { lead: { id: string; name: string }; onClose: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <Modal onClose={onClose}>
      <h2>Phone call with {lead.name}</h2>
      {done ? (
        <>
          <p>Saved to their record and the activity log.</p>
          <div className="modal-foot">
            <span />
            <button className="btn btn-primary" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <label className="field">
            What was said
            <textarea rows={4} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Interested in EmStat4S; call back after the budget meeting on 10 Jan." autoFocus />
          </label>
          <p className="muted small">To record a visit answer (can meet / can't make it / another week), use the person's visit request instead — that also stops emails to them.</p>
          <div className="modal-foot">
            <span />
            <div className="row" style={{ gap: 8 }}>
              <button className="btn" onClick={onClose}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={busy || !note.trim()} onClick={() => (setBusy(true), void api.logCall(lead.id, note.trim()).then(() => setDone(true)).finally(() => setBusy(false)))}>
                Save
              </button>
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}

export function LeadVisitHistory({ leadId, tick }: { leadId: string; tick: number }) {
  const [items, setItems] = useState<VisitRequest[] | null>(null);
  const [acting, setActing] = useState<VisitRequest | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    void api.visitRequests({ leadId }).then((r) => setItems(r.items)).catch(() => setItems([]));
  }, [leadId, tick, n]);
  if (!items?.length) return null;
  return (
    <section className="card card-pad">
      <h2 className="section-title">Visits</h2>
      {items.map((r) => (
        <div key={r.id} className="lead-visit">
          <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <span>
              {[r.city, r.state].filter(Boolean).join(', ') || 'Location unknown'} · <span className="muted small">{SOURCE[r.source]}</span>
            </span>
            <span className="row" style={{ gap: 6 }}>
              <RequestStatusPill r={r} />
              <button className="btn btn-sm btn-ghost" onClick={() => setActing(r)}>
                Update…
              </button>
            </span>
          </div>
          {r.interest && <p className="small" style={{ margin: '4px 0' }}>“{r.interest}”</p>}
          <History r={r} />
        </div>
      ))}
      {acting && <ActionDialog r={acting} onClose={() => setActing(null)} onDone={() => (setActing(null), setN((x) => x + 1))} />}
    </section>
  );
}

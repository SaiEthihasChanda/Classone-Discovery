/** A calendar invitation on a mail: what it is, and Accept / Maybe / Decline. */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import type { Invite, InviteAnswer } from '../../types';

const DATE = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } as const;
const noon = (day: string) => new Date(`${day}T12:00:00`);
const dateOf = (d: Date) => d.toLocaleDateString('en-IN', DATE);
const timeOf = (d: Date) => d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });

function whenOf(i: Invite): string {
  if (!i.start) return i.whenText ?? '';
  if (i.allDay) {
    // An all-day event ends on the morning after its last day.
    const last = i.end ? new Date(noon(i.end).getTime() - 86_400_000) : noon(i.start);
    return last > noon(i.start) ? `${dateOf(noon(i.start))} – ${dateOf(last)}` : `${dateOf(noon(i.start))}, all day`;
  }
  const start = new Date(i.start);
  const end = i.end ? new Date(i.end) : null;
  if (!end) return `${dateOf(start)}, ${timeOf(start)}`;
  return `${dateOf(start)}, ${timeOf(start)} – ${end.toDateString() === start.toDateString() ? '' : `${dateOf(end)}, `}${timeOf(end)}`;
}

function calendarLink(i: Invite): string | null {
  if (!i.start) return null;
  const stamp = (iso: string) => iso.replace(/[-:]|\.\d+/g, '');
  const length = i.allDay ? 86_400_000 : 3_600_000;
  const end = i.end ?? new Date(new Date(i.start).getTime() + length).toISOString().slice(0, i.allDay ? 10 : undefined);
  return `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: i.summary, dates: `${stamp(i.start)}/${stamp(end)}`, location: i.location ?? '' })}`;
}

const SAID: Record<InviteAnswer, string> = { accepted: 'You accepted.', tentative: 'You answered maybe.', declined: 'You declined.' };
const ANSWERS: Array<[InviteAnswer, string]> = [
  ['accepted', 'Accept'],
  ['tentative', 'Maybe'],
  ['declined', 'Decline'],
];

export function InviteCard({ threadId, messageId }: { threadId: string; messageId: string }) {
  const { can } = useAuth();
  const [invite, setInvite] = useState<Invite | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .invite(threadId, messageId)
      .then((r) => alive && setInvite(r.invite))
      .catch(() => {}); // the file can still be downloaded
    return () => {
      alive = false;
    };
  }, [threadId, messageId]);
  if (!invite) return null;
  const answer = async (a: InviteAnswer) => {
    setBusy(true);
    setError(null);
    try {
      await api.answerInvite(threadId, messageId, a);
      setInvite({ ...invite, answer: a });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not answer');
    } finally {
      setBusy(false);
    }
  };
  const cancelled = invite.method === 'CANCEL';
  const link = cancelled || invite.answer === 'declined' ? null : calendarLink(invite);
  return (
    <div className="invite">
      <strong>
        {cancelled && 'Cancelled: '}
        {invite.summary}
      </strong>
      <div className="small">
        {whenOf(invite)}
        {invite.repeats && ' · repeats'}
      </div>
      {invite.location && <div className="small muted">{invite.location}</div>}
      {error && <div className="composer-error">{error}</div>}
      <div className="invite-actions">
        {invite.answer && <span className="small">{SAID[invite.answer]}</span>}
        {invite.canAnswer &&
          can('sales') &&
          ANSWERS.filter(([a]) => a !== invite.answer).map(([a, label]) => (
            <button key={a} className={`btn btn-sm${a === 'accepted' && !invite.answer ? ' btn-primary' : ''}`} disabled={busy} onClick={() => void answer(a)}>
              {label}
            </button>
          ))}
        {link && (
          <a className="small" href={link} target="_blank" rel="noopener noreferrer">
            Add to my Google Calendar
          </a>
        )}
      </div>
    </div>
  );
}

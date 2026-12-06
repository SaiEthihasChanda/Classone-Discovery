/** /visit/reply?t=…&a=yes|no — a customer answers whether they can meet on the trip's date. No sign-in. */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';

export function VisitReplyPage() {
  const params = new URLSearchParams(window.location.search);
  const t = params.get('t') ?? '';
  const initial = params.get('a') === 'no' ? 'no' : params.get('a') === 'yes' ? 'yes' : null;
  const [info, setInfo] = useState<{ name: string; institution?: string; city?: string; dates: string; status: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<'yes' | 'no' | null>(initial);
  const [note, setNote] = useState('');
  const [done, setDone] = useState<'yes' | 'no' | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    document.title = 'Our visit — Class One Systems';
    if (!t) return setError('This link is incomplete.');
    api.visitReplyInfo(t).then(setInfo).catch((e) => setError(e instanceof Error ? e.message : 'This link is not valid.'));
  }, [t]);

  const send = async () => {
    if (!answer) return;
    setBusy(true);
    try {
      await api.visitReply(t, answer, note.trim() || undefined);
      setDone(answer);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send your answer.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="book-page">
      <div className="book-card">
        <img className="book-logo" src="/classone-logo.png" alt="Class One Systems" />
        {error ? (
          <>
            <h1>Our visit</h1>
            <p className="book-error">{error}</p>
            <p className="muted">You can also reply to our email or call us.</p>
          </>
        ) : !info ? (
          <p className="muted">Loading…</p>
        ) : done ? (
          <div className="book-done">
            <div className="book-tick" aria-hidden>
              ✓
            </div>
            <h1>Thank you, {info.name}</h1>
            <p>{done === 'yes' ? `We look forward to meeting you on ${info.dates}. We will call you to fix the time.` : 'No problem — you stay on our list, and we will write when we are next in your area.'}</p>
          </div>
        ) : (
          <>
            <h1>Can you meet us?</h1>
            <p>
              Our representative will be in <strong>{info.city}</strong> on <strong>{info.dates}</strong>
              {info.institution ? ` and would like to meet you at ${info.institution}` : ''}.
            </p>
            <div className="reply-choice" role="radiogroup">
              <button role="radio" aria-checked={answer === 'yes'} className={answer === 'yes' ? 'active' : ''} onClick={() => setAnswer('yes')}>
                Yes, I can meet
              </button>
              <button role="radio" aria-checked={answer === 'no'} className={answer === 'no' ? 'active' : ''} onClick={() => setAnswer('no')}>
                I can't make it
              </button>
            </div>
            <textarea rows={2} placeholder={answer === 'no' ? 'Which weeks would suit you instead? (optional)' : 'Anything we should know — a good time, a building? (optional)'} value={note} onChange={(e) => setNote(e.target.value)} style={{ marginTop: 12 }} />
            <button className="btn btn-primary" style={{ marginTop: 12 }} disabled={!answer || busy} onClick={() => void send()}>
              {busy ? 'Sending…' : 'Send my answer'}
            </button>
          </>
        )}
      </div>
      <p className="book-foot">Class One Systems · classonesystems.in</p>
    </div>
  );
}

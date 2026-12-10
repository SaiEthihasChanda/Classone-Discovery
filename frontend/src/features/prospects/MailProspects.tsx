import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { ErrorBanner, Loading, relativeTime, shortInstitute } from '../../components/common';
import type { MailProspect } from '../../types';

/**
 * People from the team's mailboxes (history included) who are not in the CRM: add them as a lead waiting
 * for approval, dismiss them, or mark them as spam. Promotions and service senders never show here.
 */
export function MailProspects() {
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [data, setData] = useState<{ items: MailProspect[]; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [added, setAdded] = useState<Record<string, string>>({});
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      api
        .mailProspects(q)
        .then((r) => alive && (setData(r), setError(null)))
        .catch((e) => alive && setError(e instanceof Error ? e.message : 'Could not load'));
    }, q ? 250 : 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, reload]);

  const act = async (p: MailProspect, what: 'add' | 'dismiss' | 'spam') => {
    setBusy(p.email);
    try {
      if (what === 'spam') await api.markSender(p.email, 'spam', 'sender');
      else {
        const r = await api.decideMailProspect(p.email, what);
        if (r.leadId) setAdded((cur) => ({ ...cur, [p.email]: r.leadId! }));
      }
      if (what !== 'add') setReload((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mail-prospects">
      <p className="muted" style={{ margin: '4px 0 12px' }}>
        People you have exchanged genuine mail with who are not in the CRM yet. Adding one makes a lead that waits in CRM → To review.
      </p>
      <div className="toolbar">
        <input className="search" placeholder="Search name, email, institute" value={q} onChange={(e) => setQ(e.target.value)} />
        {data && <span className="muted small">{data.total.toLocaleString()} people</span>}
      </div>
      {error && <ErrorBanner message={error} />}
      {!data && !error && <Loading />}
      {data?.items.length === 0 && <p className="muted">{q ? 'Nobody matches.' : 'Nobody new from the mailboxes.'}</p>}
      {data && data.items.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Person</th>
              <th>Institute</th>
              <th>Mails</th>
              <th>Last mail</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.items.map((p) => (
              <tr key={p.email}>
                <td>
                  <Link to={`/conversations?person=${encodeURIComponent(p.email)}`}>
                    <strong>{p.name || p.email.split('@')[0]}</strong>
                  </Link>
                  <div className="muted small">{p.email}</div>
                </td>
                <td>{p.institution ? shortInstitute(p.institution) : <span className="muted">@{p.email.split('@')[1]}</span>}</td>
                <td>{p.messages ?? '—'}</td>
                <td>{p.lastSeenAt ? relativeTime(p.lastSeenAt) : '—'}</td>
                <td>
                  {added[p.email] ? (
                    <Link className="btn btn-sm" to={`/leads?status=all&open=${added[p.email]}`}>
                      Open lead
                    </Link>
                  ) : (
                    can('sales') && (
                      <span className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        <button className="btn btn-sm btn-primary" disabled={busy === p.email} onClick={() => void act(p, 'add')}>
                          Add to CRM
                        </button>
                        <button className="btn btn-sm" disabled={busy === p.email} onClick={() => void act(p, 'dismiss')}>
                          Dismiss
                        </button>
                        <button className="btn btn-sm" disabled={busy === p.email} onClick={() => void act(p, 'spam')} title="Move their mail to Other mail and sort their future mail there">
                          Spam
                        </button>
                      </span>
                    )
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

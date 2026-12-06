import { useState } from 'react';
import { api } from '../api/client';
import { useAuth } from './AuthProvider';

/** Shown once after the first sign-in: Google asks the person for permission to read and send from their Gmail. */
export function ConnectGmailScreen({ onSkip }: { onSkip: () => void }) {
  const { me, signOut } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(me?.mailbox?.error ?? null);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.connectMailbox();
      window.location.href = url;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the connection');
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <img src="/brand/app-icon.svg" alt="" className="auth-logo" />
        <h1>Connect your Gmail</h1>
        <p>
          Signed in as <strong>{me?.email}</strong>.
        </p>
        <p className="muted">
          Conversations is your own mailbox. Google will ask you to allow ClassOne Discovery to read your mail and send from your address. Only your own mailbox is shown to you, and nobody else sees it.
        </p>
        {error && <div className="alert alert-error" style={{ marginBottom: 14 }}>{error}</div>}
        <button className="btn btn-primary" onClick={() => void connect()} disabled={busy}>
          {busy ? 'Opening Google…' : 'Connect Gmail'}
        </button>
        <div style={{ marginTop: 12, display: 'flex', gap: 8, justifyContent: 'center' }}>
          <button className="btn" onClick={onSkip}>Not now</button>
          <button className="btn" onClick={() => void signOut()}>Sign out</button>
        </div>
      </div>
    </div>
  );
}

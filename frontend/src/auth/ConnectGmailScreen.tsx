import { useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { api } from '../api/client';
import { useAuth } from './AuthProvider';

/**
 * Sends the browser to Google to (re)connect the person's Gmail. In the phone app Google's page opens in the
 * phone's browser (Google does not allow sign-in inside apps), and comes back to the website afterwards.
 */
export async function startGmailConnect(): Promise<void> {
  const returnTo = Capacitor.isNativePlatform() ? 'https://classone-discovery.web.app' : window.location.origin;
  const { url } = await api.connectMailbox(returnTo);
  window.location.href = url;
}

/** A connected Gmail whose Google access stopped working (expired or withdrawn): it needs connecting again. */
export const mailboxBroken = (m: { connected: boolean; error?: string } | null | undefined): boolean => Boolean(m?.connected && m.error);

/** Shown after the first sign-in, or when Google access stopped: Google asks for permission to read and send from their Gmail. */
export function ConnectGmailScreen({ onSkip }: { onSkip: () => void }) {
  const { me, signOut } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(me?.mailbox?.error ?? null);
  const again = mailboxBroken(me?.mailbox);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      await startGmailConnect();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the connection');
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <img src="/brand/app-icon.svg" alt="" className="auth-logo" />
        <h1>{again ? 'Reconnect your Gmail' : 'Connect your Gmail'}</h1>
        <p>
          Signed in as <strong>{me?.email}</strong>.
        </p>
        <p className="muted">
          {again
            ? 'Google stopped the app’s access to your Gmail, so new mail is not coming in and nothing can be sent from it. Connect it again to carry on; nothing is lost.'
            : 'Conversations is your own mailbox. Google will ask you to allow ClassOne Discovery to read your mail and send from your address. Only your own mailbox is shown to you, and nobody else sees it.'}
        </p>
        {error && <div className="alert alert-error" style={{ marginBottom: 14 }}>{error}</div>}
        <button className="btn btn-primary" onClick={() => void connect()} disabled={busy}>
          {busy ? 'Opening Google…' : again ? 'Reconnect Gmail' : 'Connect Gmail'}
        </button>
        <div style={{ marginTop: 12, display: 'flex', gap: 8, justifyContent: 'center' }}>
          <button className="btn" onClick={onSkip}>Not now</button>
          <button className="btn" onClick={() => void signOut()}>Sign out</button>
        </div>
      </div>
    </div>
  );
}

/** Across the top of every page while the person's Gmail needs reconnecting (after "Not now"). */
export function ReconnectGmailBanner() {
  const { me } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!mailboxBroken(me?.mailbox)) return null;
  return (
    <div className="alert alert-error reconnect-banner" role="alert">
      <span style={{ flex: 1 }}>{error ?? 'Your Gmail is disconnected: new mail is not coming in and nothing can be sent from it.'}</span>
      <button
        className="btn btn-primary btn-sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await startGmailConnect();
          } catch (e) {
            setError(e instanceof Error ? e.message : 'Could not start the connection');
            setBusy(false);
          }
        }}
      >
        {busy ? 'Opening Google…' : 'Reconnect Gmail'}
      </button>
    </div>
  );
}

import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from '../../auth/AuthProvider';
import { SignInScreen } from '../../auth/SignInScreen';
import { ConferencesPage } from './ConferencesPage';
import { VisitorForm } from './VisitorForm';

function Staff() {
  const { status, me, signOut } = useAuth();
  if (status !== 'ready') return <SignInScreen appName="ClassOne Conferences" icon="/brand/conf-app-icon.svg" />;
  if (me?.role === 'viewer') return <div className="empty">Your account can view but not capture. Ask an admin for the sales role.</div>;
  return (
    <div className="conf-shell">
      <div className="conf-bar">
        <img src="/brand/conf-mark.svg" alt="" height={28} />
        <strong style={{ flex: 1 }}>ClassOne Conferences</strong>
        <span className="muted small">{me?.email}</span>
        {me?.authEnabled && <button className="btn" onClick={() => void signOut()}>Sign out</button>}
      </div>
      <ConferencesPage />
    </div>
  );
}

/** The conferences app: staff tools at the root, and the isolated visitor form at /f/<token> (nothing else visible there). */
export function ConferencesApp() {
  return (
    <Routes>
      {/* No sign-in and no AuthProvider: visitors only ever see the form and the thank-you. */}
      <Route path="/f/:token" element={<VisitorForm />} />
      <Route path="/" element={<AuthProvider><Staff /></AuthProvider>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

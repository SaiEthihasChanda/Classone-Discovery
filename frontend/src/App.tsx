import { useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { HomePage } from './features/home/HomePage';
import { ProspectsPage } from './features/prospects/ProspectsPage';
import { LeadsPage } from './features/leads/LeadsPage';
import { NewLeadPage } from './features/leads/NewLeadPage';
import { ConversationsPage } from './features/conversations/ConversationsPage';
import { SendDraftPage } from './features/conversations/SendDraftPage';
import { CampaignsPage } from './features/campaigns/CampaignsPage';
import { SchedulesPage } from './features/schedules/SchedulesPage';
import { InterestPage } from './features/visits/InterestPage';
import { VisitReplyPage } from './features/visits/VisitReplyPage';
import { AdminPage } from './features/admin/AdminPage';
import { useAuth } from './auth/AuthProvider';
import { SignInScreen } from './auth/SignInScreen';
import { ConnectGmailScreen } from './auth/ConnectGmailScreen';
import { Icon } from './components/ui';
import { api } from './api/client';
import { AnimatePresence, MotionConfig, motion, pageMotion, softSpring } from './components/motion';
import { useAsync } from './hooks/useAsync';

/** Old /leads/:id links open the same lead in the side panel. */
function LeadRedirect() {
  const { id } = useParams<{ id: string }>();
  return <Navigate to={`/leads?status=all&open=${id}`} replace />;
}

function Sidebar() {
  const { me, signOut } = useAuth();
  const { pathname } = useLocation();
  // Small live counts on the two inboxes: refreshed on every page change and every 10 s,
  // so approving leads or sending drafts (here or by the conveyor) shows up without a reload.
  const { data: counts, reload } = useAsync(async () => {
    const [review, conv] = await Promise.all([api.listLeads({ status: 'pending_review', limit: 1 }), api.conversationSummary()]);
    // Conversations: people waiting for a reply from us (an AI draft for them is ready or not).
    return { review: review.total, conversations: conv.needsReply };
  }, [pathname]);
  useEffect(() => {
    const t = setInterval(reload, 10_000);
    return () => clearInterval(t);
  }, [reload]);

  const items: Array<{ to: string; label: string; icon: string; count?: number }> = [
    { to: '/home', label: 'Home', icon: 'home' },
    { to: '/prospects', label: 'Prospects', icon: 'prospects' },
    { to: '/leads', label: 'CRM', icon: 'leads', count: counts?.review },
    { to: '/conversations', label: 'Conversations', icon: 'chat', count: counts?.conversations },
    { to: '/campaigns', label: 'Campaigns', icon: 'megaphone' },
    { to: '/schedules', label: 'Schedules', icon: 'calendar' },
    { to: '/admin', label: 'Admin', icon: 'admin' },
  ];
  const initials = (me?.name ?? me?.email ?? '?')
    .split(/[\s@.]+/)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase())
    .join('');

  return (
    <nav className="sidebar">
      <div className="sidebar-brand">
        <img src="/brand/mark-navy.svg" alt="" />
        <span className="brand-name">
          <small>ClassOne</small>
          <b>Discovery</b>
        </span>
      </div>
      {items.map((item) => (
        <NavLink key={item.to} to={item.to} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`} title={item.label}>
          {({ isActive }) => (
            <>
              {isActive && <motion.span layoutId="nav-pill" className="nav-pill" transition={softSpring} />}
              <Icon name={item.icon} />
              <span className="label">{item.label}</span>
              <AnimatePresence initial={false}>
                {item.count ? (
                  <motion.span
                    key={item.count}
                    className="nav-count"
                    initial={{ scale: 0.6, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0.6, opacity: 0, position: 'absolute' }}
                    transition={softSpring}
                  >
                    {item.count > 999 ? '999+' : item.count}
                  </motion.span>
                ) : null}
              </AnimatePresence>
            </>
          )}
        </NavLink>
      ))}
      <div className="sidebar-footer">
        <div className="avatar">{me?.photoUrl ? <img src={me.photoUrl} alt="" referrerPolicy="no-referrer" /> : initials}</div>
        <div className="sidebar-user">
          <strong>{me?.name ?? me?.email}</strong>
          <span>{me?.role}</span>
        </div>
        {me?.authEnabled && (
          <button className="icon-btn" onClick={() => void signOut()} title="Sign out">
            <Icon name="logout" />
          </button>
        )}
      </div>
    </nav>
  );
}

/** Salespeople and admins read and send from their own Gmail; viewers, and servers without Google set up, do not need one. */
function needsMailbox(me: ReturnType<typeof useAuth>['me'], skipped: boolean): boolean {
  const m = me?.mailbox;
  return Boolean(m && m.available && !m.connected && !skipped && (me?.role === 'sales' || me?.role === 'admin'));
}

export function App() {
  const { status, me } = useAuth();
  const [skipped, setSkipped] = useState(() => sessionStorage.getItem('skipMailbox') === '1');
  const { pathname } = useLocation();
  // "Review & send" links from team emails work without signing in (the signed link is the permission).
  if (pathname.startsWith('/act/send')) return <SendDraftPage />;
  // Public pages for customers, no sign-in: register interest in a visit (/book, kept from the old
  // booking page so existing links work), and answering whether they can meet on a trip's date.
  if (pathname === '/book' || pathname.startsWith('/book/') || pathname === '/interest') return <InterestPage />;
  if (pathname.startsWith('/visit/reply')) return <VisitReplyPage />;
  if (status !== 'ready') return <SignInScreen />;
  // First sign-in (or after disconnecting): ask for permission to read and send from their own Gmail.
  if (needsMailbox(me, skipped)) return <ConnectGmailScreen onSkip={() => { sessionStorage.setItem('skipMailbox', '1'); setSkipped(true); }} />;

  return (
    // Card animations follow the OS "reduce motion" setting.
    <MotionConfig reducedMotion="user">
    <div className="layout">
      <Sidebar />
      <main className="main">
        {/* Each section rises in on arrival; transform settles back to none, so fixed drawers inside stay fixed. */}
        <motion.div key={pathname.split('/')[1] || 'home'} className="page" {...pageMotion}>
        <Routes>
          <Route path="/" element={<Navigate to="/home" replace />} />
          <Route path="/home" element={<HomePage />} />
          <Route path="/prospects" element={<ProspectsPage />} />
          <Route path="/leads" element={<LeadsPage />} />
          <Route path="/leads/new" element={<NewLeadPage />} />
          <Route path="/leads/:id" element={<LeadRedirect />} />
          <Route path="/conversations" element={<ConversationsPage />} />
          <Route path="/campaigns" element={<CampaignsPage />} />
          <Route path="/schedules" element={<SchedulesPage />} />
          <Route path="/outreach" element={<Navigate to="/conversations" replace />} />
          <Route path="/admin" element={<AdminPage />} />

          {/* Old locations */}
          <Route path="/dashboard" element={<Navigate to="/home" replace />} />
          <Route path="/faculty" element={<Navigate to="/prospects" replace />} />
          <Route path="/discovery" element={<Navigate to="/prospects" replace />} />
          <Route path="/runs" element={<Navigate to="/prospects?view=history" replace />} />
          <Route path="/review" element={<Navigate to="/leads?status=pending_review" replace />} />
          <Route path="/catalog" element={<Navigate to="/admin" replace />} />
          <Route path="/settings" element={<Navigate to="/admin?tab=settings" replace />} />
          <Route path="/users" element={<Navigate to="/admin?tab=users" replace />} />

          <Route path="*" element={<div className="empty">Page not found.</div>} />
        </Routes>
        </motion.div>
      </main>
    </div>
    </MotionConfig>
  );
}

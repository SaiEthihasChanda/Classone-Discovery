import { Router } from 'express';
import { env } from '../config/env.js';
import { databaseState } from '../db/connection.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { leadsRouter } from './leads.routes.js';
import { catalogRouter } from './catalog.routes.js';
import { dashboardRouter } from './dashboard.routes.js';
import { discoveryRouter } from './discovery.routes.js';
import { settingsRouter } from './settings.routes.js';
import { adminRouter } from './admin.routes.js';
import { rosterRouter } from './roster.routes.js';
import { pipelineRouter } from './pipeline.routes.js';
import { mailRouter } from './mail.routes.js';
import { conversationsRouter } from './conversations.routes.js';
import { campaignsRouter } from './campaigns.routes.js';
import { publicRouter } from './public.routes.js';
import { threadsRouter } from './threads.routes.js';
import { usersRouter } from './users.routes.js';
import { schedulesRouter } from './schedules.routes.js';
import { fundingRouter } from './funding.routes.js';
import { visitsRouter } from './visits.routes.js';
import { completeConnect, connectUrl, disconnect, mailboxStatus } from '../services/email/mailboxService.js';
import { conferencesRouter } from './conferences.routes.js';
import { authenticate, authorize } from '../middleware/auth.js';
import { auditTrail } from '../middleware/requestContext.js';

export const apiRouter = Router();

/**
 * GET /api/health
 *
 * Reports this service plus its two dependencies. Returns 503 when the database
 * is down so the check is usable by a monitor, not just a human.
 */
apiRouter.get(
  '/health',
  asyncHandler(async (_req, res) => {
    const db = databaseState();

    // A slow or missing scraper-service must not make this endpoint hang.
    let scraper: 'ok' | 'unreachable' = 'unreachable';
    try {
      const response = await fetch(`${env.SCRAPER_SERVICE_URL}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) scraper = 'ok';
    } catch {
      scraper = 'unreachable';
    }

    res.status(db === 'connected' ? 200 : 503).json({
      status: db === 'connected' ? 'ok' : 'degraded',
      service: 'backend',
      dependencies: { database: db, dbProvider: env.DB_PROVIDER, scraperService: scraper },
      timestamp: new Date().toISOString(),
    });
  }),
);

// Everything below /health needs a sign-in. /me answers even a "pending" user,
// so the UI can tell them they are waiting for access.
apiRouter.get('/me', authenticate, async (req, res, next) => {
  try {
    const mailbox = req.user && env.authEnabled && req.user.role !== 'pending' ? await mailboxStatus(req.user.email) : null;
    res.json({ ...req.user, authEnabled: env.authEnabled, mailbox });
  } catch (error) {
    next(error);
  }
});
// Google sends the browser here after someone approves Gmail access (no sign-in: the signed state is the proof).
apiRouter.get('/public/mailbox/callback', async (req, res) => {
  const { code, state, error } = req.query as Record<string, string | undefined>;
  try {
    if (error || !code || !state) throw new Error(error ?? 'Google did not send back a code.');
    res.redirect(`${await completeConnect(code, state)}/conversations?mailbox=connected`);
  } catch (e) {
    res.status(400).send(`<p style="font-family:sans-serif">Could not connect Gmail: ${String(e instanceof Error ? e.message : e).replace(/[<>&]/g, '')}. Close this tab and try again from the app.</p>`);
  }
});
// Connecting and disconnecting your own Gmail: any signed-in person who has a role.
apiRouter.post('/mailbox/connect', authenticate, authorize, (req, res) => {
  res.json({ url: connectUrl(req.user!.email, typeof req.body?.returnTo === 'string' ? req.body.returnTo : undefined) });
});
apiRouter.post('/mailbox/disconnect', authenticate, authorize, async (req, res) => {
  await disconnect(req.user!.email);
  res.json({ ok: true });
});
// "Review & send" links from team emails: signed tokens, no sign-in (routes/public.routes.ts).
apiRouter.use('/public', publicRouter);
apiRouter.use(authenticate, authorize, auditTrail);

apiRouter.use('/users', usersRouter);
apiRouter.use('/leads', leadsRouter);
apiRouter.use('/catalog', catalogRouter);
apiRouter.use('/dashboard', dashboardRouter);
apiRouter.use('/discovery', discoveryRouter);
apiRouter.use('/settings', settingsRouter);
apiRouter.use('/admin', adminRouter);
apiRouter.use('/roster', rosterRouter);
apiRouter.use('/pipeline', pipelineRouter);
apiRouter.use('/threads', threadsRouter);
apiRouter.use('/conversations/mail', mailRouter);
apiRouter.use('/conversations', conversationsRouter);
apiRouter.use('/campaigns', campaignsRouter);
apiRouter.use('/schedules', schedulesRouter);
apiRouter.use('/funding', fundingRouter);
apiRouter.use('/visits', visitsRouter);
apiRouter.use('/conferences', conferencesRouter);

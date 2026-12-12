/**
 * Per-person Gmail: each signed-in person connects their own Gmail once (Google asks them for
 * permission), and from then on Conversations shows only that mailbox and mail goes out from it.
 *
 * Needs a "Web application" OAuth client (GMAIL_WEB_CLIENT_ID / GMAIL_WEB_CLIENT_SECRET) whose
 * authorised redirect URI is MAILBOX_REDIRECT_URI (default: <APP_URL>/api/public/mailbox/callback).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { google } from 'googleapis';
import { env } from '../../config/env.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { refreshSharedMailbox, sharedMailbox } from './mailboxContext.js';
import { forgetTeam } from './teamMembers.js';

const SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.modify'];

export const mailboxConfigured = (): boolean => Boolean(env.GMAIL_WEB_CLIENT_ID && env.GMAIL_WEB_CLIENT_SECRET);
const redirectUri = (): string => env.MAILBOX_REDIRECT_URI ?? `${env.appUrl}/api/public/mailbox/callback`;
const secret = (): string => env.INTERNAL_API_TOKEN ?? env.GMAIL_WEB_CLIENT_SECRET ?? 'dev-secret';

function webClient() {
  if (!mailboxConfigured()) throw new ApiError(503, 'Connecting a Gmail account is not set up on this server yet.');
  return new google.auth.OAuth2(env.GMAIL_WEB_CLIENT_ID, env.GMAIL_WEB_CLIENT_SECRET, redirectUri());
}

/** An OAuth client already holding one person's refresh token (for reading and sending as them). */
export function clientForToken(refreshToken: string) {
  const client = webClient();
  client.setCredentials({ refresh_token: refreshToken });
  return client;
}

// --- Signed state: who is connecting, where to send them back, and when it expires -------------------

const sign = (payload: string) => createHmac('sha256', secret()).update(payload).digest('base64url');

function makeState(email: string, returnTo: string): string {
  const payload = Buffer.from(JSON.stringify({ email, returnTo, exp: Date.now() + 15 * 60_000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readState(state: string): { email: string; returnTo: string } {
  const [payload, sig] = state.split('.');
  const ok = payload && sig && sig.length === sign(payload).length && timingSafeEqual(Buffer.from(sig), Buffer.from(sign(payload)));
  if (!ok) throw new ApiError(400, 'This sign-in link is not valid. Start again from the app.');
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email: string; returnTo: string; exp: number };
  if (data.exp < Date.now()) throw new ApiError(400, 'This sign-in link has expired. Start again from the app.');
  return data;
}

/** Only our own sites may be returned to after Google. */
function safeReturn(returnTo: string | undefined): string {
  const allowed = env.CORS_ORIGINS.split(',').map((o) => o.trim().replace(/\/+$/, ''));
  const origin = returnTo?.replace(/\/+$/, '');
  return origin && allowed.includes(origin) ? origin : env.appUrl;
}

// --- Connect / disconnect ------------------------------------------------------------------------------

export function connectUrl(email: string, returnTo?: string): string {
  return webClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
    login_hint: email,
    state: makeState(email.toLowerCase(), safeReturn(returnTo)),
  });
}

/** Google redirected back: store the person's token and start reading their mail. Returns where to send the browser. */
export async function completeConnect(code: string, state: string): Promise<string> {
  const { email, returnTo } = readState(state);
  const client = webClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) throw new ApiError(400, 'Google did not give long-lasting access. Remove ClassOne at myaccount.google.com/permissions and connect again.');
  client.setCredentials(tokens);
  const profile = await google.gmail({ version: 'v1', auth: client }).users.getProfile({ userId: 'me' });
  const gmailAddress = (profile.data.emailAddress ?? email).toLowerCase();
  await MailboxAccountModel.updateOne(
    { email },
    { $set: { gmailAddress, refreshToken: tokens.refresh_token, connectedAt: new Date() }, $unset: { lastError: '' } },
    { upsert: true },
  );
  const { pollMailboxNow } = await import('./inboxPoller.js');
  void pollMailboxNow(email);
  return returnTo;
}

export async function disconnect(email: string): Promise<void> {
  await MailboxAccountModel.deleteOne({ email: email.toLowerCase() });
  forgetTeam();
  await refreshSharedMailbox();
}

export interface MailboxStatus {
  /** Connecting is possible on this server. */
  available: boolean;
  connected: boolean;
  /** This person's Gmail is the one the app sends its own mail from (see mailboxContext.sharedMailbox). */
  shared: boolean;
  gmailAddress?: string;
  error?: string;
}

export async function mailboxStatus(email: string): Promise<MailboxStatus> {
  const key = email.toLowerCase();
  const acc = await MailboxAccountModel.findOne({ email: key }).lean();
  return { available: mailboxConfigured(), connected: Boolean(acc), shared: Boolean(acc) && key === sharedMailbox(), gmailAddress: acc?.gmailAddress, error: acc?.lastError ?? undefined };
}

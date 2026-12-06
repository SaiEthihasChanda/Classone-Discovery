/** Who counts as "us": people who can sign in, their connected Gmail addresses, and the shared mailbox. */
import { AppUserModel } from '../../models/appUser.model.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { sharedMailbox } from './mailboxContext.js';

let cache: { at: number; emails: Set<string> } | null = null;

export async function teamEmails(): Promise<Set<string>> {
  if (cache && Date.now() - cache.at < 60_000) return cache.emails;
  const [users, accounts] = await Promise.all([
    AppUserModel.find({ role: { $ne: 'pending' } }, { email: 1 }).lean(),
    MailboxAccountModel.find({}, { email: 1, gmailAddress: 1 }).lean(),
  ]);
  const emails = new Set<string>([sharedMailbox()]);
  for (const u of users) emails.add(u.email.toLowerCase());
  for (const a of accounts) {
    emails.add(a.email.toLowerCase());
    emails.add(a.gmailAddress.toLowerCase());
  }
  cache = { at: Date.now(), emails };
  return emails;
}

/** Mail to or from a teammate is internal: no lead, no triage, no follow-ups, nothing waiting on a reply. */
export async function isTeamEmail(email: string | undefined): Promise<boolean> {
  return Boolean(email) && (await teamEmails()).has(email!.trim().toLowerCase());
}

export const forgetTeam = (): void => {
  cache = null;
};

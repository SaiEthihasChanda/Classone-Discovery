/**
 * Out-of-office replies. The app sends them itself (Gmail's own setting needs a permission we do not ask
 * for): once to each person in four days, only to genuine mail addressed to this mailbox, never to
 * automatic mail, so two out-of-office replies can never answer each other.
 */
import { getState, setState } from '../../models/systemState.model.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { repositories } from '../../repositories/index.js';
import type { RawMail } from './inboxPoller.js';
import { mailboxAddress, mailboxFilter, mailboxKey } from './mailboxContext.js';
import { recipientOf, sendOnThread } from './outreachService.js';

export interface Vacation {
  on: boolean;
  /** Dates, yyyy-mm-dd, in IST; both included. Unset = no limit. */
  from?: string;
  until?: string;
  html: string;
  text: string;
}

const key = () => `mailVacation:${mailboxKey()}`;
const EVERY_MS = 4 * 86_400_000;
const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

export const getVacation = async (): Promise<Vacation | null> => (await getState<Vacation>(key())) ?? null;
export const setVacation = (v: Vacation): Promise<unknown> => setState(key(), v);

/** Answers a mail that just came in, if this person is away. Best effort: never stops the mail being handled. */
export async function replyIfAway(threadId: string, mail: RawMail, intent: string): Promise<void> {
  const v = await getVacation();
  const today = istDay(new Date());
  if (!v?.on || !v.text.trim() || (v.from && today < v.from) || (v.until && today > v.until)) return;
  if (mail.automatic || intent === 'out_of_office' || intent === 'unsubscribe') return;
  // Read late, after the server was down: the moment has passed.
  if (Date.now() - mail.receivedAt.getTime() > 86_400_000) return;
  const on = [...(mail.recipients?.to ?? []), ...(mail.recipients?.cc ?? [])].map((a) => a.email);
  if (on.length && !on.includes(mailboxAddress()) && !on.includes(mailboxKey())) return; // sent to a list we are on
  const recently = { $elemMatch: { sentBy: 'auto-ooo', to: mail.from, sentAt: { $gt: new Date(Date.now() - EVERY_MS) } } };
  if (await EmailThreadModel.exists({ ...mailboxFilter(), messages: recently })) return;
  const thread = await repositories.threads.findById(threadId);
  if (!thread) return;
  const { email, contact } = await recipientOf(thread, 'answer');
  if (email !== mail.from || contact.doNotContact) return;
  await sendOnThread(thread, {
    to: mail.from,
    subject: /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject || thread.subjectLine}`,
    body: v.text.trim(),
    html: v.html || undefined,
    type: 'response',
    draftedBy: 'human',
    sentBy: 'auto-ooo',
    holding: true,
    automatic: true,
  });
}

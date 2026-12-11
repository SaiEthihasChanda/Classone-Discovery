/**
 * Whose mailbox the current code is working in.
 *
 * Each person who connects their Gmail has their own mailbox; conversations carry `mailbox` (the
 * person's sign-in email). The shared mailbox (EMAIL_FROM_ADDRESS, set in .env) is the one that existed
 * before: threads without a `mailbox` belong to it, and so do background jobs and team notices.
 *
 * Inside the inbox poller the mailbox is set explicitly (`inMailbox`); inside an API request it is the
 * signed-in person. With sign-in off (local development, tests) everyone works in the shared mailbox.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { env } from '../../config/env.js';
import { requestContext } from '../../middleware/requestContext.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';

export interface MailboxRef {
  /** Stored on conversations as `mailbox`. */
  key: string;
  /** The Gmail address itself: mail from it is ours. */
  address: string;
  /** When it was linked to the app: older mail is history (imported, never drafted for). Unset for the shared mailbox. */
  since?: Date;
}

const als = new AsyncLocalStorage<MailboxRef>();

export const sharedMailbox = (): string => env.EMAIL_FROM_ADDRESS.toLowerCase();

export const inMailbox = <T>(ref: MailboxRef, fn: () => Promise<T>): Promise<T> => als.run(ref, fn);

/** The same, for a mailbox known only by its key. */
export async function inMailboxOf<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const account = await MailboxAccountModel.findOne({ email: key }, { gmailAddress: 1 }).lean();
  return inMailbox({ key, address: account?.gmailAddress ?? sharedMailbox() }, fn);
}

export function mailboxKey(): string {
  const ref = als.getStore();
  if (ref) return ref.key;
  const user = requestContext.getStore()?.user;
  if (!user || !env.authEnabled || user.uid === 'internal') return sharedMailbox();
  return user.email.toLowerCase();
}

/** The Gmail address of the mailbox being worked in (to tell our own mail from theirs). */
/** When the mailbox being read was linked (see MailboxRef.since). */
export const mailboxSince = (): Date | undefined => als.getStore()?.since;

export const mailboxAddress = (): string => als.getStore()?.address ?? sharedMailbox();

/** Mongo filter for conversations (or mail records) in a mailbox — the shared one also owns the older, unmarked ones. */
export function mailboxFilter(key = mailboxKey()): Record<string, unknown> {
  return key === sharedMailbox() ? { $or: [{ mailbox: key }, { mailbox: { $exists: false } }] } : { mailbox: key };
}

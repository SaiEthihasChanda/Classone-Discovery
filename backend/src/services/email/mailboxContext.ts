/**
 * Whose mailbox the current code is working in.
 *
 * Each person who connects their Gmail has their own mailbox; conversations carry `mailbox` (the
 * person's sign-in email). There is no separate sales mailbox: the "shared" mailbox is one of those connected
 * Gmails, the one an admin picked to send the app's own mail (Settings), else the first connected admin's.
 * Threads without a `mailbox` belong to it, and so do background jobs that are about no one in particular.
 *
 * Inside the inbox poller the mailbox is set explicitly (`inMailbox`); inside an API request it is the
 * signed-in person. With sign-in off (local development, tests) everyone works in the shared mailbox.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { env } from '../../config/env.js';
import { requestContext } from '../../middleware/requestContext.js';
import { AppUserModel } from '../../models/appUser.model.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { getState } from '../../models/systemState.model.js';

export interface MailboxRef {
  /** Stored on conversations as `mailbox`. */
  key: string;
  /** The Gmail address itself: mail from it is ours. */
  address: string;
  /** When it was linked to the app: older mail is history (imported, never drafted for). Unset for the shared mailbox. */
  since?: Date;
}

const als = new AsyncLocalStorage<MailboxRef>();

let chosen: string | null = null;

/** The connected mailbox that sends mail about no one in particular (EMAIL_FROM_ADDRESS only when none is connected). */
export const sharedMailbox = (): string => chosen ?? env.EMAIL_FROM_ADDRESS.toLowerCase();

export const SENDING_MAILBOX_STATE = 'sendingMailbox';

/** Re-reads which mailbox that is: the one an admin picked, else the first connected admin's, else the first connected. */
export async function refreshSharedMailbox(): Promise<string> {
  const [picked, accounts, admins] = await Promise.all([
    getState<string>(SENDING_MAILBOX_STATE),
    MailboxAccountModel.find({}, { email: 1 }).sort({ connectedAt: 1 }).lean(),
    AppUserModel.find({ role: 'admin' }, { email: 1 }).lean(),
  ]);
  const keys = accounts.map((a) => a.email);
  const adminSet = new Set(admins.map((a) => a.email.toLowerCase()));
  chosen = (picked && keys.includes(picked) ? picked : keys.find((k) => adminSet.has(k)) ?? keys[0]) ?? null;
  return sharedMailbox();
}

/** The mailbox mail to or from this person goes through: their own Gmail when connected, else the shared one. */
export async function mailboxForPerson(email: string | undefined): Promise<string> {
  const key = email?.trim().toLowerCase();
  return key && (await MailboxAccountModel.exists({ email: key })) ? key : sharedMailbox();
}

/** A mailbox's Gmail address (its key when it is not connected). */
export async function addressOfMailbox(key: string): Promise<string> {
  return (await MailboxAccountModel.findOne({ email: key }, { gmailAddress: 1 }).lean())?.gmailAddress ?? key;
}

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

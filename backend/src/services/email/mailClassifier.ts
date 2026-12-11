/**
 * Sorts incoming mail into genuine conversations and "other mail" (promotions, notifications, spam).
 *
 * No AI: Gmail's own tabs, mailing-list headers and automated-sender addresses decide, and what the team has
 * taught it (mail_rules: "Mark as spam" / "Not spam") wins over both. A learned rule for an address beats one
 * for its domain, so a genuine colleague at a domain marked as spam can still be let through.
 */
import { MailRuleModel } from '../../models/mailRule.model.js';

export type MailCategory = 'genuine' | 'promotion' | 'notification' | 'spam';
export const OTHER_CATEGORIES: MailCategory[] = ['promotion', 'notification', 'spam'];

/** What the classifier reads off a mail (RawMail in inboxPoller.ts carries these). */
export interface ClassifiableMail {
  from: string;
  /** Gmail's tab or a mailing-list header: promotion (Promotions, list mail) or notification (Updates, Social, Forums). */
  bulkKind?: 'promotion' | 'notification' | 'spam';
  automatic?: boolean;
}

const BOUNCE = /^(mailer-daemon|postmaster)@/i;
// "noreply", "payments-noreply", "do-not-reply", "notifications", "mailer"… anywhere in the local part.
const NO_REPLY = /^[^@]*(no-?reply|do-?not-?reply|notification|mailer|bounce)[^@]*@/i;

let cache: { at: number; rules: Map<string, 'spam' | 'genuine'> } | null = null;
const CACHE_MS = 60_000;

async function rules(): Promise<Map<string, 'spam' | 'genuine'>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.rules;
  const docs = (await MailRuleModel.find({}, { pattern: 1, kind: 1 }).lean()) as Array<{ pattern: string; kind: 'spam' | 'genuine' }>;
  cache = { at: Date.now(), rules: new Map(docs.map((d) => [d.pattern, d.kind])) };
  return cache.rules;
}

/** The learned verdict for an address, if any: its own rule first, then its domain's. */
export async function learnedVerdict(address: string): Promise<'spam' | 'genuine' | undefined> {
  const a = address.trim().toLowerCase();
  const r = await rules();
  return r.get(a) ?? r.get(a.slice(a.indexOf('@')));
}

export async function classifyMail(mail: ClassifiableMail): Promise<{ category: MailCategory; reason: string }> {
  const learned = await learnedVerdict(mail.from);
  if (learned === 'spam') return { category: 'spam', reason: 'Marked as spam by the team' };
  if (learned === 'genuine') return { category: 'genuine', reason: 'Marked as genuine by the team' };
  if (mail.bulkKind === 'spam') return { category: 'spam', reason: 'Gmail put it in Spam' };
  if (BOUNCE.test(mail.from)) return { category: 'notification', reason: 'Delivery failure' };
  if (mail.bulkKind === 'promotion') return { category: 'promotion', reason: 'Newsletter / promotion' };
  if (mail.bulkKind === 'notification') return { category: 'notification', reason: 'Service notification' };
  if (NO_REPLY.test(mail.from)) return { category: 'notification', reason: 'Automated sender' };
  return { category: 'genuine', reason: '' };
}

export const isBounce = (address: string): boolean => BOUNCE.test(address);

/** "Mark as spam" / "Not spam": remembers the sender (or their whole domain). Returns the pattern stored. */
export async function teachSender(address: string, kind: 'spam' | 'genuine', scope: 'sender' | 'domain', by?: string): Promise<string> {
  const a = address.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)) throw new Error('Not an email address');
  const pattern = scope === 'domain' ? a.slice(a.indexOf('@')) : a;
  await MailRuleModel.updateOne({ pattern }, { $set: { kind, createdBy: by } }, { upsert: true });
  // A sender-level verdict replaces an older opposite one for the same address.
  cache = null;
  return pattern;
}

/** Test seam. */
export function resetClassifierCache(): void {
  cache = null;
}

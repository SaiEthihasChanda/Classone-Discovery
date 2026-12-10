/**
 * "Other mail" (promotions, notifications, spam) and the team's corrections to the sorter, plus the people
 * from the mailbox who are not in the CRM yet (Prospects → "From your mail").
 *
 * Marking someone as spam closes their conversations everywhere and files their mail under Other; marking
 * them genuine brings their mail back as a conversation (as history: no AI, no draft). Either way the
 * verdict is remembered (mail_rules) for their future mail.
 */
import { InboundEmailModel } from '../../models/inboundEmail.model.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { ContactModel } from '../../models/contact.model.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { escapeRegex } from '../../utils/regex.js';
import { OTHER_CATEGORIES, teachSender, type MailCategory } from './mailClassifier.js';
import { inMailbox, mailboxFilter, sharedMailbox } from './mailboxContext.js';
import { processMail } from './inboxPoller.js';
import { personToLead } from './conversationService.js';

export type Scope = 'sender' | 'domain';

/** Matches the address itself, or everyone at its domain. */
function senderRegex(address: string, scope: Scope): RegExp {
  const a = address.trim().toLowerCase();
  return scope === 'domain' ? new RegExp(`@${escapeRegex(a.slice(a.indexOf('@') + 1))}$`, 'i') : new RegExp(`^${escapeRegex(a)}$`, 'i');
}

export interface OtherMailItem {
  id: string;
  from: string;
  fromName?: string;
  subject: string;
  bodyText: string;
  receivedAt: Date;
  category: MailCategory;
  reason?: string;
}

/** The signed-in person's other mail, newest first; `before` pages back. */
export async function listOtherMail(opts: { category?: MailCategory; q?: string; before?: Date; limit?: number } = {}): Promise<{ items: OtherMailItem[]; counts: Record<string, number> }> {
  const base = { ...mailboxFilter(), direction: 'inbound', category: { $in: OTHER_CATEGORIES } };
  const find: Record<string, unknown> = { ...base };
  if (opts.category) find.category = opts.category;
  if (opts.before) find.receivedAt = { $lt: opts.before };
  if (opts.q?.trim()) {
    const rx = new RegExp(escapeRegex(opts.q.trim()), 'i');
    find.$and = [{ $or: [{ from: rx }, { fromName: rx }, { subject: rx }] }];
  }
  const [docs, grouped] = await Promise.all([
    InboundEmailModel.find(find).sort({ receivedAt: -1 }).limit(Math.min(opts.limit ?? 50, 200)).lean(),
    InboundEmailModel.aggregate([{ $match: base }, { $group: { _id: '$category', n: { $sum: 1 } } }]),
  ]);
  return {
    items: (docs as any[]).map((d) => ({
      id: String(d._id),
      from: d.from,
      fromName: d.fromName,
      subject: d.subject,
      bodyText: String(d.bodyText ?? '').slice(0, 4000),
      receivedAt: d.receivedAt,
      category: d.category,
      reason: d.action,
    })),
    counts: Object.fromEntries((grouped as Array<{ _id: string; n: number }>).map((g) => [g._id, g.n])),
  };
}

/** "Mark as spam": remembered for their future mail; their conversations close and their mail moves to Other. */
export async function markSpam(address: string, scope: Scope, by?: string): Promise<{ pattern: string; conversations: number; mails: number }> {
  const pattern = await teachSender(address, 'spam', scope, by);
  const rx = senderRegex(address, scope);
  const threads = await EmailThreadModel.updateMany(
    { $or: [{ contactEmail: rx }, { leadEmailSnapshot: rx }], status: { $ne: 'closed' } },
    {
      $set: { status: 'closed', closedReason: 'spam' },
      $unset: { awaitingReplySince: '', autoReplyDueAt: '', draftType: '', draftSubject: '', draftBody: '', draftModel: '', draftCreatedAt: '', draftIntent: '' },
    },
  );
  // Already-closed conversations are hidden too.
  await EmailThreadModel.updateMany({ $or: [{ contactEmail: rx }, { leadEmailSnapshot: rx }], status: 'closed', closedReason: { $ne: 'spam' } }, { $set: { closedReason: 'spam' } });
  const mails = await InboundEmailModel.updateMany({ direction: 'inbound', from: rx }, { $set: { status: 'ignored', category: 'spam', action: 'Marked as spam by the team' } });
  await ContactModel.updateMany({ email: rx, 'prospect.status': 'candidate' }, { $set: { 'prospect.status': 'dismissed' } });
  return { pattern, conversations: threads.modifiedCount, mails: mails.modifiedCount };
}

/**
 * "Not spam": remembered, and their mail filed under Other is brought back onto their conversation in the
 * mailbox it arrived in — as history (already read, no AI, no draft).
 */
export async function markGenuine(address: string, scope: Scope, by?: string): Promise<{ pattern: string; restored: number }> {
  const pattern = await teachSender(address, 'genuine', scope, by);
  const rx = senderRegex(address, scope);
  await EmailThreadModel.updateMany({ $or: [{ contactEmail: rx }, { leadEmailSnapshot: rx }], closedReason: 'spam' }, { $set: { status: 'replied' }, $unset: { closedReason: '' } });
  const docs = (await InboundEmailModel.find({ direction: 'inbound', from: rx, category: { $in: OTHER_CATEGORIES } }).sort({ receivedAt: 1 }).lean()) as any[];
  const accounts = new Map(((await MailboxAccountModel.find({}, { email: 1, gmailAddress: 1 }).lean()) as any[]).map((a) => [a.email, a.gmailAddress as string]));
  const addr = (list?: string[]) => (list ?? []).map((email) => ({ email }));
  let restored = 0;
  for (const d of docs) {
    const key = d.mailbox ?? sharedMailbox();
    await InboundEmailModel.deleteOne({ _id: d._id });
    await inMailbox({ key, address: accounts.get(key) ?? sharedMailbox() }, () =>
      processMail(
        { gmailId: d.gmailId, gmailThreadId: d.gmailThreadId, rfcMessageId: d.rfcMessageId, from: d.from, fromName: d.fromName, recipients: { to: addr(d.to), cc: addr(d.cc), bcc: addr(d.bcc) }, subject: d.subject ?? '', bodyText: d.bodyText ?? '', receivedAt: new Date(d.receivedAt), unread: false },
        { history: true },
      ),
    );
    restored += 1;
  }
  return { pattern, restored };
}

export interface ProspectCandidate {
  email: string;
  name?: string;
  institution?: string;
  title?: string;
  firstSeenAt?: Date;
  lastSeenAt?: Date;
  messages?: number;
}

/** People from the mailboxes who are not in the CRM, most recent first. */
export async function listMailProspects(q = '', limit = 200): Promise<{ items: ProspectCandidate[]; total: number }> {
  const find: Record<string, unknown> = { 'prospect.status': 'candidate', leadId: { $exists: false }, doNotContact: { $ne: true } };
  if (q.trim()) {
    const rx = new RegExp(escapeRegex(q.trim()), 'i');
    find.$or = [{ email: rx }, { name: rx }, { institution: rx }];
  }
  const [docs, total] = await Promise.all([ContactModel.find(find).sort({ 'prospect.lastSeenAt': -1 }).limit(Math.min(limit, 500)).lean(), ContactModel.countDocuments(find)]);
  return {
    items: (docs as any[]).map((c) => ({
      email: c.email,
      name: c.name,
      institution: c.institution,
      title: c.title,
      firstSeenAt: c.prospect?.firstSeenAt,
      lastSeenAt: c.prospect?.lastSeenAt,
      messages: c.prospect?.messages,
    })),
    total,
  };
}

/** Add to the CRM (a lead waiting for approval) or dismiss. */
export async function decideMailProspect(email: string, action: 'add' | 'dismiss'): Promise<{ leadId?: string }> {
  const key = email.trim().toLowerCase();
  if (action === 'dismiss') {
    await ContactModel.updateOne({ email: key }, { $set: { 'prospect.status': 'dismissed' } });
    return {};
  }
  const lead = await personToLead(key);
  await ContactModel.updateOne({ email: key }, { $set: { 'prospect.status': 'added' } });
  return { leadId: lead.id };
}

/**
 * One-off, safe to repeat: mail sorted out before "Other mail" existed gets its category, and people the
 * mailboxes already knew (not in the CRM, not the team) become prospect candidates.
 */
export async function backfillOtherMail(): Promise<void> {
  const { isTeamEmail } = await import('./teamMembers.js');
  // Fetches refused by Gmail's rate limit never read the mail: forget them so the import fetches them again.
  const quota = await InboundEmailModel.deleteMany({ status: 'failed', error: /quota exceeded|rate ?limit/i });
  if (quota.deletedCount) console.log(`[inbox] ${quota.deletedCount} mail(s) refused by Gmail's rate limit will be fetched again`);
  const base = { direction: 'inbound', status: 'ignored', category: { $exists: false } };
  const a = await InboundEmailModel.updateMany({ ...base, action: 'Newsletter / notification' }, { $set: { category: 'promotion' } });
  const b = await InboundEmailModel.updateMany({ ...base, action: { $in: ['Automated sender', 'Delivery failure — thread closed as bounced'] } }, { $set: { category: 'notification' } });
  const people = (await ContactModel.find({ leadId: { $exists: false }, 'prospect.status': { $exists: false } }, { email: 1, lastMessageAt: 1 }).lean()) as Array<{ email: string; lastMessageAt?: Date }>;
  let candidates = 0;
  for (const c of people) {
    if (await isTeamEmail(c.email)) continue;
    const messages = await InboundEmailModel.countDocuments({ from: c.email, status: 'processed' });
    // Only ever in Cc: on record, but not someone we have written with.
    if (!messages && !(await EmailThreadModel.exists({ contactEmail: c.email }))) continue;
    await ContactModel.updateOne({ email: c.email }, { $set: { 'prospect.status': 'candidate', 'prospect.lastSeenAt': c.lastMessageAt, 'prospect.messages': messages } });
    candidates += 1;
  }
  if (a.modifiedCount + b.modifiedCount + candidates) console.log(`[inbox] sorted ${a.modifiedCount + b.modifiedCount} older mail(s) into Other mail; ${candidates} prospect candidate(s) from earlier mail`);
}

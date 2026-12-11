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
import { ApiError } from '../../middleware/errorHandler.js';
import { escapeRegex } from '../../utils/regex.js';
import { OTHER_CATEGORIES, teachSender, type MailCategory } from './mailClassifier.js';
import { inMailboxOf, mailboxFilter, mailboxKey, sharedMailbox } from './mailboxContext.js';
import { attachmentFromMailbox, currentSource, processMail, type RawMail } from './inboxPoller.js';
import { inGmail } from './mailActions.js';
import { getTransportFor } from './transports/index.js';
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
  const base = { ...mailboxFilter(), direction: 'inbound', category: { $in: OTHER_CATEGORIES }, trashedAt: { $exists: false } };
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
  let restored = 0;
  for (const d of docs) {
    await InboundEmailModel.deleteOne({ _id: d._id });
    await inMailboxOf(d.mailbox ?? sharedMailbox(), () => processMail(rawOf(d), { history: true }));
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

/** The mail as it was read, from its record. */
function rawOf(d: any): RawMail {
  const addr = (list?: string[]) => (list ?? []).map((email) => ({ email }));
  return { gmailId: d.gmailId, gmailThreadId: d.gmailThreadId, rfcMessageId: d.rfcMessageId, from: d.from, fromName: d.fromName, recipients: { to: addr(d.to), cc: addr(d.cc), bcc: addr(d.bcc) }, subject: d.subject ?? '', bodyText: d.bodyText ?? '', receivedAt: new Date(d.receivedAt), unread: false };
}

// --- One other mail --------------------------------------------------------------------------------

async function ownOther(id: string): Promise<any> {
  const doc = await InboundEmailModel.findOne({ $and: [{ _id: id, category: { $in: OTHER_CATEGORIES } }, mailboxFilter()] }).lean();
  if (!doc) throw ApiError.notFound('Mail');
  return doc;
}

/** How to leave a mailing list: a one-click address, a page to open, or a mail to send. */
function unsubscribeWays(u: RawMail['unsubscribe']): { post?: string; link?: string; mail?: { to: string; subject: string; body: string } } | undefined {
  if (!u) return undefined;
  const urls = [...u.header.matchAll(/<([^>]+)>/g)].map((m) => m[1]!.trim());
  const link = urls.find((x) => /^https:\/\//i.test(x));
  const to = /^mailto:([^?]+)(?:\?(.*))?$/i.exec(urls.find((x) => /^mailto:/i.test(x)) ?? '');
  const query = new URLSearchParams(to?.[2] ?? '');
  const email = to ? decodeURIComponent(to[1]!).trim().toLowerCase() : '';
  const mail = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) ? { to: email, subject: (query.get('subject') ?? 'unsubscribe').slice(0, 300), body: (query.get('body') ?? 'unsubscribe').slice(0, 1000) } : undefined;
  if (link) return u.oneClick ? { post: link } : { link };
  return mail ? { mail } : undefined;
}

/** A mail of the other kind, opened: its formatting, its files, and how to unsubscribe. Read from Gmail. */
export async function openOther(id: string) {
  const d = await ownOther(id);
  const source = currentSource();
  const [html, raw] = await Promise.all([source?.html?.(d.gmailId).catch(() => null) ?? null, source?.get(d.gmailId).catch(() => null) ?? null]);
  return {
    html,
    attachments: (raw?.attachments ?? []).map((a) => ({ filename: a.filename, size: a.size })),
    to: d.to ?? [],
    // Unsubscribing from spam only tells the sender the address is read.
    unsubscribe: d.category === 'spam' ? undefined : unsubscribeWays(raw?.unsubscribe),
  };
}

export async function otherAttachment(id: string, index: number) {
  const d = await ownOther(id);
  const listed = (await currentSource()?.get(d.gmailId))?.attachments?.[index];
  const file = listed && (await attachmentFromMailbox(d.gmailId, index, listed.filename));
  if (!file) throw ApiError.notFound('Attachment');
  return file;
}

/** Unsubscribes by mail (a one-click address is called by the page itself). */
export async function unsubscribeByMail(id: string): Promise<void> {
  const d = await ownOther(id);
  const way = unsubscribeWays((await currentSource()?.get(d.gmailId))?.unsubscribe);
  if (!way?.mail) throw new ApiError(400, 'This mail cannot be unsubscribed from by mail.');
  await (await getTransportFor(mailboxKey())).send({ to: way.mail.to, subject: way.mail.subject, text: way.mail.body });
}

/** Brings one mail into the conversations; the sender's other mail is sorted as before. Returns where it is now. */
export async function keepOther(id: string): Promise<{ person: string; threadId: string }> {
  const d = await ownOther(id);
  if (d.category === 'spam') await currentSource()?.modify?.([d.gmailId], ['INBOX'], ['SPAM']).catch(() => {});
  let thread = await EmailThreadModel.findOne({ $and: [mailboxFilter(), { 'messages.messageId': d.gmailId }] }, { _id: 1 }).lean();
  if (thread) {
    await EmailThreadModel.updateOne({ _id: thread._id }, { $set: { status: 'replied' }, $unset: { closedReason: '' } });
    await InboundEmailModel.updateMany({ threadId: String(thread._id), direction: 'inbound' }, { $set: { status: 'processed', action: 'Not spam' }, $unset: { category: '' } });
  } else {
    await InboundEmailModel.deleteOne({ _id: d._id });
    const files = (await currentSource()?.get(d.gmailId).catch(() => null))?.attachments;
    await processMail({ ...rawOf(d), attachments: files }, { history: true, genuine: true });
    thread = await EmailThreadModel.findOne({ $and: [mailboxFilter(), { 'messages.messageId': d.gmailId }] }, { _id: 1 }).lean();
    if (!thread) throw new ApiError(500, 'It could not be moved.');
  }
  return { person: d.from, threadId: String(thread._id) };
}

/** Moves other mail to Gmail's Trash. */
export async function trashOther(ids: string[]): Promise<void> {
  const docs = (await InboundEmailModel.find({ $and: [{ _id: { $in: ids }, category: { $in: OTHER_CATEGORIES } }, mailboxFilter()] }, { gmailId: 1 }).lean()) as Array<{ gmailId: string }>;
  const gmailIds = docs.map((d) => d.gmailId);
  await inGmail((s) => s.trash?.(gmailIds, true));
  await InboundEmailModel.updateMany({ gmailId: { $in: gmailIds } }, { $set: { trashedAt: new Date() } });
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

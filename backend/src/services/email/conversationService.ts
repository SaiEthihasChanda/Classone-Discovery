/**
 * Conversations — the mailbox organised by person.
 *
 * A "person" is an email address the mailbox has exchanged mail with: a CRM
 * lead, or a contact who is not in the CRM (yet). Their counts — unread
 * messages, conversations waiting for our reply, AI drafts ready — are worked
 * out from the threads on every read rather than stored, so they can't drift.
 *
 * Sending always goes through outreachService.sendOnThread (threaded, recorded,
 * follow-up timer re-armed). A reply typed here goes out on Send — a person
 * wrote it, so there is no approval step; an AI suggestion only fills the
 * editor and is never sent by itself.
 */
import { escapeRegex } from '../../utils/regex.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { AppUserModel } from '../../models/appUser.model.js';
import { ContactModel, touchContact } from '../../models/contact.model.js';
import type { PipelineStage } from 'mongoose';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { LeadModel } from '../../models/lead.model.js';
import { repositories } from '../../repositories/index.js';
import { env } from '../../config/env.js';
import type { EmailThread, Lead } from '../../types/domain.js';
import { normalizeInstitutionKey, normalizeNameKey } from '../../utils/normalize.js';
import { triageInbound } from './inboundTriage.js';
import { markReadInMailbox } from './inboxPoller.js';
import { isTeamEmail } from './teamMembers.js';
import { folderOf } from './mailActions.js';
import { replyDrafts, type SavedDraft } from './mailDrafts.js';
import { queuedThreads } from './outbox.js';
import { mailboxFilter, mailboxKey, sharedMailbox } from './mailboxContext.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { draftOutreachEmail } from './outreachDraftService.js';
import { extraRecipients, recipientOf, replyAllCc, sendOnNewThread, sendOnThread, type MailAddOn, type SendExtras } from './outreachService.js';

export type PeopleFilter = 'all' | 'needs_reply' | 'overdue' | 'unread' | 'drafts' | 'leads' | 'new' | 'starred' | 'archived' | 'snoozed' | 'trash';

export interface Person {
  email: string;
  name: string;
  title?: string;
  institution?: string;
  leadId?: string;
  leadStatus?: string;
  score?: number;
  doNotContact: boolean;
  conversations: number;
  /** Incoming messages not opened yet. */
  unread: number;
  /** Conversations whose last message is theirs and still wants an answer. */
  needsReply: number;
  /** AI drafts ready to review. */
  drafts: number;
  /** Conversations waiting longer than OVERDUE_HOURS for a real answer. */
  overdue: number;
  /** Oldest message of theirs still waiting for an answer. */
  waitingSince?: Date;
  /** Holding replies are sent for them when a reply is overdue. */
  autoReply: boolean;
  /** The next holding reply, when one is pending. */
  autoReplyDueAt?: Date;
  lastAt?: Date;
  lastSnippet?: string;
  lastSubject?: string;
  lastDirection?: 'inbound' | 'outbound';
  /** A teammate (someone who signs in here): internal conversation. */
  team?: boolean;
  starred?: boolean;
  /** Everyone else on the latest mail (names, else addresses): the first few, and how many in all. */
  others: string[];
  othersCount: number;
}

const EPOCH = new Date(0);

/** Intents whose last message doesn't need an answer from us. */
const NO_ANSWER = ['unsubscribe', 'out_of_office', 'not_interested'];

const emailKey = { $toLower: { $ifNull: ['$contactEmail', '$leadEmailSnapshot'] } };

/** Works out `owner`, `live` (its mails that are not deleted), `last`, `writer` (their latest) and `folder`. */
export const folderStages = (): PipelineStage.AddFields[] => [
  {
    $addFields: {
      owner: emailKey,
      live: { $filter: { input: '$messages', cond: { $not: ['$$this.trashedAt'] } } },
    },
  },
  { $addFields: { gone: { $and: [{ $gt: [{ $size: '$messages' }, 0] }, { $eq: [{ $size: '$live' }, 0] }] } } },
  { $addFields: { live: { $cond: ['$gone', '$messages', '$live'] } } },
  {
    $addFields: {
      last: { $arrayElemAt: ['$live', -1] },
      writer: { $arrayElemAt: [{ $filter: { input: '$live', cond: { $eq: ['$$this.direction', 'inbound'] } } }, -1] },
    },
  },
  // Which folder it is in (the same rules as folderOf in mailActions.ts).
  {
    $addFields: {
      folder: {
        $switch: {
          branches: [
            { case: '$gone', then: 'trash' },
            { case: { $and: [{ $gt: ['$snoozedUntil', new Date()] }, { $gte: ['$snoozedAt', { $ifNull: ['$last.sentAt', EPOCH] }] }] }, then: 'snoozed' },
            { case: { $and: [{ $gt: ['$archivedAt', EPOCH] }, { $gte: ['$archivedAt', { $ifNull: ['$last.sentAt', EPOCH] }] }] }, then: 'archived' },
          ],
          default: 'inbox',
        },
      },
    },
  },
];

/** The conversations a list shows. Search looks everywhere but the trash, like Gmail's. */
function inFolder(filter: PeopleFilter, q: string): Record<string, unknown> {
  if (filter === 'starred') return { starredAt: { $gt: EPOCH }, folder: { $ne: 'trash' } };
  if (filter === 'archived' || filter === 'snoozed' || filter === 'trash') return { folder: filter };
  return q.trim() ? { folder: { $ne: 'trash' } } : { folder: 'inbox' };
}

/** People with mail, newest activity first — the Conversations panels. */
export async function listPeople(filter: PeopleFilter = 'all', q = ''): Promise<Person[]> {
  const rows = (await EmailThreadModel.aggregate([
    // Only the signed-in person's own mailbox.
    // Spam conversations are hidden (their mail is under Other mail).
    { $match: { ...mailboxFilter(), closedReason: { $ne: 'spam' } } },
    ...folderStages(),
    { $match: inFolder(filter, q) },
    // A group conversation shows under everyone on it; what waits for us counts under whoever wrote last.
    { $addFields: { people: { $setUnion: [['$owner'], { $ifNull: ['$participants', []] }] } } },
    { $addFields: { email: '$people', holder: { $cond: [{ $in: ['$writer.fromAddress', '$people'] }, '$writer.fromAddress', '$owner'] } } },
    {
      $addFields: {
        lastAt: { $ifNull: ['$last.sentAt', '$updatedAt'] },
        unread: { $size: { $filter: { input: '$live', cond: { $and: [{ $eq: ['$$this.direction', 'inbound'] }, { $not: ['$$this.readAt'] }] } } } },
        // Waiting for a real answer from us (an automatic holding reply doesn't count as one).
        waiting: { $cond: [{ $and: [{ $ne: [{ $ifNull: ['$awaitingReplySince', null] }, null] }, { $ne: ['$status', 'closed'] }] }, 1, 0] },
        late: {
          $cond: [{ $and: [{ $ne: [{ $ifNull: ['$awaitingReplySince', null] }, null] }, { $ne: ['$status', 'closed'] }, { $lte: ['$awaitingReplySince', new Date(Date.now() - env.OVERDUE_HOURS * 3_600_000)] }] }, 1, 0],
        },
        hasDraft: { $cond: [{ $and: [{ $eq: ['$status', 'draft'] }, { $ne: [{ $ifNull: ['$draftBody', null] }, null] }] }, 1, 0] },
      },
    },
    // The messages themselves are not needed past here: sorting without them stays small.
    { $unset: ['messages', 'live', 'writer'] },
    { $unwind: '$email' },
    { $addFields: { mine: { $eq: ['$email', '$holder'] }, isOwner: { $eq: ['$email', '$owner'] } } },
    { $addFields: Object.fromEntries(['unread', 'waiting', 'late', 'hasDraft'].map((f) => [f, { $cond: ['$mine', `$${f}`, 0] }])) },
    { $sort: { lastAt: -1 } },
    {
      $group: {
        _id: '$email',
        conversations: { $sum: 1 },
        unread: { $sum: '$unread' },
        needsReply: { $sum: '$waiting' },
        overdue: { $sum: '$late' },
        waitingSince: { $min: { $cond: [{ $and: ['$mine', { $ne: ['$status', 'closed'] }] }, '$awaitingReplySince', null] } },
        autoReplyDueAt: { $min: { $cond: ['$mine', '$autoReplyDueAt', null] } },
        drafts: { $sum: '$hasDraft' },
        lastAt: { $first: '$lastAt' },
        lastSnippet: { $first: { $ifNull: ['$last.bodyText', '$draftBody'] } },
        lastSubject: { $first: { $ifNull: ['$last.subject', '$subjectLine'] } },
        lastDirection: { $first: '$last.direction' },
        lastMail: { $first: { from: '$last.fromAddress', to: '$last.to', cc: '$last.cc', bcc: '$last.bcc' } },
        onIt: { $first: '$people' },
        leadId: { $max: { $cond: ['$isOwner', '$leadId', null] } },
        contactName: { $max: { $cond: ['$isOwner', '$contactName', null] } },
        team: { $max: { $cond: ['$team', 1, 0] } },
        starred: { $max: { $cond: [{ $gt: ['$starredAt', EPOCH] }, 1, 0] } },
      },
    },
    { $sort: { lastAt: -1 } },
  ])) as Array<{ _id: string; leadId?: string; contactName?: string; lastMail?: MailPeople; onIt?: string[] } & Omit<Person, 'email' | 'name' | 'doNotContact' | 'autoReply'>>;

  const emails = rows.map((r) => r._id).filter(Boolean);
  const own = await ownAddresses();
  const othersOf = new Map(rows.map((r) => [r._id, othersOn(r.lastMail, [...own, r._id], r.onIt)]));
  const [leadDocs, contacts, names] = await Promise.all([
    LeadModel.find({ $or: [{ _id: { $in: rows.map((r) => r.leadId).filter((id): id is string => /^[a-f\d]{24}$/i.test(id ?? '')) } }, { 'person.email': { $in: emails } }] })
      .select({ person: 1, institution: 1, status: 1, doNotContact: 1, 'aiScoring.relevanceScore': 1 })
      .lean(),
    ContactModel.find({ email: { $in: emails } }).lean(),
    namesOf([...othersOf.values()].flatMap((list) => list.slice(0, OTHERS_SHOWN))),
  ]);
  const leadById = new Map(leadDocs.map((l) => [String(l._id), l]));
  const leadByEmail = new Map(leadDocs.map((l) => [String(l.person?.email ?? '').toLowerCase(), l]));
  const contactByEmail = new Map(contacts.map((c) => [c.email, c]));

  let people: Person[] = rows
    .filter((r) => r._id)
    .map((r) => {
      const lead = (r.leadId && leadById.get(r.leadId)) || leadByEmail.get(r._id);
      const c = contactByEmail.get(r._id);
      return {
        email: r._id,
        name: lead?.person?.name ?? c?.name ?? r.contactName ?? r._id,
        title: lead?.person?.title ?? c?.title ?? undefined,
        institution: lead?.institution?.name ?? c?.institution ?? undefined,
        leadId: lead ? String(lead._id) : undefined,
        leadStatus: lead?.status,
        score: lead?.aiScoring?.relevanceScore ?? undefined,
        doNotContact: Boolean(lead?.doNotContact || c?.doNotContact),
        conversations: r.conversations,
        unread: r.unread,
        needsReply: r.needsReply,
        drafts: r.drafts,
        overdue: r.overdue,
        waitingSince: r.waitingSince ?? undefined,
        autoReply: Boolean(c?.autoReply),
        autoReplyDueAt: r.autoReplyDueAt ?? undefined,
        lastAt: r.lastAt,
        lastSnippet: r.lastSnippet ? String(r.lastSnippet).replace(/\s+/g, ' ').slice(0, 140) : undefined,
        lastSubject: r.lastSubject,
        lastDirection: r.lastDirection,
        team: Boolean((r as { team?: number }).team),
        starred: Boolean(r.starred),
        others: othersOf.get(r._id)!.slice(0, OTHERS_SHOWN).map((e) => names[e] ?? e),
        othersCount: othersOf.get(r._id)!.length,
      };
    });

  if (filter === 'needs_reply') people = people.filter((p) => p.needsReply > 0);
  else if (filter === 'overdue') people = people.filter((p) => p.overdue > 0);
  else if (filter === 'unread') people = people.filter((p) => p.unread > 0);
  else if (filter === 'drafts') people = people.filter((p) => p.drafts > 0);
  else if (filter === 'leads') people = people.filter((p) => p.leadId);
  else if (filter === 'new') people = people.filter((p) => !p.leadId);
  const needle = q.trim().toLowerCase();
  if (needle) {
    const inMail = await peopleWithMailAbout(needle);
    people = people.filter((p) => inMail.has(p.email) || [p.name, p.email, p.institution].some((v) => v?.toLowerCase().includes(needle)));
  }
  return people;
}

interface MailPeople {
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
}

/** How many of the other people a list spells out. */
const OTHERS_SHOWN = 5;

/** The mailbox's own addresses: never "someone else on the mail". */
async function ownAddresses(): Promise<string[]> {
  const key = mailboxKey();
  const account = await MailboxAccountModel.findOne({ email: key }, { gmailAddress: 1 }).lean();
  return [key, ...(account ? [account.gmailAddress] : [])];
}

/** Everyone on a mail except `skip`; on older mail recorded without its recipients, everyone on the conversation. */
function othersOn(mail: MailPeople | undefined, skip: string[], conversation: string[] = []): string[] {
  const listed = [mail?.from, ...(mail?.to ?? []), ...(mail?.cc ?? []), ...(mail?.bcc ?? [])];
  const all = mail?.to?.length || mail?.cc?.length ? listed : [...listed, ...conversation];
  return [...new Set(all.flatMap((e) => (e ? [e.toLowerCase()] : [])))].filter((e) => !skip.includes(e));
}

/** Who has a conversation whose subject or text contains this. */
async function peopleWithMailAbout(needle: string): Promise<Set<string>> {
  const rx = new RegExp(escapeRegex(needle), 'i');
  const docs = await EmailThreadModel.find(
    { $and: [mailboxFilter(), { $or: [{ subjectLine: rx }, { 'messages.subject': rx }, { 'messages.bodyText': rx }, { 'messages.attachments.filename': rx }] }] },
    { contactEmail: 1, leadEmailSnapshot: 1, participants: 1 },
  ).lean();
  return new Set(docs.flatMap((d) => [(d.contactEmail ?? d.leadEmailSnapshot).toLowerCase(), ...(d.participants ?? [])]));
}

/** Counts for the sidebar badge: people with unread mail, and AI drafts ready. */
export async function conversationSummary(): Promise<{ unreadPeople: number; drafts: number; needsReply: number; overdue: number }> {
  const people = await listPeople('all');
  return {
    unreadPeople: people.filter((p) => p.unread > 0).length,
    drafts: people.reduce((n, p) => n + p.drafts, 0),
    needsReply: people.filter((p) => p.needsReply > 0).length,
    overdue: people.filter((p) => p.overdue > 0).length,
  };
}

/** One person: their details, lead summary and every conversation with its messages. */
export async function personDetail(email: string) {
  const key = email.trim().toLowerCase();
  const threadDocs = await EmailThreadModel.find({ $and: [{ $or: [{ contactEmail: key }, { leadEmailSnapshot: key }, { participants: key }] }, mailboxFilter()] }).lean();
  const threads = (await Promise.all(threadDocs.map((t) => repositories.threads.findById(String(t._id))))).filter((t): t is EmailThread => Boolean(t));
  const lastAt = (t: EmailThread) => new Date(t.messages.at(-1)?.sentAt ?? t.draftCreatedAt ?? t.updatedAt).getTime();
  threads.sort((a, b) => lastAt(b) - lastAt(a));

  // On a group conversation the lead and the name belong to the person it is with, not to everyone on it.
  const owned = threads.filter((t) => [t.contactEmail, t.leadEmailSnapshot].some((e) => e?.toLowerCase() === key));
  const leadId = owned.find((t) => t.leadId)?.leadId;
  const lead = leadId ? await repositories.leads.findById(leadId) : await findLeadByEmail(key);
  const contact = (await ContactModel.findOne({ email: key }).lean()) as Record<string, any> | null;
  const products = lead?.aiScoring.recommendedProductIds?.length
    ? (await Promise.all(lead.aiScoring.recommendedProductIds.map((id) => repositories.products.findByProductId(id)))).filter(Boolean).map((p) => p!.name)
    : [];
  const saved = await replyDrafts(threads.map((t) => t.id));
  if (!threads.length && !lead && !contact) throw ApiError.notFound('Person');
  return {
    person: {
      email: key,
      name: lead?.person.name ?? contact?.name ?? owned[0]?.contactName ?? key,
      title: lead?.person.title ?? contact?.title,
      institution: lead?.institution.name ?? contact?.institution,
      department: lead?.institution.department ?? contact?.department,
      phone: lead?.person.phone ?? contact?.phone,
      doNotContact: Boolean(lead?.doNotContact || contact?.doNotContact),
      autoReply: Boolean(contact?.autoReply),
      /** This person's follow-up override (unset = the global switch). */
      followUpMode: (contact?.followUpMode as 'auto' | 'manual' | undefined) ?? null,
      lastMessageAt: contact?.lastMessageAt,
    },
    lead: lead
      ? { id: lead.id, status: lead.status, score: lead.aiScoring.relevanceScore, products, summary: lead.research.summary, tags: lead.tags }
      : null,
    threads: await Promise.all(
      threads.map(async (t) => {
        const folder = folderOf(t);
        return { ...t, folder, messages: folder === 'trash' ? t.messages : t.messages.filter((m) => !m.trashedAt), reply: await replyRecipients(t), savedDraft: saved.get(t.id) };
      }),
    ),
    /** Names of everyone on these conversations, by address. */
    names: await namesOf(threads.flatMap((t) => [...(t.participants ?? []), ...t.messages.map((m) => m.fromAddress ?? '')])),
  };
}

export interface ReplyRecipients {
  to?: string;
  name?: string;
  cc: string[];
}

/** Who a reply on this conversation goes to, and who reply-all adds. */
async function replyRecipients(thread: EmailThread): Promise<ReplyRecipients> {
  const { email, contact } = await recipientOf(thread, 'answer');
  return { to: email, name: contact.name, cc: email ? await replyAllCc(thread, email) : [] };
}

export async function namesOf(emails: string[]): Promise<Record<string, string>> {
  const list = [...new Set(emails.filter(Boolean).map((e) => e.toLowerCase()))];
  const [users, contacts] = await Promise.all([AppUserModel.find({ email: { $in: list } }, { email: 1, name: 1 }).lean(), ContactModel.find({ email: { $in: list } }, { email: 1, name: 1 }).lean()]);
  const docs = [...users, ...contacts] as Array<{ email: string; name?: string | null }>;
  return Object.fromEntries(docs.flatMap((d) => (d.name ? [[d.email.toLowerCase(), d.name] as const] : [])));
}

async function findLeadByEmail(email: string): Promise<Lead | null> {
  const doc = await LeadModel.findOne({ 'person.email': { $regex: `^${escapeRegex(email)}$`, $options: 'i' } }).lean();
  return doc ? repositories.leads.findById(String(doc._id)) : null;
}

/** Opening a conversation: its incoming messages count as read, here and in Gmail. */
/** A conversation is only reachable from the mailbox it is in. */
export function assertOwnThread(thread: EmailThread | null): asserts thread is EmailThread {
  if (!thread || (thread.mailbox ?? sharedMailbox()) !== mailboxKey()) throw ApiError.notFound('Conversation');
}

export async function assertOwnThreadId(threadId: string): Promise<void> {
  assertOwnThread(await repositories.threads.findById(threadId));
}

export async function markThreadRead(threadId: string): Promise<void> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  const unread = thread.messages.filter((m) => m.direction === 'inbound' && !m.readAt).map((m) => m.messageId);
  if (!unread.length) return;
  await EmailThreadModel.updateOne({ _id: threadId }, { $set: { 'messages.$[m].readAt': new Date() } }, { arrayFilters: [{ 'm.direction': 'inbound', 'm.readAt': { $exists: false } }] });
  await markReadInMailbox(unread);
}

/** A reply typed in Conversations — sent now, threaded under the conversation. Clears any waiting AI draft. */
export async function replyOnThread(threadId: string, body: string, sentBy?: string, extras: SendExtras = {}): Promise<EmailThread> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  if (!body.trim()) throw new ApiError(400, 'Write something first.');
  const { email } = await recipientOf(thread, 'answer');
  if (!email) throw new ApiError(400, "This conversation has no email address — can't send.");
  const lastSubject = [...thread.messages].reverse().find((m) => m.subject)?.subject ?? thread.subjectLine;
  const subject = /^re:/i.test(lastSubject) ? lastSubject : `Re: ${lastSubject}`;
  await markThreadRead(thread.id);
  return sendOnThread(thread, { to: email, ...(await extraRecipients(thread, email, extras)), attachments: extras.attachments, html: extras.html, signature: extras.signature, subject, body: body.trim(), type: 'manual', draftedBy: 'human', sentBy, ...(thread.team ? { noFollowUp: true } : {}) });
}

/** A new conversation with anyone — a lead or someone new (who becomes a contact). */
export async function composeMessage(input: { to: string | string[]; subject: string; body: string; sentBy?: string; forwarded?: MailAddOn } & Omit<SendExtras, 'replyAll'>): Promise<EmailThread> {
  const seen = new Set<string>();
  const clean = (list: string[] = []) => list.map((a) => a.trim().toLowerCase()).filter((a) => a && !seen.has(a) && seen.add(a));
  const toList = clean([input.to].flat());
  const [cc, bcc] = [clean(input.cc), clean(input.bcc)];
  const everyone = [...toList, ...cc, ...bcc];
  // The conversation is filed under the first outside person; only mail among teammates alone is a team one.
  const outside: string[] = [];
  for (const a of everyone) if (!(await isTeamEmail(a))) outside.push(a);
  const to = outside[0] ?? toList[0] ?? '';
  if (!toList.length || !everyone.every((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a))) throw new ApiError(400, 'That is not an email address.');
  if (!input.subject.trim() || (!input.body.trim() && !input.forwarded)) throw new ApiError(400, 'A subject and a message are needed.');
  const team = !outside.length;
  const lead = team ? null : await findLeadByEmail(to);
  const contact = (await ContactModel.findOne({ email: to }).lean()) as { name?: string } | null;
  const mailbox = mailboxKey();
  // Mail goes out from the person's own Gmail: they must have connected it.
  if (mailbox !== sharedMailbox() && !(await MailboxAccountModel.exists({ email: mailbox }))) throw new ApiError(409, 'Connect your Gmail first, then write the message.');
  const thread = await repositories.threads.create({
    mailbox,
    ...(team ? { team: true } : {}),
    leadId: lead?.id,
    contactEmail: to,
    contactName: lead?.person.name ?? contact?.name,
    leadEmailSnapshot: to,
    subjectLine: input.subject.trim(),
    status: 'open',
    provider: 'gmail',
    messages: [],
    followUp: { attemptsSent: 0, maxAttempts: 2, replyDetected: false },
  });
  if (!team) await touchContact(to, { leadId: lead?.id });
  return sendOnNewThread(thread, { to: toList[0]!, alsoTo: toList.slice(1), cc, bcc, attachments: input.attachments, html: input.html, signature: input.signature, forwarded: input.forwarded, subject: input.subject.trim(), body: input.body.trim(), type: 'manual', draftedBy: 'human', sentBy: input.sentBy, ...(team ? { noFollowUp: true } : {}) });
}

/**
 * Suggests a reply for the editor — never saved, never sent. Their last message is
 * answered with the inbox triage prompt; if ours was last, it's a follow-up nudge.
 */
export async function aiDraftForThread(threadId: string): Promise<{ body: string; model: string }> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  const { email, lead } = await recipientOf(thread, 'answer');
  const last = thread.messages.at(-1);

  if (last?.direction === 'inbound') {
    const catalog = await repositories.products.findActive();
    const t = await triageInbound(
      { from: last.fromAddress ?? email ?? '', subject: last.subject, bodyText: last.bodyText, receivedAt: new Date(last.sentAt) },
      lead,
      thread,
      catalog,
    );
    return { body: t.replyBody ?? 'They asked not to be emailed, or this was an automatic reply — no answer is suggested.', model: t.model };
  }

  // Ours was last (or nothing yet): a follow-up, or a first message.
  const subject = lead ?? pseudoLead(thread, email);
  const outbound = thread.messages.filter((m) => m.direction === 'outbound').length;
  const draft = await draftOutreachEmail(subject, outbound ? { thread, followUpNumber: Math.min(thread.followUp.attemptsSent + 1, 2), isLast: false } : undefined);
  return { body: draft.body, model: draft.model };
}

/** Just enough of a Lead for the drafting prompt, for someone who isn't one. */
function pseudoLead(thread: EmailThread, email?: string): Lead {
  return {
    person: { name: thread.contactName ?? email ?? 'there', normalizedNameKey: '' },
    institution: {},
    research: { topics: [], recentPublications: [], recentGrants: [], instruments: [] },
    aiScoring: { recommendedProductIds: [] },
  } as unknown as Lead;
}

/** Turns a contact into a CRM lead (To review), and links their conversations to it. */
export async function personToLead(email: string): Promise<Lead> {
  const key = email.trim().toLowerCase();
  const existing = await findLeadByEmail(key);
  if (existing) return existing;
  const c = (await ContactModel.findOne({ email: key }).lean()) as Record<string, any> | null;
  const thread = await EmailThreadModel.findOne({ $or: [{ contactEmail: key }, { leadEmailSnapshot: key }] }).lean();
  const name = c?.name ?? thread?.contactName ?? key.split('@')[0]!;
  const lead = await repositories.leads.create({
    status: 'pending_review',
    source: { type: 'inbound_email', sourceRecordId: key, discoveredAt: new Date() },
    person: { name, normalizedNameKey: normalizeNameKey(name), email: key, title: c?.title, phone: c?.phone },
    institution: { name: c?.institution, normalizedNameKey: c?.institution ? normalizeInstitutionKey(c.institution) : undefined, department: c?.department },
    research: { topics: [], recentPublications: [], recentGrants: [], instruments: [] },
    aiScoring: { recommendedProductIds: [] },
    review: {},
    followUpStatusSummary: 'in_progress',
    tags: ['from-conversations'],
    ...(c?.doNotContact ? { doNotContact: true } : {}),
  });
  await EmailThreadModel.updateMany({ $or: [{ contactEmail: key }, { leadEmailSnapshot: key }] }, { $set: { leadId: lead.id } });
  await touchContact(key, { leadId: lead.id });
  return lead;
}

/** Holding replies for this person when their message has waited too long (replyWatch.ts). */
export async function setAutoReply(email: string, value: boolean): Promise<void> {
  const key = email.trim().toLowerCase();
  await touchContact(key, { autoReply: value });
  // Switched off: drop any holding reply that was pending.
  if (!value) await EmailThreadModel.updateMany({ $or: [{ contactEmail: key }, { leadEmailSnapshot: key }] }, { $unset: { autoReplyDueAt: '' } });
}

/** "No reply needed": their message no longer waits for us (and is dropped from the overdue digest). */
export async function markHandled(threadId: string): Promise<void> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  await EmailThreadModel.updateOne({ _id: threadId }, { $unset: { awaitingReplySince: '', autoReplyDueAt: '' } });
  await markThreadRead(threadId);
}

/** Do-not-contact, set by hand — on the contact and, when there is one, the lead. */
export async function setDoNotContact(email: string, value: boolean): Promise<void> {
  const key = email.trim().toLowerCase();
  await touchContact(key, { doNotContact: value });
  const lead = await findLeadByEmail(key);
  if (lead) await repositories.leads.updateById(lead.id, value ? { doNotContact: true } : {}, value ? {} : { unset: ['doNotContact'] });
}

export interface QueueItem {
  threadId: string;
  /** reply: their message waits for an answer. followup: nobody answered us and a follow-up is drafted. */
  kind: 'reply' | 'followup';
  person: { email: string; name: string; title?: string; institution?: string; isLead: boolean; doNotContact: boolean };
  topic: string;
  waitingSince?: Date;
  overdue: boolean;
  theirMessage?: { subject: string; body: string; intent?: string; at: Date };
  draft?: { subject?: string; body: string; type?: string };
  autoReplyDueAt?: Date;
  autoReplySent: boolean;
  conversations: number;
  /** Who a reply goes to, and who reply-all adds. */
  reply: ReplyRecipients;
  /** Everyone else on their mail (or ours, for a follow-up): the first few, and how many in all. */
  others: string[];
  othersCount: number;
  /** A reply someone started writing. */
  savedDraft?: SavedDraft;
}

/**
 * "Needs you" — every conversation waiting on the team, longest-waiting first: their unanswered
 * message (with the AI's draft answer when there is one), then follow-ups the AI has drafted.
 */
export async function needsYouQueue(): Promise<QueueItem[]> {
  const docs = await EmailThreadModel.find({
    $and: [mailboxFilter(), { $or: [{ awaitingReplySince: { $exists: true, $ne: null } }, { status: 'draft', draftBody: { $exists: true, $ne: null } }] }],
    status: { $ne: 'closed' },
  }).lean();
  const threads = (await Promise.all(docs.map((d) => repositories.threads.findById(String(d._id))))).filter((t): t is EmailThread => Boolean(t && folderOf(t) === 'inbox'));
  const saved = await replyDrafts(threads.map((t) => t.id));
  const queued = await queuedThreads();
  const people = new Map((await listPeople('all')).map((p) => [p.email, p]));
  const overdueBefore = Date.now() - env.OVERDUE_HOURS * 3_600_000;
  const items: QueueItem[] = [];
  const own = await ownAddresses();
  for (const t of threads) {
    const owner = (t.contactEmail ?? t.leadEmailSnapshot ?? '').toLowerCase();
    const reply = await replyRecipients(t);
    // A reply belongs to whoever wrote last on a group conversation; a follow-up to the person it is with.
    const writer = t.awaitingReplySince ? reply.to?.toLowerCase() : undefined;
    const email = writer && people.has(writer) ? writer : owner;
    const p = people.get(email);
    if (!email) continue;
    const lastIn = [...t.messages].reverse().find((m) => m.direction === 'inbound');
    const waiting = Boolean(t.awaitingReplySince);
    // Answered already: the answer is waiting to go out (and they have not written since).
    const onItsWay = queued.get(t.id);
    if (onItsWay && !(lastIn && new Date(lastIn.sentAt) > onItsWay)) continue;
    // A first outreach draft belongs to Leads / the lead record, not to "needs you".
    // A grant note may be the first email to them, and still belongs here.
    const mail = (waiting ? lastIn : undefined) ?? t.messages.at(-1);
    const others = othersOn(mail && { from: mail.fromAddress, to: mail.to, cc: mail.cc, bcc: mail.bcc }, [...own, email], t.participants);
    const names = await namesOf(others.slice(0, OTHERS_SHOWN));
    if (!waiting && t.draftType !== 'grant_note' && (t.draftType === 'initial_outreach' || !t.messages.length)) continue;
    items.push({
      threadId: t.id,
      kind: waiting ? 'reply' : 'followup',
      person: { email, name: p?.name ?? (email === owner ? t.contactName : undefined) ?? email, title: p?.title, institution: p?.institution, isLead: Boolean(p?.leadId), doNotContact: Boolean(p?.doNotContact) },
      topic: t.subjectLine.replace(/^(re|fwd?):\s*/i, ''),
      waitingSince: t.awaitingReplySince,
      overdue: Boolean(t.awaitingReplySince && new Date(t.awaitingReplySince).getTime() <= overdueBefore),
      theirMessage: waiting && lastIn ? { subject: lastIn.subject, body: lastIn.bodyText, intent: lastIn.intent, at: lastIn.sentAt } : undefined,
      draft: t.draftBody ? { subject: t.draftSubject, body: t.draftBody, type: t.draftType } : undefined,
      autoReplyDueAt: t.autoReplyDueAt,
      autoReplySent: Boolean(t.autoReplySentAt && t.awaitingReplySince && new Date(t.autoReplySentAt) >= new Date(t.awaitingReplySince)),
      conversations: p?.conversations ?? 1,
      reply,
      others: others.slice(0, OTHERS_SHOWN).map((e) => names[e] ?? e),
      othersCount: others.length,
      savedDraft: saved.get(t.id),
    });
  }
  const rank = (i: QueueItem) => (i.kind === 'reply' ? new Date(i.waitingSince!).getTime() : Number.MAX_SAFE_INTEGER - 1);
  return items.sort((a, b) => rank(a) - rank(b));
}

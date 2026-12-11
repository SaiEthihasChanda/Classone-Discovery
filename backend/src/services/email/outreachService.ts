/**
 * The draft -> human approval -> send lifecycle for outreach (first touch and
 * follow-ups alike). Nothing is ever sent without `approveAndSendOutreach` —
 * matches the review queue's "AI scores and enriches, but a person decides".
 *
 * A thread holds at most one pending draft at a time, as `draftSubject`/
 * `draftBody`/`draftType` on the thread document itself; approving it pushes
 * the real message into `messages[]` and clears those fields.
 */
import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { repositories } from '../../repositories/index.js';
import { ApiError } from '../../middleware/errorHandler.js';
import type { EmailThread, Lead, MessageType } from '../../types/domain.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { LeadModel } from '../../models/lead.model.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { escapeRegex } from '../../utils/regex.js';
import { sharedMailbox } from './mailboxContext.js';
import { isTeamEmail } from './teamMembers.js';
import { ContactModel, touchContact } from '../../models/contact.model.js';
import { logActivity } from '../activity/activityService.js';
import { draftOutreachEmail } from './outreachDraftService.js';
import { getEmailTransport, getTransportFor, type EmailMessage } from './transports/index.js';

/** A mail to more people than this is a mass mail: it shows only under its main recipient. */
export const GROUP_MAX = 25;

const DRAFT_FIELDS = ['draftType', 'draftSubject', 'draftBody', 'draftModel', 'draftCreatedAt', 'draftIntent'];

/** Which message this thread's next send would be, based on follow-ups sent so far. */
function nextDraftType(thread: EmailThread): MessageType {
  return thread.followUp.attemptsSent >= 1 ? 'follow_up_2' : 'follow_up_1';
}

/**
 * Creates (or refreshes) a pending draft for a lead's next outreach message —
 * a fresh first touch if there is no thread yet, otherwise the next follow-up
 * due on the existing one.
 */
export async function draftOutreachForLead(leadId: string, options: { interactive?: boolean; threadId?: string } = {}): Promise<EmailThread> {
  const lead = await repositories.leads.findById(leadId);
  if (!lead) throw ApiError.notFound('Lead');
  if (!lead.person.email) {
    throw new ApiError(400, 'This lead has no email address yet — fill that in before drafting outreach.');
  }
  if (lead.doNotContact) {
    throw new ApiError(400, `${lead.person.name} asked not to be emailed — no outreach is drafted for them.`);
  }

  // A given conversation (the follow-up check), else the lead's open one.
  const existing = options.threadId ? await repositories.threads.findById(options.threadId) : await repositories.threads.findOpenThreadForLead(leadId);
  if (existing && existing.followUp.attemptsSent >= existing.followUp.maxAttempts) {
    throw new ApiError(400, `This thread has already had its ${existing.followUp.maxAttempts} follow-up(s) — nothing left to draft.`);
  }

  const draftType: MessageType = existing ? nextDraftType(existing) : 'initial_outreach';
  const draft = await draftOutreachEmail(
    lead,
    existing ? { thread: existing, followUpNumber: existing.followUp.attemptsSent + 1, isLast: existing.followUp.attemptsSent + 1 >= existing.followUp.maxAttempts } : undefined,
    { interactive: options.interactive ?? true },
  );
  const now = new Date();

  if (existing) {
    const updated = await repositories.threads.updateById(existing.id, {
      // A pending draft is what puts a thread in Outreach → Drafts (and approve-send requires it).
      status: 'draft',
      draftType,
      draftSubject: draft.subject,
      draftBody: draft.body,
      draftModel: draft.model,
      draftCreatedAt: now,
    });
    return updated ?? existing;
  }

  return repositories.threads.create({
    leadId,
    leadEmailSnapshot: lead.person.email,
    subjectLine: draft.subject,
    status: 'draft',
    provider: env.EMAIL_PROVIDER,
    messages: [],
    followUp: { attemptsSent: 0, maxAttempts: env.FOLLOWUP_MAX_ATTEMPTS, replyDetected: false },
    draftType,
    draftSubject: draft.subject,
    draftBody: draft.body,
    draftModel: draft.model,
    draftCreatedAt: now,
  });
}

/** Sends a thread's pending draft and records it as a real message. The only path that actually sends email. */
export async function approveAndSendOutreach(threadId: string, options: { sentBy?: string } & SendExtras = {}): Promise<EmailThread> {
  const thread = await repositories.threads.findById(threadId);
  if (!thread) throw ApiError.notFound('Thread');
  if (thread.status !== 'draft' || !thread.draftBody || !thread.draftSubject || !thread.draftType) {
    throw new ApiError(400, 'This thread has no pending draft to send.');
  }

  const { email, lead, contact } = await recipientOf(thread);
  if (!email) throw new ApiError(400, "This conversation has no email address — can't send.");
  if (contact.doNotContact && thread.draftType !== 'response') {
    throw new ApiError(400, `${contact.name} asked not to be emailed — this draft can't be sent.`);
  }

  const isResponse = thread.draftType === 'response';
  const isCheckIn = thread.draftType === 'check_in';
  const isGrantNote = thread.draftType === 'grant_note';
  const isFollowUp = thread.draftType === 'follow_up_1' || thread.draftType === 'follow_up_2';
  // Answering a "not interested" closes the conversation; any other answer re-opens it for a follow-up if they go quiet.
  const closes = isResponse && (thread.draftIntent === 'not_interested' || thread.draftIntent === 'unsubscribe');

  const updated = await sendOnThread(thread, {
    to: email,
    ...(await extraRecipients(thread, email, isResponse ? options : { ...options, replyAll: false })),
    attachments: options.attachments,
    signature: options.signature,
    subject: thread.draftSubject,
    body: thread.draftBody,
    type: thread.draftType,
    draftedBy: 'ai',
    aiDraftModel: thread.draftModel,
    sentBy: options.sentBy,
    closes,
    countsAsFollowUp: isFollowUp,
    // One check-in, no automatic follow-ups after it.
    noFollowUp: isCheckIn || isGrantNote || undefined,
  });
  if (isGrantNote) await (await import('../funding/fundingAlerts.js')).noteThreadSettled(thread.id, 'sent');

  await logActivity({
    type: isFollowUp ? 'follow_up_sent' : 'email_sent',
    message: `${isFollowUp ? 'Follow-up' : isResponse ? 'Reply' : isCheckIn ? 'Check-in' : isGrantNote ? 'Grant note' : 'Outreach'} sent to ${contact.name}`,
    relatedLeadId: lead?.id,
    relatedThreadId: thread.id,
    metadata: { provider: updated.provider },
  });
  return updated;
}

async function leadByEmail(email: string): Promise<Lead | null> {
  const doc = await LeadModel.findOne({ 'person.email': { $regex: `^${escapeRegex(email)}$`, $options: 'i' } }, { _id: 1 }).lean();
  return doc ? repositories.leads.findById(String(doc._id)) : null;
}

/** The outside person who wrote last on a conversation. */
async function lastWriter(thread: EmailThread): Promise<string | undefined> {
  for (const m of [...thread.messages].reverse()) {
    const from = m.direction === 'inbound' ? m.fromAddress?.toLowerCase() : undefined;
    if (from && !(await isTeamEmail(from))) return from;
  }
  return undefined;
}

/**
 * Reply-all: everyone else on the latest mail of theirs (or ours, when they never wrote). Never Bcc, never
 * this mailbox itself, never someone who asked not to be emailed.
 */
export async function replyAllCc(thread: EmailThread, to: string): Promise<string[]> {
  const last = [...thread.messages].reverse().find((m) => m.direction === 'inbound') ?? thread.messages.at(-1);
  if (!last) return [];
  const mailbox = thread.mailbox ?? sharedMailbox();
  const account = await MailboxAccountModel.findOne({ email: mailbox }, { gmailAddress: 1 }).lean();
  const skip = new Set([to, mailbox, account?.gmailAddress].map((a) => a?.toLowerCase()));
  const all = [...new Set([last.fromAddress, ...(last.to ?? []), ...(last.cc ?? [])].flatMap((a) => (a ? [a.toLowerCase()] : [])))].filter((a) => !skip.has(a));
  if (!all.length) return [];
  const optedOut = new Set((await ContactModel.find({ email: { $in: all }, doNotContact: true }, { email: 1 }).lean()).map((c) => c.email));
  const ok: string[] = [];
  for (const a of all) if (!optedOut.has(a) && !(await leadByEmail(a))?.doNotContact) ok.push(a);
  return ok;
}

/** What a person may add when sending: the others on the mail, more people, files. */
export interface SendExtras {
  replyAll?: boolean;
  cc?: string[];
  bcc?: string[];
  attachments?: EmailMessage['attachments'];
  /** What was written, formatted. */
  html?: string;
  signature?: MailAddOn | null;
}

/** Something that goes under what was written: a signature, the mail being forwarded. */
export interface MailAddOn {
  html: string;
  text: string;
}

export const textToHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');

/** Cc and Bcc of a mail to `to`: reply-all's people plus the ones added by hand, each address once. */
export async function extraRecipients(thread: EmailThread, to: string, extras: SendExtras): Promise<{ cc?: string[]; bcc?: string[] }> {
  const seen = new Set([to.toLowerCase()]);
  const unique = (list: string[]) => list.map((a) => a.trim().toLowerCase()).filter((a) => a && !seen.has(a) && seen.add(a));
  const cc = unique([...(extras.replyAll ? await replyAllCc(thread, to) : []), ...(extras.cc ?? [])]);
  const bcc = unique(extras.bcc ?? []);
  return { cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined };
}

/**
 * Who a mail on this conversation goes to. An answer goes to whoever wrote last (a colleague may have
 * answered); a follow-up, check-in or first email goes to the person the conversation is with: the lead when
 * there is one, else the contact. Without `kind`, the waiting draft decides.
 */
export async function recipientOf(thread: EmailThread, kind?: 'answer' | 'outreach'): Promise<{ email?: string; lead: Lead | null; contact: { name: string; doNotContact: boolean } }> {
  const lead = thread.leadId ? await repositories.leads.findById(thread.leadId) : null;
  const email = lead?.person.email ?? thread.contactEmail ?? thread.leadEmailSnapshot;
  if ((kind ?? (!thread.draftType || thread.draftType === 'response' ? 'answer' : 'outreach')) === 'answer') {
    const writer = await lastWriter(thread);
    const own = [email, thread.contactEmail, thread.leadEmailSnapshot].map((a) => a?.toLowerCase());
    if (writer && !own.includes(writer)) {
      const theirs = await leadByEmail(writer);
      const c = (await ContactModel.findOne({ email: writer }).lean()) as { name?: string; doNotContact?: boolean } | null;
      return { email: writer, lead: theirs, contact: { name: theirs?.person.name ?? c?.name ?? writer, doNotContact: Boolean(theirs?.doNotContact || c?.doNotContact) } };
    }
  }
  const contactDoc = email ? ((await ContactModel.findOne({ email: email.toLowerCase() }).lean()) as { name?: string; doNotContact?: boolean } | null) : null;
  return {
    email,
    lead,
    contact: {
      name: lead?.person.name ?? thread.contactName ?? contactDoc?.name ?? email ?? 'them',
      doNotContact: Boolean(lead?.doNotContact || contactDoc?.doNotContact),
    },
  };
}

export interface SendOnThreadInput {
  to: string;
  alsoTo?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  html?: string;
  signature?: MailAddOn | null;
  forwarded?: MailAddOn;
  attachments?: EmailMessage['attachments'];
  listUnsubscribe?: string;
  type: MessageType;
  draftedBy: 'ai' | 'human';
  aiDraftModel?: string;
  sentBy?: string;
  /** Closes the conversation once sent (answering "not interested"). */
  closes?: boolean;
  /** A follow-up: counts against followUp.maxAttempts. Anything else starts a fresh round. */
  countsAsFollowUp?: boolean;
  /** No automatic follow-up after this one (campaign mails: a reply still lands in the conversation). */
  noFollowUp?: boolean;
  /**
   * An automatic holding reply (replyWatch.ts): they still wait for a real answer, so the waiting clock and
   * any AI draft of the real answer are kept; it only records that the holding reply went out.
   */
  holding?: boolean;
  /** An out-of-office reply: marked as automatic for the other side. */
  automatic?: boolean;
}

/** Pictures written into the HTML (a signature's logo) as inline files: mail apps do not show data: pictures. */
export function embedPictures(html: string): { html: string; files: NonNullable<EmailMessage['attachments']> } {
  const files: NonNullable<EmailMessage['attachments']> = [];
  const out = html.replace(/src="data:(image\/(png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=]+)"/gi, (_m, contentType: string, ext: string, data: string) => {
    const cid = `picture-${files.length + 1}-${randomUUID()}`;
    files.push({ filename: `picture-${files.length + 1}.${ext}`, contentType, content: Buffer.from(data, 'base64'), cid });
    return `src="cid:${cid}"`;
  });
  return { html: out, files };
}

/**
 * Sends one message on a conversation — threaded under the last message, in the same Gmail
 * conversation — records it, and re-arms the follow-up timer. Every send goes through here:
 * approved drafts, replies typed in Conversations, campaign mails.
 */
/**
 * The first send of a conversation created just for it. If the send fails, the still-empty thread is
 * removed, so a failed send never leaves a blank conversation behind.
 */
export async function sendOnNewThread(thread: EmailThread, input: SendOnThreadInput): Promise<EmailThread> {
  try {
    return await sendOnThread(thread, input);
  } catch (error) {
    await repositories.threads.deleteEmpty(thread.id).catch(() => {});
    throw error;
  }
}

export async function sendOnThread(thread: EmailThread, input: SendOnThreadInput): Promise<EmailThread> {
  const transport = await getTransportFor(thread.mailbox);
  const addOns = [input.signature, input.forwarded].filter((a): a is MailAddOn => Boolean(a));
  const written = addOns.length
    ? `<div style="font-family:Arial,sans-serif;font-size:14px">${input.html ?? textToHtml(input.body)}${addOns.map((a) => `<br><br>${a.html}`).join('')}</div>`
    : input.html;
  const { html, files: pictures } = written ? embedPictures(written) : { html: undefined, files: [] };
  const headerIds = thread.messages.map((m) => m.rfcMessageId).filter((id): id is string => Boolean(id));
  const sent = await transport.send({
    to: input.to,
    alsoTo: input.alsoTo?.length ? input.alsoTo : undefined,
    cc: input.cc?.length ? input.cc : undefined,
    bcc: input.bcc?.length ? input.bcc : undefined,
    subject: input.subject,
    text: [input.body, ...addOns.map((a) => a.text)].filter(Boolean).join('\n\n'),
    html,
    attachments: pictures.length ? [...(input.attachments ?? []), ...pictures] : input.attachments,
    listUnsubscribe: input.listUnsubscribe,
    automatic: input.automatic,
    inReplyToMessageId: headerIds.at(-1),
    references: headerIds,
    threadId: transport.name === 'gmail' ? thread.providerThreadId : undefined,
  });

  const now = new Date();
  // Inline images (a campaign's pictures, the logo) are part of the body, not files to list.
  const files = (input.attachments ?? []).filter((a) => !a.cid).map((a) => ({ filename: a.filename, mimeType: a.contentType, size: a.content.length }));
  await repositories.threads.appendMessage(thread.id, {
    messageId: sent.providerMessageId,
    direction: 'outbound',
    type: input.type,
    subject: input.subject,
    bodyText: [input.body, input.forwarded?.text].filter(Boolean).join('\n\n') || '(empty)',
    sentAt: now,
    to: [input.to, ...(input.alsoTo ?? [])].map((a) => a.toLowerCase()),
    cc: input.cc ?? [],
    ...(input.bcc?.length ? { bcc: input.bcc } : {}),
    attachments: files.length ? files : undefined,
    draftedBy: input.draftedBy,
    approvedBy: 'human',
    sentBy: input.sentBy,
    aiDraftModel: input.aiDraftModel,
    rfcMessageId: sent.rfcMessageId,
  });

  await noteRecipients(thread, [input.to, ...(input.alsoTo ?? []), ...(input.cc ?? []), ...(input.bcc ?? [])], now);

  if (input.holding) {
    const kept = await repositories.threads.updateById(
      thread.id,
      { provider: transport.name, providerThreadId: sent.threadId ?? thread.providerThreadId ?? sent.providerMessageId, autoReplySentAt: now },
      { unset: ['autoReplyDueAt'] },
    );
    await touchContact(input.to, { lastMessageAt: now });
    return kept ?? thread;
  }

  const updated = await repositories.threads.updateById(
    thread.id,
    {
      status: input.closes ? 'closed' : 'open',
      ...(input.closes ? { closedReason: 'replied' as const } : {}),
      provider: transport.name,
      // Gmail's conversation id — how the inbox poller recognises their reply as part of this thread.
      providerThreadId: sent.threadId ?? thread.providerThreadId ?? sent.providerMessageId,
      followUp: {
        attemptsSent: input.countsAsFollowUp ? thread.followUp.attemptsSent + 1 : input.type === 'initial_outreach' ? thread.followUp.attemptsSent : 0,
        lastOutboundAt: now,
        ...(input.noFollowUp ? {} : { nextCheckAt: new Date(now.getTime() + env.FOLLOWUP_WAIT_DAYS * 24 * 60 * 60 * 1000) }),
      },
    },
    // A real answer: no longer waiting for us.
    { unset: [...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt', 'autoReplySentAt', ...(input.noFollowUp ? ['followUp.nextCheckAt'] : [])] },
  );
  // The lead carries a denormalised rollup of its active thread, so list views need no join.
  if (thread.leadId) await repositories.leads.updateById(thread.leadId, { followUpStatusSummary: input.closes ? 'closed' : 'in_progress', activeThreadId: thread.id });
  if (!(await isTeamEmail(input.to))) await touchContact(input.to, { lastMessageAt: now });
  return updated ?? thread;
}

/** A mail to several people: the conversation shows under each of them (teammates aside), like one read from Gmail. */
async function noteRecipients(thread: EmailThread, to: string[], at: Date): Promise<void> {
  const people: string[] = [];
  for (const a of new Set(to.map((e) => e.toLowerCase()))) if (!(await isTeamEmail(a))) people.push(a);
  if (people.length < 2 || people.length > GROUP_MAX) return;
  await EmailThreadModel.updateOne({ _id: thread.id }, { $addToSet: { participants: { $each: people } } });
  for (const p of people) await touchContact(p, { lastMessageAt: at });
}

/** Discards a pending draft without sending it — the thread falls back to no draft (not deleted, so its history is kept). */
export async function rejectDraft(threadId: string): Promise<EmailThread> {
  const thread = await repositories.threads.findById(threadId);
  if (!thread) throw ApiError.notFound('Thread');
  if (thread.status !== 'draft') throw new ApiError(400, 'This thread has no pending draft.');

  // Not answering their mail: the conversation stays "they replied" (never chased by follow-ups),
  // or closes if they said they're not interested.
  if (thread.draftType === 'response') {
    const closes = thread.draftIntent === 'not_interested' || thread.draftIntent === 'unsubscribe';
    const updated = await repositories.threads.updateById(thread.id, closes ? { status: 'closed', closedReason: 'replied' } : { status: 'replied' }, { unset: DRAFT_FIELDS });
    return updated ?? thread;
  }

  // Not checking in: the conversation goes back to quiet, with nothing scheduled.
  if (thread.draftType === 'grant_note') await (await import('../funding/fundingAlerts.js')).noteThreadSettled(thread.id, 'dismissed');
  if (thread.draftType === 'check_in' || (thread.draftType === 'grant_note' && thread.messages.length > 0)) {
    const updated = await repositories.threads.updateById(thread.id, { status: 'replied' }, { unset: DRAFT_FIELDS });
    return updated ?? thread;
  }

  // A thread with no messages yet exists only to hold the draft — nothing to fall back to, so it is removed outright.
  if (thread.messages.length === 0) {
    await repositories.threads.deleteById(thread.id);
    return thread;
  }

  const updated = await repositories.threads.updateById(thread.id, { status: 'open' }, { unset: DRAFT_FIELDS });
  return updated ?? thread;
}

/** The manual "mark replied" action — closes the thread so it drops off the follow-up schedule. */
export async function markReplied(threadId: string): Promise<EmailThread> {
  const thread = await repositories.threads.findById(threadId);
  if (!thread) throw ApiError.notFound('Thread');

  const updated = await repositories.threads.updateById(thread.id, {
    status: 'closed',
    closedReason: 'replied',
    followUp: { replyDetected: true, replyDetectedAt: new Date(), replyDetectionMethod: 'manual' },
  });
  if (thread.leadId) await repositories.leads.updateById(thread.leadId, { followUpStatusSummary: 'closed' });

  await logActivity({
    type: 'reply_detected',
    message: `Reply marked for thread ${thread.subjectLine}`,
    relatedLeadId: thread.leadId,
    relatedThreadId: thread.id,
  });

  return updated ?? thread;
}

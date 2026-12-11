/**
 * What people do with a conversation besides answering it: archive, delete, star, snooze, mark unread.
 *
 * Each is done in Gmail too, so both stay the same; done in Gmail itself, the poller brings the change back
 * here (`applyGmailChanges`). Snooze is ours alone: Gmail has no way to set it from outside.
 *
 * Archived, snoozed and deleted are tied to the last message at the time, so a new mail brings the
 * conversation back by itself. Nothing is erased here: a deleted conversation is in Gmail's Trash and in
 * ours, and can be restored.
 */
import { ApiError } from '../../middleware/errorHandler.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { repositories } from '../../repositories/index.js';
import type { EmailThread } from '../../types/domain.js';
import { InboundEmailModel } from '../../models/inboundEmail.model.js';
import { assertOwnThread, markThreadRead } from './conversationService.js';
import { currentSource, type GmailChange, type InboxSource } from './inboxPoller.js';
import { mailboxFilter } from './mailboxContext.js';
import { textToHtml, type MailAddOn } from './outreachService.js';

export type Folder = 'inbox' | 'archived' | 'snoozed' | 'trash';
export const THREAD_ACTIONS = ['archive', 'inbox', 'trash', 'restore', 'star', 'unstar', 'read', 'unread', 'snooze', 'spam'] as const;
export type ThreadAction = (typeof THREAD_ACTIONS)[number];

const DRAFT_FIELDS = ['draftType', 'draftSubject', 'draftBody', 'draftModel', 'draftCreatedAt', 'draftIntent'];
const unset = (...fields: string[]) => Object.fromEntries(fields.map((f) => [f, '']));
const at = (d?: Date | string | null) => (d ? new Date(d).getTime() : 0);

/** Where a conversation is now. (The people list works out the same in its aggregation.) */
export function folderOf(t: Pick<EmailThread, 'messages' | 'archivedAt' | 'snoozedUntil' | 'snoozedAt'>, now = Date.now()): Folder {
  const live = t.messages.filter((m) => !m.trashedAt);
  if (t.messages.length && !live.length) return 'trash';
  const last = at(live.at(-1)?.sentAt);
  if (at(t.snoozedUntil) > now && at(t.snoozedAt) >= last) return 'snoozed';
  return t.archivedAt && at(t.archivedAt) >= last ? 'archived' : 'inbox';
}

/** Does it in Gmail first: if Gmail refuses, nothing changes here either. */
export async function inGmail(fn: (source: InboxSource) => Promise<void> | undefined): Promise<void> {
  const source = currentSource();
  if (!source) return;
  try {
    await fn(source);
  } catch (error) {
    throw new ApiError(502, `Gmail did not accept that: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
  }
}

const inbound = (t: EmailThread) => t.messages.filter((m) => m.direction === 'inbound').map((m) => m.messageId);

export async function actOnThread(threadId: string, action: ThreadAction, until?: Date): Promise<void> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  const ids = thread.messages.map((m) => m.messageId);
  const last = thread.messages.at(-1);
  if (!last) throw new ApiError(400, 'Nothing has been sent on this conversation yet.');
  const update = (u: Record<string, unknown>) => EmailThreadModel.updateOne({ _id: threadId }, u);
  switch (action) {
    case 'archive':
      await inGmail((s) => s.modify?.(ids, [], ['INBOX']));
      await update({ $set: { archivedAt: last.sentAt }, $unset: unset('awaitingReplySince', 'autoReplyDueAt', 'snoozedUntil', 'snoozedAt') });
      return;
    case 'inbox':
      await inGmail((s) => s.modify?.(inbound(thread), ['INBOX'], []));
      await update({ $unset: unset('archivedAt', 'snoozedUntil', 'snoozedAt') });
      return;
    case 'trash':
      await inGmail((s) => s.trash?.(ids, true));
      await markTrashed(threadId, ids, true);
      return;
    case 'restore':
      await inGmail(async (s) => {
        await s.trash?.(ids, false);
        await s.modify?.(inbound(thread), ['INBOX'], []);
      });
      await markTrashed(threadId, ids, false);
      await update({ $unset: unset('archivedAt', 'snoozedUntil', 'snoozedAt') });
      return;
    case 'star':
      await inGmail((s) => s.modify?.([last.messageId], ['STARRED'], []));
      await update({ $set: { starredAt: new Date() } });
      return;
    case 'unstar':
      await inGmail((s) => s.modify?.(ids, [], ['STARRED']));
      await update({ $unset: unset('starredAt') });
      return;
    case 'read':
      await markThreadRead(threadId);
      return;
    case 'spam': {
      // Only this conversation: the sender's other mail is sorted as before.
      const theirs = inbound(thread);
      await inGmail((s) => s.modify?.(theirs, ['SPAM'], ['INBOX']));
      await update({ $set: { status: 'closed', closedReason: 'spam' }, $unset: unset(...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt') });
      await InboundEmailModel.updateMany({ gmailId: { $in: theirs } }, { $set: { status: 'ignored', category: 'spam', action: 'Marked as spam (this conversation only)' } });
      return;
    }
    case 'unread': {
      const theirs = inbound(thread).at(-1);
      if (!theirs) throw new ApiError(400, 'They have not written on this conversation.');
      await inGmail((s) => s.modify?.([theirs], ['UNREAD'], []));
      await EmailThreadModel.updateOne({ _id: threadId, 'messages.messageId': theirs }, { $unset: { 'messages.$.readAt': '' } });
      return;
    }
    case 'snooze':
      if (!until || until.getTime() <= Date.now()) throw new ApiError(400, 'Pick a time in the future.');
      await update({ $set: { snoozedUntil: until, snoozedAt: last.sentAt }, $unset: unset('autoReplyDueAt') });
      return;
  }
}

/** Marks messages deleted (or not). A conversation with none left is closed: no follow-ups, no waiting drafts. */
async function markTrashed(threadId: string, ids: string[], trashed: boolean): Promise<void> {
  await EmailThreadModel.updateOne(
    { _id: threadId },
    trashed ? { $set: { 'messages.$[m].trashedAt': new Date() } } : { $unset: { 'messages.$[m].trashedAt': '' } },
    { arrayFilters: [{ 'm.messageId': { $in: ids } }] },
  );
  const thread = await repositories.threads.findById(threadId);
  if (!thread) return;
  if (folderOf(thread) === 'trash') {
    await EmailThreadModel.updateOne(
      { _id: threadId },
      {
        $set: { status: 'closed', ...(thread.status === 'closed' ? {} : { closedReason: 'manual' }) },
        $unset: unset(...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt', 'followUp.nextCheckAt'),
      },
    );
  } else if (!trashed && thread.status === 'closed' && thread.closedReason === 'manual') {
    await EmailThreadModel.updateOne({ _id: threadId }, { $set: { status: 'replied' }, $unset: unset('closedReason') });
  }
}

/** Changes made in Gmail itself (read, archived, starred, deleted, spam), applied to the conversations here. */
export async function applyGmailChanges(changes: GmailChange[]): Promise<void> {
  for (const { id, change, label } of changes) {
    // Mail the app sent is stored under its plain Gmail id; mail read from a personal mailbox under a prefixed one.
    const ids = [id, id.slice(id.lastIndexOf(':') + 1)];
    const doc = await EmailThreadModel.findOne({ $and: [mailboxFilter(), { 'messages.messageId': { $in: ids } }] }).lean();
    if (!doc) {
      if (change === 'trashed' || change === 'untrashed') await InboundEmailModel.updateOne({ gmailId: id }, change === 'trashed' ? { $set: { trashedAt: new Date() } } : { $unset: { trashedAt: '' } });
      continue;
    }
    const thread = await repositories.threads.findById(String(doc._id));
    const message = thread?.messages.find((m) => ids.includes(m.messageId));
    if (!thread || !message) continue;
    const update = (u: Record<string, unknown>) => EmailThreadModel.updateOne({ _id: thread.id }, u);
    const isLast = thread.messages.at(-1)?.messageId === message.messageId;
    switch (change) {
      case 'read':
      case 'unread':
        if (message.direction !== 'inbound' || Boolean(message.readAt) === (change === 'read')) break;
        await EmailThreadModel.updateOne(
          { _id: thread.id, 'messages.messageId': message.messageId },
          change === 'read' ? { $set: { 'messages.$.readAt': new Date() } } : { $unset: { 'messages.$.readAt': '' } },
        );
        break;
      case 'trashed':
      case 'untrashed':
        if (Boolean(message.trashedAt) !== (change === 'trashed')) await markTrashed(thread.id, [message.messageId], change === 'trashed');
        break;
      case 'archived':
        // Only when it is the newest mail: archiving an older one says nothing about the conversation.
        if (isLast) await update({ $set: { archivedAt: message.sentAt }, $unset: unset('awaitingReplySince', 'autoReplyDueAt') });
        break;
      case 'inbox':
        await update({ $unset: unset('archivedAt') });
        break;
      case 'labeled':
        if (label) await update({ $addToSet: { labels: label } });
        break;
      case 'unlabeled':
        if (label) await update({ $pull: { labels: label } });
        break;
      case 'starred':
        await update({ $set: { starredAt: new Date() } });
        break;
      case 'unstarred':
        await update({ $unset: unset('starredAt') });
        break;
      case 'spam':
        if (isLast) await update({ $set: { status: 'closed', closedReason: 'spam' }, $unset: unset(...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt') });
        break;
      case 'not_spam':
        if (thread.closedReason === 'spam') await update({ $set: { status: 'replied' }, $unset: unset('closedReason') });
        break;
    }
  }
}

/** A message as it was formatted, read from Gmail; null when it was plain text. Untrusted: the page shows it in a sandbox. */
export async function originalHtml(threadId: string, messageId: string): Promise<string | null> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  if (!thread.messages.some((m) => m.messageId === messageId)) throw ApiError.notFound('Message');
  return (await currentSource()?.html?.(messageId).catch(() => null)) ?? null;
}

/** The mail being forwarded, to go under what the person writes. */
export async function forwardedBlock(threadId: string, messageId: string): Promise<MailAddOn> {
  const original = await originalHtml(threadId, messageId);
  const m = (await repositories.threads.findById(threadId))!.messages.find((x) => x.messageId === messageId)!;
  const head = [
    '---------- Forwarded message ----------',
    ...(m.fromAddress ? [`From: ${m.fromAddress}`] : []),
    `Date: ${new Date(m.sentAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })}`,
    `Subject: ${m.subject}`,
    ...(m.to?.length ? [`To: ${m.to.join(', ')}`] : []),
    ...(m.cc?.length ? [`Cc: ${m.cc.join(', ')}`] : []),
  ].join('\n');
  const body =
    original && original.length < 500_000
      ? original.replace(/<(script|style|head|title)\b[\s\S]*?<\/\1>/gi, '').replace(/<\/?(html|body|meta|link|base)\b[^>]*>|<!doctype[^>]*>/gi, '')
      : textToHtml(m.bodyText);
  return { text: `${head}\n\n${m.bodyText}`, html: `<div>${textToHtml(head)}</div><br>${body}` };
}

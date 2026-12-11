/** The mailbox as plain lists, like Gmail's: one row per conversation (or, in Sent, per mail). */
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { escapeRegex } from '../../utils/regex.js';
import { folderStages, namesOf } from './conversationService.js';
import { mailboxFilter } from './mailboxContext.js';

export const MAIL_BOXES = ['inbox', 'sent', 'starred', 'archived', 'snoozed', 'trash', 'all'] as const;
export type MailBox = (typeof MAIL_BOXES)[number];

export interface MailRow {
  /** Conversation, and in Sent the mail. */
  id: string;
  threadId: string;
  /** Whose page it opens. */
  person: string;
  name: string;
  subject: string;
  snippet: string;
  at: Date;
  unread: boolean;
  starred: boolean;
  files: number;
  messages: number;
  labels: string[];
}

const EPOCH = new Date(0);

export async function listMail(opts: { box: MailBox; q?: string; label?: string; before?: Date; limit?: number }): Promise<{ items: MailRow[]; more: boolean }> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const q = opts.q?.trim();
  const rx = q ? { $regex: escapeRegex(q), $options: 'i' } : undefined;
  const sent = opts.box === 'sent';
  // Searching the inbox, or looking at a label, looks everywhere but the trash, like Gmail.
  const folder =
    opts.box === 'archived' || opts.box === 'snoozed' || opts.box === 'trash'
      ? { folder: opts.box }
      : opts.box === 'starred'
        ? { starredAt: { $gt: EPOCH }, folder: { $ne: 'trash' } }
        : opts.box === 'inbox' && !q && !opts.label
          ? { folder: 'inbox', writer: { $exists: true } }
          : { folder: { $ne: 'trash' } };
  const found = rx ? { $or: [{ contactName: rx }, { contactEmail: rx }, { participants: rx }, { subjectLine: rx }, { 'messages.bodyText': rx }, { 'messages.subject': rx }, { 'messages.attachments.filename': rx }] } : {};
  const rows = (await EmailThreadModel.aggregate([
    { $match: { $and: [mailboxFilter(), { closedReason: { $ne: 'spam' } }, ...(opts.label ? [{ labels: opts.label }] : []), found] } },
    ...folderStages(),
    { $match: folder },
    ...(sent ? [{ $unwind: '$live' }, { $match: { 'live.direction': 'outbound' } }, { $addFields: { show: '$live' } }] : [{ $addFields: { show: opts.box === 'inbox' ? { $ifNull: ['$writer', '$last'] } : '$last' } }]),
    { $match: { 'show.sentAt': { $exists: true, ...(opts.before ? { $lt: opts.before } : {}) } } },
    {
      $project: {
        owner: 1,
        contactName: 1,
        subjectLine: 1,
        starredAt: 1,
        labels: 1,
        n: { $size: '$messages' },
        unread: sent ? { $literal: 0 } : { $size: { $filter: { input: '$live', cond: { $and: [{ $eq: ['$$this.direction', 'inbound'] }, { $not: ['$$this.readAt'] }] } } } },
        show: { messageId: '$show.messageId', at: '$show.sentAt', subject: '$show.subject', from: '$show.fromAddress', to: '$show.to', direction: '$show.direction', text: { $substrCP: [{ $ifNull: ['$show.bodyText', ''] }, 0, 200] }, files: { $size: { $ifNull: ['$show.attachments', []] } } },
      },
    },
    { $sort: { 'show.at': -1 } },
    { $limit: limit + 1 },
  ])) as Array<any>;

  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const who = (r: any): string => (r.show.direction === 'inbound' ? (r.show.from ?? r.owner) : r.owner);
  const names = await namesOf(page.map(who));
  return {
    more,
    items: page.map((r) => {
      const person = who(r);
      return {
        id: sent ? `${r._id}:${r.show.messageId}` : String(r._id),
        threadId: String(r._id),
        person,
        name: names[person] ?? (person === r.owner ? r.contactName : undefined) ?? person,
        subject: (sent ? r.show.subject : r.subjectLine) || '(no subject)',
        snippet: String(r.show.text).replace(/\s+/g, ' ').trim(),
        at: r.show.at,
        unread: r.unread > 0,
        starred: Boolean(r.starredAt),
        files: r.show.files,
        messages: r.n,
        labels: r.labels ?? [],
      };
    }),
  };
}

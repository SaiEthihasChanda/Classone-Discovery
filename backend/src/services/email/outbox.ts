/**
 * Sending mail people write: now, after a few seconds in which it can be undone, or at a time they choose.
 *
 * A mail that waits is kept on the server (mail_outbox), so it goes out even when the app is closed. Taking
 * it back turns it into a saved draft. A mail that could not be sent stays listed with the reason; it is
 * never retried by itself, so nothing can go out twice.
 */
import { z } from 'zod';
import { ApiError } from '../../middleware/errorHandler.js';
import { MailOutboxModel } from '../../models/mailOutbox.model.js';
import { repositories } from '../../repositories/index.js';
import type { EmailThread } from '../../types/domain.js';
import { assertSize, dropUploads, fetchAttachment, readUploads, uploadInfo, type MailFile } from './attachments.js';
import { assertOwnThread, composeMessage, replyOnThread } from './conversationService.js';
import { forwardedBlock } from './mailActions.js';
import { inMailboxOf, mailboxKey } from './mailboxContext.js';
import { getSignature, saveDraft, type SavedDraft } from './mailDrafts.js';
import { approveAndSendOutreach, textToHtml, type SendExtras } from './outreachService.js';
import { getTransportFor } from './transports/index.js';

const UNDO_MS = 10_000;
/** Uploaded files are kept 30 days. */
const FURTHEST_MS = 28 * 86_400_000;

const objectId = z.string().regex(/^[a-f\d]{24}$/i);
const addresses = z.array(z.string().trim().email()).max(50);
const extras = { html: z.string().max(600_000).optional(), cc: addresses.optional(), bcc: addresses.optional(), attachments: z.array(z.string().uuid()).max(30).optional() };

export const jobSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reply'), threadId: objectId, body: z.string().min(1).max(100_000), replyAll: z.boolean().optional(), ...extras }),
  /** The conversation's waiting AI draft, as it was read. */
  z.object({ kind: z.literal('draft'), threadId: objectId, replyAll: z.boolean().optional(), ...extras }),
  z.object({
    kind: z.literal('compose'),
    to: addresses.min(1),
    subject: z.string().min(1).max(300),
    /** May be empty when forwarding. */
    body: z.string().max(100_000),
    /** Forwarding: the message, and which of its files go along. */
    forward: z.object({ threadId: objectId, messageId: z.string().min(1), files: z.array(z.number().int().min(0)).max(50) }).optional(),
    ...extras,
  }),
]);
export type MailJob = z.infer<typeof jobSchema>;
type StoredJob = MailJob & { draftBody?: string };

/** When to send: `undo` waits a few seconds, `sendAt` until then, neither sends at once. */
export const whenSchema = z.object({ undo: z.boolean().optional(), sendAt: z.coerce.date().optional() });

export interface Queued {
  queued: { id: string; sendAt: Date };
}

/** Sends it, or puts it in the outbox. */
export async function sendOrQueue(job: MailJob, when: z.infer<typeof whenSchema>, sentBy?: string): Promise<EmailThread | Queued> {
  if (!when.undo && !when.sendAt) return sendJob(job, sentBy);
  if (when.sendAt && when.sendAt.getTime() <= Date.now()) throw new ApiError(400, 'Pick a time in the future.');
  if (when.sendAt && when.sendAt.getTime() > Date.now() + FURTHEST_MS) throw new ApiError(400, 'A mail can be scheduled up to four weeks ahead.');
  // What would stop it later is said now, while the person is still here.
  const stored: StoredJob = { ...job };
  if (job.kind !== 'compose') {
    const thread = await repositories.threads.findById(job.threadId);
    assertOwnThread(thread);
    if (job.kind === 'draft') {
      if (thread.status !== 'draft' || !thread.draftBody) throw new ApiError(400, 'This thread has no pending draft to send.');
      stored.draftBody = thread.draftBody;
    }
    if (await MailOutboxModel.exists({ threadId: job.threadId, status: { $ne: 'failed' }, 'job.kind': job.kind, scheduled: false })) throw new ApiError(409, 'This is already being sent.');
  }
  await getTransportFor(mailboxKey());
  await readUploads(job.attachments);
  const doc = await MailOutboxModel.create({
    mailbox: mailboxKey(),
    sentBy,
    job: stored,
    threadId: job.kind === 'compose' ? undefined : job.threadId,
    scheduled: Boolean(when.sendAt),
    sendAt: when.sendAt ?? new Date(Date.now() + UNDO_MS),
  });
  return { queued: { id: String(doc._id), sendAt: doc.sendAt } };
}

/** Sends it now, with its files and the person's signature. */
export async function sendJob(job: StoredJob, sentBy?: string): Promise<EmailThread> {
  const more: MailFile[] = [];
  const forward = job.kind === 'compose' ? job.forward : undefined;
  const forwarded = forward ? await forwardedBlock(forward.threadId, forward.messageId) : undefined;
  for (const i of forward?.files ?? []) more.push(await fetchAttachment(forward!.threadId, forward!.messageId, i));
  const files = [...more, ...(await readUploads(job.attachments))];
  assertSize(files);
  const x: SendExtras = { cc: job.cc, bcc: job.bcc, html: job.html, attachments: files.length ? files : undefined, signature: await getSignature() };
  let thread: EmailThread;
  if (job.kind === 'compose') thread = await composeMessage({ to: job.to, subject: job.subject, body: job.body, sentBy, ...x, forwarded });
  else if (job.kind === 'reply') thread = await replyOnThread(job.threadId, job.body, sentBy, { ...x, replyAll: job.replyAll });
  else {
    const current = await repositories.threads.findById(job.threadId);
    assertOwnThread(current);
    if (job.draftBody !== undefined && current.draftBody !== job.draftBody) throw new ApiError(409, 'The draft changed after you pressed Send. Check it and send it again.');
    thread = await approveAndSendOutreach(job.threadId, { sentBy, ...x, replyAll: job.replyAll });
  }
  await dropUploads(job.attachments);
  return thread;
}

export interface OutboxItem {
  id: string;
  threadId?: string;
  kind: MailJob['kind'];
  to: string[];
  subject: string;
  preview: string;
  sendAt: Date;
  scheduled: boolean;
  status: 'waiting' | 'sending' | 'failed';
  error?: string;
}

/** The person's mail that has not gone out yet, soonest first. */
export async function listOutbox(): Promise<OutboxItem[]> {
  const docs = (await MailOutboxModel.find({ mailbox: mailboxKey() }).sort({ sendAt: 1 }).limit(200).lean()) as any[];
  return Promise.all(
    docs.map(async (d) => {
      const job = d.job as StoredJob;
      const t = d.threadId ? await repositories.threads.findById(d.threadId) : null;
      const text = job.kind === 'draft' ? (job.draftBody ?? '') : job.body;
      return {
        id: String(d._id),
        threadId: d.threadId ?? undefined,
        kind: job.kind,
        to: job.kind === 'compose' ? job.to : [t?.contactEmail ?? t?.leadEmailSnapshot ?? ''].filter(Boolean),
        subject: job.kind === 'compose' ? job.subject : (t?.subjectLine ?? ''),
        preview: text.replace(/\s+/g, ' ').trim().slice(0, 160),
        sendAt: d.sendAt,
        scheduled: Boolean(d.scheduled),
        status: d.status,
        error: d.error ?? undefined,
      };
    }),
  );
}

/** Conversations with an answer already on its way, and since when. */
export async function queuedThreads(): Promise<Map<string, Date>> {
  const docs = await MailOutboxModel.find({ mailbox: mailboxKey(), status: { $ne: 'failed' }, threadId: { $exists: true } }, { threadId: 1, createdAt: 1 }).lean();
  return new Map(docs.map((d) => [d.threadId!, (d as unknown as { createdAt: Date }).createdAt]));
}

/** Undo / edit: takes a mail out of the outbox and leaves it as a draft. An AI draft is still on its conversation. */
export async function takeBack(id: string): Promise<{ draft: SavedDraft | null; threadId?: string }> {
  const doc = (await MailOutboxModel.findOneAndDelete({ _id: id, mailbox: mailboxKey(), status: { $ne: 'sending' } }).lean()) as any;
  if (!doc) throw new ApiError(409, 'Too late: it has been sent.');
  const job = doc.job as StoredJob;
  if (job.kind === 'draft') return { draft: null, threadId: job.threadId };
  const draft: SavedDraft = {
    key: job.kind === 'reply' ? `reply:${job.threadId}` : `new:${id}`,
    threadId: job.kind === 'reply' ? job.threadId : undefined,
    to: job.kind === 'compose' ? job.to : [],
    cc: job.cc ?? [],
    bcc: job.bcc ?? [],
    replyAll: job.kind === 'reply' ? job.replyAll : undefined,
    subject: job.kind === 'compose' ? job.subject : '',
    html: job.html ?? textToHtml(job.body),
    text: job.body,
    files: await uploadInfo(job.attachments),
    forward: job.kind === 'compose' && job.forward ? await forwardInfo(job.forward) : undefined,
  };
  await saveDraft(draft);
  return { draft, threadId: draft.threadId };
}

async function forwardInfo(f: { threadId: string; messageId: string; files: number[] }): Promise<SavedDraft['forward']> {
  const m = (await repositories.threads.findById(f.threadId))?.messages.find((x) => x.messageId === f.messageId);
  return { ...f, subject: m?.subject ?? '', preview: (m?.bodyText ?? '').slice(0, 600), attachments: (m?.attachments ?? []).map((a) => ({ filename: a.filename, size: a.size })) };
}

/** Sends a waiting (or failed) one without waiting any longer. */
export async function sendNow(id: string): Promise<void> {
  const doc = await MailOutboxModel.findOneAndUpdate({ _id: id, mailbox: mailboxKey(), status: { $ne: 'sending' } }, { $set: { status: 'waiting', sendAt: new Date() }, $unset: { error: '' } });
  if (!doc) throw new ApiError(409, 'It has already been sent.');
}

/** Sends everything that is due. Each is claimed first, so it is sent once at most. */
export async function runOutbox(now = new Date()): Promise<number> {
  let sent = 0;
  for (;;) {
    const doc = (await MailOutboxModel.findOneAndUpdate({ status: 'waiting', sendAt: { $lte: now } }, { $set: { status: 'sending' } }, { sort: { sendAt: 1 }, new: true }).lean()) as any;
    if (!doc) return sent;
    try {
      await inMailboxOf(doc.mailbox, () => sendJob(doc.job as StoredJob, doc.sentBy ?? undefined));
      await MailOutboxModel.deleteOne({ _id: doc._id });
      sent += 1;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).split('\n')[0];
      console.error(`[outbox] ${doc.mailbox}: not sent: ${message}`);
      await MailOutboxModel.updateOne({ _id: doc._id }, { $set: { status: 'failed', error: message } });
    }
  }
}

let timer: NodeJS.Timeout | null = null;
export async function startOutbox(): Promise<void> {
  // Cut off mid-send: it may have gone out, so a person decides.
  await MailOutboxModel.updateMany({ status: 'sending' }, { $set: { status: 'failed', error: 'The server restarted while this was being sent. Look in Sent before sending it again.' } });
  let busy = false;
  timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void runOutbox()
      .catch((e) => console.error('[outbox] failed:', e instanceof Error ? e.message : e))
      .finally(() => (busy = false));
  }, 2000);
}
export function stopOutbox(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Conversations — the sales mailbox organised by person (services/email/conversationService.ts).
 */
import express, { Router } from 'express';
import { z } from 'zod';
import { ApiError, asyncHandler } from '../middleware/errorHandler.js';
import { GeminiHttpError } from '../services/ai/geminiProvider.js';
import {
  aiDraftForThread,
  composeMessage,
  conversationSummary,
  listPeople,
  markHandled,
  needsYouQueue,
  markThreadRead,
  setAutoReply,
  personDetail,
  personToLead,
  replyOnThread,
  setDoNotContact,
  type PeopleFilter,
} from '../services/email/conversationService.js';
import { assertOwnThreadId } from '../services/email/conversationService.js';
import { approveAndSendOutreach, rejectDraft, type SendExtras } from '../services/email/outreachService.js';
import { getFollowUpMode, setFollowUpMode } from '../services/email/followUpScheduler.js';
import { assertSize, dropUploads, fetchAttachment, MAX_MAIL_BYTES, readUploads, saveUpload, type MailFile } from '../services/email/attachments.js';
import { actOnThread, forwardedBlock, originalHtml, THREAD_ACTIONS } from '../services/email/mailActions.js';
import { deleteDraft, getSignature, listDrafts, saveDraft, setSignature } from '../services/email/mailDrafts.js';
import { ContactModel } from '../models/contact.model.js';

export const conversationsRouter = Router();

const objectId = z.string().regex(/^[a-f\d]{24}$/i);
const filterSchema = z.enum(['all', 'needs_reply', 'overdue', 'unread', 'drafts', 'leads', 'new', 'starred', 'archived', 'snoozed', 'trash']).catch('all');

conversationsRouter.get(
  '/people',
  asyncHandler(async (req, res) => {
    const filter = filterSchema.parse(req.query.filter) as PeopleFilter;
    const people = await listPeople(filter, typeof req.query.q === 'string' ? req.query.q : '');
    const limit = z.coerce.number().int().min(1).max(10_000).catch(60).parse(req.query.limit);
    res.json({ items: people.slice(0, limit), total: people.length });
  }),
);

/** "Needs you": conversations waiting on the team, longest-waiting first, with their message and the AI draft. */
conversationsRouter.get(
  '/queue',
  asyncHandler(async (_req, res) => {
    res.json({ items: await needsYouQueue() });
  }),
);

/** Re-engagement check-ins: on/off, how long someone must be quiet, and how many a day (drafts only). */
conversationsRouter.get(
  '/check-ins',
  asyncHandler(async (_req, res) => {
    const { getReengageSettings } = await import('../services/email/reengage.js');
    res.json(await getReengageSettings());
  }),
);

conversationsRouter.put(
  '/check-ins',
  asyncHandler(async (req, res) => {
    const body = z.object({ enabled: z.boolean().optional(), quietDays: z.number().int().min(30).max(365).optional(), dailyMax: z.number().int().min(1).max(50).optional() }).parse(req.body ?? {});
    const { setReengageSettings } = await import('../services/email/reengage.js');
    res.json(await setReengageSettings(body));
  }),
);

/** The global follow-up switch: Auto sends due follow-ups by themselves (inside the send window). */
conversationsRouter.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    res.json({ followUpMode: await getFollowUpMode() });
  }),
);

conversationsRouter.put(
  '/settings',
  asyncHandler(async (req, res) => {
    const body = z.object({ followUpMode: z.enum(['auto', 'manual']) }).parse(req.body ?? {});
    await setFollowUpMode(body.followUpMode);
    res.json({ followUpMode: body.followUpMode });
  }),
);

/** One person's follow-up override: auto, manual, or null to follow the global switch. */
conversationsRouter.put(
  '/people/:email/follow-up-mode',
  asyncHandler(async (req, res) => {
    const body = z.object({ value: z.enum(['auto', 'manual']).nullable() }).parse(req.body ?? {});
    const key = req.params.email!.trim().toLowerCase();
    await ContactModel.updateOne({ email: key }, body.value ? { $set: { followUpMode: body.value }, $setOnInsert: { email: key } } : { $unset: { followUpMode: '' } }, { upsert: Boolean(body.value) });
    res.json({ ok: true });
  }),
);

/** Other mail: promotions, notifications and spam, kept readable but out of the conversations. */
conversationsRouter.get(
  '/other-mail',
  asyncHandler(async (req, res) => {
    const q = z
      .object({ category: z.enum(['promotion', 'notification', 'spam']).optional(), q: z.string().max(200).optional(), before: z.coerce.date().optional() })
      .parse(req.query);
    const { listOtherMail } = await import('../services/email/otherMail.js');
    res.json(await listOtherMail(q));
  }),
);

/** Teach the sorter: this sender (or their whole domain) is spam, or genuine after all. */
conversationsRouter.post(
  '/senders/:email/:verdict(spam|genuine)',
  asyncHandler(async (req, res) => {
    const body = z.object({ scope: z.enum(['sender', 'domain']).default('sender') }).parse(req.body ?? {});
    const email = z.string().email().parse(req.params.email);
    const { markSpam, markGenuine } = await import('../services/email/otherMail.js');
    res.json(req.params.verdict === 'spam' ? await markSpam(email, body.scope, req.user?.email) : await markGenuine(email, body.scope, req.user?.email));
  }),
);

/** The signed-in person's mailbox history import (started by itself when they link Gmail). */
conversationsRouter.get(
  '/mailbox-import',
  asyncHandler(async (_req, res) => {
    const { historyImportStatus } = await import('../services/email/inboxPoller.js');
    const { mailboxKey } = await import('../services/email/mailboxContext.js');
    res.json({ import: await historyImportStatus(mailboxKey()) });
  }),
);

/** People from the mailboxes who are not in the CRM yet (Prospects → From your mail). */
conversationsRouter.get(
  '/prospects',
  asyncHandler(async (req, res) => {
    const { listMailProspects } = await import('../services/email/otherMail.js');
    res.json(await listMailProspects(typeof req.query.q === 'string' ? req.query.q : ''));
  }),
);

conversationsRouter.post(
  '/prospects/:email',
  asyncHandler(async (req, res) => {
    const body = z.object({ action: z.enum(['add', 'dismiss']) }).parse(req.body ?? {});
    const { decideMailProspect } = await import('../services/email/otherMail.js');
    res.json(await decideMailProspect(req.params.email!, body.action));
  }),
);

conversationsRouter.get(
  '/summary',
  asyncHandler(async (_req, res) => {
    res.json(await conversationSummary());
  }),
);

conversationsRouter.get(
  '/people/:email',
  asyncHandler(async (req, res) => {
    res.json(await personDetail(req.params.email!));
  }),
);

conversationsRouter.post(
  '/people/:email/to-lead',
  asyncHandler(async (req, res) => {
    const lead = await personToLead(req.params.email!);
    res.json({ leadId: lead.id });
  }),
);

conversationsRouter.put(
  '/people/:email/do-not-contact',
  asyncHandler(async (req, res) => {
    const body = z.object({ value: z.boolean() }).parse(req.body ?? {});
    await setDoNotContact(req.params.email!, body.value);
    res.json({ ok: true });
  }),
);

conversationsRouter.put(
  '/people/:email/auto-reply',
  asyncHandler(async (req, res) => {
    const body = z.object({ value: z.boolean() }).parse(req.body ?? {});
    await setAutoReply(req.params.email!, body.value);
    res.json({ ok: true });
  }),
);

const threadId = (raw: string | undefined) => {
  const id = objectId.safeParse(raw);
  if (!id.success) throw ApiError.badRequest('Invalid conversation id');
  return id.data;
};

conversationsRouter.post(
  '/threads/:id/read',
  asyncHandler(async (req, res) => {
    await markThreadRead(threadId(req.params.id));
    res.json({ ok: true });
  }),
);

/** "No reply needed" — stops it counting as waiting / overdue. */
conversationsRouter.post(
  '/threads/:id/handled',
  asyncHandler(async (req, res) => {
    await markHandled(threadId(req.params.id));
    res.json({ ok: true });
  }),
);

/** One file for a mail being written: the raw bytes, its name and type in the query. Send names it by the id returned. */
conversationsRouter.post(
  '/attachments',
  express.raw({ type: 'application/octet-stream', limit: MAX_MAIL_BYTES }),
  asyncHandler(async (req, res) => {
    const q = z.object({ name: z.string().min(1).max(400), type: z.string().max(200).default('') }).parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw ApiError.badRequest('No file was sent.');
    res.status(201).json(await saveUpload(q.name, q.type, req.body));
  }),
);

/** A file on a mail, as a download (never shown inline: it came from outside). */
conversationsRouter.get(
  '/threads/:id/messages/:messageId/attachments/:index',
  asyncHandler(async (req, res) => {
    const index = z.coerce.number().int().min(0).max(500).parse(req.params.index);
    const file = await fetchAttachment(threadId(req.params.id), req.params.messageId!, index);
    res.attachment(file.filename);
    res.set({ 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.send(file.content);
  }),
);

/** A mail as it was formatted (untrusted HTML: the page shows it in a sandboxed frame). */
conversationsRouter.get(
  '/threads/:id/messages/:messageId/html',
  asyncHandler(async (req, res) => {
    res.json({ html: await originalHtml(threadId(req.params.id), req.params.messageId!) });
  }),
);

/** Archive, delete, star, snooze, mark unread — done in Gmail too (services/email/mailActions.ts). */
conversationsRouter.post(
  '/threads/:id/action',
  asyncHandler(async (req, res) => {
    const body = z.object({ action: z.enum(THREAD_ACTIONS), until: z.coerce.date().optional() }).parse(req.body ?? {});
    await actOnThread(threadId(req.params.id), body.action, body.until);
    res.json({ ok: true });
  }),
);

/** Unsent mail being written, saved as it is typed. */
conversationsRouter.get(
  '/drafts',
  asyncHandler(async (_req, res) => {
    res.json({ items: await listDrafts() });
  }),
);

const draftKey = (raw: string | undefined) => z.string().regex(/^(reply|new):[\w-]{1,80}$/).parse(raw);

conversationsRouter.put(
  '/drafts/:key',
  asyncHandler(async (req, res) => {
    const list = z.array(z.string().max(320)).max(100).default([]);
    const body = z
      .object({
        threadId: objectId.optional(),
        to: list,
        cc: list,
        bcc: list,
        replyAll: z.boolean().optional(),
        subject: z.string().max(1000).default(''),
        html: z.string().max(200_000).default(''),
        text: z.string().max(200_000).default(''),
        files: z.array(z.object({ id: z.string().uuid(), name: z.string().max(400), size: z.number().min(0) })).max(30).default([]),
      })
      .parse(req.body ?? {});
    await saveDraft({ ...body, key: draftKey(req.params.key) });
    res.json({ ok: true });
  }),
);

conversationsRouter.post(
  '/drafts/:key/discard',
  asyncHandler(async (req, res) => {
    await deleteDraft(draftKey(req.params.key));
    res.json({ ok: true });
  }),
);

/** The person's own signature, added to the mail they send. */
conversationsRouter.get(
  '/signature',
  asyncHandler(async (_req, res) => {
    res.json({ signature: await getSignature() });
  }),
);

conversationsRouter.put(
  '/signature',
  asyncHandler(async (req, res) => {
    const body = z.object({ html: z.string().max(20_000), text: z.string().max(5_000) }).parse(req.body ?? {});
    await setSignature(body);
    res.json({ signature: await getSignature() });
  }),
);

const addresses = z.array(z.string().trim().email()).max(50);
const extrasSchema = z.object({ html: z.string().max(200_000).optional(), replyAll: z.boolean().optional(), cc: addresses.optional(), bcc: addresses.optional(), attachments: z.array(z.string().uuid()).max(30).optional() });

/** Runs a send with its uploaded files, which are dropped once it went out. */
async function withFiles<T>(extras: z.infer<typeof extrasSchema>, send: (e: SendExtras) => Promise<T>, more: MailFile[] = []): Promise<T> {
  const files = [...more, ...(await readUploads(extras.attachments))];
  assertSize(files);
  const result = await send({ replyAll: extras.replyAll, cc: extras.cc, bcc: extras.bcc, html: extras.html, attachments: files.length ? files : undefined, signature: await getSignature() });
  await dropUploads(extras.attachments);
  return result;
}

conversationsRouter.post(
  '/threads/:id/reply',
  asyncHandler(async (req, res) => {
    const body = extrasSchema.extend({ body: z.string().min(1).max(20_000) }).parse(req.body ?? {});
    res.json(await withFiles(body, (extras) => replyOnThread(threadId(req.params.id), body.body, req.user?.email, extras)));
  }),
);

/** An AI suggestion for the editor — not saved, not sent. */
conversationsRouter.post(
  '/threads/:id/ai-draft',
  asyncHandler(async (req, res) => {
    try {
      res.json(await aiDraftForThread(threadId(req.params.id)));
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      if (timedOut || (error instanceof GeminiHttpError && (error.status === 429 || error.status >= 500))) {
        throw new ApiError(503, error instanceof GeminiHttpError && error.status === 429 ? "The AI's daily limit is used up on every model — write this one by hand, or try again later." : 'The AI is busy right now — try again in a minute.');
      }
      throw error;
    }
  }),
);

/** A waiting AI draft, sent as it is (after the person read it). */
conversationsRouter.post(
  '/threads/:id/send-draft',
  asyncHandler(async (req, res) => {
    await assertOwnThreadId(threadId(req.params.id));
    const body = extrasSchema.parse(req.body ?? {});
    res.json(await withFiles(body, (extras) => approveAndSendOutreach(threadId(req.params.id), { sentBy: req.user?.email, ...extras })));
  }),
);

conversationsRouter.post(
  '/threads/:id/discard-draft',
  asyncHandler(async (req, res) => {
    await assertOwnThreadId(threadId(req.params.id));
    res.json(await rejectDraft(threadId(req.params.id)));
  }),
);

conversationsRouter.post(
  '/compose',
  asyncHandler(async (req, res) => {
    const body = extrasSchema
      .omit({ replyAll: true })
      .extend({
        to: addresses.min(1),
        subject: z.string().min(1).max(300),
        /** May be empty when forwarding. */
        body: z.string().max(100_000),
        /** Forwarding: files of an existing message to send along. */
        forward: z.object({ threadId: objectId, messageId: z.string().min(1), files: z.array(z.number().int().min(0)).max(50) }).optional(),
      })
      .parse(req.body ?? {});
    const block = body.forward ? await forwardedBlock(body.forward.threadId, body.forward.messageId) : undefined;
    const forwarded: MailFile[] = [];
    for (const i of body.forward?.files ?? []) forwarded.push(await fetchAttachment(body.forward!.threadId, body.forward!.messageId, i));
    res.status(201).json(await withFiles(body, (extras) => composeMessage({ to: body.to, subject: body.subject, body: body.body, sentBy: req.user?.email, cc: extras.cc, bcc: extras.bcc, html: extras.html, signature: extras.signature, attachments: extras.attachments, forwarded: block }), forwarded));
  }),
);

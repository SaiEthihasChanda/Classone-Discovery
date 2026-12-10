/**
 * Conversations — the sales mailbox organised by person (services/email/conversationService.ts).
 */
import { Router } from 'express';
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
import { approveAndSendOutreach, rejectDraft } from '../services/email/outreachService.js';
import { getFollowUpMode, setFollowUpMode } from '../services/email/followUpScheduler.js';
import { ContactModel } from '../models/contact.model.js';

export const conversationsRouter = Router();

const objectId = z.string().regex(/^[a-f\d]{24}$/i);
const filterSchema = z.enum(['all', 'needs_reply', 'overdue', 'unread', 'drafts', 'leads', 'new']).catch('all');

conversationsRouter.get(
  '/people',
  asyncHandler(async (req, res) => {
    const filter = filterSchema.parse(req.query.filter) as PeopleFilter;
    res.json({ items: await listPeople(filter, typeof req.query.q === 'string' ? req.query.q : '') });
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

conversationsRouter.post(
  '/threads/:id/reply',
  asyncHandler(async (req, res) => {
    const body = z.object({ body: z.string().min(1).max(20_000), replyAll: z.boolean().optional() }).parse(req.body ?? {});
    res.json(await replyOnThread(threadId(req.params.id), body.body, req.user?.email, body.replyAll));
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
    const body = z.object({ replyAll: z.boolean().optional() }).parse(req.body ?? {});
    res.json(await approveAndSendOutreach(threadId(req.params.id), { sentBy: req.user?.email, replyAll: body.replyAll }));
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
    const body = z.object({ to: z.string().email(), subject: z.string().min(1).max(300), body: z.string().min(1).max(20_000) }).parse(req.body ?? {});
    res.status(201).json(await composeMessage({ ...body, sentBy: req.user?.email }));
  }),
);

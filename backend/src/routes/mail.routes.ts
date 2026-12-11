/** The mailbox tools of Conversations: lists, bulk actions, the outbox, labels, invitations, other mail, saved replies, out of office. */
import { Router } from 'express';
import { z } from 'zod';
import { ApiError, asyncHandler } from '../middleware/errorHandler.js';
import { answerInvite, getInvite, INVITE_ANSWERS } from '../services/email/invites.js';
import { actOnThread, THREAD_ACTIONS } from '../services/email/mailActions.js';
import { getSavedReplies, setSavedReplies } from '../services/email/mailDrafts.js';
import { listLabels, setLabel } from '../services/email/mailLabels.js';
import { listMail, MAIL_BOXES } from '../services/email/mailList.js';
import { keepOther, openOther, otherAttachment, trashOther, unsubscribeByMail } from '../services/email/otherMail.js';
import { listOutbox, sendNow, takeBack } from '../services/email/outbox.js';
import { getVacation, setVacation } from '../services/email/vacation.js';

export const mailRouter = Router();

const objectId = z.string().regex(/^[a-f\d]{24}$/i);
const labelName = z.string().trim().min(1).max(100);

mailRouter.get(
  '/list',
  asyncHandler(async (req, res) => {
    const q = z
      .object({ box: z.enum(MAIL_BOXES).default('inbox'), q: z.string().max(200).optional(), label: labelName.optional(), before: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(200).optional() })
      .parse(req.query);
    res.json(await listMail(q));
  }),
);

/** One action, or one label, on several conversations. What fails does not stop the rest. */
mailRouter.post(
  '/bulk',
  asyncHandler(async (req, res) => {
    const body = z
      .object({ ids: z.array(objectId).min(1).max(200), action: z.enum(THREAD_ACTIONS).optional(), until: z.coerce.date().optional(), label: labelName.optional(), on: z.boolean().default(true) })
      .refine((b) => b.action || b.label, 'Nothing to do')
      .parse(req.body ?? {});
    const errors: string[] = [];
    for (const id of new Set(body.ids)) {
      try {
        if (body.action) await actOnThread(id, body.action, body.until);
        if (body.label) await setLabel(id, body.label, body.on);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (errors.length === new Set(body.ids).size) throw new ApiError(502, errors[0]!);
    res.json({ failed: errors.length, error: errors[0] });
  }),
);

mailRouter.get('/labels', asyncHandler(async (_req, res) => void res.json({ items: await listLabels() })));

// --- Outbox: sends that can still be undone, and scheduled ones ---

mailRouter.get('/outbox', asyncHandler(async (_req, res) => void res.json({ items: await listOutbox() })));
mailRouter.post('/outbox/:id/take-back', asyncHandler(async (req, res) => void res.json(await takeBack(objectId.parse(req.params.id)))));
mailRouter.post(
  '/outbox/:id/send-now',
  asyncHandler(async (req, res) => {
    await sendNow(objectId.parse(req.params.id));
    res.json({ ok: true });
  }),
);

// --- Calendar invitations ---

mailRouter.get('/invite/:id/:messageId', asyncHandler(async (req, res) => void res.json({ invite: await getInvite(objectId.parse(req.params.id), req.params.messageId!) })));
mailRouter.post(
  '/invite/:id/:messageId',
  asyncHandler(async (req, res) => {
    const body = z.object({ answer: z.enum(INVITE_ANSWERS) }).parse(req.body ?? {});
    await answerInvite(objectId.parse(req.params.id), req.params.messageId!, body.answer, req.user?.email);
    res.json({ ok: true });
  }),
);

// --- Other mail ---

mailRouter.post(
  '/other/trash',
  asyncHandler(async (req, res) => {
    await trashOther(z.object({ ids: z.array(objectId).min(1).max(200) }).parse(req.body ?? {}).ids);
    res.json({ ok: true });
  }),
);
mailRouter.get('/other/:id', asyncHandler(async (req, res) => void res.json(await openOther(objectId.parse(req.params.id)))));
mailRouter.get(
  '/other/:id/attachments/:index',
  asyncHandler(async (req, res) => {
    const file = await otherAttachment(objectId.parse(req.params.id), z.coerce.number().int().min(0).max(500).parse(req.params.index));
    res.attachment(file.filename);
    res.set({ 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.send(file.content);
  }),
);
mailRouter.post('/other/:id/keep', asyncHandler(async (req, res) => void res.json(await keepOther(objectId.parse(req.params.id)))));
mailRouter.post(
  '/other/:id/unsubscribe',
  asyncHandler(async (req, res) => {
    await unsubscribeByMail(objectId.parse(req.params.id));
    res.json({ ok: true });
  }),
);

// --- Saved replies, out of office ---

const written = { html: z.string().max(100_000), text: z.string().max(50_000) };

mailRouter.get('/saved-replies', asyncHandler(async (_req, res) => void res.json({ items: await getSavedReplies() })));
mailRouter.put(
  '/saved-replies',
  asyncHandler(async (req, res) => {
    await setSavedReplies(z.object({ items: z.array(z.object({ name: z.string().trim().min(1).max(80), ...written })).max(100) }).parse(req.body ?? {}).items);
    res.json({ ok: true });
  }),
);

mailRouter.get('/vacation', asyncHandler(async (_req, res) => void res.json({ vacation: await getVacation() })));
mailRouter.put(
  '/vacation',
  asyncHandler(async (req, res) => {
    const day = z.string().regex(/^\d{4}-\d\d-\d\d$/).optional();
    const body = z
      .object({ on: z.boolean(), from: day, until: day, ...written })
      .refine((b) => !b.on || b.text.trim(), 'Write the message first.')
      .refine((b) => !b.from || !b.until || b.from <= b.until, 'The last day is before the first.')
      .parse(req.body ?? {});
    await setVacation(body);
    res.json({ ok: true });
  }),
);

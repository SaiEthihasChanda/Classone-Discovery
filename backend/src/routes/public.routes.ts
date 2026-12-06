/**
 * The only routes that work without signing in: the "Review & send" links in
 * team emails (services/email/replyWatch.ts). A signed, expiring token names one
 * conversation and one draft; it can show that draft and send it to that one
 * person — nothing else. If the draft has changed or was sent since the email,
 * the link stops working.
 */
import { Router } from 'express';
import { ApiError, asyncHandler } from '../middleware/errorHandler.js';
import { repositories } from '../repositories/index.js';
import { approveAndSendOutreach, recipientOf } from '../services/email/outreachService.js';
import { readDraftToken } from '../services/email/replyWatch.js';

export const publicRouter = Router();

// --- Conference visitor form (the link on the stall's QR code; no sign-in) ----------------------------------
const formHits = new Map<string, number[]>();
/** At most 20 submissions an hour from one address: enough for a busy stall's shared wifi, not for a bot. */
function tooMany(ip: string): boolean {
  const now = Date.now();
  const hits = (formHits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  hits.push(now);
  formHits.set(ip, hits);
  return hits.length > 20;
}

publicRouter.get(
  '/conference/:token',
  asyncHandler(async (req, res) => {
    const { ConferenceModel } = await import('../models/conference.model.js');
    const c = await ConferenceModel.findOne({ token: String(req.params.token) }, { name: 1, venue: 1, city: 1, active: 1 }).lean();
    if (!c) throw new ApiError(404, 'This form link is not valid.');
    res.json({ name: c.name, venue: c.venue, city: c.city, open: Boolean(c.active) });
  }),
);

publicRouter.post(
  '/conference/:token',
  asyncHandler(async (req, res) => {
    const { ConferenceModel } = await import('../models/conference.model.js');
    const { captureSchema, captureVisitor } = await import('../services/conferences/conferenceService.js');
    // Bots fill every field, including the hidden one.
    if (req.body?.website) return void res.status(201).json({ ok: true });
    if (tooMany(req.ip ?? 'unknown')) throw new ApiError(429, 'Too many submissions. Please try again later.');
    const c = await ConferenceModel.findOne({ token: String(req.params.token) }, { active: 1 }).lean();
    if (!c) throw new ApiError(404, 'This form link is not valid.');
    if (!c.active) throw new ApiError(409, 'This form is closed.');
    await captureVisitor(String(c._id), captureSchema.parse(req.body), 'visitor form');
    res.status(201).json({ ok: true });
  }),
);

// --- Campaign tracking (services/campaigns/tracking.ts) ------------------------------------------------
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** An open: the 1×1 image in a campaign email. Always answers with the image. */
publicRouter.get(
  '/t/o/:token',
  asyncHandler(async (req, res) => {
    const { readOpenToken, recordOpen } = await import('../services/campaigns/tracking.js');
    const rid = readOpenToken(String(req.params.token));
    if (rid) await recordOpen(rid).catch(() => {});
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' }).send(PIXEL);
  }),
);

/** A click: recorded, then on to the link — only links that were signed into that email. */
publicRouter.get(
  '/t/c/:rid',
  asyncHandler(async (req, res) => {
    const { recordClick } = await import('../services/campaigns/tracking.js');
    const to = await recordClick(String(req.params.rid), String(req.query.u ?? ''), String(req.query.s ?? '')).catch(() => null);
    res.redirect(302, to ?? 'https://classonesystems.in');
  }),
);

async function draftFor(token: string) {
  const t = readDraftToken(token);
  if ('error' in t) throw new ApiError(410, t.error);
  const thread = /^[a-f\d]{24}$/i.test(t.threadId) ? await repositories.threads.findById(t.threadId) : null;
  if (!thread) throw new ApiError(410, 'This conversation no longer exists.');
  if (!thread.draftBody || !thread.draftCreatedAt || new Date(thread.draftCreatedAt).getTime() !== t.draftAt) {
    throw new ApiError(410, 'This reply was already sent, discarded or rewritten — open the conversation in the CRM to see where it stands.');
  }
  return thread;
}

publicRouter.get(
  '/drafts/:token',
  asyncHandler(async (req, res) => {
    const thread = await draftFor(req.params.token!);
    const { email, contact } = await recipientOf(thread);
    const lastIn = [...thread.messages].reverse().find((m) => m.direction === 'inbound');
    res.json({
      to: { name: contact.name, email },
      subject: thread.draftSubject,
      body: thread.draftBody,
      theirMessage: lastIn ? { subject: lastIn.subject, body: lastIn.bodyText, at: lastIn.sentAt } : null,
      waitingSince: thread.awaitingReplySince,
    });
  }),
);

publicRouter.post(
  '/drafts/:token/send',
  asyncHandler(async (req, res) => {
    const thread = await draftFor(req.params.token!);
    await approveAndSendOutreach(thread.id, { sentBy: 'email-link' });
    const { email } = await recipientOf(thread);
    res.json({ ok: true, to: email });
  }),
);

// --- Register interest (public page /book) and visit replies (/visit/reply) ------------------------------
const recent = new Map<string, number[]>();
/** At most 5 submissions per address per hour — enough for a person, not for a script. */
function allow(ip: string): boolean {
  const now = Date.now();
  const r = (recent.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (r.length >= 5) return false;
  recent.set(ip, [...r, now]);
  return true;
}

publicRouter.post(
  '/interest',
  asyncHandler(async (req, res) => {
    const { z } = await import('zod');
    const b = z
      .object({
        name: z.string().trim().min(2).max(120),
        email: z.string().trim().email().max(200),
        phone: z.string().trim().max(40).optional(),
        institution: z.string().trim().min(2).max(250),
        department: z.string().trim().max(200).optional(),
        address: z.string().trim().max(400).optional(),
        city: z.string().trim().min(2).max(100),
        state: z.string().trim().min(2).max(100),
        pincode: z.string().trim().max(12).optional(),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        interest: z.string().trim().max(2000).optional(),
        preferredWeeks: z.string().trim().max(200).optional(),
        /** Honeypot: hidden on the page, so only bots fill it. */
        website: z.string().optional(),
      })
      .parse(req.body ?? {});
    const { website, ...input } = b;
    if (website) return void res.status(201).json({ ok: true });
    if (!allow(req.ip ?? 'unknown')) throw new ApiError(429, 'Too many submissions from here — please email us instead.');
    const { registerInterest } = await import('../services/visits/visitService.js');
    await registerInterest(input, 'interest_page', 'web');
    res.status(201).json({ ok: true });
  }),
);

publicRouter.get(
  '/visit-reply',
  asyncHandler(async (req, res) => {
    const { replyPageInfo } = await import('../services/visits/visitService.js');
    res.json(await replyPageInfo(String(req.query.t ?? '')));
  }),
);

publicRouter.post(
  '/visit-reply',
  asyncHandler(async (req, res) => {
    const { z } = await import('zod');
    const b = z.object({ t: z.string().min(10).max(600), answer: z.enum(['yes', 'no']), note: z.string().trim().max(1000).optional() }).parse(req.body ?? {});
    const { respondByToken } = await import('../services/visits/visitService.js');
    const r = await respondByToken(b.t, b.answer, b.note);
    res.json({ ok: true, status: r.status });
  }),
);

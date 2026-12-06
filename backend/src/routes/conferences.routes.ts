/**
 * Conferences: define one, switch it on while the team is at the stall, and capture each interested
 * person with notes. Everyone captured becomes a lead waiting for approval (or, if we already know
 * their email, the existing lead gets the note). Sales and admins write; viewers read.
 */
import { Router } from 'express';
import { z } from 'zod';
import { ApiError, asyncHandler } from '../middleware/errorHandler.js';
import { ConferenceModel } from '../models/conference.model.js';
import { LeadModel } from '../models/lead.model.js';
import { captureSchema, captureVisitor, ensureTokens, newToken } from '../services/conferences/conferenceService.js';

export const conferencesRouter = Router();

const id = z.string().regex(/^[a-f\d]{24}$/i);
const body = z.object({
  name: z.string().trim().min(1).max(200),
  venue: z.string().trim().max(200).optional(),
  city: z.string().trim().max(100).optional(),
  startsOn: z.coerce.date().optional(),
  endsOn: z.coerce.date().optional(),
  notes: z.string().trim().max(4000).optional(),
  active: z.boolean().optional(),
});
async function counts(ids: string[]) {
  const rows = await LeadModel.aggregate([
    { $match: { 'conferenceNotes.conferenceId': { $in: ids } } },
    { $unwind: '$conferenceNotes' },
    { $match: { 'conferenceNotes.conferenceId': { $in: ids } } },
    { $group: { _id: '$conferenceNotes.conferenceId', n: { $sum: 1 } } },
  ]);
  return new Map<string, number>(rows.map((r) => [String(r._id), r.n as number]));
}

conferencesRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    await ensureTokens();
    const docs = await ConferenceModel.find().sort({ active: -1, startsOn: -1, createdAt: -1 }).lean();
    const n = await counts(docs.map((d) => String(d._id)));
    res.json({ items: docs.map((d) => ({ ...d, id: String(d._id), captured: n.get(String(d._id)) ?? 0 })) });
  }),
);

conferencesRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const doc = await ConferenceModel.create({ ...body.parse(req.body), createdBy: req.user?.email, token: newToken() });
    res.status(201).json({ ...doc.toObject(), id: String(doc._id), captured: 0 });
  }),
);

conferencesRouter.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const doc = await ConferenceModel.findByIdAndUpdate(id.parse(req.params.id), body.partial().parse(req.body), { new: true }).lean();
    if (!doc) throw new ApiError(404, 'Conference not found');
    res.json({ ...doc, id: String(doc._id), captured: (await counts([String(doc._id)])).get(String(doc._id)) ?? 0 });
  }),
);

conferencesRouter.get(
  '/:id/captures',
  asyncHandler(async (req, res) => {
    const cid = id.parse(req.params.id);
    const leads = await LeadModel.find({ 'conferenceNotes.conferenceId': cid }).sort({ updatedAt: -1 }).limit(500).lean();
    res.json({
      items: leads.map((l) => {
        const c = l.conferenceNotes.filter((x) => x.conferenceId === cid).at(-1)!;
        return {
          leadId: String(l._id),
          name: l.person!.name,
          email: l.person!.email,
          phone: l.person!.phone,
          institution: l.institution?.name,
          status: l.status,
          note: c.note,
          interestedIn: c.interestedIn,
          designation: c.designation,
          capturedBy: c.capturedBy,
          capturedAt: c.capturedAt,
        };
      }),
    });
  }),
);

conferencesRouter.post(
  '/:id/captures',
  asyncHandler(async (req, res) => {
    res.status(201).json(await captureVisitor(id.parse(req.params.id), captureSchema.parse(req.body), req.user?.email ?? 'team'));
  }),
);

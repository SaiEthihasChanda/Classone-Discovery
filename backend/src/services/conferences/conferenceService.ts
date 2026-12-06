/** Capturing the people met at a conference stall — by staff in the Conferences app, or by visitors on the public form. */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../../middleware/errorHandler.js';
import { ConferenceModel } from '../../models/conference.model.js';
import { LeadModel } from '../../models/lead.model.js';
import { escapeRegex } from '../../utils/regex.js';
import { normalizeInstitutionKey, normalizeNameKey } from '../../utils/normalize.js';

export const captureSchema = z.object({
  name: z.string().trim().min(1).max(150),
  email: z.string().trim().email().max(200).optional().or(z.literal('')),
  phone: z.string().trim().max(40).optional(),
  institution: z.string().trim().max(250).optional(),
  department: z.string().trim().max(200).optional(),
  designation: z.string().trim().max(150).optional(),
  interestedIn: z.array(z.string().trim().max(120)).max(20).optional(),
  note: z.string().trim().max(4000).optional(),
});
export type Capture = z.infer<typeof captureSchema>;

export const newToken = (): string => randomBytes(9).toString('base64url');

/** Gives every conference its public form token (older ones were made without). */
export async function ensureTokens(): Promise<void> {
  for (const c of await ConferenceModel.find({ token: { $exists: false } }, { _id: 1 }).lean()) {
    await ConferenceModel.updateOne({ _id: c._id }, { $set: { token: newToken() } });
  }
}

/** The person becomes a lead waiting for approval; someone already in the CRM gets the note added. */
export async function captureVisitor(conferenceId: string, d: Capture, capturedBy: string) {
  const conf = await ConferenceModel.findById(conferenceId).lean();
  if (!conf) throw new ApiError(404, 'Conference not found');
  const email = d.email?.toLowerCase() || undefined;
  if (!email && !d.phone) throw new ApiError(400, 'Give an email or a phone number so the team can get back to you.');
  const entry = {
    conferenceId: String(conf._id),
    conferenceName: conf.name,
    note: d.note,
    interestedIn: d.interestedIn ?? [],
    designation: d.designation,
    capturedBy,
    capturedAt: new Date(),
  };
  let lead = email ? await LeadModel.findOne({ 'person.email': { $regex: `^${escapeRegex(email)}$`, $options: 'i' } }).sort({ createdAt: 1 }) : null;
  let created = false;
  if (lead) {
    lead.conferenceNotes.push(entry);
    if (!lead.tags.includes('conference')) lead.tags.push('conference');
    if (d.phone && !lead.person!.phone) lead.person!.phone = d.phone;
    await lead.save();
  } else {
    created = true;
    lead = await LeadModel.create({
      status: 'pending_review',
      source: { type: 'conference', sourceRecordId: `${conf._id}:${email ?? d.phone}`, discoveredAt: new Date() },
      person: { name: d.name, normalizedNameKey: normalizeNameKey(d.name), email, phone: d.phone, title: d.designation },
      institution: {
        name: d.institution,
        normalizedNameKey: d.institution ? normalizeInstitutionKey(d.institution) : undefined,
        department: d.department,
      },
      research: { topics: d.interestedIn ?? [], recentPublications: [], recentGrants: [], instruments: [], summary: `Met at ${conf.name}${d.note ? `: ${d.note}` : ''}` },
      aiScoring: { recommendedProductIds: [] },
      review: {},
      followUpStatusSummary: 'not_started',
      conferenceNotes: [entry],
      tags: ['conference'],
    });
  }
  return { leadId: String(lead._id), created, status: lead.status };
}

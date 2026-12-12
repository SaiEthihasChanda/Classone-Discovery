/**
 * Visits by place.
 *
 * 1. Interest — anyone who wants a visit gets one open visit request: from the public register-interest
 *    page, an email the AI reads as a meeting request, a website enquiry asking for a demo, or the team
 *    (often after a phone call). Each request has a city and state: given on the page, kept on the lead,
 *    or looked up from the institute (OpenAlex, cached in institute_locations).
 * 2. Waiting lists — open requests pool by state and city. A city or state is flagged (Home alert,
 *    email to admins) when it reaches a set number of people or anyone has waited too long.
 * 3. Trips — an admin picks people, a date (or several days) and one executive. The trip goes on the
 *    calendar; the executive is emailed the list.
 * 4. Telling people — each person is emailed the date with "Yes, I can meet" / "I can't make it"
 *    links (no sign-in). Declines go back to the waiting list. Reminders go to those who have not answered.
 * 5. Phone overrides — every answer and change can be recorded by the team after a phone call: it is
 *    marked "by phone, recorded by …", and no confirmation emails or reminders go to that person.
 * 6. The trip day — the executive checks in and out per person (time + one location reading) and notes
 *    how it went; or marks someone met / not met directly.
 * Every change is kept on the request's own history and in the activity log.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { AppUserModel } from '../../models/appUser.model.js';
import { LeadModel } from '../../models/lead.model.js';
import { ScheduleEventModel } from '../../models/scheduleEvent.model.js';
import { getState, setState } from '../../models/systemState.model.js';
import { InstituteLocationModel, OPEN_STATUSES, POOL_STATUSES, TripModel, VisitRequestModel, type RequestStatus } from '../../models/visit.model.js';
import { repositories } from '../../repositories/index.js';
import { normalizeInstitutionKey, normalizeNameKey } from '../../utils/normalize.js';
import { escapeRegex } from '../../utils/regex.js';
import { logActivity } from '../activity/activityService.js';
import { sendOnNewThread } from '../email/outreachService.js';
import { button, esc, shell } from '../email/replyWatch.js';
import { senderFor } from '../email/transports/index.js';
import { sharedMailbox } from '../email/mailboxContext.js';

const DAY = 86_400_000;
const IST = 330 * 60_000;
export type Via = 'web' | 'email' | 'phone' | 'app' | 'system';
export interface Actor {
  email?: string;
  name?: string;
}

type Doc = Record<string, any>;
const toDoc = (d: Doc): Doc & { id: string } => {
  const { _id, ...rest } = d;
  return { id: String(_id), ...rest };
};
const fmtDay = (d: Date | string) => new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
const fmtRange = (a: Date | string, b: Date | string) => {
  const x = fmtDay(a);
  const y = fmtDay(b);
  return x === y ? x : `${x} – ${y}`;
};
const title = (s?: string) => (s ?? '').trim().replace(/\s+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// --- Settings -----------------------------------------------------------------------------------------

export interface VisitSettings {
  cityThreshold: number;
  stateThreshold: number;
  maxWaitWeeks: number;
}
export async function getVisitSettings(): Promise<VisitSettings> {
  return { cityThreshold: 5, stateThreshold: 8, maxWaitWeeks: 4, ...((await getState<Partial<VisitSettings>>('visitSettings')) ?? {}) };
}
export async function setVisitSettings(patch: Partial<VisitSettings>): Promise<VisitSettings> {
  const next = { ...(await getVisitSettings()), ...patch };
  await setState('visitSettings', next);
  return next;
}

// --- Where an institute is --------------------------------------------------------------------------

type Lookup = (q: { openAlexId?: string; name?: string }) => Promise<{ city?: string; state?: string; lat?: number; lng?: number } | null>;
let lookup: Lookup | null = null;
/** Test seam. */
export function setLocationLookup(l: Lookup | null): void {
  lookup = l;
}

export async function locationFor(institution?: string, openAlexId?: string): Promise<{ city?: string; state?: string; lat?: number; lng?: number } | null> {
  if (!institution?.trim()) return null;
  const key = normalizeInstitutionKey(institution);
  const cached = (await InstituteLocationModel.findOne({ key }).lean()) as Doc | null;
  if (cached?.city || cached?.state) return cached;
  let found: Awaited<ReturnType<Lookup>> = null;
  try {
    found = lookup ? await lookup({ openAlexId, name: institution }) : await (await import('../../integrations/openAlexClient.js')).getInstitutionLocation({ openAlexId, name: institution });
  } catch {
    found = null;
  }
  if (found?.city || found?.state) {
    await InstituteLocationModel.updateOne({ key }, { $set: { name: institution, city: found.city, state: found.state, lat: found.lat, lng: found.lng, source: 'openalex' } }, { upsert: true });
  }
  return found;
}

/** A planner corrects where an institute is: kept for everyone from there. */
async function rememberLocation(institution: string | undefined, city?: string, state?: string, source: 'planner' | 'request' = 'planner') {
  if (!institution?.trim() || (!city && !state)) return;
  const key = normalizeInstitutionKey(institution);
  const existing = (await InstituteLocationModel.findOne({ key }).lean()) as Doc | null;
  if (existing && source === 'request' && (existing.city || existing.state)) return;
  await InstituteLocationModel.updateOne({ key }, { $set: { name: institution, city, state, source } }, { upsert: true });
}

// --- Registering interest -----------------------------------------------------------------------------

export interface InterestInput {
  leadId?: string;
  name?: string;
  email?: string;
  phone?: string;
  institution?: string;
  department?: string;
  address?: string;
  city?: string;
  state?: string;
  pincode?: string;
  lat?: number;
  lng?: number;
  interest?: string;
  preferredWeeks?: string;
}

const historyEntry = (action: string, via: Via, by?: Actor, note?: string) => ({ at: new Date(), action, via, by: by?.email, byName: by?.name, note: note?.trim() || undefined });

/**
 * Records that someone wants a visit. Matches them to a lead (by id or email) — someone new becomes a lead
 * to review, tagged visit-interest — and fills in what the lead is missing (never overwrites). One open
 * request per person: asking again updates it.
 */
export async function registerInterest(input: InterestInput, source: 'interest_page' | 'email' | 'website_enquiry' | 'team', via: Via, by?: Actor, note?: string) {
  const email = input.email?.trim().toLowerCase() || undefined;
  let lead = input.leadId ? ((await LeadModel.findById(input.leadId).lean()) as Doc | null) : null;
  if (!lead && email) lead = (await LeadModel.findOne({ 'person.email': { $regex: `^${escapeRegex(email)}$`, $options: 'i' } }).sort({ createdAt: 1 }).lean()) as Doc | null;
  const name = input.name?.trim() || lead?.person?.name;
  if (!name) throw new ApiError(400, 'A name is needed.');
  if (!lead && email) {
    lead = (await LeadModel.create({
      status: 'pending_review',
      source: { type: 'visit_interest', sourceRecordId: email, discoveredAt: new Date() },
      person: { name, normalizedNameKey: normalizeNameKey(name), email, phone: input.phone?.trim() },
      institution: { name: input.institution?.trim(), normalizedNameKey: input.institution ? normalizeInstitutionKey(input.institution) : undefined, department: input.department?.trim(), country: 'IN' },
      research: { topics: [], recentPublications: [], recentGrants: [], instruments: [], summary: input.interest ? `Asked for a visit: ${input.interest.trim()}` : undefined },
      aiScoring: { recommendedProductIds: [] },
      review: {},
      followUpStatusSummary: 'not_started',
      tags: ['visit-interest'],
    })).toObject();
  }

  const institution = input.institution?.trim() || lead?.institution?.name;
  let city = title(input.city) || lead?.location?.city;
  let state = title(input.state) || lead?.location?.state;
  let { lat, lng } = input;
  if (!city || !state) {
    const found = await locationFor(institution, lead?.institution?.openAlexId);
    city ||= found?.city;
    state ||= found?.state;
    lat ??= found?.lat;
    lng ??= found?.lng;
  }
  if (input.city || input.state) await rememberLocation(institution, title(input.city), title(input.state), 'request');

  // Fill what the lead is missing.
  if (lead) {
    const set: Doc = {};
    if (!lead.person?.phone && input.phone) set['person.phone'] = input.phone.trim();
    if (!lead.institution?.name && input.institution) set['institution.name'] = input.institution.trim();
    if (!lead.institution?.department && input.department) set['institution.department'] = input.department.trim();
    for (const [k, v] of Object.entries({ address: input.address, city, state, pincode: input.pincode, lat, lng })) {
      if (v !== undefined && v !== '' && lead.location?.[k] == null) set[`location.${k}`] = v;
    }
    if (Object.keys(set).length) await LeadModel.updateOne({ _id: lead._id }, { $set: set });
  }

  const leadId = lead ? String(lead._id) : undefined;
  const fields: Doc = { leadId, email: email ?? lead?.person?.email, name, phone: input.phone?.trim() || lead?.person?.phone, institution, department: input.department?.trim() || lead?.institution?.department, address: input.address?.trim() || lead?.location?.address, city, state, pincode: input.pincode?.trim() || lead?.location?.pincode, lat, lng, interest: input.interest?.trim(), preferredWeeks: input.preferredWeeks?.trim() };
  for (const k of Object.keys(fields)) if (fields[k] === undefined || fields[k] === '') delete fields[k];

  const who = [...(leadId ? [{ leadId }] : []), ...(fields.email ? [{ email: fields.email }] : [])];
  const open = who.length ? ((await VisitRequestModel.findOne({ $or: who, status: { $in: OPEN_STATUSES } }).lean()) as Doc | null) : null;
  let req: Doc;
  if (open) {
    await VisitRequestModel.updateOne({ _id: open._id }, { $set: fields, $push: { history: historyEntry('Asked again — details updated', via, by, note) } });
    req = (await VisitRequestModel.findById(open._id).lean())!;
  } else {
    req = (await VisitRequestModel.create({ ...fields, source, status: 'waiting', history: [historyEntry(`Asked for a visit (${SOURCE_LABEL[source]})`, via, by, note)] })).toObject();
  }
  if (!open) {
    await logActivity({ type: 'visit_requested', message: `${name}${institution ? `, ${institution}` : ''} wants a visit${city ? ` — ${city}` : ''} (${SOURCE_LABEL[source]}${via === 'phone' ? ', by phone' : ''})`, relatedLeadId: leadId });
  }
  return toDoc(req);
}

export const SOURCE_LABEL: Record<string, string> = { interest_page: 'register-interest page', email: 'email', website_enquiry: 'website enquiry', team: 'added by the team' };

// --- Waiting lists -----------------------------------------------------------------------------------

export interface Pool {
  state: string;
  count: number;
  oldest: Date;
  flagged: string | null;
  cities: Array<{ city: string; count: number; oldest: Date; flagged: string | null; requests: ReturnType<typeof toDoc>[] }>;
}

export async function pools(now = new Date()): Promise<Pool[]> {
  const s = await getVisitSettings();
  const reqs = ((await VisitRequestModel.find({ status: { $in: POOL_STATUSES } }).sort({ createdAt: 1 }).lean()) as Doc[]).map(toDoc);
  const tooOld = (d: Date) => now.getTime() - new Date(d).getTime() > s.maxWaitWeeks * 7 * DAY;
  const byState = new Map<string, Doc[]>();
  for (const r of reqs) byState.set(r.state || 'Location unknown', [...(byState.get(r.state || 'Location unknown') ?? []), r]);
  const out: Pool[] = [];
  for (const [state, list] of byState) {
    const byCity = new Map<string, Doc[]>();
    for (const r of list) byCity.set(r.city || 'City unknown', [...(byCity.get(r.city || 'City unknown') ?? []), r]);
    const cities = [...byCity].map(([city, rs]) => {
      const oldest = rs[0]!.createdAt;
      const flagged = city === 'City unknown' ? null : rs.length >= s.cityThreshold ? `${rs.length} people waiting` : tooOld(oldest) ? `Waiting over ${s.maxWaitWeeks} weeks` : null;
      return { city, count: rs.length, oldest, flagged, requests: rs as ReturnType<typeof toDoc>[] };
    });
    cities.sort((a, b) => b.count - a.count);
    const oldest = list[0]!.createdAt;
    const flagged = state === 'Location unknown' ? null : list.length >= s.stateThreshold ? `${list.length} people waiting` : null;
    out.push({ state, count: list.length, oldest, flagged, cities });
  }
  return out.sort((a, b) => (a.state === 'Location unknown' ? 1 : b.state === 'Location unknown' ? -1 : b.count - a.count));
}

/** Areas ready for a trip — Home alerts and the planners' email. */
export async function readyAreas(now = new Date()): Promise<Array<{ key: string; name: string; reason: string; count: number }>> {
  const out: Array<{ key: string; name: string; reason: string; count: number }> = [];
  for (const p of await pools(now)) {
    if (p.flagged) out.push({ key: `state:${p.state}`, name: p.state, reason: p.flagged, count: p.count });
    for (const c of p.cities) if (c.flagged) out.push({ key: `city:${p.state}:${c.city}`, name: `${c.city}, ${p.state}`, reason: c.flagged, count: c.count });
  }
  return out;
}

async function planners(): Promise<string[]> {
  const admins = ((await AppUserModel.find({ role: 'admin' }, { email: 1 }).lean()) as Array<{ email?: string }>).map((u) => String(u.email ?? '').toLowerCase()).filter((e) => e.includes('@') && !e.endsWith('@localhost'));
  return admins.length ? admins : [sharedMailbox()];
}

/** Emails admins when an area newly becomes ready for a trip (once, until it is no longer ready). */
export async function notifyReadyAreas(now = new Date()): Promise<number> {
  const ready = await readyAreas(now);
  const told = new Set((await getState<string[]>('visitAreasNotified')) ?? []);
  const fresh = ready.filter((r) => !told.has(r.key));
  await setState('visitAreasNotified', ready.map((r) => r.key));
  if (!fresh.length) return 0;
  const html = shell(
    `${fresh.length === 1 ? 'An area is' : `${fresh.length} areas are`} ready for a visit trip`,
    'Enough people are waiting (or someone has waited long enough) to plan a trip.',
    `<ul style="margin:0 0 14px;padding-left:18px">${fresh.map((r) => `<li><strong>${esc(r.name)}</strong> — ${esc(r.reason)}</li>`).join('')}</ul><p>${button(`${env.appUrl}/schedules?view=requests`, 'Plan a trip')}</p>`,
  );
  for (const to of await planners()) await (await senderFor(to)).send({ to, subject: `Ready for a trip: ${fresh.map((r) => r.name).join(', ')}`.slice(0, 160), html, text: fresh.map((r) => `${r.name}: ${r.reason}`).join('\n'), internal: true });
  return fresh.length;
}

// --- Trips ---------------------------------------------------------------------------------------------

async function nameOf(email?: string) {
  if (!email) return undefined;
  const u = (await AppUserModel.findOne({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } }, { name: 1 }).lean()) as { name?: string } | null;
  return u?.name ?? email;
}

export interface TripInput {
  requestIds: string[];
  startDate: Date;
  endDate: Date;
  assignee: string;
  title?: string;
  notes?: string;
}

/** Plans a trip: the chosen people come off the waiting list, the trip goes on the calendar, the executive is told. */
export async function createTrip(input: TripInput, by: Actor) {
  const start = new Date(input.startDate);
  const end = new Date(input.endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) throw new ApiError(400, 'Choose a start date and an end date on or after it.');
  if (end.getTime() - start.getTime() > 14 * DAY) throw new ApiError(400, 'A trip can last at most two weeks.');
  const reqs = (await VisitRequestModel.find({ _id: { $in: input.requestIds }, status: { $in: POOL_STATUSES } }).lean()) as Doc[];
  if (!reqs.length) throw new ApiError(400, 'Pick at least one person who is waiting for a visit.');
  const cities = [...new Set(reqs.map((r) => r.city).filter(Boolean))];
  const states = [...new Set(reqs.map((r) => r.state).filter(Boolean))];
  const assigneeName = await nameOf(input.assignee);
  const trip = await TripModel.create({
    title: input.title?.trim() || `Trip — ${cities.length === 1 ? cities[0] : states.length === 1 ? states[0] : cities.slice(0, 3).join(', ')}`,
    city: cities.length === 1 ? cities[0] : undefined,
    state: states.length === 1 ? states[0] : undefined,
    startDate: start,
    endDate: end,
    assignee: input.assignee.toLowerCase(),
    assigneeName,
    notes: input.notes?.trim(),
    createdBy: by.email,
  });
  const tripId = String(trip._id);
  // The calendar shows the trip across its days (09:00–18:00 IST).
  const istDay = (d: Date, h: number) => new Date(Date.UTC(new Date(d.getTime() + IST).getUTCFullYear(), new Date(d.getTime() + IST).getUTCMonth(), new Date(d.getTime() + IST).getUTCDate(), h) - IST);
  const ev = await ScheduleEventModel.create({ title: trip.title, type: 'visit', start: istDay(start, 9), end: istDay(end, 18), mode: 'in_person', address: [trip.city, trip.state].filter(Boolean).join(', ') || undefined, assignee: trip.assignee, assigneeName, notes: trip.notes, tripId, source: 'app', createdBy: by.email });
  await TripModel.updateOne({ _id: trip._id }, { $set: { eventId: String(ev._id) } });
  await VisitRequestModel.updateMany({ _id: { $in: reqs.map((r) => r._id) } }, { $set: { status: 'planned', tripId, answeredByPhone: false }, $unset: { invitedAt: '', remindedAt: '', respondedAt: '' }, $push: { history: historyEntry(`Added to ${trip.title} (${fmtRange(start, end)}, ${assigneeName})`, 'app', by) } });
  await logActivity({ type: 'trip_planned', message: `${trip.title} planned for ${fmtRange(start, end)} — ${reqs.length} ${reqs.length === 1 ? 'person' : 'people'}, ${assigneeName}`, metadata: { tripId } });
  await notifyExecutive(tripId).catch((e) => console.error('[visits] could not email the executive:', e instanceof Error ? e.message : e));
  return getTrip(tripId);
}

export async function listTrips(q: { assignee?: string; from?: Date; to?: Date } = {}) {
  const filter: Doc = {};
  if (q.assignee) filter.assignee = q.assignee.toLowerCase();
  if (q.from || q.to) filter.endDate = { $gte: q.from ?? new Date(0) };
  if (q.to) filter.startDate = { $lte: q.to };
  const trips = ((await TripModel.find(filter).sort({ startDate: -1 }).limit(200).lean()) as Doc[]).map(toDoc);
  const counts = (await VisitRequestModel.aggregate([{ $match: { tripId: { $in: trips.map((t) => t.id) } } }, { $group: { _id: { t: '$tripId', s: '$status' }, n: { $sum: 1 } } }])) as Array<{ _id: { t: string; s: string }; n: number }>;
  return trips.map((t) => ({ ...t, counts: Object.fromEntries(counts.filter((c) => c._id.t === t.id).map((c) => [c._id.s, c.n])) as Record<string, number> }));
}

export async function getTrip(id: string) {
  if (!/^[a-f\d]{24}$/i.test(id)) throw ApiError.notFound('Trip');
  const t = (await TripModel.findById(id).lean()) as Doc | null;
  if (!t) throw ApiError.notFound('Trip');
  const people = ((await VisitRequestModel.find({ tripId: id }).sort({ institution: 1, name: 1 }).lean()) as Doc[]).map(toDoc);
  return { ...toDoc(t), people } as Doc & { id: string; people: Array<Doc & { id: string }> };
}

const ACTIVE = ['planned', 'invited', 'confirmed'];

export async function cancelTrip(id: string, by: Actor, opts: { emailPeople?: boolean } = {}) {
  const trip = await getTrip(id);
  if (trip.status === 'cancelled' || trip.status === 'done') throw new ApiError(400, 'This trip is already finished.');
  const told = trip.people.filter((p) => (p.status === 'invited' || p.status === 'confirmed') && p.email && !p.answeredByPhone);
  if (opts.emailPeople) for (const p of told) await emailPerson(p, `Change of plan: our visit on ${fmtRange(trip.startDate, trip.endDate)}`, `Dear ${p.name},\n\nWe are sorry — our visit to ${trip.city ?? 'your area'} on ${fmtRange(trip.startDate, trip.endDate)} has had to be cancelled. You stay on our list, and we will write again as soon as a new date is fixed.\n\nTeam Class One Systems`).catch(() => {});
  await VisitRequestModel.updateMany({ tripId: id, status: { $in: ACTIVE } }, { $set: { status: 'waiting' }, $unset: { tripId: '' }, $push: { history: historyEntry(`Trip cancelled (${trip.title}) — back on the waiting list`, 'app', by) } });
  await TripModel.updateOne({ _id: id }, { $set: { status: 'cancelled' } });
  if (trip.eventId) await ScheduleEventModel.updateOne({ _id: trip.eventId }, { $set: { status: 'cancelled' } });
  await logActivity({ type: 'trip_planned', message: `${trip.title} cancelled`, metadata: { tripId: id } });
  return getTrip(id);
}

/** Ends the trip: anyone confirmed or invited but not met goes back to the waiting list as "not met". */
export async function finishTrip(id: string, by: Actor) {
  const trip = await getTrip(id);
  await VisitRequestModel.updateMany({ tripId: id, status: 'planned' }, { $set: { status: 'waiting' }, $unset: { tripId: '' }, $push: { history: historyEntry('Not contacted before the trip ended — back on the waiting list', 'app', by) } });
  await VisitRequestModel.updateMany({ tripId: id, status: { $in: ['invited', 'confirmed'] } }, { $set: { status: 'not_met' }, $push: { history: historyEntry('Trip ended without meeting them', 'app', by) } });
  await TripModel.updateOne({ _id: id }, { $set: { status: 'done' } });
  if (trip.eventId) await ScheduleEventModel.updateOne({ _id: trip.eventId }, { $set: { status: 'done' } });
  return getTrip(id);
}

/** Adds more waiting people to a planned trip, or takes one off it (back to the waiting list). */
export async function addToTrip(id: string, requestIds: string[], by: Actor) {
  const trip = await getTrip(id);
  if (!['planned', 'invited', 'in_progress'].includes(trip.status)) throw new ApiError(400, 'This trip is finished.');
  await VisitRequestModel.updateMany({ _id: { $in: requestIds }, status: { $in: POOL_STATUSES } }, { $set: { status: 'planned', tripId: id, answeredByPhone: false }, $unset: { invitedAt: '', remindedAt: '', respondedAt: '' }, $push: { history: historyEntry(`Added to ${trip.title}`, 'app', by) } });
  return getTrip(id);
}

// --- Emails ---------------------------------------------------------------------------------------------

const secret = () => env.ACTION_LINK_SECRET ?? env.INTERNAL_API_TOKEN ?? '';
const sign = (s: string) => createHmac('sha256', secret()).update(s).digest().subarray(0, 16).toString('base64url');

/** A link token for one person's answer to one trip — valid until the trip's last day has passed. */
export function replyToken(requestId: string, tripId: string, until: Date): string {
  const p = Buffer.from(JSON.stringify({ r: requestId, t: tripId, e: until.getTime() + DAY })).toString('base64url');
  return `${p}.${sign(p)}`;
}
export function readReplyToken(token: string): { requestId: string; tripId: string } | { error: string } {
  const [p, s] = token.split('.');
  if (!p || !s || !secret()) return { error: 'This link is not valid.' };
  const a = Buffer.from(s);
  const b = Buffer.from(sign(p));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { error: 'This link is not valid.' };
  const d = JSON.parse(Buffer.from(p, 'base64url').toString()) as { r: string; t: string; e: number };
  if (Date.now() > d.e) return { error: 'This visit has already taken place.' };
  return { requestId: d.r, tripId: d.t };
}

/** Customer email from the sales mailbox, on its own conversation (so replies land in Conversations). */
async function emailPerson(p: Doc, subject: string, body: string, html?: string) {
  if (!p.email) return;
  const thread = await repositories.threads.create({ leadId: p.leadId, contactEmail: p.email, contactName: p.name, leadEmailSnapshot: p.email, subjectLine: subject, status: 'open', provider: 'gmail', messages: [], followUp: { attemptsSent: 0, maxAttempts: 0, replyDetected: false } });
  await sendOnNewThread(thread, { to: p.email, subject, body, html, type: 'manual', draftedBy: 'human', sentBy: 'visit-planner', noFollowUp: true });
}

function inviteHtml(p: Doc, trip: Doc, reminder: boolean) {
  const link = (a: 'yes' | 'no') => `${env.appUrl}/visit/reply?t=${encodeURIComponent(replyToken(p.id, trip.id, new Date(trip.endDate)))}&a=${a}`;
  const btn = (href: string, label: string, primary: boolean) => `<a href="${esc(href)}" style="display:inline-block;padding:11px 20px;margin:0 8px 8px 0;border-radius:8px;text-decoration:none;font-weight:600;${primary ? 'background:#16265C;color:#fff' : 'background:#eef1f8;color:#16265C'}">${esc(label)}</a>`;
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;color:#1a2033;max-width:600px;line-height:1.55">
<p>Dear ${esc(p.name)},</p>
<p>${reminder ? 'A quick reminder: ' : 'Thank you for your interest in a visit. '}Our representative${trip.assigneeName ? `, ${esc(trip.assigneeName)},` : ''} will be in <strong>${esc(trip.city ?? trip.state ?? 'your area')}</strong> on <strong>${esc(fmtRange(trip.startDate, trip.endDate))}</strong> to meet the researchers who asked to see our instruments${p.institution ? `, including you at ${esc(p.institution)}` : ''}.</p>
<p>Can you meet that day? We will call you to fix a convenient time.</p>
<p>${btn(link('yes'), 'Yes, I can meet', true)}${btn(link('no'), "I can't make it", false)}</p>
<p style="color:#6b7280;font-size:13px">If the date doesn't suit you, choose “I can't make it” — you stay on our list for the next visit. You can also simply reply to this email or call us.</p>
<p>Team Class One Systems</p></div>`;
}

/** Emails everyone on the trip who has not been told yet (or reminds those who have not answered). Skips anyone already answered by phone. */
export async function inviteTrip(id: string, by: Actor, opts: { reminder?: boolean } = {}) {
  const trip = await getTrip(id);
  if (!['planned', 'invited', 'in_progress'].includes(trip.status)) throw new ApiError(400, 'This trip is finished.');
  const targets = trip.people.filter((p) => !p.answeredByPhone && p.email && (opts.reminder ? p.status === 'invited' : p.status === 'planned'));
  let sent = 0;
  for (const p of targets) {
    const subject = `${opts.reminder ? 'Reminder: ' : ''}Our visit to ${trip.city ?? trip.state ?? 'your area'} on ${fmtRange(trip.startDate, trip.endDate)}`;
    const text = `Dear ${p.name},\n\nOur representative will be in ${trip.city ?? trip.state ?? 'your area'} on ${fmtRange(trip.startDate, trip.endDate)}. Can you meet that day? Reply yes or no, or use the buttons in this email.\n\nTeam Class One Systems`;
    try {
      await emailPerson(p, subject, text, inviteHtml(p, trip, Boolean(opts.reminder)));
      await VisitRequestModel.updateOne({ _id: p.id }, { $set: opts.reminder ? { remindedAt: new Date() } : { status: 'invited', invitedAt: new Date() }, $push: { history: historyEntry(opts.reminder ? 'Reminder emailed' : `Emailed the date (${fmtRange(trip.startDate, trip.endDate)})`, 'email', by) } });
      sent += 1;
    } catch (error) {
      console.error(`[visits] could not email ${p.email}:`, error instanceof Error ? error.message : error);
    }
  }
  if (!opts.reminder && trip.status === 'planned') await TripModel.updateOne({ _id: id }, { $set: { status: 'invited' } });
  return { sent, skipped: trip.people.length - sent };
}

/** The executive's trip email: everyone on it, with institutes, addresses and phone numbers, plus a calendar file. */
export async function notifyExecutive(id: string) {
  const trip = await getTrip(id);
  if (!trip.assignee) return;
  const rows = trip.people
    .map((p) => `<tr><td style="padding:6px 10px 6px 0;vertical-align:top"><strong>${esc(p.name)}</strong><br><span style="color:#6b7280">${esc([p.department, p.institution].filter(Boolean).join(', '))}</span></td><td style="padding:6px 10px 6px 0;vertical-align:top">${esc([p.address, p.city, p.pincode].filter(Boolean).join(', '))}${p.address || p.city ? ` · <a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent([p.address, p.institution, p.city, p.state].filter(Boolean).join(', '))}">Map</a>` : ''}</td><td style="padding:6px 0;vertical-align:top">${esc(p.phone ?? '')}</td></tr>`)
    .join('');
  const html = shell(`Trip assigned to you: ${trip.title}`, `${fmtRange(trip.startDate, trip.endDate)} · ${trip.people.length} ${trip.people.length === 1 ? 'person' : 'people'}. Who has confirmed is on the trip page; on the day, check in and out for each person from My visits.`, `<table style="border-collapse:collapse;font-size:13px;margin:0 0 14px">${rows}</table>${trip.notes ? `<p><strong>Notes:</strong> ${esc(trip.notes)}</p>` : ''}<p>${button(`${env.appUrl}/schedules?view=mine`, 'Open My visits')}</p>`);
  const { eventIcs } = await import('../schedules/scheduleService.js');
  const ev = trip.eventId ? ((await ScheduleEventModel.findById(trip.eventId).lean()) as Doc | null) : null;
  await (await senderFor(trip.assignee)).send({ to: trip.assignee, subject: `Trip: ${trip.title} · ${fmtRange(trip.startDate, trip.endDate)}`, html, text: `${trip.title}, ${fmtRange(trip.startDate, trip.endDate)}: ${trip.people.map((p) => p.name).join(', ')}`, internal: true, attachments: ev ? [{ filename: 'trip.ics', content: Buffer.from(eventIcs(toDoc(ev) as never)), contentType: 'text/calendar; charset=utf-8' }] : undefined });
}

// --- Answers and changes (customer on the web, or the team after a call) ------------------------------------

export type RequestAction = 'confirm' | 'decline' | 'withdraw' | 'reopen' | 'preferred_weeks' | 'edit' | 'met' | 'not_met' | 'remove_from_trip';

const STATUS_AFTER: Partial<Record<RequestAction, RequestStatus>> = { confirm: 'confirmed', decline: 'declined', withdraw: 'withdrawn', reopen: 'waiting', met: 'met', not_met: 'not_met' };
const ACTION_TEXT: Record<RequestAction, string> = {
  confirm: 'Confirmed they can meet',
  decline: "Can't make this trip — back on the waiting list",
  withdraw: 'No longer wants a visit',
  reopen: 'Wants a visit again',
  preferred_weeks: 'Preferred weeks changed',
  edit: 'Details corrected',
  met: 'Met',
  not_met: 'Not met — back on the waiting list',
  remove_from_trip: 'Taken off the trip — back on the waiting list',
};

export interface ActionInput {
  via: Via;
  note?: string;
  /** After a phone confirmation: also send a short written confirmation of the date. */
  sendEmail?: boolean;
  preferredWeeks?: string;
  details?: Partial<InterestInput>;
}

export async function getRequest(id: string) {
  if (!/^[a-f\d]{24}$/i.test(id)) throw ApiError.notFound('Visit request');
  const r = (await VisitRequestModel.findById(id).lean()) as Doc | null;
  if (!r) throw ApiError.notFound('Visit request');
  return toDoc(r);
}

export async function recordAction(id: string, action: RequestAction, input: ActionInput, by?: Actor) {
  const r = await getRequest(id);
  const trip = r.tripId ? ((await TripModel.findById(r.tripId).lean()) as Doc | null) : null;
  const set: Doc = {};
  const unset: Doc = {};
  if ((action === 'confirm' || action === 'decline') && !trip) throw new ApiError(400, 'They are not on a trip yet — plan a trip first.');
  if ((action === 'confirm' || action === 'decline') && !['planned', 'invited', 'confirmed', 'declined'].includes(r.status)) throw new ApiError(400, 'This answer no longer applies.');
  if (action === 'reopen' && r.status !== 'withdrawn' && r.status !== 'met') throw new ApiError(400, 'They are already waiting.');
  if (STATUS_AFTER[action]) set.status = STATUS_AFTER[action];
  if (action === 'confirm' || action === 'decline') {
    set.respondedAt = new Date();
    set.answeredByPhone = input.via === 'phone';
  }
  if (action === 'preferred_weeks') {
    set.preferredWeeks = input.preferredWeeks?.trim();
    if (r.tripId && ['planned', 'invited'].includes(r.status)) set.status = 'declined';
  }
  if (action === 'remove_from_trip' || action === 'withdraw' || action === 'reopen') {
    unset.tripId = '';
    if (action === 'remove_from_trip') set.status = 'waiting';
  }
  if (action === 'met' || action === 'not_met') {
    if (input.note?.trim()) set.outcome = input.note.trim();
  }
  if (action === 'edit' && input.details) {
    const d = input.details;
    for (const k of ['name', 'email', 'phone', 'institution', 'department', 'address', 'pincode', 'interest', 'preferredWeeks'] as const) if (d[k] !== undefined) set[k] = typeof d[k] === 'string' ? (d[k] as string).trim() : d[k];
    if (d.city !== undefined) set.city = title(d.city);
    if (d.state !== undefined) set.state = title(d.state);
    if (d.city !== undefined || d.state !== undefined) await rememberLocation(set.institution ?? r.institution, set.city ?? r.city, set.state ?? r.state, 'planner');
  }
  const hist = historyEntry(ACTION_TEXT[action] + (action === 'preferred_weeks' && input.preferredWeeks ? `: ${input.preferredWeeks.trim()}` : ''), input.via, by, input.note);
  await VisitRequestModel.updateOne({ _id: id }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}), $push: { history: hist } });
  if (trip && (action === 'met' || action === 'not_met') && trip.status !== 'in_progress' && trip.status !== 'done') await TripModel.updateOne({ _id: trip._id }, { $set: { status: 'in_progress' } });

  if (action === 'confirm' && input.via === 'phone' && input.sendEmail && r.email && trip) {
    await emailPerson(r, `Confirmed: our visit on ${fmtRange(trip.startDate, trip.endDate)}`, `Dear ${r.name},\n\nThank you for confirming on the phone. Our representative will meet you in ${trip.city ?? 'your city'} on ${fmtRange(trip.startDate, trip.endDate)}; they will call you to fix the time.\n\nTeam Class One Systems`).catch((e) => console.error('[visits] confirmation email failed:', e instanceof Error ? e.message : e));
  }
  await logActivity({ type: 'visit_updated_request', message: `${r.name}: ${hist.action.toLowerCase()}${input.via === 'phone' ? ' (by phone)' : input.via === 'web' ? ' (online)' : ''}${input.note ? ` — ${input.note.trim()}` : ''}`, relatedLeadId: r.leadId, metadata: { requestId: id, via: input.via } });
  return getRequest(id);
}

/** The customer's own answer, from the email's buttons. */
export async function respondByToken(token: string, answer: 'yes' | 'no', note?: string) {
  const t = readReplyToken(token);
  if ('error' in t) throw new ApiError(400, t.error);
  const r = await getRequest(t.requestId);
  if (r.tripId !== t.tripId) throw new ApiError(400, 'This visit has changed — we will write to you with the new date.');
  return recordAction(t.requestId, answer === 'yes' ? 'confirm' : 'decline', { via: 'web', note });
}

export async function replyPageInfo(token: string) {
  const t = readReplyToken(token);
  if ('error' in t) throw new ApiError(400, t.error);
  const r = await getRequest(t.requestId);
  const trip = (await TripModel.findById(t.tripId).lean()) as Doc | null;
  if (!trip || r.tripId !== t.tripId) throw new ApiError(400, 'This visit has changed — we will write to you with the new date.');
  return { name: r.name, institution: r.institution, city: trip.city ?? trip.state, dates: fmtRange(trip.startDate, trip.endDate), status: r.status };
}

// --- Trip day ----------------------------------------------------------------------------------------------

export async function fieldStepForPerson(id: string, step: 'check_in' | 'check_out', by: { email: string; name?: string; role: string }, point: { lat?: number; lng?: number; accuracy?: number; note?: string }) {
  const r = await getRequest(id);
  const trip = r.tripId ? ((await TripModel.findById(r.tripId).lean()) as Doc | null) : null;
  if (!trip) throw new ApiError(400, 'They are not on a trip.');
  if (trip.assignee !== by.email.toLowerCase() && by.role !== 'admin') throw new ApiError(403, `This trip is assigned to ${trip.assigneeName ?? trip.assignee}.`);
  const at = { at: new Date(), lat: point.lat, lng: point.lng, accuracy: point.accuracy };
  const actor = { email: by.email, name: by.name };
  if (step === 'check_in') {
    await VisitRequestModel.updateOne({ _id: id }, { $set: { checkIn: at }, $push: { history: historyEntry('Checked in', 'app', actor) } });
    if (trip.status !== 'in_progress') await TripModel.updateOne({ _id: trip._id }, { $set: { status: 'in_progress' } });
    await logActivity({ type: 'visit_checked_in', message: `${trip.assigneeName ?? by.email} checked in with ${r.name}${r.institution ? `, ${r.institution}` : ''}${point.lat != null ? ` (https://www.google.com/maps?q=${point.lat},${point.lng})` : ''}`, relatedLeadId: r.leadId, metadata: { requestId: id, tripId: trip._id } });
    return getRequest(id);
  }
  await VisitRequestModel.updateOne({ _id: id }, { $set: { checkOut: at } });
  return recordAction(id, 'met', { via: 'app', note: point.note }, actor);
}

/** The trips an executive has on the given days (My visits, Field today). */
export async function tripsFor(assignee: string | undefined, from: Date, to: Date) {
  const trips = ((await TripModel.find({ ...(assignee ? { assignee: assignee.toLowerCase() } : {}), status: { $ne: 'cancelled' }, startDate: { $lte: to }, endDate: { $gte: from } }).lean()) as Doc[]).map(toDoc);
  return Promise.all(trips.map((t) => getTrip(t.id)));
}

// --- Lead side ---------------------------------------------------------------------------------------------

export async function requestsForLead(leadId: string) {
  return ((await VisitRequestModel.find({ leadId }).sort({ createdAt: -1 }).lean()) as Doc[]).map(toDoc);
}

export async function listRequests(q: { status?: string; search?: string } = {}) {
  const filter: Doc = {};
  if (q.status === 'open') filter.status = { $in: OPEN_STATUSES };
  else if (q.status) filter.status = q.status;
  if (q.search?.trim()) {
    const rx = { $regex: escapeRegex(q.search.trim()), $options: 'i' };
    filter.$or = [{ name: rx }, { email: rx }, { institution: rx }, { city: rx }, { state: rx }];
  }
  return ((await VisitRequestModel.find(filter).sort({ createdAt: -1 }).limit(500).lean()) as Doc[]).map(toDoc);
}

/** A phone call (or any conversation) noted against a lead. */
export async function logCall(leadId: string, note: string, by: Actor) {
  const lead = (await LeadModel.findById(leadId, { person: 1 }).lean()) as Doc | null;
  if (!lead) throw ApiError.notFound('Lead');
  if (!note.trim()) throw new ApiError(400, 'Write what was said.');
  await logActivity({ type: 'call_logged', message: `Phone call with ${lead.person?.name}: ${note.trim()}`, relatedLeadId: leadId, metadata: { by: by.email } });
}

/** Numbers for Home and the weekly summary. */
export async function visitStats(from: Date, to = new Date()) {
  const [waiting, tripsInRange, met, newRequests] = await Promise.all([
    VisitRequestModel.countDocuments({ status: { $in: POOL_STATUSES } }),
    TripModel.countDocuments({ status: { $ne: 'cancelled' }, startDate: { $gte: from, $lte: to } }),
    VisitRequestModel.countDocuments({ status: 'met', updatedAt: { $gte: from, $lte: to } }),
    VisitRequestModel.countDocuments({ createdAt: { $gte: from, $lte: to } }),
  ]);
  return { waiting, trips: tripsInRange, met, newRequests };
}

// --- Ticker --------------------------------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null;
export function startVisitJobs(): void {
  const tick = () => void notifyReadyAreas().then((n) => n && console.log(`[visits] ${n} area(s) ready for a trip — planners emailed`)).catch((e) => console.error('[visits] ready-area check failed:', e instanceof Error ? e.message : e));
  timer = setInterval(tick, 60 * 60_000);
  setTimeout(tick, 4 * 60_000);
}
export function stopVisitJobs(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

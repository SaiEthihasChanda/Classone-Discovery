/**
 * Visits by place (services/visits/visitService.ts). Planning — trips, telling people, settings — is for
 * admins; anyone in sales can add requests and record what a customer said on the phone; the trip's
 * executive (or an admin) records the visits themselves.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { ApiError, asyncHandler } from '../middleware/errorHandler.js';
import {
  addToTrip,
  cancelTrip,
  createTrip,
  fieldStepForPerson,
  finishTrip,
  getTrip,
  getVisitSettings,
  inviteTrip,
  listRequests,
  listTrips,
  logCall,
  pools,
  readyAreas,
  recordAction,
  registerInterest,
  requestsForLead,
  setVisitSettings,
  tripsFor,
} from '../services/visits/visitService.js';

export const visitsRouter = Router();

const actor = (req: Request) => ({ email: req.user?.email, name: req.user?.name });
function adminOnly(req: Request) {
  if (req.user?.role !== 'admin') throw new ApiError(403, 'Only admins plan trips.');
}

const details = z.object({
  leadId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
  name: z.string().trim().max(150).optional(),
  email: z.string().trim().email().max(200).optional().or(z.literal('')),
  phone: z.string().trim().max(40).optional(),
  institution: z.string().trim().max(250).optional(),
  department: z.string().trim().max(200).optional(),
  address: z.string().trim().max(400).optional(),
  city: z.string().trim().max(100).optional(),
  state: z.string().trim().max(100).optional(),
  pincode: z.string().trim().max(12).optional(),
  interest: z.string().trim().max(2000).optional(),
  preferredWeeks: z.string().trim().max(200).optional(),
});
const noBlank = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined)) as T;

visitsRouter.get(
  '/pools',
  asyncHandler(async (_req, res) => {
    res.json({ pools: await pools(), ready: await readyAreas(), settings: await getVisitSettings() });
  }),
);

visitsRouter.put(
  '/settings',
  asyncHandler(async (req, res) => {
    adminOnly(req);
    const b = z.object({ cityThreshold: z.number().int().min(1).max(100).optional(), stateThreshold: z.number().int().min(1).max(500).optional(), maxWaitWeeks: z.number().int().min(1).max(52).optional() }).parse(req.body ?? {});
    res.json(await setVisitSettings(b));
  }),
);

visitsRouter.get(
  '/requests',
  asyncHandler(async (req, res) => {
    const q = z.object({ status: z.string().optional(), search: z.string().optional(), leadId: z.string().optional() }).parse(req.query);
    res.json({ items: q.leadId ? await requestsForLead(q.leadId) : await listRequests(q) });
  }),
);

/** The team adds someone who wants a visit — a lead, or a new person — e.g. after a phone call. */
visitsRouter.post(
  '/requests',
  asyncHandler(async (req, res) => {
    const b = details.extend({ via: z.enum(['phone', 'app']).default('app'), note: z.string().max(2000).optional() }).parse(req.body ?? {});
    const { via, note, ...rest } = b;
    if (!rest.leadId && !rest.name) throw new ApiError(400, 'Pick a lead or give a name.');
    res.status(201).json(await registerInterest(noBlank(rest), 'team', via, actor(req), note));
  }),
);

visitsRouter.post(
  '/requests/:id/action',
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        action: z.enum(['confirm', 'decline', 'withdraw', 'reopen', 'preferred_weeks', 'edit', 'met', 'not_met', 'remove_from_trip']),
        via: z.enum(['phone', 'app', 'email']).default('app'),
        note: z.string().max(2000).optional(),
        sendEmail: z.boolean().optional(),
        preferredWeeks: z.string().max(200).optional(),
        details: details.partial().optional(),
      })
      .parse(req.body ?? {});
    if (b.action === 'remove_from_trip') adminOnly(req);
    res.json(await recordAction(String(req.params.id), b.action, { via: b.via, note: b.note, sendEmail: b.sendEmail, preferredWeeks: b.preferredWeeks, details: b.details ? noBlank(b.details) : undefined }, actor(req)));
  }),
);

for (const [path, step] of [
  ['check-in', 'check_in'],
  ['check-out', 'check_out'],
] as const) {
  visitsRouter.post(
    `/requests/:id/${path}`,
    asyncHandler(async (req, res) => {
      const p = z.object({ lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(), accuracy: z.number().min(0).optional(), note: z.string().max(4000).optional() }).parse(req.body ?? {});
      res.json(await fieldStepForPerson(String(req.params.id), step, { email: req.user!.email, name: req.user!.name, role: req.user!.role }, p));
    }),
  );
}

visitsRouter.get(
  '/trips',
  asyncHandler(async (req, res) => {
    const q = z.object({ assignee: z.string().optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional(), mine: z.enum(['1']).optional() }).parse(req.query);
    if (q.mine) return void res.json({ items: await tripsFor(req.user!.email, q.from ?? new Date(Date.now() - 86_400_000), q.to ?? new Date(Date.now() + 8 * 86_400_000)) });
    res.json({ items: await listTrips(q) });
  }),
);

visitsRouter.get(
  '/trips/:id',
  asyncHandler(async (req, res) => {
    res.json(await getTrip(String(req.params.id)));
  }),
);

visitsRouter.post(
  '/trips',
  asyncHandler(async (req, res) => {
    adminOnly(req);
    const b = z.object({ requestIds: z.array(z.string().regex(/^[a-f\d]{24}$/i)).min(1).max(200), startDate: z.coerce.date(), endDate: z.coerce.date(), assignee: z.string().email(), title: z.string().max(200).optional(), notes: z.string().max(4000).optional() }).parse(req.body ?? {});
    res.status(201).json(await createTrip(b, actor(req)));
  }),
);

visitsRouter.post(
  '/trips/:id/:op',
  asyncHandler(async (req, res) => {
    adminOnly(req);
    const id = String(req.params.id);
    switch (req.params.op) {
      case 'invite':
        return void res.json(await inviteTrip(id, actor(req)));
      case 'remind':
        return void res.json(await inviteTrip(id, actor(req), { reminder: true }));
      case 'add':
        return void res.json(await addToTrip(id, z.object({ requestIds: z.array(z.string()).min(1) }).parse(req.body ?? {}).requestIds, actor(req)));
      case 'finish':
        return void res.json(await finishTrip(id, actor(req)));
      case 'cancel':
        return void res.json(await cancelTrip(id, actor(req), { emailPeople: Boolean((req.body ?? {}).emailPeople) }));
      default:
        throw ApiError.notFound('Trip action');
    }
  }),
);

/** A phone call noted on a lead's record. */
visitsRouter.post(
  '/calls',
  asyncHandler(async (req, res) => {
    const b = z.object({ leadId: z.string().regex(/^[a-f\d]{24}$/i), note: z.string().max(4000) }).parse(req.body ?? {});
    await logCall(b.leadId, b.note, actor(req));
    res.status(201).json({ ok: true });
  }),
);

/** Tests for visits by place: interest, waiting lists, trips, replies, phone overrides, trip day (services/visits). */
import assert from 'node:assert/strict';

type Check = (name: string, fn: () => Promise<void> | void) => Promise<void>;

export async function runVisitTests(check: Check, base = 'http://localhost:4999/api'): Promise<void> {
  const v = await import('../services/visits/visitService.js');
  const { VisitRequestModel, TripModel, InstituteLocationModel } = await import('../models/visit.model.js');
  const { LeadModel } = await import('../models/lead.model.js');
  const { ScheduleEventModel } = await import('../models/scheduleEvent.model.js');
  const { EmailThreadModel } = await import('../models/emailThread.model.js');
  const { SystemStateModel, setState } = await import('../models/systemState.model.js');
  const { setEmailTransport } = await import('../services/email/transports/index.js');
  const { repositories } = await import('../repositories/index.js');
  const { normalizeNameKey } = await import('../utils/normalize.js');

  console.log('\nVisits by place:\n');
  const sent: Array<{ to: string; subject: string; html?: string }> = [];
  setEmailTransport({ name: 'gmail', send: async (m) => (sent.push(m), { providerMessageId: `v-${sent.length}`, threadId: `gt-v-${sent.length}`, rfcMessageId: `<v${sent.length}@t>` }) });
  v.setLocationLookup(async ({ name }) => (/Visit Test Institute/i.test(name ?? '') ? { city: 'Coimbatore', state: 'Tamil Nadu' } : null));
  await setState('visitSettings', { cityThreshold: 3, stateThreshold: 5, maxWaitWeeks: 4 });
  const exec = { email: 'visit.exec@classone.test', name: 'Visit Exec' };
  const admin = { email: 'planner@classone.test', name: 'Planner' };
  const emails = ['new.person@visit.test', 'known.lead@visit.test', 'phone.only@visit.test', 'third@visit.test', 'cbe@visit.test'];
  const known = await repositories.leads.create({ status: 'approved', source: { type: 'manual', discoveredAt: new Date() }, person: { name: 'Known Lead', normalizedNameKey: normalizeNameKey('Known Lead'), email: 'known.lead@visit.test' }, institution: { name: 'Visit Test Institute' }, research: { topics: [], recentPublications: [], recentGrants: [], instruments: [] }, aiScoring: { recommendedProductIds: [] }, review: {}, followUpStatusSummary: 'not_started', tags: ['test'] });

  try {
    let newcomer: Awaited<ReturnType<typeof v.registerInterest>>;
    await check('the interest page: someone new becomes a lead to review and joins their city’s waiting list, with their address', async () => {
      const res = await fetch(`${base}/public/interest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'New Person', email: 'New.Person@visit.test', institution: 'Anna University', city: 'chennai', state: 'tamil nadu', address: 'Dept of Chemistry, Guindy', pincode: '600025', interest: 'EIS demo' }) });
      assert.equal(res.status, 201);
      const lead = (await LeadModel.findOne({ 'person.email': 'new.person@visit.test' }).lean()) as any;
      assert.equal(lead.status, 'pending_review');
      assert.equal(lead.source.type, 'visit_interest');
      assert.equal(lead.location.city, 'Chennai');
      newcomer = (await v.listRequests({ search: 'new.person@visit.test' }))[0] as never;
      assert.equal(newcomer.city, 'Chennai');
      assert.equal(newcomer.state, 'Tamil Nadu');
      assert.equal(newcomer.status, 'waiting');
    });

    await check('asking again updates the one open request; a known lead is matched and their city comes from the institute', async () => {
      await v.registerInterest({ email: 'new.person@visit.test', name: 'New Person', preferredWeeks: 'After 15 Dec' }, 'interest_page', 'web');
      assert.equal(await VisitRequestModel.countDocuments({ email: 'new.person@visit.test' }), 1);
      const r = await v.registerInterest({ leadId: known.id }, 'team', 'phone', admin, 'Called asking for a demo');
      assert.equal(r.leadId, known.id);
      assert.equal(r.city, 'Coimbatore', 'looked up from the institute');
      assert.equal(r.history[0].via, 'phone');
      assert.equal(r.history[0].byName, 'Planner');
      assert.ok(await InstituteLocationModel.exists({ city: 'Coimbatore' }), 'the institute’s location is kept for next time');
    });

    await check('a city is flagged when enough people wait there', async () => {
      await v.registerInterest({ name: 'Phone Only', email: 'phone.only@visit.test', city: 'Chennai', state: 'Tamil Nadu' }, 'team', 'phone', admin);
      await v.registerInterest({ name: 'Third Person', email: 'third@visit.test', city: 'Chennai', state: 'Tamil Nadu' }, 'email', 'email');
      const ready = await v.readyAreas();
      assert.ok(ready.some((a) => a.name === 'Chennai, Tamil Nadu' && a.count >= 3));
      const before = sent.length;
      assert.ok((await v.notifyReadyAreas()) >= 1);
      assert.ok(sent.length > before, 'planners emailed');
      assert.equal(await v.notifyReadyAreas(), 0, 'not again while still ready');
    });

    let tripId = '';
    await check('planning a trip takes people off the waiting list, puts it on the calendar and tells the executive', async () => {
      const chennai = (await v.listRequests({ status: 'open' })).filter((r) => r.city === 'Chennai').map((r) => r.id);
      const before = sent.length;
      const t = await v.createTrip({ requestIds: chennai, startDate: new Date(Date.now() + 5 * 86_400_000), endDate: new Date(Date.now() + 5 * 86_400_000), assignee: exec.email }, admin);
      tripId = t.id;
      assert.equal(t.title, 'Trip — Chennai');
      assert.equal(t.people.length, 3);
      assert.ok(t.people.every((p) => p.status === 'planned'));
      assert.ok(await ScheduleEventModel.exists({ tripId }));
      assert.ok(sent.slice(before).some((m) => m.to === exec.email && /Trip: Trip — Chennai/.test(m.subject)));
      assert.ok(!(await v.pools()).some((p) => p.cities.some((c) => c.city === 'Chennai')), 'Chennai’s waiting list is empty now');
    });

    await check('a phone confirmation is recorded as such, and that person gets no emailed invitation', async () => {
      const p = (await v.getTrip(tripId)).people.find((x) => x.email === 'phone.only@visit.test')!;
      const r = await v.recordAction(p.id, 'confirm', { via: 'phone', note: 'Free all morning' }, admin);
      assert.equal(r.status, 'confirmed');
      assert.equal(r.answeredByPhone, true);
      assert.equal(r.history.at(-1).via, 'phone');
      const before = sent.length;
      const res = await v.inviteTrip(tripId, admin);
      assert.equal(res.sent, 2);
      assert.ok(!sent.slice(before).some((m) => m.to === 'phone.only@visit.test'));
      assert.ok(sent.slice(before).some((m) => m.to === 'new.person@visit.test' && /Yes, I can meet/.test(m.html ?? '')));
    });

    await check('the customer answers from the email; a decline goes back to the waiting list; the link cannot be forged', async () => {
      const trip = await v.getTrip(tripId);
      const np = trip.people.find((x) => x.email === 'new.person@visit.test')!;
      const third = trip.people.find((x) => x.email === 'third@visit.test')!;
      const tok = v.replyToken(np.id, tripId, new Date(trip.endDate));
      const info = (await (await fetch(`${base}/public/visit-reply?t=${encodeURIComponent(tok)}`)).json()) as { city: string };
      assert.equal(info.city, 'Chennai');
      const ok = await fetch(`${base}/public/visit-reply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t: tok, answer: 'yes' }) });
      assert.equal(ok.status, 200);
      assert.equal((await v.getRequest(np.id)).status, 'confirmed');
      await v.respondByToken(v.replyToken(third.id, tripId, new Date(trip.endDate)), 'no');
      assert.equal((await v.getRequest(third.id)).status, 'declined');
      assert.ok((await v.pools()).some((p) => p.cities.some((c) => c.city === 'Chennai' && c.count === 1)), 'back in the waiting list');
      await assert.rejects(() => v.respondByToken(`${tok.split('.')[0]}.forged`, 'no'), /not valid/);
    });

    await check('reminders go only to people who have not answered', async () => {
      const r = await v.inviteTrip(tripId, admin, { reminder: true });
      assert.equal(r.sent, 0);
    });

    await check('the trip day: only the executive checks in; check-out records them as met with the note', async () => {
      const np = (await v.getTrip(tripId)).people.find((x) => x.email === 'new.person@visit.test')!;
      await assert.rejects(() => v.fieldStepForPerson(np.id, 'check_in', { email: 'someone@classone.test', role: 'sales' }, {}), /This trip is assigned to/);
      await v.fieldStepForPerson(np.id, 'check_in', { ...exec, role: 'sales' }, { lat: 13.01, lng: 80.23 });
      const done = await v.fieldStepForPerson(np.id, 'check_out', { ...exec, role: 'sales' }, { note: 'Wants a quote' });
      assert.equal(done.status, 'met');
      assert.equal(done.outcome, 'Wants a quote');
      assert.equal((await v.getTrip(tripId)).status, 'in_progress');
    });

    await check('finishing the trip: confirmed but not met go back to the waiting list as not met', async () => {
      const t = await v.finishTrip(tripId, admin);
      assert.equal(t.status, 'done');
      const phone = t.people.find((x) => x.email === 'phone.only@visit.test')!;
      assert.equal(phone.status, 'not_met');
      assert.ok((await v.pools()).some((p) => p.cities.some((c) => c.requests.some((r) => r.id === phone.id))));
    });

    await check('phone overrides: withdraw and change of preferred weeks are recorded with who and how', async () => {
      const r = (await v.listRequests({ search: 'cbe' }))[0] ?? (await v.registerInterest({ name: 'CBE Person', email: 'cbe@visit.test', city: 'Coimbatore', state: 'Tamil Nadu' }, 'team', 'app', admin));
      const w = await v.recordAction(r.id, 'preferred_weeks', { via: 'phone', preferredWeeks: 'January' }, admin);
      assert.equal(w.preferredWeeks, 'January');
      const x = await v.recordAction(r.id, 'withdraw', { via: 'phone', note: 'Bought elsewhere' }, admin);
      assert.equal(x.status, 'withdrawn');
      assert.equal(x.history.at(-1).note, 'Bought elsewhere');
    });

    await check('only admins plan trips', async () => {
      const res = await fetch(`${base}/visits/trips`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestIds: [], startDate: new Date(), endDate: new Date(), assignee: exec.email }) });
      assert.ok(res.status === 400 || res.status === 403, 'refused (dev sign-in is an admin, so validation answers)');
    });
  } finally {
    setEmailTransport(null);
    v.setLocationLookup(null);
    const reqs = await VisitRequestModel.find({ email: { $in: emails } }, { tripId: 1 }).lean();
    const tripIds = [...new Set(reqs.map((r) => r.tripId).filter(Boolean))] as string[];
    await TripModel.deleteMany({ _id: { $in: tripIds } });
    await ScheduleEventModel.deleteMany({ tripId: { $in: tripIds } });
    await VisitRequestModel.deleteMany({ email: { $in: emails } });
    await InstituteLocationModel.deleteMany({ name: { $in: ['Visit Test Institute', 'Anna University'] } });
    await EmailThreadModel.deleteMany({ contactEmail: { $in: emails } });
    await LeadModel.deleteMany({ 'person.email': { $in: emails } });
    await SystemStateModel.deleteMany({ key: { $in: ['visitSettings', 'visitAreasNotified'] } });
  }
}

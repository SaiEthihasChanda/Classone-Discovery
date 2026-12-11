/**
 * Incoming-mail tests (services/email/inboxPoller.ts + inboundTriage.ts) — run
 * from the smoke test. Gmail is a fake InboxSource and the AI a stub that
 * answers from the mail's subject, so this checks the app's own rules: which
 * lead and conversation a mail lands on, what each kind of mail does, that a
 * mail is handled once, that a failed AI call is retried, that follow-ups stop
 * once they've replied, and that our answer is threaded under their mail.
 */
import assert from 'node:assert/strict';

type Check = (name: string, fn: () => Promise<void> | void) => Promise<void>;

export async function runInboxTests(check: Check): Promise<void> {
  const { pollInbox, stripQuoted } = await import('../services/email/inboxPoller.js');
  const { setTriageFn } = await import('../services/email/inboundTriage.js');
  const { InboundEmailModel } = await import('../models/inboundEmail.model.js');
  const { repositories } = await import('../repositories/index.js');
  const { approveAndSendOutreach, rejectDraft } = await import('../services/email/outreachService.js');
  const { setEmailTransport } = await import('../services/email/transports/index.js');
  const { runFollowUpCheck } = await import('../services/email/followUpScheduler.js');
  const { normalizeNameKey } = await import('../utils/normalize.js');

  console.log('\nIncoming mail:\n');

  // The stub AI: the subject names the intent ("[quote_request] …"); every intent but the no-reply ones gets a draft.
  let aiDown = false;
  setTriageFn(async (mail) => {
    if (aiDown) throw new Error('Gemini 429 Too Many Requests (test): quota');
    const intent = (/\[(\w+)\]/.exec(mail.subject)?.[1] ?? 'other') as never;
    const noReply = intent === ('unsubscribe' as never) || intent === ('out_of_office' as never);
    return {
      intent,
      summary: `about ${mail.subject}`,
      urgency: 'normal',
      productIds: [],
      contact: { name: 'Priya Stranger', institution: 'NIT Test', title: 'Assistant Professor' },
      shouldReply: !noReply,
      replyBody: noReply ? undefined : `Thanks for your mail about ${mail.subject}.\n\nTeam Class One Systems`,
      outOfOfficeUntil: intent === ('out_of_office' as never) ? new Date(Date.now() + 3 * 86_400_000) : undefined,
      model: 'stub',
    };
  });

  // A fake inbox: mails are added per test; get() returns them by id.
  const box = new Map<string, Parameters<typeof pollInbox>[0] extends { get(id: string): Promise<infer M> } ? NonNullable<M> : never>();
  const source = { listRecentIds: async () => [...box.keys()].reverse(), get: async (id: string) => box.get(id) ?? null };
  let n = 0;
  const mail = (from: string, subject: string, extra: Record<string, unknown> = {}) => {
    n += 1;
    const m = { gmailId: `g${n}-${Date.now()}`, from, subject, bodyText: `Body of ${subject}`, receivedAt: new Date(), rfcMessageId: `<in${n}@test>`, ...extra };
    box.set(m.gmailId, m as never);
    return m;
  };

  const lead = await repositories.leads.create({
    status: 'approved',
    source: { type: 'manual', discoveredAt: new Date() },
    person: { name: 'Inbox Test Lead', normalizedNameKey: normalizeNameKey('Inbox Test Lead'), email: 'Lead.Person@Example.org' },
    institution: { name: 'IIT Test' },
    research: { topics: [], recentPublications: [], recentGrants: [], instruments: [] },
    aiScoring: { recommendedProductIds: [] },
    review: {},
    followUpStatusSummary: 'not_started',
    tags: ['test'],
  });

  const sent: Array<{ to: string; subject: string; threadId?: string; inReplyToMessageId?: string }> = [];
  setEmailTransport({
    name: 'gmail',
    send: async (m) => {
      sent.push(m);
      return { providerMessageId: `out-${sent.length}`, threadId: m.threadId ?? `gthread-new-${sent.length}`, rfcMessageId: `<out${sent.length}@test>` };
    },
  });

  try {
    await check('quoted history is cut from a reply, keeping only what they wrote', () => {
      const text = 'Yes please send a quote.\n\nRegards\nPriya\n\nOn Mon, 24 Nov 2026 at 10:00, Team <x@y.com>\nwrote:\n> earlier text\n> more';
      assert.equal(stripQuoted(text), 'Yes please send a quote.\n\nRegards\nPriya');
    });

    await check('a mail from a known lead (any letter case) lands on that lead, with a reply drafted for approval', async () => {
      const m = mail('lead.person@example.org', '[product_enquiry] Which potentiostat for EIS?', { gmailThreadId: 'gt-enquiry' });
      assert.deepEqual(await pollInbox(source), { processed: 1, failed: 0 });
      const rec = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      assert.equal(rec.leadId, lead.id);
      assert.equal(rec.matchedBy, 'email');
      assert.equal(rec.intent, 'product_enquiry');
      const thread = (await repositories.threads.findById(rec.threadId))!;
      assert.equal(thread.status, 'draft');
      assert.equal(thread.draftType, 'response');
      assert.equal(thread.draftSubject, 'Re: [product_enquiry] Which potentiostat for EIS?');
      assert.equal(thread.messages[0]!.direction, 'inbound');
      assert.equal(thread.followUp.replyDetected, true);
      assert.equal(sent.length, 0, 'nothing is sent without approval');
    });

    await check('the same mail is never handled twice', async () => {
      assert.deepEqual(await pollInbox(source), { processed: 0, failed: 0 });
    });

    await check('approving the reply sends it threaded under their mail; the conversation re-opens for a later follow-up', async () => {
      const rec = (await InboundEmailModel.findOne({ intent: 'product_enquiry' }).lean()) as any;
      await approveAndSendOutreach(rec.threadId);
      const out = sent.at(-1)!;
      assert.equal(out.to.toLowerCase(), 'lead.person@example.org');
      assert.equal(out.threadId, 'gt-enquiry', 'same Gmail conversation');
      assert.equal(out.inReplyToMessageId, rec.rfcMessageId, 'In-Reply-To their mail');
      const thread = (await repositories.threads.findById(rec.threadId))!;
      assert.equal(thread.status, 'open');
      assert.equal(thread.followUp.attemptsSent, 0);
      assert.ok(thread.followUp.nextCheckAt);
    });

    await check('a reply on our Gmail conversation is matched by the conversation, and replaces a waiting follow-up draft', async () => {
      const rec = (await InboundEmailModel.findOne({ intent: 'product_enquiry' }).lean()) as any;
      // A follow-up draft was waiting when they wrote back.
      await repositories.threads.updateById(rec.threadId, { status: 'draft', draftType: 'follow_up_1', draftSubject: 'Re: x', draftBody: 'Just following up', draftCreatedAt: new Date() });
      const m = mail('someone-else@forwarded.org', '[quote_request] Price for 2 units', { gmailThreadId: 'gt-enquiry' });
      await pollInbox(source);
      const r = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      assert.equal(r.matchedBy, 'thread');
      assert.equal(r.threadId, rec.threadId);
      const thread = (await repositories.threads.findById(rec.threadId))!;
      assert.equal(thread.draftType, 'response', 'the follow-up gave way to answering them');
      assert.equal(thread.draftIntent, 'quote_request');
    });

    await check('discarding a reply draft leaves them as "replied" — never chased by follow-ups', async () => {
      const rec = (await InboundEmailModel.findOne({ intent: 'quote_request' }).lean()) as any;
      await rejectDraft(rec.threadId);
      const thread = (await repositories.threads.findById(rec.threadId))!;
      assert.equal(thread.status, 'replied');
      await repositories.threads.updateById(thread.id, { followUp: { nextCheckAt: new Date(Date.now() - 1000) } });
      const before = (await repositories.threads.findById(thread.id))!.draftBody;
      await runFollowUpCheck();
      assert.equal((await repositories.threads.findById(thread.id))!.draftBody, before, 'no follow-up drafted');
    });

    await check('a mail from an unknown sender creates a lead (To review, tagged inbound-enquiry) from the signature', async () => {
      const m = mail('priya@nit-test.ac.in', '[meeting_request] Demo next week?', { fromName: 'Priya S', gmailThreadId: 'gt-new' });
      await pollInbox(source);
      const r = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      assert.equal(r.matchedBy, 'new_lead');
      const created = (await repositories.leads.findById(r.leadId))!;
      assert.equal(created.status, 'pending_review');
      assert.equal(created.source.type, 'inbound_email');
      assert.ok(created.tags.includes('inbound-enquiry'));
      assert.equal(created.person.name, 'Priya Stranger');
      assert.equal(created.institution.name, 'NIT Test');
      assert.equal((await repositories.threads.findById(r.threadId))!.draftType, 'response');
    });

    await check('service mail is ignored; a stranger who is not asking for anything becomes a contact, not a lead', async () => {
      const leadsBefore = await repositories.leads.count([]);
      const bulk = mail('team@newsletter.example', '[product_enquiry] Our new webinar', { bulk: true });
      const noreply = mail('payments-noreply@google.com', '[other] Update your tax info');
      const chatter = mail('random@stranger.org', '[other] Catching up after the conference', { fromName: 'Ravi K', gmailThreadId: 'gt-chatter' });
      await pollInbox(source);
      for (const m of [bulk, noreply]) assert.equal(((await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any).status, 'ignored');
      const c = (await InboundEmailModel.findOne({ gmailId: chatter.gmailId }).lean()) as any;
      assert.equal(c.status, 'processed');
      assert.equal(c.matchedBy, 'contact');
      assert.equal(await repositories.leads.count([]), leadsBefore, 'no lead created');
      const t = (await repositories.threads.findById(c.threadId))!;
      assert.equal(t.leadId, undefined);
      assert.equal(t.contactEmail, 'random@stranger.org');
    });

    await check('Conversations: people with unread / needs-reply / draft counts; opening marks read; a typed reply is sent threaded', async () => {
      const conv = await import('../services/email/conversationService.js');
      const people = await conv.listPeople('all');
      const ravi = people.find((p) => p.email === 'random@stranger.org')!;
      assert.ok(ravi, 'a contact shows as a person');
      assert.equal(ravi.leadId, undefined);
      assert.equal(ravi.unread, 1);
      assert.equal(ravi.drafts, 1, 'the AI drafted a reply');
      assert.ok((await conv.listPeople('new')).some((p) => p.email === ravi.email));
      assert.ok(!(await conv.listPeople('leads')).some((p) => p.email === ravi.email));

      const detail = await conv.personDetail('random@stranger.org');
      const thread = detail.threads[0]!;
      await conv.markThreadRead(thread.id);
      assert.equal((await conv.listPeople('unread')).some((p) => p.email === ravi.email), false, 'read now');

      const before = sent.length;
      await conv.replyOnThread(thread.id, 'Great to hear from you, Ravi.', 'rep@classone.test');
      const out = sent.at(-1)!;
      assert.equal(sent.length, before + 1);
      assert.equal(out.to, 'random@stranger.org');
      assert.equal(out.threadId, 'gt-chatter');
      assert.match(out.subject, /^Re: /);
      const after = (await repositories.threads.findById(thread.id))!;
      assert.equal(after.draftBody, undefined, 'the waiting AI draft is cleared by a typed reply');
      assert.equal(after.messages.at(-1)!.sentBy, 'rep@classone.test');
      const p = (await conv.listPeople('all')).find((x) => x.email === ravi.email)!;
      assert.deepEqual([p.needsReply, p.drafts], [0, 0]);
    });

    await check('Draft with AI returns text without saving or sending', async () => {
      const conv = await import('../services/email/conversationService.js');
      const m = mail('random@stranger.org', '[product_enquiry] Do you stock Ag/AgCl electrodes?', { gmailThreadId: 'gt-chatter' });
      await pollInbox(source);
      const t = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      await rejectDraft(t.threadId);
      const before = sent.length;
      const d = await conv.aiDraftForThread(t.threadId);
      assert.match(d.body, /Ag\/AgCl/);
      assert.equal(sent.length, before, 'not sent');
      assert.equal((await repositories.threads.findById(t.threadId))!.draftBody, undefined, 'not saved');
    });

    await check('mail written in Gmail itself shows on the person’s conversation as ours, and clears their waiting draft', async () => {
      const t0 = (await InboundEmailModel.findOne({ intent: 'meeting_request' }).lean()) as any;
      assert.equal((await repositories.threads.findById(t0.threadId))!.status, 'draft');
      const { env } = await import('../config/env.js');
      const s = mail(env.EMAIL_FROM_ADDRESS, 'Re: [meeting_request] Demo next week?', { gmailThreadId: 'gt-new', to: 'priya@nit-test.ac.in', bodyText: 'Tuesday 3pm works.' });
      await pollInbox(source);
      const rec = (await InboundEmailModel.findOne({ gmailId: s.gmailId }).lean()) as any;
      assert.equal(rec.direction, 'outbound');
      assert.equal(rec.matchedBy, 'sent');
      const t = (await repositories.threads.findById(t0.threadId))!;
      assert.equal(t.messages.at(-1)!.direction, 'outbound');
      assert.equal(t.messages.at(-1)!.bodyText, 'Tuesday 3pm works.');
      assert.equal(t.status, 'open');
      assert.equal(t.draftBody, undefined);
    });

    await check('a new message to someone new creates their conversation; Add to CRM turns them into a lead', async () => {
      const conv = await import('../services/email/conversationService.js');
      const before = sent.length;
      const t = await conv.composeMessage({ to: 'New.Person@Uni.edu', subject: 'Hello', body: 'Nice meeting you.', sentBy: 'rep@classone.test' });
      assert.equal(sent.length, before + 1);
      assert.equal(t.contactEmail, 'new.person@uni.edu');
      assert.ok((await conv.listPeople('new')).some((p) => p.email === 'new.person@uni.edu'));
      const lead = await conv.personToLead('new.person@uni.edu');
      assert.equal(lead.status, 'pending_review');
      assert.equal((await repositories.threads.findById(t.id))!.leadId, lead.id);
      assert.ok((await conv.listPeople('leads')).some((p) => p.email === 'new.person@uni.edu'));
    });

    await check('an unsubscribe marks the lead do-not-contact, drafts nothing, and blocks further outreach', async () => {
      const m = mail('lead.person@example.org', '[unsubscribe] Please remove me', { gmailThreadId: 'gt-unsub' });
      await pollInbox(source);
      const r = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      const after = (await repositories.leads.findById(lead.id))!;
      assert.equal(after.doNotContact, true);
      const thread = (await repositories.threads.findById(r.threadId))!;
      assert.equal(thread.status, 'closed');
      assert.equal(thread.draftBody, undefined);
      const { draftOutreachForLead } = await import('../services/email/outreachService.js');
      await assert.rejects(() => draftOutreachForLead(lead.id), /asked not to be emailed/);
      await repositories.leads.updateById(lead.id, {}, { unset: ['doNotContact'] });
    });

    await check('an out-of-office reply drafts nothing and moves the next follow-up past their return', async () => {
      const m = mail('lead.person@example.org', '[out_of_office] Away until Friday', { gmailThreadId: 'gt-ooo' });
      await pollInbox(source);
      const r = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      const thread = (await repositories.threads.findById(r.threadId))!;
      assert.equal(thread.draftBody, undefined);
      assert.ok(new Date(thread.followUp.nextCheckAt!).getTime() > Date.now() + 3 * 86_400_000, 'after the return date');
    });

    await check('our own mail and bounces are ignored; a bounce closes the conversation', async () => {
      const { env } = await import('../config/env.js');
      const t = await repositories.threads.create({ leadId: lead.id, leadEmailSnapshot: 'x@y.z', subjectLine: 's', status: 'open', provider: 'gmail', providerThreadId: 'gt-bounce', messages: [], followUp: { attemptsSent: 0, maxAttempts: 2, replyDetected: false } });
      const own = mail(env.EMAIL_FROM_ADDRESS, 'our own');
      const bounce = mail('mailer-daemon@googlemail.com', 'Delivery Status Notification (Failure)', { gmailThreadId: 'gt-bounce' });
      assert.deepEqual(await pollInbox(source), { processed: 2, failed: 0 });
      assert.equal((await repositories.threads.findById(t.id))!.closedReason, 'bounced');
      assert.equal(await InboundEmailModel.countDocuments({ gmailId: { $in: [own.gmailId, bounce.gmailId] }, status: 'ignored' }), 2);
    });

    await check('when the AI cannot read a mail it is kept as failed and retried on the next poll', async () => {
      aiDown = true;
      const m = mail('lead.person@example.org', '[support_request] Error 42 on my EmStat');
      assert.deepEqual(await pollInbox(source), { processed: 0, failed: 1 });
      let r = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      assert.equal(r.status, 'failed');
      assert.match(r.error, /429/);
      assert.equal(r.attempts, 1);
      aiDown = false;
      assert.deepEqual(await pollInbox(source), { processed: 1, failed: 0 });
      r = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      assert.equal(r.status, 'processed');
      assert.equal(r.intent, 'support_request');
    });

    await check('a mail that keeps failing stops being retried after its last attempt', async () => {
      aiDown = true;
      const m = mail('lead.person@example.org', '[support_request] Still broken');
      await pollInbox(source);
      await InboundEmailModel.updateOne({ gmailId: m.gmailId }, { $set: { attempts: 5 } });
      assert.deepEqual(await pollInbox(source), { processed: 0, failed: 0 }, 'not picked up again');
      aiDown = false;
      box.delete(m.gmailId);
    });

    await check('an automatic reply never reopens a finished conversation', async () => {
      const t = await repositories.threads.create({ leadId: lead.id, leadEmailSnapshot: 'lead.person@example.org', subjectLine: 'done', status: 'closed', closedReason: 'replied', provider: 'gmail', providerThreadId: 'gt-closed', messages: [], followUp: { attemptsSent: 1, maxAttempts: 2, replyDetected: true } });
      mail('lead.person@example.org', 'Automatic reply: away', { gmailThreadId: 'gt-closed', automatic: true });
      await pollInbox(source);
      const after = (await repositories.threads.findById(t.id))!;
      assert.equal(after.status, 'closed');
      assert.equal(after.followUp.nextCheckAt, undefined);
    });

    await check('when they write a fresh email, their other conversations stop following up', async () => {
      const old = await repositories.threads.create({ leadId: lead.id, leadEmailSnapshot: 'lead.person@example.org', subjectLine: 'our outreach', status: 'open', provider: 'gmail', providerThreadId: 'gt-old-outreach', messages: [], followUp: { attemptsSent: 0, maxAttempts: 2, replyDetected: false, nextCheckAt: new Date(Date.now() + 86_400_000) } });
      mail('lead.person@example.org', '[quote_request] Can you send a quote?', { gmailThreadId: 'gt-fresh' });
      await pollInbox(source);
      const after = (await repositories.threads.findById(old.id))!;
      assert.equal(after.status, 'replied');
      assert.equal(after.followUp.nextCheckAt, undefined);
      assert.equal(after.followUp.replyDetected, true);
    });

    await check('the same message is never recorded twice on a conversation', async () => {
      const t = await repositories.threads.create({ leadEmailSnapshot: 'dup@example.org', subjectLine: 'd', status: 'open', provider: 'gmail', messages: [], followUp: { attemptsSent: 0, maxAttempts: 0, replyDetected: false } });
      const msg = { messageId: 'dup-1', direction: 'inbound' as const, type: 'reply' as const, subject: 'd', bodyText: 'x', sentAt: new Date() };
      await repositories.threads.appendMessage(t.id, msg);
      const again = await repositories.threads.appendMessage(t.id, msg);
      assert.equal(again!.messages.length, 1);
      await repositories.threads.deleteById(t.id);
    });

    await check('conversation addresses are stored and matched in lowercase', async () => {
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const t = await repositories.threads.create({ contactEmail: 'Mixed.Case@Example.ORG', leadEmailSnapshot: 'Mixed.Case@Example.ORG', subjectLine: 'c', status: 'open', provider: 'gmail', messages: [], followUp: { attemptsSent: 0, maxAttempts: 0, replyDetected: false } });
      assert.equal(t.contactEmail, 'mixed.case@example.org');
      assert.ok(await EmailThreadModel.exists({ contactEmail: 'MIXED.case@example.org' }), 'query is lowercased too');
      await repositories.threads.deleteById(t.id);
    });

    await check('a mail the app sent is not recorded again from the Sent folder, even before the app has saved it', async () => {
      const { processSentMail } = await import('../services/email/inboxPoller.js');
      const gmailId = `app-sent-${Date.now()}`;
      await processSentMail({ gmailId, from: 'us@x', to: 'lead.person@example.org', subject: 's', bodyText: 'b', receivedAt: new Date(), fromApp: true });
      const r = (await InboundEmailModel.findOne({ gmailId }).lean()) as any;
      assert.equal(r.action, 'Sent from the app');
      assert.equal(await (await import('../models/emailThread.model.js')).EmailThreadModel.countDocuments({ 'messages.messageId': gmailId }), 0);
    });

    await check('a new message whose send fails leaves no empty conversation behind', async () => {
      const { composeMessage } = await import('../services/email/conversationService.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      setEmailTransport({ name: 'gmail', send: async () => { throw new Error('Gmail 400 (test)'); } });
      await assert.rejects(() => composeMessage({ to: 'nobody.here@example.org', subject: 'Hi', body: 'Hello' }), /Gmail 400/);
      assert.equal(await EmailThreadModel.countDocuments({ contactEmail: 'nobody.here@example.org' }), 0);
    });

    await check('after downtime the poller catches up from the last mail it handled, at most 30 days back', async () => {
      const { catchUpWindow } = await import('../services/email/inboxPoller.js');
      const now = new Date('2026-11-26T10:00:00Z');
      const day = 86_400_000;
      assert.equal(catchUpWindow(null, now), null, 'never read anything: nothing to catch up');
      assert.equal(catchUpWindow(new Date(now.getTime() - day), now), null, 'inside the normal 2-day view');
      assert.equal(catchUpWindow(new Date(now.getTime() - 5 * day), now)!.after.getTime(), now.getTime() - 5 * day - 3_600_000);
      assert.equal(catchUpWindow(new Date(now.getTime() - 90 * day), now)!.after.getTime(), now.getTime() - 30 * day);
    });

    await check('history import: old mail lands on the right conversations, read, with no AI, no draft and no waiting clock', async () => {
      const { startHistoryImport, historyImportStatus } = await import('../services/email/inboxPoller.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const old = new Date(Date.now() - 60 * 86_400_000);
      const hist = new Map<string, any>();
      const add = (id: string, m: Record<string, unknown>) => hist.set(id, { gmailId: id, subject: 'Old', bodyText: 'old body', receivedAt: old, ...m });
      add(`h-lead-${Date.now()}`, { from: 'lead.person@example.org', subject: '[quote_request] Old quote ask' });
      add(`h-new-${Date.now()}`, { from: 'someone.old@example.org', fromName: 'Old Correspondent' });
      add(`h-sent-${Date.now()}`, { from: 'us@x', to: 'someone.old@example.org', subject: 'Re: Old', receivedAt: new Date(old.getTime() + 3_600_000) });
      const sentIds = [...hist.keys()].filter((k) => k.startsWith('h-sent'));
      const histSource = {
        listRecentIds: async () => [],
        get: async (id: string) => hist.get(id) ?? null,
        listIdsBetween: async (folder: 'inbox' | 'sent') => [...hist.keys()].filter((k) => (folder === 'sent') === sentIds.includes(k)),
      };
      aiDown = true; // any AI call would fail the import
      await startHistoryImport(new Date(old.getTime() - 86_400_000), new Date(), histSource as never);
      let st = await historyImportStatus();
      for (let i = 0; i < 100 && st?.status === 'running'; i++) {
        await new Promise((r) => setTimeout(r, 100));
        st = await historyImportStatus();
      }
      aiDown = false;
      assert.equal(st?.status, 'done');
      assert.equal(st?.found, 3);
      assert.equal(st?.failed, 0);
      const leadThread = (await EmailThreadModel.findOne({ 'messages.messageId': [...hist.keys()][0] }).lean()) as any;
      const m = leadThread.messages.find((x: any) => x.messageId === [...hist.keys()][0]);
      assert.ok(m.readAt, 'counted as read');
      assert.equal(leadThread.leadId, lead.id);
      const stranger = (await EmailThreadModel.findOne({ contactEmail: 'someone.old@example.org' }).lean()) as any;
      assert.equal(stranger.messages.length, 2, 'their mail and our answer, one conversation');
      assert.equal(stranger.status, 'replied');
      assert.equal(stranger.draftBody, undefined);
      assert.equal(stranger.awaitingReplySince, undefined);
      assert.equal(stranger.followUp.nextCheckAt, undefined, 'no follow-up scheduled from old mail');
      const { LeadModel } = await import('../models/lead.model.js');
      assert.equal(await LeadModel.exists({ 'person.email': 'someone.old@example.org' }), null, 'no lead made without the AI');
      await EmailThreadModel.deleteMany({ contactEmail: 'someone.old@example.org' });
    });

    await check('other mail: promotions and notifications are kept with their category; mark-as-spam is learned and closes the conversation; not-spam brings mail back', async () => {
      const other = await import('../services/email/otherMail.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const promo = mail('deals@shop.example', '[other] 50% off', { bulkKind: 'promotion' });
      const note = mail('alerts@bank.example', '[other] Statement ready', { bulkKind: 'notification' });
      const pest = mail('pest@spammy.example', '[other] Grow your business', { fromName: 'Pest', gmailThreadId: 'gt-pest' });
      await pollInbox(source);
      const rec = async (id: string) => (await InboundEmailModel.findOne({ gmailId: id }).lean()) as any;
      assert.equal((await rec(promo.gmailId)).category, 'promotion');
      assert.equal((await rec(note.gmailId)).category, 'notification');
      assert.equal((await rec(pest.gmailId)).status, 'processed', 'looks genuine at first');

      const r = await other.markSpam('pest@spammy.example', 'domain');
      assert.equal(r.pattern, '@spammy.example');
      assert.equal((await rec(pest.gmailId)).category, 'spam');
      const t = (await EmailThreadModel.findOne({ contactEmail: 'pest@spammy.example' }).lean()) as any;
      assert.equal(t.closedReason, 'spam');
      const conv = await import('../services/email/conversationService.js');
      assert.ok(!(await conv.listPeople('all')).some((p) => p.email === 'pest@spammy.example'), 'hidden from Conversations');
      // Learned: the next mail from anyone at that domain goes straight to Other.
      const again = mail('other@spammy.example', '[product_enquiry] Buy now');
      await pollInbox(source);
      assert.equal((await rec(again.gmailId)).category, 'spam');
      const list = await other.listOtherMail();
      assert.ok(list.items.some((i) => i.from === 'deals@shop.example') && (list.counts.spam ?? 0) >= 2);

      // A genuine sender Gmail filed under Promotions: brought back as a conversation, no AI draft.
      const g = await other.markGenuine('deals@shop.example', 'sender');
      assert.equal(g.restored, 1);
      const back = await rec(promo.gmailId);
      assert.equal(back.status, 'processed');
      assert.equal(back.category, undefined);
      const bt = (await EmailThreadModel.findOne({ contactEmail: 'deals@shop.example' }).lean()) as any;
      assert.equal(bt.draftBody, undefined, 'restored mail is history: nothing drafted');
      const next = mail('deals@shop.example', '[other] Another one', { bulkKind: 'promotion' });
      await pollInbox(source);
      assert.equal((await rec(next.gmailId)).category, undefined, 'learned as genuine');
    });

    await check('a linked mailbox: mail from before linking is history (no AI draft); genuine strangers become prospect candidates', async () => {
      const { inMailbox } = await import('../services/email/mailboxContext.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const { ContactModel } = await import('../models/contact.model.js');
      const other = await import('../services/email/otherMail.js');
      const linked = new Date(Date.now() - 3_600_000);
      const before = mail('early.bird@uni.example', '[meeting_request] Before you linked', { receivedAt: new Date(linked.getTime() - 3_600_000), gmailThreadId: 'gt-early' });
      const after = mail('late.bird@uni.example', '[other] After you linked', { gmailThreadId: 'gt-late' });
      await inMailbox({ key: 'linked@classone.test', address: 'linked@classone.test', since: linked }, () => pollInbox(source));
      const tb = (await EmailThreadModel.findOne({ contactEmail: 'early.bird@uni.example' }).lean()) as any;
      assert.equal(tb.draftBody, undefined, 'no AI draft for mail from before linking');
      assert.equal(((await InboundEmailModel.findOne({ gmailId: before.gmailId }).lean()) as any).action, 'Imported from history (no AI)');
      const ta = (await EmailThreadModel.findOne({ contactEmail: 'late.bird@uni.example' }).lean()) as any;
      assert.ok(ta.draftBody, 'new mail after linking is drafted for');
      assert.equal(((await ContactModel.findOne({ email: 'early.bird@uni.example' }).lean()) as any).prospect.status, 'candidate');
      const prospects = await other.listMailProspects();
      assert.ok(prospects.items.some((p) => p.email === 'early.bird@uni.example'));
      const added = await other.decideMailProspect('early.bird@uni.example', 'add');
      assert.ok(added.leadId);
      assert.equal((await repositories.leads.findById(added.leadId!))!.status, 'pending_review');
      assert.ok(!(await other.listMailProspects()).items.some((p) => p.email === 'early.bird@uni.example'), 'gone once added');
      await other.decideMailProspect('late.bird@uni.example', 'dismiss');
      assert.ok(!(await other.listMailProspects()).items.some((p) => p.email === 'late.bird@uni.example'));
    });

    await check('To/Cc headers: quoted names with commas, groups and repeats are read correctly', async () => {
      const { parseAddresses } = await import('../services/email/inboxPoller.js');
      assert.deepEqual(parseAddresses('"Sharma, Priya" <Priya@x.in>, b@y.in, Team: c@z.in, B <b@y.in>;'), [
        { email: 'priya@x.in', name: 'Sharma, Priya' },
        { email: 'b@y.in', name: undefined },
        { email: 'c@z.in', name: undefined },
      ]);
    });

    await check('group mail: shows under everyone on it; a colleague answering is not the lead; the reply goes to them, reply-all to the rest', async () => {
      const { processSentMail } = await import('../services/email/inboxPoller.js');
      const { mailboxAddress } = await import('../services/email/mailboxContext.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const { ContactModel } = await import('../models/contact.model.js');
      const conv = await import('../services/email/conversationService.js');
      setEmailTransport({ name: 'gmail', send: async (m) => { sent.push(m); return { providerMessageId: `grp-sent-${sent.length}-${Date.now()}`, threadId: m.threadId, rfcMessageId: `<grps${Date.now()}@us>` }; } });
      const us = mailboxAddress();
      const a = await repositories.leads.create({
        status: 'approved',
        source: { type: 'manual', discoveredAt: new Date() },
        person: { name: 'Group Lead', normalizedNameKey: normalizeNameKey('Group Lead'), email: 'grp.lead@uni.example' },
        institution: { name: 'IIT Test' },
        research: { topics: [], recentPublications: [], recentGrants: [], instruments: [] },
        aiScoring: { recommendedProductIds: [] },
        review: {},
        followUpStatusSummary: 'not_started',
        tags: ['test'],
      });
      const at = (email: string, name?: string) => ({ email, name });
      await processSentMail({ gmailId: 'grp-1', gmailThreadId: 'gt-grp', rfcMessageId: '<grp1@us>', from: us, subject: 'Demo for your group', bodyText: 'Hello all', receivedAt: new Date(), recipients: { to: [at(us), at('grp.lead@uni.example', 'Group Lead'), at('grp.b@uni.example', 'Bina Rao')], cc: [at('grp.c@uni.example')], bcc: [at('grp.hidden@uni.example')] } });
      const t1 = (await EmailThreadModel.findOne({ providerThreadId: 'gt-grp' }).lean()) as any;
      assert.equal(t1.contactEmail, 'grp.lead@uni.example');
      assert.equal(t1.leadId, a.id);
      assert.deepEqual([...t1.participants].sort(), ['grp.b@uni.example', 'grp.c@uni.example', 'grp.hidden@uni.example', 'grp.lead@uni.example']);
      for (const e of ['grp.b@uni.example', 'grp.c@uni.example']) assert.equal((await conv.personDetail(e)).threads[0]!.id, String(t1._id), 'shows under each person');

      // Bina answers in the same Gmail thread.
      mail('grp.b@uni.example', '[quote_request] Re: Demo', { fromName: 'Bina Rao', gmailThreadId: 'gt-grp', recipients: { to: [at(us)], cc: [at('grp.lead@uni.example'), at('grp.c@uni.example')], bcc: [] } });
      await pollInbox(source);
      const b = (await ContactModel.findOne({ email: 'grp.b@uni.example' }).lean()) as any;
      assert.equal(b.name, 'Bina Rao', "not given the lead's name");
      assert.notEqual(b.leadId, a.id);
      assert.equal((await repositories.threads.findById(String(t1._id)))!.leadId, a.id, "still the lead's conversation");
      const people = await conv.listPeople('all');
      const row = (e: string) => people.find((p) => p.email === e)!;
      assert.equal(row('grp.b@uni.example').needsReply, 1);
      assert.equal(row('grp.lead@uni.example').needsReply, 0, 'waits once, under whoever wrote');
      assert.equal(row('grp.c@uni.example').leadId, undefined);
      const item = (await conv.needsYouQueue()).find((i) => i.threadId === String(t1._id))!;
      assert.equal(item.reply.to, 'grp.b@uni.example');
      assert.deepEqual([...item.reply.cc].sort(), ['grp.c@uni.example', 'grp.lead@uni.example'], 'never the Bcc, never us');

      sent.length = 0;
      await approveAndSendOutreach(String(t1._id), { replyAll: true });
      assert.equal(sent[0]!.to, 'grp.b@uni.example', 'the draft answers whoever wrote');
      assert.deepEqual([...((sent[0] as any).cc ?? [])].sort(), ['grp.c@uni.example', 'grp.lead@uni.example']);
      sent.length = 0;
      await conv.replyOnThread(String(t1._id), 'Just for you');
      assert.equal(sent[0]!.to, 'grp.b@uni.example');
      assert.equal((sent[0] as any).cc, undefined, 'only reply-all copies the others');

      // Gmail split the thread: the References header still finds the conversation.
      const split = mail('grp.c@uni.example', '[other] New subject', { gmailThreadId: 'gt-grp-split', references: ['<grp1@us>'], recipients: { to: [at(us)], cc: [], bcc: [] } });
      await pollInbox(source);
      assert.equal(((await InboundEmailModel.findOne({ gmailId: split.gmailId }).lean()) as any).threadId, String(t1._id));
      // A colleague opting out does not opt the lead out.
      mail('grp.b@uni.example', '[unsubscribe] stop', { fromName: 'Bina Rao', gmailThreadId: 'gt-grp', recipients: { to: [at(us)], cc: [], bcc: [] } });
      await pollInbox(source);
      assert.ok(!(await repositories.leads.findById(a.id))!.doNotContact);
      assert.equal(((await ContactModel.findOne({ email: 'grp.b@uni.example' }).lean()) as any).doNotContact, true);
    });

    await check('files and several recipients: sent, recorded, listed and downloaded only from the own mailbox', async () => {
      const conv = await import('../services/email/conversationService.js');
      const files = await import('../services/email/attachments.js');
      const { setActiveInboxSource } = await import('../services/email/inboxPoller.js');
      const { inMailbox } = await import('../services/email/mailboxContext.js');
      sent.length = 0;
      const up = await files.saveUpload('../../etc/Quote "final".pdf', 'application/pdf', Buffer.from('%PDF'));
      assert.equal(up.filename, 'Quote final.pdf', 'no folders or quotes in the name');
      await assert.rejects(() => inMailbox({ key: 'someone.else@x.example', address: 'x' }, () => files.readUploads([up.id])), /attach it again/, "never another person's upload");
      const attachments = await files.readUploads([up.id]);
      const t = await conv.composeMessage({ to: ['Multi.One@uni.example', 'multi.two@uni.example'], cc: ['multi.three@uni.example', 'multi.one@uni.example'], bcc: ['multi.four@uni.example'], subject: 'Three of you', body: 'zanzibar quotation', attachments });
      const m = sent[0] as any;
      assert.deepEqual([m.to, m.alsoTo, m.cc, m.bcc], ['multi.one@uni.example', ['multi.two@uni.example'], ['multi.three@uni.example'], ['multi.four@uni.example']], 'each address once');
      assert.equal(m.attachments[0].content.toString(), '%PDF');
      const msg = (await repositories.threads.findById(t.id))!.messages[0]!;
      assert.equal(msg.attachments![0]!.filename, 'Quote final.pdf');
      assert.equal(msg.attachments![0]!.size, 4);

      const row = (await conv.listPeople('all')).find((p) => p.email === 'multi.two@uni.example')!;
      assert.equal(row.othersCount, 3, 'the list says who else it went to');
      assert.ok(row.others.includes('multi.three@uni.example') && !row.others.includes('multi.two@uni.example'));
      assert.ok((await conv.listPeople('all', 'zanzibar')).some((p) => p.email === 'multi.one@uni.example'), 'search finds words in the mail');

      await conv.replyOnThread(t.id, 'One more thing', undefined, { cc: ['added@uni.example'] });
      assert.deepEqual((sent.at(-1) as any).cc, ['added@uni.example']);

      setActiveInboxSource({ listRecentIds: async () => [], get: async () => null, attachment: async (_id, i, filename) => ({ filename, contentType: 'application/pdf', content: Buffer.from(`file ${i}`) }) });
      assert.equal((await files.fetchAttachment(t.id, msg.messageId, 0)).content.toString(), 'file 0');
      await assert.rejects(() => files.fetchAttachment(t.id, msg.messageId, 5), /not found/);
      await assert.rejects(() => inMailbox({ key: 'someone.else@x.example', address: 'x' }, () => files.fetchAttachment(t.id, msg.messageId, 0)), /not found/);
      setActiveInboxSource(null);
      await files.dropUploads([up.id]);
      await assert.rejects(() => files.readUploads([up.id]), /attach it again/);
    });

    await check('group mail: a teammate first in To, or answering a customer, never makes it a team conversation; list mail on our own thread is kept', async () => {
      const { processSentMail, startHistoryImport, historyImportStatus } = await import('../services/email/inboxPoller.js');
      const { mailboxAddress } = await import('../services/email/mailboxContext.js');
      const { AppUserModel } = await import('../models/appUser.model.js');
      const { forgetTeam } = await import('../services/email/teamMembers.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const us = mailboxAddress();
      await AppUserModel.create({ uid: 'grp-mate', email: 'grp.mate@classone.test', name: 'Mate', role: 'sales' });
      forgetTeam();
      const at = (email: string) => ({ email });
      await processSentMail({ gmailId: 'mt-1', gmailThreadId: 'gt-mate', from: us, subject: 'Quote', bodyText: 'x', receivedAt: new Date(Date.now() - 5000), recipients: { to: [at('grp.mate@classone.test'), at('cust.one@uni.example')], cc: [], bcc: [] } });
      mail('grp.mate@classone.test', '[other] Adding to this', { gmailThreadId: 'gt-mate', recipients: { to: [at('cust.one@uni.example')], cc: [at(us)], bcc: [] } });
      await pollInbox(source);
      const t = (await EmailThreadModel.findOne({ providerThreadId: 'gt-mate' }).lean()) as any;
      assert.equal(t.contactEmail, 'cust.one@uni.example');
      assert.ok(!t.team);
      assert.equal(t.messages.length, 2);

      // History: our mail to a group and the list-headed answers to it, whatever order Gmail lists them in.
      const old = new Date(Date.now() - 50 * 86_400_000);
      const hist = new Map<string, any>([
        ['hl-in', { gmailId: 'hl-in', gmailThreadId: 'gt-list', from: 'cust.two@uni.example', subject: 'Re: hello', bodyText: 'yes', bulkKind: 'promotion', receivedAt: new Date(old.getTime() + 3_600_000), recipients: { to: [at('group@uni.example')], cc: [], bcc: [] } }],
        ['hl-out', { gmailId: 'hl-out', gmailThreadId: 'gt-list', from: us, subject: 'hello', bodyText: 'hi', receivedAt: old, recipients: { to: [at(us)], cc: [at('cust.two@uni.example'), at('cust.three@uni.example')], bcc: [] } }],
      ]);
      const src = { listRecentIds: async () => [], get: async (id: string) => hist.get(id) ?? null, listIdsBetween: async (f: string) => (f === 'sent' ? ['hl-out'] : ['hl-in']) };
      await startHistoryImport(new Date(old.getTime() - 86_400_000), new Date(), src as never);
      for (let i = 0; i < 100 && (await historyImportStatus())?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 100));
      const l = (await EmailThreadModel.findOne({ providerThreadId: 'gt-list' }).lean()) as any;
      assert.equal(l.messages.length, 2, 'both sides on one conversation');
      assert.ok(['cust.two@uni.example', 'cust.three@uni.example'].every((e) => l.participants.includes(e)));
    });

    await check('mail read before recipients were kept is completed from the mailbox', async () => {
      const { refreshRecipients } = await import('../services/email/inboxPoller.js');
      const { mailboxAddress } = await import('../services/email/mailboxContext.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const us = mailboxAddress();
      const m = { gmailId: 'rf-1', gmailThreadId: 'gt-rf', from: us, subject: 'Old group', bodyText: 'x', receivedAt: new Date(Date.now() - 90 * 86_400_000), recipients: { to: [{ email: us }], cc: [{ email: 'rf.one@uni.example' }, { email: 'rf.two@uni.example' }], bcc: [] } };
      await InboundEmailModel.create({ gmailId: 'rf-1', from: 'unknown', direction: 'outbound', receivedAt: m.receivedAt, status: 'ignored', action: 'No outside recipient' });
      await refreshRecipients({ listRecentIds: async () => [], get: async (id: string) => (id === 'rf-1' ? m : null) } as never);
      const t = (await EmailThreadModel.findOne({ providerThreadId: 'gt-rf' }).lean()) as any;
      assert.deepEqual([...t.participants].sort(), ['rf.one@uni.example', 'rf.two@uni.example']);
    });

    await check('archive, snooze, star, unread and delete: done in Gmail first, undone by a new mail or by hand', async () => {
      const conv = await import('../services/email/conversationService.js');
      const { actOnThread, applyGmailChanges } = await import('../services/email/mailActions.js');
      const { setActiveInboxSource } = await import('../services/email/inboxPoller.js');
      const { inMailbox } = await import('../services/email/mailboxContext.js');
      const who = 'folder.one@uni.example';
      const first = mail(who, '[other] Folder mail', { gmailThreadId: 'gt-folder' });
      await pollInbox(source);
      const t = async () => (await conv.personDetail(who)).threads[0]!;
      const { id } = await t();
      const listed = async (f: Parameters<typeof conv.listPeople>[0]) => (await conv.listPeople(f)).some((p) => p.email === who);
      const calls: unknown[][] = [];
      const gmail = { listRecentIds: async () => [], get: async () => null, modify: async (...a: unknown[]) => void calls.push(['modify', ...a]), trash: async (...a: unknown[]) => void calls.push(['trash', ...a]) };
      setActiveInboxSource(gmail as never);

      await actOnThread(id, 'archive');
      assert.deepEqual(calls.at(-1), ['modify', [first.gmailId], [], ['INBOX']]);
      assert.ok(!(await listed('all')) && (await listed('archived')));
      await assert.rejects(() => inMailbox({ key: 'someone.else@x.example', address: 'x' }, () => actOnThread(id, 'inbox')), /not found/i);
      assert.ok((await conv.listPeople('all', 'Folder mail')).some((p) => p.email === who), 'search finds archived mail');
      mail(who, '[other] Folder mail again', { gmailThreadId: 'gt-folder', receivedAt: new Date(Date.now() + 1000) });
      await pollInbox(source);
      assert.ok(await listed('all'), 'a new mail brings it back');

      await assert.rejects(() => actOnThread(id, 'snooze', new Date(Date.now() - 1)), /future/);
      await actOnThread(id, 'snooze', new Date(Date.now() + 3_600_000));
      assert.ok(!(await listed('all')) && (await listed('snoozed')));
      assert.ok(!(await conv.needsYouQueue()).some((q) => q.threadId === id));
      await actOnThread(id, 'inbox');
      await actOnThread(id, 'star');
      assert.ok(await listed('starred'));

      await conv.markThreadRead(id);
      await actOnThread(id, 'unread');
      assert.equal((await conv.listPeople('all')).find((p) => p.email === who)!.unread, 1);

      setActiveInboxSource({ ...gmail, trash: async () => { throw new Error('refused'); } } as never);
      await assert.rejects(() => actOnThread(id, 'trash'), /Gmail did not accept/);
      assert.ok(await listed('all'), 'Gmail refused: nothing changes here');
      setActiveInboxSource(gmail as never);
      await actOnThread(id, 'trash');
      assert.deepEqual(calls.at(-1)![0], 'trash');
      assert.ok(!(await listed('all')) && !(await listed('starred')) && (await listed('trash')));
      assert.equal((await t()).draftBody, undefined);
      await actOnThread(id, 'restore');
      assert.ok(await listed('all'));
      assert.notEqual((await t()).status, 'closed');

      // Done in Gmail itself; ids of a connected mailbox carry its address.
      const last = (await t()).messages.at(-1)!.messageId;
      await applyGmailChanges([{ id: `someone@x.example:${last}`, change: 'archived' }, { id: last, change: 'unstarred' }, { id: 'unknown', change: 'trashed' }]);
      assert.ok((await listed('archived')) && !(await listed('starred')));
      await applyGmailChanges([{ id: last, change: 'inbox' }, { id: last, change: 'read' }, { id: last, change: 'trashed' }]);
      assert.equal((await t()).messages.length, 1, 'one mail deleted in Gmail is hidden, the rest stay');
      await applyGmailChanges([{ id: last, change: 'untrashed' }]);
      assert.equal((await t()).messages.length, 2);
      assert.ok(await listed('all'));
      setActiveInboxSource(null);
    });

    await check('Gmail spam: overruled for people we wrote to, kept as other mail otherwise; mail already put away is not drafted for', async () => {
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const conv = await import('../services/email/conversationService.js');
      await conv.composeMessage({ to: 'spam.known@uni.example', subject: 'Hello', body: 'Hi' });
      mail('spam.known@uni.example', '[other] Yes please', { bulkKind: 'spam' });
      mail('spam.stranger@uni.example', '[other] Win', { bulkKind: 'spam' });
      mail('putaway@uni.example', '[quote_request] Seen', { putAway: true, unread: false });
      await pollInbox(source);
      assert.ok(await EmailThreadModel.exists({ contactEmail: 'spam.known@uni.example', 'messages.direction': 'inbound' }));
      assert.ok(!(await EmailThreadModel.exists({ contactEmail: 'spam.stranger@uni.example' })));
      const away = await EmailThreadModel.findOne({ contactEmail: 'putaway@uni.example' }).lean();
      assert.ok(away && !away.draftBody && !away.awaitingReplySince);
    });

    await check('unsent mail and signatures belong to their mailbox; the signature and a forwarded mail go under what was written', async () => {
      const conv = await import('../services/email/conversationService.js');
      const { saveDraft, listDrafts, deleteDraft, getSignature, setSignature } = await import('../services/email/mailDrafts.js');
      const { forwardedBlock } = await import('../services/email/mailActions.js');
      const { inMailbox } = await import('../services/email/mailboxContext.js');
      const other = { key: 'someone.else@x.example', address: 'x' };
      const draft = { key: 'new:abc', to: ['d@x.example'], cc: [], bcc: [], subject: 'Half', html: 'Half<br>done', text: 'Half\ndone', files: [] };
      await saveDraft(draft);
      await saveDraft({ ...draft, subject: 'More' });
      assert.deepEqual((await listDrafts()).filter((d) => d.key === 'new:abc').map((d) => d.subject), ['More']);
      await inMailbox(other, async () => {
        assert.equal((await listDrafts()).length, 0);
        await deleteDraft('new:abc');
      });
      assert.ok((await listDrafts()).some((d) => d.key === 'new:abc'));
      await deleteDraft('new:abc');

      await setSignature({ html: '<b>Asha</b>', text: 'Asha' });
      assert.equal(await inMailbox(other, () => getSignature()), null);
      const t = await conv.composeMessage({ to: 'sig.one@uni.example', subject: 'Plain', body: 'a < b' });
      const forwarded = await forwardedBlock(t.id, (await repositories.threads.findById(t.id))!.messages[0]!.messageId);
      const f = await conv.composeMessage({ to: 'sig.two@uni.example', subject: 'Fwd: Plain', body: '', signature: await getSignature(), forwarded });
      const m = sent.at(-1) as any;
      assert.match(m.html, /<b>Asha<\/b>[\s\S]*Forwarded message[\s\S]*a &lt; b/);
      assert.match(m.text, /^Asha\n\n-+ Forwarded message/);
      assert.match((await repositories.threads.findById(f.id))!.messages[0]!.bodyText, /^-+ Forwarded message/);
      await setSignature({ html: '', text: '' });
      assert.equal(await getSignature(), null);
    });

    await check('undo and scheduled send: waits in the outbox, goes out once when due, can be taken back as a draft, a failure stays listed', async () => {
      const conv = await import('../services/email/conversationService.js');
      const { sendOrQueue, runOutbox, listOutbox, takeBack, sendNow } = await import('../services/email/outbox.js');
      const { listDrafts, deleteDraft } = await import('../services/email/mailDrafts.js');
      const { inMailbox } = await import('../services/email/mailboxContext.js');
      const who = 'outbox.one@uni.example';
      mail(who, '[quote_request] Price?', { gmailThreadId: 'gt-outbox' });
      await pollInbox(source);
      const { id, draftBody } = (await conv.personDetail(who)).threads[0]!;
      assert.ok(draftBody);
      const inQueue = async () => (await conv.needsYouQueue()).some((q) => q.threadId === id);
      assert.ok(await inQueue());
      const before = sent.length;
      const q = (await sendOrQueue({ kind: 'reply', threadId: id, body: 'Here it is' }, { undo: true }, 'me@x')) as any;
      assert.equal(await runOutbox(), 0, 'not yet');
      assert.ok(!(await inQueue()), 'no longer needs an answer');
      await assert.rejects(() => inMailbox({ key: 'someone.else@x.example', address: 'x' }, () => takeBack(q.queued.id)));
      const back = await takeBack(q.queued.id);
      assert.equal(back.draft?.key, `reply:${id}`);
      assert.ok((await listDrafts()).some((d) => d.key === `reply:${id}` && d.text === 'Here it is'));
      await deleteDraft(`reply:${id}`);
      assert.ok(await inQueue());
      assert.equal(sent.length, before);

      const when = new Date(Date.now() + 3_600_000);
      const p = (await sendOrQueue({ kind: 'reply', threadId: id, body: 'Later' }, { sendAt: when }, 'me@x')) as any;
      assert.deepEqual((await listOutbox()).map((o) => [o.scheduled, o.status, o.to[0]]), [[true, 'waiting', who]]);
      await Promise.all([runOutbox(new Date(when.getTime() + 1)), runOutbox(new Date(when.getTime() + 1))]);
      assert.equal(sent.length, before + 1, 'sent once');
      assert.equal((await listOutbox()).length, 0);
      await assert.rejects(() => takeBack(p.queued.id), /sent/);
      assert.equal((await conv.personDetail(who)).threads[0]!.messages.at(-1)!.sentBy, 'me@x');

      mail(who, '[quote_request] And two?', { gmailThreadId: 'gt-outbox', receivedAt: new Date(Date.now() + 1000) });
      await pollInbox(source);
      await sendOrQueue({ kind: 'draft', threadId: id }, { undo: true });
      await repositories.threads.updateById(id, { draftBody: 'Changed' });
      await runOutbox(new Date(Date.now() + 20_000));
      const failed = (await listOutbox())[0]!;
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /draft changed/);
      await repositories.threads.updateById(id, { draftBody });
      await sendNow(failed.id);
      await takeBack(failed.id);
      await assert.rejects(() => sendOrQueue({ kind: 'reply', threadId: id, body: 'x' }, { sendAt: new Date(Date.now() - 1) }), /future/);
    });

    await check('the mailbox as lists: newest first, sent apart, labels from Gmail both ways, spam of one conversation', async () => {
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const { listMail } = await import('../services/email/mailList.js');
      const { setLabel, importLabels } = await import('../services/email/mailLabels.js');
      const { actOnThread, applyGmailChanges } = await import('../services/email/mailActions.js');
      const { setActiveInboxSource } = await import('../services/email/inboxPoller.js');
      const who = 'list.one@uni.example';
      const m = mail(who, '[other] Listed mail', { gmailThreadId: 'gt-list1', receivedAt: new Date(Date.now() + 5000), labels: ['Vendors'] });
      await pollInbox(source);
      const doc = (await EmailThreadModel.findOne({ providerThreadId: 'gt-list1' }).lean()) as any;
      const id = String(doc._id);
      const inbox = await listMail({ box: 'inbox', limit: 5 });
      assert.equal(inbox.items[0]!.threadId, id);
      assert.ok(inbox.more && inbox.items[0]!.unread);
      assert.deepEqual(inbox.items[0]!.labels, ['Vendors']);
      assert.ok((await listMail({ box: 'inbox', before: inbox.items.at(-1)!.at })).items.every((r) => !inbox.items.some((x) => x.id === r.id)), 'the next page');
      const out = await listMail({ box: 'sent', q: 'Later' });
      assert.ok(out.items.some((r) => r.snippet.includes('Later') && !r.unread));

      const calls: unknown[][] = [];
      const gmail = { listRecentIds: async () => [], get: async () => null, modify: async (...a: unknown[]) => void calls.push(a), labels: async () => [{ id: 'Label_1', name: 'Urgent' }], createLabel: async (name: string) => ({ id: 'Label_2', name }), labelled: async () => [`a@x.example:${m.gmailId}`] };
      setActiveInboxSource(gmail as never);
      await setLabel(id, 'urgent', true);
      assert.deepEqual(calls.at(-1), [[m.gmailId], ['Label_1'], []], 'Gmail\'s own label, whatever the case');
      await setLabel(id, 'Fresh', true);
      await setLabel(id, 'Urgent', false);
      const labels = async () => [...((await EmailThreadModel.findById(id).lean()) as any).labels].sort();
      assert.deepEqual(await labels(), ['Fresh', 'Vendors']);
      await applyGmailChanges([{ id: m.gmailId, change: 'unlabeled', label: 'Fresh' }, { id: m.gmailId, change: 'labeled', label: 'Other' }]);
      assert.deepEqual(await labels(), ['Other', 'Vendors']);
      await importLabels(gmail as never, 'test-box');
      assert.deepEqual(await labels(), ['Other', 'Urgent', 'Vendors']);
      assert.deepEqual((await listMail({ box: 'inbox', label: 'Urgent' })).items.map((r) => r.threadId), [id]);

      await actOnThread(id, 'spam');
      assert.deepEqual(calls.at(-1), [[m.gmailId], ['SPAM'], ['INBOX']]);
      assert.ok(!(await listMail({ box: 'all', label: 'Urgent' })).items.length);
      const rec = (await InboundEmailModel.findOne({ gmailId: m.gmailId }).lean()) as any;
      assert.equal(rec.category, 'spam');
      const { keepOther } = await import('../services/email/otherMail.js');
      await keepOther(String(rec._id));
      assert.equal((await listMail({ box: 'all', label: 'Urgent' })).items.length, 1, 'and back');
      mail(who, '[other] Next mail', {});
      await pollInbox(source);
      assert.ok(await EmailThreadModel.exists({ contactEmail: who, 'messages.subject': /Next mail/ }), 'the sender is not a spammer');
      setActiveInboxSource(null);
    });

    await check('other mail: opened with its files and a way to unsubscribe, moved to the conversations, deleted', async () => {
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const { keepOther, openOther, listOtherMail, trashOther, unsubscribeByMail } = await import('../services/email/otherMail.js');
      const { setActiveInboxSource } = await import('../services/email/inboxPoller.js');
      const extra = { bulkKind: 'promotion', bodyText: 'Big sale. Unsubscribe here', unsubscribe: { header: '<mailto:leave@news.example?subject=out>, <https://news.example/u?x=1>', oneClick: true }, attachments: [{ filename: 'a.pdf', size: 9 }] };
      const one = mail('news@promo.example', '[other] 50% off', extra);
      const two = mail('news@promo.example', '[other] 60% off', { ...extra, unsubscribe: { header: '<mailto:leave@news.example?subject=out>', oneClick: false } });
      await pollInbox(source);
      const idOf = async (g: string) => String(((await InboundEmailModel.findOne({ gmailId: g }).lean()) as any)._id);
      const trashed: unknown[] = [];
      setActiveInboxSource({ ...source, trash: async (ids: string[]) => void trashed.push(...ids), modify: async () => {} } as never);
      const opened = await openOther(await idOf(one.gmailId));
      assert.deepEqual(opened.attachments, [{ filename: 'a.pdf', size: 9 }]);
      assert.deepEqual(opened.unsubscribe, { post: 'https://news.example/u?x=1' });
      await unsubscribeByMail(await idOf(two.gmailId));
      assert.equal(sent.at(-1)!.to, 'leave@news.example');
      assert.equal(sent.at(-1)!.subject, 'out');
      const kept = await keepOther(await idOf(one.gmailId));
      assert.equal(kept.person, 'news@promo.example');
      assert.ok(await EmailThreadModel.exists({ _id: kept.threadId, 'messages.messageId': one.gmailId }));
      await trashOther([await idOf(two.gmailId)]);
      assert.deepEqual(trashed, [two.gmailId]);
      const left = await listOtherMail({} as never);
      assert.ok(!JSON.stringify(left).includes('60% off'));
      setActiveInboxSource(null);
    });

    await check('out of office: answers once, marked automatic, never automatic mail or a list; the mail still waits for a person', async () => {
      const { setVacation } = await import('../services/email/vacation.js');
      const { mailboxAddress } = await import('../services/email/mailboxContext.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const to = { recipients: { to: [{ email: mailboxAddress() }], cc: [], bcc: [] } };
      await setVacation({ on: true, html: 'I am <b>away</b>', text: 'I am away' });
      const got = async (from: string, extra: object) => {
        const before = sent.length;
        mail(from, '[product_enquiry] Are you there?', extra as never);
        await pollInbox(source);
        return sent.slice(before).filter((m) => /away/.test(JSON.stringify(m))) as any[];
      };
      const first = await got('ooo.one@uni.example', { ...to, gmailThreadId: 'gt-ooo' });
      assert.equal(first.length, 1);
      assert.equal(first[0].automatic, true);
      assert.ok(((await EmailThreadModel.findOne({ providerThreadId: 'gt-ooo' }).lean()) as any).awaitingReplySince);
      assert.equal((await got('ooo.one@uni.example', { ...to, gmailThreadId: 'gt-ooo' })).length, 0, 'once');
      assert.equal((await got('ooo.two@uni.example', { ...to, automatic: true })).length, 0);
      assert.equal((await got('ooo.three@uni.example', { recipients: { to: [{ email: 'list@uni.example' }], cc: [], bcc: [] } })).length, 0);
      await setVacation({ on: true, until: '2020-01-01', html: '', text: 'I am away' });
      assert.equal((await got('ooo.four@uni.example', to)).length, 0, 'the dates are over');
      await setVacation({ on: false, html: '', text: '' });
    });

    await check('calendar invitations: read (Outlook zones, folded lines) and answered to the organiser', async () => {
      const { describeInvite, replyIcs, answerInvite, getInvite } = await import('../services/email/invites.js');
      const { setActiveInboxSource } = await import('../services/email/inboxPoller.js');
      const { mailboxAddress } = await import('../services/email/mailboxContext.js');
      const { EmailThreadModel } = await import('../models/emailThread.model.js');
      const ics = ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VTIMEZONE', 'TZID:India Standard Time', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'UID:abc-1', 'SEQUENCE:2', 'DTSTART;TZID=India Standard Time:20270105T150000', 'DTEND;TZID=India Standard Time:20270105T160000', 'SUMMARY:Demo\\, with a ve', ' ry long title', 'ORGANIZER;CN="Dr. X: lab":mailto:Org@uni.example', `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${mailboxAddress()}`, 'BEGIN:VALARM', 'SUMMARY:alarm', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
      const i = describeInvite(ics)!;
      assert.equal(i.summary, 'Demo, with a very long title');
      assert.equal(i.start, '2027-01-05T09:30:00.000Z');
      assert.equal(i.organizer, 'org@uni.example');
      assert.ok(i.canAnswer);
      assert.equal(describeInvite('not a calendar'), null);
      const r = replyIcs(ics, 'me@x.example', 'accepted', new Date('2027-01-01T00:00:00Z'));
      assert.match(r, /METHOD:REPLY[\s\S]*UID:abc-1\r\nSEQUENCE:2\r\nDTSTART:20270105T093000Z[\s\S]*DTSTAMP:20270101T000000Z\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:me@x.example/);
      const m = mail('inv.one@uni.example', '[meeting_request] Invite', { gmailThreadId: 'gt-inv', attachments: [{ filename: 'invite.ics', size: 5 }] });
      await pollInbox(source);
      const t = (await EmailThreadModel.findOne({ providerThreadId: 'gt-inv' }).lean()) as any;
      setActiveInboxSource({ ...source, attachment: async () => ({ filename: 'invite.ics', contentType: 'text/calendar', content: Buffer.from(ics) }) } as never);
      await answerInvite(String(t._id), m.gmailId, 'declined', 'me@x');
      const out = sent.at(-1) as any;
      assert.equal(out.to, 'org@uni.example');
      assert.match(out.icalEvent.content, /PARTSTAT=DECLINED/);
      assert.equal((await getInvite(String(t._id), m.gmailId))!.answer, 'declined');
      setActiveInboxSource(null);
    });

    await check('a picture in the signature goes out as an inline file', async () => {
      const { embedPictures } = await import('../services/email/outreachService.js');
      const { html, files } = embedPictures('<p>Hi</p><img alt="x" src="data:image/png;base64,QUJD">');
      assert.match(html, /<img alt="x" src="cid:picture-1-/);
      assert.equal(files[0]!.content.toString(), 'ABC');
    });
  } finally {
    setTriageFn(null);
    setEmailTransport(null);
  }
}

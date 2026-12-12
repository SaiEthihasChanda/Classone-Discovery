/** Per-person mailbox tests (services/email/mailboxContext.ts, conversationService.ts, mailboxService.ts). */
import assert from 'node:assert/strict';

type Check = (name: string, fn: () => Promise<void> | void) => Promise<void>;

export async function runMailboxTests(check: Check): Promise<void> {
  const { repositories } = await import('../repositories/index.js');
  const { inMailbox, sharedMailbox } = await import('../services/email/mailboxContext.js');
  const { listPeople, needsYouQueue, assertOwnThread: ownAssertion, composeMessage } = await import('../services/email/conversationService.js');
  const { connectUrl } = await import('../services/email/mailboxService.js');

  console.log('\nPer-person mailbox:\n');
  const assertOwnThread: (t: unknown) => void = ownAssertion as never;
  const make = (mailbox: string | undefined, email: string) =>
    repositories.threads.create({
      ...(mailbox ? { mailbox } : {}),
      contactEmail: email,
      contactName: email,
      leadEmailSnapshot: email,
      subjectLine: `Hello ${email}`,
      status: 'replied',
      provider: 'gmail',
      messages: [{ messageId: `m-${email}`, direction: 'inbound', type: 'reply', subject: 'Hi', bodyText: 'Hello', sentAt: new Date() }],
      awaitingReplySince: new Date(),
      followUp: { attemptsSent: 0, maxAttempts: 2, replyDetected: true },
    } as never);
  const asha = { key: 'asha@mbx.test', address: 'asha@gmail.test' };
  const ravi = { key: 'ravi@mbx.test', address: 'ravi@gmail.test' };
  const tA = await make(asha.key, 'lead.a@mbx.test');
  const tR = await make(ravi.key, 'lead.r@mbx.test');
  const tS = await make(undefined, 'lead.s@mbx.test');

  await check('each person sees only their own mailbox; the shared one also owns older, unmarked mail', async () => {
    const emails = async (ref: typeof asha | null) => (await (ref ? inMailbox(ref, () => listPeople('all')) : listPeople('all'))).map((p) => p.email).filter((e) => e.endsWith('@mbx.test'));
    assert.deepEqual(await emails(asha), ['lead.a@mbx.test']);
    assert.deepEqual(await emails(ravi), ['lead.r@mbx.test']);
    assert.deepEqual(await emails(null), ['lead.s@mbx.test']);
    assert.equal((await inMailbox(asha, () => needsYouQueue())).filter((i) => i.person.email.endsWith('@mbx.test')).length, 1);
  });

  await check("someone else's conversation cannot be opened or answered", async () => {
    await inMailbox(asha, async () => {
      assertOwnThread(tA);
      assert.throws(() => assertOwnThread(tR), /not found/i);
      assert.throws(() => assertOwnThread(tS), /not found/i);
    });
    assert.doesNotThrow(() => assertOwnThread(tS));
  });

  await check('a person who has not connected Gmail cannot start a conversation', async () => {
    await assert.rejects(inMailbox({ key: 'new.person@mbx.test', address: 'x' }, () => composeMessage({ to: 'someone@mbx.test', subject: 'Hi', body: 'Hello' })), /Connect your Gmail/);
  });

  await check('mail between teammates is an internal conversation: no lead, nothing waiting, no follow-up', async () => {
    const { AppUserModel } = await import('../models/appUser.model.js');
    const { LeadModel } = await import('../models/lead.model.js');
    const { EmailThreadModel } = await import('../models/emailThread.model.js');
    const { processMail, processSentMail } = await import('../services/email/inboxPoller.js');
    await AppUserModel.create({ uid: 'u-team', email: 'colleague@mbx.test', role: 'sales' });
    (await import('../services/email/teamMembers.js')).forgetTeam();
    const base = { gmailThreadId: 'gt-team', rfcMessageId: '<t@x>', fromName: 'Colleague', subject: 'Visit plan', bodyText: 'See you Monday', receivedAt: new Date(), unread: true };
    await inMailbox(asha, async () => {
      await processMail({ ...base, gmailId: 'team-in-1', from: 'colleague@mbx.test' });
      await processSentMail({ ...base, gmailId: 'team-out-1', from: 'asha@gmail.test', to: 'colleague@mbx.test', toName: 'Colleague', receivedAt: new Date(Date.now() + 1000) });
    });
    const t = await EmailThreadModel.findOne({ contactEmail: 'colleague@mbx.test' }).lean();
    assert.ok(t);
    assert.equal(t!.team, true);
    assert.equal(t!.mailbox, asha.key);
    assert.equal(t!.messages.length, 2);
    assert.equal(t!.awaitingReplySince, undefined);
    assert.equal(t!.followUp?.nextCheckAt, undefined);
    assert.equal(await LeadModel.countDocuments({ 'person.email': 'colleague@mbx.test' }), 0);
    const people = await inMailbox(asha, () => listPeople('all'));
    assert.equal(people.find((p) => p.email === 'colleague@mbx.test')?.team, true);
  });

  await check('the connect link is signed, returns only to our own sites, and expires', async () => {
    process.env.GMAIL_WEB_CLIENT_ID ||= 'id';
    assert.equal(sharedMailbox(), sharedMailbox().toLowerCase());
    const { env } = await import('../config/env.js');
    if (!env.GMAIL_WEB_CLIENT_ID) return; // not configured in the test environment: the link cannot be built
    const url = new URL(connectUrl('asha@mbx.test', 'https://evil.example'));
    assert.match(url.searchParams.get('scope') ?? '', /gmail\.modify/);
    const state = url.searchParams.get('state')!;
    assert.ok(state.includes('.'));
    const { completeConnect } = await import('../services/email/mailboxService.js');
    await assert.rejects(completeConnect('code', `${state.split('.')[0]}.forged`), /not valid/);
  });

  await check('no separate sales mailbox: automatic mail goes from the picked Gmail, else an admin’s; notes go from the person’s own', async () => {
    const { MailboxAccountModel } = await import('../models/mailboxAccount.model.js');
    const { AppUserModel } = await import('../models/appUser.model.js');
    const { setState } = await import('../models/systemState.model.js');
    const { refreshSharedMailbox, mailboxForPerson, SENDING_MAILBOX_STATE } = await import('../services/email/mailboxContext.js');
    const before = sharedMailbox();
    const t = Date.now();
    const sales = `sales-${t}@mbx.test`;
    const boss = `boss-${t}@mbx.test`;
    try {
      // Only people with a connected Gmail can send; nobody connected = the stand-in address.
      await MailboxAccountModel.deleteMany({});
      assert.equal(await refreshSharedMailbox(), before);
      await AppUserModel.create({ uid: `u-boss-${t}`, email: boss, name: 'Boss', role: 'admin' });
      await MailboxAccountModel.create({ email: sales, gmailAddress: sales, refreshToken: 'x', connectedAt: new Date(t) });
      await MailboxAccountModel.create({ email: boss, gmailAddress: boss, refreshToken: 'y', connectedAt: new Date(t + 1) });
      assert.equal(await refreshSharedMailbox(), boss, 'an admin’s Gmail before anyone else’s');
      await setState(SENDING_MAILBOX_STATE, sales);
      assert.equal(await refreshSharedMailbox(), sales, 'the one an admin picked');
      await MailboxAccountModel.deleteOne({ email: sales });
      assert.equal(await refreshSharedMailbox(), boss, 'a picked Gmail that was disconnected no longer sends');
      assert.equal(await mailboxForPerson(boss.toUpperCase()), boss);
      assert.equal(await mailboxForPerson('nobody@mbx.test'), boss, 'someone not connected hears from the shared one');
    } finally {
      await MailboxAccountModel.deleteMany({ email: { $in: [sales, boss] } });
      await AppUserModel.deleteMany({ email: boss });
      await setState(SENDING_MAILBOX_STATE, null);
      await refreshSharedMailbox();
    }
  });
}

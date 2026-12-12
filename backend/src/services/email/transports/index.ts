import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { env } from '../../../config/env.js';
import { EtherealTransport } from './etherealTransport.js';
import { GmailTransport } from './gmailTransport.js';
import { ApiError } from '../../../middleware/errorHandler.js';
import { AppUserModel } from '../../../models/appUser.model.js';
import { MailboxAccountModel } from '../../../models/mailboxAccount.model.js';
import { clientForToken } from '../mailboxService.js';
import { mailboxForPerson, sharedMailbox } from '../mailboxContext.js';
import type { EmailMessage, EmailSendResult, EmailTransport } from './types.js';

export type { EmailMessage, EmailSendResult, EmailTransport } from './types.js';

let cached: EmailTransport | null = null;
/** Set by tests: every send goes to it, whichever mailbox it is from. */
let override: EmailTransport | null = null;

/**
 * Domains reserved for examples and testing (RFC 2606 / 6761): mail to them can never arrive, so it is
 * never sent — demo and test data use them, and a send would only bounce back into the sales inbox.
 */
const RESERVED = /@(?:[^@]+\.)?(?:example\.(?:com|org|net|edu)|[^@]+\.(?:test|example|invalid|localhost))$/i;
export const isReservedAddress = (to: string) => RESERVED.test(to.trim());

/** The logo team emails show at the top (cid:classone-discovery-logo in services/email/replyWatch.ts shell). */
const LOGO_CID = 'classone-discovery-logo';
let logo: Buffer | null | undefined;
function logoAttachment(): EmailMessage['attachments'] {
  if (logo === undefined) {
    try {
      logo = fs.readFileSync(fileURLToPath(new URL('../../../assets/brand/lockup-email.png', import.meta.url)));
    } catch {
      logo = null;
    }
  }
  return logo ? [{ filename: 'classone-discovery.png', content: logo, contentType: 'image/png', cid: LOGO_CID }] : [];
}

/** Wraps a transport so reserved addresses are dropped (logged) instead of sent, and the logo rides along where used. */
function guarded(t: EmailTransport): EmailTransport {
  return {
    name: t.name,
    async send(m: EmailMessage): Promise<EmailSendResult> {
      if (isReservedAddress(m.to)) {
        console.log(`[email] not sent to ${m.to} — a reserved example/test address`);
        return { providerMessageId: `skipped-${Date.now()}` };
      }
      const real = (list?: string[]) => list?.filter((a) => !isReservedAddress(a));
      if (m.alsoTo ?? m.cc ?? m.bcc) m = { ...m, alsoTo: real(m.alsoTo), cc: real(m.cc), bcc: real(m.bcc) };
      if (m.html?.includes(`cid:${LOGO_CID}`) && !m.attachments?.some((a) => a.cid === LOGO_CID)) {
        m = { ...m, attachments: [...(m.attachments ?? []), ...logoAttachment()!] };
      }
      return t.send(m);
    },
  };
}

/**
 * Mail about no one in particular. With Gmail it goes out from the shared mailbox (mailboxContext.sharedMailbox:
 * a connected person's Gmail), looked up at each send so a change of sending mailbox applies at once.
 */
export function getEmailTransport(): EmailTransport {
  if (cached) return cached;
  cached = env.EMAIL_PROVIDER === 'gmail' ? { name: 'gmail', send: async (m) => (await getTransportFor(sharedMailbox())).send(m) } : guarded(new EtherealTransport());
  return cached;
}

/**
 * The transport for a conversation's mailbox: a person's own connected Gmail (unset = the shared one). A
 * person who has not connected Gmail cannot send — never fall back to another address on their behalf.
 */
export async function getTransportFor(mailbox: string | undefined): Promise<EmailTransport> {
  if (override) return override;
  if (env.EMAIL_PROVIDER !== 'gmail') return getEmailTransport();
  const key = mailbox ?? sharedMailbox();
  const acc = await MailboxAccountModel.findOne({ email: key }).lean();
  if (!acc) throw new ApiError(409, key === sharedMailbox() ? 'No Gmail is connected to send from: connect one in Conversations.' : 'Connect your Gmail first: this mailbox is not connected.');
  const user = await AppUserModel.findOne({ email: mailbox }, { name: 1 }).lean();
  return guarded(new GmailTransport({ auth: () => clientForToken(acc.refreshToken), address: acc.gmailAddress, name: user?.name || acc.gmailAddress }));
}

/** For a note to one person (run finished, alerts, their visits): from their own Gmail to themselves, else from the shared mailbox. */
export async function senderFor(person: string | undefined): Promise<EmailTransport> {
  return getTransportFor(await mailboxForPerson(person));
}

/** Test seam (tests see every message, reserved addresses included). */
export function setEmailTransport(transport: EmailTransport | null): void {
  cached = override = transport;
}

/**
 * Real send via the Gmail API (not raw SMTP) — composed with nodemailer's
 * MailComposer so the MIME message (headers, threading, HTML+text parts) is
 * built the same well-tested way as the Ethereal transport, then handed to
 * Gmail as a base64url `raw` message per Google's API.
 *
 * Needs OAuth: GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN. The refresh token comes
 * from running `npm run gmail:auth` once — see `scripts/gmailAuth.ts`.
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { google } from 'googleapis';
import MailComposer from 'nodemailer/lib/mail-composer';
import { env } from '../../../config/env.js';
import type { EmailMessage, EmailSendResult, EmailTransport } from './types.js';

export function oauthClient() {
  if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET || !env.GMAIL_REFRESH_TOKEN) {
    throw new Error(
      'Gmail is not configured — set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN. ' +
        'Run `npm run gmail:auth` once the client id/secret are set to obtain the refresh token.',
    );
  }
  const client = new google.auth.OAuth2(env.GMAIL_CLIENT_ID, env.GMAIL_CLIENT_SECRET);
  client.setCredentials({ refresh_token: env.GMAIL_REFRESH_TOKEN });
  return client;
}

/** Above this the mail goes through Gmail's upload endpoint: the plain one refuses large bodies. */
const PLAIN_SEND_MAX = 3 * 1024 * 1024;

async function buildMessage(message: EmailMessage, messageId: string, own?: { address: string; name?: string }): Promise<Buffer> {
  const mail = new MailComposer({
    messageId,
    from: own ? { name: own.name ?? own.address, address: own.address } : `"${env.EMAIL_FROM_NAME}" <${env.EMAIL_FROM_ADDRESS}>`,
    to: [message.to, ...(message.alsoTo ?? [])],
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    text: message.text,
    html: message.html,
    inReplyTo: message.inReplyToMessageId,
    attachments: message.attachments,
    icalEvent: message.icalEvent,
    headers: { 'X-ClassOne-App': '1', ...(message.automatic ? { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' } : {}), ...(message.listUnsubscribe ? { 'List-Unsubscribe': message.listUnsubscribe } : {}), ...(message.internal ? { 'X-ClassOne-Notice': 'internal' } : {}) },
    references: message.references?.join(' '),
  });
  const node = mail.compile();
  // Gmail reads the recipients from the headers (and removes Bcc before delivering): without this the Bcc people get nothing.
  node.keepBcc = true;
  return (await node.build()) as Buffer;
}

export class GmailTransport implements EmailTransport {
  readonly name = 'gmail' as const;

  /** Without options: the shared mailbox from .env. With them: one person's own Gmail. */
  constructor(private readonly own?: { auth: () => ReturnType<typeof oauthClient>; address: string; name?: string }) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const auth = this.own ? this.own.auth() : oauthClient();
    const gmail = google.gmail({ version: 'v1', auth });
    // Our own Message-ID, so the next message's In-Reply-To can point at it even if reading it back fails.
    const domain = (this.own?.address ?? env.EMAIL_FROM_ADDRESS).split('@')[1] ?? 'classone.local';
    const ourMessageId = `<${randomUUID()}@${domain}>`;
    const mime = await buildMessage(message, ourMessageId, this.own);
    const inThread = message.threadId ? { threadId: message.threadId } : {};
    const response = await (mime.length > PLAIN_SEND_MAX
      ? gmail.users.messages.send({ userId: 'me', requestBody: inThread, media: { mimeType: 'message/rfc822', body: Readable.from(mime) } })
      : gmail.users.messages.send({ userId: 'me', requestBody: { raw: mime.toString('base64url'), ...inThread } }));
    const id = response.data.id ?? '';
    // Gmail may rewrite Message-ID; read back the one it actually sent (needs the read scope — best effort).
    let rfcMessageId = ourMessageId;
    try {
      const sent = await gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['Message-ID'] });
      rfcMessageId = sent.data.payload?.headers?.find((h) => h.name?.toLowerCase() === 'message-id')?.value ?? ourMessageId;
    } catch {
      // Send-only token: keep ours.
    }
    return { providerMessageId: id, threadId: response.data.threadId ?? undefined, rfcMessageId };
  }
}

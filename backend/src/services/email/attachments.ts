/**
 * Files on mails.
 *
 * Sending: the browser uploads each file on its own (`saveUpload`); it waits on the server under the
 * uploader's mailbox until the mail that names it is sent, or 30 days pass. Uploads are read back only by the
 * mailbox that made them.
 *
 * Receiving: only a file's name and size are stored with a message. The file itself stays in Gmail and is
 * fetched when someone downloads it (`fetchAttachment`).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '../../middleware/errorHandler.js';
import { repositories } from '../../repositories/index.js';
import { assertOwnThread } from './conversationService.js';
import { attachmentFromMailbox } from './inboxPoller.js';
import { mailboxKey } from './mailboxContext.js';
import type { EmailMessage } from './transports/index.js';

export type MailFile = NonNullable<EmailMessage['attachments']>[number];

/** Gmail's own limit for the files on one mail. */
export const MAX_MAIL_BYTES = 25 * 1024 * 1024;
/** Long enough for a saved draft to be finished. */
const KEEP_MS = 30 * 24 * 3_600_000;
const DIR = path.resolve('data', 'mail-uploads');

interface UploadMeta {
  mailbox: string;
  filename: string;
  contentType: string;
}

/** A plain file name: no folders, no control characters. */
const cleanName = (name: string): string => {
  // eslint-disable-next-line no-control-regex
  const base = name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  return base.slice(-180) || 'file';
};

export async function saveUpload(name: string, type: string, content: Buffer): Promise<{ id: string; filename: string; size: number }> {
  if (!content.length) throw new ApiError(400, 'That file is empty.');
  await fs.mkdir(DIR, { recursive: true, mode: 0o700 });
  await dropOldUploads();
  const id = randomUUID();
  const meta: UploadMeta = { mailbox: mailboxKey(), filename: cleanName(name), contentType: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream' };
  await fs.writeFile(path.join(DIR, id), content, { mode: 0o600 });
  await fs.writeFile(path.join(DIR, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
  return { id, filename: meta.filename, size: content.length };
}

/** The uploaded files a mail names, in order. */
export async function readUploads(ids: string[] = []): Promise<MailFile[]> {
  const files: MailFile[] = [];
  for (const id of ids) {
    const meta = await fs.readFile(path.join(DIR, `${id}.json`), 'utf8').then((t) => JSON.parse(t) as UploadMeta, () => null);
    if (!meta || meta.mailbox !== mailboxKey()) throw new ApiError(410, 'An attached file is no longer on the server. Remove it and attach it again.');
    files.push({ filename: meta.filename, contentType: meta.contentType, content: await fs.readFile(path.join(DIR, id)) });
  }
  assertSize(files);
  return files;
}

/** Name and size of uploaded files that are still here. */
export async function uploadInfo(ids: string[] = []): Promise<Array<{ id: string; name: string; size: number }>> {
  const out: Array<{ id: string; name: string; size: number }> = [];
  for (const id of ids) {
    const [f] = await readUploads([id]).catch(() => []);
    if (f) out.push({ id, name: f.filename, size: f.content.length });
  }
  return out;
}

export function assertSize(files: MailFile[]): void {
  if (files.reduce((n, f) => n + f.content.length, 0) > MAX_MAIL_BYTES) throw new ApiError(413, 'The attachments are over 25 MB together, more than Gmail can send. Share a link instead.');
}

export async function dropUploads(ids: string[] = []): Promise<void> {
  for (const id of ids) for (const f of [id, `${id}.json`]) await fs.rm(path.join(DIR, f), { force: true }).catch(() => {});
}

async function dropOldUploads(): Promise<void> {
  for (const f of await fs.readdir(DIR)) {
    const at = path.join(DIR, f);
    const s = await fs.stat(at).catch(() => null);
    if (s && Date.now() - s.mtimeMs > KEEP_MS) await fs.rm(at, { force: true });
  }
}

/** One file of one message, read from Gmail. Only from the signed-in person's own conversations. */
export async function fetchAttachment(threadId: string, messageId: string, index: number): Promise<MailFile> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  const listed = thread.messages.find((m) => m.messageId === messageId)?.attachments?.[index];
  if (!listed) throw ApiError.notFound('Attachment');
  const file = await attachmentFromMailbox(messageId, index, listed.filename);
  if (!file) throw new ApiError(404, 'This file is no longer in Gmail (the mail may have been deleted there).');
  return file;
}

/** Unsent mail being written (models/mailDraft.model.ts), the person's signature and their saved replies. All belong to the mailbox. */
import { MailDraftModel } from '../../models/mailDraft.model.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { getState, setState } from '../../models/systemState.model.js';
import { mailboxKey } from './mailboxContext.js';
import type { MailAddOn } from './outreachService.js';

export interface SavedDraft {
  key: string;
  threadId?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyAll?: boolean;
  subject: string;
  html: string;
  text: string;
  files: Array<{ id: string; name: string; size: number }>;
  /** Forwarding: the mail, which of its files go along, and enough of it to show. */
  forward?: { threadId: string; messageId: string; files: number[]; subject: string; preview: string; attachments: Array<{ filename: string; size?: number }> };
  updatedAt?: Date;
}

const view = (d: any): SavedDraft => ({
  key: d.key,
  threadId: d.threadId ?? undefined,
  to: d.to ?? [],
  cc: d.cc ?? [],
  bcc: d.bcc ?? [],
  replyAll: d.replyAll ?? undefined,
  subject: d.subject ?? '',
  html: d.html ?? '',
  text: d.text ?? '',
  files: (d.files ?? []).map((f: any) => ({ id: f.id, name: f.name, size: f.size })),
  forward: d.forward ?? undefined,
  updatedAt: d.updatedAt,
});

/** Every saved draft, newest first, with who a reply is to. */
export async function listDrafts(): Promise<Array<SavedDraft & { person?: string }>> {
  const docs = await MailDraftModel.find({ mailbox: mailboxKey() }).sort({ updatedAt: -1 }).limit(200).lean();
  const threads = await EmailThreadModel.find(
    { _id: { $in: docs.flatMap((d) => (d.threadId ? [d.threadId] : [])) } },
    { contactEmail: 1, leadEmailSnapshot: 1, subjectLine: 1 },
  ).lean();
  const byId = new Map(threads.map((t) => [String(t._id), t]));
  return docs.map((d) => {
    const t = d.threadId ? byId.get(d.threadId) : undefined;
    return { ...view(d), ...(t ? { person: t.contactEmail ?? t.leadEmailSnapshot, subject: t.subjectLine } : {}) };
  });
}

/** Replies being written, by conversation. */
export async function replyDrafts(threadIds: string[]): Promise<Map<string, SavedDraft>> {
  const docs = await MailDraftModel.find({ mailbox: mailboxKey(), key: { $in: threadIds.map((id) => `reply:${id}`) } }).lean();
  return new Map(docs.map((d) => [d.key.slice('reply:'.length), view(d)]));
}

export async function saveDraft(draft: Omit<SavedDraft, 'updatedAt'>): Promise<void> {
  const { key, ...rest } = draft;
  await MailDraftModel.updateOne({ mailbox: mailboxKey(), key }, { $set: rest }, { upsert: true });
}

export async function deleteDraft(key: string): Promise<void> {
  await MailDraftModel.deleteOne({ mailbox: mailboxKey(), key });
}

// --- Signature --------------------------------------------------------------------------------------

const signatureKey = () => `mailSignature:${mailboxKey()}`;

export async function getSignature(): Promise<MailAddOn | null> {
  const s = await getState<MailAddOn>(signatureKey());
  return s && (s.text?.trim() || /<img/i.test(s.html)) ? s : null;
}

export async function setSignature(signature: MailAddOn): Promise<void> {
  await setState(signatureKey(), signature);
}

// --- Saved replies ----------------------------------------------------------------------------------

/** Text someone sends often, put into a mail with two clicks. */
export interface SavedReply extends MailAddOn {
  name: string;
}
const repliesKey = () => `mailSavedReplies:${mailboxKey()}`;

export const getSavedReplies = async (): Promise<SavedReply[]> => (await getState<SavedReply[]>(repliesKey())) ?? [];
export const setSavedReplies = (list: SavedReply[]): Promise<unknown> => setState(repliesKey(), list);

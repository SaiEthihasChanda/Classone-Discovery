/** Labels on conversations: the mailbox's own Gmail labels, kept the same here and there. */
import { ApiError } from '../../middleware/errorHandler.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { getState, setState } from '../../models/systemState.model.js';
import { repositories } from '../../repositories/index.js';
import { assertOwnThread } from './conversationService.js';
import { currentSource, type InboxSource } from './inboxPoller.js';
import { inGmail } from './mailActions.js';
import { mailboxFilter } from './mailboxContext.js';

export async function listLabels(): Promise<string[]> {
  const [gmail, used] = await Promise.all([currentSource()?.labels?.().catch(() => []) ?? [], EmailThreadModel.distinct('labels', mailboxFilter()) as Promise<string[]>]);
  return [...new Set([...gmail.map((l) => l.name), ...used.filter(Boolean)])].sort((a, b) => a.localeCompare(b));
}

/** Puts a label on a conversation (creating it in Gmail if it is new), or takes it off. */
export async function setLabel(threadId: string, name: string, on: boolean): Promise<void> {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  const ids = thread.messages.map((m) => m.messageId);
  let label = name.trim();
  if (!label) throw new ApiError(400, 'Give the label a name.');
  await inGmail(async (s) => {
    if (!s.labels) return;
    let known = (await s.labels()).find((l) => l.name.toLowerCase() === label.toLowerCase());
    if (!known && on) known = await s.createLabel?.(label);
    if (!known) return;
    label = known.name;
    await s.modify?.(ids, on ? [known.id] : [], on ? [] : [known.id]);
  });
  await EmailThreadModel.updateOne({ _id: threadId }, on ? { $addToSet: { labels: label } } : { $pull: { labels: label } });
}

/** Once per mailbox: the labels already on its mail in Gmail. */
export async function importLabels(source: InboxSource, key: string): Promise<void> {
  const stateKey = `gmailLabels:${key}`;
  if (!source.labels || !source.labelled || (await getState<boolean>(stateKey))) return;
  for (const l of await source.labels()) {
    const ids = (await source.labelled(l.id)).flatMap((id) => [id, id.slice(id.lastIndexOf(':') + 1)]);
    for (let i = 0; i < ids.length; i += 500) {
      await EmailThreadModel.updateMany({ $and: [mailboxFilter(), { 'messages.messageId': { $in: ids.slice(i, i + 500) } }] }, { $addToSet: { labels: l.name } });
    }
  }
  await setState(stateKey, true);
}

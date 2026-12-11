/**
 * Keeps the app in step with the sales mailbox, both ways.
 *
 * Every INBOX_POLL_SECONDS:
 *  - Incoming (Primary inbox, not from us): find the conversation — their reply on
 *    a known Gmail thread, else their address matches a lead or contact — let the
 *    AI read it (inboundTriage.ts) and act: a reply draft waits in Conversations;
 *    an unsubscribe marks them do-not-contact; an out-of-office pushes the next
 *    follow-up past their return; any real reply stops the follow-ups. A stranger
 *    becomes a contact (shown in Conversations), and also a lead in To review when
 *    they're asking for something (an enquiry, quote, support or meeting).
 *  - Sent (written in Gmail itself, not through the app): recorded on that
 *    person's conversation, so Conversations shows both sides.
 * Nothing is ever sent from here.
 *
 * Every mail handled is kept in `inbound_emails` (both directions) — the
 * "already seen" record. A mail the AI couldn't read is kept as `failed` and
 * retried on later polls, up to MAX_ATTEMPTS. Needs gmail.readonly at least
 * (gmail.modify to also mark mail read in Gmail) — run `npm run gmail:auth`.
 */
import { escapeRegex } from '../../utils/regex.js';
import { getState, setState } from '../../models/systemState.model.js';
import { ApiError } from '../../middleware/errorHandler.js';
import { google, type gmail_v1 } from 'googleapis';
import addressparser from 'nodemailer/lib/addressparser';
import { env } from '../../config/env.js';
import { InboundEmailModel } from '../../models/inboundEmail.model.js';
import { LeadModel } from '../../models/lead.model.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { repositories } from '../../repositories/index.js';
import type { EmailThread, Lead } from '../../types/domain.js';
import { normalizeInstitutionKey, normalizeNameKey } from '../../utils/normalize.js';
import { touchContact } from '../../models/contact.model.js';
import { logActivity } from '../activity/activityService.js';
import { triageInbound, type TriageResult } from './inboundTriage.js';
import { oauthClient } from './transports/gmailTransport.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { clientForToken } from './mailboxService.js';
import { isTeamEmail } from './teamMembers.js';
import { applyGmailChanges } from './mailActions.js';
import { importLabels } from './mailLabels.js';
import { replyIfAway } from './vacation.js';
import { GROUP_MAX } from './outreachService.js';
import { classifyMail, isBounce, type MailCategory } from './mailClassifier.js';
import { ContactModel } from '../../models/contact.model.js';
import { inMailbox, mailboxAddress, mailboxFilter, mailboxKey, mailboxSince, sharedMailbox, type MailboxRef } from './mailboxContext.js';

const MAX_ATTEMPTS = 5;
const DRAFT_FIELDS = ['draftType', 'draftSubject', 'draftBody', 'draftModel', 'draftCreatedAt', 'draftIntent'];

export interface MailAddress {
  email: string;
  name?: string;
}

/** One mail as the poller needs it — what a Gmail message is parsed into. */
export interface RawMail {
  gmailId: string;
  gmailThreadId?: string;
  rfcMessageId?: string;
  from: string;
  fromName?: string;
  subject: string;
  bodyText: string;
  receivedAt: Date;
  /** Auto-Submitted / Precedence headers: an automatic message (out-of-office, list mail). */
  automatic?: boolean;
  /** Newsletters, notifications, service mail: Gmail's Promotions/Updates/Social/Forums tabs or mailing-list headers. */
  bulk?: boolean;
  /** Which kind of bulk mail: Promotions tab or list mail (promotion), Updates/Social/Forums (notification). */
  bulkKind?: 'promotion' | 'notification' | 'spam';
  /** Already read and archived in Gmail: someone dealt with it there, so nothing is drafted for it. */
  putAway?: boolean;
  /** Gmail's UNREAD label. Undefined = treat as unread. */
  unread?: boolean;
  /** Sent mail: the (first) recipient. */
  to?: string;
  toName?: string;
  /** Everyone it was addressed to. */
  recipients?: { to: MailAddress[]; cc: MailAddress[]; bcc: MailAddress[] };
  /** Message-IDs it answers (In-Reply-To, References): finds its conversation when Gmail split the thread. */
  references?: string[];
  attachments?: Array<{ filename: string; mimeType?: string; size?: number }>;
  /** Our own note to the team (X-ClassOne-Notice header): never a conversation. */
  internal?: boolean;
  /** Sent by this app (X-ClassOne-App): the app records it on its thread itself. */
  fromApp?: boolean;
  /** The person's own Gmail labels on it. */
  labels?: string[];
  /** The List-Unsubscribe header, and whether it can be done with one click. */
  unsubscribe?: { header: string; oneClick: boolean };
}

/** Something done to a message in Gmail itself. */
export interface GmailChange {
  id: string;
  change: 'read' | 'unread' | 'archived' | 'inbox' | 'trashed' | 'untrashed' | 'starred' | 'unstarred' | 'spam' | 'not_spam' | 'labeled' | 'unlabeled';
  /** labeled / unlabeled: which. */
  label?: string;
}

/** Where mail comes from — Gmail in the app, a fake in tests. */
export interface InboxSource {
  /** Recent incoming mail, wherever Gmail put it (inbox, archive, spam), newest first. */
  listRecentIds(): Promise<string[]>;
  /** Mail sent from the mailbox, newest first — optional (tests may leave it out). */
  listSentIds?(): Promise<string[]>;
  /** Mail in a dated window (catch-up and history import), all pages up to `cap`. Optional. */
  listIdsBetween?(folder: 'inbox' | 'sent', after: Date, before: Date | undefined, cap: number): Promise<string[]>;
  get(id: string): Promise<RawMail | null>;
  /** One file on a message: the `index`-th, or the one with that name when the order differs. Optional. */
  attachment?(id: string, index: number, filename: string): Promise<{ filename: string; contentType: string; content: Buffer } | null>;
  /** Marks messages read in the mailbox itself. Optional; best effort. */
  markRead?(ids: string[]): Promise<void>;
  /** Adds and removes Gmail labels. Optional. */
  modify?(ids: string[], add: string[], remove: string[]): Promise<void>;
  /** Moves messages to Gmail's Trash, or back out of it. Optional. */
  trash?(ids: string[], on: boolean): Promise<void>;
  /** What was done in Gmail since the given point (none = only where we are now). Optional. */
  changes?(since: string | undefined): Promise<{ point: string; changes: GmailChange[] }>;
  /** A message's HTML with its inline pictures, if it has any. Optional. */
  html?(id: string): Promise<string | null>;
  /** Where Gmail is now: changes whenever anything happens in the mailbox. Optional. */
  point?(): Promise<string>;
  /** The person's own labels; making one; the messages that carry one. Optional. */
  labels?(): Promise<Array<{ id: string; name: string }>>;
  createLabel?(name: string): Promise<{ id: string; name: string }>;
  labelled?(labelId: string): Promise<string[]>;
}

// --- Gmail ---------------------------------------------------------------------------------------

const decode = (data?: string | null) => (data ? Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') : '');

function partText(part: gmail_v1.Schema$MessagePart | undefined, mime: string): string {
  if (!part) return '';
  if (part.mimeType === mime && part.body?.data) return decode(part.body.data);
  for (const p of part.parts ?? []) {
    const t = partText(p, mime);
    if (t) return t;
  }
  return '';
}

const htmlToText = (html: string) =>
  html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/li)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');

/** Keeps only what they wrote this time: cuts the quoted history below "On … wrote:" and "> " lines. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const joined = `${line} ${lines[i + 1] ?? ''}`; // Gmail wraps "On …, X <x@y> wrote:" over two lines
    if (/^On .{4,200}wrote:\s*$/.test(line.trim()) || /^On .{4,200}wrote:\s*$/.test(joined.trim()) || /^-{2,}\s*(Original|Forwarded) Message/i.test(line) || (/^From: /.test(line) && /^(Sent|Date): /.test(lines[i + 1] ?? ''))) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const namedParts = (part: gmail_v1.Schema$MessagePart): gmail_v1.Schema$MessagePart[] => [...(part.filename ? [part] : []), ...(part.parts ?? []).flatMap(namedParts)];
const findPart = (part: gmail_v1.Schema$MessagePart, mime: string): gmail_v1.Schema$MessagePart | undefined => (part.mimeType === mime ? part : (part.parts ?? []).map((p) => findPart(p, mime)).find(Boolean));

/** Every part of a message that is a file, in the order attachments are listed and downloaded by. */
function fileParts(part: gmail_v1.Schema$MessagePart | undefined): gmail_v1.Schema$MessagePart[] {
  if (!part) return [];
  const files = namedParts(part);
  // Outlook's calendar invitations come without a file name.
  const calendar = files.some((f) => /\.ics$/i.test(f.filename ?? '')) ? undefined : findPart(part, 'text/calendar');
  return calendar && !files.includes(calendar) ? [...files, { ...calendar, filename: 'invite.ics' }] : files;
}

const attachmentsOf = (payload: gmail_v1.Schema$MessagePart | undefined): NonNullable<RawMail['attachments']> =>
  fileParts(payload).map((p) => ({ filename: p.filename!, mimeType: p.mimeType ?? undefined, size: p.body?.size ?? undefined }));

function parseFrom(header: string): { from: string; fromName?: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(header);
  if (m) return { from: m[2]!.trim().toLowerCase(), fromName: m[1]!.trim() || undefined };
  return { from: header.trim().toLowerCase() };
}

/** Every address in a To/Cc header; quoted names with commas and address groups included. */
export function parseAddresses(header: string | undefined): MailAddress[] {
  if (!header) return [];
  const seen = new Map<string, MailAddress>();
  for (const a of addressparser(header, { flatten: true })) {
    const email = a.address?.trim().toLowerCase();
    if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !seen.has(email)) seen.set(email, { email, name: a.name?.trim() || undefined });
  }
  return [...seen.values()];
}

/** Primary tab only: service notifications, newsletters and promotions are not sales conversations. */
const INBOX_FILTER = '-category:promotions -category:social -category:updates -category:forums';
/** Everything we received, archived mail included (Gmail leaves Spam and Trash out by itself). */
const RECEIVED = '-from:me -in:sent -in:drafts -in:chats';
const GMAIL_ID = /^[\da-f]{8,}$/i;
/** Pictures inside one mail, at most this much of them. */
const INLINE_MAX = 8 * 1024 * 1024;

/**
 * Reads one Gmail account. `prefix` namespaces its message ids (Gmail ids are only unique per account), so two
 * people's mailboxes never collide in the mail records; the shared mailbox keeps plain ids.
 */
export function gmailInboxSource(auth: ReturnType<typeof oauthClient> = oauthClient(), prefix = ''): InboxSource {
  const gmail = google.gmail({ version: 'v1', auth });
  const inner = gmailSource(gmail);
  if (!prefix) return inner;
  const strip = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  return {
    listRecentIds: async () => (await inner.listRecentIds()).map((id) => prefix + id),
    listSentIds: async () => (await inner.listSentIds!()).map((id) => prefix + id),
    listIdsBetween: async (folder, after, before, cap) => (await inner.listIdsBetween!(folder, after, before, cap)).map((id) => prefix + id),
    markRead: (ids) => inner.markRead!(ids.map(strip)),
    attachment: (id, index, filename) => inner.attachment!(strip(id), index, filename),
    modify: (ids, add, remove) => inner.modify!(ids.map(strip), add, remove),
    trash: (ids, on) => inner.trash!(ids.map(strip), on),
    html: (id) => inner.html!(strip(id)),
    point: () => inner.point!(),
    labels: () => inner.labels!(),
    createLabel: (name) => inner.createLabel!(name),
    labelled: async (id) => (await inner.labelled!(id)).map((m) => prefix + m),
    async changes(since) {
      const r = await inner.changes!(since);
      return { point: r.point, changes: r.changes.map((c) => ({ ...c, id: prefix + c.id })) };
    },
    async get(id) {
      const mail = await inner.get(strip(id));
      return mail ? { ...mail, gmailId: prefix + mail.gmailId } : null;
    },
  };
}

/** What a Gmail label being added or removed means here. */
const ADDED: Record<string, GmailChange['change']> = { UNREAD: 'unread', INBOX: 'inbox', TRASH: 'trashed', STARRED: 'starred', SPAM: 'spam' };
const REMOVED: Record<string, GmailChange['change']> = { UNREAD: 'read', INBOX: 'archived', TRASH: 'untrashed', STARRED: 'unstarred', SPAM: 'not_spam' };

function gmailSource(gmail: gmail_v1.Gmail): InboxSource {
  let known: { at: number; list: Array<{ id: string; name: string }> } | null = null;
  const labels = async (fresh = false) => {
    if (known && !fresh && Date.now() - known.at < 5 * 60_000) return known.list;
    const { data } = await gmail.users.labels.list({ userId: 'me' });
    known = { at: Date.now(), list: (data.labels ?? []).filter((l) => l.type === 'user' && l.id && l.name).map((l) => ({ id: l.id!, name: l.name! })) };
    return known.list;
  };
  const isOwnLabel = (id: string) => /^Label_/.test(id);
  /** Names of the person's own labels among these ids. */
  const labelNames = async (ids: string[]): Promise<string[]> => {
    const own = ids.filter(isOwnLabel);
    if (!own.length) return [];
    let list = await labels();
    if (own.some((id) => !list.some((l) => l.id === id))) list = await labels(true);
    return own.flatMap((id) => list.find((l) => l.id === id)?.name ?? []);
  };
  return {
    labels: () => labels(),
    async createLabel(name) {
      const { data } = await gmail.users.labels.create({ userId: 'me', requestBody: { name } });
      known = null;
      return { id: data.id!, name: data.name ?? name };
    },
    async labelled(labelId) {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const { data }: { data: gmail_v1.Schema$ListMessagesResponse } = await gmail.users.messages.list({ userId: 'me', labelIds: [labelId], maxResults: 500, pageToken });
        ids.push(...(data.messages ?? []).map((m) => m.id!));
        pageToken = data.nextPageToken ?? undefined;
      } while (pageToken && ids.length < 5000);
      return ids;
    },
    async point() {
      return String((await gmail.users.getProfile({ userId: 'me' })).data.historyId);
    },
    async listRecentIds() {
      // Primary tab only: service notifications, newsletters and promotions are not sales conversations.
      // Primary first; the other tabs (promotions, updates…) are listed separately so a burst of
      // newsletters can never push genuine mail off the page. They are kept as "Other mail".
      // Not only the inbox: a filter may have archived it, and Gmail's Spam is sometimes wrong.
      const [primary, other, spam] = await Promise.all([
        gmail.users.messages.list({ userId: 'me', q: `${RECEIVED} newer_than:2d ${INBOX_FILTER}`, maxResults: 50 }),
        gmail.users.messages.list({ userId: 'me', q: `${RECEIVED} newer_than:2d -(${INBOX_FILTER})`, maxResults: 50 }),
        gmail.users.messages.list({ userId: 'me', q: 'in:spam newer_than:30d', maxResults: 50 }),
      ]);
      return [...(primary.data.messages ?? []), ...(other.data.messages ?? []), ...(spam.data.messages ?? [])].map((m) => m.id!).filter(Boolean);
    },
    async listSentIds() {
      const res = await gmail.users.messages.list({ userId: 'me', q: 'in:sent newer_than:2d', maxResults: 50 });
      return (res.data.messages ?? []).map((m) => m.id!).filter(Boolean);
    },
    async listIdsBetween(folder, after, before, cap) {
      const sec = (d: Date) => Math.floor(d.getTime() / 1000);
      const range = `after:${sec(after)}${before ? ` before:${sec(before)}` : ''}`;
      // Every tab: promotions and notifications are kept too, sorted as "Other mail".
      const q = folder === 'inbox' ? `${RECEIVED} ${range}` : `in:sent ${range}`;
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const res = await gmail.users.messages.list({ userId: 'me', q, maxResults: 500, pageToken });
        ids.push(...(res.data.messages ?? []).map((m) => m.id!).filter(Boolean));
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken && ids.length < cap);
      return ids.slice(0, cap);
    },
    async markRead(ids) {
      if (!ids.length) return;
      await gmail.users.messages.batchModify({ userId: 'me', requestBody: { ids, removeLabelIds: ['UNREAD'] } });
    },
    async modify(ids, add, remove) {
      const real = ids.filter((id) => GMAIL_ID.test(id)).slice(-1000);
      if (real.length) await gmail.users.messages.batchModify({ userId: 'me', requestBody: { ids: real, addLabelIds: add, removeLabelIds: remove } });
    },
    async trash(ids, on) {
      for (const id of ids.filter((i) => GMAIL_ID.test(i))) {
        await (on ? gmail.users.messages.trash({ userId: 'me', id }) : gmail.users.messages.untrash({ userId: 'me', id })).catch((e: { code?: number | string }) => {
          if (Number(e?.code) !== 404) throw e; // already gone from Gmail
        });
      }
    },
    async changes(since) {
      const now = async () => ({ point: String((await gmail.users.getProfile({ userId: 'me' })).data.historyId), changes: [] as GmailChange[] });
      if (!since) return now();
      const changes: GmailChange[] = [];
      let point = since;
      let pageToken: string | undefined;
      try {
        do {
          const { data }: { data: gmail_v1.Schema$ListHistoryResponse } = await gmail.users.history.list({ userId: 'me', startHistoryId: since, historyTypes: ['labelAdded', 'labelRemoved', 'messageDeleted'], maxResults: 500, pageToken });
          const note = (id: string | null | undefined, change: GmailChange['change'] | undefined) => {
            if (id && change) changes.push({ id, change });
          };
          for (const h of data.history ?? []) {
            for (const e of h.labelsAdded ?? []) {
              for (const l of e.labelIds ?? []) note(e.message?.id, ADDED[l]);
              for (const label of await labelNames(e.labelIds ?? [])) if (e.message?.id) changes.push({ id: e.message.id, change: 'labeled', label });
            }
            for (const e of h.labelsRemoved ?? []) {
              for (const l of e.labelIds ?? []) note(e.message?.id, REMOVED[l]);
              for (const label of await labelNames(e.labelIds ?? [])) if (e.message?.id) changes.push({ id: e.message.id, change: 'unlabeled', label });
            }
            for (const e of h.messagesDeleted ?? []) note(e.message?.id, 'trashed');
          }
          point = data.historyId ?? point;
          pageToken = data.nextPageToken ?? undefined;
        } while (pageToken);
      } catch (error) {
        // Gmail keeps about a week of it: after a longer gap, start again from now.
        if (Number((error as { code?: number | string })?.code) === 404) return now();
        throw error;
      }
      return { point, changes };
    },
    async html(id) {
      if (!GMAIL_ID.test(id)) return null;
      const { data } = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      let out = partText(data.payload, 'text/html');
      if (!out) return null;
      let room = INLINE_MAX;
      for (const p of fileParts(data.payload)) {
        const cid = p.headers?.find((h) => h.name?.toLowerCase() === 'content-id')?.value?.replace(/[<>]/g, '');
        const size = p.body?.size ?? 0;
        if (!cid || !/^image\/(png|jpe?g|gif|webp)$/i.test(p.mimeType ?? '') || !out.includes(`cid:${cid}`) || size > room) continue;
        const file = p.body?.attachmentId ? (await gmail.users.messages.attachments.get({ userId: 'me', messageId: id, id: p.body.attachmentId })).data.data : p.body?.data;
        if (!file) continue;
        room -= size;
        out = out.split(`cid:${cid}`).join(`data:${p.mimeType};base64,${Buffer.from(file, 'base64url').toString('base64')}`);
      }
      return out;
    },
    async attachment(id, index, filename) {
      const res = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      const parts = fileParts(res.data.payload);
      const part = parts[index]?.filename === filename ? parts[index] : parts.find((p) => p.filename === filename);
      if (!part) return null;
      const data = part.body?.attachmentId ? (await gmail.users.messages.attachments.get({ userId: 'me', messageId: id, id: part.body.attachmentId })).data.data : part.body?.data;
      return { filename, contentType: part.mimeType ?? 'application/octet-stream', content: Buffer.from(data ?? '', 'base64url') };
    },
    async get(id) {
      const res = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      const msg = res.data;
      const headers = new Map((msg.payload?.headers ?? []).map((h) => [h.name?.toLowerCase() ?? '', h.value ?? '']));
      const { from, fromName } = parseFrom(headers.get('from') ?? '');
      const recipients = { to: parseAddresses(headers.get('to')), cc: parseAddresses(headers.get('cc')), bcc: parseAddresses(headers.get('bcc')) };
      const first = recipients.to[0];
      const plain = partText(msg.payload, 'text/plain') || htmlToText(partText(msg.payload, 'text/html')) || msg.snippet || '';
      return {
        gmailId: msg.id!,
        gmailThreadId: msg.threadId ?? undefined,
        rfcMessageId: headers.get('message-id') || undefined,
        from,
        fromName,
        subject: headers.get('subject') ?? '',
        bodyText: stripQuoted(plain),
        receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)) : new Date(),
        unread: (msg.labelIds ?? []).includes('UNREAD'),
        to: first?.email,
        toName: first?.name,
        recipients,
        references: `${headers.get('references') ?? ''} ${headers.get('in-reply-to') ?? ''}`.match(/<[^<>\s]+>/g) ?? undefined,
        attachments: attachmentsOf(msg.payload),
        internal: headers.has('x-classone-notice'),
        fromApp: headers.has('x-classone-app'),
        automatic: /auto-(replied|generated)/i.test(headers.get('auto-submitted') ?? '') || /^(bulk|list|junk)$/i.test(headers.get('precedence') ?? ''),
        bulkKind: bulkKindOf(msg.labelIds ?? [], headers),
        putAway: !(msg.labelIds ?? []).some((l) => l === 'INBOX' || l === 'UNREAD' || l === 'SENT'),
        labels: await labelNames(msg.labelIds ?? []),
        unsubscribe: headers.get('list-unsubscribe') ? { header: headers.get('list-unsubscribe')!, oneClick: /one-click/i.test(headers.get('list-unsubscribe-post') ?? '') } : undefined,
      };
    },
  };
}

/** Gmail's tab, else mailing-list headers: what kind of bulk mail this is, if it is any. */
function bulkKindOf(labels: string[], headers: Map<string, string>): RawMail['bulkKind'] {
  if (labels.includes('SPAM')) return 'spam';
  if (labels.includes('CATEGORY_PROMOTIONS')) return 'promotion';
  if (labels.some((l) => /^CATEGORY_(UPDATES|SOCIAL|FORUMS)$/.test(l))) return 'notification';
  if (headers.has('list-unsubscribe') || headers.has('list-id') || /^(bulk|list|junk)$/i.test(headers.get('precedence') ?? '')) return 'promotion';
  return undefined;
}

// --- Processing ----------------------------------------------------------------------------------

/** These make a stranger's mail worth a new lead (in To review), not just a contact. */
const ENQUIRY = new Set(['product_enquiry', 'quote_request', 'support_request', 'meeting_request']);
/** Messages that don't wait for an answer from us. */
const NO_ANSWER_INTENTS = new Set(['unsubscribe', 'out_of_office', 'not_interested']);

async function findLeadByEmail(email: string): Promise<Lead | null> {
  const doc = await LeadModel.findOne({ 'person.email': { $regex: `^${escapeRegex(email)}$`, $options: 'i' } }).sort({ createdAt: 1 }).lean();
  return doc ? repositories.leads.findById(String(doc._id)) : null;
}

async function createLeadFromMail(mail: RawMail, t: TriageResult, channel?: 'website'): Promise<Lead> {
  const name = t.contact.name || mail.fromName || mail.from.split('@')[0]!;
  return repositories.leads.create({
    status: 'pending_review',
    source: channel === 'website'
      ? { type: 'website_enquiry', sourceRecordId: mail.gmailId, discoveredAt: mail.receivedAt }
      : { type: 'inbound_email', sourceRecordId: mail.from, discoveredAt: mail.receivedAt },
    person: { name, normalizedNameKey: normalizeNameKey(name), email: mail.from, title: t.contact.title, phone: t.contact.phone },
    institution: {
      name: t.contact.institution,
      normalizedNameKey: t.contact.institution ? normalizeInstitutionKey(t.contact.institution) : undefined,
      department: t.contact.department,
    },
    research: { summary: `Wrote to us: ${t.summary}`, topics: [], recentPublications: [], recentGrants: [], instruments: [] },
    aiScoring: { recommendedProductIds: t.productIds },
    review: {},
    followUpStatusSummary: 'in_progress',
    tags: channel === 'website' ? ['inbound-enquiry', 'website-enquiry'] : ['inbound-enquiry'],
  });
}

/** The conversation a mail belongs to: its Gmail thread, else (no conversation id) the person's newest open one. */
async function findThread(gmailThreadId: string | undefined, email: string, references?: string[]): Promise<EmailThread | null> {
  if (gmailThreadId) {
    const t = await EmailThreadModel.findOne({ providerThreadId: gmailThreadId, ...mailboxFilter() }).sort({ updatedAt: -1 }).lean();
    if (t) return repositories.threads.findById(String(t._id));
    // Gmail splits a thread when the subject or the people change; the mail itself still says what it answers.
    if (references?.length) {
      const r = await EmailThreadModel.findOne({ 'messages.rfcMessageId': { $in: references }, ...mailboxFilter() }).sort({ updatedAt: -1 }).lean();
      if (r) return repositories.threads.findById(String(r._id));
    }
    return null; // a fresh Gmail conversation gets its own thread, so answers go back into it
  }
  const t = await EmailThreadModel.findOne({ $and: [{ $or: [{ contactEmail: email }, { leadEmailSnapshot: email }] }, mailboxFilter()], status: { $ne: 'closed' } }).sort({ updatedAt: -1 }).lean();
  return t ? repositories.threads.findById(String(t._id)) : null;
}

const addressed = (mail: RawMail) => mail.recipients ?? { to: mail.to ? [{ email: mail.to.toLowerCase(), name: mail.toName }] : [], cc: [], bcc: [] };

/** The recipients who are not us, not teammates and not automated addresses, in To, Cc, Bcc order. */
async function outsideRecipients(mail: RawMail): Promise<MailAddress[]> {
  const { to, cc, bcc } = addressed(mail);
  const out: MailAddress[] = [];
  for (const a of [...to, ...cc, ...bcc]) {
    if (a.email === mailboxAddress() || a.email === mailboxKey() || a.email === mail.from || out.some((o) => o.email === a.email)) continue;
    if ((await isTeamEmail(a.email)) || (await classifyMail({ from: a.email })).category !== 'genuine') continue;
    out.push(a);
  }
  return out;
}

const recipientFields = (mail: RawMail) => {
  const r = addressed(mail);
  return { to: r.to.map((a) => a.email), cc: r.cc.map((a) => a.email), ...(r.bcc.length ? { bcc: r.bcc.map((a) => a.email) } : {}) };
};

/** Records everyone on the mail on its message and conversation, so it shows under each of them. */
async function notePeople(threadId: string, mail: RawMail, inbound: boolean): Promise<void> {
  const set = Object.fromEntries(Object.entries(recipientFields(mail)).map(([k, v]) => [`messages.$.${k}`, v]));
  await EmailThreadModel.updateOne({ _id: threadId, 'messages.messageId': mail.gmailId }, { $set: set });
  const outside = await outsideRecipients(mail);
  const people = outside.length > GROUP_MAX ? [] : outside;
  const listed = people.map((p) => p.email);
  if (inbound && !(await isTeamEmail(mail.from))) listed.push(mail.from);
  if (!listed.length) return;
  await EmailThreadModel.updateOne({ _id: threadId }, { $addToSet: { participants: { $each: listed } } });
  for (const p of people) {
    const own = await findLeadByEmail(p.email);
    await touchContact(p.email, { name: own?.person.name ?? p.name, leadId: own?.id, lastMessageAt: mail.receivedAt });
  }
}

/** A team conversation that now has a customer on it becomes that customer's. */
async function handToCustomer(thread: EmailThread, customer: MailAddress): Promise<EmailThread> {
  const lead = await findLeadByEmail(customer.email);
  const t = await repositories.threads.updateById(
    thread.id,
    { contactEmail: customer.email, contactName: lead?.person.name ?? customer.name ?? customer.email, leadEmailSnapshot: customer.email, ...(lead ? { leadId: lead.id } : {}) },
    { unset: ['team'] },
  );
  return t ?? thread;
}

/** True when the sender is somebody else on this lead's conversation (a colleague in Cc), not the lead on a second address. */
function isSomeoneElse(mail: RawMail, thread: EmailThread | null, lead: Lead): boolean {
  const leadEmail = lead.person.email?.toLowerCase();
  if (!leadEmail || mail.from === leadEmail) return false;
  if (mail.fromName && normalizeNameKey(mail.fromName) === lead.person.normalizedNameKey) return false;
  const r = addressed(mail);
  if ([...r.to, ...r.cc].some((a) => a.email === leadEmail)) return true;
  // Answering us alone, but an earlier mail was addressed to them next to the lead.
  return Boolean(thread?.messages.some((m) => {
    const on = [...(m.to ?? []), ...(m.cc ?? []), ...(m.bcc ?? [])];
    return on.includes(mail.from) && (on.includes(leadEmail) || m.fromAddress === leadEmail);
  }));
}

async function newThread(email: string, name: string | undefined, lead: Lead | null, mail: RawMail, status: EmailThread['status']): Promise<EmailThread> {
  return repositories.threads.create({
    mailbox: mailboxKey(),
    leadId: lead?.id,
    contactEmail: email,
    contactName: lead?.person.name ?? name,
    leadEmailSnapshot: email,
    subjectLine: mail.subject || '(no subject)',
    status,
    provider: 'gmail',
    providerThreadId: mail.gmailThreadId,
    messages: [],
    followUp: { attemptsSent: 0, maxAttempts: env.FOLLOWUP_MAX_ATTEMPTS, replyDetected: status !== 'open' },
  });
}

/**
 * They wrote to us (a reply or a fresh email): nothing should still be chasing them. Their other
 * open outreach threads stop following up, and follow-up drafts waiting there are dropped.
 */
async function stopOtherFollowUps(threadId: string, email: string, leadId: string | undefined, now: Date): Promise<void> {
  const who = [{ contactEmail: email }, { leadEmailSnapshot: email }, ...(leadId ? [{ leadId }] : [])];
  const unsetDraft = Object.fromEntries(DRAFT_FIELDS.map((f) => [f, '']));
  const replied = { 'followUp.replyDetected': true, 'followUp.replyDetectedAt': now, 'followUp.replyDetectionMethod': 'gmail' };
  await EmailThreadModel.updateMany(
    { _id: { $ne: threadId }, $or: who, status: 'open' },
    { $set: { status: 'replied', ...replied }, $unset: { 'followUp.nextCheckAt': '' } },
  );
  await EmailThreadModel.updateMany(
    { _id: { $ne: threadId }, $or: who, status: 'draft', draftType: { $regex: '^follow_up' } },
    { $set: { status: 'replied', ...replied }, $unset: { ...unsetDraft, 'followUp.nextCheckAt': '' } },
  );
}

const ACTION_LABEL = {
  reply: 'Reply drafted — ready in Conversations',
  none: 'No reply needed',
  unsubscribe: 'Marked do-not-contact — no more outreach',
  ooo: 'Out of office — next follow-up moved past their return',
} as const;

/** Handles one incoming mail end to end. Throws on failure (the caller records it for a retry). */
/**
 * Mail between teammates (people who sign in here): shown in Conversations as a Team conversation, but it is
 * not a lead, is never triaged or answered by the AI, never waits on a reply and never gets follow-ups.
 */
async function recordTeamMail(mail: RawMail, direction: 'inbound' | 'outbound', other: string, otherName?: string): Promise<void> {
  let thread = await findThread(mail.gmailThreadId, other, mail.references);
  const customers = await outsideRecipients(mail);
  // A teammate writing on (or to) a customer's conversation: kept there, never turned into a team one.
  if (customers.length || (thread && !thread.team && !(await isTeamEmail(thread.contactEmail ?? thread.leadEmailSnapshot)))) {
    if (thread && customers[0] && (await isTeamEmail(thread.contactEmail ?? thread.leadEmailSnapshot))) thread = await handToCustomer(thread, customers[0]);
    if (!thread) thread = await newThread(customers[0]!.email, customers[0]!.name, await findLeadByEmail(customers[0]!.email), mail, 'replied');
    await repositories.threads.appendMessage(thread.id, {
      messageId: mail.gmailId,
      direction,
      type: direction === 'inbound' ? 'reply' : 'manual',
      subject: mail.subject || '(no subject)',
      bodyText: mail.bodyText || '(empty)',
      sentAt: mail.receivedAt,
      rfcMessageId: mail.rfcMessageId,
      ...(direction === 'inbound' ? { fromAddress: mail.from, readAt: mail.receivedAt } : { draftedBy: 'human' as const, sentBy: 'gmail' }),
      attachments: mail.attachments?.length ? mail.attachments : undefined,
    });
    // The teammate answered the customer: the conversation no longer waits for us.
    if (customers.length && thread.awaitingReplySince && mail.receivedAt >= new Date(thread.awaitingReplySince)) {
      await repositories.threads.updateById(thread.id, { status: 'replied' }, { unset: [...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt'] });
    }
    await notePeople(thread.id, mail, direction === 'inbound');
    await InboundEmailModel.updateOne(
      { gmailId: mail.gmailId },
      { $set: { ...mailFields(mail), direction, leadId: thread.leadId, threadId: thread.id, matchedBy: 'thread', action: 'From a teammate — added to the conversation', status: 'processed' }, $unset: { error: '', category: '' } },
      { upsert: true },
    );
    return;
  }
  if (!thread) thread = await newThread(other, otherName, null, mail, 'replied');
  await repositories.threads.appendMessage(thread.id, {
    messageId: mail.gmailId,
    direction,
    type: direction === 'inbound' ? 'reply' : 'manual',
    subject: mail.subject || '(no subject)',
    bodyText: mail.bodyText || '(empty)',
    sentAt: mail.receivedAt,
    rfcMessageId: mail.rfcMessageId,
    ...(direction === 'inbound' ? { fromAddress: mail.from } : { draftedBy: 'human' as const, sentBy: 'gmail' }),
    attachments: mail.attachments?.length ? mail.attachments : undefined,
    ...(direction === 'inbound' && mail.unread === false ? { readAt: mail.receivedAt } : {}),
  });
  await repositories.threads.updateById(thread.id, { team: true, status: 'replied', providerThreadId: thread.providerThreadId ?? mail.gmailThreadId, contactEmail: thread.contactEmail ?? other }, { unset: [...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt', 'followUp.nextCheckAt'] });
  await InboundEmailModel.updateOne(
    { gmailId: mail.gmailId },
    { $set: { ...mailFields(mail), from: other, direction, threadId: thread.id, matchedBy: 'contact', action: 'Team conversation', status: 'processed' }, $unset: { error: '' } },
    { upsert: true },
  );
}

/** A lead, or someone this mailbox has written to. */
async function isKnownPerson(email: string): Promise<boolean> {
  if (await findLeadByEmail(email)) return true;
  return Boolean(await EmailThreadModel.exists({ contactEmail: email, 'messages.direction': 'outbound', closedReason: { $ne: 'spam' }, ...mailboxFilter() }));
}

export async function processMail(mail: RawMail, opts: { history?: boolean; channel?: 'website'; genuine?: boolean } = {}): Promise<void> {
  const ours = mail.from === mailboxAddress();
  if (ours || mail.internal) {
    await InboundEmailModel.updateOne(
      { gmailId: mail.gmailId },
      { $set: { ...mailFields(mail), direction: 'inbound', status: 'ignored', action: ours ? 'Sent by us' : 'Team notification' } },
      { upsert: true },
    );
    return;
  }
  // Promotions, notifications and spam are kept as "Other mail" (readable in Conversations), never a conversation.
  const bulkKind = mail.bulkKind ?? (mail.bulk ? ('promotion' as const) : undefined);
  let sorted: { category: MailCategory; reason: string } = opts.channel === 'website' || opts.genuine ? { category: 'genuine', reason: '' } : await classifyMail({ from: mail.from, bulkKind });
  // Group mail often arrives through a mailing list: on a conversation we have written in, it is not a newsletter.
  if (sorted.category !== 'genuine' && bulkKind && (await classifyMail({ from: mail.from })).category === 'genuine') {
    const known = await findThread(mail.gmailThreadId, mail.from, mail.references);
    if (known && mail.gmailThreadId && known.closedReason !== 'spam' && known.messages.some((m) => m.direction === 'outbound')) sorted = { category: 'genuine', reason: '' };
  }
  // Gmail's Spam is overruled for people we know: a lead, or someone we have written to.
  if (sorted.category === 'spam' && bulkKind === 'spam' && (await isKnownPerson(mail.from))) sorted = await classifyMail({ from: mail.from });
  if (sorted.category !== 'genuine') {
    if (isBounce(mail.from) && mail.gmailThreadId) {
      // Our mail bounced: close that conversation, the address is bad.
      await EmailThreadModel.updateOne({ providerThreadId: mail.gmailThreadId, ...mailboxFilter() }, { $set: { status: 'closed', closedReason: 'bounced' } });
    }
    await recordOther(mail, sorted.category, isBounce(mail.from) ? 'Delivery failure — thread closed as bounced' : sorted.reason);
    return;
  }

  // A teammate writing to us: kept as an internal conversation, nothing more.
  if (await isTeamEmail(mail.from)) return recordTeamMail(mail, 'inbound', mail.from, mail.fromName);

  // 1. Which conversation and person.
  let thread = await findThread(mail.gmailThreadId, mail.from, mail.references);
  if (thread?.team) thread = await handToCustomer(thread, { email: mail.from, name: mail.fromName });
  let lead: Lead | null = thread?.leadId ? await repositories.leads.findById(thread.leadId) : null;
  // From here on `lead` is the sender's own: a colleague answering on a lead's conversation is not that lead.
  const other = Boolean(lead && isSomeoneElse(mail, thread, lead));
  if (other) lead = null;
  let matchedBy: 'thread' | 'email' | 'new_lead' | 'contact' = 'thread';
  if (!lead) {
    lead = await findLeadByEmail(mail.from);
    if (!thread) matchedBy = lead ? 'email' : 'contact';
  }

  // Mail from before this mailbox was linked is history: imported as read, never drafted for.
  if (opts.history || mail.putAway || isBeforeLinking(mail)) return importOldMail(mail, thread, lead, matchedBy);

  // 2. What it says (also gives the contact details read from the signature).
  const catalog = await repositories.products.findActive();
  const triage = await triageInbound(mail, lead, thread, catalog);
  // A website enquiry form is always someone asking about our products: an unknown sender becomes a lead.
  if (!lead && (ENQUIRY.has(triage.intent) || opts.channel === 'website')) {
    lead = await createLeadFromMail(mail, triage, opts.channel);
    matchedBy = 'new_lead';
  }
  const name = lead?.person.name ?? triage.contact.name ?? mail.fromName;
  await touchContact(mail.from, {
    name,
    title: triage.contact.title,
    institution: lead?.institution.name ?? triage.contact.institution,
    department: triage.contact.department,
    phone: triage.contact.phone,
    leadId: lead?.id,
    lastMessageAt: mail.receivedAt,
    ...(triage.intent === 'unsubscribe' ? { doNotContact: true } : {}),
  });

  if (!lead) await noteProspect(mail.from, mail.receivedAt);
  const freshThread = !thread;
  if (!thread) thread = await newThread(mail.from, name, lead, mail, 'replied');
  else if (lead && !thread.leadId && (!thread.contactEmail || thread.contactEmail === mail.from)) await repositories.threads.updateById(thread.id, { leadId: lead.id });

  // 3. Record it on the thread.
  await repositories.threads.appendMessage(thread.id, {
    messageId: mail.gmailId,
    direction: 'inbound',
    type: 'reply',
    subject: mail.subject || '(no subject)',
    bodyText: mail.bodyText || '(empty)',
    sentAt: mail.receivedAt,
    rfcMessageId: mail.rfcMessageId,
    fromAddress: mail.from,
    intent: triage.intent,
    summary: triage.summary,
    attachments: mail.attachments?.length ? mail.attachments : undefined,
    // Already opened in Gmail itself: don't count it as unread here.
    ...(mail.unread === false ? { readAt: mail.receivedAt } : {}),
  });
  await notePeople(thread.id, mail, true);

  // 4. Act on it. A message that wants an answer starts (or keeps) the "waiting for us" clock.
  const now = new Date();
  if (!mail.automatic && !NO_ANSWER_INTENTS.has(triage.intent)) {
    await EmailThreadModel.updateOne({ _id: thread.id, awaitingReplySince: { $exists: false } }, { $set: { awaitingReplySince: mail.receivedAt } });
  }
  const base = { providerThreadId: thread.providerThreadId ?? mail.gmailThreadId, provider: 'gmail' as const, contactEmail: thread.contactEmail ?? mail.from };
  let action: keyof typeof ACTION_LABEL;
  if (triage.intent === 'out_of_office' || mail.automatic) {
    // Not a real reply: keep following up, but only after they're back.
    // A closed or answered conversation stays as it is: an auto-responder must not restart follow-ups.
    const back = triage.outOfOfficeUntil ?? new Date(now.getTime() + 7 * 86_400_000);
    if (freshThread || thread.status === 'open' || thread.status === 'draft') {
      await repositories.threads.updateById(thread.id, { ...base, ...(thread.status === 'draft' ? {} : { status: 'open' }), followUp: { nextCheckAt: new Date(back.getTime() + 86_400_000) } });
    } else {
      await repositories.threads.updateById(thread.id, base);
    }
    action = 'ooo';
  } else if (triage.intent === 'unsubscribe') {
    // Only their own conversation closes: a colleague opting out must not end it for the main person.
    if (!other) await repositories.threads.updateById(thread.id, { ...base, status: 'closed', closedReason: 'replied', followUp: { replyDetected: true, replyDetectedAt: now, replyDetectionMethod: 'gmail' } }, { unset: DRAFT_FIELDS });
    if (lead) await repositories.leads.updateById(lead.id, { doNotContact: true, followUpStatusSummary: 'closed' });
    action = 'unsubscribe';
  } else {
    const replied = { replyDetected: true, replyDetectedAt: now, replyDetectionMethod: 'gmail' as const };
    if (triage.shouldReply && triage.replyBody) {
      // Replaces any follow-up draft that was waiting: answering them comes first.
      await repositories.threads.updateById(thread.id, {
        ...base,
        status: 'draft',
        followUp: replied,
        draftType: 'response',
        draftSubject: /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject || thread.subjectLine}`,
        draftBody: triage.replyBody,
        draftModel: triage.model,
        draftCreatedAt: now,
        draftIntent: triage.intent,
      });
      action = 'reply';
    } else {
      await repositories.threads.updateById(thread.id, { ...base, status: 'replied', followUp: replied }, { unset: DRAFT_FIELDS });
      action = 'none';
    }
    if (lead) await repositories.leads.updateById(lead.id, { followUpStatusSummary: 'in_progress', activeThreadId: thread.id });
    // Asking for a visit or a demo puts them on the area's waiting list (services/visits).
    if (triage.intent === 'meeting_request' && opts.channel !== 'website') {
      const { registerInterest } = await import('../visits/visitService.js');
      await registerInterest({ leadId: lead?.id, name, email: mail.from, phone: triage.contact.phone, institution: triage.contact.institution, department: triage.contact.department, interest: triage.summary }, 'email', 'email').catch((e) => console.error('[inbox] could not add the visit request:', e instanceof Error ? e.message : e));
    }
  }

  if (!mail.automatic && triage.intent !== 'out_of_office') await stopOtherFollowUps(thread.id, mail.from, lead?.id, now);
  if (opts.channel !== 'website') await replyIfAway(thread.id, mail, triage.intent).catch((e) => console.error('[inbox] out-of-office reply not sent:', e instanceof Error ? e.message : e));

  await logActivity({
    type: 'reply_detected',
    message: `${name ?? mail.from} wrote: ${triage.summary} (${triage.intent.replace(/_/g, ' ')})${matchedBy === 'new_lead' ? ' — new lead created' : ''}`,
    relatedLeadId: lead?.id,
    relatedThreadId: thread.id,
    metadata: { intent: triage.intent, urgency: triage.urgency, gmailId: mail.gmailId },
  });

  await InboundEmailModel.updateOne(
    { gmailId: mail.gmailId },
    {
      $set: { ...mailFields(mail), direction: 'inbound', leadId: lead?.id, threadId: thread.id, matchedBy, intent: triage.intent, summary: triage.summary, urgency: triage.urgency, action: ACTION_LABEL[action], status: 'processed' },
      $unset: { error: '', category: '' },
    },
    { upsert: true },
  );
}

/**
 * History import: an old mail goes on the person's conversation as already read — no AI, no draft,
 * no "waiting for us" clock, no follow-up changes. Someone unknown becomes a contact (never a lead:
 * deciding that needs the AI), so their conversation still shows.
 */
async function importOldMail(mail: RawMail, thread: EmailThread | null, lead: Lead | null, matchedBy: string): Promise<void> {
  const name = lead?.person.name ?? mail.fromName;
  await touchContact(mail.from, { name, leadId: lead?.id, lastMessageAt: mail.receivedAt });
  if (!lead) await noteProspect(mail.from, mail.receivedAt);
  const t = thread ?? (await newThread(mail.from, name, lead, mail, 'replied'));
  await repositories.threads.appendMessage(t.id, {
    messageId: mail.gmailId,
    direction: 'inbound',
    type: 'reply',
    subject: mail.subject || '(no subject)',
    bodyText: mail.bodyText || '(empty)',
    sentAt: mail.receivedAt,
    rfcMessageId: mail.rfcMessageId,
    fromAddress: mail.from,
    attachments: mail.attachments?.length ? mail.attachments : undefined,
    readAt: mail.receivedAt,
  });
  await notePeople(t.id, mail, true);
  await InboundEmailModel.updateOne(
    { gmailId: mail.gmailId },
    { $set: { ...mailFields(mail), direction: 'inbound', leadId: lead?.id, threadId: t.id, matchedBy, action: 'Imported from history (no AI)', status: 'processed' }, $unset: { error: '', category: '' } },
    { upsert: true },
  );
}

/**
 * A mail sent from the mailbox outside the app (written in Gmail itself): put it on the person's
 * conversation as ours, so Conversations shows both sides. Answering them that way also clears any
 * reply draft that was waiting. No AI involved.
 */
export async function processSentMail(mail: RawMail, opts: { history?: boolean } = {}): Promise<void> {
  const outside = await outsideRecipients(mail);
  const all = addressed(mail);
  const mate = [...all.to, ...all.cc].find((a) => a.email !== mailboxAddress() && a.email !== mailboxKey());
  let thread = await findThread(mail.gmailThreadId, outside[0]?.email ?? mate?.email ?? '', mail.references);
  // Who it is filed under: the person the conversation is already with, else the first outside recipient.
  const main = outside.find((p) => p.email === thread?.contactEmail) ?? outside[0];
  const to = main?.email ?? mate?.email;
  const record = (patch: Record<string, unknown>) =>
    InboundEmailModel.updateOne({ gmailId: mail.gmailId }, { $set: { ...mailFields(mail), from: to ?? 'unknown', direction: 'outbound', ...patch }, $unset: { error: '' } }, { upsert: true });

  // Sent through the app: already on its thread.
  // The header covers the moment between Gmail accepting a send and the app appending it to the thread.
  if (mail.fromApp || (await EmailThreadModel.exists({ 'messages.messageId': mail.gmailId }))) return void (await record({ status: 'ignored', action: 'Sent from the app' }));
  if (mail.internal) return void (await record({ status: 'ignored', action: 'Team notification' }));
  if (!to || to === mailboxAddress()) return void (await record({ status: 'ignored', action: 'No outside recipient' }));

  if (!main && (await isTeamEmail(to))) return recordTeamMail(mail, 'outbound', to, mate?.name);
  // Only automated addresses (a service, a no-reply): not a conversation.
  if (!main) return void (await record({ status: 'ignored', action: 'No person among the recipients' }));

  if (thread && (await isTeamEmail(thread.contactEmail ?? thread.leadEmailSnapshot))) thread = await handToCustomer(thread, main);
  const lead = thread?.leadId && (!thread.contactEmail || thread.contactEmail === to) ? await repositories.leads.findById(thread.leadId) : await findLeadByEmail(to);
  const history = opts.history || isBeforeLinking(mail);
  if (!thread) thread = await newThread(to, main.name, lead, mail, history ? 'replied' : 'open');
  for (const p of outside.length > GROUP_MAX ? [main] : outside) if (!(await findLeadByEmail(p.email))) await noteProspect(p.email, mail.receivedAt);

  await repositories.threads.appendMessage(thread.id, {
    messageId: mail.gmailId,
    direction: 'outbound',
    type: 'manual',
    subject: mail.subject || '(no subject)',
    bodyText: mail.bodyText || '(empty)',
    sentAt: mail.receivedAt,
    rfcMessageId: mail.rfcMessageId,
    draftedBy: 'human',
    sentBy: 'gmail',
    attachments: mail.attachments?.length ? mail.attachments : undefined,
  });
  await notePeople(thread.id, mail, false);
  if (history) {
    // An old message of ours: on the record, but it changes nothing about where the conversation stands now.
    await touchContact(to, { name: lead?.person.name ?? main.name, leadId: lead?.id, lastMessageAt: mail.receivedAt });
    return void (await record({ status: 'processed', leadId: lead?.id, threadId: thread.id, matchedBy: 'sent', action: 'Imported from history' }));
  }
  await repositories.threads.updateById(
    thread.id,
    {
      ...(thread.status === 'closed' ? {} : { status: 'open' as const }),
      providerThreadId: thread.providerThreadId ?? mail.gmailThreadId,
      contactEmail: thread.contactEmail ?? to,
      followUp: { attemptsSent: 0, lastOutboundAt: mail.receivedAt, nextCheckAt: new Date(mail.receivedAt.getTime() + env.FOLLOWUP_WAIT_DAYS * 86_400_000) },
    },
    // Answered from Gmail itself: no longer waiting for us.
    { unset: [...DRAFT_FIELDS, 'awaitingReplySince', 'autoReplyDueAt'] },
  );
  await touchContact(to, { name: lead?.person.name ?? main.name, leadId: lead?.id, lastMessageAt: mail.receivedAt });
  await record({ status: 'processed', leadId: lead?.id, threadId: thread.id, matchedBy: 'sent', action: 'Sent from Gmail — added to the conversation' });
}

/** Promotions, notifications, spam: kept with their text for the "Other mail" list, nothing else done. */
async function recordOther(mail: RawMail, category: MailCategory, reason: string): Promise<void> {
  await InboundEmailModel.updateOne(
    { gmailId: mail.gmailId },
    { $set: { ...mailFields(mail), direction: 'inbound', status: 'ignored', category, action: reason }, $unset: { error: '' } },
    { upsert: true },
  );
}

/** True for mail written before this mailbox was linked to the app (the shared mailbox has no such date). */
function isBeforeLinking(mail: RawMail): boolean {
  const since = mailboxSince();
  return Boolean(since && mail.receivedAt < since);
}

/**
 * Someone genuine the mailbox has exchanged mail with who is not in the CRM: listed in Prospects
 * ("From your mail") for the team to add or dismiss. A decision already made is never undone here.
 */
async function noteProspect(email: string, at: Date): Promise<void> {
  const key = email.trim().toLowerCase();
  if (!key.includes('@') || (await isTeamEmail(key))) return;
  await touchContact(key);
  await ContactModel.updateOne(
    { email: key, 'prospect.status': { $nin: ['added', 'dismissed'] } },
    { $set: { 'prospect.status': 'candidate' }, $min: { 'prospect.firstSeenAt': at }, $max: { 'prospect.lastSeenAt': at }, $inc: { 'prospect.messages': 1 } },
  );
}

function mailFields(mail: RawMail) {
  return {
    mailbox: mailboxKey(),
    gmailThreadId: mail.gmailThreadId,
    rfcMessageId: mail.rfcMessageId,
    from: mail.from,
    fromName: mail.fromName,
    ...recipientFields(mail),
    subject: mail.subject,
    bodyText: mail.bodyText,
    receivedAt: mail.receivedAt,
  };
}

/** One poll: new mail both ways, plus earlier failures still worth retrying. Returns how many were handled. */
export async function pollInbox(source: InboxSource, window?: { after: Date; before?: Date }): Promise<{ processed: number; failed: number }> {
  const byWindow = window && source.listIdsBetween;
  const incoming = byWindow ? await source.listIdsBetween!('inbox', window.after, window.before, WINDOW_CAP) : await source.listRecentIds();
  const sent = byWindow ? await source.listIdsBetween!('sent', window.after, window.before, WINDOW_CAP) : source.listSentIds ? await source.listSentIds() : [];
  return handleIds(source, incoming, sent, { retry: true });
}

/** Cap per folder for a dated window (catch-up), so one call never pages through a whole mailbox. */
const WINDOW_CAP = 2000;

/**
 * Handles the given mail ids that are not recorded yet (plus, when `retry`, earlier failures still worth
 * another try), oldest first. Shared by the poll, the start-up catch-up and the history import.
 */
async function handleIds(source: InboxSource, incoming: string[], sent: string[], opts: { retry?: boolean; history?: boolean }): Promise<{ processed: number; failed: number }> {
  const all = [...incoming, ...sent];
  // Anything already recorded is known — failed ones included, so a mail that keeps failing comes back
  // only through the capped retry list below, never on every poll.
  const known = new Set(
    ((await InboundEmailModel.find({ gmailId: { $in: all } }, { gmailId: 1 }).lean()) as Array<{ gmailId: string }>).map((d) => d.gmailId),
  );
  // Capped, so a burst of failures never turns every poll into hundreds of fetches.
  const retry = opts.retry ? ((await InboundEmailModel.find({ ...mailboxFilter(), status: 'failed', attempts: { $lt: MAX_ATTEMPTS }, gmailId: { $not: /^enquiry:/ } }, { gmailId: 1 }).limit(RETRY_PER_POLL).lean()) as Array<{ gmailId: string }>).map((d) => d.gmailId) : [];
  const sentSet = new Set(sent);
  // Oldest first, so a conversation's mails are handled in the order they were written.
  const todo = [...new Set([...all.filter((id) => !known.has(id)), ...retry])];
  const mails: RawMail[] = [];
  let processed = 0;
  let failed = 0;
  const fail = async (id: string, error: unknown, mail?: RawMail) => {
    failed += 1;
    const message = error instanceof Error ? error.message.split('\n')[0]! : String(error);
    console.error(`[inbox] could not handle ${id}:`, message);
    await InboundEmailModel.updateOne(
      { gmailId: id },
      { $set: { ...(mail ? mailFields(mail) : { from: 'unknown', receivedAt: new Date() }), status: 'failed', error: message }, $inc: { attempts: 1 } },
      { upsert: true },
    );
  };
  for (const id of todo) {
    try {
      const mail = await fetchPolitely(source, id);
      if (mail) mails.push(mail);
    } catch (error) {
      await fail(id, error);
    }
    // A whole mailbox's history is thousands of fetches: spread them out under Gmail's per-user rate limit.
    if (opts.history) await sleep(HISTORY_FETCH_GAP_MS);
  }
  mails.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  for (const mail of mails) {
    try {
      if (sentSet.has(mail.gmailId) || mail.from === mailboxAddress()) await processSentMail(mail, { history: opts.history });
      else await processMail(mail, { history: opts.history });
      if (mail.labels?.length) await EmailThreadModel.updateOne({ 'messages.messageId': mail.gmailId }, { $addToSet: { labels: { $each: mail.labels } } });
      processed += 1;
    } catch (error) {
      await fail(mail.gmailId, error, mail);
    }
  }
  return { processed, failed };
}

const RETRY_PER_POLL = 25;
const HISTORY_FETCH_GAP_MS = 120;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const isQuotaError = (error: unknown): boolean => /quota exceeded|rate ?limit|too many requests|429/i.test(error instanceof Error ? error.message : String(error));

/** Gmail's rate limit is not the mail's fault: wait and try the same mail again (up to ~5 minutes). */
async function fetchPolitely(source: InboxSource, id: string): Promise<RawMail | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await source.get(id);
    } catch (error) {
      if (!isQuotaError(error) || attempt >= 6) throw error;
      await sleep(Math.min(attempt * 20_000, 90_000));
    }
  }
}

let activeSource: InboxSource | null = null;
/** Each connected person's mailbox being read, by mailbox key (the shared one included). */
const boxes = new Map<string, { ref: MailboxRef; source: InboxSource; token?: string; caughtUp: boolean; historyChecked?: boolean }>();

/** The reader of the mailbox being worked in, when it is connected. */
export const currentSource = (): InboxSource | null => boxes.get(mailboxKey())?.source ?? (mailboxKey() === sharedMailbox() ? activeSource : null);

/** One file on a message, from the mailbox it is in. */
export async function attachmentFromMailbox(messageId: string, index: number, filename: string) {
  const source = currentSource();
  if (!source?.attachment) throw new ApiError(409, 'This mailbox is not connected, so its files cannot be fetched. Connect Gmail again.');
  return source.attachment(messageId, index, filename).catch((e: { code?: number | string }) => {
    if (Number(e?.code) === 404) return null;
    throw e;
  });
}

/** Marks messages read in the mailbox too, when the poller is running with a source that can. Best effort. */
export async function markReadInMailbox(ids: string[]): Promise<void> {
  const source = currentSource();
  if (!source?.markRead || !ids.length) return;
  try {
    await source.markRead(ids);
  } catch (error) {
    console.warn('[inbox] could not mark read in Gmail (needs the gmail.modify permission):', error instanceof Error ? error.message.split('\n')[0] : error);
  }
}

/** Test seam. */
export function setActiveInboxSource(source: InboxSource | null): void {
  activeSource = source;
}

// --- Ticker --------------------------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null;
let quickTimer: NodeJS.Timeout | null = null;
let polling = false;

/** Runs `fn` when no poll or import step is running, so the same mail is never handled twice at once. */
async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  while (polling) await new Promise((r) => setTimeout(r, 500));
  polling = true;
  try {
    return await fn();
  } finally {
    polling = false;
  }
}

const DAY = 86_400_000;
/** How far back the start-up catch-up reads at most. */
const CATCH_UP_DAYS = 30;

/**
 * After downtime: the window the poll's 2-day view would miss — from just before the newest mail already
 * handled, at most 30 days back. Null when nothing was missed (or nothing was ever read).
 */
export function catchUpWindow(lastSeen: Date | null, now = new Date()): { after: Date } | null {
  if (!lastSeen || now.getTime() - lastSeen.getTime() < 2 * DAY - 3_600_000) return null;
  return { after: new Date(Math.max(lastSeen.getTime() - 3_600_000, now.getTime() - CATCH_UP_DAYS * DAY)) };
}

async function catchUp(source: InboxSource): Promise<void> {
  const last = (await InboundEmailModel.findOne(mailboxFilter(), { receivedAt: 1 }).sort({ receivedAt: -1 }).lean()) as { receivedAt?: Date } | null;
  const window = catchUpWindow(last?.receivedAt ? new Date(last.receivedAt) : null);
  if (!window || !source.listIdsBetween) return;
  console.log(`[inbox] catching up on mail since ${window.after.toISOString().slice(0, 10)}`);
  const r = await pollInbox(source, window);
  console.log(`[inbox] catch-up: ${r.processed} mail(s) handled${r.failed ? `, ${r.failed} failed (will retry)` : ''}`);
}

// --- History import --------------------------------------------------------------------------------

export interface HistoryImport {
  status: 'running' | 'done' | 'failed';
  from: string;
  to: string;
  found: number;
  handled: number;
  failed: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** Archived mail was read too (imports before this only read the inbox). */
  everything?: boolean;
}
const IMPORT_KEY = 'inboxHistoryImport';
const IMPORT_CAP = 5000;
/** A linked mailbox's whole history: at most this many mails per folder (newest first). */
const FULL_HISTORY_CAP = 20_000;
const IMPORT_CHUNK = 40;
/** Gmail opened to the public in 2004: "everything" starts there. */
const GMAIL_EPOCH = new Date('2004-04-01T00:00:00Z');

/** The shared mailbox keeps the original key; each person's mailbox has its own. */
const importKey = (key: string) => (key === sharedMailbox() ? IMPORT_KEY : `${IMPORT_KEY}:${key}`);

export async function historyImportStatus(key = sharedMailbox()): Promise<HistoryImport | null> {
  return (await getState<HistoryImport>(importKey(key))) ?? null;
}

/**
 * Imports older mail (both folders) between two dates onto people's conversations — no AI, read, nothing
 * drafted or scheduled. Runs in the background in small steps between polls; progress is kept in system
 * state for the Admin page.
 */
export async function startHistoryImport(
  from: Date,
  to: Date,
  source: InboxSource | null = activeSource,
  ref: MailboxRef = { key: sharedMailbox(), address: sharedMailbox() },
  opts: { cap?: number; resume?: boolean } = {},
): Promise<HistoryImport> {
  if (!source?.listIdsBetween) throw new ApiError(409, 'The mailbox is not being read right now — check the Gmail connection.');
  const IMPORT_KEY = importKey(ref.key);
  const cap = opts.cap ?? IMPORT_CAP;
  const current = await historyImportStatus(ref.key);
  if (current?.status === 'running' && !opts.resume) throw new ApiError(409, 'An import is already running.');
  const state: HistoryImport = { status: 'running', from: from.toISOString(), to: to.toISOString(), found: 0, handled: 0, failed: 0, startedAt: new Date().toISOString(), everything: true };
  await setState(IMPORT_KEY, state);
  // Everything runs as that mailbox, so its mail lands on its own conversations.
  const run = () => inMailbox(ref, async () => {
    try {
      const inbox = await source.listIdsBetween!('inbox', from, to, cap);
      const sent = await source.listIdsBetween!('sent', from, to, cap);
      state.found = inbox.length + sent.length;
      await setState(IMPORT_KEY, { ...state });
      const sentSet = new Set(sent);
      // Our own mail first: the conversations we started exist by the time their answers are filed.
      const ids = [...sent, ...inbox];
      let rescued = false;
      for (let i = 0; i < ids.length; i += IMPORT_CHUNK) {
        if (!rescued && i >= sent.length) {
          rescued = true;
          await rescueGroupMail(source);
        }
        const chunk = ids.slice(i, i + IMPORT_CHUNK);
        const r = await exclusive(() => handleIds(source, chunk.filter((id) => !sentSet.has(id)), chunk.filter((id) => sentSet.has(id)), { history: true }));
        state.handled += chunk.length - r.failed;
        state.failed += r.failed;
        await setState(IMPORT_KEY, { ...state });
      }
      state.status = 'done';
    } catch (error) {
      state.status = 'failed';
      state.error = error instanceof Error ? error.message.split('\n')[0] : String(error);
    }
    state.finishedAt = new Date().toISOString();
    await setState(IMPORT_KEY, { ...state });
    console.log(`[inbox] ${ref.key}: history import ${state.status}: ${state.handled} of ${state.found} handled${state.failed ? `, ${state.failed} failed` : ''}`);
  });
  void run();
  return state;
}

/**
 * Mail filed as a newsletter before the conversation it belongs to was known (group mail through a mailing
 * list, read before our own sent mail): put on that conversation now.
 */
async function rescueGroupMail(source: InboxSource): Promise<void> {
  const ours = await EmailThreadModel.distinct('providerThreadId', { ...mailboxFilter(), closedReason: { $ne: 'spam' }, 'messages.direction': 'outbound' });
  const docs = (await InboundEmailModel.find(
    { ...mailboxFilter(), direction: 'inbound', status: 'ignored', category: { $in: ['promotion', 'notification'] }, gmailThreadId: { $in: ours } },
    { gmailId: 1 },
  ).lean()) as Array<{ gmailId: string }>;
  await readAgain(docs, refile, source);
}

/** Files a mail afresh, as history. */
const refile = (mail: RawMail) => (mail.from === mailboxAddress() ? processSentMail(mail, { history: true }) : processMail(mail, { history: true }));

/** Fetches mails again one by one, under Gmail's rate limit and between polls. Returns how many were read. */
async function readAgain<T extends { gmailId: string }>(docs: T[], fn: (mail: RawMail, doc: T) => Promise<unknown>, source: InboxSource): Promise<number> {
  let n = 0;
  for (const d of docs) {
    try {
      await exclusive(async () => {
        const mail = await fetchPolitely(source, d.gmailId);
        if (!mail) return;
        await fn(mail, d);
        n += 1;
      });
      await sleep(HISTORY_FETCH_GAP_MS);
    } catch (error) {
      console.error(`[inbox] could not read ${d.gmailId} again:`, error instanceof Error ? error.message.split('\n')[0] : error);
    }
  }
  return n;
}

/**
 * Mail recorded before every recipient was kept: reads it again for its To/Cc, and files again what was
 * skipped or treated as team-only because only the first recipient counted. Once per mail.
 */
export async function refreshRecipients(source: InboxSource): Promise<void> {
  const find = { ...mailboxFilter(), to: { $exists: false }, gmailId: { $not: /enquiry:/ } };
  const AGAIN = ['No outside recipient', 'Team conversation'];
  const docs = (await InboundEmailModel.find({ ...find, status: 'processed', action: { $nin: AGAIN } }, { gmailId: 1, threadId: 1, direction: 1 }).lean()) as Array<{ gmailId: string; threadId?: string; direction?: string }>;
  let n = await readAgain(docs, async (mail, d) => {
    if (d.threadId) await notePeople(d.threadId, mail, d.direction !== 'outbound');
    await InboundEmailModel.updateOne({ gmailId: d.gmailId }, { $set: recipientFields(mail) });
  }, source);
  const skipped = (await InboundEmailModel.find({ ...find, action: { $in: AGAIN } }, { gmailId: 1 }).lean()) as Array<{ gmailId: string }>;
  n += await readAgain(skipped, refile, source);
  await rescueGroupMail(source);
  if (n) console.log(`[inbox] ${mailboxKey()}: recipients read for ${n} earlier mail(s)`);
}

/**
 * A newly linked mailbox brings its whole history in (no AI, nothing drafted), once. An import cut off by a
 * restart is picked up again — mail already imported is skipped, so that costs only the listing.
 */
async function ensureFullHistory(key: string): Promise<void> {
  const box = boxes.get(key);
  if (!box || box.historyChecked) return;
  box.historyChecked = true;
  await inMailbox(box.ref, () => importLabels(box.source, key)).catch((e) => console.error(`[inbox] ${key}: labels could not be read:`, e instanceof Error ? e.message.split('\n')[0] : e));
  await inMailbox(box.ref, () => refreshRecipients(box.source));
  if (key === sharedMailbox() || !box.ref.since) return;
  const s = await historyImportStatus(key);
  if (s && s.status !== 'running' && s.everything) return;
  console.log(`[inbox] ${key}: ${s ? 'resuming' : 'starting'} the full history import`);
  await startHistoryImport(GMAIL_EPOCH, new Date(), box.source, box.ref, { cap: FULL_HISTORY_CAP, resume: true });
}
/** How inbox reading is doing — for the dashboard's alerts. */
const inboxHealth: { running: boolean; lastOkAt?: Date; lastError?: string; stoppedReason?: string } = { running: false };
export function inboxStatus() {
  return { ...inboxHealth };
}

/** Adds readers for the shared mailbox and every connected person; drops those that were disconnected. */
async function syncBoxes(): Promise<void> {
  if (!boxes.has(sharedMailbox()) && activeSource) boxes.set(sharedMailbox(), { ref: { key: sharedMailbox(), address: sharedMailbox() }, source: activeSource, caughtUp: false });
  const accounts = await MailboxAccountModel.find().lean();
  const live = new Set(accounts.map((a) => a.email));
  for (const key of [...boxes.keys()]) if (key !== sharedMailbox() && !live.has(key)) boxes.delete(key);
  for (const a of accounts) {
    const have = boxes.get(a.email);
    if (have && have.token === a.refreshToken) continue;
    boxes.set(a.email, {
      ref: { key: a.email, address: a.gmailAddress, since: a.connectedAt ? new Date(a.connectedAt) : undefined },
      source: gmailInboxSource(clientForToken(a.refreshToken), `${a.email}:`),
      token: a.refreshToken,
      caughtUp: false,
    });
  }
}

/** One poll of one mailbox (catch-up first time), recording how it went on the person's account. */
async function pollBox(key: string): Promise<void> {
  const box = boxes.get(key);
  if (!box) return;
  await inMailbox(box.ref, async () => {
    try {
      if (!box.caughtUp) {
        box.caughtUp = true;
        await catchUp(box.source);
      }
      const r = await pollInbox(box.source);
      await syncChanges(box.source, key).catch((e) => console.error(`[inbox] ${key}: could not read changes made in Gmail:`, e instanceof Error ? e.message.split('\n')[0] : e));
      if (!box.historyChecked) void ensureFullHistory(key).catch((e) => console.error(`[inbox] ${key}: history import could not start:`, e instanceof Error ? e.message : e));
      if (key !== sharedMailbox()) await MailboxAccountModel.updateOne({ email: key }, { $set: { lastOkAt: new Date() }, $unset: { lastError: '' } });
      if (r.processed || r.failed) console.log(`[inbox] ${key}: ${r.processed} mail(s) handled${r.failed ? `, ${r.failed} failed (will retry)` : ''}`);
    } catch (error) {
      if (key === sharedMailbox()) throw error;
      const message = (error instanceof Error ? error.message : String(error)).split('\n')[0];
      console.error(`[inbox] ${key}: poll failed: ${message}`);
      await MailboxAccountModel.updateOne({ email: key }, { $set: { lastError: /invalid_grant|revoked|expired/i.test(message ?? '') ? 'Google access was withdrawn or expired — connect Gmail again.' : message } });
    }
  });
}

/** What was done in Gmail itself since the last poll (read, archived, deleted, starred), done here too. */
async function syncChanges(source: InboxSource, key: string): Promise<void> {
  if (!source.changes) return;
  const stateKey = `gmailHistory:${key}`;
  const { point, changes } = await source.changes(await getState<string>(stateKey));
  await applyGmailChanges(changes);
  await setState(stateKey, point);
}

/** Between polls: asks Gmail (one cheap call) whether anything happened, and reads the mailbox only if so. */
const QUICK_MS = 10_000;
async function quickCheck(): Promise<void> {
  for (const [key, box] of [...boxes]) {
    if (polling || !box.source.point || !box.caughtUp) continue;
    try {
      const seen = await getState<string>(`gmailHistory:${key}`);
      if (!seen || (await box.source.point()) === seen || polling) continue;
      await exclusive(() => pollBox(key));
    } catch {
      // The regular poll reports what is wrong.
    }
  }
}

/** Right after someone connects their Gmail: read their mailbox now instead of waiting for the next tick. */
export async function pollMailboxNow(key: string): Promise<void> {
  await syncBoxes();
  await exclusive(() => pollBox(key.toLowerCase()));
}

export function startInboxPoller(): void {
  if (env.EMAIL_PROVIDER !== 'gmail' || env.INBOX_POLL_SECONDS === 0) return;
  try {
    activeSource = gmailInboxSource();
  } catch (error) {
    // No shared mailbox configured: people's own mailboxes can still be read.
    console.log(`[inbox] shared mailbox not read: ${error instanceof Error ? error.message : error}`);
  }
  inboxHealth.running = true;
  // An import that was running when the server stopped will never finish: say so, and free the slot.
  void historyImportStatus().then((s) => {
    if (s?.status === 'running') void setState(IMPORT_KEY, { ...s, status: 'failed', error: 'Stopped when the server restarted — start it again; mail already imported is kept.', finishedAt: new Date().toISOString() });
  });
  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      await syncBoxes();
      for (const key of [...boxes.keys()]) {
        try {
          await pollBox(key);
          if (key === sharedMailbox()) {
            inboxHealth.lastOkAt = new Date();
            delete inboxHealth.lastError;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          inboxHealth.lastError = message.split('\n')[0];
          if (/insufficient|scope|403/i.test(message)) {
            inboxHealth.stoppedReason = 'The Gmail permission does not allow reading — run the Gmail sign-in again.';
            console.log('[inbox] the shared Gmail token can only send — run `npm --prefix backend run gmail:auth` again to allow reading. Reading it is off until then.');
            boxes.delete(key);
            activeSource = null;
          } else {
            console.error('[inbox] poll failed:', message);
          }
        }
      }
    } finally {
      polling = false;
    }
  };
  void tick();
  timer = setInterval(() => void tick(), env.INBOX_POLL_SECONDS * 1000);
  quickTimer = setInterval(() => void quickCheck(), QUICK_MS);
  console.log(`[inbox] reading ${env.EMAIL_FROM_ADDRESS} and each connected mailbox every ${env.INBOX_POLL_SECONDS}s`);
}

export function stopInboxPoller(): void {
  if (timer) clearInterval(timer);
  if (quickTimer) clearInterval(quickTimer);
  timer = quickTimer = null;
  inboxHealth.running = false;
}

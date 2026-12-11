/**
 * Calendar invitations: reads the .ics on a mail and answers it (Accept / Maybe / Decline) the standard way,
 * with a REPLY the organiser's calendar understands (RFC 5546).
 */
import { ApiError } from '../../middleware/errorHandler.js';
import { EmailThreadModel } from '../../models/emailThread.model.js';
import { MailboxAccountModel } from '../../models/mailboxAccount.model.js';
import { repositories } from '../../repositories/index.js';
import { fetchAttachment } from './attachments.js';
import { assertOwnThread } from './conversationService.js';
import { mailboxKey } from './mailboxContext.js';
import { getTransportFor } from './transports/index.js';

export const INVITE_ANSWERS = ['accepted', 'tentative', 'declined'] as const;
export type InviteAnswer = (typeof INVITE_ANSWERS)[number];

interface Line {
  name: string;
  params: Record<string, string>;
  value: string;
  raw: string;
}

export interface Invite {
  method: string;
  summary: string;
  location?: string;
  /** ISO time, or yyyy-mm-dd for an all-day event. Unset when its time zone is not known: see whenText. */
  start?: string;
  end?: string;
  allDay: boolean;
  whenText?: string;
  organizer?: string;
  repeats: boolean;
  /** Still ours to answer: a request, with an organiser to tell. */
  canAnswer: boolean;
}

/** Windows' names for the common time zones (Outlook uses them). */
const WINDOWS_ZONES: Record<string, string> = {
  'India Standard Time': 'Asia/Kolkata',
  UTC: 'UTC',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Arabian Standard Time': 'Asia/Dubai',
  'Singapore Standard Time': 'Asia/Singapore',
  'China Standard Time': 'Asia/Shanghai',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'Korea Standard Time': 'Asia/Seoul',
  'AUS Eastern Standard Time': 'Australia/Sydney',
};

/** The instant a wall-clock time is in a zone; null when the zone is not known. */
function zoned(utcIfUtc: number, zone: string): Date | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    const offset = (at: number) => {
      const p = Object.fromEntries(parts.formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
      return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - at;
    };
    // Twice: the first guess may fall on the other side of a clock change.
    const guess = utcIfUtc - offset(utcIfUtc);
    return new Date(utcIfUtc - offset(guess));
  } catch {
    return null;
  }
}

function time(line: Line | undefined): { iso?: string; allDay: boolean; text?: string } {
  const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?$/.exec(line?.value.trim() ?? '');
  if (!m) return { allDay: false };
  if (!m[4]) return { iso: `${m[1]}-${m[2]}-${m[3]}`, allDay: true };
  const utc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4], +m[5]!, +m[6]!);
  if (m[7]) return { iso: new Date(utc).toISOString(), allDay: false };
  const tzid = line!.params.TZID?.replace(/"/g, '');
  const at = zoned(utc, tzid ? (WINDOWS_ZONES[tzid] ?? tzid) : 'Asia/Kolkata');
  const text = `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]} (${tzid ?? 'local time'})`;
  return at ? { iso: at.toISOString(), allDay: false } : { allDay: false, text };
}

const unescape = (s: string) => s.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

/** The calendar's method and the lines of its first event. */
export function readIcs(ics: string): { method: string; lines: Line[] } | null {
  const all = ics
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/)
    .flatMap((raw): Line[] => {
      const m = /^([A-Za-z-]+)((?:;[^:;="]+=(?:"[^"]*"|[^:;"]*))*):(.*)$/.exec(raw);
      if (!m) return [];
      const params = Object.fromEntries([...m[2]!.matchAll(/;([^=]+)=("[^"]*"|[^;]*)/g)].map((p) => [p[1]!.toUpperCase(), p[2]!]));
      return [{ name: m[1]!.toUpperCase(), params, value: m[3]!, raw }];
    });
  const from = all.findIndex((l) => l.name === 'BEGIN' && l.value.trim().toUpperCase() === 'VEVENT');
  const to = all.findIndex((l, i) => i > from && l.name === 'END' && l.value.trim().toUpperCase() === 'VEVENT');
  if (from < 0 || to < 0) return null;
  // Reminders inside the event carry their own fields.
  const lines: Line[] = [];
  let depth = 0;
  for (const l of all.slice(from + 1, to)) {
    if (l.name === 'BEGIN') depth += 1;
    else if (l.name === 'END') depth -= 1;
    else if (!depth) lines.push(l);
  }
  return { method: (all.find((l) => l.name === 'METHOD')?.value ?? 'PUBLISH').trim().toUpperCase(), lines };
}

const get = (lines: Line[], name: string) => lines.find((l) => l.name === name);
const address = (l?: Line) => /^mailto:(.+)$/i.exec(l?.value.trim() ?? '')?.[1]?.trim().toLowerCase();

export function describeInvite(ics: string): Invite | null {
  const c = readIcs(ics);
  if (!c) return null;
  const start = time(get(c.lines, 'DTSTART'));
  const end = time(get(c.lines, 'DTEND'));
  const organizer = address(get(c.lines, 'ORGANIZER'));
  return {
    method: c.method,
    summary: unescape(get(c.lines, 'SUMMARY')?.value ?? '').trim() || '(no title)',
    location: unescape(get(c.lines, 'LOCATION')?.value ?? '').trim() || undefined,
    start: start.iso,
    end: end.iso,
    allDay: start.allDay,
    whenText: start.text,
    organizer,
    repeats: Boolean(get(c.lines, 'RRULE')),
    canAnswer: c.method === 'REQUEST' && Boolean(organizer && get(c.lines, 'UID')),
  };
}

/** Lines over 75 bytes are folded. */
function fold(line: string): string {
  let out = '';
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > 73) {
      out += '\r\n ';
      bytes = 1;
    }
    out += ch;
    bytes += n;
  }
  return out;
}

export function replyIcs(ics: string, me: string, answer: InviteAnswer, now = new Date()): string {
  const { lines } = readIcs(ics)!;
  const keep = ['UID', 'SEQUENCE', 'RECURRENCE-ID', 'DTSTART', 'DTEND', 'SUMMARY', 'ORGANIZER'].flatMap((n) => get(lines, n)?.raw ?? []);
  // A named time zone needs its definition next to it: the times are given in UTC instead.
  const utc = keep.map((raw) => {
    const l = lines.find((x) => x.raw === raw)!;
    if (!['DTSTART', 'DTEND', 'RECURRENCE-ID'].includes(l.name) || !l.params.TZID) return raw;
    const iso = time(l).iso;
    return iso ? `${l.name}:${iso.replace(/[-:]|\.\d+/g, '')}` : raw;
  });
  return ['BEGIN:VCALENDAR', 'PRODID:-//Class One Systems//Discovery//EN', 'VERSION:2.0', 'METHOD:REPLY', 'BEGIN:VEVENT', ...utc, `DTSTAMP:${now.toISOString().replace(/[-:]|\.\d+/g, '')}`, `ATTENDEE;PARTSTAT=${answer.toUpperCase()}:mailto:${me}`, 'END:VEVENT', 'END:VCALENDAR', '']
    .map(fold)
    .join('\r\n');
}

const isIcs = (a: { filename: string; mimeType?: string }) => /\.ics$/i.test(a.filename) || /^(text\/calendar|application\/ics)/i.test(a.mimeType ?? '');

async function icsOf(threadId: string, messageId: string) {
  const thread = await repositories.threads.findById(threadId);
  assertOwnThread(thread);
  const message = thread.messages.find((m) => m.messageId === messageId);
  const index = message?.attachments?.findIndex(isIcs) ?? -1;
  if (!message || index < 0) throw ApiError.notFound('Invitation');
  return { thread, message, ics: (await fetchAttachment(threadId, messageId, index)).content.toString('utf8') };
}

export async function getInvite(threadId: string, messageId: string): Promise<(Invite & { answer?: string }) | null> {
  const { ics, message } = await icsOf(threadId, messageId);
  const invite = describeInvite(ics);
  return invite && { ...invite, answer: message.inviteAnswer };
}

const SAID: Record<InviteAnswer, string> = { accepted: 'Accepted', tentative: 'Tentative', declined: 'Declined' };

export async function answerInvite(threadId: string, messageId: string, answer: InviteAnswer, sentBy?: string): Promise<void> {
  const { thread, ics } = await icsOf(threadId, messageId);
  const invite = describeInvite(ics);
  if (!invite?.canAnswer || !invite.organizer) throw new ApiError(400, 'This invitation does not ask for an answer.');
  const account = await MailboxAccountModel.findOne({ email: mailboxKey() }, { gmailAddress: 1 }).lean();
  const own = [account?.gmailAddress, mailboxKey()].filter((a): a is string => Boolean(a));
  // The organiser's calendar looks for the address it invited.
  const invited = readIcs(ics)!.lines.filter((l) => l.name === 'ATTENDEE').map(address);
  const me = own.find((a) => invited.includes(a)) ?? own[0]!;
  const subject = `${SAID[answer]}: ${invite.summary}`;
  const body = `${me} has ${answer === 'tentative' ? 'tentatively accepted' : answer} this invitation: ${invite.summary}`;
  // Its own mail, not a reply in the conversation: a new subject would make Gmail split the thread.
  const sent = await (await getTransportFor(thread.mailbox)).send({ to: invite.organizer, subject, text: body, icalEvent: { method: 'REPLY', content: replyIcs(ics, me, answer) } });
  await repositories.threads.appendMessage(threadId, { messageId: sent.providerMessageId, direction: 'outbound', type: 'manual', subject, bodyText: body, sentAt: new Date(), to: [invite.organizer], cc: [], draftedBy: 'human', sentBy, rfcMessageId: sent.rfcMessageId });
  await EmailThreadModel.updateOne({ _id: threadId, 'messages.messageId': messageId }, { $set: { 'messages.$.inviteAnswer': answer } });
}

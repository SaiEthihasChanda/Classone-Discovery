/**
 * Domain types — the shapes the application layer speaks in.
 *
 * These are deliberately plain TypeScript, with no Mongoose (or later Firestore)
 * types leaking in. Repositories map storage documents to these on the way out,
 * so swapping MongoDB for Firestore changes the repository implementations and
 * nothing above them.
 *
 * `id` is always a string. Mongo's ObjectId and Firestore's document id are both
 * representable as strings; nothing above the repository layer knows which.
 */

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------

/** Where a lead came from. Drives dedupe and tells reviewers how much to trust it. */
export type LeadSourceType =
  | 'openalex'
  | 'faculty_page'
  | 'university_news'
  | 'grant_portal'
  | 'manual'
  | 'manual_discovery_trigger'
  /** Promoted from the faculty roster (see `FacultyMember`). */
  | 'faculty_roster'
  /** Wrote to the sales inbox first (services/email/inboxPoller.ts). */
  | 'inbound_email'
  /** Sent the enquiry form on classonesystems.in (services/enquiries/enquiryWatcher.ts). */
  | 'website_enquiry'
  /** Registered interest in a visit on the public page (services/visits/visitService.ts). */
  | 'visit_interest'
  /** Met at a conference stall (routes/conferences.routes.ts). */
  | 'conference';

/**
 * Lifecycle of a lead.
 * `pending_review` -> human approves/rejects -> `approved` | `rejected`.
 * `customer` is set once a lead converts, so the dashboard can count real customers.
 */
export type LeadStatus = 'pending_review' | 'approved' | 'rejected' | 'customer';

/** Denormalised rollup of the lead's active thread, so list views need no join. */
export type FollowUpStatusSummary = 'not_started' | 'in_progress' | 'closed';

export interface LeadSource {
  type: LeadSourceType;
  sourceUrl?: string;
  /** Stable id from the origin system (e.g. an OpenAlex author id) — makes re-discovery idempotent. */
  sourceRecordId?: string;
  discoveredAt: Date;
}

export interface LeadPerson {
  name: string;
  /** Lowercased, punctuation-stripped name used for dedupe matching. */
  normalizedNameKey: string;
  email?: string;
  title?: string;
  orcid?: string;
  profileUrl?: string;
  /** From the institute profile page, when published there. */
  phone?: string;
  /** The lab or personal website, from the profile page or ORCID. */
  websiteUrl?: string;
}

/**
 * Whether the person is still at the institute on the lead, as last checked.
 *
 * `moved` means the lead's institution fields now hold the NEW place and
 * `previousInstitution` the old one; `unknown` means the institution fields
 * are blank because no current affiliation could be established. Blank is the
 * honest answer — showing a stale institute sends a salesperson to the wrong
 * campus.
 */
/** One source's answer to "where is this person?", kept so a reviewer can see why. */
export interface AffiliationEvidence {
  source: 'directory' | 'irins' | 'vidwan' | 'orcid' | 'openalex' | string;
  /** What the source says the current institution is; absent = source had nothing. */
  institution?: string;
  /** True when the source positively places them there now (a listing, an open employment). */
  current?: boolean;
  url?: string;
  detail?: string;
}

export interface LeadAffiliation {
  /**
   * `conflict` = the sources disagree and a person should look before anyone visits: ORCID shows a
   * current employment only elsewhere while the latest paper still names the institute, or the
   * OpenAlex author record looks like several people merged under one name. The institute is kept.
   */
  status: 'current' | 'moved' | 'unknown' | 'unverified' | 'conflict';
  verifiedAt: Date;
  /** Which source decided the status (highest-precedence one that had an answer). */
  source: 'openalex' | 'directory' | 'irins' | 'vidwan' | 'orcid' | string;
  /** Everything consulted this time, in precedence order. */
  evidence?: AffiliationEvidence[];
  /** Most recent year a paper named them at the (previous) institute. */
  lastSeenYear?: number;
  previousInstitution?: string;
  previousInstitutionOpenAlexId?: string;
  /** Whether the institute directory still listed them, when that was checked. */
  directoryListed?: boolean;
  note?: string;
}

export interface LeadInstitution {
  name?: string;
  normalizedNameKey?: string;
  /** OpenAlex institution id ("I162827531") when known — exact matching for the affiliation check. */
  openAlexId?: string;
  /**
   * The institute discovery attributed this person to — the fixed reference
   * point every affiliation check is measured against. `name` above is where
   * they are NOW; this is where they were found. Without it a re-check after a
   * move would ask "still at the new place?", answer yes, and forget the move.
   */
  discoveredName?: string;
  discoveredOpenAlexId?: string;
  department?: string;
  country?: string;
  websiteUrl?: string;
  affiliation?: LeadAffiliation;
}

export interface LeadPublication {
  title: string;
  year?: number;
  url?: string;
  sourceId?: string;
}

export interface LeadGrant {
  title: string;
  agency?: string;
  amount?: number;
  year?: number;
  sourceId?: string;
}

/**
 * An instrument the researcher has been seen using, with the evidence for it.
 *
 * `vendor` is the sales meaning: `classone` = a PalmSens/CorrTest owner (an
 * existing customer — upgrade/accessory sale); `competitor` = owns a Gamry,
 * Autolab, BioLogic, CH Instruments or Admiral unit (a proven buyer of this
 * equipment category).
 */
export interface LeadInstrument {
  /** Slug from `data/instrumentBrands.ts`, e.g. "autolab". */
  brandKey: string;
  brand: string;
  vendor: 'classone' | 'competitor';
  /** Specific model when the text named one, e.g. "PGSTAT302N". */
  model?: string;
  /** Human-readable justification, e.g. the paper whose full text mentions it. */
  evidence: string;
  sourceUrl?: string;
  matchedVia: 'fulltext_search' | 'text_match';
  /**
   * True when the sighting is a bare brand name in a paper that does not read as electrochemistry
   * (no model number, no matched sentence, no electrochemical term in the title), e.g. a symposium
   * report "mentioning BioLogic SAS". Kept for a person to check, but not counted as ownership.
   * Set by `mergeInstruments` (see `instrumentNeedsReview`).
   */
  needsReview?: boolean;
}

/** Funding agencies the sales team tracks; anything else is `other` (see `services/funding/fundingAgencies.ts`). */
export type FundingAgency = 'serb' | 'anrf' | 'dst' | 'dbt' | 'icmr' | 'csir' | 'birac' | 'other';

/**
 * A funder (and, when printed, a grant number) acknowledged on the researcher's recent papers.
 * Scheme and year are decoded from the grant number; title, amount and status are not available
 * from acknowledgements (SERB-PRISM has them, looked up by grant number).
 */
export interface FundingAcknowledgement {
  agency: FundingAgency;
  /** Funder name as credited, e.g. "Science and Engineering Research Board". */
  funder: string;
  /** OpenAlex funder id, e.g. "F4320334771". */
  funderId?: string;
  /** Grant number as printed, e.g. "CRG/2022/001541". */
  awardId?: string;
  /** Decoded scheme, e.g. "Core Research Grant (CRG)". */
  scheme?: string;
  /** Sanction year decoded from the grant number. */
  year?: number;
  /** How many of the recent papers acknowledge it. */
  papers: number;
  /** The newest paper that acknowledges it. */
  workTitle?: string;
  workYear?: number;
  workUrl?: string;
}

export interface LeadResearch {
  summary?: string;
  summaryGeneratedAt?: Date;
  summaryModel?: string;
  /**
   * Hash of the source publication/grant ids this summary was built from.
   * Re-summarising is skipped while this is unchanged — the single biggest
   * OpenAI cost saver, since the same professor resurfaces every weekly run.
   */
  contentHash?: string;
  topics: string[];
  recentPublications: LeadPublication[];
  recentGrants: LeadGrant[];
  /** Empty for most leads — the UI omits the section entirely when so. */
  instruments: LeadInstrument[];
  /** Funders and grant numbers acknowledged on recent papers. */
  funding?: FundingAcknowledgement[];
  /** When funding was last read (absent = never; an empty list then means "none acknowledged"). */
  fundingCheckedAt?: Date;
  /** Focus application areas the researcher's work falls in, strongest first (see services/roster/applicationAreas). */
  applicationAreas?: string[];
  /** When the profile/lab/paper web enrichment last ran for this lead. */
  webEnrichedAt?: Date;
}

/** The four qualification signals named in the proposal, each scored 0-100. */
export interface QualificationSignals {
  productRelevance?: number;
  institutionalStrength?: number;
  recency?: number;
  engagementPotential?: number;
}

export interface LeadAiScoring {
  /** Overall 0-100 relevance to Class One's product line. */
  relevanceScore?: number;
  relevanceReasoning?: string;
  qualificationSignals?: QualificationSignals;
  /** References `Product.productId` (a slug string, not a foreign key — Firestore has no joins). */
  recommendedProductIds: string[];
  recommendedProductNotes?: string;
  scoredAt?: Date;
  scoringModel?: string;
}

export interface LeadReview {
  reviewedBy?: string;
  reviewedAt?: Date;
  decision?: 'approved' | 'rejected';
  rejectionReason?: string;
}

export interface Lead {
  id: string;
  status: LeadStatus;
  source: LeadSource;
  person: LeadPerson;
  institution: LeadInstitution;
  research: LeadResearch;
  aiScoring: LeadAiScoring;
  review: LeadReview;
  followUpStatusSummary: FollowUpStatusSummary;
  activeThreadId?: string;
  /** Promoted by the Prospects conveyor but still filling info — not shown in Leads yet. */
  inPipeline?: boolean;
  /** Asked not to be emailed (an unsubscribe reply): no outreach or follow-up is drafted for them. */
  doNotContact?: boolean;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
}

/** Everything needed to create a lead; the rest is defaulted by the repository. */
export type LeadCreateInput = Omit<Lead, 'id' | 'createdAt' | 'updatedAt'>;

// ---------------------------------------------------------------------------
// Email threads (thread history + follow-up tracking in one document)
// ---------------------------------------------------------------------------

export type ThreadStatus = 'draft' | 'open' | 'replied' | 'closed';

export type ThreadClosedReason =
  | 'spam'
  | 'replied'
  | 'max_attempts_reached'
  | 'manual'
  | 'bounced';

export type MessageType =
  | 'initial_outreach'
  | 'follow_up_1'
  | 'follow_up_2'
  /** Inbound: the lead wrote to us. */
  | 'reply'
  /** Outbound: our answer to their mail (AI-drafted, sent only once a person approves it). */
  | 'response'
  /** Outbound: written by a person in Conversations (or sent from Gmail itself and synced). */
  | 'manual'
  /** Outbound: one recipient's copy of a campaign (services/campaigns). */
  | 'campaign'
  /** Outbound: a re-engagement check-in to someone who went quiet (services/email/reengage.ts). */
  | 'check_in'
  /** Outbound: congratulations on a new grant (services/funding/fundingAlerts.ts). */
  | 'grant_note';

export interface ThreadMessage {
  messageId: string;
  direction: 'outbound' | 'inbound';
  type: MessageType;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  sentAt: Date;
  draftedBy?: 'ai' | 'human';
  approvedBy?: string;
  aiDraftModel?: string;
  /** RFC 5322 Message-ID header — what In-Reply-To points at, so replies thread in the recipient's mail app. */
  rfcMessageId?: string;
  /** Inbound only: the sender's address, and what the AI read in the mail. */
  fromAddress?: string;
  /** Everyone the mail was addressed to (unset on mail recorded before this was kept). */
  to?: string[];
  cc?: string[];
  /** Only on our own sent mail. Never used for reply-all. */
  bcc?: string[];
  /** Inbound: when someone opened it in the app (or it was already read in Gmail). Unset = unread. */
  readAt?: Date;
  /** Deleted (in Gmail's Trash). */
  trashedAt?: Date;
  /** A calendar invitation: what we answered. */
  inviteAnswer?: string;
  /** Outbound: the app user who sent it (manual replies, approvals). */
  sentBy?: string;
  attachments?: Array<{ filename: string; mimeType?: string; size?: number }>;
  intent?: InboundIntent;
  summary?: string;
}

/** What an incoming mail is about — set by the AI triage (services/email/inboundTriage.ts). */
export type InboundIntent =
  | 'product_enquiry'
  | 'quote_request'
  | 'support_request'
  | 'meeting_request'
  | 'not_interested'
  | 'unsubscribe'
  | 'out_of_office'
  | 'other';

export interface ThreadFollowUp {
  attemptsSent: number;
  maxAttempts: number;
  lastOutboundAt?: Date;
  /** When the scheduler should next examine this thread. Indexed — drives the whole job. */
  nextCheckAt?: Date;
  replyDetected: boolean;
  replyDetectionMethod?: 'ai_summary' | 'manual' | 'gmail';
  replyDetectedAt?: Date;
  lastAiThreadSummary?: string;
  lastAiCheckAt?: Date;
}

export interface EmailThread {
  id: string;
  /** Whose mailbox it is in (the person's sign-in email); unset = the shared mailbox. */
  mailbox?: string;
  /** With a teammate: internal mail, no lead, no follow-ups, nothing waiting on an answer. */
  team?: boolean;
  /** Absent for someone not (yet) in the CRM — the conversation is with `contactEmail`. */
  leadId?: string;
  /** Who the conversation is with (lowercase). Older threads only have leadEmailSnapshot. */
  contactEmail?: string;
  contactName?: string;
  /** Every outside person on its mails; the conversation shows under each of them. */
  participants?: string[];
  /** Snapshot of the address used, so history stays truthful if the lead's email is later edited. */
  leadEmailSnapshot: string;
  subjectLine: string;
  status: ThreadStatus;
  closedReason?: ThreadClosedReason;
  provider: 'ethereal' | 'gmail';
  providerThreadId?: string;
  /** Bounded by the follow-up policy (initial + 2 follow-ups + replies), so embedding is safe. */
  messages: ThreadMessage[];
  followUp: ThreadFollowUp;
  /** A pending, unsent draft — present only while status is 'draft'. */
  draftType?: MessageType;
  draftSubject?: string;
  draftBody?: string;
  draftModel?: string;
  draftCreatedAt?: Date;
  /** A `response` draft: what the lead's mail was about (not_interested closes the thread once handled). */
  draftIntent?: InboundIntent;
  /**
   * Their message that still wants a real answer from the team — set when they write, cleared when a person
   * answers (or marks it handled). An automatic holding reply does NOT clear it. Drives "needs reply",
   * the overdue digest and auto-replies (services/email/replyWatch.ts).
   */
  awaitingReplySince?: Date;
  /** Auto-reply people: when the holding reply is due (set once overdue; cleared by a real answer). */
  autoReplyDueAt?: Date;
  /** When the last holding reply went out — at most one per message of theirs. */
  autoReplySentAt?: Date;
  /** services/email/mailActions.ts (archivedAt, snoozedAt: the time of the last message then). */
  archivedAt?: Date;
  starredAt?: Date;
  /** Gmail labels, by name. */
  labels?: string[];
  snoozedUntil?: Date;
  snoozedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type EmailThreadCreateInput = Omit<EmailThread, 'id' | 'createdAt' | 'updatedAt'>;

// ---------------------------------------------------------------------------
// Activity log (append-only; backs the dashboard feed and alert count)
// ---------------------------------------------------------------------------

export type ActivityType =
  | 'lead_discovered'
  | 'lead_approved'
  | 'lead_rejected'
  | 'lead_created_manually'
  | 'email_sent'
  | 'follow_up_sent'
  | 'reply_detected'
  | 'thread_closed'
  | 'discovery_run_completed'
  | 'outreach_batch_completed'
  | 'system_error'
  | 'draft_created'
  | 'user_action'
  | 'visit_assigned'
  | 'visit_updated'
  | 'visit_checked_in'
  | 'visit_checked_out'
  | 'booking_created'
  | 'visit_requested'
  | 'trip_planned'
  | 'visit_updated_request'
  | 'call_logged';

export type ActivitySeverity = 'info' | 'warning' | 'critical';

export interface ActivityLogEntry {
  id: string;
  type: ActivityType;
  severity: ActivitySeverity;
  /**
   * Pre-rendered display string, e.g. "New lead discovered — Dr. L. Chen, MIT".
   * Denormalised at write time so the dashboard feed renders with zero lookups.
   */
  message: string;
  relatedLeadId?: string;
  relatedThreadId?: string;
  metadata?: Record<string, unknown>;
  /** Who did it (a signed-in person's email); absent for the system's own work. */
  actor?: string;
  actorName?: string;
  createdAt: Date;
}

export type ActivityLogCreateInput = Omit<ActivityLogEntry, 'id' | 'createdAt'>;

// ---------------------------------------------------------------------------
// Product catalog (grounds the AI's relevance scoring and product mapping)
// ---------------------------------------------------------------------------

export type ProductCategory =
  | 'potentiostat_portable'
  | 'potentiostat_benchtop'
  | 'multi_channel_workstation'
  | 'single_channel_workstation'
  | 'biosensor_kit'
  | 'spectroelectrochemistry'
  | 'application_kit'
  | 'oem_module'
  | 'battery_equipment'
  | 'thin_film_deposition'
  | 'electrode'
  | 'software_sdk'
  | 'accessory';

export interface Product {
  id: string;
  /** Stable slug — the key referenced from `Lead.aiScoring.recommendedProductIds`. */
  productId: string;
  name: string;
  category: ProductCategory;
  tags: string[];
  description?: string;
  /** Research areas this product serves, e.g. batteries, corrosion, catalysis. */
  applicationAreas: string[];
  /** e.g. python, matlab, labview, methodscript. */
  sdkSupport: string[];
  isActive: boolean;
  sourceUrl?: string;
  lastSyncedAt?: Date;
  source?: 'seed' | 'website' | 'manual';
  images?: string[];
  websiteHash?: string;
  aiDerived?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type ProductCreateInput = Omit<Product, 'id' | 'createdAt' | 'updatedAt'>;

// ---------------------------------------------------------------------------
// Faculty roster — every professor/scientist at a target institute, before
// any relevance judgement. Leads are PROMOTED from here; students never enter.
// ---------------------------------------------------------------------------

/** Research domains the roster keeps. Anything else is dropped at build time. */
export type FacultyDomain =
  | 'chemistry'
  | 'biology'
  | 'biotechnology'
  | 'chemical_engineering'
  | 'biochemical_engineering'
  | 'materials'
  | 'energy'
  /** Added 20 Sep 2026 at the owner's request: sensor/MEMS groups in EE buy potentiostats too. */
  | 'electrical'
  | 'civil'
  | 'mechanical'
  | 'other';

/**
 * What kind of position the person holds, from their title.
 *
 * `inferred` means no title was available (an OpenAlex-only record) and the
 * publication history reads as an established researcher; it is kept but
 * tagged so it can be filtered out. `excluded` is a student, postdoc or
 * adjunct/visiting role — recorded so a re-run does not re-evaluate them, but
 * never shown as faculty.
 */
export type FacultyRoleCategory = 'professor' | 'scientist' | 'officer' | 'fellow' | 'inferred' | 'unknown' | 'excluded';

export type FacultySourceType = 'orcid' | 'openalex' | 'faculty_page' | 'vidwan' | 'vidwan_import' | 'manual';

export interface FacultySource {
  type: FacultySourceType;
  /** Stable id in that source: ORCID iD, OpenAlex author id, profile URL. */
  recordId: string;
  url?: string;
  /** What that source said their title/department were, verbatim. */
  title?: string;
  department?: string;
  seenAt: Date;
}

export type FacultyStatus = 'eligible' | 'excluded' | 'promoted';

export interface FacultyMember {
  id: string;
  status: FacultyStatus;
  /** Why an excluded member is excluded ("role: PhD student", "domain: physics"). */
  exclusionReason?: string;
  person: {
    name: string;
    normalizedNameKey: string;
    email?: string;
    title?: string;
    phone?: string;
    websiteUrl?: string;
    profileUrl?: string;
    orcid?: string;
    openAlexAuthorId?: string;
  };
  role: {
    category: FacultyRoleCategory;
    rawTitle?: string;
    /** For `inferred`: the numbers the inference rested on. */
    basis?: string;
  };
  department: {
    name?: string;
    domain: FacultyDomain;
    /** Corrosion terms that let a civil/mechanical member through the gate. */
    gateTerms?: string[];
  };
  institution: LeadInstitution & {
    /** Verified to have moved somewhere outside the IIT/NIT/IIIT list. */
    outsideTarget?: boolean;
  };
  sources: FacultySource[];
  research: {
    topics: string[];
    worksCount?: number;
    hIndex?: number;
    firstPublicationYear?: number;
    lastPublicationYear?: number;
    recentPublications: LeadPublication[];
    /** Abstract/keyword text gathered for scoring. */
    evidenceText?: string;
    instruments: LeadInstrument[];
    /** Funders and grant numbers acknowledged on recent papers (see `LeadResearch.funding`). */
    funding?: FundingAcknowledgement[];
    fundingCheckedAt?: Date;
    /** Focus application areas, strongest first (see LeadResearch.applicationAreas). */
    applicationAreas?: string[];
  };
  relevance: {
    score?: number;
    reasoning?: string;
    recommendedProductIds?: string[];
    recommendedProductNotes?: string;
    signals?: QualificationSignals;
    scoredAt?: Date;
    scoringModel?: string;
  };
  /** Set once promoted into the CRM. */
  leadId?: string;
  promotedAt?: Date;
  tags: string[];
  /** Position on the Prospects conveyor — see services/pipeline/flowEngine.ts. */
  flow?: MemberFlow;
  createdAt: Date;
  updatedAt: Date;
}

export type FlowStage = 'verify' | 'score' | 'promote' | 'fill' | 'done';
export type FlowState = 'idle' | 'queued' | 'processing' | 'review' | 'failed';

export interface MemberFlow {
  stage: FlowStage;
  state: FlowState;
  forced?: boolean;
  attempts?: number;
  nextAttemptAt?: Date;
  lastError?: string;
  note?: string;
  startedAt?: Date;
  updatedAt?: Date;
  runId?: string;
}

export type FacultyMemberCreateInput = Omit<FacultyMember, 'id' | 'createdAt' | 'updatedAt'>;

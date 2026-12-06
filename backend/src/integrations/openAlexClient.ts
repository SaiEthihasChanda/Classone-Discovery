/**
 * OpenAlex — the primary discovery source.
 *
 * A free, structured, public API over ~250M scholarly works. No key, no
 * scraping. Supplying a contact email puts requests in the "polite pool", which
 * is faster and more reliable, so `OPENALEX_MAILTO` is passed when set.
 *
 * Strategy: search recent WORKS matching Class One's product domain, then pull
 * the authors off them. A researcher who just published on electrochemical
 * impedance is a far better lead than one who merely lists it as an interest.
 */
import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { OpenAlexCacheModel } from '../models/openAlexCache.model.js';
import type { DiscoveredCandidate } from '../services/discovery/types.js';
import type { FundingAcknowledgement, LeadPublication } from '../types/domain.js';
import { summariseFunding } from '../services/funding/fundingAgencies.js';
import {
  hasBudgetFor,
  markExhausted,
  OpenAlexBudgetError,
  recordBudgetHeaders,
} from './openAlexBudget.js';
import { openAlexLimiter } from './rateLimiter.js';

const BASE_URL = 'https://api.openalex.org';

/**
 * What OpenAlex charges, measured from its `X-RateLimit-Credits-Used` header
 * (Sept 2026 pricing): any call with free text — the `search` parameter or a
 * `.search:` filter — costs 10 credits; a filter-only list call costs 1; and
 * the page size changes neither. Single-record lookups by id are free.
 */
export const CREDITS_SEARCH_CALL = 10;
export const CREDITS_FILTER_CALL = 1;

/** OpenAlex's maximum page size. Costs the same as asking for one result. */
export const MAX_PAGE_SIZE = 200;

/** True if a request URL contains free-text search and so bills at the higher rate. */
function isSearchCall(url: URL): boolean {
  if (url.searchParams.has('search')) return true;
  return /(^|,)[a-z_.]*\.search:/.test(url.searchParams.get('filter') ?? '');
}

/** Cache key: the URL with credentials removed, hashed. */
function cacheKeyFor(url: URL): { key: string; canonical: string } {
  const stripped = new URL(url.toString());
  stripped.searchParams.delete('api_key');
  stripped.searchParams.delete('mailto');
  stripped.searchParams.sort();
  const canonical = stripped.toString();
  return { key: createHash('sha256').update(canonical).digest('hex'), canonical };
}

/** Cache reads/writes must never break a request — no DB, no cache, carry on. */
async function readCache<T>(key: string): Promise<T | null> {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const hit = await OpenAlexCacheModel.findOne({ key }).lean().exec();
    return (hit?.body as T) ?? null;
  } catch {
    return null;
  }
}

async function writeCache(key: string, canonical: string, body: unknown, credits: number): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  try {
    await OpenAlexCacheModel.updateOne(
      { key },
      { $set: { url: canonical, body, creditsSaved: credits, createdAt: new Date() } },
      { upsert: true },
    ).exec();
  } catch {
    // Best effort.
  }
}

let cacheHitsThisProcess = 0;
let creditsSavedThisProcess = 0;

/** For the config endpoint — how much the cache has been worth since boot. */
export function getCacheStats(): { hits: number; creditsSaved: number } {
  return { hits: cacheHitsThisProcess, creditsSaved: creditsSavedThisProcess };
}

/**
 * Every OpenAlex request goes through here, which is what makes the rate limit
 * and the daily credit budget enforceable globally — no matter how many
 * discovery sources are running in parallel.
 *
 * Uses `fetch` directly rather than the shared helper so the rate-limit headers
 * can be read off the response; the helper only returns a parsed body.
 */
async function fetchOpenAlex<T>(url: string, estimatedCredits?: number): Promise<T> {
  const finalUrl = new URL(url);
  const credits = estimatedCredits ?? (isSearchCall(finalUrl) ? CREDITS_SEARCH_CALL : CREDITS_FILTER_CALL);
  // Single-record lookups (/works/W123) are free and uncapped at OpenAlex, so
  // they must not be refused by the reserve that protects paid calls.
  const isFree = credits === 0;

  // Identical request in the last 24 hours? Serve it without spending anything
  // — and without consulting the budget, since a cache hit is free even when
  // the allowance is gone.
  const { key, canonical } = cacheKeyFor(finalUrl);
  const cached = await readCache<T>(key);
  if (cached) {
    cacheHitsThisProcess += 1;
    creditsSavedThisProcess += credits;
    return cached;
  }

  if (!isFree && !hasBudgetFor(credits)) {
    throw new OpenAlexBudgetError();
  }

  await openAlexLimiter.acquire();

  // The free API key raises the daily allowance from $0.10 to $1.00, so it is
  // attached to every request when configured. Passed as a query parameter,
  // which is the form OpenAlex documents.
  if (env.OPENALEX_API_KEY) {
    finalUrl.searchParams.set('api_key', env.OPENALEX_API_KEY);
  }

  const response = await fetch(finalUrl.toString(), {
    headers: {
      'User-Agent': 'ClassOneSalesBot/1.0 (academic lead research)',
      Accept: 'application/json',
    },
    // A 200-author page with topics and affiliations is ~2 MB; give it room.
    signal: AbortSignal.timeout(45_000),
  });

  recordBudgetHeaders(response.headers);

  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after'));
    markExhausted(Number.isFinite(retryAfter) ? retryAfter : null);
    throw new OpenAlexBudgetError();
  }

  if (!response.ok) {
    // Never echo the URL back — it carries the api_key.
    throw new Error(`OpenAlex ${response.status} ${response.statusText}`);
  }

  const body = (await response.json()) as T;
  await writeCache(key, canonical, body, credits);
  return body;
}


interface OpenAlexAuthor {
  id?: string;
  display_name?: string;
  orcid?: string;
}

interface OpenAlexInstitution {
  id?: string;
  display_name?: string;
  country_code?: string;
  type?: string;
}

interface OpenAlexAuthorship {
  author?: OpenAlexAuthor;
  institutions?: OpenAlexInstitution[];
  is_corresponding?: boolean;
  raw_affiliation_strings?: string[];
}

interface OpenAlexWork {
  id?: string;
  doi?: string;
  title?: string;
  publication_year?: number;
  authorships?: OpenAlexAuthorship[];
  topics?: { display_name?: string }[];
  abstract_inverted_index?: Record<string, number[]>;
  /** Funders the paper thanks, and the grant numbers it prints (see services/funding). */
  funders?: Array<{ id?: string; display_name?: string }>;
  awards?: Array<{ funder_id?: string; funder_display_name?: string; funder_award_id?: string; display_name?: string }>;
}

interface OpenAlexResponse {
  meta?: { count?: number };
  results?: OpenAlexWork[];
}

/**
 * Rebuilds abstract text from OpenAlex's inverted index.
 *
 * OpenAlex stores abstracts as {word: [positions]} for licensing reasons, so the
 * prose has to be reassembled by placing each word at its recorded positions.
 */
function reconstructAbstract(index?: Record<string, number[]>): string {
  if (!index) return '';

  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const position of positions) {
      words[position] = word;
    }
  }
  // Gaps are possible if the index is sparse; filter them out.
  return words.filter(Boolean).join(' ');
}

/**
 * Finds researchers via their recent publications.
 *
 * Only corresponding authors (falling back to first authors) are taken: they are
 * the ones who typically specify and purchase lab equipment, and it keeps a
 * 40-author collaboration paper from producing 40 weak leads.
 */
export async function discoverViaOpenAlex(params: {
  query: string;
  sinceYear: number;
  maxResults: number;
  /**
   * OpenAlex institution ids to restrict results to (see `data/indianInstitutions.ts`).
   * Filtering server-side means we never download records we would only discard.
   * `lineage` rather than `id` so a department or centre under a parent
   * institution still matches its parent.
   */
  institutionIds?: string[];
  /** ISO country code, e.g. "IN". Broader alternative to a specific institution list. */
  countryCode?: string;
  /**
   * `title_abstract` (default) matches topic phrases against titles and
   * abstracts. `fulltext` uses OpenAlex's `search` parameter, which also
   * covers the full text where OpenAlex has it — the only place an instrument
   * brand ("measured on a PalmSens4") is normally written, since it lives in
   * the methods section, not the abstract. The query may use OR and quoted
   * phrases in this mode.
   *
   * `topics` ignores `query` and filters on OpenAlex topic ids instead
   * (`topicIds`). No free text means a 1-credit call instead of 10, and with
   * no relevance ranking available the results are sorted most-cited first
   * within the year window — for lead purposes, a fine proxy for "active,
   * funded group".
   */
  searchMode?: 'title_abstract' | 'fulltext' | 'topics';
  /** Required for `searchMode: 'topics'`. OR-ed together. */
  topicIds?: string[];
  /**
   * Emit a candidate for EVERY author affiliated with a target institution,
   * not just the corresponding one. Used by the instrument-brand search: the
   * instrument belongs to the lab, so the PI listed last and the student
   * listed first both used it. Falls back to the corresponding author when
   * no institution or country filter is in force.
   */
  allTargetAuthors?: boolean;
  /**
   * Which 200-work page to fetch (1-based). A brand or model used widely
   * across 72 institutes has more than 200 papers; callers page until a short
   * page comes back. Each page is its own call and its own credits.
   */
  page?: number;
}): Promise<DiscoveredCandidate[]> {
  const fullText = params.searchMode === 'fulltext';
  const byTopic = params.searchMode === 'topics';
  if (byTopic && (!params.topicIds || params.topicIds.length === 0)) return [];

  const filterParts = [
    ...(fullText || byTopic ? [] : [`title_and_abstract.search:${params.query}`]),
    ...(byTopic ? [`primary_topic.id:${params.topicIds!.join('|')}`] : []),
    `publication_year:>${params.sinceYear - 1}`,
    'is_paratext:false',
  ];

  if (params.institutionIds && params.institutionIds.length > 0) {
    // Pipe means OR within a single filter. A ~72-id list produces a ~1.1 KB
    // URL, comfortably inside limits.
    filterParts.push(`authorships.institutions.lineage:${params.institutionIds.join('|')}`);
  } else if (params.countryCode) {
    filterParts.push(`authorships.institutions.country_code:${params.countryCode.toLowerCase()}`);
  }

  const filters = filterParts.join(',');

  const url = new URL(`${BASE_URL}/works`);
  url.searchParams.set('filter', filters);
  if (fullText) url.searchParams.set('search', params.query);
  // Page size is free, so always take what was asked for up to the maximum.
  url.searchParams.set('per-page', String(Math.min(params.maxResults, MAX_PAGE_SIZE)));
  if (params.page && params.page > 1) url.searchParams.set('page', String(params.page));
  // Topic calls have no relevance score to sort by; most-cited recent work is
  // the next best signal of a group worth contacting.
  if (byTopic) url.searchParams.set('sort', 'cited_by_count:desc');
  // NO explicit sort — OpenAlex defaults to relevance ranking when a search
  // filter is present, and that is what we want. Sorting by publication_year
  // instead returns the NEWEST papers matching any term rather than the best
  // matches, which pulled in genuinely off-topic work (a longevity paper turned
  // up under an impedance-spectroscopy query). Recency is already handled by the
  // publication_year filter above.
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  const data = await fetchOpenAlex<OpenAlexResponse>(url.toString());
  const candidates: DiscoveredCandidate[] = [];

  const targetIds = new Set(params.institutionIds ?? []);
  const targetCountry = params.countryCode?.toUpperCase();

  for (const work of data.results ?? []) {
    const authorships = work.authorships ?? [];
    if (authorships.length === 0) continue;

    // A work matches the institution filter if ANY author is affiliated there —
    // which on an international collaboration is often not the corresponding
    // author. Prefer an author actually at one of the target institutions,
    // otherwise the lead gets attributed to the wrong country entirely.
    const atTargetInstitution = (a: OpenAlexAuthorship): boolean =>
      targetIds.size > 0 &&
      (a.institutions ?? []).some((inst) => {
        const id = inst.id?.split('/').pop();
        return id ? targetIds.has(id) : false;
      });
    const inTargetCountry = (a: OpenAlexAuthorship): boolean =>
      Boolean(targetCountry) &&
      (a.institutions ?? []).some((inst) => inst.country_code?.toUpperCase() === targetCountry);

    let chosenAuthorships: OpenAlexAuthorship[];
    if (params.allTargetAuthors && (targetIds.size > 0 || targetCountry)) {
      chosenAuthorships = authorships.filter((a) =>
        targetIds.size > 0 ? atTargetInstitution(a) : inTargetCountry(a),
      );
    } else {
      const chosen =
        // Best case: corresponding author who is also at a target institution.
        authorships.find((a) => a.is_corresponding && atTargetInstitution(a)) ??
        authorships.find((a) => atTargetInstitution(a)) ??
        authorships.find((a) => a.is_corresponding) ??
        authorships[0];
      chosenAuthorships = chosen ? [chosen] : [];
    }

    const abstract = reconstructAbstract(work.abstract_inverted_index);
    const topics = (work.topics ?? [])
      .map((t) => t.display_name)
      .filter((t): t is string => Boolean(t));

    for (const chosen of chosenAuthorships) {
      const author = chosen.author;
      if (!author?.display_name || !author.id) continue;

      // An author often lists several affiliations on one work — a research centre,
      // a department, and the parent institute. Record the TARGET institution when
      // one is present: "Indian Institute of Technology Indore" is a useful CRM
      // record, "Centre of Excellence for Advanced Materials" is not.
      const affiliations = chosen.institutions ?? [];
      const institution =
        affiliations.find((inst) => {
          const id = inst.id?.split('/').pop();
          return id ? targetIds.has(id) : false;
        }) ?? affiliations[0];

      candidates.push({
        sourceType: 'openalex',
        // The OpenAlex author id is stable and globally unique — ideal for dedupe.
        sourceRecordId: author.id,
        sourceUrl: work.doi ?? work.id,
        name: author.display_name,
        orcid: author.orcid?.replace('https://orcid.org/', ''),
        profileUrl: author.id,
        institutionName: institution?.display_name ?? chosen.raw_affiliation_strings?.[0],
        institutionOpenAlexId: institution?.id?.split('/').pop(),
        country: institution?.country_code,
        publications: work.title
          ? [
              {
                title: work.title,
                year: work.publication_year,
                url: work.doi ?? work.id,
                sourceId: work.id,
              },
            ]
          : [],
        grants: [],
        topics,
        // Abstracts run long; trim before this ever reaches a prompt.
        evidenceText: [work.title, abstract].filter(Boolean).join('. ').slice(0, 1500),
      });
    }
  }

  return candidates;
}

export interface AuthorAffiliations {
  authorId: string;
  /** Institutions named on the author's most recent works. */
  lastKnown: Array<{ id: string; name: string; country?: string; lineage?: string[] }>;
  /**
   * Every institution they have published from, with the years. `lineage` is
   * the institution plus its parents — a joint academy or research centre on a
   * campus carries the parent institute's id here, which is how it is
   * recognised as the same place rather than a move.
   */
  affiliations: Array<{ id: string; name: string; country?: string; years: number[]; lineage?: string[] }>;
}

/**
 * An author's affiliation history — the basis of the "still there?" check.
 *
 * A single-record lookup, free at OpenAlex and served from the 24-hour cache
 * on repeat, so it can run for every lead a discovery run creates.
 */
export async function getAuthorAffiliations(authorId: string): Promise<AuthorAffiliations | null> {
  const id = authorId.split('/').pop();
  if (!id || !/^A\d+$/.test(id)) return null;

  const url = new URL(`${BASE_URL}/authors/${id}`);
  url.searchParams.set('select', 'id,display_name,last_known_institutions,affiliations');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  interface InstitutionWithLineage extends OpenAlexInstitution {
    lineage?: string[];
  }
  interface Record_ {
    id?: string;
    last_known_institutions?: InstitutionWithLineage[];
    affiliations?: Array<{ institution?: InstitutionWithLineage; years?: number[] }>;
  }

  let record: Record_;
  try {
    record = await fetchOpenAlex<Record_>(url.toString(), 0);
  } catch {
    return null;
  }

  const short = (v?: string) => v?.split('/').pop() ?? '';
  return {
    authorId: id,
    lastKnown: (record.last_known_institutions ?? [])
      .filter((i) => i.id && i.display_name)
      .map((i) => ({
        id: short(i.id),
        name: i.display_name!,
        country: i.country_code,
        lineage: (i.lineage ?? []).map(short),
      })),
    affiliations: (record.affiliations ?? [])
      .filter((a) => a.institution?.id && a.institution.display_name)
      .map((a) => ({
        id: short(a.institution!.id),
        name: a.institution!.display_name!,
        country: a.institution!.country_code,
        years: (a.years ?? []).filter((y): y is number => typeof y === 'number'),
        lineage: (a.institution!.lineage ?? []).map(short),
      })),
  };
}

export interface OpenAccessLocation {
  workId: string;
  title?: string;
  isOpenAccess: boolean;
  /** Direct PDF when OpenAlex knows one — the best input for the Methods reader. */
  pdfUrl?: string;
  /** The open landing page (publisher HTML, PMC, a repository) otherwise. */
  landingPageUrl?: string;
}

/**
 * Where a work can be read for free, if anywhere.
 *
 * A single-record lookup, which OpenAlex does not charge for — so resolving a
 * lead's five recent papers costs nothing, and only the ones that are genuinely
 * open get fetched by the scraper. Papers OpenAlex has no full text for are
 * exactly the ones this exists to reach.
 */
export async function getOpenAccessLocation(workId: string): Promise<OpenAccessLocation | null> {
  const id = workId.split('/').pop();
  if (!id || !/^W\d+$/.test(id)) return null;

  const url = new URL(`${BASE_URL}/works/${id}`);
  url.searchParams.set('select', 'id,title,open_access,best_oa_location,primary_location');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  interface Location {
    is_oa?: boolean;
    pdf_url?: string | null;
    landing_page_url?: string | null;
  }
  interface WorkRecord {
    id?: string;
    title?: string;
    open_access?: { is_oa?: boolean };
    best_oa_location?: Location | null;
    primary_location?: Location | null;
  }

  let work: WorkRecord;
  try {
    work = await fetchOpenAlex<WorkRecord>(url.toString(), 0);
  } catch {
    return null;
  }

  const best = work.best_oa_location ?? (work.primary_location?.is_oa ? work.primary_location : null);
  return {
    workId: id,
    title: work.title,
    isOpenAccess: Boolean(work.open_access?.is_oa && best),
    pdfUrl: best?.pdf_url ?? undefined,
    landingPageUrl: best?.landing_page_url ?? undefined,
  };
}

/**
 * A researcher's own papers whose full text matches a query — the basis of the
 * per-lead instrument scan.
 *
 * The bulk discovery run is institute-scoped and page-capped, so it sees a
 * researcher's most relevant paper or two; this asks OpenAlex about ONE
 * author's whole recent output, which is how every instrument a group has
 * written up gets attached to them rather than only the one that happened to
 * surface. Costs a search call (10 credits) per query.
 */
export async function searchAuthorWorks(params: {
  /** OpenAlex author id, "A5072493084" or its URL form. */
  authorId: string;
  /** Full-text expression: brand or model terms, quoted and OR-ed as needed. */
  query: string;
  sinceYear: number;
}): Promise<LeadPublication[]> {
  const id = params.authorId.split('/').pop()!;

  const url = new URL(`${BASE_URL}/works`);
  url.searchParams.set(
    'filter',
    [`authorships.author.id:${id}`, `publication_year:>${params.sinceYear - 1}`, 'is_paratext:false'].join(','),
  );
  url.searchParams.set('search', params.query);
  url.searchParams.set('per-page', String(MAX_PAGE_SIZE));
  url.searchParams.set('select', 'id,doi,title,publication_year');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  const data = await fetchOpenAlex<OpenAlexResponse>(url.toString());
  return (data.results ?? [])
    .filter((w) => w.title)
    .map((w) => ({ title: w.title!, year: w.publication_year, url: w.doi ?? w.id, sourceId: w.id }));
}

/**
 * Looks up a named researcher's publication record.
 *
 * WHY THIS EXISTS: faculty-page scraping yields a name, a title and often an
 * email — but no research evidence, so the scorer sees almost nothing and rates
 * them near zero. The result was perverse: the only leads we could actually
 * contact were the ones ranked worst. Pairing the scraped name with its OpenAlex
 * record gives that lead both an email AND a real score.
 *
 * Constrained by institution id when known, which is what makes this safe for
 * common names — "Rahul Verma" alone is ambiguous, "Rahul Verma at IIT Delhi"
 * usually is not.
 */
export async function lookupAuthorProfile(params: {
  name: string;
  /** OpenAlex institution id to disambiguate against, e.g. "I68891433". */
  institutionId?: string;
  institutionName?: string;
  maxWorks?: number;
  /** Also fetch recent works. Doubles the credit cost — used for single lookups only. */
  includeWorks?: boolean;
}): Promise<{
  matched: boolean;
  orcid?: string;
  profileUrl?: string;
  institutionName?: string;
  topics: string[];
  publications: LeadPublication[];
  evidenceText: string;
} | null> {
  const filters = [`display_name.search:${params.name}`];
  if (params.institutionId) {
    filters.push(`last_known_institutions.id:${params.institutionId}`);
  }

  const url = new URL(`${BASE_URL}/authors`);
  url.searchParams.set('filter', filters.join(','));
  url.searchParams.set('per-page', '3');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  interface AuthorHit {
    id?: string;
    display_name?: string;
    orcid?: string;
    works_count?: number;
    cited_by_count?: number;
    last_known_institutions?: OpenAlexInstitution[];
    topics?: { display_name?: string; count?: number }[];
  }

  const data = await fetchOpenAlex<{ results?: AuthorHit[] }>(url.toString());
  const author = data.results?.[0];

  // No match, or an author with no output — nothing worth attaching.
  if (!author?.id || !author.display_name || (author.works_count ?? 0) === 0) {
    return { matched: false, topics: [], publications: [], evidenceText: '' };
  }

  const topics = (author.topics ?? [])
    .map((t) => t.display_name)
    .filter((t): t is string => Boolean(t))
    .slice(0, 10);

  // Fetching each author's recent works would double the credit cost of every
  // enrichment — and at 10 credits a call against a 1000/day allowance, a single
  // 58-person faculty run would exhaust the entire budget. The author record's
  // own `topics` are derived from exactly that publication history and are
  // enough to score against, so the second call is only made when explicitly
  // asked for (the by-name lookup, which is one researcher at a time).
  let publications: LeadPublication[] = [];
  let abstracts = '';

  if (params.includeWorks) {
    const worksUrl = new URL(`${BASE_URL}/works`);
    worksUrl.searchParams.set('filter', `authorships.author.id:${author.id.split('/').pop()}`);
    worksUrl.searchParams.set('per-page', String(params.maxWorks ?? 5));
    worksUrl.searchParams.set('sort', 'publication_year:desc');
    if (env.OPENALEX_MAILTO) worksUrl.searchParams.set('mailto', env.OPENALEX_MAILTO);

    try {
      const works = await fetchOpenAlex<OpenAlexResponse>(worksUrl.toString());
      publications = (works.results ?? [])
        .filter((w) => w.title)
        .map((w) => ({
          title: w.title!,
          year: w.publication_year,
          url: w.doi ?? w.id,
          sourceId: w.id,
        }));
      abstracts = (works.results ?? [])
        .slice(0, 2)
        .map((w) => reconstructAbstract(w.abstract_inverted_index))
        .filter(Boolean)
        .join(' ');
    } catch {
      // A bonus, not a requirement — topics alone still score usefully.
    }
  }

  const institution = author.last_known_institutions?.[0];

  return {
    matched: true,
    orcid: author.orcid?.replace('https://orcid.org/', ''),
    profileUrl: author.id,
    institutionName: institution?.display_name ?? params.institutionName,
    topics,
    publications,
    evidenceText: [
      topics.length > 0 ? `Research topics: ${topics.join(', ')}.` : '',
      publications.length > 0
        ? `Recent work: ${publications.map((p) => p.title).join('; ')}.`
        : '',
      abstracts,
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 1800),
  };
}

/**
 * Looks up one researcher by name — backs the manual "feed a name to the
 * discovery engine" entry point from the proposal.
 */
export async function findAuthorByName(
  name: string,
  /**
   * OpenAlex institution id to restrict the match to. Turns "Rahul Verma"
   * (hundreds of them) into "Rahul Verma at IIT Delhi" (usually one).
   */
  institutionId?: string,
): Promise<DiscoveredCandidate[]> {
  const url = new URL(`${BASE_URL}/authors`);
  url.searchParams.set('search', name);
  if (institutionId) {
    // lineage rather than id, so someone whose last affiliation is a department
    // or centre under the institute still matches.
    url.searchParams.set('filter', `affiliations.institution.lineage:${institutionId}`);
  }
  url.searchParams.set('per-page', '5');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  interface AuthorSearchResponse {
    results?: Array<{
      id?: string;
      display_name?: string;
      orcid?: string;
      works_count?: number;
      last_known_institutions?: OpenAlexInstitution[];
      topics?: { display_name?: string }[];
    }>;
  }

  const data = await fetchOpenAlex<AuthorSearchResponse>(url.toString());

  return (data.results ?? [])
    .filter((a) => a.id && a.display_name)
    .map((author) => {
      const institution = author.last_known_institutions?.[0];
      const topics = (author.topics ?? [])
        .map((t) => t.display_name)
        .filter((t): t is string => Boolean(t));

      return {
        sourceType: 'manual_discovery_trigger' as const,
        sourceRecordId: author.id!,
        sourceUrl: author.id,
        name: author.display_name!,
        orcid: author.orcid?.replace('https://orcid.org/', ''),
        profileUrl: author.id,
        institutionName: institution?.display_name,
        institutionOpenAlexId: institution?.id?.split('/').pop(),
        country: institution?.country_code,
        publications: [],
        grants: [],
        topics,
        evidenceText: [
          `${author.display_name} has ${author.works_count ?? 0} indexed works.`,
          topics.length > 0 ? `Research topics: ${topics.join(', ')}.` : '',
        ]
          .filter(Boolean)
          .join(' ')
          .slice(0, 1500),
      };
    });
}

// ---------------------------------------------------------------------------
// Roster building: an institute's authors, and one author's recent output
// ---------------------------------------------------------------------------

export interface InstitutionProfile {
  id: string;
  name: string;
  ror?: string;
  homepageUrl?: string;
  /** "IITB", "IIT Bombay" and the like — extra names for the ORCID search. */
  acronyms: string[];
  alternatives: string[];
}

/** The institution record: ROR id, homepage and alternative names. A free single-record lookup. */
export async function getInstitutionProfile(institutionId: string): Promise<InstitutionProfile | null> {
  const id = institutionId.split('/').pop()!;
  const url = new URL(`${BASE_URL}/institutions/${id}`);
  url.searchParams.set('select', 'id,display_name,ror,homepage_url,display_name_acronyms,display_name_alternatives');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);
  interface Response {
    id?: string;
    display_name?: string;
    ror?: string;
    homepage_url?: string;
    display_name_acronyms?: string[];
    display_name_alternatives?: string[];
  }
  let data: Response;
  try {
    data = await fetchOpenAlex<Response>(url.toString(), 0);
  } catch {
    return null;
  }
  if (!data.id || !data.display_name) return null;
  return {
    id,
    name: data.display_name,
    ror: data.ror ?? undefined,
    homepageUrl: data.homepage_url ?? undefined,
    acronyms: data.display_name_acronyms ?? [],
    alternatives: data.display_name_alternatives ?? [],
  };
}

export interface InstitutionAuthor {
  id: string;
  name: string;
  orcid?: string;
  worksCount: number;
  hIndex?: number;
  /** Years the author has published from this institute, from `affiliations`. */
  yearsHere: number[];
  firstPublicationYear?: number;
  lastPublicationYear?: number;
  topics: Array<{ name: string; count: number; subfield?: string; field?: string }>;
  lastKnown: Array<{ id: string; name: string; lineage?: string[] }>;
}

/**
 * Every author whose last known institution is the given one, above a works
 * floor. Cursor-paged at 200 per call; each page is a filter-only call (1
 * credit), so a large IIT costs on the order of 20 credits. This is the roster
 * source that catches researchers with no ORCID and no scrapeable page.
 */
export async function listInstitutionAuthors(params: {
  institutionId: string;
  minWorks?: number;
  onPage?: (fetched: number, total: number) => void;
  limit?: number;
}): Promise<{ authors: InstitutionAuthor[]; total: number }> {
  const id = params.institutionId.split('/').pop()!;
  const minWorks = params.minWorks ?? 5;

  interface AuthorRecord {
    id?: string;
    display_name?: string;
    orcid?: string;
    works_count?: number;
    summary_stats?: { h_index?: number };
    affiliations?: Array<{ institution?: { id?: string }; years?: number[] }>;
    last_known_institutions?: Array<{ id?: string; display_name?: string; lineage?: string[] }>;
    topics?: Array<{
      display_name?: string;
      count?: number;
      subfield?: { display_name?: string };
      field?: { display_name?: string };
    }>;
  }
  interface Response {
    meta?: { count?: number; next_cursor?: string | null };
    results?: AuthorRecord[];
  }

  const authors: InstitutionAuthor[] = [];
  let total = 0;
  let cursor: string | null = '*';
  const short = (v?: string) => (v ?? '').split('/').pop() ?? '';

  while (cursor) {
    const url = new URL(`${BASE_URL}/authors`);
    url.searchParams.set('filter', `last_known_institutions.id:${id},works_count:>${minWorks - 1}`);
    url.searchParams.set('per-page', String(MAX_PAGE_SIZE));
    url.searchParams.set('cursor', cursor);
    url.searchParams.set(
      'select',
      'id,display_name,orcid,works_count,summary_stats,affiliations,last_known_institutions,topics',
    );
    if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

    // One dropped connection must not lose a whole institute: a transient
    // failure is retried; only the allowance running out is final.
    let page: Response | null = null;
    for (let attempt = 1; attempt <= 3 && !page; attempt += 1) {
      try {
        page = await fetchOpenAlex<Response>(url.toString());
      } catch (error) {
        if (error instanceof OpenAlexBudgetError || attempt === 3) throw error;
        await new Promise((r) => setTimeout(r, attempt * 3000));
      }
    }
    if (!page) break;
    total = page.meta?.count ?? total;
    for (const a of page.results ?? []) {
      if (!a.id || !a.display_name) continue;
      const years = (a.affiliations ?? [])
        .flatMap((x) => x.years ?? [])
        .filter((y) => typeof y === 'number');
      const here = (a.affiliations ?? [])
        .filter((x) => short(x.institution?.id) === id)
        .flatMap((x) => x.years ?? []);
      authors.push({
        id: short(a.id),
        name: a.display_name,
        orcid: a.orcid?.replace('https://orcid.org/', ''),
        worksCount: a.works_count ?? 0,
        hIndex: a.summary_stats?.h_index,
        yearsHere: here.sort((x, y) => y - x),
        firstPublicationYear: years.length ? Math.min(...years) : undefined,
        lastPublicationYear: years.length ? Math.max(...years) : undefined,
        topics: (a.topics ?? [])
          .filter((t) => t.display_name)
          .map((t) => ({
            name: t.display_name!,
            count: t.count ?? 0,
            subfield: t.subfield?.display_name,
            field: t.field?.display_name,
          })),
        lastKnown: (a.last_known_institutions ?? [])
          .filter((i) => i.id && i.display_name)
          .map((i) => ({ id: short(i.id), name: i.display_name!, lineage: (i.lineage ?? []).map(short) })),
      });
      if (params.limit && authors.length >= params.limit) break;
    }
    params.onPage?.(authors.length, total);
    if (params.limit && authors.length >= params.limit) break;
    cursor = page.meta?.next_cursor ?? null;
    if ((page.results ?? []).length === 0) break;
  }

  return { authors, total };
}

export interface AuthorRecentWorks {
  publications: LeadPublication[];
  topics: string[];
  /** Titles plus the first few abstracts — what the relevance scorer reads. */
  evidenceText: string;
  /** Funders and grant numbers the papers acknowledge (same call, no extra credit). */
  funding?: FundingAcknowledgement[];
}

/**
 * One author's recent papers with abstracts and topics — a single filter-only
 * call (1 credit). Backs the roster relevance pass, where thousands of people
 * are scored and a 10-credit search per person would be unaffordable.
 */
export async function getAuthorRecentWorks(params: {
  authorId: string;
  sinceYear: number;
  maxWorks?: number;
}): Promise<AuthorRecentWorks> {
  const id = params.authorId.split('/').pop()!;
  const url = new URL(`${BASE_URL}/works`);
  url.searchParams.set(
    'filter',
    [`authorships.author.id:${id}`, `publication_year:>${params.sinceYear - 1}`, 'is_paratext:false'].join(','),
  );
  url.searchParams.set('per-page', String(Math.min(params.maxWorks ?? 25, MAX_PAGE_SIZE)));
  url.searchParams.set('sort', 'publication_year:desc');
  // funders/awards ride on the same call: OpenAlex bills per call, not per field.
  url.searchParams.set('select', 'id,doi,title,publication_year,topics,abstract_inverted_index,funders,awards');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);

  const data = await fetchOpenAlex<OpenAlexResponse>(url.toString());
  const works = (data.results ?? []).filter((w) => w.title);
  const funding = summariseFunding(works);
  const publications = works.map((w) => ({
    title: w.title!,
    year: w.publication_year,
    url: w.doi ?? w.id,
    sourceId: w.id,
  }));
  const topicCounts = new Map<string, number>();
  for (const w of works) {
    for (const t of w.topics ?? []) {
      if (t.display_name) topicCounts.set(t.display_name, (topicCounts.get(t.display_name) ?? 0) + 1);
    }
  }
  const topics = [...topicCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t)
    .slice(0, 10);
  const abstracts = works
    .slice(0, 4)
    .map((w) => reconstructAbstract(w.abstract_inverted_index))
    .filter(Boolean)
    .join(' ');
  return {
    publications,
    topics,
    evidenceText: [
      topics.length ? `Research topics: ${topics.join(', ')}.` : '',
      publications.length ? `Recent work: ${publications.map((p) => p.title).join('; ')}.` : '',
      abstracts,
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 3000),
    funding,
  };
}

/**
 * Only the funding acknowledgements on one author's recent papers — the same filter-only works call
 * (1 credit) with a slim select. Backs the one-off funding backfill for people scored before
 * funding was recorded; the relevance pass gets funding from `getAuthorRecentWorks` instead.
 */
export async function getAuthorFunding(params: { authorId: string; sinceYear: number; maxWorks?: number }): Promise<FundingAcknowledgement[]> {
  const id = params.authorId.split('/').pop()!;
  const url = new URL(`${BASE_URL}/works`);
  url.searchParams.set(
    'filter',
    [`authorships.author.id:${id}`, `publication_year:>${params.sinceYear - 1}`, 'is_paratext:false'].join(','),
  );
  url.searchParams.set('per-page', String(Math.min(params.maxWorks ?? 25, MAX_PAGE_SIZE)));
  url.searchParams.set('sort', 'publication_year:desc');
  url.searchParams.set('select', 'id,doi,title,publication_year,funders,awards');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);
  const data = await fetchOpenAlex<OpenAlexResponse>(url.toString());
  return summariseFunding((data.results ?? []).filter((w) => w.title));
}

/**
 * One author's record — output, topics, ORCID, years at a given institute.
 * A single-record lookup, so free. Used when a paper sighting names someone
 * the roster does not have yet.
 */
export async function getAuthor(authorId: string, institutionId?: string): Promise<InstitutionAuthor | null> {
  const id = authorId.split('/').pop()!;
  const url = new URL(`${BASE_URL}/authors/${id}`);
  url.searchParams.set('select', 'id,display_name,orcid,works_count,summary_stats,affiliations,last_known_institutions,topics');
  if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);
  interface Record_ {
    id?: string;
    display_name?: string;
    orcid?: string;
    works_count?: number;
    summary_stats?: { h_index?: number };
    affiliations?: Array<{ institution?: { id?: string }; years?: number[] }>;
    last_known_institutions?: Array<{ id?: string; display_name?: string; lineage?: string[] }>;
    topics?: Array<{ display_name?: string; count?: number; subfield?: { display_name?: string }; field?: { display_name?: string } }>;
  }
  let a: Record_;
  try {
    a = await fetchOpenAlex<Record_>(url.toString(), 0);
  } catch {
    return null;
  }
  if (!a.id || !a.display_name) return null;
  const short = (v?: string) => (v ?? '').split('/').pop() ?? '';
  const inst = institutionId ? short(institutionId) : undefined;
  const years = (a.affiliations ?? []).flatMap((x) => x.years ?? []).filter((y) => typeof y === 'number');
  return {
    id: short(a.id),
    name: a.display_name,
    orcid: a.orcid?.replace('https://orcid.org/', ''),
    worksCount: a.works_count ?? 0,
    hIndex: a.summary_stats?.h_index,
    yearsHere: inst ? (a.affiliations ?? []).filter((x) => short(x.institution?.id) === inst).flatMap((x) => x.years ?? []).sort((x, y) => y - x) : [],
    firstPublicationYear: years.length ? Math.min(...years) : undefined,
    lastPublicationYear: years.length ? Math.max(...years) : undefined,
    topics: (a.topics ?? [])
      .filter((t) => t.display_name)
      .map((t) => ({ name: t.display_name!, count: t.count ?? 0, subfield: t.subfield?.display_name, field: t.field?.display_name })),
    lastKnown: (a.last_known_institutions ?? [])
      .filter((i) => i.id && i.display_name)
      .map((i) => ({ id: short(i.id), name: i.display_name!, lineage: (i.lineage ?? []).map(short) })),
  };
}

/**
 * Where an institution is: its city and state/region, by OpenAlex id, or by name when no id is
 * known (a search, best match in India). Single-record and search lookups are free. Null when
 * OpenAlex does not know it.
 */
export async function getInstitutionLocation(params: { openAlexId?: string; name?: string }): Promise<{ city?: string; state?: string; lat?: number; lng?: number; openAlexId?: string } | null> {
  interface Geo {
    id?: string;
    geo?: { city?: string; region?: string; latitude?: number; longitude?: number; country_code?: string };
  }
  const pick = (g?: Geo | null) => (g?.geo?.city || g?.geo?.region ? { city: g.geo!.city, state: g.geo!.region, lat: g.geo!.latitude, lng: g.geo!.longitude, openAlexId: g.id?.split('/').pop() } : null);
  try {
    if (params.openAlexId) {
      const url = new URL(`${BASE_URL}/institutions/${params.openAlexId.split('/').pop()}`);
      url.searchParams.set('select', 'id,geo');
      if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);
      return pick(await fetchOpenAlex<Geo>(url.toString(), 0));
    }
    if (params.name?.trim()) {
      const url = new URL(`${BASE_URL}/institutions`);
      url.searchParams.set('search', params.name.trim());
      url.searchParams.set('filter', 'country_code:in');
      url.searchParams.set('per-page', '1');
      url.searchParams.set('select', 'id,geo');
      if (env.OPENALEX_MAILTO) url.searchParams.set('mailto', env.OPENALEX_MAILTO);
      return pick((await fetchOpenAlex<{ results?: Geo[] }>(url.toString(), 0)).results?.[0]);
    }
  } catch {
    return null;
  }
  return null;
}

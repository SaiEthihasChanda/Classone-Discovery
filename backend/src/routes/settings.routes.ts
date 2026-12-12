import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../middleware/errorHandler.js';
import {
  getSettings,
  resetSettings,
  updateSettings,
  type ScrapeTargetConfig,
} from '../services/settings/settingsService.js';
import { INDIAN_INSTITUTIONS, institutionCounts } from '../data/indianInstitutions.js';
import { env } from '../config/env.js';
import { getAiProvider } from '../services/ai/enrichmentService.js';
import { getBackfillUsage } from '../integrations/geminiBackfillBudget.js';
import { MailboxAccountModel } from '../models/mailboxAccount.model.js';
import { AppUserModel } from '../models/appUser.model.js';
import { setState } from '../models/systemState.model.js';
import { refreshSharedMailbox, SENDING_MAILBOX_STATE, sharedMailbox } from '../services/email/mailboxContext.js';

export const settingsRouter = Router();

/**
 * GET /api/settings/outreach — the email + AI configuration in effect. Mostly
 * from .env (not the editable settings document), so read-only; secrets are
 * reported only as set / not set.
 */
settingsRouter.get(
  '/outreach',
  asyncHandler(async (_req, res) => {
    const usage = await getBackfillUsage();
    const accounts = await MailboxAccountModel.find({}, { email: 1, gmailAddress: 1, lastError: 1 }).sort({ connectedAt: 1 }).lean();
    const key = await refreshSharedMailbox();
    const sender = accounts.find((a) => a.email === key);
    res.json({
      email: {
        provider: env.EMAIL_PROVIDER,
        fromName: env.EMAIL_FROM_NAME,
        fromAddress: sender?.gmailAddress ?? sharedMailbox(),
        gmailConfigured: Boolean(sender),
        // Connected Gmails, and the one that sends mail about no one in particular (new-product launches, unassigned alerts).
        mailboxes: accounts.map((a) => ({ email: a.email, gmailAddress: a.gmailAddress, error: a.lastError ?? undefined })),
        sendingMailbox: sender ? key : null,
      },
      followUp: {
        waitDays: env.FOLLOWUP_WAIT_DAYS,
        maxAttempts: env.FOLLOWUP_MAX_ATTEMPTS,
        schedule: `every ${env.FOLLOWUP_CHECK_MINUTES} min`,
        cronEnabled: true, // the follow-up check always runs now (jobs/scheduler.ts)
      },
      ai: {
        scoringProvider: getAiProvider().name,
        scoringKeySet: Boolean(env.GEMINI_API_KEY),
        backfillKeySet: Boolean(env.GEMINI_BACKFILL_API_KEY),
        backfillModel: env.GEMINI_BACKFILL_MODEL,
        backfillUsage: usage,
      },
    });
  }),
);

/** PUT /api/settings/sending-mailbox — admins pick which connected Gmail sends the app's own mail. */
settingsRouter.put(
  '/sending-mailbox',
  asyncHandler(async (req, res) => {
    if (req.user && req.user.role !== 'admin') throw new ApiError(403, 'Only admins choose the sending mailbox.');
    const { email } = z.object({ email: z.string().trim().toLowerCase().email() }).parse(req.body ?? {});
    if (!(await MailboxAccountModel.exists({ email }))) throw new ApiError(400, 'That Gmail is not connected.');
    await setState(SENDING_MAILBOX_STATE, email);
    res.json({ sendingMailbox: await refreshSharedMailbox() });
  }),
);

const targetSchema = z.object({
  targetId: z.string().optional(),
  universityName: z.string().trim().min(1, 'Institution name is required'),
  department: z.string().trim().optional(),
  url: z.string().trim().url('Must be a valid URL'),
  enabled: z.boolean().default(true),
  note: z.string().trim().optional(),
});

const instrumentBrandSchema = z.object({
  key: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[a-z0-9-]+$/, 'Key must be lowercase letters, digits and dashes'),
  brand: z.string().trim().min(2, 'Brand name is required').max(80),
  vendor: z.enum(['classone', 'competitor']),
  // Model names are derived from the catalog, never posted by the client.
  searchAliases: z.array(z.string().trim().min(2).max(60)).max(25).optional(),
  enabled: z.boolean().default(true),
  searchEnabled: z.boolean().default(false),
});

const settingsPatchSchema = z.object({
  discovery: z
    .object({
      queries: z.array(z.string().trim().min(2)).max(60).optional(),
      disabledKeywordGroups: z.array(z.string()).optional(),
      instrumentSearchEnabled: z.boolean().optional(),
      identifyModels: z.boolean().optional(),
      instrumentLookbackYears: z.number().int().min(1).max(30).optional(),
      verifyAffiliations: z.boolean().optional(),
      useOrcidForAffiliation: z.boolean().optional(),
      affiliationRegistries: z
        .array(
          z.object({
            key: z.string().trim().min(2).max(40).regex(/^[a-z0-9-]+$/),
            label: z.string().trim().min(2).max(80),
            searchUrl: z
              .string()
              .trim()
              .url()
              .refine((u) => u.includes('{name}'), 'Search URL must contain {name}'),
            enabled: z.boolean().default(false),
            note: z.string().trim().max(200).optional(),
          }),
        )
        .max(10)
        .optional(),
      instrumentBrands: z.array(instrumentBrandSchema).max(40).optional(),
      rosterAlwaysKeep: z
        .array(
          z.object({
            name: z.string().trim().min(2).max(120),
            orcid: z.string().trim().regex(/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/, 'ORCID looks like 0000-0000-0000-0000').optional().or(z.literal('')),
            openAlexAuthorId: z.string().trim().regex(/^A\d{6,}$/, 'OpenAlex author ids look like A5072493084').optional().or(z.literal('')),
            institution: z.string().trim().max(160).optional().or(z.literal('')),
            note: z.string().trim().max(200).optional().or(z.literal('')),
          }),
        )
        .max(500)
        .optional(),
      region: z.enum(['indian_institutes', 'india', 'global']).optional(),
      institutionKinds: z.array(z.enum(['IIT', 'NIT', 'IIIT'])).optional(),
      disabledInstitutionIds: z.array(z.string()).optional(),
      sinceYear: z.number().int().min(1990).max(2100).optional(),
      enrichFacultyFromOpenAlex: z.boolean().optional(),
    })
    .optional(),
  scraping: z
    .object({
      allowBrowser: z.boolean().optional(),
      allowProxy: z.boolean().optional(),
      followProfiles: z.boolean().optional(),
      maxProfileFetches: z.number().int().min(0).max(100).optional(),
      enrichFromLabSites: z.boolean().optional(),
      maxEnrichmentPagesPerLead: z.number().int().min(1).max(30).optional(),
      readOpenAccessPapers: z.boolean().optional(),
      maxPapersPerLead: z.number().int().min(0).max(10).optional(),
    })
    .optional(),
  facultyTargets: z.array(targetSchema).optional(),
  newsTargets: z.array(targetSchema).optional(),
});

/** Ensures every target has a stable id, so the UI can key and edit rows. */
function withIds(targets: z.infer<typeof targetSchema>[]): ScrapeTargetConfig[] {
  return targets.map((t) => ({
    targetId: t.targetId ?? randomUUID(),
    universityName: t.universityName,
    department: t.department,
    url: t.url,
    enabled: t.enabled,
    note: t.note,
  }));
}

// GET /api/settings — everything the Settings page renders.
settingsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const settings = await getSettings();
    res.json({
      ...settings,
      // Sent alongside so the institution picker can render without a second call.
      institutions: {
        items: [...INDIAN_INSTITUTIONS].sort((a, b) => b.worksCount - a.worksCount),
        counts: institutionCounts(),
        total: INDIAN_INSTITUTIONS.length,
      },
    });
  }),
);

// PATCH /api/settings — partial update.
settingsRouter.patch(
  '/',
  asyncHandler(async (req, res) => {
    const body = settingsPatchSchema.parse(req.body);

    const updated = await updateSettings({
      ...(body.discovery ? { discovery: body.discovery as never } : {}),
      ...(body.scraping ? { scraping: body.scraping as never } : {}),
      ...(body.facultyTargets ? { facultyTargets: withIds(body.facultyTargets) } : {}),
      ...(body.newsTargets ? { newsTargets: withIds(body.newsTargets) } : {}),
    });

    res.json(updated);
  }),
);

// POST /api/settings/targets — add one scrape target.
settingsRouter.post(
  '/targets',
  asyncHandler(async (req, res) => {
    const schema = targetSchema.extend({ kind: z.enum(['faculty', 'news']) });
    const body = schema.parse(req.body);
    const settings = await getSettings();

    const list = body.kind === 'faculty' ? settings.facultyTargets : settings.newsTargets;
    if (list.some((t) => t.url === body.url)) {
      throw ApiError.badRequest('That URL is already in the list');
    }

    const target: ScrapeTargetConfig = {
      targetId: randomUUID(),
      universityName: body.universityName,
      department: body.department,
      url: body.url,
      enabled: body.enabled,
      note: body.note,
    };

    const updated = await updateSettings(
      body.kind === 'faculty'
        ? { facultyTargets: [...settings.facultyTargets, target] }
        : { newsTargets: [...settings.newsTargets, target] },
    );

    res.status(201).json(updated);
  }),
);

// DELETE /api/settings/targets/:id
settingsRouter.delete(
  '/targets/:id',
  asyncHandler(async (req, res) => {
    const id = req.params.id!;
    const settings = await getSettings();

    const faculty = settings.facultyTargets.filter((t) => t.targetId !== id);
    const news = settings.newsTargets.filter((t) => t.targetId !== id);

    if (
      faculty.length === settings.facultyTargets.length &&
      news.length === settings.newsTargets.length
    ) {
      throw ApiError.notFound('Target');
    }

    res.json(await updateSettings({ facultyTargets: faculty, newsTargets: news }));
  }),
);

// POST /api/settings/reset — back to the seed-file values.
settingsRouter.post(
  '/reset',
  asyncHandler(async (_req, res) => {
    res.json(await resetSettings());
  }),
);

/**
 * Mailbox history: import older mail onto people's conversations (no AI, nothing drafted or sent).
 * GET is open to every signed-in user; starting one is admin-only (any non-GET under /settings).
 */
settingsRouter.get(
  '/mailbox-import',
  asyncHandler(async (_req, res) => {
    const { historyImportStatus } = await import('../services/email/inboxPoller.js');
    res.json({ import: await historyImportStatus() });
  }),
);

settingsRouter.post(
  '/mailbox-import',
  asyncHandler(async (req, res) => {
    const body = z.object({ from: z.coerce.date(), to: z.coerce.date() }).parse(req.body ?? {});
    const to = new Date(Math.min(body.to.getTime() + 86_400_000, Date.now())); // the end day counts in full
    if (body.from >= to) throw new ApiError(400, 'The start date must be before the end date.');
    if (to.getTime() - body.from.getTime() > 366 * 86_400_000) throw new ApiError(400, 'Import at most a year at a time.');
    const { startHistoryImport } = await import('../services/email/inboxPoller.js');
    res.status(202).json({ import: await startHistoryImport(body.from, to) });
  }),
);

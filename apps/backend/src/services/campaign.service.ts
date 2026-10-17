import { prisma } from '../config/database.js';
import { marketingQueue } from '../queues/index.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { cleanPhone } from './contact.service.js';
import { assertCanAffordBulkSend } from './billing-wallet.service.js';
import {
  isValidWhatsappNumber,
  assertMarketingContentAllowed,
  assertOrgCanSendTemplate,
  assertTemplateRecipientCapacity,
} from './messaging-safety.service.js';

export interface CsvContactItem {
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  customAttributes?: Record<string, string>;
}

export interface CreateCampaignInput {
  name: string;
  templateId: string;
  headerMediaUrl?: string;
  scheduledAt?: string;
  audienceSource?: 'CRM' | 'CSV' | 'REPEAT';
  tagIds?: string[];
  csvContacts?: CsvContactItem[];
  // REPEAT audience only — Relaunch's "same customers as before" targeting.
  repeatContactIds?: string[];
  isBatchEnabled?: boolean;
  batchSize?: number;
  batchIntervalMinutes?: number;
  variableMapping?: Record<string, string>;
  campaignKnowledgeBase?: string;
  // CSV audience only — when false, a phone number that doesn't already
  // exist as a CRM contact is still created (CampaignRecipient.contactId is
  // a required FK, so a row must exist to track delivery), but immediately
  // soft-deleted so it never shows up in Contacts CRM. Existing CRM contacts
  // matched by phone are never touched by this flag either way.
  saveContactsToCrm?: boolean;
  // When set, a recipient's first reply to THIS campaign auto-starts this
  // Chatbot Flow (see webhook.worker.ts's campaign-triggered-flow check)
  // instead of going through normal keyword-trigger matching.
  triggerFlowId?: string;
  // Required for MARKETING templates: the sender confirms every recipient
  // opted in to WhatsApp messages from this business. Stored on the campaign
  // (who + when) as evidence for Meta policy reviews.
  consentConfirmed?: boolean;
  consentConfirmedById?: string;
}

/**
 * Policy gates shared by launch and resume: org not paused, content not
 * high-risk, consent attested, and the batch fits today's safe sending
 * volume (only checked when everything would go out now — a batched or
 * scheduled campaign is re-checked message by message in campaign.worker).
 */
async function assertCampaignSendAllowed(
  organizationId: string,
  template: { name: string; category: string | null; components: unknown },
  opts: { recipientCount: number; immediateRecipients: number }
) {
  await assertOrgCanSendTemplate(organizationId, template.category);
  await assertMarketingContentAllowed(organizationId, template);
  if (opts.immediateRecipients > 0) {
    await assertTemplateRecipientCapacity(organizationId, opts.immediateRecipients);
  }
}

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function formatTitleCase(str?: string | null): string {
  if (!str || !str.trim()) return '';
  const cleanStr = str.trim().replace(/^["']+|["']+$|["']/g, '');
  if (!cleanStr) return '';
  return cleanStr
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

export function parseFullName(rawName?: string | null): { firstName: string; lastName?: string } {
  if (!rawName || !rawName.trim()) return { firstName: 'Customer' };
  const formatted = formatTitleCase(rawName);
  const parts = formatted.split(' ');
  const firstName = parts[0] || 'Customer';
  const lastName = parts.slice(1).join(' ');
  return { firstName, lastName: lastName || undefined };
}

export async function createCampaign(organizationId: string, input: CreateCampaignInput) {
  // Gracefully handle lookup by UUID, template name, or metaTemplateId
  const isUuid = UUID_REGEX.test(input.templateId);

  const template = await prisma.template.findFirst({
    where: {
      organizationId,
      ...(isUuid
        ? { id: input.templateId }
        : {
            OR: [
              { name: input.templateId },
              { metaTemplateId: input.templateId },
            ],
          }),
    },
  });

  if (!template) {
    throw new AppError(
      `Template "${input.templateId}" not found. Please sync approved templates in Settings or select a valid template.`,
      404,
      'TEMPLATE_NOT_FOUND'
    );
  }
  if (template.status !== 'APPROVED') {
    throw new AppError(
      `Template "${template.name}" is currently in "${template.status}" status. Only APPROVED WhatsApp templates can be used for dispatches.`,
      400,
      'TEMPLATE_NOT_APPROVED'
    );
  }

  // A template with an IMAGE/VIDEO/DOCUMENT header is structurally
  // incomplete without that media on every single send — Meta rejects the
  // whole message with a cryptic (#132012) "Parameter format does not
  // match" error per-recipient instead of a clear upfront explanation.
  // Catching it here means one clear error at campaign-creation time
  // instead of every recipient silently ending up FAILED.
  const headerComp = Array.isArray(template.components)
    ? (template.components as any[]).find((c) => String(c?.type).toUpperCase() === 'HEADER')
    : null;
  const requiresMediaHeader = headerComp && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(headerComp.format).toUpperCase());
  if (requiresMediaHeader && !input.headerMediaUrl?.trim()) {
    throw new AppError(
      `Template "${template.name}" requires a ${String(headerComp.format).toLowerCase()} header — upload one before launching this campaign.`,
      400,
      'TEMPLATE_HEADER_MEDIA_REQUIRED'
    );
  }

  await assertOrgCanSendTemplate(organizationId, template.category);
  await assertMarketingContentAllowed(organizationId, template);
  const isMarketing = (template.category || '').toUpperCase() === 'MARKETING';
  if (isMarketing && input.consentConfirmed !== true) {
    throw new AppError(
      'Please confirm that every contact in this audience has opted in to receive WhatsApp marketing messages from your business. Messaging people who did not opt in is the most common reason WhatsApp bans a number.',
      400,
      'CONSENT_REQUIRED'
    );
  }

  let targetContacts: Array<{ id: string; phoneNumber: string; firstName?: string | null }> = [];

  const skippedCsvRows: string[] = [];

  if (input.audienceSource === 'CSV' && input.csvContacts?.length) {
    // ── Option B: CSV Upload Specific Audience (Full Name in CRM, First Name in Campaign) ──
    const processedPhones = new Set<string>();
    const saveToCrm = input.saveContactsToCrm !== false;

    for (const rawContact of input.csvContacts) {
      if (!rawContact.phoneNumber) continue;
      const formattedPhone = cleanPhone(rawContact.phoneNumber);
      // A malformed CSV row (e.g. a comma inside an unquoted business name
      // shifting every later column for that row) can hand this a garbled,
      // oversized value instead of a real phone number. Contact.phoneNumber
      // is VarChar(50) — writing anything longer used to throw an opaque,
      // unhandled Prisma error that aborted the ENTIRE campaign, not just
      // this one bad row. Skip it and keep the rest of the batch going.
      // Also skips numbers that can't be real WhatsApp numbers (Excel-
      // truncated, missing digits) — on 2026-10-17 a CSV of 7-8 digit
      // "numbers" produced hundreds of "undeliverable" errors, a direct hit
      // to the number's quality rating.
      if (!formattedPhone || formattedPhone.length > 50 || !isValidWhatsappNumber(formattedPhone)) {
        skippedCsvRows.push(rawContact.phoneNumber);
        continue;
      }
      if (processedPhones.has(formattedPhone)) continue; // Skip duplicate inside CSV file
      processedPhones.add(formattedPhone);

      const { firstName, lastName } = parseFullName(rawContact.firstName);
      // Same defensive truncation for the other CSV-sourced fields — a
      // shifted row can just as easily hand a too-long value to firstName/
      // lastName (VarChar(100)) or email (VarChar(255)).
      const safeFirstName = firstName?.slice(0, 100);
      const safeLastName = lastName?.slice(0, 100);
      const safeEmail = rawContact.email?.trim().slice(0, 255) || undefined;

      // Find existing contact in CRM (Deduplication against existing database)
      let contact = await prisma.contact.findUnique({
        where: {
          organizationId_phoneNumber: {
            organizationId,
            phoneNumber: formattedPhone,
          },
        },
      });
      const isNewlyCreatedThisRun = !contact;

      if (!contact) {
        contact = await prisma.contact.create({
          data: {
            organizationId,
            phoneNumber: formattedPhone,
            firstName: safeFirstName,
            lastName: safeLastName,
            email: safeEmail,
            customAttributes: rawContact.customAttributes || {},
            isOptedIn: true,
            // A CampaignRecipient row always needs a real contactId (required
            // FK, used for delivery-status tracking/analytics) — when the
            // agent declined to save this as a real CRM contact, mark it
            // deleted immediately so it's invisible in Contacts CRM from the
            // start. If this number messages in later, the inbound-message
            // contact lookup only matches non-deleted contacts, so it gets a
            // fresh, visible contact rather than resurrecting this one.
            ...(saveToCrm ? {} : { deletedAt: new Date() }),
          },
        });
      } else {
        // Update contact with customAttributes and name if available
        contact = await prisma.contact.update({
          where: { id: contact.id },
          data: {
            ...(safeFirstName && (!contact.firstName || contact.firstName === 'Customer') ? { firstName: safeFirstName, ...(safeLastName ? { lastName: safeLastName } : {}) } : {}),
            ...(rawContact.customAttributes ? { customAttributes: { ...((contact.customAttributes as object) || {}), ...rawContact.customAttributes } } : {}),
          },
        });
      }

      // A contact we ourselves just soft-deleted a moment ago (the
      // saveContactsToCrm: false path above) must still receive this
      // campaign — only a genuinely pre-existing deleted/opted-out contact
      // is meant to be excluded here.
      const intentionallyHiddenJustNow = isNewlyCreatedThisRun && !saveToCrm;
      if (contact.isOptedIn !== false && (!contact.deletedAt || intentionallyHiddenJustNow)) {
        targetContacts.push({
          id: contact.id,
          phoneNumber: contact.phoneNumber,
          firstName: contact.firstName || firstName,
        });
      }
    }
  } else if (input.audienceSource === 'REPEAT' && input.repeatContactIds?.length) {
    // ── Relaunch: the exact same contacts as a previous campaign ───────────
    // Re-checked against current deletedAt/isOptedIn state rather than
    // trusting the old recipient list blindly — someone who unsubscribed or
    // was deleted since the original send must not receive this one either.
    targetContacts = await prisma.contact.findMany({
      where: { id: { in: input.repeatContactIds }, organizationId, deletedAt: null, NOT: { isOptedIn: false } },
      select: { id: true, phoneNumber: true, firstName: true },
    });
  } else {
    // ── Option A: Existing CRM Audience Selection ──────────────────────────
    const contactWhere: any = { organizationId, deletedAt: null, NOT: { isOptedIn: false } };
    if (input.tagIds?.length) {
      contactWhere.tags = { some: { tagId: { in: input.tagIds } } };
    }

    targetContacts = await prisma.contact.findMany({
      where: contactWhere,
      select: { id: true, phoneNumber: true, firstName: true },
    });
  }

  // CRM/REPEAT audiences can hold numbers saved before validation existed.
  targetContacts = targetContacts.filter((c) => isValidWhatsappNumber(c.phoneNumber));

  if (!targetContacts.length) {
    throw new AppError('No eligible opted-in contacts found for the selected campaign audience.', 400, 'NO_TARGET_CONTACTS');
  }

  // Scheduled campaigns are only checked per message when they actually run
  // (the org may well recharge before then); an immediate launch fails fast
  // here instead of creating a campaign whose every recipient will fail.
  if (!input.scheduledAt) {
    await assertCanAffordBulkSend(organizationId, template.category, targetContacts.length);
  }

  let triggerFlowId: string | null = null;
  if (input.triggerFlowId) {
    const flow = await prisma.flow.findFirst({ where: { id: input.triggerFlowId, organizationId }, select: { id: true, isActive: true } });
    if (!flow) throw new AppError('Selected Chatbot Flow not found.', 404, 'FLOW_NOT_FOUND');
    if (!flow.isActive) throw new AppError('Selected Chatbot Flow is not active.', 400, 'FLOW_NOT_ACTIVE');
    triggerFlowId = flow.id;
  }

  const isBatchEnabled = Boolean(input.isBatchEnabled);
  const batchSize = Math.max(50, Number(input.batchSize) || 50);
  const batchIntervalMinutes = Math.max(1, Number(input.batchIntervalMinutes) || 20);

  await assertCampaignSendAllowed(organizationId, template, {
    recipientCount: targetContacts.length,
    immediateRecipients: input.scheduledAt ? 0 : isBatchEnabled ? Math.min(batchSize, targetContacts.length) : targetContacts.length,
  });

  // Create campaign record with recipient snapshots
  const campaign = await prisma.campaign.create({
    data: {
      organizationId,
      templateId: template.id,
      name: input.name,
      status: input.scheduledAt ? 'SCHEDULED' : 'PROCESSING',
      scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : null,
      totalTarget: targetContacts.length,
      isBatchEnabled,
      batchSize,
      batchIntervalMinutes,
      variableMapping: input.variableMapping || {},
      campaignKnowledgeBase: input.campaignKnowledgeBase?.trim() || null,
      headerMediaUrl: input.headerMediaUrl?.trim() || null,
      triggerFlowId,
      consentConfirmedAt: input.consentConfirmed ? new Date() : null,
      consentConfirmedById: input.consentConfirmed ? input.consentConfirmedById || null : null,
      recipients: {
        create: targetContacts.map((c) => ({
          contactId: c.id,
          phoneNumberSnapshot: c.phoneNumber,
          nameSnapshot: c.firstName ? c.firstName.split(' ')[0] : 'Customer',
          status: 'ACCEPTED',
        })),
      },
    },
    include: { template: true },
  });

  // Enqueue jobs to BullMQ marketing queue
  const baseDelay = input.scheduledAt ? Math.max(0, new Date(input.scheduledAt).getTime() - Date.now()) : 0;
  const batchIntervalMs = batchIntervalMinutes * 60 * 1000;

  for (let i = 0; i < targetContacts.length; i++) {
    const contact = targetContacts[i];
    const batchIndex = isBatchEnabled ? Math.floor(i / batchSize) : 0;
    const batchDelayMs = isBatchEnabled ? batchIndex * batchIntervalMs : 0;
    const totalJobDelay = baseDelay + batchDelayMs;

    await marketingQueue.add(
      'send-campaign-message',
      {
        campaignId: campaign.id,
        organizationId,
        contactId: contact.id,
        phoneNumber: contact.phoneNumber,
        templateName: template.name,
        templateLanguage: template.language,
        headerMediaUrl: input.headerMediaUrl,
      },
      { delay: totalJobDelay }
    );
  }

  // Lets the frontend tell the org admin "N rows were skipped, check your
  // CSV" instead of them only ever seeing a clean success with a lower
  // recipient count than they expected and no idea why.
  return { ...campaign, skippedCsvRowCount: skippedCsvRows.length, skippedCsvRowSamples: skippedCsvRows.slice(0, 5) };
}

/**
 * Same-audience contactIds for a previous campaign, re-checked against
 * current opt-in/deletion state — powers the Create Campaign modal's
 * "Same Contacts as Before" audience option (the Relaunch/Copy flow).
 */
export async function getCampaignRepeatAudience(organizationId: string, campaignId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, organizationId },
    include: { recipients: { select: { contactId: true } } },
  });
  if (!campaign) throw new AppError('Campaign not found.', 404, 'CAMPAIGN_NOT_FOUND');

  const allContactIds = Array.from(new Set(campaign.recipients.map((r) => r.contactId)));
  if (allContactIds.length === 0) return { contactIds: [], count: 0 };

  const eligible = await prisma.contact.findMany({
    where: { id: { in: allContactIds }, organizationId, deletedAt: null, NOT: { isOptedIn: false } },
    select: { id: true },
  });

  return { contactIds: eligible.map((c) => c.id), count: eligible.length };
}

/**
 * Relaunch — a new campaign send, same template/settings, targeted at the
 * exact same contacts a previous campaign reached (re-checked against
 * current opt-in/deletion state, so anyone who unsubscribed since then is
 * correctly excluded). Reuses createCampaign's full pipeline (recipient
 * snapshotting, billing, BullMQ enqueueing) via audienceSource: 'REPEAT'
 * rather than duplicating any of that logic here.
 */
export async function relaunchCampaign(
  organizationId: string,
  campaignId: string,
  name?: string,
  consent?: { confirmed?: boolean; userId?: string }
) {
  const original = await prisma.campaign.findFirst({
    where: { id: campaignId, organizationId },
    include: { recipients: { select: { contactId: true } } },
  });

  if (!original) throw new AppError('Campaign not found.', 404, 'CAMPAIGN_NOT_FOUND');

  const repeatContactIds = Array.from(new Set(original.recipients.map((r) => r.contactId)));
  if (repeatContactIds.length === 0) {
    throw new AppError('This campaign has no recipients to relaunch to.', 400, 'NO_TARGET_CONTACTS');
  }

  if (!original.headerMediaUrl?.trim()) {
    const template = await prisma.template.findFirst({ where: { id: original.templateId, organizationId } });
    const headerComp = Array.isArray(template?.components)
      ? (template!.components as any[]).find((c) => String(c?.type).toUpperCase() === 'HEADER')
      : null;
    if (headerComp && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(headerComp.format).toUpperCase())) {
      throw new AppError(
        `This campaign's template requires a ${String(headerComp.format).toLowerCase()} header, but the original campaign wasn't saved with one — Meta will reject every send without it. Use "Copy" instead, which lets you upload one before launching.`,
        400,
        'TEMPLATE_HEADER_MEDIA_REQUIRED'
      );
    }
  }

  return createCampaign(organizationId, {
    consentConfirmed: Boolean(original.consentConfirmedAt) || consent?.confirmed === true,
    consentConfirmedById: original.consentConfirmedById || consent?.userId,
    name: name?.trim() || `${original.name} (Relaunch)`,
    templateId: original.templateId,
    headerMediaUrl: original.headerMediaUrl || undefined,
    audienceSource: 'REPEAT',
    repeatContactIds,
    isBatchEnabled: original.isBatchEnabled,
    batchSize: original.batchSize,
    batchIntervalMinutes: original.batchIntervalMinutes,
    variableMapping: (original.variableMapping as Record<string, string>) || {},
    campaignKnowledgeBase: original.campaignKnowledgeBase || undefined,
    triggerFlowId: original.triggerFlowId || undefined,
  });
}

export async function listCampaigns(organizationId: string) {
  const campaigns = await prisma.campaign.findMany({
    where: {
      organizationId,
    },
    include: {
      template: { select: { id: true, name: true, category: true } },
      triggerFlow: { select: { id: true, name: true, isActive: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  return Promise.all(
    campaigns.map(async (c) => {
      const [sentCount, deliveredCount, readCount, repliedCount, failedCount] = await Promise.all([
        prisma.campaignRecipient.count({ where: { campaignId: c.id, sentAt: { not: null } } }),
        prisma.campaignRecipient.count({ where: { campaignId: c.id, deliveredAt: { not: null } } }),
        prisma.campaignRecipient.count({ where: { campaignId: c.id, readAt: { not: null } } }),
        prisma.campaignRecipient.count({ where: { campaignId: c.id, repliedAt: { not: null } } }),
        prisma.campaignRecipient.count({ where: { campaignId: c.id, status: 'FAILED' } }),
      ]);

      const pendingCount = Math.max(0, c.totalTarget - (sentCount + failedCount));
      const deliveryRate = sentCount > 0 ? Number(((deliveredCount / sentCount) * 100).toFixed(1)) : 0;
      const readRate = deliveredCount > 0 ? Number(((readCount / deliveredCount) * 100).toFixed(1)) : 0;
      const replyRate = deliveredCount > 0 ? Number(((repliedCount / deliveredCount) * 100).toFixed(1)) : 0;

      return {
        ...c,
        sentCount,
        deliveredCount,
        readCount,
        repliedCount,
        failedCount,
        pendingCount,
        deliveryRate,
        readRate,
        replyRate,
      };
    })
  );
}

export async function getCampaignAnalytics(organizationId: string, campaignId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, organizationId },
    include: {
      template: true,
    },
  });

  if (!campaign) throw new AppError('Campaign not found.', 404, 'CAMPAIGN_NOT_FOUND');

  const [sentCount, deliveredCount, readCount, repliedCount, failedCount] = await Promise.all([
    prisma.campaignRecipient.count({ where: { campaignId, sentAt: { not: null } } }),
    prisma.campaignRecipient.count({ where: { campaignId, deliveredAt: { not: null } } }),
    prisma.campaignRecipient.count({ where: { campaignId, readAt: { not: null } } }),
    prisma.campaignRecipient.count({ where: { campaignId, repliedAt: { not: null } } }),
    prisma.campaignRecipient.count({ where: { campaignId, status: 'FAILED' } }),
  ]);

  const pendingCount = Math.max(0, campaign.totalTarget - (sentCount + failedCount));
  const deliveryRate = sentCount > 0 ? Number(((deliveredCount / sentCount) * 100).toFixed(1)) : 0;
  const readRate = deliveredCount > 0 ? Number(((readCount / deliveredCount) * 100).toFixed(1)) : 0;
  const replyRate = deliveredCount > 0 ? Number(((repliedCount / deliveredCount) * 100).toFixed(1)) : 0;

  return {
    ...campaign,
    sentCount,
    deliveredCount,
    readCount,
    repliedCount,
    failedCount,
    pendingCount,
    deliveryRate,
    readRate,
    replyRate,
  };
}

export async function getCampaignRecipients(
  organizationId: string,
  campaignId: string,
  options: { tab?: string; search?: string; page?: number; limit?: number }
) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, organizationId },
  });

  if (!campaign) throw new AppError('Campaign not found.', 404, 'CAMPAIGN_NOT_FOUND');

  const tab = (options.tab || 'ALL').toUpperCase();
  const page = Math.max(1, options.page || 1);
  const limit = Math.min(50000, Math.max(1, options.limit || 50));
  const skip = (page - 1) * limit;

  const where: any = { campaignId };

  if (tab === 'SENT') {
    where.sentAt = { not: null };
  } else if (tab === 'DELIVERED') {
    where.deliveredAt = { not: null };
  } else if (tab === 'READ') {
    where.readAt = { not: null };
  } else if (tab === 'REPLIED') {
    where.repliedAt = { not: null };
  } else if (tab === 'FAILED') {
    where.status = 'FAILED';
  } else if (tab === 'PENDING') {
    where.status = 'ACCEPTED';
    where.sentAt = null;
  }

  if (options.search) {
    const searchStr = options.search.trim();
    const searchCondition = {
      OR: [
        { phoneNumberSnapshot: { contains: searchStr } },
        { nameSnapshot: { contains: searchStr, mode: 'insensitive' } },
      ],
    };

    if (where.OR) {
      where.AND = [searchCondition];
    } else {
      where.OR = searchCondition.OR;
    }
  }

  const [recipients, total] = await Promise.all([
    prisma.campaignRecipient.findMany({
      where,
      include: {
        contact: {
          select: {
            id: true,
            phoneNumber: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.campaignRecipient.count({ where }),
  ]);

  return {
    recipients,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

export async function retryCampaign(organizationId: string, campaignId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, organizationId },
    include: {
      template: true,
      recipients: {
        where: {
          status: 'ACCEPTED',
          sentAt: null,
        },
        include: { contact: { select: { id: true, phoneNumber: true } } },
      },
    },
  });

  if (!campaign) throw new AppError('Campaign not found.', 404, 'CAMPAIGN_NOT_FOUND');

  if (!campaign.recipients.length) {
    throw new AppError('No unsent or pending recipients to resume for this campaign.', 400, 'NO_RECIPIENTS_TO_RETRY');
  }

  await assertCampaignSendAllowed(organizationId, campaign.template, {
    recipientCount: campaign.recipients.length,
    immediateRecipients: campaign.isBatchEnabled
      ? Math.min(campaign.batchSize, campaign.recipients.length)
      : campaign.recipients.length,
  });
  await assertCanAffordBulkSend(organizationId, campaign.template.category, campaign.recipients.length);

  // Update status to PROCESSING
  await prisma.campaign.update({
    where: { id: campaignId },
    data: { status: 'PROCESSING', pausedReason: null },
  });

  // Re-enqueue jobs to BullMQ for unsent recipients only
  for (const rec of campaign.recipients) {
    await marketingQueue.add(
      'send-campaign-message',
      {
        campaignId: campaign.id,
        organizationId,
        contactId: rec.contact.id,
        phoneNumber: rec.contact.phoneNumber,
        templateName: campaign.template.name,
        templateLanguage: campaign.template.language,
        // Omitting this (as this re-enqueue previously did) meant resuming
        // any campaign that used an IMAGE-header template sent every
        // remaining recipient's message with no header component at all —
        // Meta rejects that as a permanent failure, so "Resume" on exactly
        // the campaigns most likely to have partially failed (a media URL
        // issue) reliably failed all of them again.
        headerMediaUrl: campaign.headerMediaUrl || undefined,
      },
      {
        attempts: 5,
        backoff: { type: 'exponential', delay: 3000 },
      }
    );
  }

  return { success: true, retriedCount: campaign.recipients.length, message: `Resumed dispatch for ${campaign.recipients.length} pending messages.` };
}

export async function deleteCampaign(organizationId: string, campaignId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, organizationId },
  });

  if (!campaign) throw new AppError('Campaign not found.', 404, 'CAMPAIGN_NOT_FOUND');

  // Queued jobs for this campaign are skipped by campaign.worker once the
  // row is gone. (Deleting a running campaign used to make every remaining
  // job crash after sending, get retried, and resend — 3 copies per
  // recipient on 2026-10-17.)
  await prisma.campaign.delete({
    where: { id: campaignId },
  });

  return { success: true, message: 'Campaign deleted successfully.' };
}

/** Stops a running/scheduled campaign; unsent recipients can be resumed later. */
export async function pauseCampaign(organizationId: string, campaignId: string) {
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, status: { in: ['PROCESSING', 'SCHEDULED'] } },
    data: { status: 'PAUSED', pausedReason: 'Paused manually.' },
  });
  if (count === 0) throw new AppError('Only a running or scheduled campaign can be paused.', 400, 'CAMPAIGN_NOT_RUNNING');
  return { success: true };
}

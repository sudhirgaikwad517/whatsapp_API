import { Worker, Job } from 'bullmq';
import { createRedisConnection, redis } from '../config/redis.js';
import { prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { sendMetaOutboundMessage, isRetryableMetaError } from '../services/meta-whatsapp.service.js';
import { reserveMessageCharge, completeMessageCharge, releaseMessageCharge } from '../services/billing-wallet.service.js';
import { estimateTemplateCharge } from '../services/usage-metrics.service.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import {
  isValidWhatsappNumber,
  assertOrgCanSendTemplate,
  getTemplateRecipientCapacity,
  marketingFrequencyBlock,
  evaluateCampaignHealth,
} from '../services/messaging-safety.service.js';

/** Fails just this recipient (no Meta call, not retried, not billed). */
function skipRecipient(message: string, code: string): never {
  throw new AppError(message, 422, code);
}

async function pauseCampaignWith(campaignId: string, reason: string) {
  await prisma.campaign.updateMany({
    where: { id: campaignId, status: { in: ['PROCESSING', 'SCHEDULED'] } },
    data: { status: 'PAUSED', pausedReason: reason },
  });
}

interface CampaignMessageJobData {
  campaignId: string;
  organizationId: string;
  contactId: string;
  phoneNumber: string;
  templateName: string;
  templateLanguage: string;
  headerMediaUrl?: string;
}

/**
 * BullMQ Marketing Worker: Processes bulk campaign template dispatches
 */
export const campaignWorker = new Worker(
  'marketing-campaign',
  async (job: Job) => {
    const maxAttempts = job.opts.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

    const data = job.data as CampaignMessageJobData;
    logger.info({ jobId: job.id, campaignId: data.campaignId, phone: data.phoneNumber }, 'Processing campaign broadcast job');

    let reservationId: string | null = null;
    // Set once Meta has accepted the message. After that point nothing may
    // trigger a BullMQ retry — a retry re-runs the whole job and sends the
    // customer a duplicate (and bills it twice).
    let metaAccepted = false;
    // One send per recipient, ever: two jobs for the same recipient (a
    // Resume clicked while the original jobs are still queued) could
    // otherwise both see it as unsent and both message the customer.
    const sendLockKey = `campaign-send:${data.campaignId}:${data.contactId}`;
    let holdsSendLock = false;
    try {
      // Resolved early (not just at message-save time below) so the template
      // lookup can be scoped to the exact WABA + language actually used —
      // matching only on (organizationId, name) let it pick an unrelated
      // Template row when an org has a same-named template on more than one
      // WhatsApp number or in more than one language, corrupting both the
      // rendered body text/variables and the billing category snapshot.
      const waAccount = await prisma.whatsappAccount.findFirst({
        where: { organizationId: data.organizationId, deletedAt: null },
      });

      // Fetch template definition & campaign to check for variables
      const tpl = await prisma.template.findFirst({
        where: {
          organizationId: data.organizationId,
          name: data.templateName,
          language: data.templateLanguage || 'en_US',
          ...(waAccount ? { whatsappAccountId: waAccount.id } : {}),
        },
      });

      const campaign = await prisma.campaign.findUnique({
        where: { id: data.campaignId },
      });
      // Deleted or paused (manually, or by a safety guard) — leave the
      // recipient untouched so a resume can pick it up, and send nothing.
      if (!campaign || !['PROCESSING', 'SCHEDULED'].includes(campaign.status)) {
        logger.info({ jobId: job.id, campaignId: data.campaignId, status: campaign?.status ?? 'DELETED' }, 'Campaign not running — skipping queued job.');
        return;
      }
      const variableMapping = (campaign?.variableMapping as Record<string, string>) || {};

      const contact = await prisma.contact.findUnique({ where: { id: data.contactId } });
      const recipientName = contact?.firstName || 'Customer';

      const templateObject: any = {
        name: data.templateName,
        language: { code: data.templateLanguage || 'en_US' },
      };

      const componentsList: any[] = [];

      // Add Header Image / Media Parameter if provided
      if (data.headerMediaUrl) {
        componentsList.push({
          type: 'header',
          parameters: [
            {
              type: 'image',
              image: data.headerMediaUrl.startsWith('http') 
                ? { link: data.headerMediaUrl } 
                : { id: data.headerMediaUrl },
            },
          ],
        });
      }

      // Render Full Message Body Text for Live Inbox
      let renderedBodyText = '';
      const bodyComp = (tpl?.components as any[])?.find((c) => c.type === 'BODY' || c.type === 'body');
      
      const resolveVal = (vNumStr: string): string => {
        const targetCol = variableMapping[vNumStr];
        if (!targetCol) {
          if (vNumStr === '1') return recipientName;
          return `Valued Customer`;
        }
        if (targetCol === 'firstName') return contact?.firstName || 'Customer';
        if (targetCol === 'lastName') return contact?.lastName || '';
        if (targetCol === 'phoneNumber') return contact?.phoneNumber || '';
        if (targetCol === 'email') return contact?.email || '';

        const customAttrs = (contact?.customAttributes as any) || {};
        if (customAttrs[targetCol] !== undefined && customAttrs[targetCol] !== '') {
          return String(customAttrs[targetCol]);
        }
        const lowerKey = targetCol.toLowerCase();
        for (const k of Object.keys(customAttrs)) {
          if (k.toLowerCase() === lowerKey && customAttrs[k] !== undefined && customAttrs[k] !== '') {
            return String(customAttrs[k]);
          }
        }
        return `Valued Customer`;
      };

      if (bodyComp?.text) {
        renderedBodyText = bodyComp.text.replace(/\{\{(\d+)\}\}/g, (_: string, num: string) => {
          return resolveVal(num);
        });
      } else {
        renderedBodyText = `Template: ${data.templateName}`;
      }

      // Auto-populate Meta Graph API body parameters matching placeholders (e.g. {{1}}, {{2}})
      if (tpl?.components && Array.isArray(tpl.components)) {
        if (bodyComp?.text) {
          const matches = bodyComp.text.match(/\{\{(\d+)\}\}/g) || [];
          const uniqueMatches = Array.from(new Set(matches.map((v: string) => v.replace(/[\{\}]/g, '')))).sort((a: any, b: any) => Number(a) - Number(b));
          
          if (uniqueMatches.length > 0) {
            const params = uniqueMatches.map((vNumStr: any) => {
              const textVal = resolveVal(String(vNumStr));
              return { type: 'text', text: textVal };
            });

            componentsList.push({
              type: 'body',
              parameters: params,
            });
          }
        }
      }

      if (componentsList.length > 0) {
        templateObject.components = componentsList;
      }

      // Idempotency guard: if a PRIOR attempt at this exact job already got
      // as far as a successful Meta send (recipient has a wamid), don't
      // send again. Without this, any error anywhere after the Meta call —
      // DB blip on the message/conversation/campaign-counter writes below,
      // none of which are AppErrors — was classified retryable by
      // isRetryableMetaError and rethrown, so BullMQ retried the *entire*
      // job from the top: a real second WhatsApp message billed and
      // delivered to the customer, a duplicate row in their Live Inbox
      // thread, and campaign.sentCount incremented a second time for the
      // same recipient, permanently inflating it past the true recipient count.
      const existingRecipient = await prisma.campaignRecipient.findFirst({
        where: { campaignId: data.campaignId, contactId: data.contactId },
        select: { wamid: true, status: true },
      });
      if (existingRecipient?.wamid) {
        logger.info(
          { jobId: job.id, campaignId: data.campaignId, contactId: data.contactId, wamid: existingRecipient.wamid },
          'Campaign job retried after already dispatching successfully — skipping duplicate Meta send.'
        );
        return;
      }
      // No recipient row means it was removed with its campaign — never send.
      if (!existingRecipient) return;
      // Already processed by an earlier run of this job.
      if (existingRecipient.status !== 'ACCEPTED') return;

      // ── Safety gates (see messaging-safety.service.ts) ────────────────
      if (!tpl || tpl.status !== 'APPROVED') {
        await pauseCampaignWith(
          data.campaignId,
          `TEMPLATE_NOT_APPROVED: Template "${data.templateName}" is ${tpl?.status || 'missing'} at Meta. Resume once it is APPROVED again.`
        );
        return;
      }
      try {
        await assertOrgCanSendTemplate(data.organizationId, tpl.category);
      } catch (err: any) {
        await pauseCampaignWith(data.campaignId, `${err.code}: ${err.message}`);
        return;
      }
      if (!isValidWhatsappNumber(data.phoneNumber)) {
        skipRecipient('Not a valid WhatsApp number — skipped without sending.', 'INVALID_PHONE_NUMBER');
      }
      if (!contact || contact.isOptedIn === false) {
        skipRecipient('Contact has opted out — skipped.', 'CONTACT_OPTED_OUT');
      }

      // Every 10th message, stop a campaign whose list is clearly bad.
      if ((campaign.sentCount + campaign.failedCount) % 10 === 0 && (await evaluateCampaignHealth(data.campaignId))) {
        return;
      }

      const { remaining } = await getTemplateRecipientCapacity(data.organizationId);
      if (remaining <= 0) {
        await pauseCampaignWith(
          data.campaignId,
          'DAILY_LIMIT_REACHED: Your number reached its safe daily sending limit. Resume this campaign tomorrow to send the rest.'
        );
        return;
      }

      // 0. Hold this message's charge before sending. An empty wallet fails
      // the recipient with INSUFFICIENT_BALANCE (402 — not retried) instead
      // of broadcasting on credit. Priced per recipient because a utility
      // template is free for a contact whose service window is open.
      const existingConversation = waAccount
        ? await prisma.conversation.findUnique({
            where: { whatsappAccountId_contactId: { whatsappAccountId: waAccount.id, contactId: data.contactId } },
            select: { id: true },
          })
        : null;
      if ((tpl.category || '').toUpperCase() === 'MARKETING') {
        const capped = await marketingFrequencyBlock(existingConversation?.id || null);
        if (capped) skipRecipient(capped, 'FREQUENCY_CAPPED');
      }

      holdsSendLock = (await redis.set(sendLockKey, '1', 'EX', 7 * 24 * 60 * 60, 'NX')) === 'OK';
      if (!holdsSendLock) {
        logger.info({ jobId: job.id, campaignId: data.campaignId, contactId: data.contactId }, 'Another job already sending to this recipient — skipping duplicate.');
        return;
      }

      const charge = await estimateTemplateCharge(prisma, tpl?.category, existingConversation?.id || null);
      reservationId = await reserveMessageCharge(data.organizationId, charge);

      // 1. Dispatch template message via Meta Graph API
      const metaRes = await sendMetaOutboundMessage(data.organizationId, data.phoneNumber, {
        type: 'template',
        template: templateObject,
      });
      metaAccepted = true;

      if (waAccount) {
        const snippet = renderedBodyText.slice(0, 100);

        // Upsert conversation. windowExpiresAt is not touched: a template
        // doesn't open the customer service window, only a customer reply
        // does (webhook.worker sets it on inbound messages).
        const conversation = await prisma.conversation.upsert({
          where: {
            whatsappAccountId_contactId: {
              whatsappAccountId: waAccount.id,
              contactId: data.contactId,
            },
          },
          update: {
            lastMessageSnippet: snippet,
            lastMessageAt: new Date(),
            status: 'OPEN',
          },
          create: {
            organizationId: data.organizationId,
            whatsappAccountId: waAccount.id,
            contactId: data.contactId,
            lastMessageSnippet: snippet,
            lastMessageAt: new Date(),
            status: 'OPEN',
          },
        });

        // Save outbound message to database so it appears in Live Inbox
        await prisma.message.create({
          data: {
            organizationId: data.organizationId,
            conversationId: conversation.id,
            wamid: metaRes.wamid,
            direction: 'OUTBOUND',
            type: 'TEMPLATE',
            content: {
              text: renderedBodyText,
              headerMediaUrl: data.headerMediaUrl,
              templateName: data.templateName,
              language: data.templateLanguage,
              templateCategory: tpl?.category || null,
            },
            status: 'SENT',
            sentAt: new Date(),
          },
        });
      }
      await completeMessageCharge(reservationId);
      reservationId = null;

      // 3. Update recipient log status to SENT and record sentAt
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: data.campaignId, contactId: data.contactId },
        data: {
          wamid: metaRes.wamid,
          status: 'SENT',
          sentAt: new Date(),
        },
      });

      // Increment campaign sent count
      await prisma.campaign.update({
        where: { id: data.campaignId },
        data: {
          sentCount: { increment: 1 },
        },
      });

      // Record Contact Timeline Entry
      await prisma.contactTimeline.create({
        data: {
          organizationId: data.organizationId,
          contactId: data.contactId,
          type: 'CAMPAIGN_SENT',
          title: `Campaign Message Sent: ${data.templateName}`,
          description: `Broadcast message sent via campaign. WAMID: ${metaRes.wamid || 'N/A'}`,
          metadata: { campaignId: data.campaignId, wamid: metaRes.wamid },
        },
      });

      logger.info({ campaignId: data.campaignId, wamid: metaRes.wamid }, 'Campaign message dispatched successfully');
    } catch (err: any) {
      // Never leave a hold on the wallet for a message that wasn't saved.
      await releaseMessageCharge(reservationId);

      if (metaAccepted) {
        // The customer already has the message — only our own bookkeeping
        // failed. Retrying would send it again, so log and stop here.
        logger.error(
          { campaignId: data.campaignId, contactId: data.contactId, err: err.message },
          'Bookkeeping failed after a successful campaign send — not retrying to avoid a duplicate message.'
        );
        return;
      }

      const retryable = isRetryableMetaError(err);

      if (retryable && !isFinalAttempt) {
        logger.warn(
          { campaignId: data.campaignId, attempt: job.attemptsMade + 1, maxAttempts, err: err.message },
          'Transient failure dispatching campaign message — will retry via BullMQ backoff.'
        );
        // Nothing was sent — let the retry take the lock again.
        if (holdsSendLock) await redis.del(sendLockKey).catch(() => {});
        throw err; // rethrow so BullMQ's configured attempts/backoff actually retries
      }

      logger.error({ campaignId: data.campaignId, retryable, err: err.message }, 'Failed to dispatch campaign message');

      // Update recipient log status to FAILED
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: data.campaignId, contactId: data.contactId },
        data: {
          status: 'FAILED',
          // Meta's own numeric code when there is one — that's what the
          // campaign health check and the dashboard need, not our generic one.
          errorCode: err.metaErrorCode || err.code || 'META_DISPATCH_ERROR',
          errorMessage: err.message || 'Meta API Dispatch Failed',
        },
      });

      // Increment campaign failed count
      await prisma.campaign.update({
        where: { id: data.campaignId },
        data: {
          failedCount: { increment: 1 },
        },
      });

      // Record Contact Timeline Entry
      await prisma.contactTimeline.create({
        data: {
          organizationId: data.organizationId,
          contactId: data.contactId,
          type: 'CAMPAIGN_FAILED',
          title: `Campaign Message Failed: ${data.templateName}`,
          description: `Dispatch failed: ${err.message || 'Meta API Error'}`,
          metadata: { campaignId: data.campaignId, error: err.message },
        },
      });
    }

    // 4. Check if campaign completion condition is met
    // Done when no recipient is still waiting. (sentCount + failedCount used
    // to be compared to totalTarget, but a delivery failure reported later
    // by webhook increments failedCount for a recipient already counted in
    // sentCount — so the campaign could flip to COMPLETED while recipients
    // were still queued, and those would then be skipped as "not running".)
    const pendingRecipients = await prisma.campaignRecipient.count({
      where: { campaignId: data.campaignId, status: 'ACCEPTED' },
    });
    if (pendingRecipients === 0) {
      const { count } = await prisma.campaign.updateMany({
        where: { id: data.campaignId, status: { in: ['PROCESSING', 'SCHEDULED'] } },
        data: { status: 'COMPLETED' },
      });
      if (count > 0) logger.info({ campaignId: data.campaignId }, 'Campaign broadcast marked COMPLETED');
    }
  },
  {
    connection: createRedisConnection(),
    concurrency: 10,
    limiter: {
      max: 80, // Max 80 messages per second (Meta tier rate limiter)
      duration: 1000,
    },
  }
);

campaignWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id }, 'Campaign job completed.');
});

campaignWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err }, 'Campaign job failed.');
});

import { Worker, Job } from 'bullmq';
import { createRedisConnection } from '../config/redis.js';
import { prisma } from '../config/database.js';
import { redis } from '../config/redis.js';
import { logger } from '../utils/logger.js';
import { mediaQueue, autoResponderQueue } from '../queues/index.js';
import { emitToOrganization } from '../socket/inbox.gateway.js';
import { enqueueDeveloperWebhook } from '../services/developer-webhook.service.js';
import {
  handleMetaErrorCode,
  evaluateCampaignHealth,
  pauseOrgMessaging,
  clearOrgPauseIfCode,
} from '../services/messaging-safety.service.js';

/**
 * Account-health webhooks (these arrive under the WABA id, with no
 * phone_number_id). The app must be subscribed to these fields in the Meta
 * App Dashboard → WhatsApp → Configuration → Webhook fields.
 */
async function processAccountHealthChange(wabaId: string, field: string, value: any) {
  const waAccounts = await prisma.whatsappAccount.findMany({
    where: { wabaId, deletedAt: null },
    select: { id: true, organizationId: true, displayPhoneNumber: true },
  });
  if (waAccounts.length === 0) {
    logger.warn({ wabaId, field }, 'Account health webhook for unknown WABA — skipping.');
    return;
  }

  for (const acc of waAccounts) {
    if (field === 'phone_number_quality_update') {
      // event: FLAGGED (quality dropped to low) / UNFLAGGED / DOWNGRADE / UPGRADE
      const event = String(value?.event || '').toUpperCase();
      await prisma.whatsappAccount.update({
        where: { id: acc.id },
        data: {
          ...(value?.current_limit ? { messagingLimitTier: String(value.current_limit) } : {}),
          ...(event === 'FLAGGED' ? { qualityRating: 'RED' } : event === 'UNFLAGGED' ? { qualityRating: 'GREEN' } : {}),
        },
      });
      if (event === 'FLAGGED' || event === 'DOWNGRADE') {
        await pauseOrgMessaging(acc.organizationId, {
          scope: 'MARKETING',
          code: 'QUALITY_FLAGGED',
          reason: `Meta ${event === 'FLAGGED' ? 'flagged your number for low quality' : `lowered your messaging limit to ${value?.current_limit || 'a lower tier'}`} — customers are blocking or reporting your messages. Marketing is paused until quality recovers.`,
          durationMs: null,
        });
      } else if (event === 'UNFLAGGED') {
        await clearOrgPauseIfCode(acc.organizationId, 'QUALITY_FLAGGED');
      }
      logger.warn({ wabaId, event, currentLimit: value?.current_limit }, 'Phone number quality update received');
    } else if (field === 'account_update') {
      // e.g. ACCOUNT_VIOLATION, ACCOUNT_RESTRICTION, DISABLED_UPDATE, ACCOUNT_DELETED
      const event = String(value?.event || '').toUpperCase();
      const restrictive = ['ACCOUNT_VIOLATION', 'ACCOUNT_RESTRICTION', 'DISABLED_UPDATE', 'ACCOUNT_DELETED', 'PARTNER_REMOVED'];
      if (restrictive.includes(event)) {
        const detail = value?.violation_info?.violation_type || value?.ban_info?.waba_ban_state || '';
        await pauseOrgMessaging(acc.organizationId, {
          scope: 'ALL',
          code: `META_${event}`,
          reason: `Meta reported ${event.toLowerCase().replace(/_/g, ' ')}${detail ? ` (${detail})` : ''} on this WhatsApp account.`,
          durationMs: null,
        });
        if (event === 'DISABLED_UPDATE' || event === 'ACCOUNT_DELETED') {
          await prisma.whatsappAccount.update({ where: { id: acc.id }, data: { status: 'SUSPENDED' } });
        }
      }
      logger.warn({ wabaId, event, value }, 'WhatsApp account update received');
    } else if (field === 'message_template_status_update') {
      // Meta pauses/disables a template whose recipients block or report it.
      const newStatus = String(value?.event || '').toUpperCase();
      if (value?.message_template_id && newStatus) {
        await prisma.template.updateMany({
          where: { whatsappAccountId: acc.id, metaTemplateId: String(value.message_template_id) },
          data: { status: newStatus },
        });
      }
      if (['PAUSED', 'DISABLED', 'FLAGGED'].includes(newStatus)) {
        logger.warn({ wabaId, template: value?.message_template_name, newStatus, reason: value?.reason }, 'Meta restricted a template');
      }
    }
  }
}
import type { MetaWebhookEntry } from '@prowexa/shared-types';

const DEDUP_TTL_SECONDS = 86400; // 24 hours

// Meta doesn't guarantee status webhooks arrive in order — a late "delivered"
// can land after "read". A status may only move a message forward through
// this sequence; FAILED is terminal and can always be applied.
const STATUS_RANK: Record<string, number> = { ACCEPTED: 0, SENT: 1, DELIVERED: 2, READ: 3 };
function statusesBelow(target: string): string[] {
  const rank = STATUS_RANK[target];
  return Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < rank);
}

/**
 * BullMQ Worker: Processes all incoming Meta webhook events.
 * Runs as a SEPARATE process from the HTTP server to avoid resource contention.
 * Handles: inbound messages, delivery status updates, template status updates.
 */
export const webhookWorker = new Worker(
  'webhook-processing',
  async (job: Job) => {
    const entry = job.data as MetaWebhookEntry;
    logger.debug({ jobId: job.id }, 'Processing webhook entry');

    for (const change of entry.changes) {
      if (['phone_number_quality_update', 'account_update', 'message_template_status_update'].includes(change.field)) {
        await processAccountHealthChange(entry.id, change.field, change.value);
        continue;
      }
      if (change.field !== 'messages') continue;

      const { value } = change;
      const phoneNumberId = value.metadata.phone_number_id;

      // Resolve the WhatsApp account for this phone number. Deliberately no
      // fallback to "any connected account" — guessing a tenant here would
      // attribute a message (and any auto-reply/billing it triggers) to the
      // wrong organization.
      const waAccount = await prisma.whatsappAccount.findUnique({
        where: { phoneNumberId },
      });

      if (!waAccount) {
        logger.warn({ phoneNumberId }, 'Received webhook for unknown phoneNumberId — skipping.');
        continue;
      }

      // ── Process Inbound Messages ───────────────────────────────────────────
      if (value.messages && value.messages.length > 0) {
        for (const msg of value.messages) {
         try {
          // Deduplication check using Redis atomic SETNX
          const dedupKey = `dedup:wamid:${msg.id}`;
          const isNew = await redis.set(dedupKey, '1', 'EX', DEDUP_TTL_SECONDS, 'NX');
          if (!isNew) {
            logger.debug({ wamid: msg.id }, 'Duplicate webhook event — skipping.');
            continue;
          }

          const digitsOnly = msg.from.replace(/\D/g, '');
          const tenDigits = digitsOnly.length >= 10 ? digitsOnly.slice(-10) : digitsOnly;
          const formattedPhone = `+${digitsOnly}`;
          const senderName = value.contacts?.find((c: { wa_id: string; profile: { name: string } }) => c.wa_id === msg.from)?.profile?.name;

          // Robust contact matching (find existing contact regardless of spaces or country code prefix).
          // deletedAt: null is required here — without it, a contact the org
          // deliberately deleted (e.g. to fix a wrong name saved during a
          // campaign import) got silently resurrected — same row, same stale
          // name — the instant that customer sent another message, and it
          // stayed invisible in Contacts CRM (which does filter deletedAt)
          // while still being fully active in Live Inbox.
          let contact = await prisma.contact.findFirst({
            where: {
              organizationId: waAccount.organizationId,
              deletedAt: null,
              OR: [
                { phoneNumber: { contains: tenDigits } },
                { phoneNumber: formattedPhone },
                { phoneNumber: digitsOnly },
              ],
            },
          });

          if (!contact) {
            contact = await prisma.contact.create({
              data: {
                organizationId: waAccount.organizationId,
                phoneNumber: formattedPhone,
                firstName: senderName,
              },
            });
          } else if (senderName && !contact.firstName) {
            contact = await prisma.contact.update({
              where: { id: contact.id },
              data: { firstName: senderName },
            });
          }

          // Extract text for all inbound message types (text, button quick
          // reply, interactive list/button) — moved up from where the
          // message-save logic below still uses it, because the human-
          // assignment decision now needs to know the message text too (see
          // botCanHandle below).
          const rawMsg = msg as any;
          let extractedText: string | null = null;
          // Raw button/list option ids (distinct from extractedText, which
          // carries the human-readable title) — the Flow engine needs the
          // actual id to resolve which specific button/row was tapped,
          // since two different buttons can share the same visible title.
          let inboundButtonReplyId: string | null = null;
          let inboundListReplyId: string | null = null;
          if (msg.type === 'text' && msg.text) {
            extractedText = msg.text.body;
          } else if (msg.type === 'button' && rawMsg.button) {
            extractedText = rawMsg.button.text || rawMsg.button.payload;
          } else if (msg.type === 'interactive' && rawMsg.interactive) {
            if (rawMsg.interactive.type === 'button_reply') {
              extractedText = rawMsg.interactive.button_reply?.title || rawMsg.interactive.button_reply?.id;
              inboundButtonReplyId = rawMsg.interactive.button_reply?.id || null;
            } else if (rawMsg.interactive.type === 'list_reply') {
              extractedText = rawMsg.interactive.list_reply?.title || rawMsg.interactive.list_reply?.id;
              inboundListReplyId = rawMsg.interactive.list_reply?.id || null;
            }
          }

          // Upsert conversation (24-hour window)
          const windowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
          // Check existing conversation & assign via Round-Robin if unassigned
          const existingConv = await prisma.conversation.findUnique({
            where: {
              whatsappAccountId_contactId: {
                whatsappAccountId: waAccount.id,
                contactId: contact.id,
              },
            },
          });

          const orgInfo = await prisma.organization.findUnique({
            where: { id: waAccount.organizationId },
            select: { aiKnowledgeBase: true, isAiAutoRespondEnabled: true },
          });

          const isAiEnabled = orgInfo?.isAiAutoRespondEnabled !== false && (orgInfo?.isAiAutoRespondEnabled === true || Boolean(orgInfo?.aiKnowledgeBase && orgInfo.aiKnowledgeBase.trim().length > 0));

          // ── Can one of the org's own automations answer this message at all? ──
          // A human is only ever round-robin-assigned below as a last resort
          // when NOTHING configured can handle it. This used to be decided
          // purely by "is AI on or off" — an org with AI off but a working
          // Chatbot Flow or Keyword Auto-Responder rule still had every
          // single message yanked straight to a human, even ones the bot
          // was about to correctly answer on its own a moment later (see the
          // "Automated Multi-Tenant Keyword Auto-Responder & Flow Engine"
          // block further down, which independently re-checks the same
          // three things to actually send the reply — duplicating these
          // cheap, indexed lookups here is far safer than trying to thread
          // their results across the conversation-creation boundary between
          // the two blocks).
          let botCanHandle = isAiEnabled;
          // An in-progress Chatbot Flow (waiting on this conversation's next
          // reply — a button tap, an answer to a question, etc.) always
          // counts as "the bot can handle it," regardless of AI/keyword
          // config, since the flow itself owns this turn either way.
          const hasActiveFlowSession = existingConv
            ? Boolean(await prisma.flowSession.findFirst({ where: { conversationId: existingConv.id, status: 'ACTIVE' }, select: { id: true } }))
            : false;
          if (hasActiveFlowSession) botCanHandle = true;
          if (!botCanHandle && extractedText) {
            const textBody0 = extractedText.trim();
            const cleanTextLower0 = textBody0.toLowerCase();
            const isOptOutRequest0 = /^(stop|stop all|unsubscribe)$/i.test(cleanTextLower0);
            if (isOptOutRequest0) {
              botCanHandle = true;
            } else {
              const matchedProduct0 = await prisma.productCatalog.findFirst({
                where: {
                  organizationId: waAccount.organizationId,
                  isActive: true,
                  OR: [
                    { title: { contains: cleanTextLower0, mode: 'insensitive' } },
                    { description: { contains: cleanTextLower0, mode: 'insensitive' } },
                    { sku: { equals: cleanTextLower0, mode: 'insensitive' } },
                  ],
                },
                select: { id: true },
              });
              const isCommerceMatch = Boolean(matchedProduct0) && cleanTextLower0.length >= 3 && !/^(hi|hello|hey|start)$/i.test(cleanTextLower0);
              if (isCommerceMatch) {
                botCanHandle = true;
              } else {
                const { evaluateInboundFlow } = await import('../services/flow.service.js');
                const matchedFlow0 = await evaluateInboundFlow(waAccount.organizationId, textBody0);
                if (matchedFlow0) {
                  botCanHandle = true;
                } else {
                  const { findMatchingAutoReply } = await import('../services/auto-responder.service.js');
                  const keywordReply0 = await findMatchingAutoReply(waAccount.organizationId, textBody0);
                  botCanHandle = Boolean(keywordReply0);
                }
              }
            }
          }

          let assignedAgentId = existingConv?.assignedAgentId || null;

          if (botCanHandle) {
            // Clear assignedAgentId so the bot/AI handles the message —
            // UNLESS a human already has this conversation (assigned via a
            // real escalation, OR simply by having replied to it
            // themselves). Checking status === 'ESCALATED' here (rather
            // than "is it currently assigned at all") used to wipe out a
            // plain human claim-by-replying on the customer's very next
            // message, since claiming a conversation doesn't set that
            // status — AI would silently take the conversation right back
            // and reply over the agent.
            if (!existingConv || !existingConv.assignedAgentId) {
              assignedAgentId = null;
            }
          } else if (!existingConv || !assignedAgentId) {
            // Nothing configured can answer this — hand it to a human.
            // Round-robin across Managers/Agents ONLY; the Business Owner is
            // a last-resort fallback for a solo org with no hired staff yet
            // (same convention ai.service.ts's real AI-escalation path
            // already uses), not just another name in the rotation.
            // Previously BUSINESS_OWNER was included in the regular pool —
            // with everyone's open-chat count typically starting at 0, ties
            // routinely settled on whichever member the DB happened to
            // return first, almost always the owner (the org's very first
            // member), so support agents never actually got new chats.
            let members = await prisma.organizationMember.findMany({
              where: {
                organizationId: waAccount.organizationId,
                role: { in: ['MANAGER', 'AGENT'] },
                isActive: true,
              },
              select: { userId: true },
            });
            if (members.length === 0) {
              members = await prisma.organizationMember.findMany({
                where: { organizationId: waAccount.organizationId, role: 'BUSINESS_OWNER', isActive: true },
                select: { userId: true },
              });
            }
            if (members.length > 0) {
              const memberIds = members.map((m) => m.userId);
              const groupedCounts = await prisma.conversation.groupBy({
                by: ['assignedAgentId'],
                where: {
                  organizationId: waAccount.organizationId,
                  assignedAgentId: { in: memberIds },
                  status: 'OPEN',
                },
                _count: { id: true },
              });

              const countMap = new Map(memberIds.map((id) => [id, 0]));
              groupedCounts.forEach((g) => {
                if (g.assignedAgentId) {
                  countMap.set(g.assignedAgentId, g._count.id);
                }
              });

              const openCounts = Array.from(countMap.entries()).map(([id, count]) => ({ id, count }));
              openCounts.sort((a, b) => a.count - b.count);
              assignedAgentId = openCounts[0]?.id || null;
            }
          }

          // Whether this inbound message is the reason a human is newly
          // getting this conversation, for the "notify the agent" call
          // right after the upsert below.
          const isNewRoundRobinAssignment = !botCanHandle && Boolean(assignedAgentId) && (!existingConv || !existingConv.assignedAgentId);

          const conversation = await prisma.conversation.upsert({
            where: {
              whatsappAccountId_contactId: {
                whatsappAccountId: waAccount.id,
                contactId: contact.id,
              },
            },
            update: {
              windowExpiresAt,
              status: existingConv?.status === 'ESCALATED' ? 'ESCALATED' : 'OPEN',
              // Same fix as the assignedAgentId variable above, applied to the
              // actual DB write: only let the bot/AI reclaim a conversation
              // nobody is already handling.
              ...(botCanHandle && !existingConv?.assignedAgentId ? { assignedAgentId: null } : {}),
              ...(!botCanHandle && assignedAgentId && !existingConv?.assignedAgentId ? { assignedAgentId } : {}),
            },
            create: {
              organizationId: waAccount.organizationId,
              whatsappAccountId: waAccount.id,
              contactId: contact.id,
              assignedAgentId,
              unreadCount: 0,
              windowExpiresAt,
            },
          });

          if (isNewRoundRobinAssignment && assignedAgentId) {
            const { notifyAgentOfEscalation } = await import('../services/agent-notification.service.js');
            void notifyAgentOfEscalation(waAccount.organizationId, assignedAgentId, conversation.id);
          }

          // Build content payload
          const content: Record<string, any> = {};
          if (extractedText) content.text = extractedText;
          if (msg.type === 'image' && msg.image) content.mediaId = msg.image.id;
          if (msg.type === 'audio' && msg.audio) content.mediaId = msg.audio.id;
          if (msg.type === 'video' && msg.video) content.mediaId = msg.video.id;
          if (msg.type === 'document' && msg.document) {
            content.mediaId = msg.document.id;
            content.filename = msg.document.filename;
          }
          if (msg.type === 'location' && msg.location) content.location = msg.location;

          // Save message to database. Meta sends message types this schema's
          // MessageType enum has no value for (reaction, sticker, contacts,
          // order, system, unsupported/unknown) — inserting one of those
          // unmapped would throw a Prisma enum-validation error. Since the
          // dedup key for this wamid is already claimed by this point, an
          // uncaught throw here would permanently blackhole that message
          // (Meta won't redeliver, and our own 24h dedup TTL blocks a retry)
          // instead of just losing type-specific rendering — so fall back to
          // TEXT and preserve the real Meta type in content for later use.
          const KNOWN_TYPES = ['TEXT', 'IMAGE', 'AUDIO', 'VIDEO', 'DOCUMENT', 'LOCATION', 'INTERACTIVE', 'TEMPLATE'];
          const rawTypeUpper = ['text', 'button', 'interactive'].includes(msg.type) ? 'TEXT' : msg.type.toUpperCase();
          const msgTypeStr = KNOWN_TYPES.includes(rawTypeUpper) ? rawTypeUpper : 'TEXT';
          if (msgTypeStr !== rawTypeUpper) {
            content.unsupportedMetaType = msg.type;
          }

          const savedMessage = await prisma.message.create({
            data: {
              organizationId: waAccount.organizationId,
              conversationId: conversation.id,
              wamid: msg.id,
              direction: 'INBOUND',
              type: msgTypeStr as any,
              content,
              status: 'DELIVERED',
            },
          });

          // Update conversation snippet and increment unread message counter
          const lastSnippet = extractedText ? extractedText.slice(0, 100) : `[${msg.type}]`;
          await prisma.conversation.update({
            where: { id: conversation.id },
            data: {
              lastMessageSnippet: lastSnippet,
              lastMessageAt: new Date(),
              unreadCount: { increment: 1 },
            },
          });

          // Queue media download if needed
          if (['image', 'audio', 'video', 'document'].includes(msg.type) && content.mediaId) {
            await mediaQueue.add('download-media', {
              messageId: savedMessage.id,
              mediaId: content.mediaId,
              accessToken: waAccount.encryptedAccessToken,
              organizationId: waAccount.organizationId,
            });
          }

          logger.info(
            { wamid: msg.id, conversationId: conversation.id, type: msg.type, extractedText },
            'Inbound message processed and saved.'
          );

          // Realtime Broadcast new message to live agents via Socket.IO
          emitToOrganization(waAccount.organizationId, 'new_message', {
            conversationId: conversation.id,
            message: savedMessage,
          });

          await enqueueDeveloperWebhook(waAccount.organizationId, 'message.received', {
            id: savedMessage.id,
            wamid: msg.id,
            from: contact.phoneNumber,
            contactName: senderName || contact.firstName || null,
            type: msg.type,
            text: extractedText,
            buttonReplyId: inboundButtonReplyId,
            listReplyId: inboundListReplyId,
            mediaId: content.mediaId || null,
            conversationId: conversation.id,
            receivedAt: savedMessage.createdAt,
          });

          // ── Automated Multi-Tenant Keyword Auto-Responder & Flow Engine ────────────────────────
          if (extractedText) {
            const textBody = extractedText.trim();
            const cleanTextLower = textBody.toLowerCase();

            // -1. STOP / unsubscribe compliance keyword — takes priority over
            // every other automation below (commerce, flow, keyword-bot, AI).
            // A carrier/WhatsApp opt-out request must be honored reliably
            // regardless of whatever else is configured; campaign.service.ts
            // already excludes isOptedIn: false contacts from every broadcast
            // send, so flipping this flag is enough to stop future marketing
            // sends without touching anything else.
            const isOptOutRequest = /^(stop|stop all|unsubscribe)$/i.test(cleanTextLower);
            if (isOptOutRequest) {
              if (contact.isOptedIn !== false) {
                await prisma.contact.update({
                  where: { id: contact.id },
                  data: { isOptedIn: false, optedInAt: null },
                });
              }
              await autoResponderQueue.add(
                'keyword-reply',
                {
                  type: 'flow',
                  organizationId: waAccount.organizationId,
                  conversationId: conversation.id,
                  text: "You've been unsubscribed and won't receive further messages from us. Reply START to resubscribe.",
                },
                { delay: 1000 }
              );
              // An explicit opt-out shouldn't leave an in-progress Chatbot
              // Flow silently waiting on a reply that compliance now says
              // shouldn't come.
              await prisma.flowSession.updateMany({
                where: { conversationId: conversation.id, status: 'ACTIVE' },
                data: { status: 'ABANDONED' },
              });
            }

            // -1b. START / resubscribe — the STOP/START pair is the standard
            // opt-out/opt-in convention. Only ever flips isOptedIn back on
            // (a no-op for anyone already opted in, which is the common
            // case) and deliberately does NOT short-circuit the rest of this
            // pipeline like STOP does — an org can and often does have its
            // own Flow/Keyword-Bot reply configured for "start" (e.g. a
            // "Welcome back!" message), and that should still fire exactly
            // as it already does. Without this, that configured reply text
            // talked about being resubscribed while the contact's isOptedIn
            // flag silently stayed false forever, permanently excluding them
            // from every future campaign send despite what they were told.
            if (!isOptOutRequest && contact.isOptedIn === false && /^(start|unstop|subscribe)$/i.test(cleanTextLower)) {
              contact = await prisma.contact.update({
                where: { id: contact.id },
                data: { isOptedIn: true, optedInAt: new Date() },
              });
            }

            // 0. Autonomous Commerce Engine (Auto-Product & Auto-Payment Bot)
            const matchedProduct = isOptOutRequest
              ? null
              : await prisma.productCatalog.findFirst({
                  where: {
                    organizationId: waAccount.organizationId,
                    isActive: true,
                    OR: [
                      { title: { contains: cleanTextLower, mode: 'insensitive' } },
                      { description: { contains: cleanTextLower, mode: 'insensitive' } },
                      { sku: { equals: cleanTextLower, mode: 'insensitive' } },
                    ],
                  },
                });

            if (isOptOutRequest) {
              // Already handled above — no commerce/flow/keyword/AI reply for
              // an opt-out message.
            } else if (await (async () => {
              // In-progress Chatbot Flow — continues regardless of what else
              // is configured, since the flow itself owns this turn once
              // started. Checked first, ahead of Commerce/Flow-trigger/
              // Keyword-bot/AI, all of which only apply to a FRESH message.
              const activeFlowSession = await prisma.flowSession.findFirst({
                where: { conversationId: conversation.id, status: 'ACTIVE' },
              });
              if (!activeFlowSession) return false;
              await autoResponderQueue.add(
                'flow-advance',
                {
                  type: 'flow-advance',
                  organizationId: waAccount.organizationId,
                  conversationId: conversation.id,
                  sessionId: activeFlowSession.id,
                  flowId: activeFlowSession.flowId,
                  currentNodeId: activeFlowSession.currentNodeId,
                  variables: activeFlowSession.variables,
                  text: textBody,
                  buttonReplyId: inboundButtonReplyId,
                  listReplyId: inboundListReplyId,
                },
                { delay: 500 }
              );
              return true;
            })()) {
              // Handled above.
            } else if (await (async () => {
              // A campaign configured to auto-start a specific Flow on reply
              // — only on the recipient's genuinely first reply to THAT
              // campaign (status not yet REPLIED), so it doesn't hijack every
              // later message in the conversation too. Takes priority over
              // normal keyword-trigger matching since the whole point is not
              // requiring the customer to type a specific word first.
              const campaignFlowRecipient = await prisma.campaignRecipient.findFirst({
                where: {
                  contactId: contact.id,
                  status: { in: ['SENT', 'DELIVERED', 'READ'] },
                  updatedAt: { gte: new Date(Date.now() - 48 * 60 * 60 * 1000) },
                  campaign: { triggerFlowId: { not: null } },
                },
                orderBy: { updatedAt: 'desc' },
                select: {
                  campaign: { select: { triggerFlow: { select: { id: true, isActive: true, definition: true } } } },
                },
              });
              const campaignFlow = campaignFlowRecipient?.campaign?.triggerFlow?.isActive
                ? campaignFlowRecipient.campaign.triggerFlow
                : null;
              if (!campaignFlow) return false;
              await autoResponderQueue.add(
                'flow-start',
                {
                  type: 'flow-start',
                  organizationId: waAccount.organizationId,
                  conversationId: conversation.id,
                  contactId: contact.id,
                  flowId: campaignFlow.id,
                  definition: campaignFlow.definition,
                },
                { delay: 500 }
              );
              return true;
            })()) {
              // Handled above.
            } else if (matchedProduct && cleanTextLower.length >= 3 && !/^(hi|hello|hey|start)$/i.test(cleanTextLower)) {
              await autoResponderQueue.add(
                'commerce-link',
                {
                  type: 'commerce',
                  organizationId: waAccount.organizationId,
                  conversationId: conversation.id,
                  priceInINR: Number(matchedProduct.priceInINR),
                  title: matchedProduct.title,
                },
                { delay: 1000 }
              );
            } else {
              // Priority order below is deliberate: an org admin's own
              // explicit configuration (Flow, then Keyword Auto-Responder)
              // always wins over the generic AI — AI only ever answers when
              // NEITHER of those matched, regardless of whether AI
              // auto-respond happens to be turned on. Previously AI being
              // enabled skipped the keyword-bot check entirely, silently
              // making any configured keyword rules unreachable.

              // 1. Check Visual Chatbot Flow Engine
              const { evaluateInboundFlow } = await import('../services/flow.service.js');
              const matchedFlow = await evaluateInboundFlow(waAccount.organizationId, textBody);

              if (matchedFlow) {
                // Starts a real, stateful FlowSession (flow-engine.service.ts)
                // instead of sending just one message and stopping — the
                // engine follows the edge out of the start node ('1') to find
                // the real first step (not just whichever node happens to
                // come first in the builder's array), and any later reply on
                // this conversation keeps advancing through the rest of the
                // graph (buttons, conditions, data collection, agent handoff)
                // via the "in-progress Chatbot Flow" branch above.
                await autoResponderQueue.add(
                  'flow-start',
                  {
                    type: 'flow-start',
                    organizationId: waAccount.organizationId,
                    conversationId: conversation.id,
                    contactId: contact.id,
                    flowId: matchedFlow.id,
                    definition: matchedFlow.definition,
                  },
                  { delay: 1000 }
                );
              } else {
                // 2. Keyword Auto-Responder Engine — checked before AI now,
                // so a configured keyword rule always takes precedence.
                const { findMatchingAutoReply } = await import('../services/auto-responder.service.js');
                const keywordReplyText = await findMatchingAutoReply(waAccount.organizationId, textBody);

                if (keywordReplyText) {
                  // Dispatched as a durable, delayed BullMQ job (not a detached
                  // setTimeout) so a process restart within the delay window
                  // doesn't silently drop the reply.
                  await autoResponderQueue.add(
                    'keyword-reply',
                    {
                      type: 'flow',
                      organizationId: waAccount.organizationId,
                      conversationId: conversation.id,
                      text: keywordReplyText,
                    },
                    { delay: 1000 }
                  );
                } else {
                  // 3. Autonomous AI Auto-Responder Engine (last resort before
                  // the generic hardcoded greeting) — uses org Knowledgebase +
                  // FAQ + Catalog + any recent campaign's own knowledge base.
                  const org = await prisma.organization.findUnique({
                    where: { id: waAccount.organizationId },
                    select: { name: true, isAiAutoRespondEnabled: true },
                  });

                  if (org?.isAiAutoRespondEnabled) {
                    // Debounce per conversation: if several inbound messages land
                    // close together (e.g. a burst of retried/delayed webhooks, or
                    // a customer sending "hi" then "hello" seconds apart), only
                    // queue ONE ai-reply job — it fires after a short delay and
                    // reads the latest message history, so it still answers the
                    // newest message. Without this, each message queued its own
                    // reply, producing several near-duplicate greetings back to back.
                    // TTL is a safety-net upper bound, not the primary release
                    // mechanism — autoresponder.worker.ts deletes this key as
                    // soon as the AI job actually finishes. This just covers a
                    // worker crash/restart that skips that cleanup, so a stuck
                    // key can't block AI replies on this conversation forever.
                    const aiDebounceKey = `ai-pending:${conversation.id}`;
                    const shouldEnqueue = await redis.set(aiDebounceKey, '1', 'EX', 45, 'NX');
                    if (shouldEnqueue) {
                      await autoResponderQueue.add(
                        'ai-reply',
                        {
                          type: 'ai',
                          organizationId: waAccount.organizationId,
                          conversationId: conversation.id,
                        },
                        { delay: 1000 }
                      );
                    }
                  } else if (/^(hi|hello|hey|start|hi+)$/i.test(textBody)) {
                    // 4. Nothing configured at all (no flow, no keyword rule, AI
                    // off) — fall back to a generic greeting for a bare "hi".
                    const orgName = org?.name || 'our business';
                    const greetingText = `👋 Hello ${contact.firstName || 'there'}! Welcome to *${orgName}*.\n\nThank you for reaching out! Our support team has received your message and will assist you shortly.`;
                    await autoResponderQueue.add(
                      'keyword-reply',
                      {
                        type: 'flow',
                        organizationId: waAccount.organizationId,
                        conversationId: conversation.id,
                        text: greetingText,
                      },
                      { delay: 1000 }
                    );
                  }
                }
              }
            }
          }
          // Track Campaign Reply Attribution
          try {
            const recentRecipient = await prisma.campaignRecipient.findFirst({
              where: {
                contactId: contact.id,
                status: { in: ['SENT', 'DELIVERED', 'READ'] },
                updatedAt: { gte: new Date(Date.now() - 48 * 60 * 60 * 1000) },
              },
              orderBy: { updatedAt: 'desc' },
            });

            if (recentRecipient) {
              await prisma.campaignRecipient.update({
                where: { id: recentRecipient.id },
                data: {
                  status: 'REPLIED' as any,
                  repliedAt: new Date(),
                },
              });

              await prisma.campaign.update({
                where: { id: recentRecipient.campaignId },
                data: { repliedCount: { increment: 1 } },
              });

              await prisma.contactTimeline.create({
                data: {
                  organizationId: waAccount.organizationId,
                  contactId: contact.id,
                  type: 'CAMPAIGN_REPLIED',
                  title: 'Replied to Campaign Broadcast',
                  description: `Customer replied: "${extractedText ? extractedText.slice(0, 100) : 'Media reply'}"`,
                  metadata: { campaignId: recentRecipient.campaignId, text: extractedText },
                },
              });
            } else {
              await prisma.contactTimeline.create({
                data: {
                  organizationId: waAccount.organizationId,
                  contactId: contact.id,
                  type: 'INBOUND_MESSAGE',
                  title: 'Received Inbound Message',
                  description: extractedText ? extractedText.slice(0, 100) : 'Incoming media message',
                  metadata: { messageType: msg.type },
                },
              });
            }
          } catch (timelineErr) {
            logger.warn({ timelineErr }, 'Failed to record inbound timeline event');
          }
         } catch (msgErr) {
           // One malformed/edge-case inbound message should never fail the
           // whole batch job — a job-level throw here would retry (and
           // re-delay) every other message in this webhook payload too,
           // including ones that already processed fine on a prior attempt.
           logger.error({ wamid: msg?.id, msgErr }, 'Failed to process one inbound message — skipping it, continuing with the rest of the batch.');
         }
        }
      }

      // ── Process Delivery Status Updates ───────────────────────────────────
      if (value.statuses && value.statuses.length > 0) {
        for (const status of value.statuses) {
         try {
          logger.info({ statusId: status.id, status: status.status, recipient: status.recipient_id }, 'Processing Meta Status Update Webhook');

          const dedupKey = `dedup:status:${status.id}:${status.status}`;
          const isNew = await redis.set(dedupKey, '1', 'EX', DEDUP_TTL_SECONDS, 'NX');
          if (!isNew) continue;

          const statusMap: Record<string, string> = {
            sent: 'SENT',
            delivered: 'DELIVERED',
            read: 'READ',
            failed: 'FAILED',
          };

          const newStatus = statusMap[status.status] ?? 'SENT';
          const updateData: Record<string, any> = { status: newStatus };

          if (status.status === 'sent') updateData.sentAt = new Date();
          if (status.status === 'delivered') updateData.deliveredAt = new Date();
          if (status.status === 'read') updateData.readAt = new Date();
          if (status.status === 'failed' && status.errors?.[0]) {
            updateData.errorCode = String(status.errors[0].code);
            updateData.errorMessage = status.errors[0].title;
            // Account locked / spam limit / policy block → stop the queue now.
            await handleMetaErrorCode(waAccount.organizationId, status.errors[0].code);
          }

          // Only advance the status (never let a late event downgrade READ
          // back to DELIVERED); the event's own timestamp is recorded either way.
          const { count: statusAdvanced } = await prisma.message.updateMany({
            where: {
              wamid: status.id,
              ...(newStatus === 'FAILED' ? {} : { status: { in: statusesBelow(newStatus) as any } }),
            },
            data: updateData,
          });
          if (statusAdvanced === 0) {
            const { status: _ignored, ...timestampsOnly } = updateData;
            if (Object.keys(timestampsOnly).length) {
              await prisma.message.updateMany({ where: { wamid: status.id }, data: timestampsOnly });
            }
          } else {
            const updatedMessage = await prisma.message.findFirst({
              where: { wamid: status.id, organizationId: waAccount.organizationId },
              select: {
                id: true,
                status: true,
                errorCode: true,
                errorMessage: true,
                conversation: { select: { contact: { select: { phoneNumber: true } } } },
              },
            });
            if (updatedMessage) {
              await enqueueDeveloperWebhook(waAccount.organizationId, 'message.status', {
                id: updatedMessage.id,
                wamid: status.id,
                to: updatedMessage.conversation.contact.phoneNumber,
                status: updatedMessage.status,
                errorCode: updatedMessage.errorCode,
                errorMessage: updatedMessage.errorMessage,
                timestamp: status.timestamp ? new Date(Number(status.timestamp) * 1000).toISOString() : new Date().toISOString(),
              });
            }
          }

          // Also update campaign recipient and campaign counters if applicable
          let recipient = await prisma.campaignRecipient.findFirst({
            where: { wamid: status.id },
            select: { id: true, campaignId: true, contactId: true, status: true },
          });

          // Fallback: If not found by WAMID (race condition), match by recipient phone number & WABA
          if (!recipient && status.recipient_id) {
            const rawPhone = String(status.recipient_id);
            const formattedPhone = rawPhone.startsWith('+') ? rawPhone : `+${rawPhone}`;

            const matchedContact = await prisma.contact.findFirst({
              where: {
                organizationId: waAccount.organizationId,
                phoneNumber: { in: [formattedPhone, rawPhone] },
              },
            });

            if (matchedContact) {
              // wamid: null is required here — without it, this could match
              // (and overwrite the wamid of) a DIFFERENT campaign's already
              // correctly-linked recipient row for the same contact, purely
              // because it happened to be the most recently updated one.
              // That both corrupts that other campaign's future status
              // matching and misattributes this status event's
              // delivered/read/failed counter to the wrong campaign
              // entirely. Still not a perfect fix (if a contact has more
              // than one truly *unlinked* recipient row at once, the most
              // recent one remains a best-effort guess), but it eliminates
              // the concrete already-linked-row collision.
              recipient = await prisma.campaignRecipient.findFirst({
                where: {
                  contactId: matchedContact.id,
                  campaign: { organizationId: waAccount.organizationId },
                  wamid: null,
                },
                orderBy: { updatedAt: 'desc' },
                select: { id: true, campaignId: true, contactId: true, status: true },
              });

              if (recipient) {
                // Link WAMID to recipient for future status updates
                await prisma.campaignRecipient.update({
                  where: { id: recipient.id },
                  data: { wamid: status.id },
                });
              }
            }
          }

          if (recipient) {
            const recipientUpdateData: Record<string, any> = {};

            // Do NOT downgrade/overwrite REPLIED status with late READ or DELIVERED status webhooks
            if (String(recipient.status) !== 'REPLIED') {
              recipientUpdateData.status = statusMap[status.status] as any;
            }

            if (status.status === 'sent') recipientUpdateData.sentAt = new Date();
            if (status.status === 'delivered') recipientUpdateData.deliveredAt = new Date();
            if (status.status === 'read') recipientUpdateData.readAt = new Date();
            if (status.status === 'failed' && status.errors?.[0]) {
              recipientUpdateData.status = 'FAILED';
              recipientUpdateData.errorCode = String(status.errors[0].code);
              recipientUpdateData.errorMessage = status.errors[0].title || 'Meta API Error';
            }

            await prisma.campaignRecipient.update({
              where: { id: recipient.id },
              data: recipientUpdateData,
            });

            const prevStatus = String(recipient.status);

            if (status.status === 'delivered' && prevStatus !== 'DELIVERED' && prevStatus !== 'READ' && prevStatus !== 'REPLIED') {
              await prisma.campaign.update({
                where: { id: recipient.campaignId },
                data: { deliveredCount: { increment: 1 } },
              });
              await prisma.contactTimeline.create({
                data: {
                  organizationId: waAccount.organizationId,
                  contactId: recipient.contactId,
                  type: 'CAMPAIGN_DELIVERED',
                  title: 'Campaign Message Delivered',
                  description: `Broadcast message delivered to customer device. WAMID: ${status.id}`,
                  metadata: { campaignId: recipient.campaignId, wamid: status.id },
                },
              });
            } else if (status.status === 'read' && prevStatus !== 'READ' && prevStatus !== 'REPLIED') {
              const campUpdate: any = { readCount: { increment: 1 } };
              if (prevStatus !== 'DELIVERED') {
                campUpdate.deliveredCount = { increment: 1 };
              }
              await prisma.campaign.update({
                where: { id: recipient.campaignId },
                data: campUpdate,
              });
              await prisma.contactTimeline.create({
                data: {
                  organizationId: waAccount.organizationId,
                  contactId: recipient.contactId,
                  type: 'CAMPAIGN_READ',
                  title: 'Campaign Message Read',
                  description: `Customer opened and read the broadcast message. WAMID: ${status.id}`,
                  metadata: { campaignId: recipient.campaignId, wamid: status.id },
                },
              });
            } else if (status.status === 'failed' && prevStatus !== 'FAILED') {
              await prisma.campaign.update({
                where: { id: recipient.campaignId },
                data: { failedCount: { increment: 1 } },
              });
              // Most list-quality failures (undeliverable, ecosystem) only
              // show up here, asynchronously — check the campaign right away.
              await evaluateCampaignHealth(recipient.campaignId);
              await prisma.contactTimeline.create({
                data: {
                  organizationId: waAccount.organizationId,
                  contactId: recipient.contactId,
                  type: 'CAMPAIGN_FAILED',
                  title: 'Campaign Message Delivery Failed',
                  description: status.errors?.[0]?.title || 'Meta API delivery failure',
                  metadata: { campaignId: recipient.campaignId, errorCode: status.errors?.[0]?.code },
                },
              });
            }
          }

          // Broadcast status change to live agents
          emitToOrganization(waAccount.organizationId, 'message_status_update', {
            wamid: status.id,
            status: statusMap[status.status],
          });

          logger.debug({ wamid: status.id, status: status.status }, 'Message status updated.');
         } catch (statusErr) {
           logger.error({ wamid: status?.id, statusErr }, 'Failed to process one status update — skipping it, continuing with the rest of the batch.');
         }
        }
      }
    }
  },
  {
    connection: createRedisConnection(),
    concurrency: 50,
    limiter: {
      max: 200,
      duration: 1000, // Max 200 webhook jobs per second
    },
  }
);

webhookWorker.on('completed', (job) => {
  logger.debug({ jobId: job.id }, 'Webhook job completed.');
});

webhookWorker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err }, 'Webhook job FAILED.');
});

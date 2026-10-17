import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { cleanPhone } from './contact.service.js';
import {
  sendOutboundTextMessage,
  sendOutboundTemplateMessage,
  sendOutboundMediaMessage,
} from './inbox.service.js';
import { getSpendableBalance } from './billing-wallet.service.js';
import { isValidWhatsappNumber } from './messaging-safety.service.js';
import type { SendMessageInput } from '../validators/public-api.schema.js';

const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Finds (or creates) the Contact + Conversation for a phone number, so a
 * developer can message any number directly without first creating the
 * contact in the dashboard. The resulting chat shows up in the Inbox like
 * any other, and its Message rows flow through the normal usage billing.
 */
async function resolveConversation(organizationId: string, to: string) {
  const phoneNumber = cleanPhone(to);
  if (!isValidWhatsappNumber(phoneNumber)) {
    throw new AppError('"to" must be a valid phone number with country code, e.g. 919876543210.', 400, 'INVALID_PHONE_NUMBER');
  }

  const waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
    select: { id: true },
  });
  if (!waAccount) {
    throw new AppError('No WhatsApp number is connected to this organization.', 404, 'NO_WHATSAPP_ACCOUNT');
  }

  const contact = await prisma.contact.upsert({
    where: { organizationId_phoneNumber: { organizationId, phoneNumber } },
    update: {},
    create: { organizationId, phoneNumber },
  });

  const conversation = await prisma.conversation.upsert({
    where: { whatsappAccountId_contactId: { whatsappAccountId: waAccount.id, contactId: contact.id } },
    update: {},
    create: { organizationId, whatsappAccountId: waAccount.id, contactId: contact.id, status: 'OPEN' },
  });

  return { contact, conversation, whatsappAccountId: waAccount.id };
}

/**
 * Looks the template up locally (synced from Meta) so a typo or an
 * unapproved template fails fast with a clear error, instead of Meta's
 * generic rejection. `language` is optional when the template only exists
 * in one language.
 */
async function resolveTemplate(whatsappAccountId: string, name: string, language?: string) {
  const candidates = await prisma.template.findMany({
    where: { whatsappAccountId, name, ...(language ? { language } : {}) },
    select: { name: true, language: true, category: true, status: true },
  });

  if (candidates.length === 0) {
    throw new AppError(
      `Template "${name}"${language ? ` (${language})` : ''} was not found. Sync templates in the dashboard or check the name.`,
      404,
      'TEMPLATE_NOT_FOUND'
    );
  }
  if (!language && candidates.length > 1) {
    throw new AppError(
      `Template "${name}" exists in multiple languages (${candidates.map((t) => t.language).join(', ')}). Pass template.language.`,
      400,
      'TEMPLATE_LANGUAGE_REQUIRED'
    );
  }

  const template = candidates[0];
  if (template.status !== 'APPROVED') {
    throw new AppError(`Template "${name}" is ${template.status}, not APPROVED.`, 400, 'TEMPLATE_NOT_APPROVED');
  }
  return template;
}

export async function sendMessage(organizationId: string, input: SendMessageInput) {
  const { contact, conversation, whatsappAccountId } = await resolveConversation(organizationId, input.to);

  let message;
  if (input.type === 'text') {
    message = await sendOutboundTextMessage(organizationId, conversation.id, input.text);
  } else if (input.type === 'template') {
    const template = await resolveTemplate(whatsappAccountId, input.template.name, input.template.language);
    // Opt-out, pause, content, frequency and daily-limit rules are enforced
    // inside sendOutboundTemplateMessage, same as for Inbox sends.
    message = await sendOutboundTemplateMessage(
      organizationId,
      conversation.id,
      template.name,
      template.language,
      input.template.components || []
    );
  } else {
    message = await sendOutboundMediaMessage(organizationId, conversation.id, {
      type: input.type.toUpperCase() as 'IMAGE' | 'DOCUMENT' | 'AUDIO' | 'VIDEO',
      mediaUrl: input.media.url,
      filename: input.media.filename,
      caption: input.media.caption,
    });
  }

  try {
    const { emitToOrganization } = await import('../socket/inbox.gateway.js');
    emitToOrganization(organizationId, 'new_message', { conversationId: conversation.id });
  } catch {
    // Ignore socket error
  }

  return {
    id: message.id,
    wamid: message.wamid,
    to: contact.phoneNumber,
    type: input.type,
    status: message.status,
    conversationId: conversation.id,
    createdAt: message.createdAt,
  };
}

/**
 * sendMessage with optional Idempotency-Key support: a client that times out
 * and retries with the same key gets the original message back instead of a
 * second (billed) WhatsApp message. The key row is claimed BEFORE sending —
 * its unique constraint is what stops two concurrent retries from both
 * sending — and released again if the send fails, so a failed attempt can
 * be retried with the same key.
 */
export async function sendMessageIdempotent(organizationId: string, input: SendMessageInput, idempotencyKey?: string) {
  if (!idempotencyKey) return { replayed: false, data: await sendMessage(organizationId, input) };

  const key = idempotencyKey.trim();
  if (!key || key.length > 255) {
    throw new AppError('Idempotency-Key must be 1-255 characters.', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  const requestHash = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');

  const claimId = await claimIdempotencyKey(organizationId, key, requestHash);
  if (typeof claimId !== 'string') return { replayed: true, data: claimId };

  try {
    const data = await sendMessage(organizationId, input);
    await prisma.apiIdempotencyKey.update({ where: { id: claimId }, data: { messageId: data.id } });
    return { replayed: false, data };
  } catch (err) {
    await prisma.apiIdempotencyKey.delete({ where: { id: claimId } }).catch(() => {});
    throw err;
  }
}

/** Returns the new claim's id, or the original send's result for a replay. */
async function claimIdempotencyKey(organizationId: string, key: string, requestHash: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const row = await prisma.apiIdempotencyKey.create({
        data: { organizationId, key, requestHash },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }

    const existing = await prisma.apiIdempotencyKey.findUnique({
      where: { organizationId_key: { organizationId, key } },
    });
    if (!existing) continue; // released by a failed attempt in between — try claiming again
    if (Date.now() - existing.createdAt.getTime() > IDEMPOTENCY_WINDOW_MS) {
      await prisma.apiIdempotencyKey.deleteMany({ where: { id: existing.id } });
      continue;
    }
    if (existing.requestHash !== requestHash) {
      throw new AppError(
        'This Idempotency-Key was already used with a different request body.',
        422,
        'IDEMPOTENCY_KEY_REUSED'
      );
    }
    if (!existing.messageId) {
      throw new AppError(
        'A request with this Idempotency-Key is still being processed. Retry shortly.',
        409,
        'IDEMPOTENCY_REQUEST_IN_PROGRESS'
      );
    }
    const original = await getMessage(organizationId, existing.messageId);
    return {
      id: original.id,
      wamid: original.wamid,
      to: original.to,
      type: original.type.toLowerCase(),
      status: original.status,
      conversationId: original.conversationId,
      createdAt: original.createdAt,
    };
  }
  throw new AppError('Could not claim Idempotency-Key, please retry.', 409, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');
}

export async function getMessage(organizationId: string, messageId: string) {
  const message = await prisma.message.findFirst({
    where: { id: messageId, organizationId },
    include: { conversation: { select: { contact: { select: { phoneNumber: true } } } } },
  });
  if (!message) throw new AppError('Message not found.', 404, 'MESSAGE_NOT_FOUND');

  return {
    id: message.id,
    wamid: message.wamid,
    to: message.conversation.contact.phoneNumber,
    conversationId: message.conversationId,
    direction: message.direction,
    type: message.type,
    status: message.status,
    errorCode: message.errorCode,
    errorMessage: message.errorMessage,
    sentAt: message.sentAt,
    deliveredAt: message.deliveredAt,
    readAt: message.readAt,
    createdAt: message.createdAt,
  };
}

export async function listApprovedTemplates(organizationId: string) {
  return prisma.template.findMany({
    where: { organizationId, status: 'APPROVED', whatsappAccount: { deletedAt: null } },
    select: { name: true, language: true, category: true, components: true },
    orderBy: { name: 'asc' },
  });
}

export async function getBalance(organizationId: string) {
  const { wallet, spendable } = await getSpendableBalance(organizationId);
  return { balance: spendable, currency: wallet?.currency || 'INR' };
}

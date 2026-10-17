import axios from 'axios';
import { prisma } from '../config/database.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { sendOutboundTextMessage } from './inbox.service.js';
import { safeDecryptToken } from '../utils/encryption.js';
import { logger } from '../utils/logger.js';
import { emitToOrganization } from '../socket/inbox.gateway.js';

export async function createRazorpayInChatPaymentLink(
  organizationId: string,
  conversationId: string,
  amountInINR: number,
  description: string
) {
  const [conversation, org] = await Promise.all([
    prisma.conversation.findFirst({
      where: { id: conversationId, organizationId },
      include: { contact: true },
    }),
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: { razorpayKeyId: true, razorpayKeySecret: true },
    }),
  ]);

  if (!conversation) {
    throw new AppError('Conversation not found', 404, 'CONVERSATION_NOT_FOUND');
  }

  const razorpayKeyId = org?.razorpayKeyId || process.env.RAZORPAY_KEY_ID;
  const razorpayKeySecret = safeDecryptToken(org?.razorpayKeySecret) || process.env.RAZORPAY_KEY_SECRET;

  if (!razorpayKeyId || !razorpayKeySecret) {
    throw new AppError(
      'Razorpay Payment Gateway credentials not configured. Please enter your Razorpay Key ID & Secret in Organization Settings.',
      400,
      'RAZORPAY_NOT_CONFIGURED'
    );
  }

  const amountInPaise = Math.round(amountInINR * 100);
  const authHeader = Buffer.from(`${razorpayKeyId}:${razorpayKeySecret}`).toString('base64');

  let paymentLink: string;
  let shortUrl: string;
  let gatewayOrderId: string;

  try {
    const rzpResponse = await axios.post(
      'https://api.razorpay.com/v1/payment_links',
      {
        amount: amountInPaise,
        currency: 'INR',
        accept_partial: false,
        description: description || 'Payment for Order',
        customer: {
          name: `${conversation.contact.firstName || 'Customer'} ${conversation.contact.lastName || ''}`.trim(),
          contact: conversation.contact.phoneNumber,
          email: conversation.contact.email || undefined,
        },
        notify: {
          sms: true,
          email: true,
        },
        reminder_enable: true,
      },
      {
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/json',
        },
      }
    );

    gatewayOrderId = rzpResponse.data.id;
    paymentLink = rzpResponse.data.short_url || rzpResponse.data.url;
    shortUrl = paymentLink;
  } catch (err: any) {
    // The gateway call genuinely failed — surface it rather than fabricating a
    // fake rzp.io link that would silently never actually collect payment.
    logger.error(
      { organizationId, conversationId, err: err.response?.data || err.message },
      'Razorpay payment link creation failed.'
    );
    throw new AppError(
      `Failed to create payment link: ${err.response?.data?.error?.description || err.message}`,
      502,
      'RAZORPAY_PAYMENT_LINK_FAILED'
    );
  }

  // Create PaymentOrder record in database
  const paymentOrder = await prisma.paymentOrder.create({
    data: {
      organizationId,
      contactId: conversation.contact.id,
      gatewayOrderId,
      gatewayName: 'RAZORPAY',
      amount: amountInINR,
      taxAmount: 0,
      totalAmount: amountInINR,
      paymentLink,
      shortUrl,
      status: 'CREATED',
    },
  });

  // Dispatch payment card into WhatsApp conversation!
  const whatsappMessageText = `💳 *Payment Request from Business*\n\n📌 *Order Description:* ${description}\n💰 *Amount Due:* ₹${amountInINR.toFixed(2)}\n\n👉 *Pay Securely via UPI / Card / NetBanking:* ${shortUrl}\n\n_Thank you for doing business with us!_`;

  await sendOutboundTextMessage(organizationId, conversationId, whatsappMessageText);

  return {
    paymentOrder,
    paymentLink: shortUrl,
    whatsappMessageText,
  };
}

/**
 * Confirms an in-chat commerce PaymentOrder as paid — shared by both the
 * instant Razorpay "payment_link.paid" webhook (payment-webhook.service.ts)
 * and the 3-minute poll-worker fallback (payment-order-poll.worker.ts), so
 * a payment gets confirmed the moment the webhook arrives when an org has
 * configured one, without ever losing the polling safety net for orgs that
 * haven't. The `status: 'CREATED'` guard on the update makes this safe to
 * call from both paths racing each other — only the first one to land
 * actually flips the status and sends the confirmation; the other becomes
 * a no-op.
 */
export async function markPaymentOrderPaid(paymentOrderId: string): Promise<void> {
  const result = await prisma.paymentOrder.updateMany({
    where: { id: paymentOrderId, status: 'CREATED' },
    data: { status: 'PAID' },
  });
  if (result.count === 0) return;

  const paymentOrder = await prisma.paymentOrder.findUnique({ where: { id: paymentOrderId } });
  if (!paymentOrder) return;

  if (paymentOrder.contactId) {
    const conversation = await prisma.conversation.findFirst({
      where: { organizationId: paymentOrder.organizationId, contactId: paymentOrder.contactId },
      orderBy: { updatedAt: 'desc' },
    });
    if (conversation) {
      // The order is already confirmed by this point — a free-form
      // confirmation can't go out if the customer's 24h service window has
      // closed, and that must not stop the dashboard event/log below.
      try {
        await sendOutboundTextMessage(
          paymentOrder.organizationId,
          conversation.id,
          `✅ *Payment Received!*\n\nThank you — we've received your payment of ₹${Number(paymentOrder.totalAmount).toFixed(2)}. Your order is confirmed.`
        );
      } catch (err) {
        logger.warn({ err, paymentOrderId: paymentOrder.id }, 'Could not send payment confirmation message to customer.');
      }
    }
  }

  emitToOrganization(paymentOrder.organizationId, 'payment_order_paid', { paymentOrderId: paymentOrder.id, amount: paymentOrder.totalAmount });
  logger.info({ paymentOrderId: paymentOrder.id, organizationId: paymentOrder.organizationId }, 'In-chat commerce payment confirmed.');
}

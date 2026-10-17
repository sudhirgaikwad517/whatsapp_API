import crypto from 'crypto';
import { PrismaClient, Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { getTemplateSentCounts, getPricingRates, computeClientCharges } from './usage-metrics.service.js';

type QueryableClient = PrismaClient | Prisma.TransactionClient;

export async function getOrCreateWallet(organizationId: string) {
  let wallet = await prisma.wallet.findUnique({
    where: { organizationId },
  });

  if (!wallet) {
    wallet = await prisma.wallet.create({
      data: {
        organizationId,
        availableBalance: new Prisma.Decimal(500.0), // Welcome bonus credits ₹500
        reservedBalance: new Prisma.Decimal(0.0),
        currency: 'INR',
      },
    });

    // Initial Ledger record
    await prisma.walletLedger.create({
      data: {
        walletId: wallet.id,
        organizationId,
        transactionType: 'BONUS',
        amount: new Prisma.Decimal(500.0),
        openingBalance: new Prisma.Decimal(0.0),
        closingBalance: new Prisma.Decimal(500.0),
        description: 'Welcome Promotional Bonus Credits',
      },
    });
  }

  return wallet;
}

/**
 * Commits any usage (messages sent since the last reconciliation) that has
 * been counted toward billing but never actually turned into a Wallet debit
 * + WalletLedger row. Previously this only ran inside rechargeWallet(), so
 * the ledger's audit trail (and the stored Wallet balance) silently lagged
 * behind the live-computed "spendable balance" shown on the Billing page
 * until the org's next recharge — a message send would visibly reduce the
 * displayed balance immediately, but no corresponding DEBIT row appeared
 * until much later. Calling this from the wallet-details GET endpoint too
 * means simply opening the Billing page keeps the ledger caught up.
 */
export async function reconcileUnbilledUsage(organizationId: string, tx: QueryableClient) {
  let wallet = await tx.wallet.findUnique({ where: { organizationId } });
  if (!wallet) {
    wallet = await tx.wallet.create({
      data: { organizationId, availableBalance: new Prisma.Decimal(500.0), reservedBalance: new Prisma.Decimal(0.0) },
    });
  }

  // Only price usage sent SINCE the last time this function billed the org,
  // at today's rates — not "recompute the org's entire lifetime message
  // count at today's rate and diff against what's already been debited".
  // The latter silently re-prices every already-billed historical message
  // the instant a SuperAdmin edits a PricingRule: a rate increase would
  // mass-debit the org for messages it already paid for at the old (lower)
  // rate, and a rate decrease would silently "forgive" the difference with
  // no refund. Scoping the count to only messages sent after the last USAGE
  // debit means a rate change only ever affects usage billed going forward.
  //
  // The counted range is a fixed [lastCutoff, cutoff) and the ledger row is
  // stamped with that same cutoff, so the next run starts exactly where this
  // one stopped. Previously the count ran with no upper bound and the ledger
  // row got its own (later) createdAt — any message saved in between was
  // never counted by this run, and was then excluded from the next one too.
  const cutoff = new Date();
  const { unbilledCharges } = await computeUnbilledCharges(organizationId, tx, cutoff);

  if (unbilledCharges <= 0) return wallet;

  const currentBalance = wallet.availableBalance;
  const debitAmount = new Prisma.Decimal(unbilledCharges);
  const newBalanceAfterDebit = Decimal.sub(currentBalance, debitAmount);

  const updatedWallet = await tx.wallet.update({
    where: { id: wallet.id },
    data: { availableBalance: { decrement: debitAmount } },
  });

  await tx.walletLedger.create({
    data: {
      walletId: wallet.id,
      organizationId,
      transactionType: 'DEBIT',
      amount: debitAmount,
      openingBalance: currentBalance,
      closingBalance: newBalanceAfterDebit,
      referenceId: `USAGE_${cutoff.getTime()}`,
      description: 'Messaging Usage Charges',
      createdAt: cutoff,
    },
  });

  return updatedWallet;
}

/**
 * Template usage sent since the last USAGE debit, priced at today's rates —
 * i.e. what reconcileUnbilledUsage would debit if it ran right now.
 */
export async function computeUnbilledCharges(organizationId: string, client: QueryableClient, cutoff: Date = new Date()) {
  const lastUsageDebit = await client.walletLedger.findFirst({
    where: { organizationId, transactionType: 'DEBIT', referenceId: { startsWith: 'USAGE_' } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  const counts = await getTemplateSentCounts(client, {
    organizationId,
    startDate: lastUsageDebit?.createdAt,
    endDate: cutoff,
  });
  const rates = await getPricingRates(client);
  return { unbilledCharges: computeClientCharges(counts, rates), lastUsageDebitAt: lastUsageDebit?.createdAt || null };
}

/**
 * Commits pending usage to the ledger right now, under the wallet row lock.
 * Called before anything deletes Message rows (Clear Chat, disappearing
 * messages) — usage is billed by counting Message rows, so deleting a sent
 * template before its usage was reconciled used to make it permanently free.
 */
export async function settleUnbilledUsage(organizationId: string) {
  await getOrCreateWallet(organizationId);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE "organizationId" = ${organizationId}::uuid FOR UPDATE`;
    return reconcileUnbilledUsage(organizationId, tx);
  });
}

// Reservations only bridge "balance checked" -> "Message row saved" (a
// single Meta API call); anything still HELD after this is a crashed request
// and stops counting against the balance.
const RESERVATION_TTL_MS = 10 * 60 * 1000;
// Reconciling inside the reservation lock keeps the unbilled-usage range (and
// so the per-send count query) small for busy orgs, without writing a ledger
// row for every single message.
const IN_LOCK_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Real spendable balance: stored wallet balance, minus usage not yet debited,
 * minus charges currently reserved by in-flight sends.
 */
export async function getSpendableBalance(organizationId: string, client: QueryableClient = prisma) {
  const wallet = await client.wallet.findUnique({ where: { organizationId } });
  if (!wallet) return { wallet: null, spendable: 0, unbilledCharges: 0, heldReservations: 0 };

  const [{ unbilledCharges }, held] = await Promise.all([
    computeUnbilledCharges(organizationId, client),
    client.walletReservation.aggregate({
      _sum: { reservedAmount: true },
      where: { organizationId, status: 'HELD', expiresAt: { gt: new Date() } },
    }),
  ]);
  const heldReservations = Number(held._sum.reservedAmount || 0);
  const spendable = Number((Number(wallet.availableBalance) - unbilledCharges - heldReservations).toFixed(2));
  return { wallet, spendable, unbilledCharges, heldReservations };
}

/**
 * Checks the org can afford `amount` and holds it until the send finishes —
 * call completeMessageCharge once the Message row is saved (from then on the
 * normal usage count bills it) or releaseMessageCharge if the send failed.
 * The check and the hold happen under the wallet row lock, so concurrent
 * sends (parallel API calls, a campaign's 10 workers) can't each see the same
 * balance and together overspend it. Returns null for a free message.
 */
export async function reserveMessageCharge(organizationId: string, amount: number): Promise<string | null> {
  if (!(amount > 0)) return null;
  await getOrCreateWallet(organizationId);

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE "organizationId" = ${organizationId}::uuid FOR UPDATE`;

    const lastUsageDebit = await tx.walletLedger.findFirst({
      where: { organizationId, transactionType: 'DEBIT', referenceId: { startsWith: 'USAGE_' } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (!lastUsageDebit || Date.now() - lastUsageDebit.createdAt.getTime() > IN_LOCK_RECONCILE_INTERVAL_MS) {
      await reconcileUnbilledUsage(organizationId, tx);
    }

    const { wallet, spendable } = await getSpendableBalance(organizationId, tx);
    if (!wallet) throw new AppError('Wallet not found.', 404, 'WALLET_NOT_FOUND');
    if (wallet.isFrozen) {
      throw new AppError('Your wallet is frozen. Please contact support.', 403, 'WALLET_FROZEN');
    }
    if (spendable < amount) {
      throw new AppError(
        `Insufficient wallet balance: this message costs ₹${amount.toFixed(2)} but only ₹${Math.max(0, spendable).toFixed(2)} is available. Please recharge your wallet.`,
        402,
        'INSUFFICIENT_BALANCE'
      );
    }

    const reservation = await tx.walletReservation.create({
      data: {
        walletId: wallet.id,
        organizationId,
        messageReferenceId: `msg_${crypto.randomUUID()}`,
        reservedAmount: new Prisma.Decimal(amount),
        status: 'HELD',
        expiresAt: new Date(Date.now() + RESERVATION_TTL_MS),
      },
      select: { id: true },
    });
    return reservation.id;
  });
}

export async function completeMessageCharge(reservationId: string | null) {
  if (!reservationId) return;
  await prisma.walletReservation
    .updateMany({ where: { id: reservationId, status: 'HELD' }, data: { status: 'COMPLETED' } })
    .catch((err) => logger.error({ err, reservationId }, 'Failed to complete wallet reservation'));
}

export async function releaseMessageCharge(reservationId: string | null) {
  if (!reservationId) return;
  await prisma.walletReservation
    .updateMany({ where: { id: reservationId, status: 'HELD' }, data: { status: 'RELEASED' } })
    .catch((err) => logger.error({ err, reservationId }, 'Failed to release wallet reservation'));
}

/**
 * Wallet Top-Up / Recharge
 *
 * `invoiceInput`, when passed (the real Razorpay-payment recharge path,
 * not SuperAdmin's manual wallet-credit action which has no payment to
 * invoice), creates the tax invoice inside this SAME transaction — relying
 * on Invoice.paymentId's unique constraint so that two concurrent
 * confirmations of the same payment can't both credit the wallet: only one
 * transaction's invoice insert can succeed, and the loser's whole
 * transaction (wallet credit included) rolls back instead of double-crediting.
 */
export async function rechargeWallet(
  organizationId: string,
  amountNumber: number,
  referenceId: string,
  description: string,
  invoiceInput?: { invoicePrefix: 'INV-USG'; grandTotal: number; paymentId: string; gatewayName: string; description: string }
) {
  const amount = new Prisma.Decimal(amountNumber);

  return await prisma.$transaction(async (tx) => {
    // Acquire a pessimistic row-level lock
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE "organizationId" = ${organizationId}::uuid FOR UPDATE`;

    // 1. Calculate and auto-commit any pending unbilled charges BEFORE recharge
    let wallet = await reconcileUnbilledUsage(organizationId, tx);

    // 2. Process the actual Recharge
    const openingBalance = wallet.availableBalance;
    const closingBalance = Decimal.add(openingBalance, amount);

    const updatedWallet = await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        availableBalance: { increment: amount },
      },
    });

    await tx.walletLedger.create({
      data: {
        walletId: wallet.id,
        organizationId,
        transactionType: 'RECHARGE',
        amount,
        openingBalance,
        closingBalance,
        referenceId,
        description,
      },
    });

    let invoice: Awaited<ReturnType<typeof import('./invoice.service.js').createInvoiceRecord>> | null = null;
    if (invoiceInput) {
      const { createInvoiceRecord } = await import('./invoice.service.js');
      invoice = await createInvoiceRecord({ organizationId, ...invoiceInput }, tx);
    }

    return { ...updatedWallet, invoice };
  });
}

/**
 * Direct Wallet Debit Function (Supports overdraft negative balance)
 */
export async function deductDirectWalletBalance(
  organizationId: string,
  amountNumber: number,
  referenceId: string,
  description: string
) {
  const amount = new Prisma.Decimal(amountNumber);

  return await prisma.$transaction(async (tx) => {
    // Acquire a pessimistic row-level lock
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE "organizationId" = ${organizationId}::uuid FOR UPDATE`;

    let wallet = await tx.wallet.findUnique({
      where: { organizationId },
    });

    if (!wallet) {
      wallet = await tx.wallet.create({
        data: {
          organizationId,
          availableBalance: new Prisma.Decimal(0.0),
          reservedBalance: new Prisma.Decimal(0.0),
        },
      });
    }

    const openingBalance = wallet.availableBalance;
    const closingBalance = Decimal.sub(openingBalance, amount);

    const updatedWallet = await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        availableBalance: closingBalance,
      },
    });

    await tx.walletLedger.create({
      data: {
        walletId: wallet.id,
        organizationId,
        transactionType: 'DEBIT',
        amount,
        openingBalance,
        closingBalance,
        referenceId,
        description,
      },
    });

    return updatedWallet;
  });
}

class Decimal {
  static sub(a: Prisma.Decimal, b: Prisma.Decimal) {
    return a.sub(b);
  }
  static add(a: Prisma.Decimal, b: Prisma.Decimal) {
    return a.add(b);
  }
}

export function getPerMessageRate(category: string): number {
  switch (category?.toUpperCase()) {
    case 'MARKETING':
      return 1.00; // Meta base ₹0.8631 + Prowexa profit margin
    case 'UTILITY':
      return 0.20; // Meta base ₹0.1150 + Prowexa profit margin
    case 'AUTHENTICATION':
      return 0.25; // Meta base ₹0.1150 + Prowexa profit margin
    case 'AUTHENTICATION_INTL':
      return 3.00; // Meta base ₹2.4971 + Prowexa profit margin
    case 'SERVICE':
    default:
      return 0.00; // Free / 24h session
  }
}

/**
 * Up-front check before launching a bulk send (campaign launch / resume).
 * Only marketing and authentication templates are priced here — they're
 * billed for every recipient, so the estimate is exact. Utility can be free
 * per recipient (open service window), so it's left to the per-message
 * reservation in campaign.worker instead of being over-estimated here.
 */
export async function assertCanAffordBulkSend(organizationId: string, templateCategory: string | null | undefined, recipientCount: number) {
  const category = (templateCategory || '').toUpperCase();
  if (recipientCount <= 0 || !['MARKETING', 'AUTHENTICATION'].includes(category)) return;

  const rates = await getPricingRates(prisma);
  const perMessage = category === 'MARKETING' ? rates.marketingClientPrice : rates.authenticationClientPrice;
  const estimated = Number((perMessage * recipientCount).toFixed(2));
  if (estimated <= 0) return;

  await getOrCreateWallet(organizationId);
  const { wallet, spendable } = await getSpendableBalance(organizationId);
  if (wallet?.isFrozen) throw new AppError('Your wallet is frozen. Please contact support.', 403, 'WALLET_FROZEN');
  if (spendable < estimated) {
    throw new AppError(
      `Insufficient wallet balance: this campaign needs ₹${estimated.toFixed(2)} (${recipientCount} × ₹${perMessage.toFixed(2)}) but only ₹${Math.max(0, spendable).toFixed(2)} is available. Please recharge your wallet or reduce the audience.`,
      402,
      'INSUFFICIENT_BALANCE'
    );
  }
}

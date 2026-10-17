import crypto from 'crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config/env.js', () => ({ env: { NODE_ENV: 'production' } }));
vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/queues/index.js', () => ({ developerWebhookQueue: { add: vi.fn() } }));
vi.mock('../../src/utils/encryption.js', () => ({ encryptToken: (s: string) => s, safeDecryptToken: (s: string) => s }));

// Minimal in-memory stand-in for the Prisma calls the wallet code makes.
const db = {
  wallet: null as any,
  lastUsageDebitAt: null as Date | null,
  heldReservations: 0,
  counts: { marketing_sent: 0, utility_sent: 0, authentication_sent: 0 },
  createdReservations: [] as any[],
};
const tx = {
  $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
    if (strings.join('').includes('marketing_sent')) return [db.counts];
    return [];
  }),
  wallet: {
    findUnique: vi.fn(async () => db.wallet),
    create: vi.fn(),
    update: vi.fn(async () => db.wallet),
  },
  walletLedger: {
    findFirst: vi.fn(async () => (db.lastUsageDebitAt ? { createdAt: db.lastUsageDebitAt } : null)),
    create: vi.fn(),
  },
  walletReservation: {
    aggregate: vi.fn(async () => ({ _sum: { reservedAmount: db.heldReservations } })),
    create: vi.fn(async ({ data }: any) => {
      db.createdReservations.push(data);
      return { id: 'res-1' };
    }),
  },
  pricingRule: { findMany: vi.fn(async () => []) },
  message: { findFirst: vi.fn(async () => null) },
};
vi.mock('../../src/config/database.js', () => ({
  prisma: { ...tx, $transaction: async (fn: any) => fn(tx) },
}));

const { computeClientCharges, computeMetaCost, estimateTemplateCharge } = await import(
  '../../src/services/usage-metrics.service.js'
);
const { reserveMessageCharge, getSpendableBalance } = await import('../../src/services/billing-wallet.service.js');
const { isBlockedAddress, validateWebhookUrlFormat, signWebhookPayload } = await import(
  '../../src/services/developer-webhook.service.js'
);

const RATES = {
  marketingMetaCost: 0.86,
  marketingClientPrice: 1,
  utilityMetaCost: 0.115,
  utilityClientPrice: 0.2,
  authenticationMetaCost: 0.115,
  authenticationClientPrice: 0.25,
};

beforeEach(() => {
  db.wallet = { id: 'w1', organizationId: 'org-1', availableBalance: 10, isFrozen: false, currency: 'INR' };
  db.lastUsageDebitAt = new Date(); // recent → no in-lock reconcile
  db.heldReservations = 0;
  db.counts = { marketing_sent: 0, utility_sent: 0, authentication_sent: 0 };
  db.createdReservations = [];
  tx.message.findFirst.mockResolvedValue(null);
});

describe('usage pricing', () => {
  it('bills authentication templates (previously never charged)', () => {
    const counts = { marketingSent: 2, utilitySent: 3, authenticationSent: 4 };
    expect(computeClientCharges(counts, RATES)).toBe(Number((2 * 1 + 3 * 0.2 + 4 * 0.25).toFixed(2)));
    expect(computeMetaCost(counts, RATES)).toBe(Number((2 * 0.86 + 3 * 0.115 + 4 * 0.115).toFixed(2)));
  });

  it('prices marketing and authentication sends regardless of the service window', async () => {
    tx.message.findFirst.mockResolvedValue({ id: 'inbound' } as any);
    expect(await estimateTemplateCharge(tx as any, 'MARKETING', 'c1', RATES)).toBe(1);
    expect(await estimateTemplateCharge(tx as any, 'authentication', 'c1', RATES)).toBe(0.25);
  });

  it('makes utility free only while the customer service window is open', async () => {
    expect(await estimateTemplateCharge(tx as any, 'UTILITY', 'c1', RATES)).toBe(0.2);
    tx.message.findFirst.mockResolvedValue({ id: 'inbound' } as any);
    expect(await estimateTemplateCharge(tx as any, 'UTILITY', 'c1', RATES)).toBe(0);
  });

  it('treats service / unknown categories as free', async () => {
    expect(await estimateTemplateCharge(tx as any, 'SERVICE', 'c1', RATES)).toBe(0);
    expect(await estimateTemplateCharge(tx as any, null, null, RATES)).toBe(0);
  });
});

describe('wallet reservation', () => {
  it('subtracts unbilled usage and held reservations from the spendable balance', async () => {
    db.counts = { marketing_sent: 3, utility_sent: 0, authentication_sent: 0 }; // ₹3 at default rates
    db.heldReservations = 2;
    const { spendable } = await getSpendableBalance('org-1');
    expect(spendable).toBe(5);
  });

  it('holds the charge when the balance covers it', async () => {
    const id = await reserveMessageCharge('org-1', 1);
    expect(id).toBe('res-1');
    expect(db.createdReservations[0]).toMatchObject({ organizationId: 'org-1', status: 'HELD' });
  });

  it('rejects with 402 INSUFFICIENT_BALANCE when it does not', async () => {
    db.heldReservations = 9.5;
    await expect(reserveMessageCharge('org-1', 1)).rejects.toMatchObject({ statusCode: 402, code: 'INSUFFICIENT_BALANCE' });
    expect(db.createdReservations).toHaveLength(0);
  });

  it('rejects a frozen wallet', async () => {
    db.wallet.isFrozen = true;
    await expect(reserveMessageCharge('org-1', 1)).rejects.toMatchObject({ code: 'WALLET_FROZEN' });
  });

  it('does not touch the wallet for a free message', async () => {
    expect(await reserveMessageCharge('org-1', 0)).toBeNull();
    expect(db.createdReservations).toHaveLength(0);
  });
});

describe('developer webhook safety', () => {
  it('blocks private, loopback, link-local and metadata addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.5', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1']) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('requires https and rejects embedded credentials in production', () => {
    expect(() => validateWebhookUrlFormat('http://example.com/hook')).toThrow();
    expect(() => validateWebhookUrlFormat('https://user:pass@example.com/hook')).toThrow();
    expect(validateWebhookUrlFormat('https://example.com/hook').hostname).toBe('example.com');
  });

  it('signs timestamp.body with HMAC-SHA256', () => {
    const expected = crypto.createHmac('sha256', 'whsec_x').update('1700000000.{"a":1}').digest('hex');
    expect(signWebhookPayload('whsec_x', 1700000000, '{"a":1}')).toBe(expected);
  });
});

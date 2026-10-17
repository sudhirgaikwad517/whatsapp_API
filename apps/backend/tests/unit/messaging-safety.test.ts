import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/config/database.js', () => ({ prisma: {} }));
vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { isValidWhatsappNumber, findHighRiskContent, templateTextOf, activePauseOf } = await import(
  '../../src/services/messaging-safety.service.js'
);
const { cleanPhone } = await import('../../src/services/contact.service.js');

describe('isValidWhatsappNumber', () => {
  it('rejects the truncated numbers from the 2026-10-17 CSV', () => {
    for (const raw of ['+9170211', '+91702111', '+9170311', '+91703111']) {
      expect(isValidWhatsappNumber(raw), raw).toBe(false);
    }
  });

  it('accepts real numbers in the formats people type', () => {
    for (const raw of ['9876543210', '+91 98765 43210', '09876543210', '919876543210', '+1 415 555 2671', '+447700900123']) {
      expect(isValidWhatsappNumber(cleanPhone(raw)), raw).toBe(true);
    }
  });

  it('rejects Indian numbers that are not mobile numbers or have the wrong length', () => {
    expect(isValidWhatsappNumber('+911234567890')).toBe(false); // starts with 1
    expect(isValidWhatsappNumber('+9198765432')).toBe(false); // too short
    expect(isValidWhatsappNumber('+91987654321012')).toBe(false); // too long
  });

  it('rejects placeholders and garbage', () => {
    expect(isValidWhatsappNumber('+919999999999')).toBe(false);
    expect(isValidWhatsappNumber('+911234567890')).toBe(false);
    expect(isValidWhatsappNumber('')).toBe(false);
    expect(isValidWhatsappNumber(null)).toBe(false);
  });
});

describe('high-risk content detection', () => {
  // Verbatim from the templates sent before the ban.
  const webinarpromo = [
    { type: 'BODY', text: "*🔴 90% of traders lose !*\n\nThis Sunday, I'm showing you the exact framework...\n\nMy Promise: 100% Money-Back Guarantee\nGet this amazing offer today for just Rs 199." },
    { type: 'FOOTER', text: 'Reply STOP to unsubscribe' },
    { type: 'BUTTONS', buttons: [{ url: 'https://tradingwolf.co.in/', text: 'Register Here', type: 'URL' }] },
  ];
  const invitationPromo = [
    { type: 'BODY', text: 'Hii {{1}}\n\nFree Gold And Crypto Calls from a SEBI Registered Research Analyst , Real Time Market Update' },
    { type: 'BUTTONS', buttons: [{ url: 'https://t.me/kunalmarketinsightscryptogold', text: 'Join Telegram', type: 'URL' }] },
  ];

  it('flags both templates that preceded the ban', () => {
    expect(findHighRiskContent(templateTextOf(webinarpromo))).toContain('money-back guarantee');
    const invitation = findHighRiskContent(templateTextOf(invitationPromo));
    expect(invitation).toContain('cryptocurrency');
    expect(invitation).toContain('trading tips / calls');
    expect(invitation).toContain('Telegram funnel');
  });

  it('does not flag ordinary business messages', () => {
    for (const text of [
      'Hi {{1}}, your order #1042 has been shipped and will arrive tomorrow.',
      'Diwali sale! Flat 20% off on all dairy products this week. Visit our store.',
      'Your appointment is confirmed for 18 Oct at 11 AM.',
      'Call us for any questions about your delivery.',
    ]) {
      expect(findHighRiskContent(text), text).toEqual([]);
    }
  });
});

describe('activePauseOf', () => {
  const base = { messagingPausedAt: new Date(), messagingPausedUntil: null, messagingPauseScope: 'ALL', messagingPauseReason: 'META_131031: locked' };

  it('treats a pause with no end as active', () => {
    expect(activePauseOf(base)).toMatchObject({ scope: 'ALL', until: null });
  });

  it('ignores an expired pause', () => {
    expect(activePauseOf({ ...base, messagingPausedUntil: new Date(Date.now() - 1000) })).toBeNull();
  });

  it('returns null when not paused', () => {
    expect(activePauseOf({ ...base, messagingPausedAt: null })).toBeNull();
  });
});

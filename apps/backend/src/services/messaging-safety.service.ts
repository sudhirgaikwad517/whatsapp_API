import { prisma } from '../config/database.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { logger } from '../utils/logger.js';

/**
 * Messaging safety guards — everything here exists to keep a tenant's
 * sending inside WhatsApp's Business/Commerce policies BEFORE Meta acts on
 * the WABA. All of an org's WhatsApp numbers sit under one Meta business
 * portfolio, so one tenant's bad sending can get the whole portfolio (every
 * other tenant included) disabled — which is exactly what happened on
 * 2026-10-17: a CSV of malformed numbers, a deleted-but-still-running
 * campaign that resent each message 3x, and trading/crypto promo content to
 * contacts who had never messaged the business.
 */

// ── Phone numbers ───────────────────────────────────────────────────────

/**
 * Whether an already-normalised "+<digits>" number can plausibly be a real
 * WhatsApp number. Sending to junk numbers is what Meta reports as
 * "Undeliverable" (131026), and a high undeliverable rate is read as a
 * scraped/bought list — a direct quality hit.
 */
export function isValidWhatsappNumber(formatted: string | null | undefined): boolean {
  if (!formatted) return false;
  const digits = formatted.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return false;
  if (digits.startsWith('0')) return false;
  // India: exactly 91 + 10 digits, mobile numbers start with 6-9.
  if (digits.startsWith('91') && !(digits.length === 12 && /^[6-9]/.test(digits.slice(2)))) return false;
  // Obvious placeholders like 9999999999 / 1234567890.
  const national = digits.slice(-10);
  if (/^(\d)\1+$/.test(national) || national === '1234567890') return false;
  return true;
}

// ── High-risk content ───────────────────────────────────────────────────

// Categories WhatsApp's Business/Commerce policies prohibit or treat as
// high-risk, plus the off-platform-funnel pattern (moving users to Telegram)
// that was in the template behind the 2026-10-17 ban. Matched only against
// MARKETING templates; a superadmin can approve a reviewed business.
const HIGH_RISK_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'cryptocurrency', re: /\b(crypto(currenc(y|ies))?|bitcoin|ethereum|usdt|altcoins?)\b/i },
  { label: 'trading tips / calls', re: /\b(trading|stock|share|intraday|options?|f&o|forex|commodity|gold|crypto)\s+(and\s+\w+\s+)?(tips?|calls?|signals?)\b/i },
  { label: 'forex / binary options', re: /\b(forex|binary\s+options?)\b/i },
  { label: 'guaranteed returns', re: /\b(guaranteed|assured|fixed)\s+(returns?|profits?|income)\b|\b(double|triple)\s+your\s+money\b|\brisk[-\s]?free\s+(profits?|returns?|trading)\b/i },
  { label: 'money-back guarantee', re: /\bmoney[-\s]?back\s+guarantee\b/i },
  { label: 'gambling / betting', re: /\b(betting|casino|gambling|lottery|satta|matka|jackpot|teen\s?patti|rummy)\b/i },
  { label: 'instant loans', re: /\b(instant|quick|easy|payday)\s+loans?\b/i },
  { label: 'adult / drugs', re: /\b(escorts?|adult\s+content|viagra|cannabis|ganja|weed)\b/i },
  { label: 'Telegram funnel', re: /\bt\.me\/|\btelegram\.(me|dog)\/|\bjoin\s+(our\s+|my\s+)?telegram\b/i },
];

/** Everything a customer would read in a template: text parts + button labels/URLs. */
export function templateTextOf(components: unknown): string {
  if (!Array.isArray(components)) return '';
  const parts: string[] = [];
  for (const c of components as any[]) {
    if (typeof c?.text === 'string') parts.push(c.text);
    if (Array.isArray(c?.buttons)) {
      for (const b of c.buttons) {
        if (typeof b?.text === 'string') parts.push(b.text);
        if (typeof b?.url === 'string') parts.push(b.url);
      }
    }
  }
  return parts.join('\n');
}

export function findHighRiskContent(text: string): string[] {
  return HIGH_RISK_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.label);
}

/** Throws HIGH_RISK_CONTENT for a marketing template unless the org was approved. */
export async function assertMarketingContentAllowed(
  organizationId: string,
  template: { name: string; category: string | null; components: unknown }
) {
  if ((template.category || '').toUpperCase() !== 'MARKETING') return;
  const matched = findHighRiskContent(templateTextOf(template.components));
  if (matched.length === 0) return;

  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { highRiskContentApproved: true },
  });
  if (org?.highRiskContentApproved) return;

  throw new AppError(
    `Template "${template.name}" contains content WhatsApp treats as high-risk (${matched.join(', ')}). Sending it as marketing can get your WhatsApp number banned. Contact support to have your business reviewed before using it.`,
    403,
    'HIGH_RISK_CONTENT'
  );
}

// ── Org-level pause ─────────────────────────────────────────────────────

export type PauseScope = 'MARKETING' | 'ALL';

export interface ActivePause {
  scope: PauseScope;
  reason: string;
  until: Date | null;
}

export function activePauseOf(org: {
  messagingPausedAt: Date | null;
  messagingPausedUntil: Date | null;
  messagingPauseScope: string | null;
  messagingPauseReason: string | null;
}): ActivePause | null {
  if (!org.messagingPausedAt) return null;
  if (org.messagingPausedUntil && org.messagingPausedUntil <= new Date()) return null;
  return {
    scope: org.messagingPauseScope === 'ALL' ? 'ALL' : 'MARKETING',
    reason: org.messagingPauseReason || 'Messaging paused.',
    until: org.messagingPausedUntil,
  };
}

/**
 * Stops business-initiated sending for an org and pauses its running /
 * scheduled campaigns. Never downgrades an existing ALL pause to MARKETING,
 * and never shortens an existing pause.
 */
export async function pauseOrgMessaging(
  organizationId: string,
  input: { scope: PauseScope; code: string; reason: string; durationMs: number | null }
) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { messagingPausedAt: true, messagingPausedUntil: true, messagingPauseScope: true, messagingPauseReason: true },
  });
  if (!org) return;
  const current = activePauseOf(org);

  const scope: PauseScope = current?.scope === 'ALL' ? 'ALL' : input.scope;
  const newUntil = input.durationMs === null ? null : new Date(Date.now() + input.durationMs);
  const until =
    current && (current.until === null || newUntil === null)
      ? null
      : current?.until && newUntil && current.until > newUntil
      ? current.until
      : newUntil;
  const reason = `${input.code}: ${input.reason}`;

  await prisma.organization.update({
    where: { id: organizationId },
    data: {
      messagingPausedAt: current ? org.messagingPausedAt : new Date(),
      messagingPausedUntil: until,
      messagingPauseScope: scope,
      messagingPauseReason: reason,
    },
  });

  const { count } = await prisma.campaign.updateMany({
    where: { organizationId, status: { in: ['PROCESSING', 'SCHEDULED'] } },
    data: { status: 'PAUSED', pausedReason: reason },
  });

  logger.warn({ organizationId, scope, until, reason, campaignsPaused: count }, 'Org messaging paused by safety guard');
  try {
    const { emitToOrganization } = await import('../socket/inbox.gateway.js');
    emitToOrganization(organizationId, 'messaging_paused', { scope, reason, until });
  } catch {
    // Ignore socket error
  }
}

/** Clears a pause whose reason starts with `code` (e.g. quality restored). */
export async function clearOrgPauseIfCode(organizationId: string, code: string) {
  await prisma.organization.updateMany({
    where: { id: organizationId, messagingPauseReason: { startsWith: `${code}:` } },
    data: { messagingPausedAt: null, messagingPausedUntil: null, messagingPauseScope: null, messagingPauseReason: null },
  });
}

export async function resumeOrgMessaging(organizationId: string) {
  await prisma.organization.update({
    where: { id: organizationId },
    data: { messagingPausedAt: null, messagingPausedUntil: null, messagingPauseScope: null, messagingPauseReason: null },
  });
}

/**
 * Gate for every business-initiated template send. MARKETING is blocked by
 * either pause scope; other categories (utility/OTP) only by an ALL pause.
 */
export async function assertOrgCanSendTemplate(organizationId: string, category: string | null | undefined) {
  const [org, waAccount] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: { messagingPausedAt: true, messagingPausedUntil: true, messagingPauseScope: true, messagingPauseReason: true },
    }),
    prisma.whatsappAccount.findFirst({
      where: { organizationId, deletedAt: null },
      select: { status: true, qualityRating: true },
    }),
  ]);
  const isMarketing = (category || '').toUpperCase() === 'MARKETING';

  const pause = org ? activePauseOf(org) : null;
  if (pause && (pause.scope === 'ALL' || isMarketing)) {
    throw new AppError(
      `Sending is paused for your account to protect your WhatsApp number: ${pause.reason}${
        pause.until ? ` (until ${pause.until.toISOString()})` : ' Contact support to resume.'
      }`,
      403,
      'MESSAGING_PAUSED'
    );
  }
  if (waAccount?.status === 'SUSPENDED') {
    throw new AppError('Your WhatsApp number is suspended by Meta. Sending is disabled.', 403, 'WABA_SUSPENDED');
  }
  if (isMarketing && (waAccount?.qualityRating || '').toUpperCase() === 'RED') {
    throw new AppError(
      'Your WhatsApp number quality is LOW (red). Marketing messages are blocked until quality recovers.',
      403,
      'QUALITY_LOW'
    );
  }
}

// ── Meta error codes that mean "the account is in trouble" ─────────────

const ACCOUNT_LEVEL_META_ERRORS: Record<string, { scope: PauseScope; durationMs: number | null; reason: string }> = {
  '131031': { scope: 'ALL', durationMs: null, reason: 'Meta locked this WhatsApp Business Account (error 131031).' },
  '368': { scope: 'ALL', durationMs: null, reason: 'Meta temporarily blocked this account for policy violations (error 368).' },
  '131042': { scope: 'ALL', durationMs: null, reason: 'Meta reported a business eligibility / payment issue (error 131042).' },
  '131048': { scope: 'MARKETING', durationMs: 24 * 60 * 60 * 1000, reason: 'Meta spam rate limit hit — too many messages were blocked or reported (error 131048).' },
};

/**
 * Called for every Meta send error and every FAILED status webhook. Pauses
 * the org the first time Meta signals an account-level problem, so the
 * remaining queue doesn't keep hammering a locked/flagged account (on
 * 2026-10-17, 47 more sends went out after the account was already locked).
 */
export async function handleMetaErrorCode(organizationId: string, code: string | number | null | undefined) {
  if (code === null || code === undefined) return;
  const rule = ACCOUNT_LEVEL_META_ERRORS[String(code)];
  if (!rule) return;
  try {
    await pauseOrgMessaging(organizationId, { scope: rule.scope, code: `META_${code}`, reason: rule.reason, durationMs: rule.durationMs });
  } catch (err) {
    logger.error({ err, organizationId, code }, 'Failed to pause org after account-level Meta error');
  }
}

// ── Volume: rolling 24h unique-recipient cap ───────────────────────────

const NEW_WABA_RAMP_DAYS = 14;
const NEW_WABA_DAILY_CAP = 250;
// Stay below Meta's tier so a burst never hits the hard limit.
const TIER_HEADROOM = 0.8;

function tierLimit(tier: string | null | undefined): number {
  const match = String(tier || '').toUpperCase().match(/TIER_(\d+)(K)?/);
  if (String(tier || '').toUpperCase().includes('UNLIMITED')) return 100_000;
  if (!match) return 250;
  return Number(match[1]) * (match[2] ? 1000 : 1);
}

/**
 * Unique recipients the org may still start business-initiated (template)
 * conversations with in the rolling 24h window. New numbers ramp up slowly
 * — a fresh number blasting hundreds of cold contacts on day one is the
 * classic spam signature Meta acts on.
 */
export async function getTemplateRecipientCapacity(organizationId: string) {
  const [org, waAccount] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { dailyMarketingLimit: true } }),
    prisma.whatsappAccount.findFirst({
      where: { organizationId, deletedAt: null },
      select: { messagingLimitTier: true, createdAt: true },
    }),
  ]);

  let limit = Math.floor(tierLimit(waAccount?.messagingLimitTier) * TIER_HEADROOM);
  const ageDays = waAccount ? (Date.now() - waAccount.createdAt.getTime()) / 86_400_000 : 0;
  if (ageDays < NEW_WABA_RAMP_DAYS) limit = Math.min(limit, NEW_WABA_DAILY_CAP);
  if (org?.dailyMarketingLimit !== null && org?.dailyMarketingLimit !== undefined) limit = org.dailyMarketingLimit;

  const rows = await prisma.$queryRaw<{ used: bigint | number }[]>`
    SELECT COUNT(DISTINCT "conversationId") AS used FROM "Message"
    WHERE "organizationId" = ${organizationId}::uuid
      AND "direction" = 'OUTBOUND' AND "type" = 'TEMPLATE' AND "status" != 'FAILED'
      AND "createdAt" > now() - interval '24 hours'
  `;
  const used = Number(rows[0]?.used || 0);
  return { limit, used, remaining: Math.max(0, limit - used) };
}

export async function assertTemplateRecipientCapacity(organizationId: string, newRecipients: number) {
  const { limit, used, remaining } = await getTemplateRecipientCapacity(organizationId);
  if (newRecipients > remaining) {
    throw new AppError(
      `Daily sending limit reached: your number can start conversations with ${limit} people per 24 hours (${used} used, ${remaining} left) and this send needs ${newRecipients}. Use batching or send the rest tomorrow — this limit protects your number from being flagged.`,
      429,
      'DAILY_LIMIT_REACHED'
    );
  }
}

// ── Frequency cap per contact ──────────────────────────────────────────

const MAX_MARKETING_PER_DAY = 1;
const MAX_MARKETING_PER_WEEK = 3;

/** Reason string if this conversation already got too much marketing, else null. */
export async function marketingFrequencyBlock(conversationId: string | null): Promise<string | null> {
  if (!conversationId) return null;
  const rows = await prisma.$queryRaw<{ day: bigint | number; week: bigint | number }[]>`
    SELECT
      COUNT(*) FILTER (WHERE "createdAt" > now() - interval '24 hours') AS day,
      COUNT(*) AS week
    FROM "Message"
    WHERE "conversationId" = ${conversationId}::uuid
      AND "direction" = 'OUTBOUND' AND "type" = 'TEMPLATE' AND "status" != 'FAILED'
      AND "content"->>'templateCategory' ILIKE 'marketing'
      AND "createdAt" > now() - interval '7 days'
  `;
  const day = Number(rows[0]?.day || 0);
  const week = Number(rows[0]?.week || 0);
  if (day >= MAX_MARKETING_PER_DAY) return 'This contact already received a marketing message in the last 24 hours.';
  if (week >= MAX_MARKETING_PER_WEEK) return `This contact already received ${week} marketing messages in the last 7 days.`;
  return null;
}

// ── Campaign health ────────────────────────────────────────────────────

// Recipient errors the platform itself sets before ever calling Meta — not
// a signal about list quality, so excluded from the failure rate.
export const PLATFORM_SKIP_CODES = ['INVALID_PHONE_NUMBER', 'FREQUENCY_CAPPED', 'CONTACT_OPTED_OUT', 'INSUFFICIENT_BALANCE'];

const HEALTH_MIN_ATTEMPTS = 25;
const HEALTH_MAX_FAILURE_RATE = 0.2;

/**
 * Auto-pauses a campaign whose Meta failure rate shows the list is bad
 * (undeliverable numbers, ecosystem blocks). The 2026-10-17 campaigns ran
 * at 27% and ~100% failure all the way to the end.
 */
export async function evaluateCampaignHealth(campaignId: string) {
  const rows = await prisma.$queryRaw<{ attempted: bigint | number; failed: bigint | number }[]>`
    SELECT
      COUNT(*) FILTER (WHERE "wamid" IS NOT NULL OR ("status" = 'FAILED' AND COALESCE("errorCode", '') NOT IN (${PLATFORM_SKIP_CODES[0]}, ${PLATFORM_SKIP_CODES[1]}, ${PLATFORM_SKIP_CODES[2]}, ${PLATFORM_SKIP_CODES[3]}))) AS attempted,
      COUNT(*) FILTER (WHERE "status" = 'FAILED' AND COALESCE("errorCode", '') NOT IN (${PLATFORM_SKIP_CODES[0]}, ${PLATFORM_SKIP_CODES[1]}, ${PLATFORM_SKIP_CODES[2]}, ${PLATFORM_SKIP_CODES[3]})) AS failed
    FROM "CampaignRecipient" WHERE "campaignId" = ${campaignId}::uuid
  `;
  const attempted = Number(rows[0]?.attempted || 0);
  const failed = Number(rows[0]?.failed || 0);
  if (attempted < HEALTH_MIN_ATTEMPTS || failed / attempted < HEALTH_MAX_FAILURE_RATE) return false;

  const reason = `HIGH_FAILURE_RATE: ${failed} of ${attempted} messages (${Math.round((failed / attempted) * 100)}%) failed at WhatsApp — the contact list likely has invalid or non-consenting numbers. Clean the list before resuming.`;
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, status: { in: ['PROCESSING', 'SCHEDULED'] } },
    data: { status: 'PAUSED', pausedReason: reason },
  });
  if (count > 0) logger.warn({ campaignId, attempted, failed }, 'Campaign auto-paused for high failure rate');
  return count > 0;
}

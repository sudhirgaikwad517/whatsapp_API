import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { encryptToken, safeDecryptToken } from '../utils/encryption.js';
import { logger } from '../utils/logger.js';
import { developerWebhookQueue } from '../queues/index.js';

export type DeveloperWebhookEvent = 'message.status' | 'message.received' | 'webhook.test';

const DELIVERY_TIMEOUT_MS = 10_000;

// ── SSRF protection ─────────────────────────────────────────────────────
// The webhook URL is customer-controlled and is fetched from our own
// servers, so it must never be allowed to reach internal addresses (cloud
// metadata at 169.254.169.254, Redis/Postgres on the private network, etc).
const blockList = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockList.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockList.addSubnet(addr, prefix, 'ipv6');
}

export function isBlockedAddress(address: string): boolean {
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) — check the embedded IPv4 address.
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return blockList.check(mapped[1], 'ipv4');
  const family = net.isIPv6(address) ? 'ipv6' : 'ipv4';
  return blockList.check(address, family);
}

/** Syntax/scheme check, used when the URL is saved. */
export function validateWebhookUrlFormat(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError('Webhook URL is not a valid URL.', 400, 'INVALID_WEBHOOK_URL');
  }
  const allowHttp = env.NODE_ENV !== 'production';
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new AppError('Webhook URL must use https://.', 400, 'INVALID_WEBHOOK_URL');
  }
  if (url.username || url.password) {
    throw new AppError('Webhook URL must not contain credentials.', 400, 'INVALID_WEBHOOK_URL');
  }
  return url;
}

/**
 * Resolves the host and refuses private/internal targets. Run on save and
 * again on every delivery, since DNS can change after the URL was saved.
 */
export async function assertPublicWebhookTarget(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (env.NODE_ENV !== 'production' && (host === 'localhost' || host === '127.0.0.1')) return;

  const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) {
    throw new AppError(`Webhook host "${host}" could not be resolved.`, 400, 'INVALID_WEBHOOK_URL');
  }
  if (addresses.some((a) => isBlockedAddress(a.address))) {
    throw new AppError('Webhook URL must point to a public internet address.', 400, 'INVALID_WEBHOOK_URL');
  }
}

// ── Signing ─────────────────────────────────────────────────────────────

/**
 * Signature over `${timestamp}.${body}` — including the timestamp lets the
 * receiver reject replays of an old, captured delivery.
 */
export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString('base64url')}`;
}

// ── Settings (dashboard) ────────────────────────────────────────────────

export async function getWebhookSettings(organizationId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { apiWebhookUrl: true, apiWebhookSecret: true },
  });
  return { url: org?.apiWebhookUrl || null, hasSecret: Boolean(org?.apiWebhookSecret) };
}

/**
 * Saves (or clears, with an empty url) the webhook URL. A signing secret is
 * generated the first time and returned only then — like an API key, it's
 * stored encrypted and shown once. Rotate with rotateWebhookSecret.
 */
export async function updateWebhookUrl(organizationId: string, rawUrl: string | null | undefined) {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    await prisma.organization.update({
      where: { id: organizationId },
      data: { apiWebhookUrl: null, apiWebhookSecret: null },
    });
    invalidateWebhookCache(organizationId);
    return { url: null, secret: null };
  }
  if (trimmed.length > 1000) throw new AppError('Webhook URL is too long.', 400, 'INVALID_WEBHOOK_URL');

  const url = validateWebhookUrlFormat(trimmed);
  await assertPublicWebhookTarget(url);

  const existing = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { apiWebhookSecret: true },
  });
  const newSecret = existing?.apiWebhookSecret ? null : generateWebhookSecret();

  await prisma.organization.update({
    where: { id: organizationId },
    data: {
      apiWebhookUrl: url.toString(),
      ...(newSecret ? { apiWebhookSecret: encryptToken(newSecret) } : {}),
    },
  });
  invalidateWebhookCache(organizationId);
  return { url: url.toString(), secret: newSecret };
}

export async function rotateWebhookSecret(organizationId: string) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { apiWebhookUrl: true } });
  if (!org?.apiWebhookUrl) throw new AppError('Set a webhook URL first.', 400, 'WEBHOOK_NOT_CONFIGURED');
  const secret = generateWebhookSecret();
  await prisma.organization.update({ where: { id: organizationId }, data: { apiWebhookSecret: encryptToken(secret) } });
  invalidateWebhookCache(organizationId);
  return { secret };
}

/** Delivers a test event synchronously so the dashboard can show the result. */
export async function sendTestWebhook(organizationId: string) {
  const result = await deliverWebhook(organizationId, 'webhook.test', {
    message: 'This is a test event from Wabtic.',
  }, `test_${crypto.randomUUID()}`);
  if (!result.delivered) {
    throw new AppError(`Test delivery failed: ${result.reason}`, 400, 'WEBHOOK_TEST_FAILED');
  }
  return { statusCode: result.statusCode };
}

// ── Enqueue (called from the Meta webhook worker) ───────────────────────

// Status updates arrive in bursts; caching "does this org even have a
// webhook" avoids a DB read per status event for the (majority of) orgs
// that never configured one.
const webhookConfiguredCache = new Map<string, { configured: boolean; at: number }>();
const CACHE_TTL_MS = 60_000;

function invalidateWebhookCache(organizationId: string) {
  webhookConfiguredCache.delete(organizationId);
}

async function hasWebhookConfigured(organizationId: string): Promise<boolean> {
  const cached = webhookConfiguredCache.get(organizationId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.configured;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { apiWebhookUrl: true } });
  const configured = Boolean(org?.apiWebhookUrl);
  webhookConfiguredCache.set(organizationId, { configured, at: Date.now() });
  return configured;
}

/**
 * Best-effort: never throws, so a Redis hiccup here can't break processing
 * of the underlying Meta webhook.
 */
export async function enqueueDeveloperWebhook(
  organizationId: string,
  event: Exclude<DeveloperWebhookEvent, 'webhook.test'>,
  data: Record<string, unknown>
): Promise<void> {
  try {
    if (!(await hasWebhookConfigured(organizationId))) return;
    const eventId = `evt_${crypto.randomUUID()}`;
    await developerWebhookQueue.add(
      'deliver',
      { organizationId, event, data, eventId, createdAt: new Date().toISOString() },
      { jobId: eventId }
    );
  } catch (err) {
    logger.error({ err, organizationId, event }, 'Failed to enqueue developer webhook event');
  }
}

// ── Delivery (called by the worker) ─────────────────────────────────────

export type DeliveryResult =
  | { delivered: true; statusCode: number }
  | { delivered: false; retryable: boolean; reason: string; statusCode?: number };

export async function deliverWebhook(
  organizationId: string,
  event: DeveloperWebhookEvent,
  data: Record<string, unknown>,
  eventId: string,
  createdAt: string = new Date().toISOString()
): Promise<DeliveryResult> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { apiWebhookUrl: true, apiWebhookSecret: true },
  });
  if (!org?.apiWebhookUrl) return { delivered: false, retryable: false, reason: 'No webhook URL configured.' };
  const secret = safeDecryptToken(org.apiWebhookSecret);
  if (!secret) return { delivered: false, retryable: false, reason: 'Webhook signing secret is missing.' };

  let url: URL;
  try {
    url = validateWebhookUrlFormat(org.apiWebhookUrl);
    await assertPublicWebhookTarget(url);
  } catch (err: any) {
    return { delivered: false, retryable: false, reason: err.message };
  }

  const body = JSON.stringify({ id: eventId, event, createdAt, data });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWebhookPayload(secret, timestamp, body);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Wabtic-Webhooks/1.0',
        'X-Wabtic-Event': event,
        'X-Wabtic-Event-Id': eventId,
        'X-Wabtic-Timestamp': String(timestamp),
        'X-Wabtic-Signature': `sha256=${signature}`,
      },
      body,
      // A redirect could point at an internal address the check above never
      // saw — treat it as a failed delivery instead of following it.
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) return { delivered: true, statusCode: res.status };
    // 4xx (other than 408/429) means the receiver rejected it — retrying the
    // same payload won't help.
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    return { delivered: false, retryable, reason: `Receiver responded with HTTP ${res.status}.`, statusCode: res.status };
  } catch (err: any) {
    const reason = err?.name === 'TimeoutError' ? 'Timed out after 10s.' : err?.message || 'Network error.';
    return { delivered: false, retryable: true, reason };
  }
}

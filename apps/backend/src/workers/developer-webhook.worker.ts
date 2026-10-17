import { Worker, Job, UnrecoverableError } from 'bullmq';
import { createRedisConnection } from '../config/redis.js';
import { prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { deliverWebhook, type DeveloperWebhookEvent } from '../services/developer-webhook.service.js';

interface DeveloperWebhookJobData {
  organizationId: string;
  event: DeveloperWebhookEvent;
  data: Record<string, unknown>;
  eventId: string;
  createdAt: string;
}

/**
 * Delivers Developer API webhook events to each org's own endpoint. A
 * retryable failure (5xx, 429, timeout, network) is rethrown so BullMQ's
 * exponential backoff retries it; a permanent one (4xx, bad URL) stops
 * immediately via UnrecoverableError.
 */
export const developerWebhookWorker = new Worker(
  'developer-webhooks',
  async (job: Job) => {
    const { organizationId, event, data, eventId, createdAt } = job.data as DeveloperWebhookJobData;
    const result = await deliverWebhook(organizationId, event, data, eventId, createdAt);
    if (result.delivered) return;

    logger.warn({ organizationId, event, eventId, attempt: job.attemptsMade + 1, reason: result.reason }, 'Developer webhook delivery failed');
    if (!result.retryable) throw new UnrecoverableError(result.reason);
    throw new Error(result.reason);
  },
  { connection: createRedisConnection(), concurrency: 20 }
);

developerWebhookWorker.on('failed', (job, err) => {
  if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
    logger.error({ jobId: job.id, err: err.message }, 'Developer webhook permanently failed after all retries');
  }
});

// Idempotency keys are only honoured for 24h (see public-api.service.ts) —
// sweep older ones hourly so the table doesn't grow forever. Piggybacks on
// this worker's process rather than adding another repeatable queue.
setInterval(() => {
  prisma.apiIdempotencyKey
    .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } } })
    .catch((err) => logger.error({ err }, 'Failed to sweep expired idempotency keys'));
}, 60 * 60 * 1000).unref();

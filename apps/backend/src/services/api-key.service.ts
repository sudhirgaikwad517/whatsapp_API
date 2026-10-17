import crypto from 'crypto';
import { prisma } from '../config/database.js';
import { AppError } from '../middlewares/error-handler.middleware.js';

// Recognisable prefix so a leaked key is easy to spot in logs/repos (and by
// secret scanners), plus enough randomness that hashing with a plain SHA-256
// is safe — unlike a password, a 32-byte random key can't be brute-forced, so
// a slow hash like bcrypt would only add latency to every API call.
const KEY_PREFIX = 'wbt_live_';
const MAX_ACTIVE_KEYS_PER_ORG = 10;

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export function looksLikeApiKey(value: string | undefined): value is string {
  return !!value && value.startsWith(KEY_PREFIX);
}

const publicKeyFields = {
  id: true,
  name: true,
  keyPrefix: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

export async function listApiKeys(organizationId: string) {
  return prisma.apiKey.findMany({
    where: { organizationId },
    select: publicKeyFields,
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Returns the raw key exactly once — only its hash is persisted, so there is
 * no way to show it again later; the dashboard tells the user to copy it now.
 */
export async function createApiKey(organizationId: string, name: string, createdByUserId?: string) {
  const trimmedName = (name || '').trim();
  if (!trimmedName) throw new AppError('API key name is required.', 400, 'NAME_REQUIRED');
  if (trimmedName.length > 100) throw new AppError('API key name must be 100 characters or fewer.', 400, 'NAME_TOO_LONG');

  const activeCount = await prisma.apiKey.count({ where: { organizationId, revokedAt: null } });
  if (activeCount >= MAX_ACTIVE_KEYS_PER_ORG) {
    throw new AppError(
      `You can have at most ${MAX_ACTIVE_KEYS_PER_ORG} active API keys. Revoke an unused key first.`,
      400,
      'API_KEY_LIMIT_REACHED'
    );
  }

  const rawKey = `${KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const apiKey = await prisma.apiKey.create({
    data: {
      organizationId,
      name: trimmedName,
      keyPrefix: rawKey.slice(0, KEY_PREFIX.length + 6),
      keyHash: hashApiKey(rawKey),
      createdByUserId,
    },
    select: publicKeyFields,
  });

  return { ...apiKey, key: rawKey };
}

export async function revokeApiKey(organizationId: string, apiKeyId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(apiKeyId)) throw new AppError('API key not found or already revoked.', 404, 'API_KEY_NOT_FOUND');
  const result = await prisma.apiKey.updateMany({
    where: { id: apiKeyId, organizationId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (result.count === 0) throw new AppError('API key not found or already revoked.', 404, 'API_KEY_NOT_FOUND');
}

/**
 * Resolves a raw key to its (active) ApiKey row, or null. lastUsedAt is only
 * bumped when it's more than a minute stale so a busy integration doesn't
 * turn every send into an extra write.
 */
export async function resolveApiKey(rawKey: string) {
  const apiKey = await prisma.apiKey.findUnique({
    where: { keyHash: hashApiKey(rawKey) },
    select: { id: true, organizationId: true, revokedAt: true, lastUsedAt: true },
  });
  if (!apiKey || apiKey.revokedAt) return null;

  if (!apiKey.lastUsedAt || Date.now() - apiKey.lastUsedAt.getTime() > 60_000) {
    void prisma.apiKey.update({ where: { id: apiKey.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
  }

  return { id: apiKey.id, organizationId: apiKey.organizationId };
}

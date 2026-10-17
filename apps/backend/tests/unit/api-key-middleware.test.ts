import { describe, it, expect, vi, beforeEach } from 'vitest';

const resolveApiKey = vi.fn();
const checkPlanNotExpired = vi.fn();

vi.mock('../../src/services/api-key.service.js', async () => {
  const actual = await vi.importActual<any>('../../src/services/api-key.service.js');
  return { ...actual, resolveApiKey };
});
vi.mock('../../src/middlewares/plan-limits.middleware.js', () => ({ checkPlanNotExpired }));
vi.mock('../../src/config/database.js', () => ({ prisma: {} }));
vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { apiKeyAuth } = await import('../../src/middlewares/api-key.middleware.js');
const { hashApiKey, looksLikeApiKey } = await import('../../src/services/api-key.service.js');
const { sendMessageSchema } = await import('../../src/validators/public-api.schema.js');

function buildReq(headers: Record<string, string>) {
  return { headers } as any;
}

async function run(headers: Record<string, string>) {
  const req = buildReq(headers);
  const next = vi.fn();
  await apiKeyAuth(req, {} as any, next);
  return { req, next };
}

describe('apiKeyAuth middleware', () => {
  beforeEach(() => {
    resolveApiKey.mockReset();
    checkPlanNotExpired.mockReset();
  });

  it('rejects a request with no key', async () => {
    const { next } = await run({});
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401, code: 'API_KEY_REQUIRED' });
  });

  it('rejects a dashboard JWT sent as a bearer token without hitting the DB', async () => {
    const { next } = await run({ authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.x.y' });
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401, code: 'INVALID_API_KEY' });
    expect(resolveApiKey).not.toHaveBeenCalled();
  });

  it('rejects an unknown or revoked key', async () => {
    resolveApiKey.mockResolvedValue(null);
    const { next } = await run({ authorization: 'Bearer wbt_live_doesnotexist' });
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401, code: 'INVALID_API_KEY' });
  });

  it('attaches the org for a valid key via Authorization header', async () => {
    resolveApiKey.mockResolvedValue({ id: 'key-1', organizationId: 'org-1' });
    const { req, next } = await run({ authorization: 'Bearer wbt_live_valid' });
    expect(next).toHaveBeenCalledWith();
    expect(req.apiKey).toEqual({ id: 'key-1', organizationId: 'org-1' });
    expect(checkPlanNotExpired).toHaveBeenCalledWith('org-1');
  });

  it('accepts the X-API-Key header too', async () => {
    resolveApiKey.mockResolvedValue({ id: 'key-1', organizationId: 'org-1' });
    const { next } = await run({ 'x-api-key': 'wbt_live_valid' });
    expect(next).toHaveBeenCalledWith();
  });

  it('blocks a suspended / expired org', async () => {
    resolveApiKey.mockResolvedValue({ id: 'key-1', organizationId: 'org-1' });
    checkPlanNotExpired.mockRejectedValue(Object.assign(new Error('suspended'), { statusCode: 403, code: 'ORG_SUSPENDED' }));
    const { next } = await run({ authorization: 'Bearer wbt_live_valid' });
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403, code: 'ORG_SUSPENDED' });
  });
});

describe('api key helpers', () => {
  it('hashes deterministically to a 64-char hex digest', () => {
    expect(hashApiKey('wbt_live_abc')).toBe(hashApiKey('wbt_live_abc'));
    expect(hashApiKey('wbt_live_abc')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('only treats wbt_live_ prefixed values as API keys', () => {
    expect(looksLikeApiKey('wbt_live_x')).toBe(true);
    expect(looksLikeApiKey('eyJhbGci')).toBe(false);
    expect(looksLikeApiKey(undefined)).toBe(false);
  });
});

describe('sendMessageSchema', () => {
  const parse = (body: any) => sendMessageSchema.safeParse({ body, params: {}, query: {} });

  it('accepts a text message', () => {
    expect(parse({ type: 'text', to: '919876543210', text: 'Hello' }).success).toBe(true);
  });

  it('accepts a template message without language', () => {
    expect(parse({ type: 'template', to: '+91 98765 43210', template: { name: 'order_update' } }).success).toBe(true);
  });

  it('rejects a media message with no url', () => {
    expect(parse({ type: 'image', to: '919876543210', media: {} }).success).toBe(false);
  });

  it('rejects an unknown type', () => {
    expect(parse({ type: 'sticker', to: '919876543210' }).success).toBe(false);
  });
});

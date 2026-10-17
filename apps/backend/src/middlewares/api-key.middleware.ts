import { Request, Response, NextFunction } from 'express';
import { AppError } from './error-handler.middleware.js';
import { checkPlanNotExpired } from './plan-limits.middleware.js';
import { resolveApiKey, looksLikeApiKey } from '../services/api-key.service.js';

export interface ApiKeyRequest extends Request {
  apiKey?: { id: string; organizationId: string };
}

/**
 * Authenticates Developer API calls (/api/v1/public) by API key instead of a
 * dashboard JWT. Accepts either `Authorization: Bearer wbt_live_...` or
 * `X-API-Key: wbt_live_...`. Suspension and plan expiry are re-checked on
 * every call (same as tenantContext does for dashboard sessions), so they
 * take effect immediately for API integrations too.
 */
export async function apiKeyAuth(req: ApiKeyRequest, _res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
  const headerKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : undefined;
  const rawKey = bearer || headerKey;

  if (!rawKey) {
    return next(new AppError('API key is required. Send it as "Authorization: Bearer <key>".', 401, 'API_KEY_REQUIRED'));
  }
  if (!looksLikeApiKey(rawKey)) {
    return next(new AppError('Invalid API key.', 401, 'INVALID_API_KEY'));
  }

  try {
    const apiKey = await resolveApiKey(rawKey);
    if (!apiKey) {
      return next(new AppError('Invalid or revoked API key.', 401, 'INVALID_API_KEY'));
    }
    await checkPlanNotExpired(apiKey.organizationId);
    req.apiKey = apiKey;
    next();
  } catch (err) {
    next(err);
  }
}

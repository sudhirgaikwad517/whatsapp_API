import { Router, Response, NextFunction } from 'express';
import * as ApiKeyService from '../services/api-key.service.js';
import * as DeveloperWebhookService from '../services/developer-webhook.service.js';
import { authenticate, authorize, type AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { tenantContext } from '../middlewares/tenant.middleware.js';
import { requirePageAccess } from '../middlewares/page-access.middleware.js';
import { UserRole } from '@prowexa/shared-types';

const router = Router();

// An API key can send messages (and spend wallet balance) as the whole org,
// so only the org owner may create or revoke them.
router.use(authenticate);
router.use(tenantContext);
router.use(requirePageAccess('settings'));
router.use(authorize(UserRole.BUSINESS_OWNER));

/**
 * @route   GET /api/v1/api-keys
 * @desc    List this org's Developer API keys (never returns the raw key)
 * @access  Bearer (Business Owner only)
 */
router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await ApiKeyService.listApiKeys(req.user!.organizationId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * @route   POST /api/v1/api-keys
 * @desc    Create a new API key — the raw key is returned only in this response
 * @access  Bearer (Business Owner only)
 */
router.post('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await ApiKeyService.createApiKey(req.user!.organizationId, req.body?.name, req.user!.userId);
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * @route   GET /api/v1/api-keys/webhook
 * @desc    Current Developer API webhook URL (the secret is never returned)
 * @access  Bearer (Business Owner only)
 */
router.get('/webhook', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await DeveloperWebhookService.getWebhookSettings(req.user!.organizationId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * @route   PUT /api/v1/api-keys/webhook
 * @desc    Set or clear (empty url) the webhook URL; returns the signing secret the first time only
 * @access  Bearer (Business Owner only)
 */
router.put('/webhook', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await DeveloperWebhookService.updateWebhookUrl(req.user!.organizationId, req.body?.url);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * @route   POST /api/v1/api-keys/webhook/rotate-secret
 * @desc    Generate a new webhook signing secret (the old one stops being used immediately)
 * @access  Bearer (Business Owner only)
 */
router.post('/webhook/rotate-secret', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await DeveloperWebhookService.rotateWebhookSecret(req.user!.organizationId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * @route   POST /api/v1/api-keys/webhook/test
 * @desc    Send a signed webhook.test event to the configured URL right now
 * @access  Bearer (Business Owner only)
 */
router.post('/webhook/test', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await DeveloperWebhookService.sendTestWebhook(req.user!.organizationId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

/**
 * @route   DELETE /api/v1/api-keys/:id
 * @desc    Revoke an API key (takes effect immediately)
 * @access  Bearer (Business Owner only)
 */
router.delete('/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    await ApiKeyService.revokeApiKey(req.user!.organizationId, req.params.id);
    res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
});

export default router;

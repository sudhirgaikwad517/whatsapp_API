import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as PublicApiController from '../controllers/public-api.controller.js';
import { apiKeyAuth, type ApiKeyRequest } from '../middlewares/api-key.middleware.js';
import { validate } from '../middlewares/validate.middleware.js';
import { sendMessageSchema } from '../validators/public-api.schema.js';

const router = Router();

router.use(apiKeyAuth);

// Per-key budget on top of the global /api limiter — keeps one runaway
// integration loop from burning through the org's wallet / Meta tier before
// anyone notices. Runs after apiKeyAuth so it can key by the resolved key id.
router.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req as ApiKeyRequest).apiKey!.id,
    message: { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests for this API key, please slow down.' } },
  })
);

/**
 * @route   POST /api/v1/public/messages
 * @desc    Send a text, template or media WhatsApp message to a phone number
 * @access  API key
 */
router.post('/messages', validate(sendMessageSchema), PublicApiController.sendMessage);

/**
 * @route   GET /api/v1/public/messages/:id
 * @desc    Get a sent message's delivery status (SENT, DELIVERED, READ, FAILED)
 * @access  API key
 */
router.get('/messages/:id', PublicApiController.getMessage);

/**
 * @route   GET /api/v1/public/templates
 * @desc    List APPROVED templates that can be sent via the API
 * @access  API key
 */
router.get('/templates', PublicApiController.listTemplates);

/**
 * @route   GET /api/v1/public/balance
 * @desc    Current spendable wallet balance (what template sends can use)
 * @access  API key
 */
router.get('/balance', PublicApiController.getBalance);

export default router;

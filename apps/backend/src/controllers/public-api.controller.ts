import { Response, NextFunction } from 'express';
import * as PublicApiService from '../services/public-api.service.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import type { ApiKeyRequest } from '../middlewares/api-key.middleware.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function sendMessage(req: ApiKeyRequest, res: Response, next: NextFunction) {
  try {
    const idempotencyKey = req.header('Idempotency-Key') || undefined;
    const { replayed, data } = await PublicApiService.sendMessageIdempotent(req.apiKey!.organizationId, req.body, idempotencyKey);
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(replayed ? 200 : 201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getMessage(req: ApiKeyRequest, res: Response, next: NextFunction) {
  try {
    // Message.id is a Postgres uuid column — a malformed id would otherwise
    // surface as a Prisma cast error (generic 500) instead of a clean 404.
    if (!UUID_RE.test(req.params.id)) throw new AppError('Message not found.', 404, 'MESSAGE_NOT_FOUND');
    const data = await PublicApiService.getMessage(req.apiKey!.organizationId, req.params.id);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function listTemplates(req: ApiKeyRequest, res: Response, next: NextFunction) {
  try {
    const data = await PublicApiService.listApprovedTemplates(req.apiKey!.organizationId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getBalance(req: ApiKeyRequest, res: Response, next: NextFunction) {
  try {
    const data = await PublicApiService.getBalance(req.apiKey!.organizationId);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

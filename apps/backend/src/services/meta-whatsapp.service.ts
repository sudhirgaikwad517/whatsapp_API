import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import { encryptToken, decryptToken } from '../utils/encryption.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { logger } from '../utils/logger.js';
import { assertMarketingContentAllowed, handleMetaErrorCode } from './messaging-safety.service.js';

/**
 * Classifies a Meta send failure as worth retrying (transient — rate limits,
 * server errors, network blips) vs. permanent (bad request — invalid
 * template/number/business restriction, auth failure). Workers use this to
 * decide whether to rethrow (letting BullMQ's configured backoff retry) or
 * mark the item failed immediately.
 */
export function isRetryableMetaError(err: any): boolean {
  const statusCode = err instanceof AppError ? err.statusCode : undefined;
  if (statusCode === undefined) return true; // network/unknown errors — worth retrying
  if (statusCode === 429) return true; // rate limited
  return statusCode >= 500;
}

export interface ConnectWhatsAppInput {
  wabaId: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  accessToken: string;
}

/**
 * Save / Update WhatsApp Account credentials for a tenant.
 * Encrypts Meta Permanent System User Access Token before database write.
 */
export async function connectWhatsAppAccount(organizationId: string, input: ConnectWhatsAppInput) {
  // Find existing account for organization
  let waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
  });

  const encryptedAccessToken = input.accessToken?.trim()
    ? encryptToken(input.accessToken.trim())
    : waAccount?.encryptedAccessToken;

  if (!encryptedAccessToken) {
    throw new AppError('Meta Access Token is required for initial setup.', 400, 'TOKEN_REQUIRED');
  }

  if (waAccount) {
    waAccount = await prisma.whatsappAccount.update({
      where: { id: waAccount.id },
      data: {
        wabaId: input.wabaId,
        phoneNumberId: input.phoneNumberId,
        displayPhoneNumber: input.displayPhoneNumber,
        encryptedAccessToken,
        status: 'CONNECTED',
      },
    });
  } else {
    waAccount = await prisma.whatsappAccount.create({
      data: {
        organizationId,
        wabaId: input.wabaId,
        phoneNumberId: input.phoneNumberId,
        displayPhoneNumber: input.displayPhoneNumber,
        encryptedAccessToken,
        webhookVerifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
        status: 'CONNECTED',
      },
    });
  }

  logger.info({ organizationId, phoneNumberId: input.phoneNumberId }, 'WhatsApp Account connected successfully.');
  return {
    id: waAccount.id,
    wabaId: waAccount.wabaId,
    phoneNumberId: waAccount.phoneNumberId,
    displayPhoneNumber: waAccount.displayPhoneNumber,
    status: waAccount.status,
  };
}

/**
 * Fetch Meta Message Templates via Official Meta Graph API
 */
export async function syncMetaTemplates(organizationId: string) {
  const waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
  });

  if (!waAccount) {
    throw new AppError('No WhatsApp account connected for this organization.', 404, 'NO_WHATSAPP_ACCOUNT');
  }

  const decryptedToken = decryptToken(waAccount.encryptedAccessToken);
  let url: string | undefined = `${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${waAccount.wabaId}/message_templates?limit=100`;

  // Meta paginates this endpoint (default page size well under what most
  // real orgs accumulate over time). Reading only the first page and then
  // deleting every local template whose name wasn't on it used to purge
  // still-live, still-APPROVED templates the moment an org had enough of
  // them to span more than one page — a real data-loss bug, not just a
  // display gap, since createCampaign looks templates up locally.
  const allTemplates: any[] = [];
  while (url) {
    const response: Response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${env.META_SYSTEM_USER_TOKEN || decryptedToken}`,
      },
    });

    if (!response.ok) {
      const errBody = await response.json();
      logger.error({ errBody }, 'Failed to fetch templates from Meta Graph API');
      throw new AppError('Failed to fetch templates from Meta API.', 502, 'META_API_ERROR');
    }

    const page = (await response.json()) as { data: Array<any>; paging?: { next?: string } };
    allTemplates.push(...page.data);
    url = page.paging?.next;
  }

  const fetchedMetaNames = allTemplates.map((t) => t.name);

  // Purge ALL templates in DB for this organization that no longer exist in Meta live account
  await prisma.template.deleteMany({
    where: {
      organizationId,
      name: { notIn: fetchedMetaNames.length ? fetchedMetaNames : ['__NONE__'] },
    },
  });

  // Upsert templates into database
  const syncedTemplates = [];
  for (const tpl of allTemplates) {
    const template = await prisma.template.upsert({
      where: {
        whatsappAccountId_name_language: {
          whatsappAccountId: waAccount.id,
          name: tpl.name,
          language: tpl.language,
        },
      },
      update: {
        metaTemplateId: tpl.id,
        category: tpl.category,
        status: tpl.status,
        components: tpl.components,
      },
      create: {
        organizationId,
        whatsappAccountId: waAccount.id,
        metaTemplateId: tpl.id,
        name: tpl.name,
        language: tpl.language,
        category: tpl.category,
        status: tpl.status,
        components: tpl.components,
      },
    });
    syncedTemplates.push(template);
  }

  return { syncedCount: syncedTemplates.length, templates: syncedTemplates };
}

/**
 * Send outbound text or template message via Official Meta Graph API
 */
export async function sendMetaOutboundMessage(
  organizationId: string,
  toPhoneNumber: string,
  messagePayload: {
    type: 'text' | 'template' | 'image' | 'document' | 'audio' | 'video' | 'interactive';
    text?: string;
    template?: any;
    mediaUrl?: string;
    filename?: string;
    caption?: string;
    interactive?: any;
  }
) {
  // Suspension used to only block dashboard requests (tenantContext) — the
  // campaign worker, AI/flow auto-replies and the Developer API could still
  // send for a suspended org. Every outbound message goes through here.
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { isSuspended: true } });
  if (org?.isSuspended) {
    throw new AppError('This organization is suspended. Messaging is disabled.', 403, 'ORG_SUSPENDED');
  }

  const waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
  });

  if (!waAccount) {
    throw new AppError('No active WhatsApp account connected for this organization.', 404, 'NO_WHATSAPP_ACCOUNT');
  }

  const decryptedToken = decryptToken(waAccount.encryptedAccessToken);
  const url = `${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${waAccount.phoneNumberId}/messages`;

  const digitsOnly = toPhoneNumber.replace(/\D/g, '');
  const cleanToPhone = digitsOnly.length === 10 ? `91${digitsOnly}` : digitsOnly;

  const body: Record<string, any> = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: cleanToPhone,
    type: messagePayload.type,
  };

  if (messagePayload.type === 'text' && messagePayload.text) {
    body.text = { preview_url: false, body: messagePayload.text };
  } else if (messagePayload.type === 'template' && messagePayload.template) {
    body.template = messagePayload.template;
  } else if (['image', 'video', 'audio', 'document'].includes(messagePayload.type) && messagePayload.mediaUrl) {
    body[messagePayload.type] = {
      link: messagePayload.mediaUrl,
      ...(messagePayload.caption ? { caption: messagePayload.caption } : {}),
      ...(messagePayload.type === 'document' && messagePayload.filename ? { filename: messagePayload.filename } : {}),
    };
  } else if (messagePayload.type === 'interactive' && messagePayload.interactive) {
    body.interactive = messagePayload.interactive;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.META_SYSTEM_USER_TOKEN || decryptedToken}`,
    },
    body: JSON.stringify(body),
  });

  const resData = (await response.json()) as Record<string, any>;

  if (!response.ok) {
    logger.error({ resData, toPhoneNumber }, 'Meta Graph API message dispatch error');
    const metaErrorCode = resData.error?.code;
    // An account-level error (locked, policy block, spam limit) pauses the
    // org right here — this is the one function every sender goes through.
    await handleMetaErrorCode(organizationId, metaErrorCode);
    const error = new AppError(
      resData.error?.message || 'Failed to send message via WhatsApp Meta API.',
      response.status,
      'META_MESSAGE_FAILED'
    );
    (error as AppError & { metaErrorCode?: string }).metaErrorCode = metaErrorCode !== undefined ? String(metaErrorCode) : undefined;
    throw error;
  }

  const wamid = resData.messages?.[0]?.id;
  return { wamid, rawResponse: resData };
}

export async function getTemplates(organizationId: string) {
  return prisma.template.findMany({
    where: { organizationId },
    orderBy: { updatedAt: 'desc' },
  });
}

/**
 * Meta Embedded Signup Flow handler:
 * Exchanges temporary OAuth code or session token for Permanent System User Access Token,
 * retrieves WABA ID & Phone Number ID from Meta Graph API, encrypts token, and saves connection.
 */
export async function processEmbeddedSignup(
  organizationId: string,
  input: { code?: string; wabaId: string; phoneNumberId: string; displayPhoneNumber: string; accessToken: string }
) {
  // Encrypt access token before storing
  const encryptedAccessToken = encryptToken(input.accessToken);

  const account = await prisma.whatsappAccount.upsert({
    where: { phoneNumberId: input.phoneNumberId },
    update: {
      wabaId: input.wabaId,
      displayPhoneNumber: input.displayPhoneNumber,
      encryptedAccessToken,
      status: 'CONNECTED',
    },
    create: {
      organizationId,
      wabaId: input.wabaId,
      phoneNumberId: input.phoneNumberId,
      displayPhoneNumber: input.displayPhoneNumber,
      encryptedAccessToken,
      webhookVerifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
      status: 'CONNECTED',
    },
  });

  // Automatically trigger Meta template sync upon onboarding
  try {
    await syncMetaTemplates(organizationId);
  } catch (err) {
    logger.warn({ err }, 'Initial template sync failed during embedded signup.');
  }

  return account;
}

export interface CreateTemplateInput {
  name: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  language?: string;
  bodyText: string;
  sampleBodyValues?: string[];
  footerText?: string;
  headerType?: 'NONE' | 'TEXT' | 'IMAGE';
  headerText?: string;
  headerSampleValue?: string;
  // Required by Meta for an IMAGE-format header — a handle from
  // uploadTemplateHeaderSample(), NOT the campaign media ID.
  headerSampleHandle?: string;
  buttons?: Array<{
    type: 'QUICK_REPLY' | 'PHONE_NUMBER' | 'URL';
    text: string;
    phoneNumber?: string;
    url?: string;
  }>;
}

/**
 * Meta rejects a template with a bare "Invalid parameter" error if a mix of
 * Quick Reply and Call-to-Action (PHONE_NUMBER/URL) buttons isn't ordered
 * with Quick Replies first — the builder UI lets an admin add them in
 * whatever order they click "+Reply"/"+Call"/"+URL", so this reorders
 * (stable sort, preserves relative order within each group) rather than
 * relying on them knowing that rule.
 */
function buildMetaButtonsComponent(buttons: NonNullable<CreateTemplateInput['buttons']>) {
  const ordered = [...buttons].sort((a, b) => {
    const rank = (t: string) => (t === 'QUICK_REPLY' ? 0 : 1);
    return rank(a.type) - rank(b.type);
  });
  return {
    type: 'BUTTONS',
    buttons: ordered.map((b) => {
      if (b.type === 'PHONE_NUMBER') return { type: 'PHONE_NUMBER', text: b.text, phone_number: b.phoneNumber };
      if (b.type === 'URL') return { type: 'URL', text: b.text, url: b.url };
      return { type: 'QUICK_REPLY', text: b.text };
    }),
  };
}

/** Meta's error responses often carry a much more specific error_user_msg
 * (or error_user_title) than the generic top-level message ("Invalid
 * parameter") — surface whichever is most specific instead of just the
 * generic one, so a failed submission actually says what's wrong. */
function extractMetaErrorMessage(responseData: any, fallback: string): string {
  const err = responseData?.error;
  return err?.error_user_msg || err?.message || fallback;
}

export async function createMetaTemplate(organizationId: string, input: CreateTemplateInput) {
  const waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
  });

  if (!waAccount) {
    throw new AppError('No WhatsApp account connected. Connect Meta WhatsApp account first in Settings.', 404, 'NO_WHATSAPP_ACCOUNT');
  }

  const cleanName = input.name.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
  if (!cleanName) {
    throw new AppError('Template name is required.', 400, 'INVALID_NAME');
  }
  if (!input.bodyText?.trim()) {
    throw new AppError('Template body text is required.', 400, 'INVALID_BODY');
  }

  const components: any[] = [];

  // Header component
  if (input.headerType === 'TEXT' && input.headerText?.trim()) {
    const headerComp: any = {
      type: 'HEADER',
      format: 'TEXT',
      text: input.headerText.trim(),
    };
    if (input.headerText.includes('{{1}}') && input.headerSampleValue?.trim()) {
      headerComp.example = {
        header_text: [input.headerSampleValue.trim()],
      };
    }
    components.push(headerComp);
  } else if (input.headerType === 'IMAGE') {
    // Meta requires an actual sample image handle to review an IMAGE-header
    // template — without it the create call fails with a generic "invalid
    // parameter" error no matter how correct everything else is.
    if (!input.headerSampleHandle) {
      throw new AppError(
        'Meta requires a sample header image to review this template. Please upload one before submitting.',
        400,
        'MISSING_HEADER_SAMPLE'
      );
    }
    components.push({
      type: 'HEADER',
      format: 'IMAGE',
      example: { header_handle: [input.headerSampleHandle] },
    });
  }

  // Body component
  const bodyComp: any = {
    type: 'BODY',
    text: input.bodyText.trim(),
  };

  // Extract variables like {{1}}, {{2}} for Meta required sample values
  const matches = input.bodyText.match(/\{\{(\d+)\}\}/g);
  if (matches && matches.length > 0) {
    const sampleValues = (input.sampleBodyValues && input.sampleBodyValues.length > 0)
      ? input.sampleBodyValues
      : matches.map((_, idx) => `Sample${idx + 1}`);

    bodyComp.example = {
      body_text: [sampleValues],
    };
  }
  components.push(bodyComp);

  // Footer component
  if (input.footerText?.trim()) {
    components.push({
      type: 'FOOTER',
      text: input.footerText.trim(),
    });
  }

  // Buttons component
  if (input.buttons && input.buttons.length > 0) {
    components.push(buildMetaButtonsComponent(input.buttons));
  }

  const payload = {
    name: cleanName,
    category: input.category || 'MARKETING',
    language: input.language || 'en_US',
    components,
  };

  // Block high-risk marketing content before it's ever submitted — Meta
  // approving a template does not mean sending it is safe for the WABA.
  await assertMarketingContentAllowed(organizationId, { name: cleanName, category: payload.category, components });

  const decryptedToken = decryptToken(waAccount.encryptedAccessToken);
  const url = `${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${waAccount.wabaId}/message_templates`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.META_SYSTEM_USER_TOKEN || decryptedToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const responseData = (await response.json()) as any;

  if (!response.ok) {
    logger.error({ responseData }, 'Failed to submit template to Meta Graph API');
    throw new AppError(
      extractMetaErrorMessage(responseData, 'Meta API rejected template creation request.'),
      response.status || 400,
      'META_TEMPLATE_CREATE_ERROR'
    );
  }

  const template = await prisma.template.create({
    data: {
      organizationId,
      whatsappAccountId: waAccount.id,
      metaTemplateId: responseData.id || `tpl_${Date.now()}`,
      name: cleanName,
      category: payload.category,
      language: payload.language,
      status: responseData.status || 'PENDING',
      components,
    },
  });

  return template;
}

/**
 * Uploads a sample image for an IMAGE-header template submission via Meta's
 * Resumable Upload API. This is a DIFFERENT upload mechanism from
 * uploadMediaToMeta (which hits /{phone_number_id}/media for sending actual
 * messages/campaigns) — template creation/review specifically requires a
 * "header_handle" produced this way; Meta rejects an IMAGE-header template
 * with INVALID_PARAMETER if example.header_handle is missing, no matter how
 * correct the rest of the payload is.
 */
export async function uploadTemplateHeaderSample(organizationId: string, file: Express.Multer.File): Promise<{ handle: string }> {
  const waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
  });
  if (!waAccount) {
    throw new AppError('No WhatsApp account connected. Connect Meta WhatsApp account first in Settings.', 404, 'NO_WHATSAPP_ACCOUNT');
  }
  if (!env.META_APP_ID) {
    throw new AppError('META_APP_ID is not configured on the server — cannot upload a template header sample to Meta.', 500, 'SERVER_MISCONFIGURATION');
  }

  const decryptedToken = decryptToken(waAccount.encryptedAccessToken);
  const accessToken = env.META_SYSTEM_USER_TOKEN || decryptedToken;

  // Step 1: start an upload session.
  const sessionUrl = `${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${env.META_APP_ID}/uploads?file_length=${file.size}&file_type=${encodeURIComponent(file.mimetype)}&access_token=${encodeURIComponent(accessToken)}`;
  const sessionRes = await fetch(sessionUrl, { method: 'POST' });
  const sessionData = (await sessionRes.json()) as any;
  if (!sessionRes.ok || !sessionData?.id) {
    logger.error({ sessionData }, 'Failed to start Meta resumable upload session for template header sample.');
    throw new AppError(
      sessionData?.error?.message || 'Meta API rejected the upload session request.',
      sessionRes.status || 400,
      'META_UPLOAD_SESSION_ERROR'
    );
  }

  // Step 2: push the file bytes to that session, get back the sample handle.
  const uploadRes = await fetch(`${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${sessionData.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
    },
    body: file.buffer,
  });
  const uploadData = (await uploadRes.json()) as any;
  if (!uploadRes.ok || !uploadData?.h) {
    logger.error({ uploadData }, 'Failed to upload template header sample bytes to Meta.');
    throw new AppError(
      uploadData?.error?.message || 'Meta API rejected the template header sample upload.',
      uploadRes.status || 400,
      'META_UPLOAD_ERROR'
    );
  }

  return { handle: uploadData.h };
}

export async function uploadMediaToMeta(organizationId: string, file: Express.Multer.File) {
  const waAccount = await prisma.whatsappAccount.findFirst({
    where: { organizationId, deletedAt: null },
  });

  if (!waAccount) {
    throw new AppError('No WhatsApp account connected.', 404, 'NO_WHATSAPP_ACCOUNT');
  }

  const decryptedToken = decryptToken(waAccount.encryptedAccessToken);
  const url = `${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${waAccount.phoneNumberId}/media`;

  const formData = new FormData();
  formData.append('messaging_product', 'whatsapp');
  formData.append('type', file.mimetype);
  
  const blob = new Blob([file.buffer], { type: file.mimetype });
  formData.append('file', blob, file.originalname);

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.META_SYSTEM_USER_TOKEN || decryptedToken}`,
      // Do NOT set Content-Type header manually when using native FormData with fetch.
      // fetch will automatically set it to multipart/form-data with the correct boundary.
    },
    body: formData,
  });

  const responseData = (await response.json()) as any;

  if (!response.ok) {
    logger.error({ responseData }, 'Failed to upload media to Meta');
    throw new AppError(
      responseData?.error?.message || 'Meta API rejected media upload.',
      response.status || 400,
      'META_MEDIA_UPLOAD_ERROR'
    );
  }

  return { mediaId: responseData.id };
}

export interface EditTemplateInput extends Partial<CreateTemplateInput> {
  defaultMediaId?: string | null;
}

export async function editMetaTemplate(organizationId: string, templateId: string, input: EditTemplateInput) {
  const template = await prisma.template.findFirst({
    where: { id: templateId, organizationId },
    include: { whatsappAccount: true },
  });

  if (!template) {
    throw new AppError('Template not found.', 404, 'NOT_FOUND');
  }

  // If ONLY updating local defaultMediaId
  const hasContentChanges = input.bodyText || input.headerText || input.buttons?.length;
  
  if (!hasContentChanges && input.defaultMediaId !== undefined) {
    return await prisma.template.update({
      where: { id: templateId },
      data: { defaultMediaId: input.defaultMediaId },
    });
  }

  if (!hasContentChanges) {
    return template;
  }

  // If there are content changes, we must submit to Meta
  const components: any[] = [];

  // Header component
  if (input.headerType === 'TEXT' && input.headerText?.trim()) {
    const headerComp: any = { type: 'HEADER', format: 'TEXT', text: input.headerText.trim() };
    if (input.headerText.includes('{{1}}') && input.headerSampleValue?.trim()) {
      headerComp.example = { header_text: [input.headerSampleValue.trim()] };
    }
    components.push(headerComp);
  } else if (input.headerType === 'IMAGE') {
    if (!input.headerSampleHandle) {
      throw new AppError(
        'Meta requires a sample header image to review this template. Please upload one before submitting.',
        400,
        'MISSING_HEADER_SAMPLE'
      );
    }
    components.push({ type: 'HEADER', format: 'IMAGE', example: { header_handle: [input.headerSampleHandle] } });
  }

  // Body component
  if (input.bodyText?.trim()) {
    const bodyComp: any = { type: 'BODY', text: input.bodyText.trim() };
    const matches = input.bodyText.match(/\{\{(\d+)\}\}/g);
    if (matches && matches.length > 0) {
      const sampleValues = (input.sampleBodyValues && input.sampleBodyValues.length > 0)
        ? input.sampleBodyValues
        : matches.map((_, idx) => `Sample${idx + 1}`);
      bodyComp.example = { body_text: [sampleValues] };
    }
    components.push(bodyComp);
  }

  // Footer component
  if (input.footerText?.trim()) {
    components.push({ type: 'FOOTER', text: input.footerText.trim() });
  }

  // Buttons component
  if (input.buttons && input.buttons.length > 0) {
    components.push(buildMetaButtonsComponent(input.buttons));
  }

  await assertMarketingContentAllowed(organizationId, { name: template.name, category: template.category, components });

  const decryptedToken = decryptToken(template.whatsappAccount.encryptedAccessToken);
  const url = `${env.META_GRAPH_BASE_URL}/${env.META_API_VERSION}/${template.metaTemplateId}`;

  const response = await fetch(url, {
    method: 'POST', // Meta uses POST to edit templates by ID
    headers: {
      Authorization: `Bearer ${env.META_SYSTEM_USER_TOKEN || decryptedToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ components }),
  });

  const responseData = (await response.json()) as any;

  if (!response.ok) {
    logger.error({ responseData }, 'Failed to edit template in Meta Graph API');
    throw new AppError(
      extractMetaErrorMessage(responseData, 'Meta API rejected template edit request.'),
      response.status || 400,
      'META_TEMPLATE_EDIT_ERROR'
    );
  }

  return await prisma.template.update({
    where: { id: templateId },
    data: {
      components,
      status: 'PENDING',
      defaultMediaId: input.defaultMediaId !== undefined ? input.defaultMediaId : template.defaultMediaId,
    },
  });
}

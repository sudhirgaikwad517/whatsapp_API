import { prisma } from '../config/database.js';
import { AppError } from '../middlewares/error-handler.middleware.js';
import { isValidWhatsappNumber } from './messaging-safety.service.js';

export interface CreateContactInput {
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  customAttributes?: Record<string, any>;
  tags?: string[]; // Tag IDs
}

export async function listContacts(
  organizationId: string,
  options: { page?: number; limit?: number; search?: string; tagId?: string }
) {
  const page = options.page || 1;
  const limit = options.limit || 50;
  const skip = (page - 1) * limit;

  const where: any = { organizationId, deletedAt: null };

  if (options.search) {
    where.OR = [
      { firstName: { contains: options.search, mode: 'insensitive' } },
      { lastName: { contains: options.search, mode: 'insensitive' } },
      { phoneNumber: { contains: options.search } },
      { email: { contains: options.search, mode: 'insensitive' } },
    ];
  }

  if (options.tagId) {
    where.tags = { some: { tagId: options.tagId } };
  }

  const [total, contacts] = await Promise.all([
    prisma.contact.count({ where }),
    prisma.contact.findMany({
      where,
      skip,
      take: limit,
      include: {
        tags: { include: { tag: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return {
    contacts,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export function cleanPhone(phone: string): string {
  let digits = phone.replace(/\D/g, '');
  // Indian domestic trunk-prefix format (a leading 0 before the real
  // 10-digit number — common when pasted from a phone's call log). Without
  // stripping it, this fell straight through to the `+${cleanDigits}`
  // return below untouched, producing an invalid `+0XXXXXXXXXX` MSISDN that
  // Meta's WhatsApp API rejects or silently fails to deliver to.
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  const cleanDigits = digits.length === 10 ? `91${digits}` : digits;
  return `+${cleanDigits}`;
}

function invalidPhoneError(raw: string) {
  return new AppError(
    `"${raw}" is not a valid WhatsApp number. Use the full number with country code, e.g. 919876543210.`,
    400,
    'INVALID_PHONE_NUMBER'
  );
}

export async function createContact(organizationId: string, input: CreateContactInput) {
  const formattedPhone = cleanPhone(input.phoneNumber);
  if (!isValidWhatsappNumber(formattedPhone)) throw invalidPhoneError(input.phoneNumber);

  const existing = await prisma.contact.findUnique({
    where: {
      organizationId_phoneNumber: {
        organizationId,
        phoneNumber: formattedPhone,
      },
    },
  });

  if (existing) {
    throw new AppError('Contact with this phone number already exists.', 409, 'CONTACT_ALREADY_EXISTS');
  }

  const contact = await prisma.contact.create({
    data: {
      organizationId,
      phoneNumber: formattedPhone,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      customAttributes: input.customAttributes || {},
      tags: input.tags?.length
        ? { create: input.tags.map((tagId) => ({ tagId })) }
        : undefined,
    },
    include: { tags: { include: { tag: true } } },
  });

  return contact;
}

export interface UpdateContactInput {
  phoneNumber?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  customAttributes?: Record<string, any>;
  tags?: string[]; // Tag IDs — full replace of the contact's tag set
}

export async function updateContact(organizationId: string, contactId: string, input: UpdateContactInput) {
  // No deletedAt filter here (unlike the other lookups in this file) —
  // a contact can still be soft-deleted yet remain the contactId an existing
  // Conversation/CampaignRecipient points at (e.g. one resurrected by the
  // now-fixed inbound-message lookup bug before that fix shipped). An agent
  // explicitly editing it is a clear signal they want it back in their CRM,
  // so the update below restores it rather than refusing with a confusing
  // "not found" for a contact they can see and are actively looking at.
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, organizationId },
  });
  if (!contact) throw new AppError('Contact not found.', 404, 'CONTACT_NOT_FOUND');

  let formattedPhone: string | undefined;
  if (input.phoneNumber !== undefined && input.phoneNumber.trim()) {
    formattedPhone = cleanPhone(input.phoneNumber);
    if (!isValidWhatsappNumber(formattedPhone)) throw invalidPhoneError(input.phoneNumber);
    if (formattedPhone !== contact.phoneNumber) {
      const clash = await prisma.contact.findUnique({
        where: { organizationId_phoneNumber: { organizationId, phoneNumber: formattedPhone } },
      });
      if (clash) throw new AppError('Another contact already uses this phone number.', 409, 'CONTACT_ALREADY_EXISTS');
    }
  }

  return prisma.contact.update({
    where: { id: contactId },
    data: {
      ...(contact.deletedAt ? { deletedAt: null } : {}),
      ...(formattedPhone !== undefined ? { phoneNumber: formattedPhone } : {}),
      ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
      ...(input.lastName !== undefined ? { lastName: input.lastName } : {}),
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.customAttributes !== undefined ? { customAttributes: input.customAttributes } : {}),
      ...(input.tags !== undefined
        ? { tags: { deleteMany: {}, create: input.tags.map((tagId) => ({ tagId })) } }
        : {}),
    },
    include: { tags: { include: { tag: true } } },
  });
}

export async function bulkImportContacts(organizationId: string, contacts: CreateContactInput[]) {
  let createdCount = 0;
  let skippedCount = 0;
  const invalidNumbers: string[] = [];

  for (const item of contacts) {
    try {
      // Without this, a CSV row's raw phone format (whatever the file
      // happened to contain — with or without +91, spaces, a leading 0)
      // never matched an existing contact created via the single-add form
      // (which does normalize), so the same real number imported in a
      // different raw format created a duplicate contact instead of
      // updating the existing one.
      const formattedPhone = cleanPhone(item.phoneNumber || '');
      // Junk numbers (truncated by Excel, missing digits) are what Meta
      // reports as "undeliverable" — never let them into the CRM.
      if (!isValidWhatsappNumber(formattedPhone)) {
        skippedCount++;
        if (invalidNumbers.length < 20) invalidNumbers.push(String(item.phoneNumber ?? ''));
        continue;
      }
      await prisma.contact.upsert({
        where: {
          organizationId_phoneNumber: {
            organizationId,
            phoneNumber: formattedPhone,
          },
        },
        update: {
          firstName: item.firstName,
          lastName: item.lastName,
          email: item.email,
        },
        create: {
          organizationId,
          phoneNumber: formattedPhone,
          firstName: item.firstName,
          lastName: item.lastName,
          email: item.email,
        },
      });
      createdCount++;
    } catch {
      skippedCount++;
    }
  }

  return { createdCount, skippedCount, invalidNumbers, totalProcessed: contacts.length };
}

export async function listTags(organizationId: string) {
  return prisma.tag.findMany({
    where: { organizationId },
    orderBy: { name: 'asc' },
  });
}

export async function createTag(organizationId: string, name: string, color?: string) {
  return prisma.tag.create({
    data: {
      organizationId,
      name,
      color: color || '#10b981',
    },
  });
}

export async function toggleOptStatus(organizationId: string, contactId: string, isOptedIn: boolean) {
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, organizationId, deletedAt: null },
  });

  if (!contact) throw new AppError('Contact not found.', 404, 'CONTACT_NOT_FOUND');

  return prisma.contact.update({
    where: { id: contactId },
    data: {
      isOptedIn,
      optedInAt: isOptedIn ? new Date() : null,
    },
  });
}

export async function deleteContact(organizationId: string, contactId: string) {
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, organizationId, deletedAt: null },
  });

  if (!contact) throw new AppError('Contact not found.', 404, 'CONTACT_NOT_FOUND');

  return prisma.contact.update({
    where: { id: contactId },
    data: { deletedAt: new Date() },
  });
}

export async function getContactTimeline(organizationId: string, contactId: string) {
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, organizationId, deletedAt: null },
  });

  if (!contact) {
    throw new AppError('Contact not found', 404, 'CONTACT_NOT_FOUND');
  }

  const timeline = await prisma.contactTimeline.findMany({
    where: { organizationId, contactId },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });

  return {
    contact,
    timeline,
  };
}

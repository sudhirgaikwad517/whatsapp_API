import { z } from 'zod';

const phoneNumber = z
  .string({ required_error: '"to" is required' })
  .min(7, 'Enter a valid phone number with country code')
  .max(20, 'Enter a valid phone number with country code')
  .regex(/^[\d\s+\-()]+$/, 'Enter a valid phone number with country code');

const mediaObject = z.object({
  url: z.string().url('media.url must be a public https URL'),
  caption: z.string().max(1024).optional(),
  filename: z.string().max(255).optional(),
});

export const sendMessageSchema = z.object({
  body: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('text'),
      to: phoneNumber,
      text: z.string().min(1, 'text is required').max(4096, 'text must be 4096 characters or fewer'),
    }),
    z.object({
      type: z.literal('template'),
      to: phoneNumber,
      template: z.object({
        name: z.string().min(1, 'template.name is required'),
        language: z.string().min(2).max(10).optional(),
        // Passed straight through to Meta, same shape as the Cloud API's own
        // template "components" array (header/body/button parameters).
        components: z.array(z.record(z.any())).optional(),
      }),
    }),
    z.object({ type: z.literal('image'), to: phoneNumber, media: mediaObject }),
    z.object({ type: z.literal('video'), to: phoneNumber, media: mediaObject }),
    z.object({ type: z.literal('audio'), to: phoneNumber, media: mediaObject }),
    z.object({ type: z.literal('document'), to: phoneNumber, media: mediaObject }),
  ]),
});

export type SendMessageInput = z.infer<typeof sendMessageSchema>['body'];

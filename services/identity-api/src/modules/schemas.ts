import { z } from 'zod';

export const emailField = z.string().trim().min(3).max(254);
export const passwordField = z.string().min(1).max(256);
export const totpCode = z.string().regex(/^\d{6}$/);
export const recoveryCodeField = z.string().min(12).max(32);

export const tokenResponse = z.object({
  accessToken: z.string(),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number().int(),
});

export const challengeResponse = z.object({
  status: z.enum(['mfa_required', 'mfa_enrollment_required']),
  challengeId: z.uuid(),
  expiresAt: z.string(),
});

export const organizationSummary = z.object({
  organizationId: z.uuid(),
  displayName: z.string(),
  isOwner: z.boolean(),
});

export const authenticatedResponse = tokenResponse.extend({
  status: z.literal('authenticated'),
  organizations: z.array(organizationSummary),
});

export const cookieAuthHeaders = z.looseObject({
  'x-requested-with': z.literal('suntek-web'),
  'idempotency-key': z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
});
export const csrfHeaders = z.looseObject({ 'x-requested-with': z.literal('suntek-web') });

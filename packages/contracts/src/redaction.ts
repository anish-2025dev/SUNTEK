/**
 * Pino redaction paths. Logs must never contain credentials, OTPs, tokens, bank details or full
 * statutory identifiers (CLAUDE.md §4). Add new sensitive keys here.
 */
const SENSITIVE_KEYS = [
  'password',
  'passwordHash',
  'otp',
  'code',
  'token',
  'accessToken',
  'refreshToken',
  'inviteToken',
  'idToken',
  'recoveryCode',
  'recoveryCodes',
  'otpauthUri',
  'secretBase32',
  'codeVerifier',
  'secret',
  'clientSecret',
  'apiKey',
  'privateKey',
  'email',
  'phone',
  'billingEmail',
  'billingPhone',
  'pan',
  'aadhaar',
  'uan',
  'bankAccount',
  'ifsc',
  'taxIdentifier',
] as const;

export const REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["idempotency-key"]',
  'req.headers["x-suntek-signature"]',
  'res.headers["set-cookie"]',
  ...SENSITIVE_KEYS.flatMap((k) => [k, `*.${k}`, `body.${k}`, `req.body.${k}`]),
];

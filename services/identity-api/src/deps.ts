import type { Kysely } from 'kysely';
import type { ISecretProvider } from '@suntek/crypto-kit';
import type { JwtVerifier } from '@suntek/key-signer';
import type { SlidingWindowLimiter } from '@suntek/redis-kit';
import type { Database } from '@suntek/umbrella-db';
import type { IdentityConfig } from './config.js';
import type { RevocationPublisher } from './modules/revocation.js';
import type { TokenIssuer } from './security/tokens.js';
import type { ISmsSender } from './sms/sms.js';

export type IdentitySettings = Pick<
  IdentityConfig,
  | 'APP_ENV'
  | 'ALLOWED_ORIGINS'
  | 'COOKIE_SECURE'
  | 'CONSOLE_AUDIENCE'
  | 'SHELL_AUDIENCE'
  | 'IDENTITY_AUDIENCE'
  | 'IDENTITY_ISSUER'
>;

export interface IdentityDeps {
  settings: IdentitySettings;
  db: Kysely<Database>;
  secrets: ISecretProvider;
  tokens: TokenIssuer;
  /** Verifies this service's own tokens (identity audience) for /me and switch-org. */
  verifier: JwtVerifier;
  limiter: SlidingWindowLimiter;
  revocations: RevocationPublisher;
  sms: ISmsSender;
}

/** Session lifetimes (absolute). Access tokens are 15 min; these bound the refresh chain. */
export const OPERATOR_SESSION_HOURS = 8;
export const CUSTOMER_SESSION_DAYS = 30;
export const MAX_LOGIN_FAILURES = 5;
export const LOCKOUT_MINUTES = 15;
export const MFA_CHALLENGE_MINUTES = 5;
export const MFA_MAX_ATTEMPTS = 5;

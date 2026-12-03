import { hash, verify } from '@node-rs/argon2';

/**
 * Argon2id (the library default algorithm) with OWASP 2025 minimums: 19 MiB, t=2, p=1. Hashing runs
 * on the libuv pool, never inside a DB transaction.
 */
export const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1, outputLen: 32 };
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export async function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

let dummyHash: Promise<string> | null = null;

/**
 * Verifies a password. For unknown accounts pass `null`: a dummy hash is verified so the response
 * time does not reveal whether the account exists.
 */
export async function verifyPassword(stored: string | null, password: string): Promise<boolean> {
  if (stored === null) {
    dummyHash ??= hash('suntek-dummy-password-for-timing', ARGON2_OPTIONS);
    await verify(await dummyHash, password).catch(() => false);
    return false;
  }
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}

/** Minimal policy: length bounds and not trivially repetitive (NIST 800-63B favours length). */
export function passwordProblems(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'TOO_SHORT';
  if (password.length > PASSWORD_MAX_LENGTH) return 'TOO_LONG';
  if (new Set(password).size < 5) return 'TOO_SIMPLE';
  return null;
}

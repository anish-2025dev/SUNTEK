import type { Kysely } from 'kysely';
import { AppError } from '@suntek/contracts';
import {
  decryptField,
  encryptField,
  randomToken,
  sha256,
  type ISecretProvider,
} from '@suntek/crypto-kit';
import type { Database, SessionKind } from '@suntek/umbrella-db';
import { recordRevocation } from './revocation.js';
import {
  findConsumed,
  findRecentRotation,
  lockByHash,
  lockBySid,
  recordRotation,
  revokeSessions,
  setRefreshHash,
  type LockedSession,
} from './sessions-repository.js';

/** V4 §8: a retried refresh with the same (old token, client op id) within 5 s gets the same successor. */
export const REPLAY_WINDOW_SECONDS = 5;
const OP_ID = /^[A-Za-z0-9_-]{8,128}$/;

export type RefreshResult =
  | { outcome: 'rotated' | 'replayed'; session: LockedSession; refreshToken: string }
  | { outcome: 'reuse_revoked'; revokedSids: string[] }
  | { outcome: 'invalid' };

const aad = (sid: string) => `identity.refresh_rotations.successor:${sid}`;

export function validClientOpId(value: unknown): value is string {
  return typeof value === 'string' && OP_ID.test(value);
}

/**
 * Single-use refresh rotation (RFC 9700 + V4 §8). No network I/O inside the transaction: the
 * successor is generated and encrypted with local keys only.
 */
export async function rotateRefreshToken(
  db: Kysely<Database>,
  secrets: ISecretProvider,
  kind: SessionKind,
  presented: string,
  clientOpId: string,
): Promise<RefreshResult> {
  const oldHash = sha256(presented);
  const successor = randomToken(32);
  return db.transaction().execute(async (trx): Promise<RefreshResult> => {
    const current = await lockByHash(trx, kind, oldHash);
    if (current) {
      if (!current.live) return { outcome: 'invalid' };
      const ciphertext = await encryptField(secrets, successor, aad(current.sid));
      await setRefreshHash(trx, kind, current.sid, sha256(successor));
      await recordRotation(trx, {
        kind,
        sid: current.sid,
        familyId: current.tokenFamilyId,
        oldHash,
        clientOpId,
        successorCiphertext: ciphertext,
      });
      return { outcome: 'rotated', session: current, refreshToken: successor };
    }

    const consumed = await findConsumed(trx, oldHash);
    if (consumed?.session_kind !== kind) return { outcome: 'invalid' };
    // Serialise with the rotation that consumed this token.
    const session = await lockBySid(trx, kind, consumed.sid);
    if (!session?.live) return { outcome: 'invalid' };
    const recent = await findRecentRotation(trx, oldHash, clientOpId, REPLAY_WINDOW_SECONDS);
    if (recent) {
      const previous = await decryptField(secrets, recent.successor_ciphertext, aad(recent.sid));
      // Only while that successor is still the live token (not already rotated again).
      if (session.refreshTokenHash?.equals(sha256(previous))) {
        return { outcome: 'replayed', session, refreshToken: previous };
      }
    }
    // Reuse of a rotated token outside the idempotent window: revoke the whole family.
    const revokedSids = await revokeSessions(
      trx,
      kind,
      { familyId: consumed.token_family_id },
      'refresh_reuse',
    );
    await recordRevocation(trx, kind, revokedSids, 'refresh_reuse', consumed.token_family_id);
    return { outcome: 'reuse_revoked', revokedSids };
  });
}

export function requireClientOpId(header: unknown): string {
  if (!validClientOpId(header)) {
    throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key (client op id) is required');
  }
  return header;
}

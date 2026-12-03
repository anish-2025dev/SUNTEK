import type { Access, DenialCodes, ErrorCode, Risk } from '@suntek/contracts';

/** How the decision was reached: a fresh snapshot, the 24 h grace, or the post-grace read-only lock. */
export type DecisionMode = 'fresh' | 'grace' | 'locked' | 'unavailable';

export type Decision =
  | { allowed: true; mode: DecisionMode }
  | { allowed: false; mode: DecisionMode; code: ErrorCode; message: string };

export interface PolicyInput {
  risk: Risk;
  /** Access granted by the most recent verified lease, if any. */
  access: Access | null;
  /** Whether that lease came from Umbrella within the freshness window. */
  fresh: boolean;
  /** Age of the lease since Umbrella issued it (ms). */
  ageMs: number;
  graceMs: number;
  /**
   * Why the lease restricts access (`denialCodes` of its claims): picks the error code only. Access
   * itself always comes from `access`, so a restriction can never widen what the lease allows.
   */
  denial?: DenialCodes;
}

const MESSAGES: Partial<Record<ErrorCode, string>> = {
  PRODUCT_READ_ONLY: 'This product is read-only',
  PRODUCT_SUSPENDED: 'This product is not available',
  ORGANIZATION_SUSPENDED: 'This organization is suspended',
  MAINTENANCE_MODE: 'This product is under maintenance',
  AGREEMENT_PENDING: "An agreement is waiting for the owner's acceptance",
};

function deny(code: ErrorCode, mode: DecisionMode): Decision {
  return { allowed: false, mode, code, message: MESSAGES[code] ?? 'Not allowed' };
}

function byAccess(access: Access, risk: Risk, mode: DecisionMode, denial?: DenialCodes): Decision {
  if (access === 'full') return { allowed: true, mode };
  if (access === 'read') {
    return risk === 'read'
      ? { allowed: true, mode }
      : deny(denial?.write ?? 'PRODUCT_READ_ONLY', mode);
  }
  return deny(denial?.all ?? 'PRODUCT_SUSPENDED', mode);
}

const UNAVAILABLE = {
  allowed: false,
  code: 'ENTITLEMENT_UNAVAILABLE',
  message: 'Entitlement could not be verified',
} as const;

/**
 * R-5 decision matrix (plan E4, decisions A1–A2):
 * - fresh lease → its access applies immediately (suspension and read-only are never delayed);
 * - Umbrella unreachable, lease younger than the grace → `read`/`low` follow it, `high` → 503;
 * - older than the grace, or no lease → reads only if the last lease allowed reads, writes → 503.
 */
export function decide(input: PolicyInput): Decision {
  const { access, risk } = input;
  if (access !== null && input.fresh) return byAccess(access, risk, 'fresh', input.denial);
  if (access !== null && input.ageMs < input.graceMs) {
    if (risk === 'high') return { ...UNAVAILABLE, mode: 'grace' };
    return byAccess(access, risk, 'grace', input.denial);
  }
  if (access !== null && access !== 'none' && risk === 'read')
    return { allowed: true, mode: 'locked' };
  return { ...UNAVAILABLE, mode: access === null ? 'unavailable' : 'locked' };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Plan E5: safe methods are `read` unless declared `high` (exports); any other method is `high` unless
 * explicitly downgraded to `low`. A mutating route can never be declared `read`.
 */
export function riskFor(method: string, declared: Risk | undefined): Risk {
  if (SAFE_METHODS.has(method.toUpperCase())) return declared === 'high' ? 'high' : 'read';
  return declared === 'low' ? 'low' : 'high';
}

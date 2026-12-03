import type { ActorKind, ReasonCategory, SubscriptionState } from '@suntek/contracts';
import type { AdminRole } from '../../http/admin-auth.js';

/**
 * Single-toggle subscription state machine (V4 §5, PROJECT_CONTEXT §4.3). Pure: no I/O, so every
 * rule is unit-tested. `archived_deleted` is terminal and only reachable through the two-person
 * purge workflow (Sprint 6/7), never through the toggle.
 */
export const TRANSITIONS: Readonly<Record<SubscriptionState, readonly SubscriptionState[]>> = {
  trial: ['active', 'grace_period', 'read_only', 'suspended', 'deactivated'],
  active: ['grace_period', 'read_only', 'suspended', 'deactivated'],
  grace_period: ['active', 'read_only', 'suspended', 'deactivated'],
  read_only: ['active', 'suspended', 'deactivated'],
  suspended: ['active', 'read_only', 'deactivated'],
  deactivated: ['active', 'archived_deleted'],
  archived_deleted: [],
};

export interface TransitionRequest {
  from: SubscriptionState;
  to: SubscriptionState;
  actorKind: ActorKind;
  adminRole?: AdminRole;
  currentCategory: ReasonCategory;
  reasonCategory: ReasonCategory;
  legalHold: boolean;
}

export type TransitionDecision =
  | { ok: true }
  | {
      ok: false;
      code: 'INVALID_TRANSITION' | 'FORBIDDEN' | 'LEGAL_HOLD_ACTIVE';
      reason: string;
    };

const PROTECTED_CATEGORIES: readonly ReasonCategory[] = ['security', 'compliance'];

export function decideTransition(req: TransitionRequest): TransitionDecision {
  if (req.from === req.to) return { ok: false, code: 'INVALID_TRANSITION', reason: 'SAME_STATE' };
  if (!TRANSITIONS[req.from].includes(req.to)) {
    return { ok: false, code: 'INVALID_TRANSITION', reason: 'NOT_ALLOWED_FROM_STATE' };
  }
  if (req.to === 'archived_deleted') {
    if (req.legalHold) return { ok: false, code: 'LEGAL_HOLD_ACTIVE', reason: 'LEGAL_HOLD' };
    return { ok: false, code: 'INVALID_TRANSITION', reason: 'PURGE_WORKFLOW_REQUIRED' };
  }

  const leavingProtectedSuspension =
    req.from === 'suspended' && PROTECTED_CATEGORIES.includes(req.currentCategory);

  switch (req.actorKind) {
    case 'billing_webhook':
      if (leavingProtectedSuspension) {
        return { ok: false, code: 'FORBIDDEN', reason: 'PROTECTED_SUSPENSION' };
      }
      if (req.reasonCategory !== 'commercial') {
        return { ok: false, code: 'FORBIDDEN', reason: 'WEBHOOK_COMMERCIAL_ONLY' };
      }
      return { ok: true };
    case 'scheduler':
    case 'system':
      if (leavingProtectedSuspension) {
        return { ok: false, code: 'FORBIDDEN', reason: 'PROTECTED_SUSPENSION' };
      }
      return { ok: true };
    case 'support':
      return { ok: false, code: 'FORBIDDEN', reason: 'SUPPORT_CANNOT_TOGGLE' };
    case 'member':
      // Customers never toggle their own subscriptions; only the operator plane does.
      return { ok: false, code: 'FORBIDDEN', reason: 'MEMBER_CANNOT_TOGGLE' };
    case 'platform_admin':
      return decideForAdmin(req, leavingProtectedSuspension);
  }
}

function decideForAdmin(req: TransitionRequest, leavingProtected: boolean): TransitionDecision {
  if (req.adminRole === 'super_admin') return { ok: true };
  if (req.adminRole !== 'billing_ops') {
    return { ok: false, code: 'FORBIDDEN', reason: 'ROLE_CANNOT_TOGGLE' };
  }
  if (leavingProtected) return { ok: false, code: 'FORBIDDEN', reason: 'PROTECTED_SUSPENSION' };
  if (req.reasonCategory !== 'commercial') {
    return { ok: false, code: 'FORBIDDEN', reason: 'BILLING_OPS_COMMERCIAL_ONLY' };
  }
  if (req.to === 'deactivated') {
    return { ok: false, code: 'FORBIDDEN', reason: 'DEACTIVATION_REQUIRES_SUPER_ADMIN' };
  }
  return { ok: true };
}

export interface PlanTimings {
  graceDays: number;
  readOnlyDays: number;
  retentionDays: number;
}

export interface StateDates {
  grace_until: Date | null;
  read_only_until: Date | null;
  deactivated_at: Date | null;
  retention_until: Date | null;
}

const DAY_MS = 86_400_000;

/** Deadlines set on entering a state. Leaving deactivation clears the purge clock. */
export function datesForState(
  to: SubscriptionState,
  timings: PlanTimings,
  now: Date,
  current: StateDates,
): StateDates {
  const plus = (days: number) => new Date(now.getTime() + days * DAY_MS);
  switch (to) {
    case 'grace_period':
      return {
        ...current,
        grace_until: plus(timings.graceDays),
        deactivated_at: null,
        retention_until: null,
      };
    case 'read_only':
      return {
        ...current,
        read_only_until: plus(timings.readOnlyDays),
        deactivated_at: null,
        retention_until: null,
      };
    case 'deactivated':
      return { ...current, deactivated_at: now, retention_until: plus(timings.retentionDays) };
    case 'trial':
    case 'active':
    case 'suspended':
      return {
        grace_until: null,
        read_only_until: null,
        deactivated_at: null,
        retention_until: null,
      };
    case 'archived_deleted':
      return current;
  }
}

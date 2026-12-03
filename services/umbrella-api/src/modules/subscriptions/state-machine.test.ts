import { describe, expect, it } from 'vitest';
import { SUBSCRIPTION_STATES, type SubscriptionState } from '@suntek/contracts';
import {
  TRANSITIONS,
  datesForState,
  decideTransition,
  type TransitionRequest,
} from './state-machine.js';

const base: TransitionRequest = {
  from: 'active',
  to: 'read_only',
  actorKind: 'platform_admin',
  adminRole: 'super_admin',
  currentCategory: 'commercial',
  reasonCategory: 'commercial',
  legalHold: false,
};

describe('transition matrix', () => {
  it('archived_deleted is terminal', () => {
    expect(TRANSITIONS.archived_deleted).toEqual([]);
    for (const to of SUBSCRIPTION_STATES) {
      expect(decideTransition({ ...base, from: 'archived_deleted', to }).ok).toBe(false);
    }
  });

  it('nothing transitions to trial', () => {
    for (const from of SUBSCRIPTION_STATES) expect(TRANSITIONS[from]).not.toContain('trial');
  });

  it.each(
    SUBSCRIPTION_STATES.flatMap((from) =>
      SUBSCRIPTION_STATES.map((to) => [from, to] as [SubscriptionState, SubscriptionState]),
    ),
  )('%s -> %s matches the matrix for super_admin', (from, to) => {
    const d = decideTransition({ ...base, from, to });
    const expected = from !== to && TRANSITIONS[from].includes(to) && to !== 'archived_deleted';
    expect(d.ok).toBe(expected);
  });

  it('rejects same-state and routes purge to the workflow (legal hold first)', () => {
    expect(decideTransition({ ...base, to: 'active' })).toMatchObject({
      ok: false,
      reason: 'SAME_STATE',
    });
    expect(
      decideTransition({ ...base, from: 'deactivated', to: 'archived_deleted' }),
    ).toMatchObject({ code: 'INVALID_TRANSITION', reason: 'PURGE_WORKFLOW_REQUIRED' });
    expect(
      decideTransition({ ...base, from: 'deactivated', to: 'archived_deleted', legalHold: true }),
    ).toMatchObject({ code: 'LEGAL_HOLD_ACTIVE' });
  });
});

describe('actor rules', () => {
  const securitySuspended = {
    ...base,
    from: 'suspended' as const,
    to: 'active' as const,
    currentCategory: 'security' as const,
  };

  it('a billing webhook can never clear a security or compliance suspension', () => {
    expect(decideTransition({ ...securitySuspended, actorKind: 'billing_webhook' })).toMatchObject({
      code: 'FORBIDDEN',
      reason: 'PROTECTED_SUSPENSION',
    });
    expect(
      decideTransition({
        ...securitySuspended,
        currentCategory: 'compliance',
        actorKind: 'billing_webhook',
      }).ok,
    ).toBe(false);
    expect(
      decideTransition({
        ...securitySuspended,
        currentCategory: 'commercial',
        actorKind: 'billing_webhook',
      }).ok,
    ).toBe(true);
  });

  it('billing webhooks may only make commercial transitions', () => {
    expect(
      decideTransition({ ...base, actorKind: 'billing_webhook', reasonCategory: 'security' }).ok,
    ).toBe(false);
  });

  it('schedulers cannot clear protected suspensions; support cannot toggle', () => {
    expect(decideTransition({ ...securitySuspended, actorKind: 'scheduler' }).ok).toBe(false);
    expect(decideTransition({ ...base, actorKind: 'support' }).ok).toBe(false);
    expect(decideTransition({ ...base, actorKind: 'member' })).toMatchObject({
      ok: false,
      reason: 'MEMBER_CANNOT_TOGGLE',
    });
  });

  it('billing_ops: commercial only, no deactivation, cannot lift security suspension', () => {
    const ops = { ...base, adminRole: 'billing_ops' as const };
    expect(decideTransition(ops).ok).toBe(true);
    expect(decideTransition({ ...ops, reasonCategory: 'security', to: 'suspended' }).ok).toBe(
      false,
    );
    expect(decideTransition({ ...ops, to: 'deactivated' })).toMatchObject({
      reason: 'DEACTIVATION_REQUIRES_SUPER_ADMIN',
    });
    expect(decideTransition({ ...securitySuspended, adminRole: 'billing_ops' }).ok).toBe(false);
  });

  it('super_admin can lift a security suspension', () => {
    expect(decideTransition({ ...securitySuspended, reasonCategory: 'security' }).ok).toBe(true);
  });

  it('auditor and support_ops cannot toggle', () => {
    expect(decideTransition({ ...base, adminRole: 'auditor' }).ok).toBe(false);
    expect(decideTransition({ ...base, adminRole: 'support_ops' }).ok).toBe(false);
  });
});

describe('state deadlines', () => {
  const now = new Date('2026-12-03T00:00:00Z');
  const timings = { graceDays: 7, readOnlyDays: 30, retentionDays: 365 };
  const empty = {
    grace_until: null,
    read_only_until: null,
    deactivated_at: null,
    retention_until: null,
  };

  it('sets grace, read-only and retention deadlines from the plan/product', () => {
    expect(datesForState('grace_period', timings, now, empty).grace_until?.toISOString()).toBe(
      '2026-12-10T00:00:00.000Z',
    );
    expect(datesForState('read_only', timings, now, empty).read_only_until?.toISOString()).toBe(
      '2027-01-02T00:00:00.000Z',
    );
    const d = datesForState('deactivated', timings, now, empty);
    expect(d.deactivated_at).toEqual(now);
    expect(d.retention_until?.toISOString()).toBe('2027-12-03T00:00:00.000Z');
  });

  it('reactivation clears the purge clock', () => {
    const deactivated = datesForState('deactivated', timings, now, empty);
    expect(datesForState('active', timings, now, deactivated)).toEqual(empty);
  });
});

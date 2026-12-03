import { SUBSCRIPTION_TRANSITIONS, type SubscriptionState } from '@suntek/contracts';
import { ApiError } from '@suntek/ui';

export interface Conflict {
  currentVersion: number | null;
  currentState: string | null;
}

/** `409 VERSION_CONFLICT` with whatever current state the server disclosed. */
export function conflictOf(err: unknown): Conflict | null {
  if (!(err instanceof ApiError) || err.code !== 'VERSION_CONFLICT') return null;
  const d = err.details ?? {};
  return {
    currentVersion: typeof d.currentVersion === 'number' ? d.currentVersion : null,
    currentState: typeof d.currentState === 'string' ? d.currentState : null,
  };
}

/** Targets the single toggle offers: the state machine's, minus the purge-only terminal state. */
export function toggleTargets(state: SubscriptionState): SubscriptionState[] {
  return SUBSCRIPTION_TRANSITIONS[state].filter((s) => s !== 'archived_deleted');
}

export const REASON_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

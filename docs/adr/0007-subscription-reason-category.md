# ADR 0007: Subscription reason category column

- Status: Accepted (2026-12-03)

## Context

V4 §5 says a security suspension cannot be cleared by a payment webhook "when current reason category
is security", but the DDL has no column for the current reason.

## Decision

`umbrella.subscriptions` gains `state_reason_code text NOT NULL` and `state_reason_category text NOT NULL`
(`commercial`, `security`, `compliance`, `operator`, `system`). Every transition writes both, and
`subscription_history` stores `reason_category` too.

## Consequences

The webhook guard is a simple column check inside the locked transition transaction.

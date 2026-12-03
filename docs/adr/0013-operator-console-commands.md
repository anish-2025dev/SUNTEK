# ADR 0013: Operator console commands: idempotency, conflict reconciliation and one-time secrets

- Status: Accepted (2026-12-03)

## Context

The operator console (plan U2) drives every control-plane mutation: subscription toggles, suspensions,
legal holds, agreements and webhooks. These are audited, often irreversible in effect (sessions revoked,
products locked), and operators work in several tabs and on flaky networks. Two operators can act on
the same subscription at once. Some responses carry secrets that exist nowhere else (owner invite
token, webhook signing secret).

## Decision

1. **One `Idempotency-Key` per command.** Each form submission draws a key. If the outcome is
   unknown (network error, 5xx, 408, 429), resubmitting the _identical_ body reuses the key, so a
   lost response is never applied twice. A changed body or a definite 4xx starts a new key.
2. **Optimistic concurrency is surfaced, never hidden.** State changes send the version the operator
   saw. On `409 VERSION_CONFLICT` the console shows what the server disclosed (current state and
   version), refetches, and keeps the operator's choice. The operator then confirms again against
   the new version. The console never retries a state change automatically.
3. **Shared transition table.** The toggle offers exactly `SUBSCRIPTION_TRANSITIONS` from
   `@suntek/contracts` (the server's state machine uses the same table), minus the purge-only
   `archived_deleted`. The server remains the authority: roles, legal hold, reason categories.
4. **One-time secrets** live only in component state, are shown in a modal with an explicit "I have
   stored it" close, and are dropped on close. They are never logged, cached, put in URLs or kept
   in storage.
5. **Inputs validated as the server does.** Manifests are checked against the strict
   `productUiManifest` before upload. Agreements must be `.md`/`.pdf` (PDF magic checked), are
   limited to 640 KiB and are sent as base64 of the exact bytes. Viewed agreement bytes are
   re-verified against their SHA-256. Money is a minor-unit integer string.
6. **Authorization is server-side.** The console never hides actions as a security control. A 403
   shows "Your role cannot do this."
7. **Own origin.** The console runs on its own origin behind the edge (same CSP and headers as the
   shell, no product routes), with the `__Host-suntek_op` refresh cookie and its own refresh lock
   and channel.

## Consequences

- Operators can safely resubmit after timeouts. Concurrent operators get a clear "changed by
  someone else" message instead of silent overwrites.
- The console E2E suite (`e2e/umbrella-console.spec.ts`) exercises two tabs racing on one
  subscription.

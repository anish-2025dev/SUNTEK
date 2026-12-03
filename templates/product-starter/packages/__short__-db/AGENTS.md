# __short__-db

Forward-only migrations of `__short___db` (`migrations/NNNN_name.sql`, applied by `@suntek/db-migrate` as
`__short___owner`; checksums forbid editing an applied file). Expand and contract only: add nullable or defaulted
columns, backfill in bounded batches, add constraints `NOT VALID` then `VALIDATE`, switch code, drop later.

Roles (`src/bootstrap.ts`): `__short___owner` owns everything and only migrates; `__short___app` (API) and `__short___worker`
(worker) are `NOSUPERUSER NOBYPASSRLS NOCREATEROLE`, own nothing and get explicit grants per table.

Every table with `organization_id` is a tenant table: `ENABLE` + `FORCE ROW LEVEL SECURITY` with a policy on
`__short__.current_org()` (transaction-local `app.current_organization_id`; unset matches nothing), a composite
index starting with `organization_id`, and a fixture in `src/isolation.ts` (the isolation matrix test fails
without one). High-write append tables use `uuidv7()` keys; audit rows are append-only by trigger.

Tests: `tests/integration/schema.test.ts` (roles, ownership, triggers, projection ordering, inbox) and
`tests/integration/isolation-matrix.test.ts` (tenant A vs B for every table and runtime role).

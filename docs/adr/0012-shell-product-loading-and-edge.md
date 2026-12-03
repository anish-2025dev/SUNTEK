# ADR 0012: Workspace shell product loading (SRI module contract) and the Caddy edge

- Status: Accepted (2026-12-03)

## Context

The staff workspace shell (plan U3) hosts first-party product UIs that ship and fail independently.
V4 requires that a product outage, a broken build or a tampered asset never breaks the shell or
another product, and that the browser only runs code an operator pinned (ADR 0011, D20). The apps
also need same-origin API access (cookies are `__Host-`, CSRF is origin-checked) and strict headers.

## Decision

1. **Loading with SRI:** the shell adds
   `<script type="module" src="{basePath}{entry}" integrity="{sha384}" crossorigin="anonymous">`
   from the pinned manifest. Dynamic `import()` cannot carry integrity and `blob:` URLs would need a
   weaker CSP, so neither is used. Bytes that do not match the pinned hash are refused by the browser.
2. **Module contract (`@suntek/ui`):** the entry calls
   `globalThis.suntekShell.register(productKey, { mount })`; `mount(el, ctx)` renders into an element
   the shell owns and returns `unmount()`. `ctx` carries organization, access (`full`/`read`),
   maintenance and `navigate`; product API tokens join with the first product API (Sprint 5).
3. **Isolation:** script error (down, 404/502, integrity mismatch), no registration within 10 s, a
   throw in `mount` or a React render error is contained to that product's frame as an error card
   with retry. The shell chrome and other products keep working. Access states (agreement pending,
   maintenance, suspended, not installed, read-only) are decided before mounting from
   `/v1/me/workspace`, the same rules the entitlement leases use.
4. **Edge:** Caddy (`infra/caddy/Caddyfile`) serves each app's static bundle (SPA fallback;
   `index.html` `no-store`, hashed `assets/*` immutable), reverse-proxies `/v1/*`, `/oauth2/*` and
   `/.well-known/*` to the gateway (dropping client `X-Auth-*`), and routes `/{productKey}/*` to
   product UI upstreams from a per-environment snippet directory. Headers: CSP
   `default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'`,
   `nosniff`, `Referrer-Policy: no-referrer`, COOP, and HSTS only where the edge terminates TLS.
5. **Browser sessions:** access tokens in memory only; the identity and organization refresh cookies
   are rotated through `@suntek/auth-client` with separate lock and channel names per session.

## Consequences

- Product teams ship one bundled ES module per release and its manifest; changing bytes without a
  newly pinned manifest is visibly refused, never silently run.
- Within one document a failed module URL stays failed (the browser's module map); recovery after an
  outage happens on the next page load. Products are expected to be served from fresh, immutable
  asset names per release.
- E2E runs the real edge and two stub product servers that the suite stops and tampers with
  (`e2e/workspace-shell.spec.ts`), which is the Sprint 4 exit gate.

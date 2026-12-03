# product-__short__-ui

The __SHORT__ UI module the workspace shell mounts (SUNTEK `@suntek/ui` product-host contract): the shell loads
the pinned entry with Subresource Integrity and the module calls `globalThis.suntekShell.register('__PRODUCT_KEY__',
module)`. Render tenant data with `textContent` (never HTML). Browser code only: no imports from `apps/` or the
database package (dependency-cruiser enforces it).

`src/access-catalog.ts` is the __SHORT__ access catalog (permission keys and system roles), validated against the
strict SUNTEK contract at import; `pnpm --filter @__PRODUCT_KEY__/product-__short__-ui catalog` writes the canonical JSON
an operator uploads. Keys are append-only.

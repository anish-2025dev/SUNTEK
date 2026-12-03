/**
 * Gateway route table: the longest matching prefix wins. `passthrough` routes go to services that
 * authenticate the caller themselves (identity-api); `protected` routes need a user token of the
 * given audience and get a signed service assertion.
 */
export type UpstreamName = string;

/** A first-party product API mounted behind the gateway (plan sprint-5 A4). */
export interface ProductRoute {
  productKey: string;
  upstream: string;
}

export type GatewayRoute =
  | { prefix: string; upstream: UpstreamName; kind: 'passthrough' }
  | {
      prefix: string;
      upstream: UpstreamName;
      kind: 'protected';
      /** Audience the user token must carry. */
      tokenAudience: string;
      /** Audience of the minted service assertion (the downstream service). */
      assertionAudience: string;
      /** Extra claims the user token must carry. */
      requiredClaims: readonly string[];
      /**
       * Product routes: the matched prefix is replaced by `/v1/` before forwarding, so a product only
       * ever receives `/v1/…` from users (never its `/_internal`, `/_umbrella` or health routes).
       */
      rewriteToV1?: boolean;
    };

export const productUpstreamName = (productKey: string): UpstreamName => `product:${productKey}`;

/** `/v1/p/{productKey}/…` → the product's API: shell tokens, assertion audience `{productKey}-api`. */
export function productRoutes(
  products: readonly ProductRoute[],
  shellAudience: string,
): GatewayRoute[] {
  return products.map((p) => ({
    prefix: `/v1/p/${p.productKey}/`,
    upstream: productUpstreamName(p.productKey),
    kind: 'protected',
    tokenAudience: shellAudience,
    assertionAudience: `${p.productKey}-api`,
    requiredClaims: ['sid', 'org_id', 'membership_version'],
    rewriteToV1: true,
  }));
}

/** Path and query the upstream receives (and the assertion binds). */
export function upstreamUrl(route: GatewayRoute, url: string): string {
  if (route.kind !== 'protected' || route.rewriteToV1 !== true) return url;
  return `/v1/${url.slice(route.prefix.length)}`;
}

export function defaultRoutes(audiences: { console: string; shell: string }): GatewayRoute[] {
  return [
    { prefix: '/v1/identity/', upstream: 'identity', kind: 'passthrough' },
    { prefix: '/oauth2/', upstream: 'identity', kind: 'passthrough' },
    { prefix: '/.well-known/', upstream: 'identity', kind: 'passthrough' },
    {
      prefix: '/v1/admin/',
      upstream: 'umbrella',
      kind: 'protected',
      tokenAudience: audiences.console,
      assertionAudience: 'umbrella-api',
      requiredClaims: ['sid', 'adm'],
    },
    {
      // Staff shell: organization-scoped member routes (workspace, agreement sign-off).
      prefix: '/v1/me/',
      upstream: 'umbrella',
      kind: 'protected',
      tokenAudience: audiences.shell,
      assertionAudience: 'umbrella-api',
      requiredClaims: ['sid', 'org_id', 'membership_version'],
    },
  ];
}

export function matchRoute(routes: readonly GatewayRoute[], path: string): GatewayRoute | null {
  let best: GatewayRoute | null = null;
  for (const r of routes) {
    if (path.startsWith(r.prefix) && (!best || r.prefix.length > best.prefix.length)) best = r;
  }
  return best;
}

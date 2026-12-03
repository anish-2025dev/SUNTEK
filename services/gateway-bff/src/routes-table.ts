/**
 * Gateway route table: the longest matching prefix wins. `passthrough` routes go to services that
 * authenticate the caller themselves (identity-api); `protected` routes need a user token of the
 * given audience and get a signed service assertion.
 */
export type UpstreamName = 'identity' | 'umbrella';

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
    };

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

import { z } from 'zod';

const peerSchema = z
  .array(
    z
      .object({
        issuer: z.string().min(3).max(200),
        productKey: z.string().regex(/^[a-z][a-z0-9-]{1,47}$/),
        jwks: z.object({ keys: z.array(z.record(z.string(), z.unknown())).min(1).max(5) }),
      })
      .strict(),
  )
  .max(50);
export type PeerService = z.infer<typeof peerSchema>[number];

/** Parses `PEER_SERVICES_JSON`; issuers and product keys must be unique (one runtime per product). */
export function parsePeers(
  json: string | undefined,
  gatewayIssuer: string | undefined,
): PeerService[] {
  if (json === undefined) return [];
  const peers = peerSchema.parse(JSON.parse(json));
  const issuers = new Set(peers.map((p) => p.issuer));
  if (issuers.size !== peers.length) throw new Error('PEER_SERVICES_JSON: duplicate issuer');
  if (new Set(peers.map((p) => p.productKey)).size !== peers.length) {
    throw new Error('PEER_SERVICES_JSON: duplicate productKey');
  }
  if (gatewayIssuer !== undefined && issuers.has(gatewayIssuer)) {
    throw new Error('PEER_SERVICES_JSON: the gateway cannot be a peer');
  }
  return peers;
}

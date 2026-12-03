import type { FastifyRequest } from 'fastify';
import { AppError } from '@suntek/contracts';

/**
 * The product a peer runtime speaks for, taken from its verified service assertion issuer, never
 * from the request (product blast-radius isolation). The gateway is never a peer.
 */
export function peerProduct(req: FastifyRequest, peers: ReadonlyMap<string, string>): string {
  const caller = req.serviceAssertion;
  const productKey = caller ? peers.get(caller.issuer) : undefined;
  if (!caller || productKey === undefined) {
    throw new AppError('UNAUTHORIZED', 'A peer service assertion is required');
  }
  return productKey;
}

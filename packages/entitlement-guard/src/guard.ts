import {
  AppError,
  denialCodes,
  entitlementLeaseClaims,
  LEASE_TYPE,
  type EntitlementLeaseClaims,
  type ErrorCode,
  type Risk,
} from '@suntek/contracts';
import type { JwtVerifier } from '@suntek/key-signer';
import { decide, type Decision } from './policy.js';

/** Event families that can change a lease (`subscription.*`, `product.*`, `agreement.*`, `organization.*`). */
const INVALIDATING_FAMILIES = new Set(['subscription', 'product', 'agreement', 'organization']);

/** Hints for clients: maintenance windows and transient unavailability (V4 §5). */
const RETRY_AFTER_SECONDS: Partial<Record<ErrorCode, number>> = {
  MAINTENANCE_MODE: 300,
  ENTITLEMENT_UNAVAILABLE: 30,
};

/** Fetches a signed lease from Umbrella for one organization of this product. */
export interface LeaseSource {
  fetchLease(organizationId: string): Promise<string>;
}

/** Shared L2 (e.g. `TtlCache` from `@suntek/redis-kit`); every error is treated as a miss. */
export interface LeaseCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
}

export interface GuardLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface EntitlementGuardOptions {
  productKey: string;
  source: LeaseSource;
  /** Verifies leases (Umbrella lease JWKS). */
  verifier: JwtVerifier;
  leaseIssuer: string;
  l2?: LeaseCache | undefined;
  /** In-process cache lifetime (default 15 s). */
  l1TtlMs?: number;
  /** A lease younger than this counts as fresh (default 30 s). */
  freshMs?: number;
  /** R-5 grace for reads and low-risk writes while Umbrella is unreachable (default 24 h). */
  graceMs?: number;
  /** Bound on in-process entries (default 10 000 organizations). */
  maxEntries?: number;
  /** After a failed fetch, skip Umbrella for this long (default 2 s) so outages do not storm it. */
  failureCooldownMs?: number;
  now?: () => number;
  log?: GuardLogger;
}

interface Snapshot {
  claims: EntitlementLeaseClaims;
  token: string;
  /** Lease `iat` (ms): the moment Umbrella vouched for this state. */
  issuedAt: number;
  /** When this process (or a peer, via L2) obtained it from Umbrella. */
  fetchedAt: number;
  /** Product-wide invalidation epoch it belongs to; older epochs are never fresh. */
  epoch: number;
}

interface L2Entry {
  token: string;
  fetchedAt: number;
}

/**
 * Product-side entitlement enforcement (V4 §1 #6, plan E3–E4). L1 in-process (15 s) → L2 shared
 * (≤ 30 s fresh) → Umbrella resolve (signed lease, single-flight per organization). Invalidated by
 * `subscription.*` / `product.*` stream events. Decisions follow `decide` (R-5).
 */
export class EntitlementGuard {
  private readonly l1 = new Map<string, Snapshot>();
  private readonly inflight = new Map<string, Promise<Snapshot>>();
  private readonly l1TtlMs: number;
  private readonly freshMs: number;
  private readonly graceMs: number;
  private readonly maxEntries: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private unavailableUntil = 0;
  /** Bumped by product-wide invalidation; L2 entries fetched at or before `invalidatedAt` are stale. */
  private epoch = 0;
  private invalidatedAt = -Infinity;

  constructor(private readonly options: EntitlementGuardOptions) {
    this.l1TtlMs = options.l1TtlMs ?? 15_000;
    this.freshMs = options.freshMs ?? 30_000;
    this.graceMs = options.graceMs ?? 24 * 60 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.cooldownMs = options.failureCooldownMs ?? 2_000;
    this.now = options.now ?? Date.now;
    if (this.l1TtlMs > this.freshMs) throw new Error('l1TtlMs must not exceed freshMs');
  }

  get productKey(): string {
    return this.options.productKey;
  }

  /** Decides one request. Never throws for dependency failures: they are part of the decision. */
  async check(organizationId: string, risk: Risk): Promise<Decision> {
    const now = this.now();
    const cached = this.l1.get(organizationId);
    if (cached && this.isFresh(cached, now) && now - cached.fetchedAt <= this.l1TtlMs) {
      return this.decideWith(cached, risk, now);
    }
    try {
      const snap = await this.refresh(organizationId);
      return this.decideWith(snap, risk, this.now());
    } catch (error) {
      const last = cached ?? (await this.fromL2(organizationId, true));
      this.options.log?.warn(
        {
          organizationId,
          productKey: this.productKey,
          risk,
          code: codeOf(error),
          lastKnown: !!last,
        },
        'entitlement refresh failed',
      );
      if (!last) {
        return decide({ risk, access: null, fresh: false, ageMs: Infinity, graceMs: this.graceMs });
      }
      return this.decideWith(last, risk, this.now());
    }
  }

  /** Throws the standard `AppError` when the decision denies the request. */
  async enforce(organizationId: string, risk: Risk): Promise<void> {
    const d = await this.check(organizationId, risk);
    if (!d.allowed) {
      const retryAfterSeconds = RETRY_AFTER_SECONDS[d.code];
      throw new AppError(d.code, d.message, {
        productKey: this.productKey,
        details: { mode: d.mode },
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      });
    }
  }

  /**
   * Destructive lifecycle gate (V4: legal hold blocks purge). Always asks Umbrella; an unknown hold
   * (unreachable, invalid lease) refuses the purge.
   */
  async purgeAllowed(organizationId: string): Promise<boolean> {
    try {
      const snap = await this.load(organizationId, true);
      return !snap.claims.legal_hold;
    } catch {
      return false;
    }
  }

  /** Drops cached state for one organization (L1 here, L2 for every replica). */
  async invalidate(organizationId: string): Promise<void> {
    this.l1.delete(organizationId);
    try {
      await this.options.l2?.del(organizationId);
    } catch {
      // L2 entries expire on their own; freshness is bounded by fetchedAt.
    }
  }

  /** Product-wide change (status/maintenance): nothing cached before now counts as fresh. */
  invalidateAll(): void {
    this.l1.clear();
    this.epoch += 1;
    this.invalidatedAt = this.now();
  }

  /**
   * Stream entry from `stream:umbrella-events` (fields as written by the outbox relay). Returns true
   * when it affected this product.
   */
  async handleEvent(fields: Record<string, string>): Promise<boolean> {
    const type = fields.type ?? '';
    const [family] = type.split('.', 1);
    if (!family || !INVALIDATING_FAMILIES.has(family)) return false;
    let payload: { productKey?: unknown; organizationId?: unknown };
    try {
      payload = JSON.parse(fields.payload ?? '{}') as typeof payload;
    } catch {
      return false;
    }
    // Organization-wide events (suspension) carry no product: they affect every product's lease.
    if (family === 'organization') {
      if (typeof payload.organizationId !== 'string') return false;
      await this.invalidate(payload.organizationId);
      return true;
    }
    if (payload.productKey !== this.productKey) return false;
    if (typeof payload.organizationId !== 'string') {
      // Product-wide (status, maintenance, a newly published agreement).
      this.invalidateAll();
      return true;
    }
    await this.invalidate(payload.organizationId);
    return true;
  }

  private isFresh(s: Snapshot, now: number): boolean {
    return now - s.fetchedAt <= this.freshMs && s.epoch === this.epoch;
  }

  private decideWith(s: Snapshot, risk: Risk, now: number): Decision {
    return decide({
      risk,
      access: s.claims.access,
      fresh: this.isFresh(s, now),
      ageMs: now - s.issuedAt,
      graceMs: this.graceMs,
      denial: denialCodes(s.claims),
    });
  }

  private async refresh(organizationId: string): Promise<Snapshot> {
    const shared = await this.fromL2(organizationId, false);
    if (shared && this.isFresh(shared, this.now())) {
      this.remember(organizationId, shared);
      return shared;
    }
    return this.load(organizationId, false);
  }

  /** Single-flight fetch from Umbrella; `force` bypasses the failure cooldown. */
  private load(organizationId: string, force: boolean): Promise<Snapshot> {
    const running = this.inflight.get(organizationId);
    if (running) return running;
    if (!force && this.now() < this.unavailableUntil) {
      return Promise.reject(new Error('ENTITLEMENT_COOLDOWN'));
    }
    const p = (async () => {
      let token: string;
      try {
        token = await this.options.source.fetchLease(organizationId);
      } catch (error) {
        this.unavailableUntil = this.now() + this.cooldownMs;
        throw error;
      }
      const snap = await this.verify(organizationId, token, this.now(), 5);
      this.remember(organizationId, snap);
      const entry: L2Entry = { token, fetchedAt: snap.fetchedAt };
      try {
        await this.options.l2?.set(organizationId, JSON.stringify(entry), this.graceMs);
      } catch {
        // L2 is an optimisation only.
      }
      return snap;
    })().finally(() => this.inflight.delete(organizationId));
    this.inflight.set(organizationId, p);
    return p;
  }

  private async fromL2(organizationId: string, acceptStale: boolean): Promise<Snapshot | null> {
    let raw: string | null;
    try {
      raw = (await this.options.l2?.get(organizationId)) ?? null;
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      const entry = JSON.parse(raw) as L2Entry;
      if (typeof entry.token !== 'string' || !Number.isFinite(entry.fetchedAt)) return null;
      const now = this.now();
      if (!acceptStale && now - entry.fetchedAt > this.freshMs) return null;
      // Leases are short-lived; within the grace an expired lease still proves the last state.
      const snap = await this.verify(
        organizationId,
        entry.token,
        Math.min(entry.fetchedAt, now),
        Math.ceil(this.graceMs / 1000),
      );
      return entry.fetchedAt > this.invalidatedAt ? snap : { ...snap, epoch: -1 };
    } catch {
      return null;
    }
  }

  private async verify(
    organizationId: string,
    token: string,
    fetchedAt: number,
    toleranceSeconds: number,
  ): Promise<Snapshot> {
    const r = await this.options.verifier.verify(token, {
      issuer: this.options.leaseIssuer,
      audience: this.productKey,
      type: LEASE_TYPE,
      clockToleranceSeconds: toleranceSeconds,
    });
    if (!r.ok) throw new Error(`LEASE_${r.reason.toUpperCase()}`);
    const claims = entitlementLeaseClaims.parse(r.payload);
    if (
      claims.org_id !== organizationId ||
      claims.product_key !== this.productKey ||
      r.payload.sub !== organizationId
    ) {
      throw new Error('LEASE_MISMATCH');
    }
    return { claims, token, issuedAt: Number(r.payload.iat) * 1000, fetchedAt, epoch: this.epoch };
  }

  private remember(organizationId: string, snap: Snapshot): void {
    this.l1.delete(organizationId);
    this.l1.set(organizationId, snap);
    while (this.l1.size > this.maxEntries) {
      const oldest = this.l1.keys().next().value;
      if (oldest === undefined) break;
      this.l1.delete(oldest);
    }
  }
}

function codeOf(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 64);
  return 'UNKNOWN';
}

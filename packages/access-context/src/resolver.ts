import { createHash } from 'node:crypto';
import {
  accessContext,
  AppError,
  type AccessContext,
  type AccessResolveRequest,
  type Risk,
} from '@suntek/contracts';

/** Why Umbrella refused to resolve: the caller must not be served (never retried with grace). */
export type AccessRefusal = 'unauthorized' | 'membership_changed' | 'organization_suspended';

/** Thrown by an `AccessSource` when Umbrella answered with a definitive refusal. */
export class AccessRefusedError extends Error {
  constructor(
    readonly refusal: AccessRefusal,
    readonly currentVersion?: number,
  ) {
    super(`ACCESS_${refusal.toUpperCase()}`);
    this.name = 'AccessRefusedError';
  }
}

/** Resolves one member's access in this product from Umbrella (any other error = unavailable). */
export interface AccessSource {
  resolve(request: AccessResolveRequest): Promise<AccessContext>;
}

/** Shared L2 (e.g. `TtlCache` from `@suntek/redis-kit`); every error is treated as a miss. */
export interface AccessCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
}

export interface AccessLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface AccessResolverOptions {
  productKey: string;
  source: AccessSource;
  l2?: AccessCache | undefined;
  /**
   * Entries younger than this are served without asking Umbrella (default 30 s). Member changes
   * arrive sooner through `handleEvent`; this bounds staleness when events are lost.
   */
  freshMs?: number;
  /** R-5 grace: while Umbrella is unreachable, reads and low-risk writes use the last answer (24 h). */
  graceMs?: number;
  /** Bound on in-process entries (default 10 000). */
  maxEntries?: number;
  /** After a failed resolve, skip Umbrella for this long (default 2 s). */
  failureCooldownMs?: number;
  now?: () => number;
  log?: AccessLogger;
}

/** The verified caller, straight from the gateway assertion (never from client input). */
export interface AccessPrincipal {
  organizationId: string;
  subject: string;
  sid: string;
  membershipVersion: number;
}

interface Entry {
  ctx: AccessContext;
  fetchedAt: number;
  epoch: number;
}

/**
 * Product-side access resolution (plan sprint-5 A3). Keys include the membership version, so a role
 * change (which bumps the version in the database) is never served from cache; catalog activations
 * invalidate everything through `handleEvent`. Refusals from Umbrella are never cached or graced.
 */
export class AccessResolver {
  private readonly l1 = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  private readonly freshMs: number;
  private readonly graceMs: number;
  private readonly maxEntries: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  /** `org:membershipId` → lowest membership version still current (from member-change events). */
  private readonly minVersion = new Map<string, number>();
  private unavailableUntil = 0;
  private epoch = 0;
  private invalidatedAt = -Infinity;

  constructor(private readonly options: AccessResolverOptions) {
    this.freshMs = options.freshMs ?? 30_000;
    this.graceMs = options.graceMs ?? 24 * 60 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.cooldownMs = options.failureCooldownMs ?? 2_000;
    this.now = options.now ?? Date.now;
  }

  /** Cache key: never contains the raw subject or session id. */
  static keyOf(p: AccessPrincipal): string {
    const h = createHash('sha256').update(`${p.subject}\u0000${p.sid}`).digest('hex').slice(0, 32);
    return `${p.organizationId}:${h}:${String(p.membershipVersion)}`;
  }

  /** Resolves the caller's access for a request of the given risk, or throws the standard error. */
  async resolve(p: AccessPrincipal, risk: Risk): Promise<AccessContext> {
    const key = AccessResolver.keyOf(p);
    const cached = this.l1.get(key);
    if (cached && this.isFresh(cached) && !this.superseded(cached.ctx)) return cached.ctx;
    try {
      // The member changed after this token was issued: never serve or grace the old answer.
      if (cached && this.superseded(cached.ctx)) throw new AccessRefusedError('membership_changed');
      const shared = await this.fromL2(key);
      if (shared && this.superseded(shared.ctx)) {
        throw new AccessRefusedError('membership_changed');
      }
      if (shared && this.isFresh(shared) && this.matches(shared.ctx, p)) {
        this.remember(key, shared);
        return shared.ctx;
      }
      return (await this.load(key, p)).ctx;
    } catch (error) {
      if (error instanceof AccessRefusedError) {
        this.l1.delete(key);
        await this.dropL2(key);
        throw toAppError(error);
      }
      const last = cached ?? (await this.fromL2(key));
      this.options.log?.warn(
        {
          organizationId: p.organizationId,
          productKey: this.options.productKey,
          risk,
          lastKnown: !!last,
        },
        'access resolve failed',
      );
      if (
        last &&
        this.matches(last.ctx, p) &&
        risk !== 'high' &&
        this.now() - last.fetchedAt < this.graceMs
      ) {
        return last.ctx;
      }
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Access could not be verified', {
        productKey: this.options.productKey,
        retryAfterSeconds: 30,
      });
    }
  }

  /** Catalog activation: nothing cached before now is fresh (roles may have been retired). */
  invalidateAll(): void {
    this.l1.clear();
    this.epoch += 1;
    this.invalidatedAt = this.now();
  }

  /**
   * Stream entry from `stream:umbrella-events`. Returns true when it affected this resolver:
   * - `product.access_catalog_activated.v1` for this product invalidates everything;
   * - `organization.member_changed.v1` supersedes every cached answer for that member below the new
   *   version, so a revoked role stops counting on the member's next request.
   */
  handleEvent(fields: Record<string, string>): boolean {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(fields.payload ?? '{}') as Record<string, unknown>;
    } catch {
      return false;
    }
    if (fields.type === 'product.access_catalog_activated.v1') {
      if (payload.productKey !== this.options.productKey) return false;
      this.invalidateAll();
      return true;
    }
    if (fields.type === 'organization.member_changed.v1') {
      const { organizationId, membershipId, membershipVersion } = payload;
      if (
        typeof organizationId !== 'string' ||
        typeof membershipId !== 'string' ||
        typeof membershipVersion !== 'number' ||
        !Number.isSafeInteger(membershipVersion)
      ) {
        return false;
      }
      this.supersede(organizationId, membershipId, membershipVersion);
      return true;
    }
    return false;
  }

  /** Answers for this member with a lower version are stale from now on. */
  supersede(organizationId: string, membershipId: string, membershipVersion: number): void {
    const k = `${organizationId}:${membershipId}`;
    const current = this.minVersion.get(k) ?? 0;
    if (membershipVersion <= current) return;
    this.minVersion.delete(k);
    this.minVersion.set(k, membershipVersion);
    while (this.minVersion.size > this.maxEntries) {
      const oldest = this.minVersion.keys().next().value;
      if (oldest === undefined) break;
      this.minVersion.delete(oldest);
    }
    for (const [key, e] of this.l1) {
      if (this.superseded(e.ctx)) this.l1.delete(key);
    }
  }

  private superseded(ctx: AccessContext): boolean {
    const min = this.minVersion.get(`${ctx.organizationId}:${ctx.membershipId}`);
    return min !== undefined && ctx.membershipVersion < min;
  }

  private matches(ctx: AccessContext, p: AccessPrincipal): boolean {
    return ctx.organizationId === p.organizationId && ctx.membershipVersion === p.membershipVersion;
  }

  private isFresh(e: Entry): boolean {
    return this.now() - e.fetchedAt <= this.freshMs && e.epoch === this.epoch;
  }

  private load(key: string, p: AccessPrincipal): Promise<Entry> {
    const running = this.inflight.get(key);
    if (running) return running;
    if (this.now() < this.unavailableUntil) return Promise.reject(new Error('ACCESS_COOLDOWN'));
    const run = (async () => {
      let ctx: AccessContext;
      try {
        ctx = accessContext.parse(
          await this.options.source.resolve({
            organizationId: p.organizationId,
            subject: p.subject,
            sid: p.sid,
            membershipVersion: p.membershipVersion,
          }),
        );
      } catch (error) {
        if (!(error instanceof AccessRefusedError))
          this.unavailableUntil = this.now() + this.cooldownMs;
        throw error;
      }
      if (!this.matches(ctx, p)) throw new Error('ACCESS_MISMATCH');
      const entry: Entry = { ctx, fetchedAt: this.now(), epoch: this.epoch };
      this.remember(key, entry);
      try {
        await this.options.l2?.set(
          key,
          JSON.stringify({ ctx, fetchedAt: entry.fetchedAt }),
          this.graceMs,
        );
      } catch {
        // L2 is an optimisation only.
      }
      return entry;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }

  private async fromL2(key: string): Promise<Entry | null> {
    let raw: string | null;
    try {
      raw = (await this.options.l2?.get(key)) ?? null;
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { ctx?: unknown; fetchedAt?: unknown };
      if (typeof v.fetchedAt !== 'number' || !Number.isFinite(v.fetchedAt)) return null;
      const ctx = accessContext.parse(v.ctx);
      const fetchedAt = Math.min(v.fetchedAt, this.now());
      return { ctx, fetchedAt, epoch: fetchedAt > this.invalidatedAt ? this.epoch : -1 };
    } catch {
      return null;
    }
  }

  private async dropL2(key: string): Promise<void> {
    try {
      await this.options.l2?.del(key);
    } catch {
      // Entries expire on their own.
    }
  }

  private remember(key: string, e: Entry): void {
    this.l1.delete(key);
    this.l1.set(key, e);
    while (this.l1.size > this.maxEntries) {
      const oldest = this.l1.keys().next().value;
      if (oldest === undefined) break;
      this.l1.delete(oldest);
    }
  }
}

function toAppError(e: AccessRefusedError): AppError {
  switch (e.refusal) {
    case 'organization_suspended':
      return new AppError('ORGANIZATION_SUSPENDED', 'This organization is suspended');
    case 'membership_changed':
      // The shell refreshes its token on 401 and retries with the new membership version.
      return new AppError('UNAUTHORIZED', 'Your access changed; sign-in is being refreshed', {
        details: { reason: 'membership_changed' },
      });
    default:
      return new AppError('UNAUTHORIZED', 'Session or membership is no longer valid');
  }
}

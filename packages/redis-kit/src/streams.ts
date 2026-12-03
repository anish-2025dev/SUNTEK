import type { Redis } from 'ioredis';

/** Shared event stream of the Umbrella plane (V4 §10). Entry ids are always assigned by Redis (`*`). */
export const UMBRELLA_EVENTS_STREAM = 'stream:umbrella-events';

export interface StreamEntry {
  /** Redis-assigned `<ms>-<seq>` id; never the event id. */
  id: string;
  fields: Record<string, string>;
}

/** The handler refuses this entry permanently (bad contract, unknown version): acknowledge and log. */
export class PoisonEntryError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
    this.name = 'PoisonEntryError';
  }
}

export interface StreamConsumerOptions {
  redis: Redis;
  stream: string;
  group: string;
  consumer: string;
  /** Where a newly created group starts: `0` replays retained history (dedupe handles it), `$` new only. */
  startId?: '0' | '$';
  batchSize?: number;
  blockMs?: number;
  /** Entries pending longer than this on a dead consumer are reclaimed with XAUTOCLAIM. */
  claimIdleMs?: number;
  onPoison?: (entry: StreamEntry, error: PoisonEntryError) => void;
}

function toFields(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    out[String(raw[i])] = String(raw[i + 1]);
  }
  return out;
}

function toEntries(raw: unknown): StreamEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: StreamEntry[] = [];
  for (const item of raw) {
    // XAUTOCLAIM returns nil for entries deleted by trimming.
    if (!Array.isArray(item) || item[1] === null) continue;
    entries.push({ id: String(item[0]), fields: toFields(item[1]) });
  }
  return entries;
}

/**
 * At-least-once consumer group reader (XREADGROUP / XACK / XAUTOCLAIM). Handlers must be idempotent
 * (deduplicate by the `event_id` field, e.g. with `processOnce`). A handler that throws leaves the
 * entry pending so it is retried after `claimIdleMs`; a `PoisonEntryError` acknowledges it.
 * The Redis client must have a command timeout larger than `blockMs`, and must be dedicated to this
 * consumer: any other command on it (a readiness ping) queues behind the blocking read.
 */
export class StreamConsumer {
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly claimIdleMs: number;
  private claimCursor = '0-0';

  constructor(private readonly options: StreamConsumerOptions) {
    this.batchSize = Math.min(Math.max(options.batchSize ?? 50, 1), 500);
    this.blockMs = Math.min(Math.max(options.blockMs ?? 2_000, 1), 10_000);
    this.claimIdleMs = Math.max(options.claimIdleMs ?? 60_000, 1_000);
  }

  async ensureGroup(): Promise<void> {
    const { redis, stream, group } = this.options;
    try {
      await redis.xgroup('CREATE', stream, group, this.options.startId ?? '$', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('BUSYGROUP')) throw error;
    }
  }

  /**
   * One poll: reclaim idle entries, then read new ones. Returns how many entries were handled
   * successfully (acknowledged), so callers can back off when idle.
   */
  async poll(handler: (entry: StreamEntry) => Promise<void>): Promise<number> {
    const { redis, stream, group, consumer } = this.options;
    const claimed = await redis.xautoclaim(
      stream,
      group,
      consumer,
      this.claimIdleMs,
      this.claimCursor,
      'COUNT',
      this.batchSize,
    );
    this.claimCursor = typeof claimed[0] === 'string' ? claimed[0] : '0-0';
    let entries = toEntries(claimed[1]);
    if (entries.length === 0) {
      const read = (await redis.xreadgroup(
        'GROUP',
        group,
        consumer,
        'COUNT',
        this.batchSize,
        'BLOCK',
        this.blockMs,
        'STREAMS',
        stream,
        '>',
      )) as [string, unknown][] | null;
      entries = read ? toEntries(read[0]?.[1]) : [];
    }
    let handled = 0;
    for (const entry of entries) {
      try {
        await handler(entry);
      } catch (error) {
        if (!(error instanceof PoisonEntryError)) throw error;
        this.options.onPoison?.(entry, error);
      }
      await redis.xack(stream, group, entry.id);
      handled += 1;
    }
    return handled;
  }
}

/**
 * Broadcast reader (plain XREAD, no group): every replica sees every entry from the moment it starts.
 * Used for cache invalidation, where each process must drop its own L1 entries.
 */
export class StreamTail {
  private lastId = '$';

  constructor(
    private readonly redis: Redis,
    private readonly stream: string,
    private readonly options: { batchSize?: number; blockMs?: number } = {},
  ) {}

  async poll(handler: (entry: StreamEntry) => void): Promise<number> {
    if (this.lastId === '$') {
      // Pin "$" to a concrete id once: re-sending "$" would skip entries added between polls.
      const last = (await this.redis.xrevrange(this.stream, '+', '-', 'COUNT', 1)) as [
        string,
        unknown,
      ][];
      this.lastId = last[0]?.[0] ?? '0-0';
    }
    const read = (await this.redis.xread(
      'COUNT',
      this.options.batchSize ?? 100,
      'BLOCK',
      this.options.blockMs ?? 2_000,
      'STREAMS',
      this.stream,
      this.lastId,
    )) as [string, unknown][] | null;
    const entries = read ? toEntries(read[0]?.[1]) : [];
    for (const entry of entries) {
      this.lastId = entry.id;
      handler(entry);
    }
    return entries.length;
  }
}

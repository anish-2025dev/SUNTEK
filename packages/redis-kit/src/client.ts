import { Redis } from 'ioredis';

export interface RedisClientOptions {
  url: string;
  /** Shown in CLIENT LIST; identifies the plane (e.g. "identity-api"). */
  name: string;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

/**
 * Fail-fast client: bounded connect/command timeouts, no offline queue and one retry per command, so
 * an outage surfaces immediately and security checks can fail closed instead of hanging requests.
 */
export function createRedis(options: RedisClientOptions): Redis {
  return new Redis(options.url, {
    connectionName: options.name,
    connectTimeout: options.connectTimeoutMs ?? 2_000,
    commandTimeout: options.commandTimeoutMs ?? 500,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    // Least-privilege ACL users cannot run INFO, so the ready check only logs noise. While the server
    // is still loading, commands fail with LOADING and callers fail closed as for any outage.
    enableReadyCheck: false,
    retryStrategy: (times) => Math.min(50 * 2 ** times, 2_000) + Math.floor(Math.random() * 100),
  });
}

/** Creates the client and waits until it is ready (or rejects after the connect timeout). */
export async function connectRedis(options: RedisClientOptions): Promise<Redis> {
  const client = createRedis(options);
  try {
    await client.connect();
  } catch (error) {
    client.disconnect();
    throw error;
  }
  return client;
}

export type { Redis };

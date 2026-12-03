import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@suntek/umbrella-db/testing';

/**
 * Regression: readiness pinged Valkey on the connection that runs the blocking XREADGROUP, so the
 * ping queued behind the 2 s block and `/health/ready` took up to the block time while the stream
 * was idle (probes with a 1 s timeout flapped). The real service is started as a process.
 */
const SERVICE_DIR = fileURLToPath(new URL('../../', import.meta.url));
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/0';
const port = 4560 + Math.floor(Math.random() * 30);
let tdb: TestDatabase;
let child: ChildProcess;
let output = '';

async function readyLatency(): Promise<{ ms: number; status: number }> {
  const start = performance.now();
  const res = await fetch(`http://127.0.0.1:${String(port)}/health/ready`);
  await res.arrayBuffer();
  return { ms: performance.now() - start, status: res.status };
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  child = spawn(
    process.execPath,
    ['--conditions=@suntek/source', '--import', 'tsx', 'src/server.ts'],
    {
      cwd: SERVICE_DIR,
      env: {
        PATH: process.env.PATH,
        APP_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: String(port),
        LOG_LEVEL: 'warn',
        WORKER_DB_URL: tdb.url('umbrella_worker_svc'),
        UMBRELLA_REDIS_URL: REDIS_URL,
        SUNTEK_DATA_KEYS: `k1:${randomBytes(32).toString('base64')}`,
        SUNTEK_ACTIVE_DATA_KEY: 'k1',
        SUNTEK_LOOKUP_KEY: randomBytes(32).toString('base64'),
        SENDER_IDLE_POLL_MS: '60000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`dispatcher exited: ${output}`);
    const status = await fetch(`http://127.0.0.1:${String(port)}/health`).then(
      (r) => r.status,
      () => 0,
    );
    if (status === 200) break;
    if (Date.now() > deadline) throw new Error(`dispatcher did not start: ${output}`);
    await new Promise((r) => setTimeout(r, 200));
  }
});

afterAll(async () => {
  if (child.exitCode === null) {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await exited;
  }
  await tdb.drop();
});

describe('webhook-dispatcher readiness', () => {
  it('answers promptly while the stream reader is blocked on an idle stream', async () => {
    // Let the fan-out loop enter its blocking read first.
    await new Promise((r) => setTimeout(r, 300));
    const samples = [];
    for (let i = 0; i < 6; i += 1) {
      samples.push(await readyLatency());
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(
      samples.every((s) => s.status === 200),
      output,
    ).toBe(true);
    expect(Math.max(...samples.map((s) => s.ms))).toBeLessThan(500);
  });
});

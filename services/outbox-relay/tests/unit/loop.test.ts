import { describe, expect, it } from 'vitest';
import { errorDelay, jitter, PollingLoop } from '../../src/loop.js';

describe('polling loop', () => {
  it('jitters within ±20 %', () => {
    expect(jitter(1000, () => 0)).toBe(800);
    expect(jitter(1000, () => 1)).toBe(1200);
    for (let i = 0; i < 100; i += 1) {
      const v = jitter(1000);
      expect(v).toBeGreaterThanOrEqual(800);
      expect(v).toBeLessThanOrEqual(1200);
    }
  });

  it('backs off exponentially on consecutive errors, capped', () => {
    expect(errorDelay(100, 1, 10_000)).toBeLessThanOrEqual(120);
    expect(errorDelay(100, 4, 10_000)).toBeGreaterThanOrEqual(640);
    expect(errorDelay(100, 30, 10_000)).toBeLessThanOrEqual(12_000);
  });

  it('keeps running after errors and stops cleanly between ticks', async () => {
    let calls = 0;
    const errors: number[] = [];
    const loop = new PollingLoop({
      name: 't',
      busyDelayMs: 1,
      idleDelayMs: 1,
      maxErrorDelayMs: 5,
      tick: () => {
        calls += 1;
        return calls % 2 === 0 ? Promise.reject(new Error('x')) : Promise.resolve(1);
      },
      onError: (_e, n) => errors.push(n),
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 60));
    await loop.stop();
    const after = calls;
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(after);
    expect(calls).toBeGreaterThan(3);
    expect(errors.every((n) => n === 1)).toBe(true);
    expect(loop.lastSuccessAt).toBeGreaterThan(0);
  });
});

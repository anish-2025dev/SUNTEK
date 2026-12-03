import { describe, expect, it } from 'vitest';
import { MAX_ATTEMPTS, nextDelaySeconds, RETRY_DELAYS_SECONDS } from '../../src/schedule.js';

describe('webhook retry schedule', () => {
  it('follows 30 s → 2 m → 10 m → 1 h → 6 h → 24 h, then dead after the 7th attempt', () => {
    const mid = () => 0.5;
    expect([1, 2, 3, 4, 5, 6].map((a) => nextDelaySeconds(a, mid))).toEqual([
      ...RETRY_DELAYS_SECONDS,
    ]);
    expect(MAX_ATTEMPTS).toBe(7);
    expect(nextDelaySeconds(7, mid)).toBeNull();
    expect(nextDelaySeconds(50, mid)).toBeNull();
  });

  it('jitters by ±20 %', () => {
    expect(nextDelaySeconds(1, () => 0)).toBe(24);
    expect(nextDelaySeconds(1, () => 1)).toBe(36);
    for (let i = 0; i < 100; i += 1) {
      const d = nextDelaySeconds(4) ?? 0;
      expect(d).toBeGreaterThanOrEqual(2_880);
      expect(d).toBeLessThanOrEqual(4_320);
    }
  });
});

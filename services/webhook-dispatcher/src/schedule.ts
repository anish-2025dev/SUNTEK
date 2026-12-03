/**
 * Retry schedule (plan W2): attempt 1 immediately, then retries after 30 s → 2 m → 10 m → 1 h → 6 h →
 * 24 h; when the 7th attempt fails the delivery is dead. ±20 % jitter avoids synchronized retries.
 */
export const RETRY_DELAYS_SECONDS = [30, 120, 600, 3_600, 21_600, 86_400] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;

/** Delay before the next attempt after `attempts` failed attempts, or null when exhausted. */
export function nextDelaySeconds(
  attempts: number,
  random: () => number = Math.random,
): number | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const base = RETRY_DELAYS_SECONDS[Math.max(0, attempts - 1)] ?? 30;
  return Math.max(1, Math.round(base * (0.8 + random() * 0.4)));
}

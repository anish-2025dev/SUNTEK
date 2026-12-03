import { setTimeout as sleep } from 'node:timers/promises';

export interface LoopOptions {
  name: string;
  /** Returns how much work was done; 0 means idle. */
  tick: () => Promise<number>;
  busyDelayMs: number;
  idleDelayMs: number;
  /** Ceiling for exponential backoff after consecutive errors. */
  maxErrorDelayMs?: number;
  onError: (error: unknown, consecutive: number) => void;
}

/** Adds ±20 % jitter so replicas do not poll in lock-step. */
export function jitter(ms: number, random: () => number = Math.random): number {
  return Math.max(0, Math.round(ms * (0.8 + random() * 0.4)));
}

/** Exponential backoff for consecutive failures: base · 2^(n-1), capped, with jitter. */
export function errorDelay(base: number, consecutive: number, cap: number): number {
  return jitter(Math.min(cap, base * 2 ** Math.max(0, consecutive - 1)));
}

/** A bounded polling loop: busy → short delay, idle → long delay, errors → capped backoff. */
export class PollingLoop {
  private readonly controller = new AbortController();
  private running: Promise<void> | null = null;
  lastSuccessAt = 0;

  constructor(private readonly options: LoopOptions) {}

  start(): void {
    this.running ??= this.run();
  }

  private async run(): Promise<void> {
    const { signal } = this.controller;
    let errors = 0;
    while (!signal.aborted) {
      let delay: number;
      try {
        const work = await this.options.tick();
        errors = 0;
        this.lastSuccessAt = Date.now();
        delay = jitter(work > 0 ? this.options.busyDelayMs : this.options.idleDelayMs);
      } catch (error) {
        errors += 1;
        this.options.onError(error, errors);
        delay = errorDelay(
          this.options.idleDelayMs,
          errors,
          this.options.maxErrorDelayMs ?? 30_000,
        );
      }
      try {
        await sleep(delay, undefined, { signal });
      } catch {
        // aborted
      }
    }
  }

  /** Stops after the current tick finishes (never interrupts a lease/ack mid-way). */
  async stop(): Promise<void> {
    this.controller.abort();
    await this.running;
  }
}

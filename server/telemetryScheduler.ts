export interface TelemetrySchedulerOptions {
  intervalMs: number;
  minIntervalMs: number;
  maxTicksPerMinute?: number;
  onTick: () => Promise<void>;
  onError?: (err: unknown) => void;
}

/**
 * Rate-limited recursive setTimeout telemetry scheduler.
 *
 * Guarantees:
 * - Never overlaps async ticks (`inFlight` serialization).
 * - Schedules the next recursive timeout only after the prior tick settles.
 * - Enforces both a per-tick minimum cooldown (`minIntervalMs`) and a sliding
 *   60-second window rate limit (`maxTicksPerMinute`).
 */
export class RateLimitedTelemetryScheduler {
  private intervalMs: number;
  private minIntervalMs: number;
  private maxTicksPerMinute: number;
  private readonly onTick: () => Promise<void>;
  private readonly onError?: (err: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private paused = false;
  private inFlight: Promise<void> | null = null;
  private lastTickStartedAt = 0;
  private tickTimestamps: number[] = [];
  private triggerWaiters: Array<() => void> = [];
  private pendingImmediateBypass = false;

  constructor(options: TelemetrySchedulerOptions) {
    this.minIntervalMs = Math.max(250, options.minIntervalMs);
    this.intervalMs = Math.max(this.minIntervalMs, options.intervalMs);
    this.maxTicksPerMinute = Math.max(
      1,
      options.maxTicksPerMinute ?? Math.floor(60_000 / this.minIntervalMs)
    );
    this.onTick = options.onTick;
    this.onError = options.onError;
  }

  public start(options?: { paused?: boolean }): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.paused = Boolean(options?.paused);
    if (!this.paused) {
      this.scheduleNext(false);
    }
  }

  public pause(): void {
    if (this.stopped || this.paused) return;
    this.paused = true;
    this.clearTimer();
  }

  public resume(triggerImmediate = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const wasPaused = this.paused;
    this.paused = false;
    if (triggerImmediate) {
      return this.triggerNow({ allowTargetSwitchBurst: true });
    }
    if (wasPaused && !this.inFlight) {
      this.scheduleNext(false);
    }
    return Promise.resolve();
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public stop(): void {
    this.stopped = true;
    this.paused = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.resolveTriggerWaiters();
  }

  public configure(next: {
    intervalMs: number;
    minIntervalMs: number;
    maxTicksPerMinute?: number;
  }): void {
    this.minIntervalMs = Math.max(250, next.minIntervalMs);
    this.intervalMs = Math.max(this.minIntervalMs, next.intervalMs);
    this.maxTicksPerMinute = Math.max(
      1,
      next.maxTicksPerMinute ?? Math.floor(60_000 / this.minIntervalMs)
    );
    if (!this.stopped && !this.paused && !this.inFlight) {
      this.scheduleNext(false);
    }
  }

  /**
   * Requests an out-of-band tick subject to rate limiting and serialization.
   * Works even when background polling is paused so explicit API requests can
   * probe targets on demand. When `allowTargetSwitchBurst` is true, permits a
   * faster probe (1s burst floor) after target changes or client reconnects.
   */
  public triggerNow(options?: { allowTargetSwitchBurst?: boolean }): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const bypassCooldown = Boolean(options?.allowTargetSwitchBurst);
    if (bypassCooldown) {
      this.pendingImmediateBypass = true;
    }

    return new Promise<void>((resolve) => {
      this.triggerWaiters.push(resolve);
      if (!this.inFlight) {
        this.scheduleNext(true, bypassCooldown);
      }
    });
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private resolveTriggerWaiters(): void {
    if (this.triggerWaiters.length === 0) return;
    const waiters = this.triggerWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private pruneWindow(now: number): void {
    const cutoff = now - 60_000;
    while (this.tickTimestamps.length > 0 && this.tickTimestamps[0] <= cutoff) {
      this.tickTimestamps.shift();
    }
  }

  private computeNextDelayMs(immediateRequested: boolean, allowBurst: boolean): number {
    const now = Date.now();
    this.pruneWindow(now);

    const floorMs = allowBurst ? Math.min(1_000, this.minIntervalMs) : this.minIntervalMs;
    const targetGapMs = immediateRequested
      ? floorMs
      : Math.max(this.intervalMs, this.minIntervalMs);

    const elapsedSinceStart =
      this.lastTickStartedAt > 0 ? Math.max(0, now - this.lastTickStartedAt) : targetGapMs;
    let delayMs = Math.max(0, targetGapMs - elapsedSinceStart);

    if (this.tickTimestamps.length >= this.maxTicksPerMinute) {
      const windowWaitMs = Math.max(0, this.tickTimestamps[0] + 60_000 - now);
      delayMs = Math.max(delayMs, windowWaitMs);
    }

    // Always yield back to the event loop briefly between ticks
    return Math.max(immediateRequested ? 0 : 100, delayMs);
  }

  private scheduleNext(immediateRequested: boolean, allowBurst = false): void {
    if (this.stopped || (this.paused && !immediateRequested) || this.inFlight) return;
    this.clearTimer();

    const delayMs = this.computeNextDelayMs(immediateRequested, allowBurst);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runCycle();
    }, delayMs);
  }

  private async runCycle(): Promise<void> {
    if (this.stopped || this.inFlight) return;

    const cycleWaiters = this.triggerWaiters.splice(0);
    this.pendingImmediateBypass = false;

    const now = Date.now();
    this.lastTickStartedAt = now;
    this.pruneWindow(now);
    this.tickTimestamps.push(now);

    const execution = (async () => {
      try {
        await this.onTick();
      } catch (err) {
        this.onError?.(err);
      } finally {
        this.inFlight = null;
        for (const resolve of cycleWaiters) {
          resolve();
        }
        if (!this.stopped) {
          const hasQueuedTrigger = this.triggerWaiters.length > 0;
          const allowBurst = this.pendingImmediateBypass;
          this.pendingImmediateBypass = false;
          if (!this.paused || hasQueuedTrigger) {
            this.scheduleNext(hasQueuedTrigger, allowBurst);
          }
        } else {
          this.resolveTriggerWaiters();
        }
      }
    })();

    this.inFlight = execution;
    await execution;
  }
}

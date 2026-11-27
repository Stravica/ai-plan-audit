export interface ClockTimer {
  cancel(): void;
}

/**
 * Product time seam shared by deadlines, daily queue boundaries and periodic checks.
 * Shipped code uses systemClock. Tests use ManualClock and advance it explicitly.
 */
export interface Clock {
  now(): number;
  setTimeout(callback: () => void, delayMilliseconds: number): ClockTimer;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(callback, delayMilliseconds) {
    const handle = setTimeout(callback, delayMilliseconds);
    return { cancel: () => clearTimeout(handle) };
  },
};

interface ManualTimer {
  at: number;
  sequence: number;
  callback: () => void;
  cancelled: boolean;
}

export class ManualClock implements Clock {
  readonly #timers = new Set<ManualTimer>();
  #milliseconds: number;
  #sequence = 0;

  constructor(milliseconds = 0) {
    if (!Number.isFinite(milliseconds)) throw new RangeError('clock time must be finite');
    this.#milliseconds = milliseconds;
  }

  now(): number {
    return this.#milliseconds;
  }

  setTimeout(callback: () => void, delayMilliseconds: number): ClockTimer {
    if (!Number.isFinite(delayMilliseconds)) throw new RangeError('timer delay must be finite');
    const timer: ManualTimer = {
      at: this.#milliseconds + Math.max(0, delayMilliseconds),
      sequence: this.#sequence,
      callback,
      cancelled: false,
    };
    this.#sequence += 1;
    this.#timers.add(timer);
    return {
      cancel: () => {
        timer.cancelled = true;
        this.#timers.delete(timer);
      },
    };
  }

  advanceBy(milliseconds: number): void {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError('clock advance must be a finite non-negative number');
    }
    const target = this.#milliseconds + milliseconds;
    while (true) {
      let next: ManualTimer | undefined;
      for (const timer of this.#timers) {
        if (timer.cancelled || timer.at > target) continue;
        if (!next || timer.at < next.at || (timer.at === next.at && timer.sequence < next.sequence)) next = timer;
      }
      if (!next) break;
      this.#timers.delete(next);
      this.#milliseconds = next.at;
      if (!next.cancelled) next.callback();
    }
    this.#milliseconds = target;
  }
}

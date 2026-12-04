/** FIFO counting semaphore. `acquire` resolves `true` with a slot held, or
 * `false` if the signal aborts first. A holder calls `release` exactly once. */
export class Semaphore {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`Semaphore limit ${limit} is not a positive integer`);
  }

  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.active < this.limit) { this.active++; return Promise.resolve(true); }
    return new Promise(resolve => {
      const grant = () => { signal?.removeEventListener("abort", abort); resolve(true); };
      const abort = () => { this.waiting.delete(grant); resolve(false); };
      this.waiting.add(grant);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  release() {
    const [next] = this.waiting;
    // A waiting acquirer takes the slot over; the count does not change.
    if (next) { this.waiting.delete(next); next(); }
    else if (this.active > 0) this.active--;
    else throw new Error("Semaphore released more often than acquired");
  }
}

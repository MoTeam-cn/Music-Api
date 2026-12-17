interface Bucket {
  tokens: number;
  last: number;
}

export class TokenBucket {
  private capacity: number;
  private perMs: number;
  private buckets = new Map<string, Bucket>();
  private maxKeys: number;
  private lastPrune = -Infinity;

  constructor(capacity: number, perMinute: number, maxKeys = 20_000) {
    this.capacity = capacity;
    this.perMs = perMinute / 60_000;
    this.maxKeys = maxKeys;
  }

  take(key: string, now: number = Date.now()): boolean {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxKeys && now - this.lastPrune >= 1000) {
        this.lastPrune = now;
        for (const [address, entry] of this.buckets) {
          if (now - entry.last >= 600_000) this.buckets.delete(address);
        }
      }
      if (this.buckets.size >= this.maxKeys) return false;
      bucket = { tokens: this.capacity, last: now };
      this.buckets.set(key, bucket);
    }
    const elapsed = Math.max(0, now - bucket.last);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.perMs);
    bucket.last = Math.max(now, bucket.last);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

interface Waiter { grant: () => void }

export class Semaphore {
  private free: number;
  private maxQueue: number;
  private waiters = new Set<Waiter>();

  constructor(size: number, maxQueue = 24) {
    this.free = size;
    this.maxQueue = maxQueue;
  }

  acquire(timeoutMs: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve(this.releaseFn());
    }
    if (this.waiters.size >= this.maxQueue) return Promise.reject(new Error('semaphore queue full'));
    return new Promise((resolve, reject) => {
      const clear = () => {
        this.waiters.delete(waiter);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = { grant: () => {
        clear();
        resolve(this.releaseFn());
      } };
      const onAbort = () => {
        clear();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        clear();
        reject(new Error('semaphore timeout'));
      }, timeoutMs);
      this.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaseFn(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.values().next().value;
      if (next !== undefined) next.grant();
      else this.free += 1;
    };
  }
}

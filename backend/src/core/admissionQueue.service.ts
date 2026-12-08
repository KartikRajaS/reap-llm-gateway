import { EventEmitter } from 'events';
import { ICacheyStore } from '../storage/cachey.interface';

export interface AcquiredConcurrencySlot {
  acquired: true;
  waitedMs: number;
  release: () => Promise<void>;
}

export interface RejectedConcurrencySlot {
  acquired: false;
  statusCode: 429;
  reason: string;
}

export type ConcurrencySlotResult = AcquiredConcurrencySlot | RejectedConcurrencySlot;

/**
 * Coordinates global and per-credential concurrency semaphores with bounded FIFO waiting
 * so multi-agent tool bursts queue gracefully instead of stampeding free-tier APIs.
 */
export class AdmissionQueueService {
  private globalActive = 0;
  private slotEvents = new EventEmitter();

  constructor(private store: ICacheyStore) {
    this.slotEvents.setMaxListeners(500);
  }

  computeHopJitterMs(minMs = 150, maxMs = 350): number {
    const low = Math.min(minMs, maxMs);
    const high = Math.max(minMs, maxMs);
    return low + Math.floor(Math.random() * (high - low + 1));
  }

  async sleepHopJitter(minMs = 150, maxMs = 350, signal?: AbortSignal): Promise<void> {
    const delayMs = this.computeHopJitterMs(minMs, maxMs);
    if (delayMs <= 0) return;
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private waitForSlotChange(remainingMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted || remainingMs <= 0) {
        resolve();
        return;
      }
      const waitWindow = Math.min(remainingMs, 50);
      const done = () => {
        clearTimeout(timer);
        this.slotEvents.removeListener('released', done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, waitWindow);
      this.slotEvents.once('released', done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  async acquireSlot(params: {
    keyId: string;
    perKeyLimit: number;
    globalLimit: number;
    waitMs: number;
    signal?: AbortSignal;
  }): Promise<ConcurrencySlotResult> {
    const { keyId, perKeyLimit, globalLimit, waitMs, signal } = params;
    const startMs = Date.now();
    const deadlineMs = startMs + Math.max(0, waitMs);

    while (true) {
      if (signal?.aborted) {
        return { acquired: false, statusCode: 429, reason: 'Request aborted while waiting in admission queue' };
      }

      if (globalLimit <= 0 || this.globalActive < globalLimit) {
        this.globalActive += 1;
        try {
          const perKey = await this.store.acquireConcurrencySlot(keyId, perKeyLimit, 120);
          if (perKey.acquired) {
            let released = false;
            return {
              acquired: true,
              waitedMs: Date.now() - startMs,
              release: async () => {
                if (released) return;
                released = true;
                this.globalActive = Math.max(0, this.globalActive - 1);
                try {
                  await this.store.releaseConcurrencySlot(keyId);
                } finally {
                  this.slotEvents.emit('released');
                }
              },
            };
          }
          // Roll back global reservation cleanly while waiting for per-key capacity
          this.globalActive = Math.max(0, this.globalActive - 1);
        } catch (err) {
          this.globalActive = Math.max(0, this.globalActive - 1);
          throw err;
        }
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return {
          acquired: false,
          statusCode: 429,
          reason: `Admission queue wait (${waitMs}ms) exceeded for key concurrency (${perKeyLimit}) / global (${globalLimit})`,
        };
      }

      await this.waitForSlotChange(remainingMs, signal);
    }
  }
}

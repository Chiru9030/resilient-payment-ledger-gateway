import { ConcurrencyConflictError } from './errors.js';
import type { StorageAdapter, TxContext } from '../storage/interface.js';

/**
 * Executes a transaction with Optimistic Concurrency Control exponential backoff + jitter.
 * When already running inside an enclosing outer transaction (`storage.inTransaction()`),
 * participates in the active unit of work so the outer coordinator handles rollback & retry.
 */
export async function runWithOccRetry<T>(
  storage: StorageAdapter,
  fn: (tx: TxContext) => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  if (storage.inTransaction()) {
    return storage.withTransaction(fn);
  }

  let attempt = 0;
  while (true) {
    attempt++;
    try {
      return await storage.withTransaction(fn);
    } catch (err) {
      if (err instanceof ConcurrencyConflictError && attempt < maxAttempts) {
        const delayMs = 10 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 15);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
}

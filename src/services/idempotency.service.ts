import { hashPayload } from '../shared/crypto.js';
import {
  HoldExpiredError,
  IdempotencyInProgressError,
  IdempotencyMismatchError,
  ValidationError,
} from '../shared/errors.js';
import { runWithOccRetry } from '../shared/retry.js';
import type { StorageAdapter } from '../storage/interface.js';
import { expireAndReleaseHoldInTx } from './transfer-core.js';

export interface IdempotentResult<T> {
  statusCode: number;
  body: T;
  replayed: boolean;
}

function readPositiveMsEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name] ?? '');
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

/**
 * Coordinates Idempotency-Key execution across HTTP endpoints and service calls.
 * - `executeAtomic`: wraps non-blocking DB mutations and COMPLETED persistence inside ONE atomic transaction.
 * - `execute`: supports async handlers that may await external resources without holding DB write locks.
 */
export class IdempotencyService {
  constructor(private readonly storage: StorageAdapter) {}

  async execute<T>(
    key: string | undefined,
    endpoint: string,
    requestPayload: unknown,
    handler: () => Promise<{ statusCode: number; body: T }>,
  ): Promise<IdempotentResult<T>> {
    return this.run(key, endpoint, requestPayload, handler, false);
  }

  async executeAtomic<T>(
    key: string | undefined,
    endpoint: string,
    requestPayload: unknown,
    handler: () => Promise<{ statusCode: number; body: T }>,
  ): Promise<IdempotentResult<T>> {
    return this.run(key, endpoint, requestPayload, handler, true);
  }

  private async run<T>(
    key: string | undefined,
    endpoint: string,
    requestPayload: unknown,
    handler: () => Promise<{ statusCode: number; body: T }>,
    atomicTransaction: boolean,
  ): Promise<IdempotentResult<T>> {
    if (!key) {
      const result = await handler();
      return { ...result, replayed: false };
    }

    if (typeof key !== 'string' || key.trim().length === 0 || key.length > 255) {
      throw new ValidationError('Idempotency-Key must be a non-empty string (max 255 chars)');
    }

    const requestHash = hashPayload(requestPayload);
    const lockTimeoutMs = readPositiveMsEnv('IDEMPOTENCY_LOCK_TIMEOUT_MS', 30_000);
    const ttlMs = readPositiveMsEnv('IDEMPOTENCY_TTL_MS', 86_400_000);

    const claim = await this.storage.withTransaction(async (tx) => {
      return tx.claimIdempotencyKey(key, endpoint, requestHash, lockTimeoutMs, ttlMs);
    });

    if (!claim.claimed) {
      const { existing } = claim;
      if (existing.requestHash !== requestHash) {
        throw new IdempotencyMismatchError(key);
      }
      if (existing.status === 'IN_PROGRESS') {
        throw new IdempotencyInProgressError(key);
      }
      if (existing.status === 'COMPLETED' && existing.responseBody !== null) {
        return {
          statusCode: existing.responseStatus ?? 200,
          body: JSON.parse(existing.responseBody) as T,
          replayed: true,
        };
      }
    }

    try {
      if (atomicTransaction) {
        const result = await runWithOccRetry(this.storage, async (tx) => {
          const res = await handler();
          await tx.completeIdempotencyKey(
            key,
            endpoint,
            res.statusCode,
            JSON.stringify(res.body),
          );
          return res;
        });
        return { ...result, replayed: false };
      }

      const result = await handler();
      await this.storage.withTransaction(async (tx) => {
        await tx.completeIdempotencyKey(
          key,
          endpoint,
          result.statusCode,
          JSON.stringify(result.body),
        );
      });
      return { ...result, replayed: false };
    } catch (err) {
      await this.storage
        .withTransaction(async (tx) => {
          if (err instanceof HoldExpiredError) {
            await expireAndReleaseHoldInTx(tx, err.holdId);
          }
          await tx.failIdempotencyKey(key, endpoint);
        })
        .catch((cleanupErr: unknown) => {
          console.error(
            '[idempotency] cleanup failed:',
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          );
        });
      throw err;
    }
  }
}

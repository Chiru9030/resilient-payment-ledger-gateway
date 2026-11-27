import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { signWebhookPayload } from '../shared/crypto.js';
import { InvalidStateError, NotFoundError, ValidationError } from '../shared/errors.js';
import {
  validateAndResolveWebhookDestination,
  validateWebhookDestination,
} from '../shared/ssrf.js';
import type {
  WebhookDeliveryStatus,
  WebhookEndpoint,
  WebhookOutboxEvent,
} from '../shared/types.js';
import type { StorageAdapter } from '../storage/interface.js';
import { requireNonEmptyString } from './ledger.service.js';

export type WebhookHttpDeliverer = (
  url: string,
  payload: string,
  headers: Record<string, string>,
) => Promise<{ statusCode: number; error?: string }>;

export interface BackoffOptions {
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio?: number;
}

const DEFAULT_BACKOFF: BackoffOptions = {
  baseDelayMs: 1000,
  maxDelayMs: 60_000,
  jitterRatio: 0.2,
};

const VALID_STATUSES: ReadonlySet<WebhookDeliveryStatus> = new Set(['PENDING', 'DELIVERED', 'DEAD']);

export function computeExponentialBackoffMs(
  attempt: number,
  opts: BackoffOptions = DEFAULT_BACKOFF,
  rng: () => number = Math.random,
): number {
  const exp = Math.min(opts.maxDelayMs, opts.baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = exp * (opts.jitterRatio ?? 0.2) * rng();
  return Math.round(exp + jitter);
}

const createDefaultDeliverer =
  (allowPrivate: boolean): WebhookHttpDeliverer =>
  async (rawUrl, payload, headers) => {
    try {
      const target = await validateAndResolveWebhookDestination(
        rawUrl,
        allowPrivate,
        !allowPrivate,
      );
      const isHttps = target.url.protocol === 'https:';
      const reqFn = isHttps ? https.request : http.request;

      const lookupOpt = target.pinnedAddress
        ? (
            _host: string,
            opts: { all?: boolean } | undefined,
            cb: (err: NodeJS.ErrnoException | null, addr: unknown, fam?: number) => void,
          ) => {
            if (opts && opts.all) {
              cb(null, [{ address: target.pinnedAddress!, family: target.pinnedFamily ?? 4 }]);
            } else {
              cb(null, target.pinnedAddress!, target.pinnedFamily ?? 4);
            }
          }
        : undefined;

      return await new Promise<{ statusCode: number; error?: string }>((resolve) => {
        const req = reqFn(
          target.url,
          {
            method: 'POST',
            headers: {
              ...headers,
              'Content-Length': String(Buffer.byteLength(payload)),
            },
            ...(lookupOpt ? { lookup: lookupOpt as never } : {}),
            ...(isHttps && isIP(target.url.hostname.replace(/^\[|\]$/g, '')) === 0
              ? { servername: target.url.hostname }
              : {}),
          },
          (res) => {
            const statusCode = res.statusCode ?? 0;
            res.resume();
            if (statusCode >= 300 && statusCode < 400) {
              resolve({ statusCode, error: 'HTTP redirects are blocked for webhook delivery' });
              return;
            }
            resolve({
              statusCode,
              error: statusCode >= 200 && statusCode < 300 ? undefined : `HTTP ${statusCode}`,
            });
          },
        );

        req.setTimeout(5000, () => {
          req.destroy(new Error('Webhook delivery timeout (5s)'));
        });
        req.on('error', (err) => {
          resolve({
            statusCode: 0,
            error: err instanceof Error ? err.message : 'Network delivery error',
          });
        });
        req.end(payload);
      });
    } catch (err) {
      return {
        statusCode: 0,
        error: err instanceof Error ? err.message : 'Network delivery error',
      };
    }
  };

export class WebhookService {
  private readonly deliverer: WebhookHttpDeliverer;

  constructor(
    private readonly storage: StorageAdapter,
    deliverer?: WebhookHttpDeliverer,
    private readonly backoffOpts: BackoffOptions = DEFAULT_BACKOFF,
    private readonly allowPrivateWebhooks = process.env.ALLOW_PRIVATE_WEBHOOKS === 'true',
  ) {
    this.deliverer = deliverer ?? createDefaultDeliverer(this.allowPrivateWebhooks);
  }

  async registerEndpoint(input: {
    url: string;
    secret?: string;
    events?: string[];
  }): Promise<WebhookEndpoint> {
    if (typeof input.url !== 'string') {
      throw new ValidationError('url must be a valid http(s) URL string');
    }
    const cleanUrl = await validateWebhookDestination(input.url, this.allowPrivateWebhooks);

    let secret: string;
    if (input.secret !== undefined) {
      secret = requireNonEmptyString(input.secret, 'secret', 256);
    } else {
      secret = `whsec_${randomUUID().replace(/-/g, '')}`;
    }

    let events: string[] = ['*'];
    if (input.events !== undefined) {
      if (!Array.isArray(input.events) || input.events.length === 0) {
        throw new ValidationError('events must be a non-empty array of event name strings');
      }
      events = input.events.map((ev, i) => requireNonEmptyString(ev, `events[${i}]`, 128));
    }

    return this.storage.withTransaction((tx) =>
      tx.createWebhookEndpoint({
        id: `we_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        url: cleanUrl,
        secret,
        events,
      }),
    );
  }

  async listEvents(status?: WebhookDeliveryStatus): Promise<WebhookOutboxEvent[]> {
    if (status !== undefined && (typeof status !== 'string' || !VALID_STATUSES.has(status))) {
      throw new ValidationError('status must be PENDING, DELIVERED, or DEAD');
    }
    return this.storage.withTransaction((tx) => tx.listWebhookEvents(status));
  }

  async replayDeadEvent(eventId: string): Promise<WebhookOutboxEvent> {
    const cleanId = requireNonEmptyString(eventId, 'eventId', 128);
    return this.storage.withTransaction(async (tx) => {
      const ev = await tx.getWebhookEvent(cleanId);
      if (!ev) throw new NotFoundError('WebhookEvent', cleanId);
      if (ev.status !== 'DEAD') {
        throw new InvalidStateError(`Only DEAD webhook events can be replayed (current: '${ev.status}')`, {
          status: ev.status,
        });
      }
      const now = new Date().toISOString();
      await tx.updateWebhookEventAttempt(ev.id, 'PENDING', 0, now, null, null);
      return (await tx.getWebhookEvent(ev.id))!;
    });
  }

  /**
   * Processes due outbox events, leasing claimed rows atomically and signing payloads with HMAC-SHA256.
   */
  async processDueEvents(
    asOfIso = new Date().toISOString(),
    batchSize = 25,
  ): Promise<{ attempted: number; delivered: number; retried: number; deadLettered: number }> {
    const due = await this.storage.withTransaction((tx) =>
      tx.claimDueWebhookEvents(asOfIso, batchSize, 60_000),
    );
    let delivered = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const event of due) {
      const endpoint = await this.storage.withTransaction((tx) =>
        tx.getWebhookEndpoint(event.endpointId),
      );
      if (!endpoint || !endpoint.active) {
        await this.storage.withTransaction((tx) =>
          tx.updateWebhookEventAttempt(
            event.id,
            'DEAD',
            event.attemptCount + 1,
            asOfIso,
            null,
            'Endpoint missing or inactive',
          ),
        );
        deadLettered++;
        continue;
      }

      const signature = signWebhookPayload(event.payload, endpoint.secret);
      const result = await this.deliverer(endpoint.url, event.payload, {
        'Content-Type': 'application/json',
        'X-Webhook-Id': event.id,
        'X-Webhook-Event': event.eventType,
        'X-Webhook-Signature': signature,
      });

      const nextAttemptCount = event.attemptCount + 1;
      const succeeded = result.statusCode >= 200 && result.statusCode < 300;

      if (succeeded) {
        await this.storage.withTransaction((tx) =>
          tx.updateWebhookEventAttempt(
            event.id,
            'DELIVERED',
            nextAttemptCount,
            asOfIso,
            result.statusCode,
            null,
          ),
        );
        delivered++;
      } else if (nextAttemptCount >= event.maxAttempts) {
        await this.storage.withTransaction((tx) =>
          tx.updateWebhookEventAttempt(
            event.id,
            'DEAD',
            nextAttemptCount,
            asOfIso,
            result.statusCode || null,
            result.error ?? `HTTP ${result.statusCode}`,
          ),
        );
        deadLettered++;
      } else {
        const delayMs = computeExponentialBackoffMs(nextAttemptCount, this.backoffOpts);
        const nextRetryIso = new Date(new Date(asOfIso).getTime() + delayMs).toISOString();
        await this.storage.withTransaction((tx) =>
          tx.updateWebhookEventAttempt(
            event.id,
            'PENDING',
            nextAttemptCount,
            nextRetryIso,
            result.statusCode || null,
            result.error ?? `HTTP ${result.statusCode}`,
          ),
        );
        retried++;
      }
    }

    return { attempted: due.length, delivered, retried, deadLettered };
  }
}

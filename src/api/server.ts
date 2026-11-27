import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BillingService } from '../services/billing.service.js';
import { IdempotencyService } from '../services/idempotency.service.js';
import { LedgerService } from '../services/ledger.service.js';
import { WebhookService } from '../services/webhook.service.js';
import { GatewayError, PayloadTooLargeError, UnauthorizedError, ValidationError } from '../shared/errors.js';
import type { AccountType, BillingInterval, Currency, WebhookDeliveryStatus } from '../shared/types.js';
import type { StorageAdapter } from '../storage/interface.js';

const MAX_BODY_BYTES = 1_048_576; // 1 MiB
const BODY_READ_TIMEOUT_MS = 10_000;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveWebAsset(filename: 'index.html' | 'app.js'): string | null {
  const candidates = [
    resolve(process.cwd(), 'web', filename),
    resolve(MODULE_DIR, '..', '..', 'web', filename),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      return readFileSync(p, 'utf8');
    }
  }
  return null;
}

function parseRequestUrl(req: IncomingMessage): URL {
  const host = (req.headers.host as string | undefined)?.trim() || 'localhost';
  try {
    return new URL(req.url ?? '/', `http://${host}`);
  } catch {
    throw new ValidationError('Invalid Host header or request URL');
  }
}

export interface GatewayDependencies {
  ledger: LedgerService;
  idempotency: IdempotencyService;
  billing: BillingService;
  webhooks: WebhookService;
  storage?: StorageAdapter;
  apiKey?: string;
  allowedOrigins?: string;
}

export function createGatewayServer(deps: GatewayDependencies): Server {
  const origins = (deps.allowedOrigins ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  let totalRequests = 0;
  let errorResponses = 0;
  let totalLatencyMicro = 0;

  const runIdempotent = async <T>(
    req: IncomingMessage,
    res: ServerResponse,
    endpoint: string,
    payload: unknown,
    statusCode: number,
    fn: () => Promise<T>,
  ): Promise<{ statusCode: number; body: T }> => {
    const key = getIdempotencyKey(req);
    const result = await deps.idempotency.executeAtomic(key, endpoint, payload, async () => ({
      statusCode,
      body: await fn(),
    }));
    if (result.replayed) res.setHeader('X-Idempotency-Replayed', 'true');
    return { statusCode: result.statusCode, body: result.body };
  };

  const server = createServer(async (req, res) => {
    const startNs = process.hrtime.bigint();
    const requestId = (req.headers['x-request-id'] as string | undefined) || `req_${randomUUID().slice(0, 12)}`;
    res.setHeader('X-Request-ID', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    applyCorsHeaders(req, res, origins);

    const recordFinish = (statusCode: number) => {
      totalRequests++;
      if (statusCode >= 400) errorResponses++;
      const elapsedNs = Number(process.hrtime.bigint() - startNs);
      totalLatencyMicro += Math.max(0, Math.round(elapsedNs / 1000));
    };

    try {
      const method = req.method ?? 'GET';
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = parseRequestUrl(req);
      const path = url.pathname;

      if (method === 'GET' && (path === '/' || path === '/dashboard')) {
        const html = resolveWebAsset('index.html');
        if (!html) {
          recordFinish(404);
          return sendJson(res, 404, { error: { code: 'not_found', message: 'Dashboard asset not found', request_id: requestId } });
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' https://code.jquery.com; style-src 'self' 'unsafe-inline'; connect-src 'self'",
          'Content-Length': Buffer.byteLength(html),
        });
        res.end(html);
        recordFinish(200);
        return;
      }

      if (method === 'GET' && path === '/dashboard/app.js') {
        const js = resolveWebAsset('app.js');
        if (!js) {
          recordFinish(404);
          return sendJson(res, 404, { error: { code: 'not_found', message: 'Script asset not found', request_id: requestId } });
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': Buffer.byteLength(js),
        });
        res.end(js);
        recordFinish(200);
        return;
      }

      if (method === 'GET' && (path === '/health' || path === '/healthz')) {
        recordFinish(200);
        return sendJson(res, 200, { status: 'ok', service: 'resilient-payment-ledger-gateway' });
      }

      if (method === 'GET' && path === '/readyz') {
        if (deps.storage) {
          try {
            await deps.storage.ping();
          } catch (pingErr) {
            console.error('[readyz] storage check failed:', pingErr instanceof Error ? pingErr.message : String(pingErr));
            recordFinish(503);
            return sendJson(res, 503, {
              status: 'unready',
              error: 'Storage backend unavailable',
            });
          }
        }
        recordFinish(200);
        return sendJson(res, 200, { status: 'ready', storage: 'ok' });
      }

      if (method === 'GET' && path === '/metrics') {
        const body = [
          '# HELP ledger_gateway_requests_total Total HTTP requests processed',
          '# TYPE ledger_gateway_requests_total counter',
          `ledger_gateway_requests_total ${totalRequests}`,
          '# HELP ledger_gateway_errors_total Total 4xx/5xx error responses',
          '# TYPE ledger_gateway_errors_total counter',
          `ledger_gateway_errors_total ${errorResponses}`,
          '# HELP ledger_gateway_request_duration_microseconds_sum Cumulative latency microseconds',
          '# TYPE ledger_gateway_request_duration_microseconds_sum counter',
          `ledger_gateway_request_duration_microseconds_sum ${totalLatencyMicro}`,
          '# HELP ledger_gateway_request_duration_microseconds_count Timed request count',
          '# TYPE ledger_gateway_request_duration_microseconds_count counter',
          `ledger_gateway_request_duration_microseconds_count ${totalRequests}`,
          '',
        ].join('\n');
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
        recordFinish(200);
        return;
      }

      if (deps.apiKey && path.startsWith('/v1/')) {
        verifyApiKey(req, deps.apiKey);
      }

      // Accounts
      if (method === 'POST' && path === '/v1/accounts') {
        const body = await readJsonObject<{
          ownerId: string;
          type: AccountType;
          currency: Currency;
          initialBalance?: number;
        }>(req);
        const result = await runIdempotent(req, res, 'POST /v1/accounts', body, 201, () =>
          deps.ledger.createAccount(body),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      const acctMatch = path.match(/^\/v1\/accounts\/([^/]+)$/);
      if (method === 'GET' && acctMatch) {
        const account = await deps.ledger.getAccount(acctMatch[1]);
        recordFinish(200);
        return sendJson(res, 200, account);
      }

      const entriesMatch = path.match(/^\/v1\/accounts\/([^/]+)\/entries$/);
      if (method === 'GET' && entriesMatch) {
        const rawLimit = url.searchParams.get('limit') ?? '50';
        const parsedLimit = Number(rawLimit);
        if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
          throw new ValidationError('limit must be a positive integer');
        }
        const limit = Math.min(parsedLimit, 200);
        const entries = await deps.ledger.listAccountEntries(entriesMatch[1], limit);
        recordFinish(200);
        return sendJson(res, 200, { entries });
      }

      const depositMatch = path.match(/^\/v1\/accounts\/([^/]+)\/deposit$/);
      if (method === 'POST' && depositMatch) {
        const body = await readJsonObject<{ amount: number; currency: Currency; description?: string }>(req);
        const accountId = depositMatch[1];
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/accounts/${accountId}/deposit`,
          body,
          201,
          () => deps.ledger.deposit(accountId, body.amount, body.currency, body.description),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // Transfers
      if (method === 'POST' && path === '/v1/transfers') {
        const body = await readJsonObject<{
          fromAccountId: string;
          toAccountId: string;
          amount: number;
          currency: Currency;
          description?: string;
        }>(req);
        const cleanBody = {
          fromAccountId: body.fromAccountId,
          toAccountId: body.toAccountId,
          amount: body.amount,
          currency: body.currency,
          ...(body.description !== undefined ? { description: body.description } : {}),
        };
        const result = await runIdempotent(req, res, 'POST /v1/transfers', cleanBody, 201, () =>
          deps.ledger.transfer(cleanBody),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // V2: Cross-Currency FX Transfers
      if (method === 'POST' && path === '/v1/fx-transfers') {
        const body = await readJsonObject<{
          fromAccountId: string;
          toAccountId: string;
          fromAmount: number;
          fromCurrency: Currency;
          toCurrency: Currency;
          exchangeRate: number;
          description?: string;
        }>(req);
        const result = await runIdempotent(req, res, 'POST /v1/fx-transfers', body, 201, () =>
          deps.ledger.fxTransfer(body),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // V2: Authorize & Capture
      if (method === 'POST' && path === '/v1/authorizations') {
        const body = await readJsonObject<{
          customerAccountId: string;
          merchantAccountId: string;
          amount: number;
          currency: Currency;
          timeoutSeconds?: number;
        }>(req);
        const result = await runIdempotent(req, res, 'POST /v1/authorizations', body, 201, () =>
          deps.ledger.createHold(body),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      const holdCapMatch = path.match(/^\/v1\/authorizations\/([^/]+)\/capture$/);
      if (method === 'POST' && holdCapMatch) {
        const holdId = holdCapMatch[1];
        const body = await readJsonObject<{ amount?: number }>(req, true);
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/authorizations/${holdId}/capture`,
          body,
          200,
          () => deps.ledger.captureHold(holdId, body.amount),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      const holdVoidMatch = path.match(/^\/v1\/authorizations\/([^/]+)\/void$/);
      if (method === 'POST' && holdVoidMatch) {
        const holdId = holdVoidMatch[1];
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/authorizations/${holdId}/void`,
          { holdId },
          200,
          () => deps.ledger.voidHold(holdId),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // V2: Refunds Engine
      if (method === 'POST' && path === '/v1/refunds') {
        const body = await readJsonObject<{
          transactionId: string;
          amount?: number;
          reason?: string;
        }>(req);
        const result = await runIdempotent(req, res, 'POST /v1/refunds', body, 201, () =>
          deps.ledger.refundTransaction(body),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // Invoices
      if (method === 'POST' && path === '/v1/invoices') {
        const body = await readJsonObject<{
          customerAccountId: string;
          merchantAccountId: string;
          amount: number;
          currency: Currency;
          description: string;
          dueAt?: string;
        }>(req);
        const result = await runIdempotent(req, res, 'POST /v1/invoices', body, 201, () =>
          deps.billing.createInvoice(body),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      const invMatch = path.match(/^\/v1\/invoices\/([^/]+)$/);
      if (method === 'GET' && invMatch) {
        const invoice = await deps.billing.getInvoice(invMatch[1]);
        recordFinish(200);
        return sendJson(res, 200, invoice);
      }

      const invPayMatch = path.match(/^\/v1\/invoices\/([^/]+)\/pay$/);
      if (method === 'POST' && invPayMatch) {
        const invoiceId = invPayMatch[1];
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/invoices/${invoiceId}/pay`,
          { invoiceId },
          200,
          () => deps.billing.payInvoice(invoiceId),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      const invVoidMatch = path.match(/^\/v1\/invoices\/([^/]+)\/void$/);
      if (method === 'POST' && invVoidMatch) {
        const invoiceId = invVoidMatch[1];
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/invoices/${invoiceId}/void`,
          { invoiceId },
          200,
          () => deps.billing.voidInvoice(invoiceId),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // Subscriptions
      if (method === 'POST' && path === '/v1/subscriptions') {
        const body = await readJsonObject<{
          customerAccountId: string;
          merchantAccountId: string;
          planName: string;
          amount: number;
          currency: Currency;
          interval: BillingInterval;
          firstBillAt?: string;
        }>(req);
        const result = await runIdempotent(req, res, 'POST /v1/subscriptions', body, 201, () =>
          deps.billing.createSubscription(body),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      const subMatch = path.match(/^\/v1\/subscriptions\/([^/]+)$/);
      if (method === 'GET' && subMatch) {
        const subscription = await deps.billing.getSubscription(subMatch[1]);
        recordFinish(200);
        return sendJson(res, 200, subscription);
      }

      const subCancelMatch = path.match(/^\/v1\/subscriptions\/([^/]+)\/cancel$/);
      if (method === 'POST' && subCancelMatch) {
        const subscriptionId = subCancelMatch[1];
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/subscriptions/${subscriptionId}/cancel`,
          { subscriptionId },
          200,
          () => deps.billing.cancelSubscription(subscriptionId),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      if (method === 'POST' && path === '/v1/subscriptions/run-billing') {
        const body = await readJsonObject<{ asOfIso?: string }>(req, true);
        const result = await runIdempotent(
          req,
          res,
          'POST /v1/subscriptions/run-billing',
          body,
          200,
          () => deps.billing.runBillingCycle(body.asOfIso),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      // Webhooks
      if (method === 'POST' && path === '/v1/webhooks/endpoints') {
        const body = await readJsonObject<{ url: string; secret?: string; events?: string[] }>(req);
        const key = getIdempotencyKey(req);
        const result = await deps.idempotency.execute(
          key,
          'POST /v1/webhooks/endpoints',
          body,
          async () => ({
            statusCode: 201,
            body: await deps.webhooks.registerEndpoint(body),
          }),
        );
        if (result.replayed) res.setHeader('X-Idempotency-Replayed', 'true');
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      if (method === 'GET' && path === '/v1/webhooks/events') {
        const statusParam = url.searchParams.get('status') ?? undefined;
        const events = await deps.webhooks.listEvents(statusParam as WebhookDeliveryStatus | undefined);
        recordFinish(200);
        return sendJson(res, 200, { events });
      }

      if (method === 'POST' && path === '/v1/webhooks/dispatch') {
        const dispatchSummary = await deps.webhooks.processDueEvents();
        recordFinish(200);
        return sendJson(res, 200, dispatchSummary);
      }

      const whReplayMatch = path.match(/^\/v1\/webhooks\/events\/([^/]+)\/replay$/);
      if (method === 'POST' && whReplayMatch) {
        const eventId = whReplayMatch[1];
        const result = await runIdempotent(
          req,
          res,
          `POST /v1/webhooks/events/${eventId}/replay`,
          { eventId },
          200,
          () => deps.webhooks.replayDeadEvent(eventId),
        );
        recordFinish(result.statusCode);
        return sendJson(res, result.statusCode, result.body);
      }

      recordFinish(404);
      return sendJson(res, 404, {
        error: { code: 'not_found', message: `Route ${method} ${path} not found`, request_id: requestId },
      });
    } catch (err) {
      if (err instanceof GatewayError) {
        recordFinish(err.statusCode);
        return sendJson(res, err.statusCode, err.toJSON(requestId));
      }
      recordFinish(500);
      console.error(`[gateway] ${requestId} unhandled error:`, err instanceof Error ? err.stack ?? err.message : err);
      return sendJson(res, 500, {
        error: { code: 'internal_error', message: 'Internal server error', request_id: requestId },
      });
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return server;
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, origins: string[]): void {
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Idempotency-Key');

  if (origins.length === 0) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    return;
  }

  res.setHeader('Vary', 'Origin');
  const reqOrigin = (req.headers.origin as string | undefined)?.trim();
  const matched = origins.find((o) => o === '*' || (reqOrigin && o.toLowerCase() === reqOrigin.toLowerCase()));
  if (matched) {
    res.setHeader('Access-Control-Allow-Origin', matched);
  } else if (!reqOrigin && origins.length === 1) {
    res.setHeader('Access-Control-Allow-Origin', origins[0]);
  }
}

function getIdempotencyKey(req: IncomingMessage): string | undefined {
  const val = req.headers['idempotency-key'];
  if (Array.isArray(val)) return val[0];
  return val;
}

function verifyApiKey(req: IncomingMessage, expected: string): void {
  const headerKey = (req.headers['x-api-key'] as string | undefined)?.trim();
  const auth = (req.headers['authorization'] as string | undefined)?.trim();
  const bearer = auth && auth.length > 7 && auth.slice(0, 7).toLowerCase() === 'bearer ' ? auth.slice(7).trim() : '';
  const provided = headerKey || bearer || '';

  if (!provided) {
    throw new UnauthorizedError();
  }
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    throw new UnauthorizedError();
  }
}

async function readJsonObject<T>(req: IncomingMessage, allowEmpty = false): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  const timer = setTimeout(() => {
    req.destroy(new ValidationError('Request body read timeout'));
  }, BODY_READ_TIMEOUT_MS);

  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        throw new PayloadTooLargeError(MAX_BODY_BYTES);
      }
      chunks.push(buf);
    }
  } finally {
    clearTimeout(timer);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {} as T;
    throw new ValidationError('JSON object request body is required');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('Request body must be a JSON object');
  }
  return parsed as T;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

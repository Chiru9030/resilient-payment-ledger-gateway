import { realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from './api/server.js';
import { BillingService } from './services/billing.service.js';
import { IdempotencyService } from './services/idempotency.service.js';
import { LedgerService } from './services/ledger.service.js';
import { WebhookService } from './services/webhook.service.js';
import { resolveDatabaseUrl } from './shared/config.js';
import type { StorageAdapter } from './storage/interface.js';
import { PostgresStorage } from './storage/postgres.js';
import { SqliteStorage } from './storage/sqlite.js';

export { resolveDatabaseUrl };

const WORKER_HEARTBEAT_FILE = '/tmp/gateway-worker-ready';

function touchWorkerHeartbeat(): void {
  try {
    writeFileSync(WORKER_HEARTBEAT_FILE, String(Date.now()), 'utf8');
  } catch (err) {
    console.debug('[worker] heartbeat skipped:', err instanceof Error ? err.message : String(err));
  }
}

export async function bootstrap() {
  const port = Number(process.env.PORT ?? 3000);
  const serviceRole = process.env.SERVICE_ROLE ?? 'all';
  const databaseUrl = resolveDatabaseUrl();
  const sqlitePath = process.env.SQLITE_PATH ?? './ledger.db';

  const storage: StorageAdapter = databaseUrl
    ? new PostgresStorage(databaseUrl)
    : new SqliteStorage(sqlitePath);

  await storage.migrate();

  const ledger = new LedgerService(storage);
  const idempotency = new IdempotencyService(storage);
  const billing = new BillingService(storage, ledger);
  const webhooks = new WebhookService(storage);

  let webhookTimer: NodeJS.Timeout | undefined;
  let billingTimer: NodeJS.Timeout | undefined;
  let webhookInFlight: Promise<void> | undefined;
  let billingInFlight: Promise<void> | undefined;
  let shuttingDown = false;

  if (serviceRole === 'all' || serviceRole === 'webhook-worker') {
    touchWorkerHeartbeat();
    webhookTimer = setInterval(() => {
      if (shuttingDown || webhookInFlight) return;
      webhookInFlight = webhooks
        .processDueEvents()
        .then(() => {
          touchWorkerHeartbeat();
        })
        .catch((err) => {
          console.error('[webhook-worker] error:', err);
        })
        .finally(() => {
          webhookInFlight = undefined;
        });
    }, 2000);
  }

  if (serviceRole === 'all' || serviceRole === 'billing-worker') {
    touchWorkerHeartbeat();
    billingTimer = setInterval(() => {
      if (shuttingDown || billingInFlight) return;
      billingInFlight = billing
        .runBillingCycle()
        .then(() => {
          touchWorkerHeartbeat();
        })
        .catch((err) => {
          console.error('[billing-worker] error:', err);
        })
        .finally(() => {
          billingInFlight = undefined;
        });
    }, 10_000);
  }

  let server: ReturnType<typeof createGatewayServer> | undefined;
  if (serviceRole === 'all' || serviceRole === 'api') {
    const apiKey = process.env.API_KEY?.trim() || undefined;
    if (!apiKey) {
      console.warn('[gateway] WARNING: API_KEY is unset; /v1/* endpoints are unauthenticated.');
    }
    server = createGatewayServer({
      ledger,
      idempotency,
      billing,
      webhooks,
      storage,
      apiKey,
      allowedOrigins: process.env.ALLOWED_ORIGINS,
    });
    server.listen(port, () => {
      console.log(`[gateway:${serviceRole}] listening on :${port}`);
    });
  } else {
    console.log(`[gateway:${serviceRole}] worker started`);
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    if (webhookTimer) clearInterval(webhookTimer);
    if (billingTimer) clearInterval(billingTimer);

    const forceDeadline = setTimeout(() => {
      console.error('[gateway] forced exit after shutdown grace period');
      process.exit(1);
    }, 10_000);
    forceDeadline.unref();

    if (server) {
      server.closeIdleConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await Promise.allSettled([webhookInFlight, billingInFlight].filter(Boolean));
    await storage.close();
    clearTimeout(forceDeadline);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function isMainEntrypoint(): boolean {
  const argPath = process.argv[1];
  if (!argPath) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(argPath));
  } catch {
    return fileURLToPath(import.meta.url) === resolve(argPath);
  }
}

if (isMainEntrypoint()) {
  bootstrap().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}

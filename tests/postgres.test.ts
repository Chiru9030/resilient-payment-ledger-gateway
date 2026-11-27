import { describe, expect, it } from 'vitest';
import { PostgresStorage } from '../src/storage/postgres.js';
import { LedgerService } from '../src/services/ledger.service.js';
import { BillingService } from '../src/services/billing.service.js';
import { WebhookService } from '../src/services/webhook.service.js';
import { resolveDatabaseUrl } from '../src/shared/config.js';

interface RecordedQuery {
  text: string;
  params?: unknown[];
}

function createMockPgPool(rowsByPattern: Array<{ match: RegExp; result: { rows: Record<string, unknown>[]; rowCount?: number } }>) {
  const queries: RecordedQuery[] = [];
  const fakeClient = {
    async query(text: string, params?: unknown[]) {
      queries.push({ text, params });
      for (const rule of rowsByPattern) {
        if (rule.match.test(text)) {
          return rule.result;
        }
      }
      return { rows: [], rowCount: 0 };
    },
    release() {
      return undefined;
    },
  };
  return {
    queries,
    pool: {
      async connect() {
        return fakeClient;
      },
      async query(text: string, params?: unknown[]) {
        return fakeClient.query(text, params);
      },
      async end() {
        return undefined;
      },
    },
  };
}

describe('PostgresStorage — Row Locking, SSL Config & Race Recovery', () => {
  it('leaves POSTGRES_HOST empty in .env.example compatible resolution unless configured', () => {
    const prevHost = process.env.POSTGRES_HOST;
    const prevUrl = process.env.DATABASE_URL;
    try {
      delete process.env.DATABASE_URL;
      process.env.POSTGRES_HOST = '';
      expect(resolveDatabaseUrl()).toBeUndefined();
      process.env.POSTGRES_HOST = 'pg.internal';
      process.env.POSTGRES_USER = 'ledger';
      process.env.POSTGRES_PASSWORD = 'secret';
      process.env.POSTGRES_DB = 'ledger_db';
      expect(resolveDatabaseUrl()).toBe('postgresql://ledger:secret@pg.internal:5432/ledger_db');
    } finally {
      if (prevHost === undefined) delete process.env.POSTGRES_HOST;
      else process.env.POSTGRES_HOST = prevHost;
      if (prevUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevUrl;
    }
  });

  it('uses FOR UPDATE / SKIP LOCKED across captureHold, payInvoice, refundTransaction, billing & outbox claims', async () => {
    const storage = new PostgresStorage('postgres://user:pass@localhost:5432/ledger_db', 'true');
    const mock = createMockPgPool([
      {
        match: /SELECT \* FROM payment_holds WHERE id = \$1 FOR UPDATE/i,
        result: { rows: [] },
      },
      {
        match: /SELECT \* FROM invoices WHERE id = \$1 FOR UPDATE/i,
        result: { rows: [] },
      },
      {
        match: /SELECT \* FROM transactions WHERE id = \$1 FOR UPDATE/i,
        result: { rows: [] },
      },
      {
        match: /SELECT \* FROM subscriptions WHERE status = 'ACTIVE'/i,
        result: {
          rows: [
            {
              id: 'sub_1',
              customer_account_id: 'c1',
              merchant_account_id: 'm1',
              plan_name: 'Pro',
              amount: 1000,
              currency: 'USD',
              interval: 'MONTHLY',
              status: 'ACTIVE',
              current_period_end: new Date(0).toISOString(),
              cycles_billed: 0,
              created_at: new Date(0).toISOString(),
            },
          ],
        },
      },
      {
        match: /SELECT \* FROM subscriptions WHERE id = \$1 .* FOR UPDATE SKIP LOCKED/i,
        result: { rows: [] }, // Simulate peer worker already claimed & locked sub_1
      },
    ]);

    // Inject mock pool to assert exact PostgreSQL SQL locking statements deterministically
    Object.assign(storage as unknown as Record<string, unknown>, { pool: mock.pool });
    const ledger = new LedgerService(storage);
    const billing = new BillingService(storage, ledger);
    const webhooks = new WebhookService(storage);

    await expect(ledger.captureHold('hld_missing')).rejects.toThrow(/not found/i);
    await expect(billing.payInvoice('inv_missing')).rejects.toThrow(/not found/i);
    await expect(ledger.refundTransaction({ transactionId: 'txn_missing' })).rejects.toThrow(/not found/i);

    const cycleRes = await billing.runBillingCycle();
    expect(cycleRes.succeeded).toEqual([]);
    await webhooks.processDueEvents();

    const joined = mock.queries.map((q) => q.text).join('\n');
    expect(joined).toContain('FROM payment_holds WHERE id = $1 FOR UPDATE');
    expect(joined).toContain('FROM invoices WHERE id = $1 FOR UPDATE');
    expect(joined).toContain('FROM transactions WHERE id = $1 FOR UPDATE');
    expect(joined).toContain('FOR UPDATE SKIP LOCKED');
    expect(joined).toContain('UPDATE webhook_outbox w');

    await storage.close();
  });

  it('retries claimIdempotencyKey cleanly when concurrent failIdempotencyKey deletes the row', async () => {
    const storage = new PostgresStorage('postgres://user:pass@localhost:5432/ledger_db');
    let insertCalls = 0;
    const fakeClient = {
      async query(text: string) {
        if (/INSERT INTO idempotency_records/i.test(text)) {
          insertCalls++;
          // First insert hits conflict with an exiting concurrent transaction; second succeeds cleanly after deletion
          return { rows: [], rowCount: insertCalls === 1 ? 0 : 1 };
        }
        if (/SELECT \* FROM idempotency_records/i.test(text)) {
          // Concurrent caller deleted row before FOR UPDATE ran
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    };
    Object.assign(storage as unknown as Record<string, unknown>, {
      pool: {
        connect: async () => fakeClient,
        query: fakeClient.query,
        end: async () => undefined,
      },
    });

    const claimed = await storage.withTransaction((tx) =>
      tx.claimIdempotencyKey('k1', 'POST /v1/transfers', 'hash1'),
    );
    expect(claimed).toEqual({ claimed: true });
    expect(insertCalls).toBe(2);
    await storage.close();
  });

  it('acquires and releases PostgreSQL advisory lock around migrate()', async () => {
    const storage = new PostgresStorage('postgres://user:pass@localhost:5432/ledger_db');
    const mock = createMockPgPool([]);
    Object.assign(storage as unknown as Record<string, unknown>, { pool: mock.pool });
    await storage.migrate();
    const sqlText = mock.queries.map((q) => q.text).join('\n');
    expect(sqlText).toContain('pg_advisory_lock(7492013)');
    expect(sqlText).toContain('pg_advisory_unlock(7492013)');
    await storage.close();
  });

  it('creates FX treasury system accounts in canonical sorted ID order to avoid opposing FX deadlocks', async () => {
    const storage = new PostgresStorage('postgres://user:pass@localhost:5432/ledger_db');
    const sysInserts: string[] = [];
    const accounts = new Map<string, Record<string, unknown>>([
      [
        'acct_usd',
        {
          id: 'acct_usd',
          owner_id: 'u1',
          type: 'USER_WALLET',
          currency: 'USD',
          balance: 10000,
          version: 1,
          created_at: new Date(0).toISOString(),
          updated_at: new Date(0).toISOString(),
        },
      ],
      [
        'acct_eur',
        {
          id: 'acct_eur',
          owner_id: 'u2',
          type: 'USER_WALLET',
          currency: 'EUR',
          balance: 10000,
          version: 1,
          created_at: new Date(0).toISOString(),
          updated_at: new Date(0).toISOString(),
        },
      ],
    ]);
    const fakeClient = {
      async query(text: string, params: unknown[] = []) {
        if (/INSERT INTO accounts/i.test(text)) {
          const id = String(params[0]);
          sysInserts.push(id);
          const row = {
            id,
            owner_id: 'system',
            type: 'FX_TREASURY',
            currency: id.endsWith('_eur') ? 'EUR' : 'USD',
            balance: 0,
            version: 1,
            created_at: new Date(0).toISOString(),
            updated_at: new Date(0).toISOString(),
          };
          accounts.set(id, row);
          return { rows: [row], rowCount: 1 };
        }
        if (/SELECT \* FROM accounts WHERE id = \$1/i.test(text)) {
          const row = accounts.get(String(params[0]));
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (/SELECT \* FROM accounts WHERE/i.test(text)) {
          return { rows: Array.from(accounts.values()), rowCount: accounts.size };
        }
        if (/UPDATE accounts SET balance/i.test(text)) {
          const nextBalance = Number(params[0]);
          const id = String(params[2] ?? params[1]);
          const acct = accounts.get(id);
          if (acct) {
            acct.balance = nextBalance;
            acct.version = Number(acct.version) + 1;
          }
          return { rows: acct ? [acct] : [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    };
    Object.assign(storage as unknown as Record<string, unknown>, {
      pool: {
        connect: async () => fakeClient,
        query: fakeClient.query,
        end: async () => undefined,
      },
    });
    const ledger = new LedgerService(storage);

    await ledger.fxTransfer({
      fromAccountId: 'acct_usd',
      toAccountId: 'acct_eur',
      fromAmount: 1000,
      fromCurrency: 'USD',
      toCurrency: 'EUR',
      exchangeRate: 0.92,
    });

    expect(sysInserts).toEqual(['sys_fx_eur', 'sys_fx_usd']);
    await storage.close();
  });
});

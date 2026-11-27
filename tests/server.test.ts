import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGatewayServer } from '../src/api/server.js';
import { BillingService } from '../src/services/billing.service.js';
import { IdempotencyService } from '../src/services/idempotency.service.js';
import { LedgerService } from '../src/services/ledger.service.js';
import { WebhookService } from '../src/services/webhook.service.js';
import { SqliteStorage } from '../src/storage/sqlite.js';

describe('HTTP Gateway, Auth, SSRF, CSP UI & Readiness', () => {
  let storage: SqliteStorage;
  let baseUrl = '';
  let closeServer: () => Promise<void>;

  beforeEach(async () => {
    storage = new SqliteStorage(':memory:');
    await storage.migrate();

    const ledger = new LedgerService(storage);
    const idempotency = new IdempotencyService(storage);
    const billing = new BillingService(storage, ledger);
    const webhooks = new WebhookService(storage);

    const server = createGatewayServer({
      ledger,
      idempotency,
      billing,
      webhooks,
      storage,
      apiKey: 'test_ledger_key_99',
      allowedOrigins: 'https://console.example.com, https://admin.example.com',
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    await closeServer();
    await storage.close();
  });

  it('serves /healthz, /readyz, /metrics, and strict CSP /dashboard UI publicly while protecting /v1/*', async () => {
    const h = await fetch(`${baseUrl}/healthz`);
    expect(h.status).toBe(200);
    expect(h.headers.get('x-content-type-options')).toBe('nosniff');

    const r = await fetch(`${baseUrl}/readyz`);
    expect(r.status).toBe(200);
    expect((await r.json()).status).toBe('ready');

    const dash = await fetch(`${baseUrl}/dashboard`, { headers: { Origin: 'https://admin.example.com' } });
    expect(dash.status).toBe(200);
    expect(dash.headers.get('access-control-allow-origin')).toBe('https://admin.example.com');
    expect(dash.headers.get('vary')).toBe('Origin');
    expect(dash.headers.get('content-security-policy')).toContain("script-src 'self' https://code.jquery.com");
    expect(await dash.text()).toContain('/dashboard/app.js');

    const unauth = await fetch(`${baseUrl}/v1/accounts`, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);

    const m = await fetch(`${baseUrl}/metrics`);
    expect(m.status).toBe(200);
    expect(await m.text()).toContain('ledger_gateway_requests_total');
  });

  it('enforces SHA-256 auth, SSRF protection on webhooks, JSON object validation, and entries limit cap', async () => {
    const headers = { 'X-API-Key': 'test_ledger_key_99', 'Content-Type': 'application/json' };

    for (const ssrfUrl of [
      'http://127.0.0.1:8080/hook',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/internal',
      'http://localhost:3000/cb',
    ]) {
      const ssrfRes = await fetch(`${baseUrl}/v1/webhooks/endpoints`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: ssrfUrl }),
      });
      expect(ssrfRes.status).toBe(400);
    }

    // Valid external webhook registers cleanly
    const epRes = await fetch(`${baseUrl}/v1/webhooks/endpoints`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'https://webhooks.merchant.example/events' }),
    });
    expect(epRes.status).toBe(201);

    // Non-object JSON body (null) fails cleanly
    const nullRes = await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: 'null',
    });
    expect(nullRes.status).toBe(400);

    // Create account + verify entries limit validation
    const acctRes = await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerId: 'usr_http_1', type: 'USER_WALLET', currency: 'USD', initialBalance: 5000 }),
    });
    expect(acctRes.status).toBe(201);
    const acct = (await acctRes.json()) as { id: string };

    const badLim = await fetch(`${baseUrl}/v1/accounts/${acct.id}/entries?limit=-5`, { headers });
    expect(badLim.status).toBe(400);

    const okLim = await fetch(`${baseUrl}/v1/accounts/${acct.id}/entries?limit=10`, { headers });
    expect(okLim.status).toBe(200);
  });

  it('blocks treasury minting, unsafe integer overflow, escrow refunds, invalid payloads, and IPv6/CIDR SSRF bypasses', async () => {
    const headers = { 'X-API-Key': 'test_ledger_key_99', 'Content-Type': 'application/json' };

    // 1. Privilege escalation: block SYSTEM_TREASURY / FX_TREASURY / ESCROW_HOLD creation
    for (const forbiddenType of ['SYSTEM_TREASURY', 'FX_TREASURY', 'ESCROW_HOLD']) {
      const privRes = await fetch(`${baseUrl}/v1/accounts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ownerId: 'attacker', type: forbiddenType, currency: 'USD' }),
      });
      expect(privRes.status).toBe(400);
    }

    // 2. Runtime validation returns 400 instead of 500
    for (const badReq of [
      { url: '/v1/accounts', body: { ownerId: 123, type: 'USER_WALLET', currency: 'USD' } },
      { url: '/v1/accounts', body: { ownerId: 'u', currency: 'USD' } },
      { url: '/v1/accounts', body: { ownerId: 'u', type: 'USER_WALLET', currency: 'BTC' } },
      { url: '/v1/accounts/acct_missing/deposit', body: { amount: 100 } },
      { url: '/v1/authorizations', body: { customerAccountId: 'a', merchantAccountId: 'b', amount: 100, currency: 'USD', timeoutSeconds: 'bad' } },
      { url: '/v1/invoices', body: { customerAccountId: 'a', merchantAccountId: 'b', amount: 100, currency: 'USD' } },
      { url: '/v1/subscriptions', body: { customerAccountId: 'a', merchantAccountId: 'b', planName: 'p', amount: 100, currency: 'USD', interval: 'HOURLY' } },
      { url: '/v1/webhooks/endpoints', body: { url: 'https://good.example/h', events: [123] } },
    ]) {
      const r = await fetch(`${baseUrl}${badReq.url}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(badReq.body),
      });
      expect(r.status).toBe(400);
    }

    // 3. Expanded IPv6 & reserved IPv4 SSRF bypass vectors blocked at registration
    for (const bypassUrl of [
      'http://[::127.0.0.1]/hook',
      'http://[fe90::1]/hook',
      'http://[64:ff9b::127.0.0.1]/hook',
      'http://198.18.0.1/hook',
      'http://192.0.2.1/hook',
      'https://user:pass@webhooks.merchant.example/hook',
    ]) {
      const res = await fetch(`${baseUrl}/v1/webhooks/endpoints`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: bypassUrl }),
      });
      expect(res.status).toBe(400);
    }

    // 4. Safe-integer balance overflow prevented cleanly without bricks
    const maxCust = await (await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerId: 'whale', type: 'USER_WALLET', currency: 'USD', initialBalance: Number.MAX_SAFE_INTEGER }),
    })).json() as { id: string };
    const sender = await (await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerId: 'payer', type: 'USER_WALLET', currency: 'USD', initialBalance: 100 }),
    })).json() as { id: string };
    const overflowRes = await fetch(`${baseUrl}/v1/transfers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fromAccountId: sender.id, toAccountId: maxCust.id, amount: 1, currency: 'USD' }),
    });
    expect(overflowRes.status).toBe(400);
    expect((await fetch(`${baseUrl}/v1/accounts/${maxCust.id}`, { headers })).status).toBe(200);

    // 5. Refunding AUTHORIZATION_HOLD cannot drain shared escrow pool
    const merch = await (await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerId: 'merch_escrow', type: 'MERCHANT_WALLET', currency: 'USD' }),
    })).json() as { id: string };
    const c1 = await (await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerId: 'c1', type: 'USER_WALLET', currency: 'USD', initialBalance: 5000 }),
    })).json() as { id: string };
    const holdRes = await fetch(`${baseUrl}/v1/authorizations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ customerAccountId: c1.id, merchantAccountId: merch.id, amount: 2500, currency: 'USD', timeoutSeconds: 1 }),
    });
    expect(holdRes.status).toBe(201);
    const hold = (await holdRes.json()) as { id: string };
    const holdTxRows = (await (await fetch(`${baseUrl}/v1/accounts/${c1.id}/entries`, { headers })).json()) as { entries: Array<{ transactionId: string }> };
    const refundAuthRes = await fetch(`${baseUrl}/v1/refunds`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ transactionId: holdTxRows.entries[0].transactionId }),
    });
    expect(refundAuthRes.status).toBe(409);

    // 6. Expired hold persists EXPIRED status, auto-releases escrowed funds back to customer, and blocks subsequent void
    await new Promise((r) => setTimeout(r, 1100));
    const expCapRes = await fetch(`${baseUrl}/v1/authorizations/${hold.id}/capture`, {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'exp-cap-1' },
      body: '{}',
    });
    expect(expCapRes.status).toBe(409);
    const c1AfterExpire = (await (await fetch(`${baseUrl}/v1/accounts/${c1.id}`, { headers })).json()) as { balance: number };
    expect(c1AfterExpire.balance).toBe(5000);
    const voidAfterExpire = await fetch(`${baseUrl}/v1/authorizations/${hold.id}/void`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(voidAfterExpire.status).toBe(409);

    // 7. Block escrow/sys account hijacking, duplicate custom account ID -> 409, and HOLD_CAPTURE refund -> customer
    const hijackedIdRes = await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'escrow_eur', ownerId: 'evil', type: 'USER_WALLET', currency: 'EUR' }),
    });
    expect(hijackedIdRes.status).toBe(400);

    const customDup1 = await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'acct_custom_1', ownerId: 'u1', type: 'USER_WALLET', currency: 'USD', initialBalance: 5000 }),
    });
    expect(customDup1.status).toBe(201);
    const customDup2 = await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'acct_custom_1', ownerId: 'u1', type: 'USER_WALLET', currency: 'USD' }),
    });
    expect(customDup2.status).toBe(409);

    const directEscrowDrain = await fetch(`${baseUrl}/v1/transfers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ fromAccountId: 'escrow_usd', toAccountId: sender.id, amount: 100, currency: 'USD' }),
    });
    expect(directEscrowDrain.status).toBe(400);

    // Extra spoofed referenceType on /v1/transfers is stripped & safely recorded as TRANSFER
    const spoofRes = await fetch(`${baseUrl}/v1/transfers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        fromAccountId: c1.id,
        toAccountId: merch.id,
        amount: 500,
        currency: 'USD',
        referenceType: {},
      }),
    });
    expect(spoofRes.status).toBe(201);
    expect(((await spoofRes.json()) as { referenceType: string }).referenceType).toBe('TRANSFER');

    // Capture a fresh hold & refund the HOLD_CAPTURE transaction -> funds credit customer, not escrow_usd
    const hCapRes = await fetch(`${baseUrl}/v1/authorizations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ customerAccountId: c1.id, merchantAccountId: merch.id, amount: 2000, currency: 'USD' }),
    });
    expect(hCapRes.status).toBe(201);
    const hCap = (await hCapRes.json()) as { id: string };
    const capRes = await fetch(`${baseUrl}/v1/authorizations/${hCap.id}/capture`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(capRes.status).toBe(200);
    const captured = (await capRes.json()) as { captureTransactionId: string };
    const refCapRes = await fetch(`${baseUrl}/v1/refunds`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ transactionId: captured.captureTransactionId }),
    });
    expect(refCapRes.status).toBe(201);
    const refundBody = (await refCapRes.json()) as { toAccountId: string };
    expect(refundBody.toAccountId).toBe(c1.id);
    const c1AfterRefund = (await (await fetch(`${baseUrl}/v1/accounts/${c1.id}`, { headers })).json()) as { balance: number };
    expect(c1AfterRefund.balance).toBe(4500);

    // 8. Translated IPv6 & Teredo SSRF vectors + exact Prometheus metric count on 404
    for (const v6Bypass of ['http://[::ffff:0:127.0.0.1]/hook', 'http://[2001::1]/hook']) {
      const r6 = await fetch(`${baseUrl}/v1/webhooks/endpoints`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: v6Bypass }),
      });
      expect(r6.status).toBe(400);
    }

    const beforeMetrics = await (await fetch(`${baseUrl}/metrics`)).text();
    const matchBefore = Number(beforeMetrics.match(/ledger_gateway_requests_total (\d+)/)?.[1] ?? 0);
    const missInv = await fetch(`${baseUrl}/v1/invoices/inv_nonexistent`, { headers });
    expect(missInv.status).toBe(404);
    const afterMetrics = await (await fetch(`${baseUrl}/metrics`)).text();
    const matchAfter = Number(afterMetrics.match(/ledger_gateway_requests_total (\d+)/)?.[1] ?? 0);
    // 1 request for GET /metrics (before) + 1 request for GET /v1/invoices/inv_nonexistent = +2 total (never +3 double-counted)
    expect(matchAfter - matchBefore).toBe(2);
  });
});

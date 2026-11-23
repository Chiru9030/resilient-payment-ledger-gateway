import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LedgerService } from '../src/services/ledger.service.js';
import { InvalidStateError, ValidationError } from '../src/shared/errors.js';
import { SqliteStorage } from '../src/storage/sqlite.js';

describe('V2 Features — Auth/Capture, Refunds, and FX Transfers', () => {
  let storage: SqliteStorage;
  let ledger: LedgerService;

  beforeEach(async () => {
    storage = new SqliteStorage(':memory:');
    await storage.migrate();
    ledger = new LedgerService(storage);
  });

  afterEach(async () => {
    await storage.close();
  });

  it('handles Authorize and Full Capture flow with escrow ledger balancing', async () => {
    const customer = await ledger.createAccount({
      ownerId: 'cust_v2_1',
      type: 'USER_WALLET',
      currency: 'USD',
      initialBalance: 15_000, // $150.00
    });
    const merchant = await ledger.createAccount({
      ownerId: 'merch_v2_1',
      type: 'MERCHANT_WALLET',
      currency: 'USD',
      initialBalance: 0,
    });

    // 1. Authorize $100 hold
    const hold = await ledger.createHold({
      customerAccountId: customer.id,
      merchantAccountId: merchant.id,
      amount: 10_000,
      currency: 'USD',
    });
    expect(hold.status).toBe('HELD');
    expect(hold.amount).toBe(10_000);

    // Customer balance reflects held funds
    expect((await ledger.getAccount(customer.id)).balance).toBe(5_000);
    // Escrow account has $100
    const escrow = await ledger.getAccount('escrow_usd');
    expect(escrow.balance).toBe(10_000);

    // 2. Full Capture
    const captured = await ledger.captureHold(hold.id);
    expect(captured.status).toBe('CAPTURED');
    expect(captured.capturedAmount).toBe(10_000);

    // Merchant receives $100, escrow returns to 0
    expect((await ledger.getAccount(merchant.id)).balance).toBe(10_000);
    expect((await ledger.getAccount('escrow_usd')).balance).toBe(0);

    // Cannot capture or void again
    await expect(ledger.captureHold(hold.id)).rejects.toBeInstanceOf(InvalidStateError);
    await expect(ledger.voidHold(hold.id)).rejects.toBeInstanceOf(InvalidStateError);
  });

  it('handles Partial Capture and releases uncaptured remainder back to customer', async () => {
    const customer = await ledger.createAccount({
      ownerId: 'cust_v2_2',
      type: 'USER_WALLET',
      currency: 'USD',
      initialBalance: 20_000, // $200.00
    });
    const merchant = await ledger.createAccount({
      ownerId: 'merch_v2_2',
      type: 'MERCHANT_WALLET',
      currency: 'USD',
      initialBalance: 0,
    });

    // Hold $150
    const hold = await ledger.createHold({
      customerAccountId: customer.id,
      merchantAccountId: merchant.id,
      amount: 15_000,
      currency: 'USD',
    });
    expect((await ledger.getAccount(customer.id)).balance).toBe(5_000);

    // Capture only $90 (remainder $60 returned to customer)
    const captured = await ledger.captureHold(hold.id, 9_000);
    expect(captured.status).toBe('CAPTURED');
    expect(captured.capturedAmount).toBe(9_000);

    expect((await ledger.getAccount(merchant.id)).balance).toBe(9_000);
    expect((await ledger.getAccount(customer.id)).balance).toBe(11_000); // $50 + $60 released
    expect((await ledger.getAccount('escrow_usd')).balance).toBe(0);
  });

  it('handles Void Hold releasing 100% of funds back to customer', async () => {
    const customer = await ledger.createAccount({
      ownerId: 'cust_v2_3',
      type: 'USER_WALLET',
      currency: 'USD',
      initialBalance: 10_000,
    });
    const merchant = await ledger.createAccount({
      ownerId: 'merch_v2_3',
      type: 'MERCHANT_WALLET',
      currency: 'USD',
    });

    const hold = await ledger.createHold({
      customerAccountId: customer.id,
      merchantAccountId: merchant.id,
      amount: 4_000,
      currency: 'USD',
    });
    expect((await ledger.getAccount(customer.id)).balance).toBe(6_000);

    const voided = await ledger.voidHold(hold.id);
    expect(voided.status).toBe('VOIDED');
    expect((await ledger.getAccount(customer.id)).balance).toBe(10_000);
    expect((await ledger.getAccount('escrow_usd')).balance).toBe(0);
  });

  it('executes partial and full refunds with over-refund defense', async () => {
    const customer = await ledger.createAccount({
      ownerId: 'cust_v2_4',
      type: 'USER_WALLET',
      currency: 'USD',
      initialBalance: 10_000,
    });
    const merchant = await ledger.createAccount({
      ownerId: 'merch_v2_4',
      type: 'MERCHANT_WALLET',
      currency: 'USD',
    });

    const tx = await ledger.transfer({
      fromAccountId: customer.id,
      toAccountId: merchant.id,
      amount: 6_000,
      currency: 'USD',
    });

    // Partial refund 1: $20
    const refund1 = await ledger.refundTransaction({
      transactionId: tx.id,
      amount: 2_000,
      reason: 'partial_return',
    });
    expect(refund1.amount).toBe(2_000);
    expect((await ledger.getAccount(customer.id)).balance).toBe(6_000);
    expect((await ledger.getAccount(merchant.id)).balance).toBe(4_000);

    // Over-refund attempt ($50 > remaining $40)
    await expect(
      ledger.refundTransaction({
        transactionId: tx.id,
        amount: 5_000,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Refund remaining $40
    const refund2 = await ledger.refundTransaction({
      transactionId: tx.id,
    });
    expect(refund2.amount).toBe(4_000);
    expect((await ledger.getAccount(customer.id)).balance).toBe(10_000);
    expect((await ledger.getAccount(merchant.id)).balance).toBe(0);

    // Further refunds fail because 100% refunded
    await expect(
      ledger.refundTransaction({
        transactionId: tx.id,
        amount: 100,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('executes multi-currency FX transfers with balanced contra accounts', async () => {
    const usdWallet = await ledger.createAccount({
      ownerId: 'user_us',
      type: 'USER_WALLET',
      currency: 'USD',
      initialBalance: 10_000, // $100 USD
    });
    const eurWallet = await ledger.createAccount({
      ownerId: 'user_eu',
      type: 'USER_WALLET',
      currency: 'EUR',
      initialBalance: 0,
    });

    // 1 USD = 0.92 EUR -> $100 USD = 92.00 EUR (9200 cents)
    const result = await ledger.fxTransfer({
      fromAccountId: usdWallet.id,
      toAccountId: eurWallet.id,
      fromAmount: 10_000,
      fromCurrency: 'USD',
      toCurrency: 'EUR',
      exchangeRate: 0.92,
      description: 'US to EU international remittance',
    });

    expect(result.toAmount).toBe(9_200);
    expect((await ledger.getAccount(usdWallet.id)).balance).toBe(0);
    expect((await ledger.getAccount(eurWallet.id)).balance).toBe(9_200);

    // Check system FX treasury balances
    const fxUsd = await ledger.getAccount('sys_fx_usd');
    const fxEur = await ledger.getAccount('sys_fx_eur');
    expect(fxUsd.balance).toBe(10_000);
    expect(fxEur.balance).toBe(-9_200); // Contra account
  });
});

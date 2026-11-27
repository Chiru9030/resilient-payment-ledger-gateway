import { randomUUID } from 'node:crypto';
import {
  ConcurrencyConflictError,
  InsufficientFundsError,
  NotFoundError,
  ValidationError,
} from '../shared/errors.js';
import type {
  Account,
  AccountType,
  Currency,
  LedgerTransaction,
  PaymentHold,
} from '../shared/types.js';
import type { TxContext } from '../storage/interface.js';

export const SUPPORTED_CURRENCIES: ReadonlySet<Currency> = new Set(['USD', 'EUR', 'GBP']);
export const CLIENT_CREABLE_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set([
  'USER_WALLET',
  'MERCHANT_WALLET',
  'REVENUE',
]);
const INTERNAL_SYSTEM_ACCOUNT_TYPES: ReadonlySet<AccountType> = new Set([
  'SYSTEM_TREASURY',
  'FX_TREASURY',
  'ESCROW_HOLD',
]);

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  currency: Currency;
  description?: string;
  referenceType?: LedgerTransaction['referenceType'];
  referenceId?: string;
}

export function validatePositiveAmount(amount: unknown): asserts amount is number {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new ValidationError('Amount must be a positive safe integer in minor units (cents)', {
      amount,
    });
  }
}

export function requireCurrency(currency: unknown, field = 'currency'): Currency {
  if (typeof currency !== 'string' || !SUPPORTED_CURRENCIES.has(currency as Currency)) {
    throw new ValidationError(`${field} must be one of USD, EUR, GBP`, { currency });
  }
  return currency as Currency;
}

export function requireNonEmptyString(val: unknown, field: string, maxLen = 256): string {
  if (typeof val !== 'string' || val.trim() === '' || val.length > maxLen) {
    throw new ValidationError(`${field} must be a non-empty string (max ${maxLen} chars)`);
  }
  return val.trim();
}

export function optionalString(val: unknown, field: string, fallback: string, maxLen = 512): string {
  if (val === undefined) return fallback;
  if (typeof val !== 'string' || val.trim() === '' || val.length > maxLen) {
    throw new ValidationError(`${field} must be a non-empty string (max ${maxLen} chars)`);
  }
  return val.trim();
}

export function assertClientAccount(acct: Account, role = 'operation'): void {
  if (INTERNAL_SYSTEM_ACCOUNT_TYPES.has(acct.type)) {
    throw new ValidationError(
      `Internal account '${acct.id}' (${acct.type}) cannot be targeted directly in ${role}`,
    );
  }
}

export async function enqueueOutboxEventInTx(
  tx: TxContext,
  eventType: string,
  data: Record<string, unknown>,
): Promise<void> {
  const endpoints = await tx.listActiveWebhookEndpointsForEvent(eventType);
  if (endpoints.length === 0) return;

  const now = new Date().toISOString();
  const payload = JSON.stringify({
    id: `evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    type: eventType,
    createdAt: now,
    data,
  });

  for (const ep of endpoints) {
    await tx.enqueueWebhookEvent({
      id: `whk_msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      endpointId: ep.id,
      eventType,
      payload,
      maxAttempts: 5,
      nextAttemptAt: now,
    });
  }
}

/**
 * Executes a double-entry transfer inside an existing ACID transaction context
 * and atomically enqueues outbox webhook events.
 */
export async function postDoubleEntryTransferInTx(
  tx: TxContext,
  input: TransferInput,
): Promise<LedgerTransaction> {
  validatePositiveAmount(input.amount);
  const fromAccountId = requireNonEmptyString(input.fromAccountId, 'fromAccountId', 128);
  const toAccountId = requireNonEmptyString(input.toAccountId, 'toAccountId', 128);
  const currency = requireCurrency(input.currency);
  const description = optionalString(input.description, 'description', 'Funds transfer');
  if (fromAccountId === toAccountId) {
    throw new ValidationError('Source and destination accounts must differ');
  }

  const accounts = await tx.getAccountsForUpdate([fromAccountId, toAccountId]);
  const fromAcct = accounts.find((a) => a.id === fromAccountId);
  const toAcct = accounts.find((a) => a.id === toAccountId);

  if (!fromAcct) throw new NotFoundError('Account', fromAccountId);
  if (!toAcct) throw new NotFoundError('Account', toAccountId);

  if (fromAcct.currency !== currency || toAcct.currency !== currency) {
    throw new ValidationError('Currency mismatch between accounts and transfer', {
      fromCurrency: fromAcct.currency,
      toCurrency: toAcct.currency,
      transferCurrency: currency,
    });
  }

  if (
    fromAcct.type !== 'SYSTEM_TREASURY' &&
    fromAcct.type !== 'FX_TREASURY' &&
    fromAcct.balance < input.amount
  ) {
    throw new InsufficientFundsError(fromAcct.id, fromAcct.balance, input.amount);
  }

  const newFromBalance = fromAcct.balance - input.amount;
  const newToBalance = toAcct.balance + input.amount;
  if (!Number.isSafeInteger(newFromBalance) || !Number.isSafeInteger(newToBalance)) {
    throw new ValidationError('Account balance would exceed maximum safe integer precision bounds');
  }

  const fromUpdated = await tx.updateAccountBalanceOCC(
    fromAcct.id,
    newFromBalance,
    fromAcct.version,
  );
  if (!fromUpdated) {
    throw new ConcurrencyConflictError(`OCC conflict updating account ${fromAcct.id}`);
  }

  const toUpdated = await tx.updateAccountBalanceOCC(toAcct.id, newToBalance, toAcct.version);
  if (!toUpdated) {
    throw new ConcurrencyConflictError(`OCC conflict updating account ${toAcct.id}`);
  }

  const txId = `txn_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const ledgerTx = await tx.insertTransaction({
    id: txId,
    referenceType: input.referenceType ?? 'TRANSFER',
    referenceId: input.referenceId ?? txId,
    description,
    entries: [
      {
        id: `ent_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        transactionId: txId,
        accountId: fromAcct.id,
        direction: 'DEBIT',
        amount: input.amount,
        currency,
        balanceAfter: newFromBalance,
      },
      {
        id: `ent_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        transactionId: txId,
        accountId: toAcct.id,
        direction: 'CREDIT',
        amount: input.amount,
        currency,
        balanceAfter: newToBalance,
      },
    ],
  });

  const debits = ledgerTx.entries
    .filter((e) => e.direction === 'DEBIT')
    .reduce((s, e) => s + e.amount, 0);
  const credits = ledgerTx.entries
    .filter((e) => e.direction === 'CREDIT')
    .reduce((s, e) => s + e.amount, 0);
  if (debits !== credits) {
    throw new Error(`Double-entry invariant violated: debits=${debits} credits=${credits}`);
  }

  const eventType =
    input.referenceType === 'DEPOSIT' ? 'wallet.deposit.succeeded' : 'transfer.succeeded';
  await enqueueOutboxEventInTx(tx, eventType, {
    transactionId: ledgerTx.id,
    referenceType: ledgerTx.referenceType,
    referenceId: ledgerTx.referenceId,
    fromAccountId: fromAcct.id,
    toAccountId: toAcct.id,
    amount: input.amount,
    currency,
  });

  return ledgerTx;
}

/**
 * Transitions an expired HELD authorization to EXPIRED and releases escrowed funds back to the customer.
 */
export async function expireAndReleaseHoldInTx(
  tx: TxContext,
  holdId: string,
): Promise<PaymentHold | null> {
  const hold = await tx.getHoldForUpdate(holdId);
  if (!hold || hold.status !== 'HELD' || new Date(hold.expiresAt).getTime() >= Date.now()) {
    return null;
  }

  const escrowId = `escrow_${hold.currency.toLowerCase()}`;
  await postDoubleEntryTransferInTx(tx, {
    fromAccountId: escrowId,
    toAccountId: hold.customerAccountId,
    amount: hold.amount,
    currency: hold.currency,
    referenceType: 'HOLD_VOID',
    referenceId: hold.id,
    description: `Auto-release expired hold of ${hold.amount} ${hold.currency}`,
  });

  const updated = await tx.updateHold(hold.id, 'EXPIRED', 0, null);
  await enqueueOutboxEventInTx(tx, 'payment_hold.expired', {
    holdId: hold.id,
    amount: hold.amount,
    currency: hold.currency,
  });
  return updated;
}

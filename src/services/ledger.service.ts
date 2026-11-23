import { randomUUID } from 'node:crypto';
import {
  ConcurrencyConflictError,
  InsufficientFundsError,
  InvalidStateError,
  NotFoundError,
  ValidationError,
} from '../shared/errors.js';
import type {
  Account,
  AccountType,
  Currency,
  HoldStatus,
  LedgerEntry,
  LedgerTransaction,
  PaymentHold,
  Refund,
} from '../shared/types.js';
import type { StorageAdapter, TxContext } from '../storage/interface.js';

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  currency: Currency;
  description?: string;
  referenceType?: LedgerTransaction['referenceType'];
  referenceId?: string;
}

export class LedgerService {
  private readonly maxOccRetries = 3;

  constructor(private readonly storage: StorageAdapter) {}

  private validateAmount(amount: number): void {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new ValidationError('Amount must be a positive integer in minor units (cents)', {
        amount,
      });
    }
  }

  async createAccount(input: {
    id?: string;
    ownerId: string;
    type: AccountType;
    currency: Currency;
    initialBalance?: number;
  }): Promise<Account> {
    if (!input.ownerId || input.ownerId.trim() === '') {
      throw new ValidationError('ownerId is required');
    }
    const initial = input.initialBalance ?? 0;
    if (!Number.isSafeInteger(initial) || initial < 0) {
      throw new ValidationError('initialBalance must be a non-negative integer in minor units');
    }

    const id = input.id ?? `acct_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    return this.storage.withTransaction(async (tx) => {
      return tx.createAccount({
        id,
        ownerId: input.ownerId,
        type: input.type,
        currency: input.currency,
        initialBalance: initial,
      });
    });
  }

  async getAccount(id: string): Promise<Account> {
    const acct = await this.storage.withTransaction((tx) => tx.getAccount(id));
    if (!acct) throw new NotFoundError('Account', id);
    return acct;
  }

  async listAccountEntries(accountId: string, limit = 50): Promise<LedgerEntry[]> {
    return this.storage.withTransaction(async (tx) => {
      const acct = await tx.getAccount(accountId);
      if (!acct) throw new NotFoundError('Account', accountId);
      return tx.listAccountEntries(accountId, limit);
    });
  }

  async deposit(
    accountId: string,
    amount: number,
    currency: Currency,
    description = 'Wallet deposit',
  ): Promise<LedgerTransaction> {
    this.validateAmount(amount);
    const treasuryId = `sys_treasury_${currency.toLowerCase()}`;

    return this.executeWithOccRetry(async (tx) => {
      let treasury = await tx.getAccount(treasuryId);
      if (!treasury) {
        treasury = await tx.createAccount({
          id: treasuryId,
          ownerId: 'system',
          type: 'SYSTEM_TREASURY',
          currency,
          initialBalance: 0,
        });
      }
      return this.postTransferInTx(tx, {
        fromAccountId: treasuryId,
        toAccountId: accountId,
        amount,
        currency,
        description,
        referenceType: 'DEPOSIT',
        referenceId: `dep_${randomUUID().slice(0, 12)}`,
      });
    });
  }

  async transfer(input: TransferInput): Promise<LedgerTransaction> {
    this.validateAmount(input.amount);
    if (input.fromAccountId === input.toAccountId) {
      throw new ValidationError('Source and destination accounts must differ');
    }

    return this.executeWithOccRetry((tx) => this.postTransferInTx(tx, input));
  }

  /**
   * Executes a double-entry transfer inside an existing ACID transaction context
   * and atomically enqueues outbox webhook events.
   */
  async postTransferInTx(tx: TxContext, input: TransferInput): Promise<LedgerTransaction> {
    this.validateAmount(input.amount);
    if (input.fromAccountId === input.toAccountId) {
      throw new ValidationError('Source and destination accounts must differ');
    }

    // Lock accounts in deterministic ID order to prevent deadlocks
    const accounts = await tx.getAccountsForUpdate([input.fromAccountId, input.toAccountId]);
    const fromAcct = accounts.find((a) => a.id === input.fromAccountId);
    const toAcct = accounts.find((a) => a.id === input.toAccountId);

    if (!fromAcct) throw new NotFoundError('Account', input.fromAccountId);
    if (!toAcct) throw new NotFoundError('Account', input.toAccountId);

    if (fromAcct.currency !== input.currency || toAcct.currency !== input.currency) {
      throw new ValidationError('Currency mismatch between accounts and transfer', {
        fromCurrency: fromAcct.currency,
        toCurrency: toAcct.currency,
        transferCurrency: input.currency,
      });
    }

    // System treasury and FX treasury accounts are contra-asset accounts allowed to go negative
    if (fromAcct.type !== 'SYSTEM_TREASURY' && fromAcct.type !== 'FX_TREASURY' && fromAcct.balance < input.amount) {
      throw new InsufficientFundsError(fromAcct.id, fromAcct.balance, input.amount);
    }

    const newFromBalance = fromAcct.balance - input.amount;
    const newToBalance = toAcct.balance + input.amount;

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
      description: input.description ?? 'Funds transfer',
      entries: [
        {
          id: `ent_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          transactionId: txId,
          accountId: fromAcct.id,
          direction: 'DEBIT',
          amount: input.amount,
          currency: input.currency,
          balanceAfter: newFromBalance,
        },
        {
          id: `ent_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          transactionId: txId,
          accountId: toAcct.id,
          direction: 'CREDIT',
          amount: input.amount,
          currency: input.currency,
          balanceAfter: newToBalance,
        },
      ],
    });

    // Double-entry invariant assertion
    const debits = ledgerTx.entries
      .filter((e) => e.direction === 'DEBIT')
      .reduce((s, e) => s + e.amount, 0);
    const credits = ledgerTx.entries
      .filter((e) => e.direction === 'CREDIT')
      .reduce((s, e) => s + e.amount, 0);
    if (debits !== credits) {
      throw new Error(`Double-entry invariant violated: debits=${debits} credits=${credits}`);
    }

    // Transactional Outbox: emit webhook event inside the same DB transaction
    const eventType =
      input.referenceType === 'DEPOSIT' ? 'wallet.deposit.succeeded' : 'transfer.succeeded';
    await this.enqueueOutboxInTx(tx, eventType, {
      transactionId: ledgerTx.id,
      referenceType: ledgerTx.referenceType,
      referenceId: ledgerTx.referenceId,
      fromAccountId: fromAcct.id,
      toAccountId: toAcct.id,
      amount: input.amount,
      currency: input.currency,
    });

    return ledgerTx;
  }

  async enqueueOutboxInTx(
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

  // ==========================================
  // V2: Cross-Currency FX Transfers
  // ==========================================
  async fxTransfer(input: {
    fromAccountId: string;
    toAccountId: string;
    fromAmount: number;
    fromCurrency: Currency;
    toCurrency: Currency;
    exchangeRate: number; // e.g. 1 USD = 0.92 EUR
    description?: string;
  }): Promise<{ fromTx: LedgerTransaction; toTx: LedgerTransaction; toAmount: number }> {
    this.validateAmount(input.fromAmount);
    if (input.fromCurrency === input.toCurrency) {
      throw new ValidationError('Base and target currencies must differ for FX transfer');
    }
    if (typeof input.exchangeRate !== 'number' || input.exchangeRate <= 0) {
      throw new ValidationError('Exchange rate must be a positive number');
    }

    const toAmount = Math.round(input.fromAmount * input.exchangeRate);
    if (toAmount <= 0) {
      throw new ValidationError('Calculated target amount must be at least 1 minor unit');
    }

    const fxBaseId = `sys_fx_${input.fromCurrency.toLowerCase()}`;
    const fxTargetId = `sys_fx_${input.toCurrency.toLowerCase()}`;
    const fxGroupId = `fx_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    return this.executeWithOccRetry(async (tx) => {
      // Ensure FX contra accounts exist
      let fxBase = await tx.getAccount(fxBaseId);
      if (!fxBase) {
        fxBase = await tx.createAccount({
          id: fxBaseId,
          ownerId: 'system',
          type: 'FX_TREASURY',
          currency: input.fromCurrency,
          initialBalance: 0,
        });
      }
      let fxTarget = await tx.getAccount(fxTargetId);
      if (!fxTarget) {
        fxTarget = await tx.createAccount({
          id: fxTargetId,
          ownerId: 'system',
          type: 'FX_TREASURY',
          currency: input.toCurrency,
          initialBalance: 0,
        });
      }

      // Leg 1: debit sender in fromCurrency, credit sys_fx_<fromCurrency>
      const fromTx = await this.postTransferInTx(tx, {
        fromAccountId: input.fromAccountId,
        toAccountId: fxBaseId,
        amount: input.fromAmount,
        currency: input.fromCurrency,
        referenceType: 'FX_TRANSFER',
        referenceId: fxGroupId,
        description: input.description ?? `FX Leg 1: ${input.fromAmount} ${input.fromCurrency}`,
      });

      // Leg 2: debit sys_fx_<toCurrency>, credit recipient in toCurrency
      const toTx = await this.postTransferInTx(tx, {
        fromAccountId: fxTargetId,
        toAccountId: input.toAccountId,
        amount: toAmount,
        currency: input.toCurrency,
        referenceType: 'FX_TRANSFER',
        referenceId: fxGroupId,
        description: input.description ?? `FX Leg 2: ${toAmount} ${input.toCurrency}`,
      });

      await this.enqueueOutboxInTx(tx, 'fx_transfer.completed', {
        fxGroupId,
        fromTxId: fromTx.id,
        toTxId: toTx.id,
        fromAmount: input.fromAmount,
        fromCurrency: input.fromCurrency,
        toAmount,
        toCurrency: input.toCurrency,
        exchangeRate: input.exchangeRate,
      });

      return { fromTx, toTx, toAmount };
    });
  }

  // ==========================================
  // V2: Authorize & Capture (Payment Holds)
  // ==========================================
  async createHold(input: {
    customerAccountId: string;
    merchantAccountId: string;
    amount: number;
    currency: Currency;
    timeoutSeconds?: number;
  }): Promise<PaymentHold> {
    this.validateAmount(input.amount);
    const holdId = `hld_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const escrowAccountId = `escrow_${input.currency.toLowerCase()}`;
    const timeoutSec = input.timeoutSeconds ?? 7 * 86400; // 7 days default
    const expiresAt = new Date(Date.now() + timeoutSec * 1000).toISOString();

    return this.executeWithOccRetry(async (tx) => {
      let escrow = await tx.getAccount(escrowAccountId);
      if (!escrow) {
        escrow = await tx.createAccount({
          id: escrowAccountId,
          ownerId: 'system',
          type: 'ESCROW_HOLD',
          currency: input.currency,
          initialBalance: 0,
        });
      }

      // Post transfer into escrow to guarantee funds availability
      await this.postTransferInTx(tx, {
        fromAccountId: input.customerAccountId,
        toAccountId: escrowAccountId,
        amount: input.amount,
        currency: input.currency,
        referenceType: 'AUTHORIZATION_HOLD',
        referenceId: holdId,
        description: `Authorization hold for ${input.amount} ${input.currency}`,
      });

      const hold = await tx.createHold({
        id: holdId,
        customerAccountId: input.customerAccountId,
        merchantAccountId: input.merchantAccountId,
        amount: input.amount,
        currency: input.currency,
        expiresAt,
      });

      await this.enqueueOutboxInTx(tx, 'payment_hold.created', {
        holdId: hold.id,
        amount: hold.amount,
        currency: hold.currency,
        expiresAt: hold.expiresAt,
      });

      return hold;
    });
  }

  async captureHold(holdId: string, captureAmount?: number): Promise<PaymentHold> {
    const escrowAccountId = (currency: Currency) => `escrow_${currency.toLowerCase()}`;

    return this.executeWithOccRetry(async (tx) => {
      const hold = await tx.getHold(holdId);
      if (!hold) throw new NotFoundError('PaymentHold', holdId);
      if (hold.status !== 'HELD') {
        throw new InvalidStateError(`Hold '${holdId}' cannot be captured in status '${hold.status}'`);
      }
      if (new Date(hold.expiresAt).getTime() < Date.now()) {
        await tx.updateHold(holdId, 'EXPIRED');
        throw new InvalidStateError(`Hold '${holdId}' has expired and cannot be captured`);
      }

      const toCapture = captureAmount ?? hold.amount;
      this.validateAmount(toCapture);
      if (toCapture > hold.amount) {
        throw new ValidationError(`Capture amount (${toCapture}) exceeds authorized amount (${hold.amount})`);
      }

      const escrowId = escrowAccountId(hold.currency);

      // Settle captured amount: debit escrow, credit merchant
      const captureTx = await this.postTransferInTx(tx, {
        fromAccountId: escrowId,
        toAccountId: hold.merchantAccountId,
        amount: toCapture,
        currency: hold.currency,
        referenceType: 'HOLD_CAPTURE',
        referenceId: hold.id,
        description: `Hold capture of ${toCapture} ${hold.currency}`,
      });

      // If partial capture, release uncaptured remainder back to customer
      const remainder = hold.amount - toCapture;
      if (remainder > 0) {
        await this.postTransferInTx(tx, {
          fromAccountId: escrowId,
          toAccountId: hold.customerAccountId,
          amount: remainder,
          currency: hold.currency,
          referenceType: 'HOLD_VOID',
          referenceId: hold.id,
          description: `Partial hold remainder release of ${remainder} ${hold.currency}`,
        });
      }

      const updated = await tx.updateHold(hold.id, 'CAPTURED', toCapture, captureTx.id);
      await this.enqueueOutboxInTx(tx, 'payment_hold.captured', {
        holdId: hold.id,
        capturedAmount: toCapture,
        releasedAmount: remainder,
        currency: hold.currency,
        transactionId: captureTx.id,
      });

      return updated;
    });
  }

  async voidHold(holdId: string): Promise<PaymentHold> {
    return this.executeWithOccRetry(async (tx) => {
      const hold = await tx.getHold(holdId);
      if (!hold) throw new NotFoundError('PaymentHold', holdId);
      if (hold.status !== 'HELD') {
        throw new InvalidStateError(`Hold '${holdId}' cannot be voided in status '${hold.status}'`);
      }

      const escrowId = `escrow_${hold.currency.toLowerCase()}`;

      // Release all held funds back to customer
      await this.postTransferInTx(tx, {
        fromAccountId: escrowId,
        toAccountId: hold.customerAccountId,
        amount: hold.amount,
        currency: hold.currency,
        referenceType: 'HOLD_VOID',
        referenceId: hold.id,
        description: `Full hold void of ${hold.amount} ${hold.currency}`,
      });

      const updated = await tx.updateHold(hold.id, 'VOIDED', 0, null);
      await this.enqueueOutboxInTx(tx, 'payment_hold.voided', {
        holdId: hold.id,
        amount: hold.amount,
        currency: hold.currency,
      });

      return updated;
    });
  }

  // ==========================================
  // V2: Refunds & Reversals Engine
  // ==========================================
  async refundTransaction(input: {
    transactionId: string;
    amount?: number;
    reason?: string;
  }): Promise<Refund> {
    return this.executeWithOccRetry(async (tx) => {
      const originalTx = await tx.getTransaction(input.transactionId);
      if (!originalTx) throw new NotFoundError('Transaction', input.transactionId);

      const debitEntry = originalTx.entries.find((e) => e.direction === 'DEBIT');
      const creditEntry = originalTx.entries.find((e) => e.direction === 'CREDIT');
      if (!debitEntry || !creditEntry) {
        throw new ValidationError('Original transaction does not have matching entries');
      }

      const originalAmount = debitEntry.amount;
      const currency = debitEntry.currency;

      // Check existing refunds
      const priorRefunds = await tx.listRefundsForTransaction(input.transactionId);
      const totalRefunded = priorRefunds.reduce((sum, r) => sum + r.amount, 0);

      const toRefund = input.amount ?? (originalAmount - totalRefunded);
      this.validateAmount(toRefund);

      if (totalRefunded + toRefund > originalAmount) {
        throw new ValidationError(
          `Refund amount (${toRefund}) exceeds remaining refundable amount (${originalAmount - totalRefunded})`,
        );
      }

      // Reversal transfer: debit the original recipient, credit the original sender
      const refundLedgerTx = await this.postTransferInTx(tx, {
        fromAccountId: creditEntry.accountId, // merchant
        toAccountId: debitEntry.accountId,    // customer
        amount: toRefund,
        currency,
        referenceType: 'REFUND',
        referenceId: input.transactionId,
        description: input.reason ?? `Refund for txn ${input.transactionId}`,
      });

      const refundId = `ref_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const refund = await tx.createRefund({
        id: refundId,
        originalTransactionId: input.transactionId,
        fromAccountId: creditEntry.accountId,
        toAccountId: debitEntry.accountId,
        amount: toRefund,
        currency,
        reason: input.reason ?? 'customer_requested',
        transactionId: refundLedgerTx.id,
      });

      await this.enqueueOutboxInTx(tx, 'payment.refunded', {
        refundId: refund.id,
        originalTransactionId: input.transactionId,
        amount: toRefund,
        currency,
        refundTransactionId: refundLedgerTx.id,
      });

      return refund;
    });
  }

  private async executeWithOccRetry<T>(fn: (tx: TxContext) => Promise<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      attempt++;
      try {
        return await this.storage.withTransaction(fn);
      } catch (err) {
        if (err instanceof ConcurrencyConflictError && attempt < this.maxOccRetries) {
          continue;
        }
        throw err;
      }
    }
  }
}


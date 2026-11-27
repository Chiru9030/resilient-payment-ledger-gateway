import { randomUUID } from 'node:crypto';
import {
  HoldExpiredError,
  InvalidStateError,
  NotFoundError,
  ValidationError,
} from '../shared/errors.js';
import { runWithOccRetry } from '../shared/retry.js';
import type {
  Account,
  AccountType,
  Currency,
  LedgerEntry,
  LedgerTransaction,
  PaymentHold,
  Refund,
  TransactionReferenceType,
} from '../shared/types.js';
import type { StorageAdapter, TxContext } from '../storage/interface.js';
import {
  assertClientAccount,
  CLIENT_CREABLE_ACCOUNT_TYPES,
  enqueueOutboxEventInTx,
  expireAndReleaseHoldInTx,
  optionalString,
  postDoubleEntryTransferInTx,
  requireCurrency,
  requireNonEmptyString,
  SUPPORTED_CURRENCIES,
  type TransferInput,
  validatePositiveAmount,
} from './transfer-core.js';

export {
  assertClientAccount,
  CLIENT_CREABLE_ACCOUNT_TYPES,
  optionalString,
  requireCurrency,
  requireNonEmptyString,
  SUPPORTED_CURRENCIES,
  type TransferInput,
};

const REFUNDABLE_REFERENCE_TYPES: ReadonlySet<TransactionReferenceType> = new Set([
  'TRANSFER',
  'INVOICE_PAYMENT',
  'SUBSCRIPTION_CHARGE',
  'HOLD_CAPTURE',
]);

export class LedgerService {
  private readonly maxOccRetries = 3;

  constructor(private readonly storage: StorageAdapter) {}

  private validateAmount(amount: unknown): asserts amount is number {
    validatePositiveAmount(amount);
  }

  async createAccount(input: {
    id?: string;
    ownerId: string;
    type: AccountType;
    currency: Currency;
    initialBalance?: number;
  }): Promise<Account> {
    const ownerId = requireNonEmptyString(input.ownerId, 'ownerId', 128);
    if (typeof input.type !== 'string' || !CLIENT_CREABLE_ACCOUNT_TYPES.has(input.type)) {
      throw new ValidationError(
        'Account type must be USER_WALLET, MERCHANT_WALLET, or REVENUE',
        { type: input.type },
      );
    }
    const currency = requireCurrency(input.currency);
    const initial = input.initialBalance ?? 0;
    if (typeof initial !== 'number' || !Number.isSafeInteger(initial) || initial < 0) {
      throw new ValidationError('initialBalance must be a non-negative safe integer in minor units');
    }

    const id =
      input.id !== undefined
        ? requireNonEmptyString(input.id, 'id', 128)
        : `acct_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    if (id.startsWith('sys_') || id.startsWith('escrow_')) {
      throw new ValidationError("Account ids beginning with 'sys_' or 'escrow_' are reserved for internal ledgers");
    }

    return this.storage.withTransaction(async (tx) => {
      return tx.createAccount({
        id,
        ownerId,
        type: input.type,
        currency,
        initialBalance: initial,
      });
    });
  }

  async getAccount(id: string): Promise<Account> {
    const accountId = requireNonEmptyString(id, 'accountId', 128);
    const acct = await this.storage.withTransaction((tx) => tx.getAccount(accountId));
    if (!acct) throw new NotFoundError('Account', accountId);
    return acct;
  }

  async listAccountEntries(accountId: string, limit = 50): Promise<LedgerEntry[]> {
    const cleanId = requireNonEmptyString(accountId, 'accountId', 128);
    return this.storage.withTransaction(async (tx) => {
      const acct = await tx.getAccount(cleanId);
      if (!acct) throw new NotFoundError('Account', cleanId);
      return tx.listAccountEntries(cleanId, limit);
    });
  }

  async deposit(
    accountId: string,
    amount: number,
    currency: Currency,
    description?: string,
  ): Promise<LedgerTransaction> {
    const cleanId = requireNonEmptyString(accountId, 'accountId', 128);
    const cleanCurrency = requireCurrency(currency);
    const cleanDesc = optionalString(description, 'description', 'Wallet deposit');
    this.validateAmount(amount);
    const treasuryId = `sys_treasury_${cleanCurrency.toLowerCase()}`;

    return this.executeWithOccRetry(async (tx) => {
      await tx.ensureSystemAccount({
        id: treasuryId,
        type: 'SYSTEM_TREASURY',
        currency: cleanCurrency,
      });
      const accounts = await tx.getAccountsForUpdate([cleanId, treasuryId]);
      const target = accounts.find((a) => a.id === cleanId);
      if (!target) throw new NotFoundError('Account', cleanId);
      assertClientAccount(target, 'deposit target');

      return this.postTransferInTx(tx, {
        fromAccountId: treasuryId,
        toAccountId: cleanId,
        amount,
        currency: cleanCurrency,
        description: cleanDesc,
        referenceType: 'DEPOSIT',
        referenceId: `dep_${randomUUID().slice(0, 12)}`,
      });
    });
  }

  async transfer(input: TransferInput): Promise<LedgerTransaction> {
    const fromAccountId = requireNonEmptyString(input.fromAccountId, 'fromAccountId', 128);
    const toAccountId = requireNonEmptyString(input.toAccountId, 'toAccountId', 128);
    const currency = requireCurrency(input.currency);
    const description = optionalString(input.description, 'description', 'Funds transfer');
    this.validateAmount(input.amount);
    if (fromAccountId === toAccountId) {
      throw new ValidationError('Source and destination accounts must differ');
    }

    return this.executeWithOccRetry(async (tx) => {
      const locked = await tx.getAccountsForUpdate([fromAccountId, toAccountId]);
      const fromAcct = locked.find((a) => a.id === fromAccountId);
      const toAcct = locked.find((a) => a.id === toAccountId);
      if (!fromAcct) throw new NotFoundError('Account', fromAccountId);
      if (!toAcct) throw new NotFoundError('Account', toAccountId);
      assertClientAccount(fromAcct, 'transfer source');
      assertClientAccount(toAcct, 'transfer destination');

      return this.postTransferInTx(tx, {
        fromAccountId,
        toAccountId,
        amount: input.amount,
        currency,
        description,
        referenceType: 'TRANSFER',
      });
    });
  }

  async postTransferInTx(tx: TxContext, input: TransferInput): Promise<LedgerTransaction> {
    return postDoubleEntryTransferInTx(tx, input);
  }

  async enqueueOutboxInTx(
    tx: TxContext,
    eventType: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    return enqueueOutboxEventInTx(tx, eventType, data);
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
    const fromAccountId = requireNonEmptyString(input.fromAccountId, 'fromAccountId', 128);
    const toAccountId = requireNonEmptyString(input.toAccountId, 'toAccountId', 128);
    const fromCurrency = requireCurrency(input.fromCurrency, 'fromCurrency');
    const toCurrency = requireCurrency(input.toCurrency, 'toCurrency');
    this.validateAmount(input.fromAmount);
    if (fromAccountId === toAccountId) {
      throw new ValidationError('Source and destination accounts must differ');
    }
    if (fromCurrency === toCurrency) {
      throw new ValidationError('Base and target currencies must differ for FX transfer');
    }
    if (
      typeof input.exchangeRate !== 'number' ||
      !Number.isFinite(input.exchangeRate) ||
      input.exchangeRate <= 0
    ) {
      throw new ValidationError('Exchange rate must be a finite positive number');
    }

    const toAmount = Math.round(input.fromAmount * input.exchangeRate);
    if (!Number.isSafeInteger(toAmount) || toAmount <= 0) {
      throw new ValidationError('Calculated target amount must be a positive safe integer');
    }
    const cleanDesc =
      input.description !== undefined ? optionalString(input.description, 'description', '') : undefined;

    const fxBaseId = `sys_fx_${fromCurrency.toLowerCase()}`;
    const fxTargetId = `sys_fx_${toCurrency.toLowerCase()}`;
    const fxGroupId = `fx_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    return this.executeWithOccRetry(async (tx) => {
      // Canonical ID order prevents PostgreSQL ON CONFLICT deadlocks on concurrent opposing FX legs.
      const fxSystemAccounts = [
        { id: fxBaseId, type: 'FX_TREASURY' as const, currency: fromCurrency },
        { id: fxTargetId, type: 'FX_TREASURY' as const, currency: toCurrency },
      ].sort((a, b) => a.id.localeCompare(b.id));
      for (const sysAcct of fxSystemAccounts) {
        await tx.ensureSystemAccount(sysAcct);
      }

      const participants = await tx.getAccountsForUpdate([fromAccountId, toAccountId, fxBaseId, fxTargetId]);
      const srcAcct = participants.find((a) => a.id === fromAccountId);
      const dstAcct = participants.find((a) => a.id === toAccountId);
      if (!srcAcct) throw new NotFoundError('Account', fromAccountId);
      if (!dstAcct) throw new NotFoundError('Account', toAccountId);
      assertClientAccount(srcAcct, 'FX source');
      assertClientAccount(dstAcct, 'FX destination');

      const fromTx = await this.postTransferInTx(tx, {
        fromAccountId,
        toAccountId: fxBaseId,
        amount: input.fromAmount,
        currency: fromCurrency,
        referenceType: 'FX_TRANSFER',
        referenceId: fxGroupId,
        description: cleanDesc ?? `FX Leg 1: ${input.fromAmount} ${fromCurrency}`,
      });

      const toTx = await this.postTransferInTx(tx, {
        fromAccountId: fxTargetId,
        toAccountId,
        amount: toAmount,
        currency: toCurrency,
        referenceType: 'FX_TRANSFER',
        referenceId: fxGroupId,
        description: cleanDesc ?? `FX Leg 2: ${toAmount} ${toCurrency}`,
      });

      await this.enqueueOutboxInTx(tx, 'fx_transfer.completed', {
        fxGroupId,
        fromTxId: fromTx.id,
        toTxId: toTx.id,
        fromAmount: input.fromAmount,
        fromCurrency,
        toAmount,
        toCurrency,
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
    const customerAccountId = requireNonEmptyString(input.customerAccountId, 'customerAccountId', 128);
    const merchantAccountId = requireNonEmptyString(input.merchantAccountId, 'merchantAccountId', 128);
    if (customerAccountId === merchantAccountId) {
      throw new ValidationError('Customer and merchant accounts must differ');
    }
    const currency = requireCurrency(input.currency);
    this.validateAmount(input.amount);

    const timeoutSec = input.timeoutSeconds ?? 7 * 86400; // 7 days default
    if (
      typeof timeoutSec !== 'number' ||
      !Number.isFinite(timeoutSec) ||
      timeoutSec <= 0 ||
      timeoutSec > 30 * 86400
    ) {
      throw new ValidationError('timeoutSeconds must be a finite number between 1 and 2592000');
    }

    const holdId = `hld_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const escrowAccountId = `escrow_${currency.toLowerCase()}`;
    const expiresAt = new Date(Date.now() + timeoutSec * 1000).toISOString();

    return this.executeWithOccRetry(async (tx) => {
      await tx.ensureSystemAccount({
        id: escrowAccountId,
        type: 'ESCROW_HOLD',
        currency,
      });
      const accounts = await tx.getAccountsForUpdate([customerAccountId, merchantAccountId, escrowAccountId]);
      const customer = accounts.find((a) => a.id === customerAccountId);
      const merchant = accounts.find((a) => a.id === merchantAccountId);
      if (!customer) throw new NotFoundError('Account', customerAccountId);
      if (!merchant) throw new NotFoundError('Account', merchantAccountId);
      assertClientAccount(customer, 'hold customer');
      assertClientAccount(merchant, 'hold merchant');

      if (merchant.currency !== currency) {
        throw new ValidationError('Merchant account currency mismatch', {
          merchantCurrency: merchant.currency,
          holdCurrency: currency,
        });
      }

      await this.postTransferInTx(tx, {
        fromAccountId: customerAccountId,
        toAccountId: escrowAccountId,
        amount: input.amount,
        currency,
        referenceType: 'AUTHORIZATION_HOLD',
        referenceId: holdId,
        description: `Authorization hold for ${input.amount} ${currency}`,
      });

      const hold = await tx.createHold({
        id: holdId,
        customerAccountId,
        merchantAccountId,
        amount: input.amount,
        currency,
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
    const cleanHoldId = requireNonEmptyString(holdId, 'holdId', 128);
    if (captureAmount !== undefined) {
      this.validateAmount(captureAmount);
    }
    const escrowAccountId = (currency: Currency) => `escrow_${currency.toLowerCase()}`;

    const nested = this.storage.inTransaction();
    let expiredDetected = false;

    const result = await this.executeWithOccRetry(async (tx) => {
      const hold = await tx.getHoldForUpdate(cleanHoldId);
      if (!hold) throw new NotFoundError('PaymentHold', cleanHoldId);
      if (hold.status !== 'HELD') {
        throw new InvalidStateError(`Hold '${cleanHoldId}' cannot be captured in status '${hold.status}'`);
      }
      if (new Date(hold.expiresAt).getTime() < Date.now()) {
        if (nested) {
          throw new HoldExpiredError(cleanHoldId);
        }
        await expireAndReleaseHoldInTx(tx, cleanHoldId);
        expiredDetected = true;
        return hold;
      }

      const toCapture = captureAmount ?? hold.amount;
      this.validateAmount(toCapture);
      if (toCapture > hold.amount) {
        throw new ValidationError(`Capture amount (${toCapture}) exceeds authorized amount (${hold.amount})`);
      }

      const escrowId = escrowAccountId(hold.currency);
      await tx.ensureSystemAccount({
        id: escrowId,
        type: 'ESCROW_HOLD',
        currency: hold.currency,
      });
      await tx.getAccountsForUpdate([escrowId, hold.merchantAccountId, hold.customerAccountId]);

      const captureTx = await this.postTransferInTx(tx, {
        fromAccountId: escrowId,
        toAccountId: hold.merchantAccountId,
        amount: toCapture,
        currency: hold.currency,
        referenceType: 'HOLD_CAPTURE',
        referenceId: hold.id,
        description: `Hold capture of ${toCapture} ${hold.currency}`,
      });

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

    if (expiredDetected) {
      throw new HoldExpiredError(cleanHoldId);
    }
    return result;
  }

  async voidHold(holdId: string): Promise<PaymentHold> {
    const cleanHoldId = requireNonEmptyString(holdId, 'holdId', 128);
    return this.executeWithOccRetry(async (tx) => {
      const hold = await tx.getHoldForUpdate(cleanHoldId);
      if (!hold) throw new NotFoundError('PaymentHold', cleanHoldId);
      if (hold.status !== 'HELD') {
        throw new InvalidStateError(`Hold '${cleanHoldId}' cannot be voided in status '${hold.status}'`);
      }

      const escrowId = `escrow_${hold.currency.toLowerCase()}`;
      await tx.ensureSystemAccount({
        id: escrowId,
        type: 'ESCROW_HOLD',
        currency: hold.currency,
      });
      await tx.getAccountsForUpdate([escrowId, hold.customerAccountId]);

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
    const transactionId = requireNonEmptyString(input.transactionId, 'transactionId', 128);
    if (input.amount !== undefined) {
      this.validateAmount(input.amount);
    }
    const reason = optionalString(input.reason, 'reason', `Refund for txn ${transactionId}`, 256);

    return this.executeWithOccRetry(async (tx) => {
      const originalTx = await tx.getTransactionForUpdate(transactionId);
      if (!originalTx) throw new NotFoundError('Transaction', transactionId);

      if (!REFUNDABLE_REFERENCE_TYPES.has(originalTx.referenceType)) {
        throw new InvalidStateError(
          `Transactions of type '${originalTx.referenceType}' cannot be refunded directly`,
          { referenceType: originalTx.referenceType },
        );
      }

      const debitEntry = originalTx.entries.find((e) => e.direction === 'DEBIT');
      const creditEntry = originalTx.entries.find((e) => e.direction === 'CREDIT');
      if (!debitEntry || !creditEntry) {
        throw new ValidationError('Original transaction does not have matching entries');
      }

      // For captured escrow settlements, return refunded funds to the originating customer, not escrow pool
      let refundRecipientAccountId = debitEntry.accountId;
      if (originalTx.referenceType === 'HOLD_CAPTURE') {
        const hold = await tx.getHoldForUpdate(originalTx.referenceId);
        if (!hold) throw new NotFoundError('PaymentHold', originalTx.referenceId);
        refundRecipientAccountId = hold.customerAccountId;
      }

      const originalAmount = debitEntry.amount;
      const currency = debitEntry.currency;

      const priorRefunds = await tx.listRefundsForTransaction(transactionId);
      const totalRefunded = priorRefunds.reduce((sum, r) => sum + r.amount, 0);

      const toRefund = input.amount ?? (originalAmount - totalRefunded);
      this.validateAmount(toRefund);

      if (totalRefunded + toRefund > originalAmount) {
        throw new ValidationError(
          `Refund amount (${toRefund}) exceeds remaining refundable amount (${originalAmount - totalRefunded})`,
        );
      }

      const refundLedgerTx = await this.postTransferInTx(tx, {
        fromAccountId: creditEntry.accountId, // merchant
        toAccountId: refundRecipientAccountId, // customer
        amount: toRefund,
        currency,
        referenceType: 'REFUND',
        referenceId: transactionId,
        description: reason,
      });

      const refundId = `ref_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const refund = await tx.createRefund({
        id: refundId,
        originalTransactionId: transactionId,
        fromAccountId: creditEntry.accountId,
        toAccountId: refundRecipientAccountId,
        amount: toRefund,
        currency,
        reason,
        transactionId: refundLedgerTx.id,
      });

      await this.enqueueOutboxInTx(tx, 'payment.refunded', {
        refundId: refund.id,
        originalTransactionId: transactionId,
        amount: toRefund,
        currency,
        refundTransactionId: refundLedgerTx.id,
      });

      return refund;
    });
  }

  private async executeWithOccRetry<T>(fn: (tx: TxContext) => Promise<T>): Promise<T> {
    return runWithOccRetry(this.storage, fn, this.maxOccRetries);
  }
}

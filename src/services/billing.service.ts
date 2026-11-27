import { randomUUID } from 'node:crypto';
import {
  InsufficientFundsError,
  InvalidStateError,
  NotFoundError,
  ValidationError,
} from '../shared/errors.js';
import { runWithOccRetry } from '../shared/retry.js';
import type { BillingInterval, Currency, Invoice, Subscription } from '../shared/types.js';
import type { StorageAdapter } from '../storage/interface.js';
import { assertClientAccount, LedgerService, requireCurrency, requireNonEmptyString } from './ledger.service.js';

const VALID_INTERVALS: ReadonlySet<BillingInterval> = new Set(['DAILY', 'WEEKLY', 'MONTHLY']);

function parseOptionalIso(val: unknown, field: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'string' || val.trim() === '' || Number.isNaN(Date.parse(val))) {
    throw new ValidationError(`${field} must be a valid ISO-8601 date string`);
  }
  return new Date(val).toISOString();
}

export class BillingService {
  constructor(
    private readonly storage: StorageAdapter,
    private readonly ledger: LedgerService,
  ) {}

  async createInvoice(input: {
    customerAccountId: string;
    merchantAccountId: string;
    amount: number;
    currency: Currency;
    description: string;
    dueAt?: string;
  }): Promise<Invoice> {
    const customerAccountId = requireNonEmptyString(input.customerAccountId, 'customerAccountId', 128);
    const merchantAccountId = requireNonEmptyString(input.merchantAccountId, 'merchantAccountId', 128);
    const currency = requireCurrency(input.currency);
    const description = requireNonEmptyString(input.description, 'description', 512);
    if (typeof input.amount !== 'number' || !Number.isSafeInteger(input.amount) || input.amount <= 0) {
      throw new ValidationError('Invoice amount must be a positive safe integer in minor units');
    }
    if (customerAccountId === merchantAccountId) {
      throw new ValidationError('Customer and merchant accounts must differ');
    }

    const dueAt = parseOptionalIso(input.dueAt, 'dueAt') ?? new Date(Date.now() + 7 * 86_400_000).toISOString();

    return this.storage.withTransaction(async (tx) => {
      const customer = await tx.getAccount(customerAccountId);
      if (!customer) throw new NotFoundError('Account', customerAccountId);
      const merchant = await tx.getAccount(merchantAccountId);
      if (!merchant) throw new NotFoundError('Account', merchantAccountId);
      assertClientAccount(customer, 'invoice customer');
      assertClientAccount(merchant, 'invoice merchant');
      if (customer.currency !== currency || merchant.currency !== currency) {
        throw new ValidationError('Invoice currency must match customer and merchant account currencies');
      }

      const invoice = await tx.createInvoice({
        id: `inv_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        customerAccountId,
        merchantAccountId,
        amount: input.amount,
        currency,
        description,
        dueAt,
      });

      await this.ledger.enqueueOutboxInTx(tx, 'invoice.created', {
        invoiceId: invoice.id,
        customerAccountId: invoice.customerAccountId,
        merchantAccountId: invoice.merchantAccountId,
        amount: invoice.amount,
        currency: invoice.currency,
      });

      return invoice;
    });
  }

  async getInvoice(id: string): Promise<Invoice> {
    const cleanId = requireNonEmptyString(id, 'invoiceId', 128);
    const inv = await this.storage.withTransaction((tx) => tx.getInvoice(cleanId));
    if (!inv) throw new NotFoundError('Invoice', cleanId);
    return inv;
  }

  async payInvoice(invoiceId: string): Promise<Invoice> {
    const cleanId = requireNonEmptyString(invoiceId, 'invoiceId', 128);
    return runWithOccRetry(this.storage, async (tx) => {
      const inv = await tx.getInvoiceForUpdate(cleanId);
      if (!inv) throw new NotFoundError('Invoice', cleanId);
      if (inv.status !== 'OPEN') {
        throw new InvalidStateError(`Invoice '${cleanId}' cannot be paid in status '${inv.status}'`, {
          status: inv.status,
        });
      }

      const ledgerTx = await this.ledger.postTransferInTx(tx, {
        fromAccountId: inv.customerAccountId,
        toAccountId: inv.merchantAccountId,
        amount: inv.amount,
        currency: inv.currency,
        description: `Payment for invoice ${inv.id}: ${inv.description}`,
        referenceType: 'INVOICE_PAYMENT',
        referenceId: inv.id,
      });

      const paid = await tx.updateInvoiceStatus(inv.id, 'PAID', ledgerTx.id, new Date().toISOString());

      await this.ledger.enqueueOutboxInTx(tx, 'invoice.paid', {
        invoiceId: paid.id,
        transactionId: ledgerTx.id,
        amount: paid.amount,
        currency: paid.currency,
      });

      return paid;
    });
  }

  async voidInvoice(invoiceId: string): Promise<Invoice> {
    const cleanId = requireNonEmptyString(invoiceId, 'invoiceId', 128);
    return this.storage.withTransaction(async (tx) => {
      const inv = await tx.getInvoiceForUpdate(cleanId);
      if (!inv) throw new NotFoundError('Invoice', cleanId);
      if (inv.status !== 'OPEN' && inv.status !== 'DRAFT') {
        throw new InvalidStateError(`Invoice '${cleanId}' cannot be voided in status '${inv.status}'`);
      }
      return tx.updateInvoiceStatus(inv.id, 'VOID');
    });
  }

  async createSubscription(input: {
    customerAccountId: string;
    merchantAccountId: string;
    planName: string;
    amount: number;
    currency: Currency;
    interval: BillingInterval;
    firstBillAt?: string;
  }): Promise<Subscription> {
    const customerAccountId = requireNonEmptyString(input.customerAccountId, 'customerAccountId', 128);
    const merchantAccountId = requireNonEmptyString(input.merchantAccountId, 'merchantAccountId', 128);
    const planName = requireNonEmptyString(input.planName, 'planName', 128);
    const currency = requireCurrency(input.currency);
    if (customerAccountId === merchantAccountId) {
      throw new ValidationError('Customer and merchant accounts must differ');
    }
    if (typeof input.amount !== 'number' || !Number.isSafeInteger(input.amount) || input.amount <= 0) {
      throw new ValidationError('Subscription amount must be a positive safe integer in minor units');
    }
    if (typeof input.interval !== 'string' || !VALID_INTERVALS.has(input.interval)) {
      throw new ValidationError('interval must be DAILY, WEEKLY, or MONTHLY', { interval: input.interval });
    }

    const firstBillAt =
      parseOptionalIso(input.firstBillAt, 'firstBillAt') ??
      this.advancePeriod(new Date().toISOString(), input.interval);

    return this.storage.withTransaction(async (tx) => {
      const customer = await tx.getAccount(customerAccountId);
      if (!customer) throw new NotFoundError('Account', customerAccountId);
      const merchant = await tx.getAccount(merchantAccountId);
      if (!merchant) throw new NotFoundError('Account', merchantAccountId);
      assertClientAccount(customer, 'subscription customer');
      assertClientAccount(merchant, 'subscription merchant');
      if (customer.currency !== currency || merchant.currency !== currency) {
        throw new ValidationError('Subscription currency must match customer and merchant account currencies');
      }

      const sub = await tx.createSubscription({
        id: `sub_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        customerAccountId,
        merchantAccountId,
        planName,
        amount: input.amount,
        currency,
        interval: input.interval,
        currentPeriodEnd: firstBillAt,
      });

      await this.ledger.enqueueOutboxInTx(tx, 'subscription.created', {
        subscriptionId: sub.id,
        planName: sub.planName,
        amount: sub.amount,
        currency: sub.currency,
      });

      return sub;
    });
  }

  async getSubscription(id: string): Promise<Subscription> {
    const cleanId = requireNonEmptyString(id, 'subscriptionId', 128);
    const sub = await this.storage.withTransaction((tx) => tx.getSubscription(cleanId));
    if (!sub) throw new NotFoundError('Subscription', cleanId);
    return sub;
  }

  async cancelSubscription(id: string): Promise<Subscription> {
    const cleanId = requireNonEmptyString(id, 'subscriptionId', 128);
    return this.storage.withTransaction(async (tx) => {
      const sub = await tx.getSubscription(cleanId);
      if (!sub) throw new NotFoundError('Subscription', cleanId);
      if (sub.status === 'CANCELED') return sub;
      const updated = await tx.cancelSubscription(cleanId);
      await this.ledger.enqueueOutboxInTx(tx, 'subscription.canceled', { subscriptionId: cleanId });
      return updated;
    });
  }

  /**
   * Processes all ACTIVE subscriptions due as of `asOfIso`.
   * Each subscription is atomically claimed with `FOR UPDATE SKIP LOCKED` inside
   * its own billing transaction so concurrent workers cannot double-bill a cycle.
   */
  async runBillingCycle(asOfIso = new Date().toISOString()): Promise<{
    processed: number;
    succeeded: string[];
    pastDue: string[];
    failed: Array<{ id: string; error: string }>;
  }> {
    const effectiveAsOf = parseOptionalIso(asOfIso, 'asOfIso') ?? new Date().toISOString();
    const dueSubs = await this.storage.withTransaction((tx) => tx.listDueSubscriptions(effectiveAsOf));
    const succeeded: string[] = [];
    const pastDue: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const sub of dueSubs) {
      try {
        const billed = await runWithOccRetry(this.storage, async (tx) => {
          const fresh = await tx.claimSubscriptionForBilling(sub.id, effectiveAsOf);
          if (!fresh) {
            return false;
          }

          await this.ledger.postTransferInTx(tx, {
            fromAccountId: fresh.customerAccountId,
            toAccountId: fresh.merchantAccountId,
            amount: fresh.amount,
            currency: fresh.currency,
            description: `Subscription renewal (${fresh.planName}) cycle #${fresh.cyclesBilled + 1}`,
            referenceType: 'SUBSCRIPTION_CHARGE',
            referenceId: `${fresh.id}_cycle_${fresh.cyclesBilled + 1}`,
          });

          const nextPeriodEnd = this.advancePeriod(fresh.currentPeriodEnd, fresh.interval);
          await tx.updateSubscriptionBilling(
            fresh.id,
            'ACTIVE',
            nextPeriodEnd,
            fresh.cyclesBilled + 1,
          );

          await this.ledger.enqueueOutboxInTx(tx, 'subscription.renewed', {
            subscriptionId: fresh.id,
            cycle: fresh.cyclesBilled + 1,
            nextPeriodEnd,
          });
          return true;
        });

        if (billed) {
          succeeded.push(sub.id);
        }
      } catch (err) {
        if (err instanceof InsufficientFundsError) {
          await this.storage.withTransaction(async (tx) => {
            const latest = await tx.claimSubscriptionForBilling(sub.id, effectiveAsOf);
            if (!latest) return;
            await tx.updateSubscriptionBilling(
              latest.id,
              'PAST_DUE',
              latest.currentPeriodEnd,
              latest.cyclesBilled,
            );
            await this.ledger.enqueueOutboxInTx(tx, 'subscription.payment_failed', {
              subscriptionId: latest.id,
              reason: 'insufficient_funds',
            });
          });
          pastDue.push(sub.id);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[billing] subscription ${sub.id} renewal error:`, msg);
          failed.push({ id: sub.id, error: msg });
        }
      }
    }

    return { processed: succeeded.length + pastDue.length + failed.length, succeeded, pastDue, failed };
  }

  private advancePeriod(isoDate: string, interval: BillingInterval): string {
    const d = new Date(isoDate);
    if (interval === 'DAILY') d.setUTCDate(d.getUTCDate() + 1);
    else if (interval === 'WEEKLY') d.setUTCDate(d.getUTCDate() + 7);
    else if (interval === 'MONTHLY') d.setUTCMonth(d.getUTCMonth() + 1);
    else throw new ValidationError('interval must be DAILY, WEEKLY, or MONTHLY');
    return d.toISOString();
  }
}

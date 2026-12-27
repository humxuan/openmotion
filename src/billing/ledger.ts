import { randomUUID } from 'node:crypto';
import { BillingError } from './errors.ts';
import type {
  BillingAccountRow, BillingStore, BillingTx, CreditLedgerRow, CreditLotRow, UsageEventRow, UsageHoldRow,
} from './store.ts';

export type CreditLotSource = 'plan_grant' | 'purchase' | 'bonus' | 'refund_restore' | 'admin_adjust' | 'trial_grant';

export interface GrantInput {
  workspaceId: string;
  amountMicro: number;
  source: CreditLotSource;
  idempotencyKey: string;
  expiresAt?: Date | null;
  orderId?: string | null;
  refType?: string | null;
  refId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface GrantResult {
  duplicate: boolean;
  lot: CreditLotRow | null;
  ledger: CreditLedgerRow;
}

export interface HoldInput {
  workspaceId: string;
  refType: string;
  refId: string;
  amountMicro: number;
  idempotencyKey: string;
  expiresAt?: Date;
  metadata?: Record<string, unknown>;
}

export interface HoldResult {
  duplicate: boolean;
  hold: UsageHoldRow;
  account: BillingAccountRow;
}

export interface ReleaseInput {
  workspaceId: string;
  holdId?: string;
  refType?: string;
  refId?: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface SettleInput {
  workspaceId: string;
  holdId?: string;
  refType?: string;
  refId?: string;
  actualMicro: number;
  idempotencyKey: string;
  usageEvent?: {
    userId?: string | null;
    jobId?: string | null;
    provider: string;
    model?: string | null;
    modality: string;
    metric: string;
    quantity: number;
    unit: string;
    unitPriceCredits: number;
    providerCostMinor?: number | null;
    idempotencyKey: string;
  };
}

export interface SettleResult {
  duplicate: boolean;
  hold: UsageHoldRow | null;
  ledger: CreditLedgerRow | null;
  charged: number;
  debtMicro: number;
  account: BillingAccountRow;
}

export interface AdjustResult {
  duplicate: boolean;
  ledger: CreditLedgerRow;
  account: BillingAccountRow;
}

export interface ExpireResult {
  expiredMicro: number;
  reclaimedLots: number;
  reclaimedHolds: number;
}

export interface LedgerOptions {
  now?: () => Date;
  defaultHoldTtlMs?: number;
}

const DEFAULT_HOLD_TTL_MS = 15 * 60_000;

/**
 * The single authoritative credit ledger.
 *
 * Invariants enforced after every mutation inside the transaction:
 * 1. `billing_accounts.balance == SUM(credit_ledger.delta)` for the workspace.
 * 2. `0 <= billing_accounts.held <= billing_accounts.balance`.
 * 3. `SUM(credit_lots.remaining) == billing_accounts.balance`.
 * 4. Every ledger entry has a unique idempotency key; repeated operations are no-ops.
 */
export class LedgerService {
  private readonly store: BillingStore;
  private readonly nowFn: () => Date;
  private readonly holdTtlMs: number;

  constructor(store: BillingStore, options: LedgerOptions = {}) {
    this.store = store;
    this.nowFn = options.now ?? (() => new Date());
    this.holdTtlMs = options.defaultHoldTtlMs ?? DEFAULT_HOLD_TTL_MS;
  }

  private now(): Date {
    return this.nowFn();
  }

  async getAccount(workspaceId: string): Promise<BillingAccountRow> {
    return this.store.transaction(async (tx) => this.requireAccount(tx, workspaceId));
  }

  private async requireAccount(tx: BillingTx, workspaceId: string, lock = true): Promise<BillingAccountRow> {
    const account = await tx.getAccount(workspaceId, { create: true, lock });
    if (!account) throw new BillingError('billing_unavailable', 'Billing account could not be created.');
    return account;
  }

  async verifyInvariants(tx: BillingTx, workspaceId: string): Promise<void> {
    const account = await tx.getAccount(workspaceId, { create: false, lock: false });
    if (!account) throw new Error(`LEDGER_INVARIANT: billing account missing for ${workspaceId}`);
    const ledgerSum = await tx.sumLedger(workspaceId);
    if (ledgerSum !== account.balance) {
      throw new Error(`LEDGER_INVARIANT: balance ${account.balance} != ledger sum ${ledgerSum} for ${workspaceId}`);
    }
    if (account.held < 0 || account.balance < 0) {
      throw new Error(`LEDGER_INVARIANT: negative balance/held for ${workspaceId}`);
    }
    if (account.held > account.balance) {
      throw new Error(`LEDGER_INVARIANT: held ${account.held} exceeds balance ${account.balance} for ${workspaceId}`);
    }
    const lots = await tx.listLots(workspaceId);
    const remaining = lots.reduce((sum, lot) => sum + lot.remaining, 0);
    if (remaining !== account.balance) {
      throw new Error(`LEDGER_INVARIANT: lot remaining ${remaining} != balance ${account.balance} for ${workspaceId}`);
    }
  }

  private async spendFromLots(tx: BillingTx, workspaceId: string, amount: number, at: Date): Promise<string | null> {
    if (amount <= 0) return null;
    const lots = await tx.listSpendableLots(workspaceId, at);
    let remaining = amount;
    let singleLotId: string | null = null;
    let touched = 0;
    for (const lot of lots) {
      if (remaining <= 0) break;
      const take = Math.min(lot.remaining, remaining);
      if (take <= 0) continue;
      await tx.updateLot(lot.id, { remaining: lot.remaining - take });
      remaining -= take;
      touched += 1;
      singleLotId = lot.id;
    }
    if (remaining > 0) {
      throw new Error(`LEDGER_INVARIANT: insufficient lot balance while consuming ${amount} (short ${remaining})`);
    }
    return touched === 1 ? singleLotId : null;
  }

  async grant(input: GrantInput): Promise<GrantResult> {
    return this.store.transaction(tx => this.grantInTx(tx, input));
  }

  /** Grant inside an existing transaction (used by payment fulfillment). */
  async grantInTx(tx: BillingTx, input: GrantInput): Promise<GrantResult> {
    if (!Number.isFinite(input.amountMicro) || input.amountMicro <= 0) {
      throw new BillingError('invalid_billing_argument', 'Grant amount must be a positive integer in micro-credits.');
    }
    const amount = Math.round(input.amountMicro);
    const existing = await tx.findLedgerByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      const lot = existing.lotId ? await tx.getLot(existing.lotId) : null;
      return { duplicate: true, lot, ledger: existing };
    }
    const account = await this.requireAccount(tx, input.workspaceId);
    if (account.status === 'closed') {
      throw new BillingError('billing_account_restricted', 'Cannot grant credits to a closed billing account.');
    }
    const lot = await tx.insertLot({
      workspaceId: input.workspaceId,
      source: input.source,
      amount,
      remaining: amount,
      expiresAt: input.expiresAt ?? null,
      orderId: input.orderId ?? null,
      metadata: input.metadata ?? {},
    });
    const balanceAfter = account.balance + amount;
    const ledger = await tx.insertLedger({
      workspaceId: input.workspaceId,
      lotId: lot.id,
      delta: amount,
      balanceAfter,
      entryType: input.source === 'admin_adjust' ? 'adjust' : 'grant',
      refType: input.refType ?? (input.orderId ? 'payment_order' : 'admin'),
      refId: input.refId ?? input.orderId ?? null,
      idempotencyKey: input.idempotencyKey,
    });
    await tx.updateAccount(input.workspaceId, { balance: balanceAfter });
    await this.verifyInvariants(tx, input.workspaceId);
    return { duplicate: false, lot, ledger };
  }

  async hold(input: HoldInput): Promise<HoldResult> {
    const amount = Math.round(input.amountMicro);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BillingError('invalid_billing_argument', 'Hold amount must be a non-negative integer in micro-credits.');
    }
    const at = this.now();
    return this.store.transaction(async (tx) => {
      const existingHold = await tx.findActiveHold(input.workspaceId, input.refType, input.refId);
      if (existingHold) {
        const account = await this.requireAccount(tx, input.workspaceId, false);
        return { duplicate: true, hold: existingHold, account };
      }
      const account = await this.requireAccount(tx, input.workspaceId);
      if (account.status !== 'active') {
        throw new BillingError('billing_account_restricted', `Billing account status is '${account.status}'; new holds are blocked.`);
      }
      const available = account.balance - account.held;
      if (amount > available) {
        throw new BillingError(
          'insufficient_credits',
          `Insufficient credits: need ${amount} micro-credits, available ${available} micro-credits.`,
        );
      }
      const hold = await tx.insertHold({
        workspaceId: input.workspaceId,
        refType: input.refType,
        refId: input.refId,
        amountCredits: amount,
        status: 'held',
        expiresAt: input.expiresAt ?? new Date(at.getTime() + this.holdTtlMs),
        metadata: input.metadata ?? {},
      });
      const ledger = await tx.insertLedger({
        workspaceId: input.workspaceId,
        lotId: null,
        delta: 0,
        balanceAfter: account.balance,
        entryType: 'hold',
        refType: input.refType,
        refId: input.refId,
        idempotencyKey: `hold:${hold.id}`,
      });
      void ledger;
      const updated = await tx.updateAccount(input.workspaceId, { held: account.held + amount });
      await this.verifyInvariants(tx, input.workspaceId);
      return { duplicate: false, hold, account: updated };
    });
  }

  private async findHold(tx: BillingTx, input: {
    workspaceId: string;
    holdId?: string;
    refType?: string;
    refId?: string;
  }): Promise<UsageHoldRow | null> {
    if (input.holdId) {
      const hold = await tx.getHold(input.holdId);
      if (hold && hold.workspaceId === input.workspaceId) return hold;
      return null;
    }
    if (input.refType && input.refId) {
      return tx.findActiveHold(input.workspaceId, input.refType, input.refId);
    }
    return null;
  }

  async release(input: ReleaseInput): Promise<UsageHoldRow | null> {
    return this.store.transaction(async (tx) => {
      if (input.idempotencyKey) {
        const existing = await tx.findLedgerByIdempotencyKey(input.idempotencyKey);
        if (existing) {
          const holdId = existing.refId;
          if (holdId) return tx.getHold(holdId);
          return null;
        }
      }
      const hold = await this.findHold(tx, input);
      if (!hold) return null;
      if (hold.status !== 'held') return hold;
      const account = await this.requireAccount(tx, input.workspaceId);
      const nextHeld = Math.max(0, account.held - hold.amountCredits);
      const updatedHold = await tx.updateHold(hold.id, { status: 'released' });
      await tx.insertLedger({
        workspaceId: input.workspaceId,
        lotId: null,
        delta: 0,
        balanceAfter: account.balance,
        entryType: 'release',
        refType: hold.refType,
        refId: hold.refId,
        idempotencyKey: input.idempotencyKey ?? `release:${hold.id}`,
      });
      await tx.updateAccount(input.workspaceId, { held: nextHeld });
      await this.verifyInvariants(tx, input.workspaceId);
      return updatedHold;
    });
  }

  async settle(input: SettleInput): Promise<SettleResult> {
    const actual = Math.max(0, Math.round(input.actualMicro));
    const at = this.now();
    return this.store.transaction(async (tx) => {
      const existingLedger = await tx.findLedgerByIdempotencyKey(input.idempotencyKey);
      if (existingLedger) {
        const account = await this.requireAccount(tx, input.workspaceId, false);
        const hold = await this.findHold(tx, input);
        return {
          duplicate: true,
          hold,
          ledger: existingLedger,
          charged: Math.max(0, -existingLedger.delta),
          debtMicro: 0,
          account,
        };
      }
      const hold = await this.findHold(tx, input);
      if (!hold) {
        const account = await this.requireAccount(tx, input.workspaceId, false);
        throw new BillingError('hold_not_found', 'No active hold found for settlement.');
      }
      if (hold.status !== 'held') {
        const account = await this.requireAccount(tx, input.workspaceId, false);
        return { duplicate: true, hold, ledger: null, charged: 0, debtMicro: 0, account };
      }
      const account = await this.requireAccount(tx, input.workspaceId);
      const nextHeld = Math.max(0, account.held - hold.amountCredits);
      // Releasing the hold exposes available balance; actual may exceed the hold up to that limit.
      const maxCharge = Math.max(0, account.balance - nextHeld);
      const charge = Math.min(actual, maxCharge);
      const lotId = await this.spendFromLots(tx, input.workspaceId, charge, at);
      const balanceAfter = account.balance - charge;
      const updatedHold = await tx.updateHold(hold.id, { status: 'settled', amountCredits: charge });
      const ledger = await tx.insertLedger({
        workspaceId: input.workspaceId,
        lotId,
        delta: -charge,
        balanceAfter,
        entryType: 'settle',
        refType: hold.refType,
        refId: hold.refId,
        idempotencyKey: input.idempotencyKey,
      });
      const nextStatus = actual > charge ? 'restricted' : account.status;
      // `spend_used_minor` is a bigint in cash minor units while provider costs are
      // recorded per token/second (fractional minor). Accumulate conservatively with
      // ceil so cost caps are never undercounted and the bigint column stays integral.
      const rawCostMinor = Number(input.usageEvent?.providerCostMinor ?? 0);
      const costMinor = Number.isFinite(rawCostMinor) && rawCostMinor > 0 ? Math.ceil(rawCostMinor) : 0;
      const spendReset = !account.spendPeriodStart || at.getTime() - account.spendPeriodStart.getTime() >= 24 * 60 * 60_000;
      const nextSpendUsed = costMinor > 0
        ? Math.round((spendReset ? 0 : account.spendUsedMinor) + costMinor)
        : account.spendUsedMinor;
      const updatedAccount = await tx.updateAccount(input.workspaceId, {
        balance: balanceAfter,
        held: nextHeld,
        spendUsedMinor: nextSpendUsed,
        spendPeriodStart: costMinor > 0 ? (spendReset ? at : account.spendPeriodStart ?? at) : account.spendPeriodStart,
        ...(nextStatus !== account.status ? { status: nextStatus } : {}),
      });
      if (input.usageEvent) {
        await tx.insertUsageEvent({
          workspaceId: input.workspaceId,
          userId: input.usageEvent.userId ?? null,
          jobId: input.usageEvent.jobId ?? hold.refId,
          provider: input.usageEvent.provider,
          model: input.usageEvent.model ?? null,
          modality: input.usageEvent.modality,
          metric: input.usageEvent.metric,
          quantity: String(input.usageEvent.quantity),
          unit: input.usageEvent.unit,
          unitPriceCredits: String(input.usageEvent.unitPriceCredits),
          amountCredits: charge,
          providerCostMinor: input.usageEvent.providerCostMinor === undefined || input.usageEvent.providerCostMinor === null
            ? null
            : String(input.usageEvent.providerCostMinor),
          status: 'settled',
          idempotencyKey: input.usageEvent.idempotencyKey,
        });
      }
      await this.verifyInvariants(tx, input.workspaceId);
      return {
        duplicate: false,
        hold: updatedHold,
        ledger,
        charged: charge,
        debtMicro: actual - charge,
        account: updatedAccount,
      };
    });
  }

  async refund(input: {
    workspaceId: string;
    amountMicro: number;
    idempotencyKey: string;
    refType?: string;
    refId?: string;
  }): Promise<AdjustResult> {
    const requested = Math.max(0, Math.round(input.amountMicro));
    return this.store.transaction(async (tx) => {
      const existing = await tx.findLedgerByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        const account = await this.requireAccount(tx, input.workspaceId, false);
        return { duplicate: true, ledger: existing, account };
      }
      const account = await this.requireAccount(tx, input.workspaceId);
      const available = account.balance - account.held;
      const reclaim = Math.min(requested, available);
      const lotId = await this.spendFromLots(tx, input.workspaceId, reclaim, this.now());
      const balanceAfter = account.balance - reclaim;
      const ledger = await tx.insertLedger({
        workspaceId: input.workspaceId,
        lotId,
        delta: -reclaim,
        balanceAfter,
        entryType: 'refund',
        refType: input.refType ?? 'refund',
        refId: input.refId ?? null,
        idempotencyKey: input.idempotencyKey,
      });
      const updated = await tx.updateAccount(input.workspaceId, { balance: balanceAfter });
      await this.verifyInvariants(tx, input.workspaceId);
      return { duplicate: false, ledger, account: updated };
    });
  }

  /**
   * Reclaim unspent credits originating from a specific payment order (refund clawback).
   * Never touches held credits; already consumed or expired credits are left as-is.
   */
  async refundOrder(input: {
    workspaceId: string;
    orderId: string;
    maxMicro: number;
    idempotencyKey: string;
    refType?: string;
    refId?: string;
  }): Promise<{ duplicate: boolean; reclaimedMicro: number; ledger: CreditLedgerRow }> {
    const requested = Math.max(0, Math.round(input.maxMicro));
    return this.store.transaction(async (tx) => {
      const existing = await tx.findLedgerByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        return { duplicate: true, reclaimedMicro: Math.max(0, -existing.delta), ledger: existing };
      }
      const account = await this.requireAccount(tx, input.workspaceId);
      const available = Math.max(0, account.balance - account.held);
      const initialBudget = Math.min(requested, available);
      let budget = initialBudget;
      const lots = (await tx.listLotsByOrder(input.orderId))
        .filter(lot => lot.workspaceId === input.workspaceId && lot.remaining > 0)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      let touched = 0;
      let singleLotId: string | null = null;
      for (const lot of lots) {
        if (budget <= 0) break;
        const take = Math.min(lot.remaining, budget);
        if (take <= 0) continue;
        await tx.updateLot(lot.id, { remaining: lot.remaining - take });
        budget -= take;
        touched += 1;
        singleLotId = lot.id;
      }
      const reclaimed = initialBudget - budget;
      const balanceAfter = account.balance - reclaimed;
      const ledger = await tx.insertLedger({
        workspaceId: input.workspaceId,
        lotId: touched === 1 ? singleLotId : null,
        delta: -reclaimed,
        balanceAfter,
        entryType: 'refund',
        refType: input.refType ?? 'refund',
        refId: input.refId ?? null,
        idempotencyKey: input.idempotencyKey,
      });
      await tx.updateAccount(input.workspaceId, { balance: balanceAfter });
      await this.verifyInvariants(tx, input.workspaceId);
      return { duplicate: false, reclaimedMicro: reclaimed, ledger };
    });
  }

  async adjust(input: {
    workspaceId: string;
    amountMicro: number; // positive adds, negative deducts
    idempotencyKey: string;
    refType?: string;
    refId?: string;
    reason?: string;
    expiresAt?: Date | null;
  }): Promise<AdjustResult> {
    const amount = Math.round(input.amountMicro);
    if (!Number.isFinite(amount) || amount === 0) {
      throw new BillingError('invalid_billing_argument', 'Adjustment amount must be a non-zero integer in micro-credits.');
    }
    if (amount > 0) {
      const granted = await this.grant({
        workspaceId: input.workspaceId,
        amountMicro: amount,
        source: 'admin_adjust',
        idempotencyKey: input.idempotencyKey,
        expiresAt: input.expiresAt ?? null,
        refType: input.refType ?? 'admin',
        refId: input.refId ?? null,
        metadata: input.reason ? { reason: input.reason } : {},
      });
      const account = await this.getAccount(input.workspaceId);
      return { duplicate: granted.duplicate, ledger: granted.ledger, account };
    }
    const requested = -amount;
    return this.store.transaction(async (tx) => {
      const existing = await tx.findLedgerByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        const account = await this.requireAccount(tx, input.workspaceId, false);
        return { duplicate: true, ledger: existing, account };
      }
      const account = await this.requireAccount(tx, input.workspaceId);
      const available = account.balance - account.held;
      if (requested > available) {
        throw new BillingError('insufficient_credits', 'Adjustment exceeds available credits.');
      }
      const lotId = await this.spendFromLots(tx, input.workspaceId, requested, this.now());
      const balanceAfter = account.balance - requested;
      const ledger = await tx.insertLedger({
        workspaceId: input.workspaceId,
        lotId,
        delta: -requested,
        balanceAfter,
        entryType: 'adjust',
        refType: input.refType ?? 'admin',
        refId: input.refId ?? null,
        idempotencyKey: input.idempotencyKey,
      });
      const updated = await tx.updateAccount(input.workspaceId, { balance: balanceAfter });
      await this.verifyInvariants(tx, input.workspaceId);
      return { duplicate: false, ledger, account: updated };
    });
  }

  /** Expire and reclaim time-limited lots; never breaks outstanding holds. */
  async expireDueLots(now = this.now()): Promise<ExpireResult> {
    return this.store.transaction(async (tx) => {
      const dueLots = await tx.listExpiredLots(now);
      let expiredMicro = 0;
      let reclaimedLots = 0;
      for (const lot of dueLots) {
        const account = await this.requireAccount(tx, lot.workspaceId);
        const available = account.balance - account.held;
        const expirable = Math.min(lot.remaining, available);
        if (expirable <= 0) continue;
        // Include the pre-reclaim remaining amount so a partial reclaim (while holds
        // are outstanding) can be retried after those holds release.
        const key = `expire:${lot.id}:${lot.remaining}`;
        const existing = await tx.findLedgerByIdempotencyKey(key);
        if (existing) continue;
        const remaining = lot.remaining - expirable;
        await tx.updateLot(lot.id, { remaining });
        const balanceAfter = account.balance - expirable;
        await tx.insertLedger({
          workspaceId: lot.workspaceId,
          lotId: lot.id,
          delta: -expirable,
          balanceAfter,
          entryType: 'expire',
          refType: 'credit_lot',
          refId: lot.id,
          idempotencyKey: key,
        });
        await tx.updateAccount(lot.workspaceId, { balance: balanceAfter });
        await this.verifyInvariants(tx, lot.workspaceId);
        expiredMicro += expirable;
        reclaimedLots += 1;
      }
      return { expiredMicro, reclaimedLots, reclaimedHolds: 0 };
    });
  }

  /** Release holds past their TTL (e.g. abandoned/worker-crashed jobs). */
  async expireStaleHolds(now = this.now()): Promise<number> {
    const holds = await this.store.transaction(async (tx) => {
      const due = await tx.listExpiredHolds(now);
      for (const hold of due) {
        if (hold.status !== 'held') continue;
        const account = await tx.getAccount(hold.workspaceId, { create: false, lock: true });
        if (!account) continue;
        const nextHeld = Math.max(0, account.held - hold.amountCredits);
        await tx.updateHold(hold.id, { status: 'released' });
        const key = `expire_hold:${hold.id}`;
        const existing = await tx.findLedgerByIdempotencyKey(key);
        if (!existing) {
          await tx.insertLedger({
            workspaceId: hold.workspaceId,
            lotId: null,
            delta: 0,
            balanceAfter: account.balance,
            entryType: 'release',
            refType: hold.refType,
            refId: hold.refId,
            idempotencyKey: key,
          });
        }
        await tx.updateAccount(hold.workspaceId, { held: nextHeld });
        await this.verifyInvariants(tx, hold.workspaceId);
      }
      return due.length;
    });
    return holds;
  }

  async listLedger(workspaceId: string, options: { limit: number; offset: number }): Promise<CreditLedgerRow[]> {
    return this.store.transaction(tx => tx.listLedger(workspaceId, options));
  }

  async listLots(workspaceId: string, options?: { limit: number; offset: number }): Promise<CreditLotRow[]> {
    return this.store.transaction(tx => tx.listLots(workspaceId, options));
  }

  async listUsage(workspaceId: string, options: { limit: number; offset: number; modality?: string; from?: Date; to?: Date }): Promise<UsageEventRow[]> {
    return this.store.transaction(tx => tx.listUsageEvents(workspaceId, options));
  }

  /** Test helper: full ledger snapshot for invariant assertions. */
  async snapshot(workspaceId: string): Promise<{
    account: BillingAccountRow;
    ledger: CreditLedgerRow[];
    lots: CreditLotRow[];
  }> {
    return this.store.transaction(async (tx) => {
      const account = await this.requireAccount(tx, workspaceId, false);
      const ledger = await tx.listLedger(workspaceId, { limit: 10_000, offset: 0 });
      const lots = await tx.listLots(workspaceId);
      return { account, ledger, lots };
    });
  }
}

export function newIdempotencyKey(prefix: string): string {
  return `${prefix}:${randomUUID()}`;
}

import { randomUUID } from 'node:crypto';
import type {
  BillingAccountRow, BillingStore, BillingTx, CreditLedgerRow, CreditLotRow, CreditPackRow,
  ModelCatalogRow, NewCreditLedger, NewCreditLot, NewCreditPack, NewPlan, NewPricingRow,
  NewSubscription, NewUsageEvent, NewUsageHold, PlanRow, PricingRow, SubscriptionRow,
  UsageEventRow, UsageHoldRow,
} from './store.ts';

interface MemoryState {
  accounts: Map<string, BillingAccountRow>;
  ledger: CreditLedgerRow[];
  lots: CreditLotRow[];
  holds: UsageHoldRow[];
  usageEvents: UsageEventRow[];
  plans: PlanRow[];
  creditPacks: CreditPackRow[];
  subscriptions: SubscriptionRow[];
  pricing: PricingRow[];
  models: ModelCatalogRow[];
}

function emptyState(): MemoryState {
  return {
    accounts: new Map(),
    ledger: [],
    lots: [],
    holds: [],
    usageEvents: [],
    plans: [],
    creditPacks: [],
    subscriptions: [],
    pricing: [],
    models: [],
  };
}

function cloneState(state: MemoryState): MemoryState {
  const accounts = new Map<string, BillingAccountRow>();
  for (const [key, value] of state.accounts) accounts.set(key, structuredClone(value));
  return {
    accounts,
    ledger: structuredClone(state.ledger),
    lots: structuredClone(state.lots),
    holds: structuredClone(state.holds),
    usageEvents: structuredClone(state.usageEvents),
    plans: structuredClone(state.plans),
    creditPacks: structuredClone(state.creditPacks),
    subscriptions: structuredClone(state.subscriptions),
    pricing: structuredClone(state.pricing),
    models: structuredClone(state.models),
  };
}

function byCreatedAt<T extends { createdAt: Date }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * Deterministic in-memory billing store used by unit tests and local validation.
 * Transactions are serialized (the equivalent of row-level locks) and rolled back
 * from a snapshot when the callback throws, mirroring PostgreSQL transaction semantics.
 */
export class MemoryBillingStore implements BillingStore {
  readonly kind = 'memory' as const;
  private state: MemoryState = emptyState();
  private queue: Promise<unknown> = Promise.resolve();

  async transaction<T>(fn: (tx: BillingTx) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const snapshot = cloneState(this.state);
      try {
        const result = await fn(this.createTx());
        return result;
      } catch (error) {
        this.state = snapshot;
        throw error;
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private createTx(): BillingTx {
    const state = this.state;
    const now = () => new Date();
    return {
      async getAccount(workspaceId, options) {
        let account = state.accounts.get(workspaceId) ?? null;
        if (!account && options?.create !== false) {
          account = {
            workspaceId,
            balance: 0,
            held: 0,
            status: 'active',
            spendCapMinor: null,
            spendUsedMinor: 0,
            spendPeriodStart: null,
            createdAt: now(),
            updatedAt: now(),
          };
          state.accounts.set(workspaceId, account);
        }
        return account ? structuredClone(account) : null;
      },
      async updateAccount(workspaceId, patch) {
        const current = state.accounts.get(workspaceId);
        if (!current) throw new Error(`Billing account missing for workspace ${workspaceId}`);
        const updated: BillingAccountRow = { ...current, ...patch, updatedAt: now() };
        state.accounts.set(workspaceId, updated);
        return structuredClone(updated);
      },
      async findLedgerByIdempotencyKey(key) {
        const row = state.ledger.find(entry => entry.idempotencyKey === key);
        return row ? structuredClone(row) : null;
      },
      async insertLedger(values: NewCreditLedger) {
        const row: CreditLedgerRow = {
          id: values.id ?? randomUUID(),
          workspaceId: values.workspaceId,
          lotId: values.lotId ?? null,
          delta: values.delta,
          balanceAfter: values.balanceAfter,
          entryType: values.entryType,
          refType: values.refType ?? null,
          refId: values.refId ?? null,
          idempotencyKey: values.idempotencyKey,
          createdAt: values.createdAt ?? now(),
        };
        state.ledger.push(row);
        return structuredClone(row);
      },
      async sumLedger(workspaceId) {
        return state.ledger
          .filter(entry => entry.workspaceId === workspaceId)
          .reduce((sum, entry) => sum + entry.delta, 0);
      },
      async listLedger(workspaceId, options) {
        const rows = byCreatedAt(state.ledger.filter(entry => entry.workspaceId === workspaceId)).reverse();
        return structuredClone(rows.slice(options.offset, options.offset + options.limit));
      },
      async insertLot(values: NewCreditLot) {
        const row: CreditLotRow = {
          id: values.id ?? randomUUID(),
          workspaceId: values.workspaceId,
          source: values.source,
          amount: values.amount,
          remaining: values.remaining ?? values.amount,
          expiresAt: values.expiresAt ?? null,
          expiryNotifiedAt: values.expiryNotifiedAt ?? null,
          orderId: values.orderId ?? null,
          metadata: (values.metadata ?? {}) as Record<string, unknown>,
          createdAt: values.createdAt ?? now(),
        };
        state.lots.push(row);
        return structuredClone(row);
      },
      async getLot(id) {
        const row = state.lots.find(lot => lot.id === id);
        return row ? structuredClone(row) : null;
      },
      async updateLot(id, patch) {
        const index = state.lots.findIndex(lot => lot.id === id);
        if (index < 0) throw new Error(`Credit lot not found: ${id}`);
        const updated = { ...state.lots[index], ...patch };
        state.lots[index] = updated;
        return structuredClone(updated);
      },
      async listLots(workspaceId, options) {
        const rows = byCreatedAt(state.lots.filter(lot => lot.workspaceId === workspaceId)).reverse();
        return structuredClone(options ? rows.slice(options.offset, options.offset + options.limit) : rows);
      },
      async listSpendableLots(workspaceId, at) {
        const rows = state.lots
          .filter(lot => lot.workspaceId === workspaceId && lot.remaining > 0 && (!lot.expiresAt || lot.expiresAt.getTime() > at.getTime()))
          .sort((a, b) => {
            if (!a.expiresAt && !b.expiresAt) return a.createdAt.getTime() - b.createdAt.getTime();
            if (!a.expiresAt) return 1;
            if (!b.expiresAt) return -1;
            return a.expiresAt.getTime() - b.expiresAt.getTime();
          });
        return structuredClone(rows);
      },
      async listExpiredLots(at) {
        const rows = state.lots.filter(lot => lot.remaining > 0 && lot.expiresAt !== null && lot.expiresAt.getTime() <= at.getTime());
        return structuredClone(rows);
      },
      async listExpiringLots(at, until) {
        const rows = state.lots.filter(lot =>
          lot.remaining > 0
          && lot.expiryNotifiedAt === null
          && lot.expiresAt !== null
          && lot.expiresAt.getTime() > at.getTime()
          && lot.expiresAt.getTime() <= until.getTime());
        return structuredClone(rows);
      },
      async insertHold(values: NewUsageHold) {
        const row: UsageHoldRow = {
          id: values.id ?? randomUUID(),
          workspaceId: values.workspaceId,
          refType: values.refType,
          refId: values.refId,
          amountCredits: values.amountCredits,
          status: values.status ?? 'held',
          expiresAt: values.expiresAt,
          metadata: (values.metadata ?? {}) as Record<string, unknown>,
          createdAt: values.createdAt ?? now(),
        };
        state.holds.push(row);
        return structuredClone(row);
      },
      async getHold(id) {
        const row = state.holds.find(hold => hold.id === id);
        return row ? structuredClone(row) : null;
      },
      async findActiveHold(workspaceId, refType, refId) {
        const row = state.holds.find(hold =>
          hold.workspaceId === workspaceId && hold.refType === refType && hold.refId === refId && hold.status === 'held');
        return row ? structuredClone(row) : null;
      },
      async updateHold(id, patch) {
        const index = state.holds.findIndex(hold => hold.id === id);
        if (index < 0) throw new Error(`Usage hold not found: ${id}`);
        const updated = { ...state.holds[index], ...patch };
        state.holds[index] = updated;
        return structuredClone(updated);
      },
      async countActiveHolds(workspaceId) {
        return state.holds.filter(hold => hold.workspaceId === workspaceId && hold.status === 'held').length;
      },
      async listExpiredHolds(at) {
        return structuredClone(state.holds.filter(hold =>
          hold.status === 'held' && hold.expiresAt.getTime() <= at.getTime()));
      },
      async insertUsageEvent(values: NewUsageEvent) {
        const row: UsageEventRow = {
          id: values.id ?? randomUUID(),
          workspaceId: values.workspaceId,
          userId: values.userId ?? null,
          agentRunId: values.agentRunId ?? null,
          jobId: values.jobId ?? null,
          provider: values.provider,
          model: values.model ?? null,
          modality: values.modality,
          metric: values.metric,
          quantity: values.quantity,
          unit: values.unit,
          unitPriceCredits: values.unitPriceCredits ?? '0',
          amountCredits: values.amountCredits,
          providerCostMinor: values.providerCostMinor ?? null,
          status: values.status ?? 'reserved',
          idempotencyKey: values.idempotencyKey,
          createdAt: values.createdAt ?? now(),
        };
        state.usageEvents.push(row);
        return structuredClone(row);
      },
      async findUsageEventByIdempotencyKey(key) {
        const row = state.usageEvents.find(event => event.idempotencyKey === key);
        return row ? structuredClone(row) : null;
      },
      async updateUsageEvent(id, patch) {
        const index = state.usageEvents.findIndex(event => event.id === id);
        if (index < 0) throw new Error(`Usage event not found: ${id}`);
        const updated = { ...state.usageEvents[index], ...patch };
        state.usageEvents[index] = updated;
        return structuredClone(updated);
      },
      async listUsageEvents(workspaceId, options) {
        let rows = state.usageEvents.filter(event => event.workspaceId === workspaceId);
        if (options.modality) rows = rows.filter(event => event.modality === options.modality);
        if (options.from) rows = rows.filter(event => event.createdAt.getTime() >= options.from!.getTime());
        if (options.to) rows = rows.filter(event => event.createdAt.getTime() <= options.to!.getTime());
        rows = byCreatedAt(rows).reverse();
        return structuredClone(rows.slice(options.offset, options.offset + options.limit));
      },
      async listPlans(activeOnly) {
        const rows = state.plans
          .filter(plan => !activeOnly || plan.active)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
        return structuredClone(rows);
      },
      async getPlanByCode(code) {
        const row = state.plans.find(plan => plan.code === code);
        return row ? structuredClone(row) : null;
      },
      async getPlanById(id) {
        const row = state.plans.find(plan => plan.id === id);
        return row ? structuredClone(row) : null;
      },
      async insertPlan(values: NewPlan) {
        const stamp = now();
        const row: PlanRow = {
          id: values.id ?? randomUUID(),
          code: values.code,
          name: values.name,
          description: values.description ?? null,
          priceCnyMinor: values.priceCnyMinor,
          yearlyPriceCnyMinor: values.yearlyPriceCnyMinor ?? null,
          currency: values.currency ?? 'CNY',
          period: values.period,
          includedSeats: values.includedSeats ?? 1,
          seatPriceCnyMinor: values.seatPriceCnyMinor ?? 0,
          monthlyCredits: values.monthlyCredits ?? 0,
          trialDays: values.trialDays ?? 0,
          trialCredits: values.trialCredits ?? 0,
          features: (values.features ?? {}) as Record<string, unknown>,
          refundPolicy: (values.refundPolicy ?? {}) as Record<string, unknown>,
          active: values.active ?? true,
          sortOrder: values.sortOrder ?? 0,
          createdAt: values.createdAt ?? stamp,
          updatedAt: values.updatedAt ?? stamp,
        };
        state.plans.push(row);
        return structuredClone(row);
      },
      async updatePlan(id, patch) {
        const index = state.plans.findIndex(plan => plan.id === id);
        if (index < 0) throw new Error(`Plan not found: ${id}`);
        const updated = { ...state.plans[index], ...patch, updatedAt: now() };
        state.plans[index] = updated;
        return structuredClone(updated);
      },
      async listCreditPacks(activeOnly) {
        const rows = state.creditPacks
          .filter(pack => !activeOnly || pack.active)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code));
        return structuredClone(rows);
      },
      async getCreditPackByCode(code) {
        const row = state.creditPacks.find(pack => pack.code === code);
        return row ? structuredClone(row) : null;
      },
      async insertCreditPack(values: NewCreditPack) {
        const row: CreditPackRow = {
          id: values.id ?? randomUUID(),
          code: values.code,
          name: values.name,
          credits: values.credits,
          bonusCredits: values.bonusCredits ?? 0,
          priceCnyMinor: values.priceCnyMinor,
          currency: values.currency ?? 'CNY',
          validDays: values.validDays ?? null,
          active: values.active ?? true,
          sortOrder: values.sortOrder ?? 0,
          createdAt: values.createdAt ?? now(),
        };
        state.creditPacks.push(row);
        return structuredClone(row);
      },
      async updateCreditPack(id, patch) {
        const index = state.creditPacks.findIndex(pack => pack.id === id);
        if (index < 0) throw new Error(`Credit pack not found: ${id}`);
        const updated = { ...state.creditPacks[index], ...patch };
        state.creditPacks[index] = updated;
        return structuredClone(updated);
      },
      async getActiveSubscription(workspaceId) {
        const row = state.subscriptions.find(sub =>
          sub.workspaceId === workspaceId && ['trialing', 'active', 'past_due'].includes(sub.status));
        return row ? structuredClone(row) : null;
      },
      async getLatestSubscription(workspaceId) {
        const rows = state.subscriptions
          .filter(sub => sub.workspaceId === workspaceId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return rows[0] ? structuredClone(rows[0]) : null;
      },
      async listTrialingEnding(at) {
        return structuredClone(state.subscriptions.filter(sub =>
          sub.status === 'trialing' && sub.currentPeriodEnd.getTime() <= at.getTime()));
      },
      async insertSubscription(values: NewSubscription) {
        const stamp = now();
        const row: SubscriptionRow = {
          id: values.id ?? randomUUID(),
          workspaceId: values.workspaceId,
          planId: values.planId,
          status: values.status,
          billingCycle: values.billingCycle,
          seats: values.seats ?? 1,
          currentPeriodStart: values.currentPeriodStart,
          currentPeriodEnd: values.currentPeriodEnd,
          cancelAtPeriodEnd: values.cancelAtPeriodEnd ?? false,
          graceUntil: values.graceUntil ?? null,
          cancelReason: values.cancelReason ?? null,
          createdAt: values.createdAt ?? stamp,
          updatedAt: values.updatedAt ?? stamp,
        };
        state.subscriptions.push(row);
        return structuredClone(row);
      },
      async updateSubscription(id, patch) {
        const index = state.subscriptions.findIndex(sub => sub.id === id);
        if (index < 0) throw new Error(`Subscription not found: ${id}`);
        const updated = { ...state.subscriptions[index], ...patch, updatedAt: now() };
        state.subscriptions[index] = updated;
        return structuredClone(updated);
      },
      async findPricing(provider, model, metric, at = new Date()) {
        const rows = state.pricing
          .filter(row => row.provider === provider && row.model === model && row.metric === metric
            && row.enabled && row.effectiveFrom.getTime() <= at.getTime())
          .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
        return rows[0] ? structuredClone(rows[0]) : null;
      },
      async listPricing(provider, model) {
        const rows = state.pricing.filter(row =>
          (!provider || row.provider === provider) && (!model || row.model === model));
        return structuredClone(rows);
      },
      async insertPricing(values: NewPricingRow) {
        const row: PricingRow = {
          id: values.id ?? randomUUID(),
          provider: values.provider,
          model: values.model,
          metric: values.metric,
          unit: values.unit,
          unitPriceCredits: values.unitPriceCredits,
          providerCostMinor: values.providerCostMinor ?? null,
          enabled: values.enabled ?? true,
          effectiveFrom: values.effectiveFrom ?? now(),
        };
        state.pricing.push(row);
        return structuredClone(row);
      },
      async updatePricing(id, patch) {
        const index = state.pricing.findIndex(row => row.id === id);
        if (index < 0) throw new Error(`Pricing row not found: ${id}`);
        const updated = { ...state.pricing[index], ...patch };
        state.pricing[index] = updated;
        return structuredClone(updated);
      },
      async findModelCatalog(provider, modelId) {
        const row = state.models.find(model => model.provider === provider && model.modelId === modelId);
        return row
          ? { provider: row.provider, modelId: row.modelId, enabled: row.enabled, minPlan: row.minPlan }
          : null;
      },
      async seedModelCatalog(rows) {
        for (const row of rows) {
          const exists = state.models.some(model => model.provider === row.provider && model.modelId === row.modelId);
          if (exists) continue;
          state.models.push({
            id: row.id ?? randomUUID(),
            provider: row.provider,
            modelId: row.modelId,
            displayName: row.displayName,
            modalities: row.modalities ?? [],
            capabilities: (row.capabilities ?? {}) as Record<string, unknown>,
            enabled: row.enabled ?? true,
            isDefault: row.isDefault ?? false,
            minPlan: row.minPlan ?? null,
            inputPriceCredits: String(row.inputPriceCredits ?? '0'),
            outputPriceCredits: String(row.outputPriceCredits ?? '0'),
            unit: row.unit ?? null,
            source: row.source ?? 'seed',
            verified: row.verified ?? false,
            updatedAt: row.updatedAt ?? now(),
          });
        }
      },
      async seedPricingCatalog(rows) {
        for (const row of rows) {
          const exists = state.pricing.some(item =>
            item.provider === row.provider && item.model === row.model && item.metric === row.metric
            && item.effectiveFrom.getTime() === (row.effectiveFrom ?? now()).getTime());
          if (exists) continue;
          await this.insertPricing(row);
        }
      },
      async listActiveModelCatalog() {
        return structuredClone(state.models.filter(model => model.enabled));
      },
      async updateModelMinPlan(provider, modelId, minPlan) {
        const index = state.models.findIndex(model => model.provider === provider && model.modelId === modelId);
        if (index >= 0) state.models[index] = { ...state.models[index], minPlan };
      },
    };
  }
}

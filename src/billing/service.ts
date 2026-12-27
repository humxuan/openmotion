import { randomUUID } from 'node:crypto';
import type { Modality } from '../../shared/gateway.ts';
import { BillingError } from './errors.ts';
import type { BillingLifecycleNotifier } from './notifier.ts';
import { EntitlementsService, type EntitlementsSnapshot, type ResolvedPlan } from './entitlements.ts';
import { LedgerService } from './ledger.ts';
import { MeteringService } from './metering.ts';
import type {
  BillingAccountRow, BillingStore, CreditLedgerRow, CreditLotRow, CreditPackRow, PlanRow,
  SubscriptionRow, UsageEventRow, UsageHoldRow,
} from './store.ts';
import { MICRO_PER_CREDIT, creditsToMicro, displayPartialCredits, planRank } from './units.ts';

export interface BillingServiceOptions {
  store: BillingStore;
  ledger?: LedgerService;
  metering?: MeteringService;
  entitlements?: EntitlementsService;
  now?: () => Date;
  defaultPlanCode?: string;
  currency?: string;
  providerDailySpendCapMinor?: number;
  providerKillSwitch?: boolean;
  graceDays?: number;
  expiryRemindDays?: number[];
  renewalRemindDays?: number;
  /** Optional S6 lifecycle notifier (renewal / expiry / low-credit reminders). */
  notifier?: BillingLifecycleNotifier;
  /** Estimated hold for a hosted agent run in micro-credits (default 10 credits). */
  agentHoldMicro?: number;
}

export interface CreditsView {
  /** Raw micro-credit units (authoritative). */
  balanceMicro: number;
  heldMicro: number;
  availableMicro: number;
  /** Display credits (1 credit = 1,000,000 micro-credits). */
  balanceCredits: number;
  heldCredits: number;
  availableCredits: number;
  unit: 'micro_credit';
}

export interface SubscriptionSummary {
  workspaceId: string;
  plan: { code: string; name: string; features: Record<string, unknown> } | null;
  planCode: string;
  planName: string;
  subscription: {
    id: string;
    status: string;
    billingCycle: string;
    seats: number;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
    graceUntil: string | null;
    planCode: string;
  } | null;
  credits: CreditsView;
  spend: { capMinor: number | null; usedMinor: number; periodStart: string | null };
  status: string;
  currency: string;
}

export interface AuthorizeHoldInput {
  workspaceId: string;
  refType: string;
  refId: string;
  modality: Modality;
  provider: string;
  modelId: string;
  prompt?: string;
  parameters?: Record<string, unknown>;
}

export interface SettleJobInput {
  workspaceId: string;
  refType?: string;
  refId?: string;
  jobId?: string;
  modality?: Modality;
  provider?: string;
  modelId?: string;
  usage?: Record<string, unknown>;
  actualMicro?: number;
  userId?: string | null;
}

export interface SubscriptionChangeResult {
  subscription: SubscriptionRow;
  effective: 'immediate' | 'period_end';
  prorationMinor: number;
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const targetMonth = result.getUTCMonth() + months;
  const day = result.getUTCDate();
  result.setUTCMonth(targetMonth, 1);
  const daysInMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, daysInMonth));
  return result;
}

function addPeriod(date: Date, cycle: 'month' | 'year'): Date {
  return cycle === 'year' ? addMonths(date, 12) : addMonths(date, 1);
}

/**
 * Proration for mid-cycle plan changes: floor(remaining days / period days * (new - old)).
 * Negative differences are deferred by `changePlan` instead of producing a credit.
 */
export function computeProrationMinor(input: {
  currentPriceMinor: number;
  newPriceMinor: number;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
}): number {
  const totalMs = input.periodEnd.getTime() - input.periodStart.getTime();
  const remainingMs = Math.max(0, Math.min(totalMs, input.periodEnd.getTime() - input.now.getTime()));
  if (totalMs <= 0) return 0;
  const diff = input.newPriceMinor - input.currentPriceMinor;
  if (diff <= 0) return 0;
  return Math.floor((remainingMs / totalMs) * diff);
}

export interface BillingMaintenanceResult {
  reusedHolds: number;
  expiredMicro: number;
  reclaimedLots: number;
  reminders: Array<{ lotId: string; workspaceId: string; remainingMicro: number; expiresAt: string | null; daysLeft: number }>;
  renewals: Array<{ subscriptionId: string; workspaceId: string; currentPeriodEnd: string }>;
  trialsExpired: number;
}

export class BillingService {
  readonly ledger: LedgerService;
  readonly metering: MeteringService;
  readonly entitlements: EntitlementsService;
  private readonly nowFn: () => Date;
  private readonly options: BillingServiceOptions;

  constructor(options: BillingServiceOptions) {
    this.options = options;
    this.nowFn = options.now ?? (() => new Date());
    this.ledger = options.ledger ?? new LedgerService(options.store, { now: this.nowFn });
    this.metering = options.metering ?? new MeteringService(options.store, this.ledger);
    this.entitlements = options.entitlements ?? new EntitlementsService(options.store, {
      ...(options.defaultPlanCode ? { defaultPlanCode: options.defaultPlanCode } : {}),
    });
  }

  private now(): Date {
    return this.nowFn();
  }

  get store(): BillingStore {
    return this.options.store;
  }

  toCreditsView(account: Pick<BillingAccountRow, 'balance' | 'held'>): CreditsView {
    const available = account.balance - account.held;
    return {
      balanceMicro: account.balance,
      heldMicro: account.held,
      availableMicro: available,
      balanceCredits: displayPartialCredits(account.balance),
      heldCredits: displayPartialCredits(account.held),
      availableCredits: displayPartialCredits(available),
      unit: 'micro_credit',
    };
  }

  // -------------------------------------------------------------------------
  // Catalogue & subscription summary
  // -------------------------------------------------------------------------

  async listPlans(activeOnly = true): Promise<PlanRow[]> {
    return this.store.transaction(tx => tx.listPlans(activeOnly));
  }

  async listCreditPacks(activeOnly = true): Promise<CreditPackRow[]> {
    return this.store.transaction(tx => tx.listCreditPacks(activeOnly));
  }

  async getSubscriptionSummary(workspaceId: string): Promise<SubscriptionSummary> {
    const [account, plan, subscription] = await Promise.all([
      this.ledger.getAccount(workspaceId),
      this.entitlements.resolvePlanFor(workspaceId),
      this.store.transaction(tx => tx.getActiveSubscription(workspaceId)),
    ]);
    const cap = account.spendCapMinor ?? this.options.providerDailySpendCapMinor ?? null;
    return {
      workspaceId,
      plan: plan.row
        ? { code: plan.code, name: plan.name, features: plan.features }
        : { code: plan.code, name: plan.name, features: plan.features },
      planCode: plan.code,
      planName: plan.name,
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            billingCycle: subscription.billingCycle,
            seats: subscription.seats,
            currentPeriodStart: subscription.currentPeriodStart.toISOString(),
            currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            graceUntil: subscription.graceUntil ? subscription.graceUntil.toISOString() : null,
            planCode: plan.code,
          }
        : null,
      credits: this.toCreditsView(account),
      spend: {
        capMinor: cap,
        usedMinor: account.spendUsedMinor,
        periodStart: account.spendPeriodStart ? account.spendPeriodStart.toISOString() : null,
      },
      status: account.status,
      currency: this.options.currency ?? 'CNY',
    };
  }

  async getGatewaySummary(workspaceId: string): Promise<{
    plan: string;
    planCode: string;
    mediaEntitlement: 'included' | 'not-included' | 'unknown';
    hasBalance: boolean;
    credits: CreditsView;
  }> {
    const summary = await this.getSubscriptionSummary(workspaceId);
    const hasBalance = summary.credits.availableMicro > 0 && summary.status === 'active';
    return {
      plan: summary.planCode,
      planCode: summary.planCode,
      mediaEntitlement: hasBalance ? 'included' : 'not-included',
      hasBalance,
      credits: summary.credits,
    };
  }

  async getEntitlements(workspaceId: string): Promise<EntitlementsSnapshot> {
    return this.entitlements.snapshot(workspaceId);
  }

  async getCredits(workspaceId: string): Promise<CreditsView> {
    return this.toCreditsView(await this.ledger.getAccount(workspaceId));
  }

  async listLedger(workspaceId: string, options: { limit?: number; offset?: number } = {}): Promise<{
    entries: CreditLedgerRow[];
    lots: CreditLotRow[];
  }> {
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const offset = Math.max(0, options.offset ?? 0);
    return this.store.transaction(async (tx) => {
      const entries = await tx.listLedger(workspaceId, { limit, offset });
      const lots = await tx.listLots(workspaceId, { limit: 100, offset: 0 });
      return { entries, lots };
    });
  }

  async listUsage(workspaceId: string, options: { limit?: number; offset?: number; modality?: string; from?: Date; to?: Date } = {}): Promise<{
    events: UsageEventRow[];
    total: number;
  }> {
    const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
    const offset = Math.max(0, options.offset ?? 0);
    const events = await this.ledger.listUsage(workspaceId, {
      limit,
      offset,
      ...(options.modality ? { modality: options.modality } : {}),
      ...(options.from ? { from: options.from } : {}),
      ...(options.to ? { to: options.to } : {}),
    });
    return { events, total: events.length };
  }

  // -------------------------------------------------------------------------
  // Ledger facade
  // -------------------------------------------------------------------------

  grantCredits(input: Parameters<LedgerService['grant']>[0]) {
    return this.ledger.grant(input);
  }

  adjustCredits(input: Parameters<LedgerService['adjust']>[0]) {
    return this.ledger.adjust(input);
  }

  refundCredits(input: Parameters<LedgerService['refund']>[0]) {
    return this.ledger.refund(input);
  }

  async setSpendCap(workspaceId: string, spendCapMinor: number | null): Promise<BillingAccountRow> {
    return this.store.transaction(async (tx) => {
      await this.ledger.verifyInvariants(tx, workspaceId);
      const account = await tx.getAccount(workspaceId, { create: true, lock: true });
      if (!account) throw new BillingError('billing_unavailable');
      return tx.updateAccount(workspaceId, { spendCapMinor });
    });
  }

  // -------------------------------------------------------------------------
  // Authorization & holds (called by gateway hooks)
  // -------------------------------------------------------------------------

  async authorizeAndHold(input: AuthorizeHoldInput): Promise<{ holdId: string; amountCredits: number; account: BillingAccountRow }> {
    if (this.options.providerKillSwitch) {
      throw new BillingError('billing_account_restricted', 'Provider kill switch is active (PROVIDER_KILL_SWITCH).');
    }
    await this.entitlements.assertModelAllowed(input.workspaceId, input.provider, input.modelId);
    await this.entitlements.assertConcurrency(input.workspaceId);
    const account = await this.ledger.getAccount(input.workspaceId);
    if (account.status !== 'active') {
      throw new BillingError(
        'billing_account_restricted',
        `Billing account is '${account.status}'. New generation is blocked until resolved.`,
      );
    }
    const available = account.balance - account.held;
    if (available <= 0) {
      throw new BillingError(
        'insufficient_credits',
        'No available credits. Top up or purchase a plan before generating.',
      );
    }
    const cap = account.spendCapMinor ?? this.options.providerDailySpendCapMinor ?? null;
    const spendAt = this.now();
    const windowExpired = !account.spendPeriodStart
      || spendAt.getTime() - account.spendPeriodStart.getTime() >= 24 * 60 * 60_000;
    const spendUsed = windowExpired ? 0 : account.spendUsedMinor;
    if (cap !== null && spendUsed >= cap) {
      throw new BillingError(
        'spend_cap_exceeded',
        `Provider spend cap reached (${spendUsed}/${cap} minor units). New submissions are blocked.`,
      );
    }
    const estimated = await this.metering.estimateHoldMicro({
      provider: input.provider,
      modelId: input.modelId,
      modality: input.modality,
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      ...(input.parameters !== undefined ? { parameters: input.parameters } : {}),
    });
    const hold = await this.ledger.hold({
      workspaceId: input.workspaceId,
      refType: input.refType,
      refId: input.refId,
      amountMicro: estimated,
      idempotencyKey: `hold-req:${input.refType}:${input.refId}`,
      metadata: {
        provider: input.provider,
        modelId: input.modelId,
        modality: input.modality,
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.parameters !== undefined ? { parameters: input.parameters } : {}),
      },
    });
    return { holdId: hold.hold.id, amountCredits: hold.hold.amountCredits, account: hold.account };
  }

  /** Hold credits for an ASR transcription (metered by audio seconds). */
  async authorizeAsrAndHold(input: {
    workspaceId: string;
    refId: string;
    provider: string;
    modelId: string;
    bytes?: number;
  }): Promise<{ holdId: string; amountCredits: number }> {
    if (this.options.providerKillSwitch) {
      throw new BillingError('billing_account_restricted', 'Provider kill switch is active (PROVIDER_KILL_SWITCH).');
    }
    await this.entitlements.assertModelAllowed(input.workspaceId, input.provider, input.modelId);
    await this.entitlements.assertConcurrency(input.workspaceId);
    const account = await this.ledger.getAccount(input.workspaceId);
    if (account.status !== 'active') {
      throw new BillingError('billing_account_restricted', `Billing account is '${account.status}'.`);
    }
    if (account.balance - account.held <= 0) {
      throw new BillingError('insufficient_credits', 'No available credits for transcription.');
    }
    const cap = account.spendCapMinor ?? this.options.providerDailySpendCapMinor ?? null;
    const spendAt = this.now();
    const windowExpired = !account.spendPeriodStart
      || spendAt.getTime() - account.spendPeriodStart.getTime() >= 24 * 60 * 60_000;
    const spendUsed = windowExpired ? 0 : account.spendUsedMinor;
    if (cap !== null && spendUsed >= cap) {
      throw new BillingError('spend_cap_exceeded', `Provider spend cap reached (${spendUsed}/${cap} minor units).`);
    }
    const breakdown = await this.store.transaction(tx => this.metering.prices.estimateAsr(tx, {
      provider: input.provider,
      modelId: input.modelId,
      ...(input.bytes ? { bytes: input.bytes } : {}),
    }));
    const hold = await this.ledger.hold({
      workspaceId: input.workspaceId,
      refType: 'asr',
      refId: input.refId,
      amountMicro: breakdown.totalMicro,
      idempotencyKey: `asr-hold:${input.refId}`,
      metadata: { provider: input.provider, modelId: input.modelId, modality: 'audio' },
    });
    return { holdId: hold.hold.id, amountCredits: hold.hold.amountCredits };
  }

  /** Settle a successful ASR transcription against its hold. */
  async settleAsr(input: {
    workspaceId: string;
    refId: string;
    seconds?: number;
    bytes?: number;
  }): Promise<{ charged: number } | null> {
    const hold = await this.store.transaction(tx => tx.findActiveHold(input.workspaceId, 'asr', input.refId));
    if (!hold) return null;
    const metadata = hold.metadata ?? {};
    const provider = typeof metadata.provider === 'string' ? metadata.provider : 'self-hosted';
    const modelId = typeof metadata.modelId === 'string' ? metadata.modelId : 'faster-whisper-large-v3';
    const breakdown = await this.store.transaction(tx => this.metering.prices.estimateAsr(tx, {
      provider,
      modelId,
      ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
      ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
    }));
    const line = breakdown.lines[0];
    const settled = await this.ledger.settle({
      workspaceId: input.workspaceId,
      holdId: hold.id,
      refType: 'asr',
      refId: input.refId,
      actualMicro: breakdown.totalMicro,
      idempotencyKey: `settle:asr:${input.refId}`,
      usageEvent: {
        jobId: input.refId,
        provider,
        model: modelId,
        modality: 'asr',
        metric: line?.metric ?? 'asr_second',
        quantity: line?.quantity ?? 1,
        unit: line?.unit ?? 'second',
        unitPriceCredits: line?.unitPriceCredits ?? 0,
        providerCostMinor: breakdown.providerCostMinor,
        idempotencyKey: `usage:asr:${input.refId}`,
      },
    });
    return { charged: settled.charged };
  }

  async settleJob(input: SettleJobInput): Promise<{ charged: number; duplicate: boolean } | null> {
    const refType = input.refType ?? 'job';
    const refId = input.refId ?? input.jobId;
    if (!refId) return null;
    const hold = await this.store.transaction(async (tx) => {
      const active = await tx.findActiveHold(input.workspaceId, refType, refId);
      if (active) return active;
      if (input.jobId && refType !== 'job') {
        return tx.findActiveHold(input.workspaceId, 'job', input.jobId);
      }
      return null;
    });
    if (!hold) {
      const existing = await this.store.transaction(async (tx) => {
        const primary = await tx.findLedgerByIdempotencyKey(`settle:${refType}:${refId}`);
        if (primary) return primary;
        if (input.jobId && refType !== 'job') {
          return tx.findLedgerByIdempotencyKey(`settle:job:${input.jobId}`);
        }
        return null;
      });
      if (!existing) return null;
      return { charged: Math.max(0, -existing.delta), duplicate: true };
    }
    const metadata = hold.metadata ?? {};
    const modality = (input.modality ?? (typeof metadata.modality === 'string' ? metadata.modality : 'image')) as Modality;
    const provider = input.provider ?? (typeof metadata.provider === 'string' ? metadata.provider : 'unknown');
    const modelId = input.modelId ?? (typeof metadata.modelId === 'string' ? metadata.modelId : 'unknown');
    const prompt = typeof metadata.prompt === 'string' ? metadata.prompt : undefined;
    const parameters = metadata.parameters && typeof metadata.parameters === 'object' && !Array.isArray(metadata.parameters)
      ? metadata.parameters as Record<string, unknown>
      : {};
    let actualMicro: number;
    let usageEventLine: { metric: string; unit: string; quantity: number; unitPriceCredits: number; providerCostMinor: number };
    if (input.actualMicro !== undefined) {
      actualMicro = Math.max(0, Math.round(input.actualMicro));
      usageEventLine = { metric: `${modality}_settlement`, unit: 'unit', quantity: 1, unitPriceCredits: actualMicro, providerCostMinor: 0 };
    } else {
      const breakdown = await this.store.transaction(tx => this.metering.prices.settleUsage(tx, {
        provider,
        modelId,
        modality,
        ...(prompt !== undefined ? { prompt } : {}),
        parameters,
        ...(input.usage ? { usage: input.usage } : {}),
        fallbackMicro: hold.amountCredits,
      }));
      actualMicro = breakdown.totalMicro;
      const line = breakdown.lines[0];
      usageEventLine = {
        metric: line?.metric ?? `${modality}_settlement`,
        unit: line?.unit ?? 'unit',
        quantity: line?.quantity ?? 1,
        unitPriceCredits: line?.unitPriceCredits ?? 0,
        providerCostMinor: breakdown.providerCostMinor,
      };
    }
    const settled = await this.ledger.settle({
      workspaceId: input.workspaceId,
      holdId: hold.id,
      refType: hold.refType,
      refId: hold.refId,
      actualMicro,
      idempotencyKey: `settle:${hold.refType}:${hold.refId}`,
      usageEvent: {
        userId: input.userId ?? null,
        jobId: refId,
        provider,
        model: modelId,
        modality,
        metric: usageEventLine.metric,
        quantity: usageEventLine.quantity,
        unit: usageEventLine.unit,
        unitPriceCredits: usageEventLine.unitPriceCredits,
        providerCostMinor: usageEventLine.providerCostMinor,
        idempotencyKey: `usage:${hold.refType}:${hold.refId}`,
      },
    });
    return { charged: settled.charged, duplicate: settled.duplicate };
  }

  async releaseJob(input: { workspaceId: string; refType?: string; refId?: string; jobId?: string; reason?: string }): Promise<UsageHoldRow | null> {
    const refType = input.refType ?? 'job';
    const refId = input.refId ?? input.jobId;
    if (!refId) return null;
    const hold = await this.ledger.release({
      workspaceId: input.workspaceId,
      refType,
      refId,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    if (!hold && refType !== 'job' && input.jobId) {
      return this.ledger.release({ workspaceId: input.workspaceId, refType: 'job', refId: input.jobId });
    }
    return hold;
  }

  // -------------------------------------------------------------------------
  // Hosted agent run holds (S3)
  // -------------------------------------------------------------------------

  private parseAgentModel(model: string): { provider: string; modelId: string } {
    const index = model.indexOf(':');
    if (index > 0) return { provider: model.slice(0, index), modelId: model.slice(index + 1) };
    return { provider: 'mock', modelId: model };
  }

  async holdAgentRun(input: {
    workspaceId: string;
    runId: string;
    model: string;
    estimatedMicro?: number;
  }): Promise<{ holdId: string; amountMicro: number; provider: string; modelId: string }> {
    if (this.options.providerKillSwitch) {
      throw new BillingError('billing_account_restricted', 'Provider kill switch is active (PROVIDER_KILL_SWITCH).');
    }
    const route = this.parseAgentModel(input.model);
    const existingHold = await this.store.transaction(tx => tx.findActiveHold(input.workspaceId, 'agent_run', input.runId));
    if (existingHold) {
      const metadata = existingHold.metadata ?? {};
      return {
        holdId: existingHold.id,
        amountMicro: existingHold.amountCredits,
        provider: typeof metadata.provider === 'string' ? metadata.provider : route.provider,
        modelId: typeof metadata.modelId === 'string' ? metadata.modelId : route.modelId,
      };
    }
    await this.entitlements.assertModelAllowed(input.workspaceId, route.provider, route.modelId);
    const account = await this.ledger.getAccount(input.workspaceId);
    if (account.status !== 'active') {
      throw new BillingError('billing_account_restricted', `Billing account is '${account.status}'. Agent runs are blocked.`);
    }
    if (account.balance - account.held <= 0) {
      throw new BillingError('insufficient_credits', 'No available credits for this agent run.');
    }
    const cap = account.spendCapMinor ?? this.options.providerDailySpendCapMinor ?? null;
    const now = this.now();
    const windowExpired = !account.spendPeriodStart || now.getTime() - account.spendPeriodStart.getTime() >= 24 * 60 * 60_000;
    const spendUsed = windowExpired ? 0 : account.spendUsedMinor;
    if (cap !== null && spendUsed >= cap) {
      throw new BillingError('spend_cap_exceeded', `Provider spend cap reached (${spendUsed}/${cap} minor units).`);
    }
    const estimated = Math.max(
      0,
      Math.round(input.estimatedMicro ?? this.options.agentHoldMicro ?? creditsToMicro(10)),
    );
    const hold = await this.ledger.hold({
      workspaceId: input.workspaceId,
      refType: 'agent_run',
      refId: input.runId,
      amountMicro: estimated,
      idempotencyKey: `agent-hold:${input.runId}`,
      metadata: { provider: route.provider, modelId: route.modelId, modality: 'llm' },
    });
    return {
      holdId: hold.hold.id,
      amountMicro: hold.hold.amountCredits,
      provider: route.provider,
      modelId: route.modelId,
    };
  }

  async settleAgentRun(input: {
    workspaceId: string;
    runId: string;
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
  }): Promise<{ charged: number; duplicate: boolean }> {
    const hold = await this.store.transaction(tx => tx.findActiveHold(input.workspaceId, 'agent_run', input.runId));
    if (!hold) {
      const existing = await this.store.transaction(tx => tx.findLedgerByIdempotencyKey(`agent-settle:${input.runId}`));
      return { charged: existing ? Math.max(0, -existing.delta) : 0, duplicate: Boolean(existing) };
    }
    const breakdown = await this.store.transaction(tx => this.metering.prices.estimateLlm(tx, {
      provider: input.provider,
      modelId: input.modelId,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
    }));
    const settled = await this.ledger.settle({
      workspaceId: input.workspaceId,
      holdId: hold.id,
      refType: 'agent_run',
      refId: input.runId,
      actualMicro: Math.max(0, breakdown.totalMicro),
      idempotencyKey: `agent-settle:${input.runId}`,
      usageEvent: {
        provider: input.provider,
        model: input.modelId,
        modality: 'llm',
        metric: 'llm_total',
        quantity: Math.max(0, input.inputTokens + input.outputTokens),
        unit: 'token',
        unitPriceCredits: Math.round(breakdown.totalMicro / Math.max(1, input.inputTokens + input.outputTokens)),
        providerCostMinor: breakdown.providerCostMinor,
        idempotencyKey: `agent-usage:${input.runId}`,
      },
    });
    return { charged: settled.charged, duplicate: settled.duplicate };
  }

  async releaseAgentRun(input: { workspaceId: string; runId: string; reason?: string }): Promise<UsageHoldRow | null> {
    return this.ledger.release({
      workspaceId: input.workspaceId,
      refType: 'agent_run',
      refId: input.runId,
      idempotencyKey: `agent-release:${input.runId}`,
    });
  }

  // -------------------------------------------------------------------------
  // Subscriptions: trial, seats, proration, cancel
  // -------------------------------------------------------------------------

  async startSubscription(input: {
    workspaceId: string;
    planCode: string;
    cycle?: 'month' | 'year';
    seats?: number;
    trial?: boolean;
  }): Promise<{ subscription: SubscriptionRow; trialGranted: boolean }> {
    const now = this.now();
    const cycle = input.cycle ?? 'month';
    const plan = await this.store.transaction(tx => tx.getPlanByCode(input.planCode));
    if (!plan || !plan.active) throw new BillingError('plan_not_found', `Plan '${input.planCode}' is not available.`);
    const latest = await this.store.transaction(tx => tx.getLatestSubscription(input.workspaceId));
    const trialEligible = Boolean(input.trial) && plan.trialDays > 0 && !latest;
    const status = trialEligible ? 'trialing' : 'active';
    const periodStart = now;
    const periodEnd = trialEligible
      ? new Date(now.getTime() + plan.trialDays * 24 * 60 * 60_000)
      : addPeriod(now, cycle);
    const seats = Math.max(1, Math.min(input.seats ?? plan.includedSeats, 10_000));
    const subscription = await this.store.transaction(async (tx) => {
      const existing = await tx.getActiveSubscription(input.workspaceId);
      if (existing) {
        // Keep the active subscription row updated, preserving the unique partial index.
        return tx.updateSubscription(existing.id, {
          planId: plan.id,
          status,
          billingCycle: cycle,
          seats,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          graceUntil: null,
          cancelReason: null,
        });
      }
      return tx.insertSubscription({
        workspaceId: input.workspaceId,
        planId: plan.id,
        status,
        billingCycle: cycle,
        seats,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
      });
    });
    const grantAmount = trialEligible ? plan.trialCredits : plan.monthlyCredits;
    if (grantAmount > 0) {
      await this.ledger.grant({
        workspaceId: input.workspaceId,
        amountMicro: grantAmount,
        source: trialEligible ? 'trial_grant' : 'plan_grant',
        idempotencyKey: `subgrant:${subscription.id}:${periodStart.toISOString()}`,
        expiresAt: periodEnd,
        refType: 'subscription',
        refId: subscription.id,
        metadata: { planCode: plan.code, cycle, trial: trialEligible },
      });
    }
    return { subscription, trialGranted: trialEligible };
  }

  private priceForPlan(plan: PlanRow, cycle: 'month' | 'year'): number {
    if (cycle === 'year') return plan.yearlyPriceCnyMinor ?? plan.priceCnyMinor * 12;
    return plan.priceCnyMinor;
  }

  async changePlan(input: {
    workspaceId: string;
    planCode: string;
    now?: Date;
    immediate?: boolean;
  }): Promise<SubscriptionChangeResult> {
    const now = input.now ?? this.now();
    const subscription = await this.store.transaction(tx => tx.getActiveSubscription(input.workspaceId));
    if (!subscription) {
      const started = await this.startSubscription({ workspaceId: input.workspaceId, planCode: input.planCode });
      return { subscription: started.subscription, effective: 'immediate', prorationMinor: 0 };
    }
    const [currentPlan, newPlan] = await this.store.transaction(async (tx) => [
      await tx.getPlanById(subscription.planId),
      await tx.getPlanByCode(input.planCode),
    ]);
    if (!newPlan || !newPlan.active) throw new BillingError('plan_not_found', `Plan '${input.planCode}' is not available.`);
    if (!currentPlan) throw new BillingError('plan_not_found', 'Current plan is missing.');
    if (newPlan.code === currentPlan.code) {
      return { subscription, effective: 'immediate', prorationMinor: 0 };
    }
    const upgrading = planRank(newPlan.code) > planRank(currentPlan.code);
    if (!upgrading && !(input.immediate === true)) {
      const updated = await this.store.transaction(tx => tx.updateSubscription(subscription.id, { cancelAtPeriodEnd: true }));
      return { subscription: updated, effective: 'period_end', prorationMinor: 0 };
    }
    const prorationMinor = upgrading
      ? computeProrationMinor({
          currentPriceMinor: this.priceForPlan(currentPlan, subscription.billingCycle as 'month' | 'year'),
          newPriceMinor: this.priceForPlan(newPlan, subscription.billingCycle as 'month' | 'year'),
          periodStart: subscription.currentPeriodStart,
          periodEnd: subscription.currentPeriodEnd,
          now,
        })
      : 0;
    const updated = await this.store.transaction(tx => tx.updateSubscription(subscription.id, {
      planId: newPlan.id,
      cancelAtPeriodEnd: false,
    }));
    return { subscription: updated, effective: 'immediate', prorationMinor };
  }

  async changeSeats(input: { workspaceId: string; seats: number; now?: Date }): Promise<{
    subscription: SubscriptionRow;
    seatChargeMinor: number;
    prorationMinor: number;
  }> {
    const now = input.now ?? this.now();
    const seats = Math.floor(input.seats);
    if (!Number.isFinite(seats) || seats < 1) {
      throw new BillingError('invalid_billing_argument', 'seats must be a positive integer.');
    }
    const subscription = await this.store.transaction(tx => tx.getActiveSubscription(input.workspaceId));
    if (!subscription) throw new BillingError('invalid_billing_argument', 'No active subscription to change seats on.');
    const plan = await this.store.transaction(tx => tx.getPlanById(subscription.planId));
    if (!plan) throw new BillingError('plan_not_found');
    const billableSeats = Math.max(plan.includedSeats, subscription.seats);
    const newBillableSeats = Math.max(plan.includedSeats, seats);
    const added = Math.max(0, newBillableSeats - billableSeats);
    const seatChargeMinor = added * plan.seatPriceCnyMinor;
    const totalMs = subscription.currentPeriodEnd.getTime() - subscription.currentPeriodStart.getTime();
    const remainingMs = Math.max(0, Math.min(totalMs, subscription.currentPeriodEnd.getTime() - now.getTime()));
    const prorationMinor = totalMs > 0 ? Math.floor((remainingMs / totalMs) * seatChargeMinor) : 0;
    const updated = await this.store.transaction(tx => tx.updateSubscription(subscription.id, { seats }));
    return { subscription: updated, seatChargeMinor, prorationMinor };
  }

  async cancelSubscription(input: { workspaceId: string; immediate?: boolean; reason?: string }): Promise<SubscriptionRow> {
    const subscription = await this.store.transaction(tx => tx.getActiveSubscription(input.workspaceId));
    if (!subscription) throw new BillingError('invalid_billing_argument', 'No active subscription to cancel.');
    const now = this.now();
    return this.store.transaction(tx => tx.updateSubscription(subscription.id, input.immediate
      ? {
          status: 'canceled',
          cancelAtPeriodEnd: false,
          cancelReason: input.reason ?? 'canceled_immediately',
          currentPeriodEnd: now,
        }
      : {
          cancelAtPeriodEnd: true,
          cancelReason: input.reason ?? 'cancel_at_period_end',
        }));
  }

  /** Meter render completion against the job's hold (S4 render worker hook). */
  async meterRenderCompletion(input: {
    workspaceId: string;
    jobId: string;
    seconds: number;
    exports?: number;
    idempotencyKey?: string;
  }): Promise<{ charged: number }> {
    return this.metering.meterRenderCompletion(input);
  }

  // -------------------------------------------------------------------------
  // Export gate + maintenance tasks
  // -------------------------------------------------------------------------

  async assertExportAllowed(workspaceId: string, spec: { format?: string; resolution?: string }): Promise<void> {
    await this.entitlements.assertExportSpec(workspaceId, spec);
    const account = await this.ledger.getAccount(workspaceId);
    if (account.status !== 'active') {
      throw new BillingError('plan_limit_exceeded', `Billing account is '${account.status}'; exports are blocked.`);
    }
    if (account.balance - account.held <= 0) {
      throw new BillingError('insufficient_credits', 'No available credits. Top up before exporting.');
    }
  }

  async runMaintenance(now = this.now()): Promise<BillingMaintenanceResult> {
    const expiredHolds = await this.ledger.expireStaleHolds(now);
    const expired = await this.ledger.expireDueLots(now);
    const remindDays = this.options.expiryRemindDays ?? [7, 3, 1];
    const maxRemindDays = Math.max(...remindDays);
    const until = new Date(now.getTime() + maxRemindDays * 24 * 60 * 60_000);
    const reminders = await this.store.transaction(async (tx) => {
      const lots = await tx.listExpiringLots(now, until);
      const out: BillingMaintenanceResult['reminders'] = [];
      for (const lot of lots) {
        await tx.updateLot(lot.id, { expiryNotifiedAt: now });
        const daysLeft = lot.expiresAt
          ? Math.max(0, Math.ceil((lot.expiresAt.getTime() - now.getTime()) / (24 * 60 * 60_000)))
          : 0;
        out.push({
          lotId: lot.id,
          workspaceId: lot.workspaceId,
          remainingMicro: lot.remaining,
          expiresAt: lot.expiresAt ? lot.expiresAt.toISOString() : null,
          daysLeft,
        });
      }
      return out;
    });
    const trialsExpired = await this.store.transaction(async (tx) => {
      const trials = await tx.listTrialingEnding(now);
      for (const sub of trials) {
        await tx.updateSubscription(sub.id, { status: 'expired', cancelReason: 'trial_expired' });
      }
      return trials.length;
    });
    const renewalRemindDays = Math.max(1, this.options.renewalRemindDays ?? 3);
    const renewUntil = new Date(now.getTime() + renewalRemindDays * 24 * 60 * 60_000);
    const renewing = await this.store.transaction(tx => tx.listRenewingSubscriptions(now, renewUntil));
    const renewals = renewing.map(sub => ({
      subscriptionId: sub.id,
      workspaceId: sub.workspaceId,
      currentPeriodEnd: sub.currentPeriodEnd.toISOString(),
    }));
    const notifier = this.options.notifier;
    if (notifier) {
      for (const reminder of reminders) {
        try {
          await notifier.creditExpiryReminder({
            workspaceId: reminder.workspaceId,
            lotId: reminder.lotId,
            remainingMicro: reminder.remainingMicro,
            expiresAt: reminder.expiresAt ? new Date(reminder.expiresAt) : null,
            daysLeft: reminder.daysLeft,
          });
        } catch {
          // Reminder delivery is best-effort and must not block credit expiry sweeps.
        }
      }
      for (const sub of renewing) {
        try {
          const plan = await this.store.transaction(tx => tx.getPlanById(sub.planId));
          await notifier.renewalReminder({ workspaceId: sub.workspaceId, subscription: sub, plan });
        } catch {
          // Best effort; outbox dedupe prevents duplicate reminders on later sweeps.
        }
      }
    }
    return {
      reusedHolds: expiredHolds,
      expiredMicro: expired.expiredMicro,
      reclaimedLots: expired.reclaimedLots,
      reminders,
      renewals,
      trialsExpired,
    };
  }
}

export function microCreditsToDisplay(micro: number): number {
  return displayPartialCredits(micro);
}

export function creditsToMicroCredits(credits: number): number {
  return creditsToMicro(credits);
}

export { MICRO_PER_CREDIT };

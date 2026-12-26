import { randomUUID } from 'node:crypto';
import { BillingError } from './errors.ts';
import type { LedgerService } from './ledger.ts';
import { PricingService, type EstimateInput } from './prices.ts';
import type { BillingStore, UsageEventRow } from './store.ts';
import { DEFAULT_METRIC_PRICES_MICRO } from './units.ts';

export interface UsageEventInput {
  workspaceId: string;
  userId?: string | null;
  jobId?: string | null;
  provider: string;
  model?: string | null;
  modality: string;
  metric: string;
  quantity: number;
  unit: string;
  unitPriceCredits: number;
  amountCredits: number;
  providerCostMinor?: number | null;
  status?: 'reserved' | 'settled' | 'released';
  idempotencyKey: string;
}

/**
 * Metering translates gateway/render/speech activity into ledger settlements and
 * usage_events rows. Each public method is idempotent through its idempotency key
 * or the job-scoped hold.
 */
export class MeteringService {
  readonly prices: PricingService;
  private readonly store: BillingStore;
  private readonly ledger: LedgerService;

  constructor(
    store: BillingStore,
    ledger: LedgerService,
    prices?: PricingService,
  ) {
    this.store = store;
    this.ledger = ledger;
    this.prices = prices ?? new PricingService();
  }

  async recordUsageEvent(input: UsageEventInput): Promise<UsageEventRow> {
    return this.store.transaction(async (tx) => {
      const existing = await tx.findUsageEventByIdempotencyKey(input.idempotencyKey);
      if (existing) return existing;
      return tx.insertUsageEvent({
        workspaceId: input.workspaceId,
        userId: input.userId ?? null,
        jobId: input.jobId && /^[0-9a-f-]{36}$/i.test(input.jobId) ? input.jobId : null,
        provider: input.provider,
        model: input.model ?? null,
        modality: input.modality,
        metric: input.metric,
        quantity: String(input.quantity),
        unit: input.unit,
        unitPriceCredits: String(input.unitPriceCredits),
        amountCredits: Math.round(input.amountCredits),
        providerCostMinor: input.providerCostMinor === undefined || input.providerCostMinor === null
          ? null
          : String(input.providerCostMinor),
        status: input.status ?? 'settled',
        idempotencyKey: input.idempotencyKey,
      });
    });
  }

  /** Estimate the hold amount for a provider submission (micro-credits). */
  async estimateHoldMicro(input: EstimateInput): Promise<number> {
    return this.store.transaction(async (tx) => {
      const breakdown = await this.prices.estimateHold(tx, input);
      return breakdown.totalMicro;
    });
  }

  async estimateLlmMicro(input: { provider: string; modelId: string; inputTokens: number; outputTokens: number }): Promise<number> {
    return this.store.transaction(async (tx) => {
      const breakdown = await this.prices.estimateLlm(tx, input);
      return breakdown.totalMicro;
    });
  }

  /**
   * Post-paid LLM usage metering: holds the estimated amount, then settles the
   * actual token cost (or a caller-supplied actual amount) and records usage rows.
   */
  async meterLlmUsage(input: {
    workspaceId: string;
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    userId?: string | null;
    jobId?: string | null;
    idempotencyKey: string;
    actualMicro?: number;
    estimated?: boolean;
  }): Promise<{ charged: number; duplicate: boolean }> {
    const refId = input.jobId && /^[0-9a-f-]{36}$/i.test(input.jobId) ? input.jobId : randomUUID();
    const breakdown = await this.store.transaction(tx => this.prices.estimateLlm(tx, {
      provider: input.provider,
      modelId: input.modelId,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      ...(input.estimated ? { estimated: true } : {}),
    }));
    const estimatedTotal = breakdown.totalMicro;
    await this.ledger.hold({
      workspaceId: input.workspaceId,
      refType: 'llm',
      refId,
      amountMicro: estimatedTotal,
      idempotencyKey: `llm-hold:${input.idempotencyKey}`,
      metadata: { provider: input.provider, modelId: input.modelId, modality: 'llm' },
    });
    const actual = input.actualMicro !== undefined ? Math.max(0, Math.round(input.actualMicro)) : estimatedTotal;
    const primary = breakdown.lines[0];
    const settled = await this.ledger.settle({
      workspaceId: input.workspaceId,
      refType: 'llm',
      refId,
      actualMicro: actual,
      idempotencyKey: `llm-settle:${input.idempotencyKey}`,
      usageEvent: {
        userId: input.userId ?? null,
        jobId: input.jobId ?? null,
        provider: input.provider,
        model: input.modelId,
        modality: 'llm',
        metric: 'llm_total',
        quantity: input.inputTokens + input.outputTokens,
        unit: 'token',
        unitPriceCredits: primary?.unitPriceCredits ?? 0,
        providerCostMinor: breakdown.providerCostMinor,
        idempotencyKey: `usage:${input.idempotencyKey}`,
      },
    });
    return { charged: settled.charged, duplicate: settled.duplicate };
  }

  /** Record speech-to-text usage after a successful transcription. */
  async meterAsrUsage(input: {
    workspaceId: string;
    provider: string;
    modelId: string;
    seconds: number;
    userId?: string | null;
    jobId?: string | null;
    idempotencyKey: string;
  }): Promise<{ charged: number }> {
    const refId = input.jobId && /^[0-9a-f-]{36}$/i.test(input.jobId) ? input.jobId : randomUUID();
    const breakdown = await this.store.transaction(tx => this.prices.estimateAsr(tx, {
      provider: input.provider,
      modelId: input.modelId,
      seconds: input.seconds,
    }));
    const hold = await this.ledger.hold({
      workspaceId: input.workspaceId,
      refType: 'asr',
      refId,
      amountMicro: breakdown.totalMicro,
      idempotencyKey: `asr-hold:${input.idempotencyKey}`,
      metadata: { provider: input.provider, modelId: input.modelId, modality: 'audio' },
    });
    if (hold.duplicate) return { charged: 0 };
    const line = breakdown.lines[0];
    const settled = await this.ledger.settle({
      workspaceId: input.workspaceId,
      refType: 'asr',
      refId,
      actualMicro: breakdown.totalMicro,
      idempotencyKey: `asr-settle:${input.idempotencyKey}`,
      usageEvent: {
        userId: input.userId ?? null,
        jobId: input.jobId ?? null,
        provider: input.provider,
        model: input.modelId,
        modality: 'asr',
        metric: line?.metric ?? 'asr_second',
        quantity: line?.quantity ?? input.seconds,
        unit: line?.unit ?? 'second',
        unitPriceCredits: line?.unitPriceCredits ?? 0,
        providerCostMinor: breakdown.providerCostMinor,
        idempotencyKey: `usage:${input.idempotencyKey}`,
      },
    });
    return { charged: settled.charged };
  }

  /** Settle render usage on completion (holds first when no hold exists). */
  async meterRenderCompletion(input: {
    workspaceId: string;
    jobId: string;
    seconds: number;
    exports?: number;
    idempotencyKey?: string;
  }): Promise<{ charged: number }> {
    const key = input.idempotencyKey ?? `render:${input.jobId}`;
    const breakdown = await this.store.transaction(tx => this.prices.estimateRender(tx, {
      seconds: input.seconds,
      exports: input.exports ?? 1,
    }));
    const hold = await this.ledger.hold({
      workspaceId: input.workspaceId,
      refType: 'render',
      refId: input.jobId,
      amountMicro: breakdown.totalMicro,
      idempotencyKey: `render-hold:${key}`,
      metadata: { modality: 'render' },
    });
    if (hold.duplicate) return { charged: 0 };
    const line = breakdown.lines[0];
    const settled = await this.ledger.settle({
      workspaceId: input.workspaceId,
      refType: 'render',
      refId: input.jobId,
      actualMicro: breakdown.totalMicro,
      idempotencyKey: `render-settle:${key}`,
      usageEvent: {
        jobId: input.jobId,
        provider: 'local-render',
        model: 'render-worker',
        modality: 'render',
        metric: line?.metric ?? 'render_second',
        quantity: line?.quantity ?? input.seconds,
        unit: line?.unit ?? 'second',
        unitPriceCredits: line?.unitPriceCredits ?? DEFAULT_METRIC_PRICES_MICRO.render_second.priceMicro,
        providerCostMinor: breakdown.providerCostMinor,
        idempotencyKey: `usage:render:${key}`,
      },
    });
    return { charged: settled.charged };
  }

  /** Release a hold when a render job fails/cancels. */
  async releaseJobHold(workspaceId: string, refType: string, refId: string, reason?: string): Promise<void> {
    try {
      await this.ledger.release({ workspaceId, refType, refId, reason });
    } catch (error) {
      if (error instanceof BillingError && error.code === 'hold_not_found') return;
      throw error;
    }
  }
}

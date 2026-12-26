import type { Modality } from '../../shared/gateway.ts';
import type { BillingService } from './service.ts';

/**
 * Billing hook surface used by the model gateway. S4 replaces the default
 * NoopBillingHooks with `LedgerBillingHooks`, which authorizes plan entitlements,
 * freezes credits before submission and settles/releases on terminal states.
 */
export interface BillingHookContext {
  readonly workspaceId: string;
  readonly jobId: string;
  readonly refType?: string;
  readonly modality: Modality;
  readonly provider: string;
  readonly modelId: string;
  readonly prompt?: string;
  readonly parameters?: Record<string, unknown>;
}

export interface BillingHoldResult {
  readonly holdId?: string;
  readonly amountCredits?: number;
}

export interface BillingJobTerminalContext {
  readonly workspaceId: string;
  readonly jobId: string;
  readonly refType?: string;
  readonly modality?: Modality;
  readonly provider?: string;
  readonly modelId?: string;
}

export interface BillingHooks {
  assertAndHold(ctx: BillingHookContext): Promise<BillingHoldResult | void>;
  settle?(ctx: BillingHookContext & { holdId?: string; usage?: Record<string, unknown> }): Promise<void>;
  release?(ctx: BillingHookContext & { holdId?: string; reason?: string }): Promise<void>;
  /** Worker-side terminal settlement by job reference (no gateway context needed). */
  settleJob?(ctx: BillingJobTerminalContext & { usage?: Record<string, unknown> }): Promise<void>;
  /** Worker-side release on failure/cancel. */
  releaseJob?(ctx: BillingJobTerminalContext & { reason?: string }): Promise<void>;
}

export class NoopBillingHooks implements BillingHooks {
  async assertAndHold(): Promise<void> {
    // Billing disabled or direct gateway construction in unit tests.
  }

  async settle(): Promise<void> {}

  async release(): Promise<void> {}

  async settleJob(): Promise<void> {}

  async releaseJob(): Promise<void> {}
}

/**
 * Real ledger-backed hooks. Enforcement happens in `BillingService.authorizeAndHold`
 * (plan model whitelist, concurrency limit, zero-balance rejection, spend cap and
 * credit hold). Settlement charges actual usage and releases the remaining hold.
 */
export class LedgerBillingHooks implements BillingHooks {
  private readonly billing: BillingService;

  constructor(billing: BillingService) {
    this.billing = billing;
  }

  async assertAndHold(ctx: BillingHookContext): Promise<BillingHoldResult> {
    const result = await this.billing.authorizeAndHold({
      workspaceId: ctx.workspaceId,
      refType: ctx.refType ?? 'job',
      refId: ctx.jobId,
      modality: ctx.modality,
      provider: ctx.provider,
      modelId: ctx.modelId,
      ...(ctx.prompt !== undefined ? { prompt: ctx.prompt } : {}),
      ...(ctx.parameters !== undefined ? { parameters: ctx.parameters } : {}),
    });
    return { holdId: result.holdId, amountCredits: result.amountCredits };
  }

  async settle(ctx: BillingHookContext & { holdId?: string; usage?: Record<string, unknown> }): Promise<void> {
    await this.billing.settleJob({
      workspaceId: ctx.workspaceId,
      jobId: ctx.jobId,
      refType: ctx.refType ?? 'job',
      modality: ctx.modality,
      provider: ctx.provider,
      modelId: ctx.modelId,
      ...(ctx.usage !== undefined ? { usage: ctx.usage } : {}),
    });
  }

  async release(ctx: BillingHookContext & { holdId?: string; reason?: string }): Promise<void> {
    await this.billing.releaseJob({
      workspaceId: ctx.workspaceId,
      jobId: ctx.jobId,
      refType: ctx.refType ?? 'job',
      ...(ctx.reason ? { reason: ctx.reason } : {}),
    });
  }

  async settleJob(ctx: BillingJobTerminalContext & { usage?: Record<string, unknown> }): Promise<void> {
    await this.billing.settleJob({
      workspaceId: ctx.workspaceId,
      jobId: ctx.jobId,
      refType: ctx.refType ?? 'job',
      ...(ctx.modality ? { modality: ctx.modality } : {}),
      ...(ctx.provider ? { provider: ctx.provider } : {}),
      ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
      ...(ctx.usage !== undefined ? { usage: ctx.usage } : {}),
    });
  }

  async releaseJob(ctx: BillingJobTerminalContext & { reason?: string }): Promise<void> {
    await this.billing.releaseJob({
      workspaceId: ctx.workspaceId,
      jobId: ctx.jobId,
      refType: ctx.refType ?? 'job',
      ...(ctx.reason ? { reason: ctx.reason } : {}),
    });
  }
}

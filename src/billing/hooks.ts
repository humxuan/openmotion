import type { Modality } from '../../shared/gateway.ts';

/**
 * S2 leaves billing integration as a no-op hook surface. S4 replaces the default
 * NoopBillingHook with the credit ledger (assertAndHold / settle / release).
 */
export interface BillingHookContext {
  readonly workspaceId: string;
  readonly jobId: string;
  readonly modality: Modality;
  readonly provider: string;
  readonly modelId: string;
}

export interface BillingHoldResult {
  readonly holdId?: string;
  readonly amountCredits?: number;
}

export interface BillingHooks {
  assertAndHold(ctx: BillingHookContext): Promise<BillingHoldResult | void>;
  settle?(ctx: BillingHookContext & { holdId?: string; usage?: Record<string, unknown> }): Promise<void>;
  release?(ctx: BillingHookContext & { holdId?: string; reason?: string }): Promise<void>;
}

export class NoopBillingHooks implements BillingHooks {
  async assertAndHold(): Promise<void> {
    // Billing ledger lands in S4; S2 only carries the hook points.
  }

  async settle(): Promise<void> {}

  async release(): Promise<void> {}
}

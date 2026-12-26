import type { Modality, Model } from '../../shared/gateway.ts';
import { MockModelGateway, type MockModelGatewayOptions } from './mock-model-adapter.ts';
import type {
  GatewayBillingSummary,
  GatewayCallContext,
  GatewaySubmitInput,
  GatewayTaskOutput,
  GatewayTaskPollResult,
  LinkModelEntry,
  PlatformModelGateway,
  TranscriptSegment,
} from './model-gateway.ts';

export interface OwnModelGatewayOptions {
  /** Provider overrides used by deterministic local development and tests. */
  mock?: MockModelGatewayOptions;
  /** Placeholder plan label until the billing ledger (S4) replaces the local summary. */
  plan?: string;
}

/**
 * Self-hosted `PlatformModelGateway` (`MODEL_GATEWAY_MODE=own`).
 *
 * S1 wires a deterministic mock provider so the full offline flow (generate → preview →
 * export) works without any external network. S2 replaces the provider binding with
 * `src/providers/registry.ts` adapters; the gateway contract, local billing summary and
 * routing surface stay the same.
 */
export class OwnModelGateway implements PlatformModelGateway {
  readonly providerId = 'own' as const;
  readonly mode = 'own' as const;
  private readonly provider: MockModelGateway;
  private readonly plan: string;

  constructor(options: OwnModelGatewayOptions = {}) {
    this.provider = new MockModelGateway(options.mock);
    this.plan = options.plan ?? 'self-hosted';
  }

  listMediaModels(ctx: GatewayCallContext): Promise<Model[]> {
    return this.provider.listMediaModels(ctx);
  }

  listLinkModels(ctx: GatewayCallContext): Promise<LinkModelEntry[]> {
    return this.provider.listLinkModels(ctx);
  }

  uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }> {
    return this.provider.uploadReference(ctx, input);
  }

  submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }> {
    return this.provider.submitTask(ctx, input);
  }

  pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult> {
    return this.provider.pollTask(ctx, input);
  }

  downloadOutput(ctx: GatewayCallContext, output: GatewayTaskOutput): Promise<ReadableStream<Uint8Array>> {
    return this.provider.downloadOutput(ctx, output);
  }

  /** Local placeholder subscription summary until S4 wires billing accounts and ledgers. */
  async getBillingSummary(_ctx: GatewayCallContext): Promise<GatewayBillingSummary> {
    return {
      plan: this.plan,
      mediaEntitlement: 'included',
      hasBalance: true,
    };
  }

  transcribeAudio(
    ctx: GatewayCallContext,
    input: { audioWav: Buffer; modelId?: string; language?: string; parameters?: Record<string, unknown> },
  ): Promise<TranscriptSegment[]> {
    return this.provider.transcribeAudio!(ctx, input);
  }
}

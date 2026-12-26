import type { Modality } from '../../shared/gateway.ts';
import type { BillingTx, PricingRow } from './store.ts';
import { DEFAULT_METRIC_PRICES_MICRO, MICRO_PER_CREDIT } from './units.ts';

export interface EstimateInput {
  provider: string;
  modelId: string;
  modality: Modality;
  prompt?: string;
  parameters?: Record<string, unknown>;
}

export interface UsageLine {
  metric: string;
  unit: string;
  quantity: number;
  unitPriceCredits: number;
  amountMicro: number;
  providerCostMinor: number;
}

export interface UsageBreakdown {
  lines: UsageLine[];
  totalMicro: number;
  providerCostMinor: number;
}

export interface LlmUsageInput {
  provider: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  estimated?: boolean;
}

function positiveNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) > 0) {
      return Number(value);
    }
  }
  return undefined;
}

function parseDurationSeconds(parameters: Record<string, unknown>): number {
  const duration = positiveNumber(parameters.duration, parameters.durationSec, parameters.seconds, parameters.length);
  if (duration !== undefined) return duration;
  const text = typeof parameters.duration === 'string' ? parameters.duration.trim().toLowerCase() : '';
  const mmss = /^(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2]);
  return 5;
}

/** Pricing resolution and usage estimation shared by holds and settlements. */
export class PricingService {
  async findPrice(tx: BillingTx, provider: string, model: string, metric: string): Promise<PricingRow | null> {
    const row = await tx.findPricing(provider, model, metric);
    if (row && Number(row.unitPriceCredits) > 0) return row;
    // Fall back to a provider-agnostic row (`provider='*'`, `model='*'`) when configured.
    if (provider !== '*' || model !== '*') {
      const fallback = await tx.findPricing('*', '*', metric);
      if (fallback && Number(fallback.unitPriceCredits) > 0) return fallback;
    }
    return row && Number(row.unitPriceCredits) > 0 ? row : null;
  }

  private priceOrFallback(row: PricingRow | null, metric: string): { priceMicro: number; costMinor: number; unit: string } {
    const fallback = DEFAULT_METRIC_PRICES_MICRO[metric];
    if (row) {
      return {
        priceMicro: Number(row.unitPriceCredits),
        costMinor: row.providerCostMinor === null ? (fallback?.costMinor ?? 0) : Number(row.providerCostMinor),
        unit: row.unit,
      };
    }
    if (fallback) return { priceMicro: fallback.priceMicro, costMinor: fallback.costMinor, unit: fallback.unit };
    return { priceMicro: 0, costMinor: 0, unit: 'unit' };
  }

  private async line(
    tx: BillingTx,
    provider: string,
    model: string,
    metric: string,
    quantity: number,
  ): Promise<UsageLine> {
    const row = await this.findPrice(tx, provider, model, metric);
    const price = this.priceOrFallback(row, metric);
    const normalizedQuantity = Math.max(0, quantity);
    const raw = normalizedQuantity * price.priceMicro;
    const amountMicro = price.priceMicro > 0 && raw > 0 ? Math.max(1, Math.ceil(raw)) : 0;
    return {
      metric,
      unit: price.unit,
      quantity: normalizedQuantity,
      unitPriceCredits: price.priceMicro,
      amountMicro,
      providerCostMinor: normalizedQuantity * price.costMinor,
    };
  }

  /** Estimate the maximum hold for a media or speech submission. */
  async estimateHold(tx: BillingTx, input: EstimateInput): Promise<UsageBreakdown> {
    const parameters = input.parameters ?? {};
    const prompt = input.prompt ?? '';
    const lines: UsageLine[] = [];
    if (input.modality === 'image') {
      const count = positiveNumber(parameters.count, parameters.n, parameters.numImages) ?? 1;
      lines.push(await this.line(tx, input.provider, input.modelId, 'image', count));
    } else if (input.modality === 'video') {
      const seconds = parseDurationSeconds(parameters);
      lines.push(await this.line(tx, input.provider, input.modelId, 'video_second', seconds));
    } else if (input.modality === 'audio') {
      const chars = positiveNumber(parameters.characters, parameters.chars) ?? Math.max(1, prompt.length || 100);
      lines.push(await this.line(tx, input.provider, input.modelId, 'tts_char', chars));
    }
    return summarize(lines);
  }

  /** Estimate LLM token usage (input + output). Tokens are billed per 1k tokens. */
  async estimateLlm(tx: BillingTx, input: LlmUsageInput): Promise<UsageBreakdown> {
    const inputKilo = Math.max(0, input.inputTokens) / 1000;
    const outputKilo = Math.max(0, input.outputTokens) / 1000;
    const lines = [
      await this.line(tx, input.provider, input.modelId, 'llm_input_token', inputKilo),
      await this.line(tx, input.provider, input.modelId, 'llm_output_token', outputKilo),
    ];
    return summarize(lines);
  }

  async estimateRender(tx: BillingTx, input: { seconds: number; exports?: number }): Promise<UsageBreakdown> {
    const lines = [
      await this.line(tx, '*', '*', 'render_second', Math.max(0, input.seconds)),
      await this.line(tx, '*', '*', 'render_export', Math.max(0, input.exports ?? 1)),
    ];
    return summarize(lines);
  }

  async estimateAsr(tx: BillingTx, input: { provider: string; modelId: string; seconds?: number; bytes?: number }): Promise<UsageBreakdown> {
    // 16 kHz mono 16-bit WAV ≈ 32 bytes per second; used only when duration is unknown.
    const seconds = input.seconds ?? (input.bytes ? input.bytes / 32_000 : 1);
    return summarize([await this.line(tx, input.provider, input.modelId, 'asr_second', Math.max(0.1, seconds))]);
  }

  /**
   * Compute actual usage from settlement metadata. Falls back to the estimate when the
   * provider did not report billable quantities.
   */
  async settleUsage(
    tx: BillingTx,
    input: EstimateInput & {
      usage?: Record<string, unknown>;
      fallbackMicro?: number;
    },
  ): Promise<UsageBreakdown> {
    const usage = input.usage ?? {};
    const parameters = input.parameters ?? {};
    const lines: UsageLine[] = [];
    if (input.modality === 'image') {
      const count = positiveNumber(usage.images, usage.count, usage.outputs) ?? positiveNumber(parameters.count, parameters.n) ?? 1;
      lines.push(await this.line(tx, input.provider, input.modelId, 'image', count));
    } else if (input.modality === 'video') {
      const seconds = positiveNumber(usage.seconds, usage.duration, usage.videoSeconds) ?? parseDurationSeconds(parameters);
      lines.push(await this.line(tx, input.provider, input.modelId, 'video_second', seconds));
    } else if (input.modality === 'audio') {
      const chars = positiveNumber(usage.characters, usage.chars, usage.ttsChars)
        ?? Math.max(1, input.prompt?.length ?? 100);
      lines.push(await this.line(tx, input.provider, input.modelId, 'tts_char', chars));
    }
    if (lines.length === 0) {
      const total = Math.max(0, Math.round(input.fallbackMicro ?? 0));
      return { lines: [], totalMicro: total, providerCostMinor: 0 };
    }
    return summarize(lines);
  }
}

function summarize(lines: UsageLine[]): UsageBreakdown {
  return {
    lines,
    totalMicro: lines.reduce((sum, line) => sum + line.amountMicro, 0),
    providerCostMinor: lines.reduce((sum, line) => sum + line.providerCostMinor, 0),
  };
}

export function microCreditsFromCredits(credits: number): number {
  return Math.round(credits * MICRO_PER_CREDIT);
}

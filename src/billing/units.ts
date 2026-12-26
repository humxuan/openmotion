/** Internal credit unit: 1 credit = 1,000,000 micro-credits (integer arithmetic). */
export const MICRO_PER_CREDIT = 1_000_000;

/** Plan order used by `model_catalog.min_plan` and plan feature inheritance. */
export const PLAN_RANK: Readonly<Record<string, number>> = {
  free: 0,
  starter: 1,
  pro: 2,
  team: 3,
};

export function planRank(code: string | undefined | null): number {
  if (!code) return 0;
  const normalized = code.trim().toLowerCase();
  return PLAN_RANK[normalized] ?? 0;
}

export function creditsToMicro(credits: number): number {
  return Math.round(credits * MICRO_PER_CREDIT);
}

export function microToCredits(micro: number): number {
  return Math.round((micro / MICRO_PER_CREDIT) * 1_000_000) / 1_000_000;
}

export function displayPartialCredits(micro: number): number {
  return Math.round(micro) / MICRO_PER_CREDIT;
}

/** Parse resolution labels such as `720p`, `1080p`, `2K`, `4K`, `2160p` to a height score. */
export function resolutionScore(label: string | undefined | null): number | undefined {
  if (!label) return undefined;
  const trimmed = label.trim().toUpperCase();
  const kMatch = /^(\d+(?:\.\d+)?)K$/.exec(trimmed);
  if (kMatch) return Math.round(Number(kMatch[1]) * 1000);
  const pMatch = /^(\d{3,4})P?$/.exec(trimmed);
  if (pMatch) return Number(pMatch[1]);
  return undefined;
}

export const DEFAULT_METRIC_PRICES_MICRO: Readonly<Record<string, { priceMicro: number; costMinor: number; unit: string }>> = {
  llm_input_token: { priceMicro: 1_000_000, costMinor: 0.5, unit: '1k_tokens' },
  llm_output_token: { priceMicro: 3_000_000, costMinor: 1.5, unit: '1k_tokens' },
  image: { priceMicro: 20_000_000, costMinor: 8, unit: 'image' },
  video_second: { priceMicro: 15_000_000, costMinor: 6, unit: 'second' },
  tts_char: { priceMicro: 50_000, costMinor: 0.02, unit: 'char' },
  asr_second: { priceMicro: 100_000, costMinor: 0.04, unit: 'second' },
  render_second: { priceMicro: 2_000_000, costMinor: 0.8, unit: 'second' },
  render_export: { priceMicro: 5_000_000, costMinor: 2, unit: 'export' },
};

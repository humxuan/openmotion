import { seedModelRows, seedPricingRows } from '../providers/catalog.ts';
import type { BillingStore, BillingTx, NewPlan } from './store.ts';
import { DEFAULT_METRIC_PRICES_MICRO, creditsToMicro } from './units.ts';

export interface SeedPlanDefinition extends NewPlan {
  code: string;
  name: string;
}

/** Default plan line-up. Prices are in CNY fen; credits are stored in micro-credits. */
export const DEFAULT_PLANS: readonly SeedPlanDefinition[] = [
  {
    code: 'free',
    name: 'Free',
    description: 'Local self-hosted starter workspace with limited concurrency and exports.',
    priceCnyMinor: 0,
    yearlyPriceCnyMinor: 0,
    period: 'month',
    includedSeats: 1,
    seatPriceCnyMinor: 0,
    monthlyCredits: 0,
    trialDays: 0,
    trialCredits: 0,
    features: {
      allowed_models: ['mock:*', 'self-hosted:*'],
      max_concurrency: 1,
      max_resolution: '1080p',
      export_formats: ['mp4', 'webm'],
    },
    refundPolicy: { mode: 'unused_prorated' },
    active: true,
    sortOrder: 0,
  },
  {
    code: 'starter',
    name: 'Starter',
    description: 'Solo creators: monthly credits, all model channels, 1080p exports.',
    priceCnyMinor: 2900,
    yearlyPriceCnyMinor: 29000,
    period: 'month',
    includedSeats: 1,
    seatPriceCnyMinor: 1900,
    monthlyCredits: creditsToMicro(1000),
    trialDays: 7,
    trialCredits: creditsToMicro(100),
    features: {
      allowed_models: ['*'],
      max_concurrency: 2,
      max_resolution: '1080p',
      export_formats: ['mp4', 'webm'],
    },
    refundPolicy: { mode: 'unused_prorated' },
    active: true,
    sortOrder: 1,
  },
  {
    code: 'pro',
    name: 'Pro',
    description: 'Growing teams: larger credit grant, 4K exports and more seats.',
    priceCnyMinor: 9900,
    yearlyPriceCnyMinor: 99000,
    period: 'month',
    includedSeats: 3,
    seatPriceCnyMinor: 2900,
    monthlyCredits: creditsToMicro(5000),
    trialDays: 7,
    trialCredits: creditsToMicro(200),
    features: {
      allowed_models: ['*'],
      max_concurrency: 4,
      max_resolution: '2160p',
      export_formats: ['mp4', 'webm', 'mov'],
    },
    refundPolicy: { mode: 'unused_prorated' },
    active: true,
    sortOrder: 2,
  },
  {
    code: 'team',
    name: 'Team',
    description: 'Organizations: highest concurrency, seats and credit allowance.',
    priceCnyMinor: 29900,
    yearlyPriceCnyMinor: 299000,
    period: 'month',
    includedSeats: 5,
    seatPriceCnyMinor: 3900,
    monthlyCredits: creditsToMicro(20000),
    trialDays: 14,
    trialCredits: creditsToMicro(500),
    features: {
      allowed_models: ['*'],
      max_concurrency: 8,
      max_resolution: '2160p',
      export_formats: ['mp4', 'webm', 'mov', 'gif'],
    },
    refundPolicy: { mode: 'unused_prorated' },
    active: true,
    sortOrder: 3,
  },
];

export const DEFAULT_CREDIT_PACKS = [
  { code: 'pack_1k', name: '1,000 credits', credits: creditsToMicro(1000), bonusCredits: 0, priceCnyMinor: 990, validDays: 365, sortOrder: 0, active: true },
  { code: 'pack_5k', name: '5,000 credits', credits: creditsToMicro(5000), bonusCredits: creditsToMicro(500), priceCnyMinor: 4900, validDays: 365, sortOrder: 1, active: true },
  { code: 'pack_20k', name: '20,000 credits', credits: creditsToMicro(20000), bonusCredits: creditsToMicro(3000), priceCnyMinor: 19900, validDays: 365, sortOrder: 2, active: true },
] as const;

async function updateZeroPricing(tx: BillingTx): Promise<number> {
  let updated = 0;
  const rows = await tx.listPricing();
  for (const row of rows) {
    const target = DEFAULT_METRIC_PRICES_MICRO[row.metric];
    if (!target) continue;
    if (Number(row.unitPriceCredits) > 0 && row.providerCostMinor !== null && Number(row.providerCostMinor) > 0) continue;
    await tx.updatePricing(row.id, {
      unitPriceCredits: String(target.priceMicro),
      providerCostMinor: row.providerCostMinor === null || Number(row.providerCostMinor) <= 0
        ? String(target.costMinor)
        : row.providerCostMinor,
    });
    updated += 1;
  }
  return updated;
}

/**
 * Idempotent billing seeds: seed catalog from S2 presets, fill zero placeholder
 * prices with initial values, then create plans, credit packs and render pricing.
 */
export async function ensureBillingSeed(store: BillingStore): Promise<{
  plansInserted: number;
  packsInserted: number;
  pricingUpdated: number;
}> {
  return store.transaction(async (tx) => {
    await tx.seedModelCatalog(seedModelRows());
    await tx.seedPricingCatalog(seedPricingRows());
    let pricingUpdated = await updateZeroPricing(tx);

    let plansInserted = 0;
    for (const plan of DEFAULT_PLANS) {
      const existing = await tx.getPlanByCode(plan.code);
      if (existing) continue;
      await tx.insertPlan(plan);
      plansInserted += 1;
    }

    let packsInserted = 0;
    for (const pack of DEFAULT_CREDIT_PACKS) {
      const existing = await tx.getCreditPackByCode(pack.code);
      if (existing) continue;
      await tx.insertCreditPack(pack);
      packsInserted += 1;
    }

    // Render pricing is provider-agnostic (no model catalog entries exist for render).
    const existingPricing = await tx.listPricing('*', '*');
    for (const metric of ['render_second', 'render_export']) {
      if (existingPricing.some(row => row.metric === metric)) continue;
      const target = DEFAULT_METRIC_PRICES_MICRO[metric];
      await tx.insertPricing({
        provider: '*',
        model: '*',
        metric,
        unit: target.unit,
        unitPriceCredits: String(target.priceMicro),
        providerCostMinor: String(target.costMinor),
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      });
      pricingUpdated += 1;
    }

    return { plansInserted, packsInserted, pricingUpdated };
  });
}

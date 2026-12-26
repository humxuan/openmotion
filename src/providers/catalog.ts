import presets from '../../shared/saas-model-presets.json' with { type: 'json' };
import type { Database } from '../db/client.ts';
import { modelCatalog, pricingCatalog } from '../db/schema/saas/providers.ts';

export type SeedPresetModel = {
  modelId: string;
  alias?: string;
  modality: 'llm' | 'image' | 'video' | 'audio' | 'asr' | string;
  caps?: string[];
  default?: boolean;
  status?: 'ok' | 'pending_id' | string;
  verified?: boolean;
  source?: string;
  note?: string;
};

export type SeedPresetProvider = {
  id: string;
  label: string;
  baseUrl?: string;
  auth?: { type: string; envKey?: string };
  enabled?: boolean;
  capabilities?: string[];
  source?: string;
  models?: SeedPresetModel[];
};

export interface SeedProviderDefinition {
  id: string;
  label: string;
  baseUrl: string;
  apiKeyEnv?: string;
  capabilities: string[];
}

export interface SeedModelRow {
  provider: string;
  modelId: string;
  displayName: string;
  modalities: string[];
  capabilities: Record<string, unknown>;
  enabled: boolean;
  isDefault: boolean;
  minPlan: null;
  inputPriceCredits: string;
  outputPriceCredits: string;
  unit: string;
  source: 'seed';
  verified: boolean;
}

export interface SeedPricingRow {
  provider: string;
  model: string;
  metric: string;
  unit: string;
  unitPriceCredits: string;
  effectiveFrom: Date;
}

/** Fixed effective date keeps seed inserts idempotent across restarts. */
export const SEED_PRICING_EFFECTIVE_FROM = new Date('2026-01-01T00:00:00.000Z');

const presetsSource = presets as unknown as {
  providers?: SeedPresetProvider[];
  routes?: Record<string, unknown>;
};

export function seedPresetProviders(): SeedPresetProvider[] {
  return Array.isArray(presetsSource.providers) ? presetsSource.providers : [];
}

export function seedPresetRoutes(): Record<string, unknown> {
  return presetsSource.routes ?? {};
}

export function modalitiesForSeedModel(model: SeedPresetModel): string[] {
  switch (model.modality) {
    case 'llm':
      return ['llm'];
    case 'image':
      return ['image'];
    case 'video':
      return ['video'];
    case 'audio':
      return ['audio', 'tts'];
    case 'asr':
      return ['asr'];
    default:
      return model.modality ? [String(model.modality)] : [];
  }
}

function unitForModality(modality: string): string {
  switch (modality) {
    case 'llm':
      return '1k_tokens';
    case 'image':
      return 'image';
    case 'video':
      return 'second';
    case 'audio':
      return 'char';
    case 'asr':
      return 'second';
    default:
      return 'unit';
  }
}

export function seedModelRows(): SeedModelRow[] {
  const rows: SeedModelRow[] = [];
  for (const provider of seedPresetProviders()) {
    for (const model of provider.models ?? []) {
      const modelId = typeof model.modelId === 'string' ? model.modelId.trim() : '';
      if (!modelId || model.status === 'pending_id') continue; // Unverified pending IDs are never enabled.
      rows.push({
        provider: provider.id,
        modelId,
        displayName: model.alias?.trim() || modelId,
        modalities: modalitiesForSeedModel(model),
        capabilities: {
          caps: Array.isArray(model.caps) ? model.caps : [],
          ...(model.default ? { default: true } : {}),
          ...(model.note ? { note: model.note } : {}),
          ...(model.source ? { presetSource: model.source } : {}),
          status: model.status ?? 'ok',
        },
        enabled: model.status !== 'pending_id' && provider.enabled !== false,
        isDefault: Boolean(model.default),
        minPlan: null,
        inputPriceCredits: '0',
        outputPriceCredits: '0',
        unit: unitForModality(model.modality),
        source: 'seed',
        verified: Boolean(model.verified),
      });
    }
  }
  return rows;
}

export function seedPricingRows(): SeedPricingRow[] {
  const rows: SeedPricingRow[] = [];
  for (const model of seedModelRows()) {
    const base = {
      provider: model.provider,
      model: model.modelId,
      unitPriceCredits: '0',
      effectiveFrom: SEED_PRICING_EFFECTIVE_FROM,
    };
    if (model.modalities.includes('llm')) {
      rows.push(
        { ...base, metric: 'llm_input_token', unit: '1k_tokens' },
        { ...base, metric: 'llm_output_token', unit: '1k_tokens' },
      );
    } else if (model.modalities.includes('image')) {
      rows.push({ ...base, metric: 'image', unit: 'image' });
    } else if (model.modalities.includes('video')) {
      rows.push({ ...base, metric: 'video_second', unit: 'second' });
    } else if (model.modalities.includes('tts') || model.modalities.includes('audio')) {
      rows.push({ ...base, metric: 'tts_char', unit: 'char' });
    } else if (model.modalities.includes('asr')) {
      rows.push({ ...base, metric: 'asr_second', unit: 'second' });
    }
  }
  return rows;
}

export function seedProviderDefinitions(): SeedProviderDefinition[] {
  const definitions = seedPresetProviders().map((provider) => ({
    id: provider.id,
    label: provider.label,
    baseUrl: provider.baseUrl ?? '',
    apiKeyEnv: provider.auth?.envKey,
    capabilities: Array.isArray(provider.capabilities) ? provider.capabilities : [],
  }));
  // Kling is configured via an access/secret pair and is not part of the preset JSON provider list.
  if (!definitions.some(definition => definition.id === 'kling')) {
    definitions.push({
      id: 'kling',
      label: 'Kling 可灵',
      baseUrl: 'https://api.klingai.com',
      apiKeyEnv: 'KLING_ACCESS_KEY',
      capabilities: ['video'],
    });
  }
  return definitions;
}

/** Idempotently seed the model/pricing catalogs; safe to run on every startup. */
export async function ensureSeedCatalog(db: Database): Promise<void> {
  const models = seedModelRows();
  if (models.length > 0) {
    await db.insert(modelCatalog).values(models).onConflictDoNothing();
  }
  const pricing = seedPricingRows();
  if (pricing.length > 0) {
    await db.insert(pricingCatalog).values(pricing).onConflictDoNothing();
  }
}

import { BillingError } from './errors.ts';
import type { BillingStore, BillingTx, PlanRow } from './store.ts';
import { planRank, resolutionScore } from './units.ts';

export interface PlanFeatures {
  allowed_models?: string[];
  max_concurrency?: number;
  max_resolution?: string;
  export_formats?: string[];
  [key: string]: unknown;
}

export interface ResolvedPlan {
  readonly code: string;
  readonly name: string;
  readonly row: PlanRow | null;
  readonly features: PlanFeatures;
}

export interface EntitlementsSnapshot {
  readonly planCode: string;
  readonly planName: string;
  readonly features: PlanFeatures;
}

const DEFAULT_FREE_FEATURES: PlanFeatures = {
  allowed_models: ['*'],
  max_concurrency: 1,
  max_resolution: '1080p',
  export_formats: ['mp4', 'webm', 'mov', 'gif'],
};

const ALL_EXPORT_FORMATS = ['mp4', 'webm', 'mov', 'gif'];

function normalizeFeatures(raw: Record<string, unknown>): PlanFeatures {
  const features: PlanFeatures = {};
  if (Array.isArray(raw.allowed_models)) {
    features.allowed_models = raw.allowed_models.filter((value): value is string => typeof value === 'string');
  }
  if (typeof raw.max_concurrency === 'number' && raw.max_concurrency > 0) {
    features.max_concurrency = raw.max_concurrency;
  }
  if (typeof raw.max_resolution === 'string' && raw.max_resolution.trim()) {
    features.max_resolution = raw.max_resolution.trim();
  }
  if (Array.isArray(raw.export_formats)) {
    features.export_formats = raw.export_formats
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.toLowerCase());
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!['allowed_models', 'max_concurrency', 'max_resolution', 'export_formats'].includes(key)) {
      features[key] = value;
    }
  }
  return features;
}

/** Resolves plan features, enforces model/plan/concurrency/export gates. */
export class EntitlementsService {
  private readonly store: BillingStore;
  private readonly options: { defaultPlanCode?: string };

  constructor(
    store: BillingStore,
    options: { defaultPlanCode?: string } = {},
  ) {
    this.store = store;
    this.options = options;
  }

  private async resolvePlan(tx: BillingTx, workspaceId: string): Promise<ResolvedPlan> {
    const subscription = await tx.getActiveSubscription(workspaceId);
    if (subscription) {
      const plan = await tx.getPlanById(subscription.planId);
      if (plan && plan.active !== false) {
        return {
          code: plan.code,
          name: plan.name,
          row: plan,
          features: { ...DEFAULT_FREE_FEATURES, ...normalizeFeatures(plan.features) },
        };
      }
    }
    const defaultCode = this.options.defaultPlanCode ?? 'free';
    const fallback = await tx.getPlanByCode(defaultCode);
    if (fallback) {
      return {
        code: fallback.code,
        name: fallback.name,
        row: fallback,
        features: { ...DEFAULT_FREE_FEATURES, ...normalizeFeatures(fallback.features) },
      };
    }
    return { code: defaultCode, name: defaultCode, row: null, features: { ...DEFAULT_FREE_FEATURES } };
  }

  async resolvePlanFor(workspaceId: string): Promise<ResolvedPlan> {
    return this.store.transaction(tx => this.resolvePlan(tx, workspaceId));
  }

  async snapshot(workspaceId: string): Promise<EntitlementsSnapshot> {
    return this.store.transaction(async (tx) => {
      const plan = await this.resolvePlan(tx, workspaceId);
      return { planCode: plan.code, planName: plan.name, features: plan.features };
    });
  }

  async assertModelAllowed(workspaceId: string, provider: string, modelId: string): Promise<void> {
    await this.store.transaction(tx => this.assertModelAllowedTx(tx, workspaceId, provider, modelId));
  }

  async assertModelAllowedTx(tx: BillingTx, workspaceId: string, provider: string, modelId: string): Promise<ResolvedPlan> {
    const plan = await this.resolvePlan(tx, workspaceId);
    const allowed = plan.features.allowed_models;
    if (Array.isArray(allowed) && allowed.length > 0) {
      const route = `${provider}:${modelId}`;
      const permitted = allowed.some((pattern) => {
        const trimmed = pattern.trim();
        if (!trimmed) return false;
        if (trimmed === '*') return true;
        if (trimmed === route || trimmed === provider || trimmed === modelId) return true;
        if (trimmed.endsWith(':*') && trimmed.slice(0, -2) === provider) return true;
        if (trimmed.startsWith('*:') && trimmed.slice(2) === modelId) return true;
        return false;
      });
      if (!permitted) {
        throw new BillingError(
          'plan_limit_exceeded',
          `Model '${route}' is not included in plan '${plan.code}'.`,
        );
      }
    }
    const modelRow = await tx.findModelCatalog(provider, modelId);
    if (modelRow?.minPlan && planRank(plan.code) < planRank(modelRow.minPlan)) {
      throw new BillingError(
        'plan_limit_exceeded',
        `Model '${provider}:${modelId}' requires plan '${modelRow.minPlan}' or higher (current: '${plan.code}').`,
      );
    }
    return plan;
  }

  async assertConcurrency(workspaceId: string, activeHolds?: number): Promise<void> {
    await this.store.transaction(async (tx) => {
      const plan = await this.resolvePlan(tx, workspaceId);
      const limit = plan.features.max_concurrency;
      if (typeof limit !== 'number' || limit <= 0) return;
      const active = activeHolds ?? await tx.countActiveHolds(workspaceId);
      if (active >= limit) {
        throw new BillingError(
          'plan_limit_exceeded',
          `Concurrency limit reached for plan '${plan.code}' (${active}/${limit} active holds).`,
        );
      }
    });
  }

  async assertExportSpec(workspaceId: string, spec: { format?: string; resolution?: string }): Promise<void> {
    await this.store.transaction(async (tx) => {
      const plan = await this.resolvePlan(tx, workspaceId);
      const format = spec.format?.trim().toLowerCase();
      if (format) {
        const formats = plan.features.export_formats ?? ALL_EXPORT_FORMATS;
        if (!formats.includes(format)) {
          throw new BillingError(
            'plan_limit_exceeded',
            `Export format '${format}' is not included in plan '${plan.code}'.`,
          );
        }
      }
      if (spec.resolution) {
        const requested = resolutionScore(spec.resolution);
        const cap = resolutionScore(plan.features.max_resolution);
        if (requested !== undefined && cap !== undefined && requested > cap) {
          throw new BillingError(
            'plan_limit_exceeded',
            `Export resolution '${spec.resolution}' exceeds plan limit '${plan.features.max_resolution}' (plan '${plan.code}').`,
          );
        }
      }
    });
  }

  /** Check `allowed_models` for the resolved plan (used by model catalogue listing). */
  async isModelAllowed(workspaceId: string, provider: string, modelId: string): Promise<boolean> {
    try {
      await this.assertModelAllowed(workspaceId, provider, modelId);
      return true;
    } catch (error) {
      if (error instanceof BillingError && error.code === 'plan_limit_exceeded') return false;
      throw error;
    }
  }
}

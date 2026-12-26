import { Hono } from 'hono';
import { assertScope, getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { isCloudError } from '../contracts/errors.ts';
import { BillingError, isBillingError } from './errors.ts';
import type { BillingService } from './service.ts';

export interface BillingRoutesDeps {
  readonly billing: BillingService;
}

function errorResponse(c: { json: (body: unknown, status: number) => Response }, error: unknown): Response {
  if (isBillingError(error)) {
    return c.json(error.toJSON(), error.status);
  }
  if (isCloudError(error)) {
    return c.json(error.toJSON(), error.status);
  }
  throw error;
}

function parseLimitOffset(query: { limit?: string; offset?: string }): { limit: number; offset: number } {
  const limitRaw = Number(query.limit);
  const offsetRaw = Number(query.offset);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 200) : 50;
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
  return { limit, offset };
}

function serializePlan(plan: Awaited<ReturnType<BillingService['listPlans']>>[number]) {
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    priceCnyMinor: plan.priceCnyMinor,
    yearlyPriceCnyMinor: plan.yearlyPriceCnyMinor,
    currency: plan.currency,
    period: plan.period,
    includedSeats: plan.includedSeats,
    seatPriceCnyMinor: plan.seatPriceCnyMinor,
    monthlyCredits: plan.monthlyCredits,
    monthlyCreditsDisplay: plan.monthlyCredits / 1_000_000,
    trialDays: plan.trialDays,
    trialCredits: plan.trialCredits,
    trialCreditsDisplay: plan.trialCredits / 1_000_000,
    features: plan.features,
    refundPolicy: plan.refundPolicy,
    active: plan.active,
    sortOrder: plan.sortOrder,
  };
}

function serializePack(pack: Awaited<ReturnType<BillingService['listCreditPacks']>>[number]) {
  return {
    id: pack.id,
    code: pack.code,
    name: pack.name,
    credits: pack.credits,
    creditsDisplay: pack.credits / 1_000_000,
    bonusCredits: pack.bonusCredits,
    bonusCreditsDisplay: pack.bonusCredits / 1_000_000,
    priceCnyMinor: pack.priceCnyMinor,
    currency: pack.currency,
    validDays: pack.validDays,
    active: pack.active,
    sortOrder: pack.sortOrder,
  };
}

/**
 * Billing routes mounted under `/motion-api`:
 * - GET /billing/plans
 * - GET /billing/credit-packs
 * - GET /billing/subscription
 * - GET /billing/credits/ledger
 * - GET /billing/usage
 *
 * Checkout/order routes belong to S5 (payments). Responses never include secrets.
 */
export function createBillingRoutes(deps: BillingRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/billing/plans', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const plans = await deps.billing.listPlans();
      return c.json({ plans: plans.map(serializePlan) });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/credit-packs', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const packs = await deps.billing.listCreditPacks();
      return c.json({ creditPacks: packs.map(serializePack) });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/subscription', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const [summary, entitlements] = await Promise.all([
        deps.billing.getSubscriptionSummary(auth.workspaceId),
        deps.billing.getEntitlements(auth.workspaceId),
      ]);
      return c.json({
        ...summary,
        entitlements: {
          planCode: entitlements.planCode,
          planName: entitlements.planName,
          allowedModels: entitlements.features.allowed_models ?? ['*'],
          maxConcurrency: entitlements.features.max_concurrency ?? null,
          maxResolution: entitlements.features.max_resolution ?? null,
          exportFormats: entitlements.features.export_formats ?? ['mp4', 'webm', 'mov', 'gif'],
        },
        // Durable checkout/subscription mutations land in S5.
        subscriptionActions: 'payments_phase',
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/credits/ledger', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const [summary, ledger] = await Promise.all([
        deps.billing.getSubscriptionSummary(auth.workspaceId),
        deps.billing.listLedger(auth.workspaceId, page),
      ]);
      return c.json({
        balance: summary.credits,
        entries: ledger.entries.map(entry => ({
          id: entry.id,
          workspaceId: entry.workspaceId,
          lotId: entry.lotId,
          delta: entry.delta,
          deltaDisplay: entry.delta / 1_000_000,
          balanceAfter: entry.balanceAfter,
          balanceAfterDisplay: entry.balanceAfter / 1_000_000,
          entryType: entry.entryType,
          refType: entry.refType,
          refId: entry.refId,
          idempotencyKey: entry.idempotencyKey,
          createdAt: entry.createdAt,
        })),
        lots: ledger.lots.map(lot => ({
          id: lot.id,
          source: lot.source,
          amount: lot.amount,
          remaining: lot.remaining,
          remainingDisplay: lot.remaining / 1_000_000,
          expiresAt: lot.expiresAt,
          expiryNotifiedAt: lot.expiryNotifiedAt,
          createdAt: lot.createdAt,
        })),
        limit: page.limit,
        offset: page.offset,
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/usage', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const modality = c.req.query('modality')?.trim() || undefined;
      const parseDate = (raw: string | undefined): Date | undefined => {
        if (!raw) return undefined;
        const date = new Date(raw);
        return Number.isNaN(date.getTime()) ? undefined : date;
      };
      const from = parseDate(c.req.query('from'));
      const to = parseDate(c.req.query('to'));
      const usage = await deps.billing.listUsage(auth.workspaceId, {
        ...page,
        ...(modality ? { modality } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      });
      return c.json({
        events: usage.events.map(event => ({
          id: event.id,
          jobId: event.jobId,
          provider: event.provider,
          model: event.model,
          modality: event.modality,
          metric: event.metric,
          quantity: Number(event.quantity),
          unit: event.unit,
          unitPriceCredits: Number(event.unitPriceCredits),
          amountCredits: event.amountCredits,
          amountCreditsDisplay: event.amountCredits / 1_000_000,
          providerCostMinor: event.providerCostMinor === null ? null : Number(event.providerCostMinor),
          status: event.status,
          createdAt: event.createdAt,
        })),
        total: usage.total,
        limit: page.limit,
        offset: page.offset,
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  return app;
}

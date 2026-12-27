import { Hono } from 'hono';
import { assertMinRole, assertScope, getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { isCloudError } from '../contracts/errors.ts';
import { BillingError, isBillingError } from './errors.ts';
import type { SubscriptionRow } from './store.ts';
import type { BillingService } from './service.ts';
import type { PaymentsService } from './payments/service.ts';
import {
  serializeInvoice, serializeOrder, serializeOrderItem, serializeRefund,
} from './payments/service.ts';
import type { PaymentClientMeta } from './payments/types.ts';
import { requireCaptcha, type CaptchaService } from '../security/captcha.ts';

export interface BillingRoutesDeps {
  readonly billing: BillingService;
  readonly payments?: PaymentsService;
  /** Optional captcha gate for checkout mutations (enabled when CAPTCHA_PROVIDER is set). */
  readonly captcha?: CaptchaService;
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

function serializeSubscriptionRow(subscription: SubscriptionRow) {
  return {
    id: subscription.id,
    status: subscription.status,
    billingCycle: subscription.billingCycle,
    seats: subscription.seats,
    currentPeriodStart: subscription.currentPeriodStart.toISOString(),
    currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    graceUntil: subscription.graceUntil ? subscription.graceUntil.toISOString() : null,
  };
}

async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BillingError('invalid_billing_argument', 'Expected a JSON object body.');
  }
  return raw as Record<string, unknown>;
}

function readClientMeta(raw: unknown): PaymentClientMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const meta: PaymentClientMeta = {};
  if (typeof source.openId === 'string') meta.openId = source.openId;
  if (typeof source.buyerId === 'string') meta.buyerId = source.buyerId;
  if (typeof source.buyerOpenId === 'string') meta.buyerOpenId = source.buyerOpenId;
  if (typeof source.clientIp === 'string') meta.clientIp = source.clientIp;
  if (typeof source.returnUrl === 'string') meta.returnUrl = source.returnUrl;
  return Object.keys(meta).length > 0 ? meta : undefined;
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
  const requirePayments = (): PaymentsService => {
    if (!deps.payments) {
      throw new BillingError('payment_provider_error', 'Payments are not enabled.', 503);
    }
    return deps.payments;
  };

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
        paymentsEnabled: Boolean(deps.payments?.providers.enabled),
        // Durable checkout/subscription mutations land in S5.
        subscriptionActions: deps.payments
          ? (deps.payments.providers.enabled ? 'enabled' : 'disabled')
          : 'payments_phase',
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

  app.post('/billing/subscription/checkout', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:write');
      const payments = requirePayments();
      const body = await readJsonObject(c);
      await requireCaptcha(deps.captcha, c.req.raw.headers, body, c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null);
      const planCode = typeof body.planCode === 'string' ? body.planCode.trim() : '';
      if (!planCode) throw new BillingError('invalid_billing_argument', 'planCode is required.');
      const provider = typeof body.provider === 'string' ? body.provider : '';
      const scene = typeof body.scene === 'string' ? body.scene : '';
      if (!provider || !scene) throw new BillingError('invalid_billing_argument', 'provider and scene are required.');
      const cycle = body.cycle === 'year' ? 'year' : body.cycle === 'month' || body.cycle === undefined ? 'month' : null;
      if (!cycle) throw new BillingError('invalid_billing_argument', 'cycle must be month or year.');
      const seats = typeof body.seats === 'number' ? body.seats : undefined;
      if (body.seats !== undefined && (typeof body.seats !== 'number' || !Number.isFinite(body.seats))) {
        throw new BillingError('invalid_billing_argument', 'seats must be a number.');
      }
      const clientMeta = readClientMeta(body.clientMeta);
      const result = await payments.createSubscriptionCheckout({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        planCode,
        cycle,
        ...(seats !== undefined ? { seats } : {}),
        provider,
        scene,
        ...(body.trial === true ? { trial: true } : {}),
        ...(clientMeta ? { clientMeta } : {}),
        ...(c.req.header('Idempotency-Key') ? { idempotencyKey: c.req.header('Idempotency-Key') } : {}),
      });
      return c.json({
        orderId: result.order?.id ?? null,
        pay: result.pay ?? result.order?.payPayload ?? null,
        order: result.order ? serializeOrder(result.order) : null,
        requiresPayment: result.requiresPayment,
        trialGranted: result.trialGranted,
        subscription: result.subscription ? serializeSubscriptionRow(result.subscription) : null,
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.post('/billing/credits/checkout', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:write');
      const payments = requirePayments();
      const body = await readJsonObject(c);
      await requireCaptcha(deps.captcha, c.req.raw.headers, body, c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null);
      const packCode = typeof body.packCode === 'string' ? body.packCode.trim() : '';
      if (!packCode) throw new BillingError('invalid_billing_argument', 'packCode is required.');
      const provider = typeof body.provider === 'string' ? body.provider : '';
      const scene = typeof body.scene === 'string' ? body.scene : '';
      if (!provider || !scene) throw new BillingError('invalid_billing_argument', 'provider and scene are required.');
      const clientMeta = readClientMeta(body.clientMeta);
      const result = await payments.createCreditsCheckout({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        packCode,
        provider,
        scene,
        ...(clientMeta ? { clientMeta } : {}),
        ...(c.req.header('Idempotency-Key') ? { idempotencyKey: c.req.header('Idempotency-Key') } : {}),
      });
      return c.json({
        orderId: result.order?.id ?? null,
        pay: result.pay ?? result.order?.payPayload ?? null,
        order: result.order ? serializeOrder(result.order) : null,
        requiresPayment: result.requiresPayment,
        trialGranted: false,
        subscription: null,
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/orders', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const payments = requirePayments();
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const status = c.req.query('status')?.trim() || undefined;
      const orders = await payments.listOrders(auth.workspaceId, { ...page, ...(status ? { status } : {}) });
      return c.json({ orders: orders.map(serializeOrder), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/orders/:id', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const payments = requirePayments();
      const orderId = c.req.param('id');
      let detail = await payments.getOrderDetail(auth.workspaceId, orderId);
      if (detail.order.status === 'pending_pay') {
        try {
          detail = await payments.confirmOrder(orderId, auth.workspaceId);
        } catch (error) {
          if (isBillingError(error) && error.code === 'payment_amount_mismatch') throw error;
          // Provider query is a best-effort fallback; polling clients retry.
        }
      }
      return c.json({
        order: serializeOrder(detail.order),
        pay: detail.order.payPayload,
        items: detail.items.map(serializeOrderItem),
        refunds: detail.refunds.map(serializeRefund),
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.post('/billing/orders/:id/close', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:write');
      const payments = requirePayments();
      const detail = await payments.closeOrder(auth.workspaceId, c.req.param('id'));
      return c.json({
        order: serializeOrder(detail.order),
        items: detail.items.map(serializeOrderItem),
        refunds: detail.refunds.map(serializeRefund),
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.post('/billing/orders/:id/refund', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertMinRole(auth, 'admin');
      assertScope(auth, 'workspace:admin');
      const payments = requirePayments();
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      const amountMinor = body && typeof body.amountMinor === 'number' ? body.amountMinor : undefined;
      const reason = body && typeof body.reason === 'string' ? body.reason : undefined;
      const result = await payments.requestRefund({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        orderId: c.req.param('id'),
        ...(amountMinor !== undefined ? { amountMinor } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(c.req.header('Idempotency-Key') ? { idempotencyKey: c.req.header('Idempotency-Key') } : {}),
      });
      return c.json({ refund: serializeRefund(result.refund), order: serializeOrder(result.order) });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.post('/billing/subscription/cancel', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertMinRole(auth, 'admin');
      assertScope(auth, 'workspace:admin');
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      const subscription = await deps.billing.cancelSubscription({
        workspaceId: auth.workspaceId,
        ...(body && body.immediate === true ? { immediate: true } : {}),
        ...(body && typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
      return c.json({ subscription: serializeSubscriptionRow(subscription) });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.post('/billing/subscription/change', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertMinRole(auth, 'admin');
      assertScope(auth, 'workspace:admin');
      const body = await readJsonObject(c);
      await requireCaptcha(deps.captcha, c.req.raw.headers, body, c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null);
      const planCode = typeof body.planCode === 'string' && body.planCode.trim() ? body.planCode.trim() : null;
      const seats = typeof body.seats === 'number' && Number.isFinite(body.seats) ? body.seats : null;
      if (planCode === null && seats === null) {
        throw new BillingError('invalid_billing_argument', 'Provide planCode and/or seats.');
      }
      const provider = typeof body.provider === 'string' && body.provider ? body.provider : undefined;
      const scene = typeof body.scene === 'string' && body.scene ? body.scene : undefined;
      const clientMeta = readClientMeta(body.clientMeta);
      if (deps.payments) {
        const changed = await deps.payments.createSubscriptionChangeCheckout({
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          ...(planCode !== null ? { planCode } : {}),
          ...(seats !== null ? { seats } : {}),
          ...(body.immediate === true ? { immediate: true } : {}),
          ...(provider ? { provider } : {}),
          ...(scene ? { scene } : {}),
          ...(clientMeta ? { clientMeta } : {}),
          ...(c.req.header('Idempotency-Key') ? { idempotencyKey: c.req.header('Idempotency-Key') } : {}),
        });
        return c.json({
          orderId: changed.order?.id ?? null,
          pay: changed.pay ?? changed.order?.payPayload ?? null,
          order: changed.order ? serializeOrder(changed.order) : null,
          requiresPayment: changed.requiresPayment,
          trialGranted: false,
          subscription: changed.subscription ? serializeSubscriptionRow(changed.subscription) : null,
          effective: changed.effective ?? 'immediate',
          prorationMinor: changed.prorationMinor ?? 0,
        });
      }
      let subscription: SubscriptionRow | null = null;
      let effective: 'immediate' | 'period_end' = 'immediate';
      let prorationMinor = 0;
      let seatChargeMinor = 0;
      if (planCode !== null) {
        const changed = await deps.billing.changePlan({
          workspaceId: auth.workspaceId,
          planCode,
          ...(body.immediate === true ? { immediate: true } : {}),
        });
        subscription = changed.subscription;
        effective = changed.effective;
        prorationMinor = changed.prorationMinor;
      }
      if (seats !== null) {
        const seated = await deps.billing.changeSeats({ workspaceId: auth.workspaceId, seats });
        subscription = seated.subscription;
        seatChargeMinor = seated.seatChargeMinor;
        prorationMinor += seated.prorationMinor;
      }
      if (!subscription) throw new BillingError('invalid_billing_argument', 'No subscription to change.');
      return c.json({
        subscription: serializeSubscriptionRow(subscription),
        effective,
        prorationMinor,
        seatChargeMinor,
      });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.get('/billing/invoices', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const payments = requirePayments();
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const invoices = await payments.listInvoices(auth.workspaceId, page);
      return c.json({ invoices: invoices.map(serializeInvoice) });
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  app.post('/billing/invoices', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:write');
      const payments = requirePayments();
      const body = await readJsonObject(c);
      const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
      const title = typeof body.title === 'string' ? body.title : '';
      const taxNo = typeof body.taxNo === 'string' ? body.taxNo : '';
      const email = typeof body.email === 'string' ? body.email : '';
      if (!orderId) throw new BillingError('invalid_billing_argument', 'orderId is required.');
      const invoice = await payments.requestInvoice({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        orderId,
        title,
        taxNo,
        email,
      });
      return c.json({ invoice: serializeInvoice(invoice) }, 201);
    } catch (error) {
      return errorResponse(c, error as BillingError);
    }
  });

  return app;
}

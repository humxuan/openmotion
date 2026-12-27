import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { hasMinRole, hasScope } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import { BillingError, isBillingError } from '../billing/errors.ts';
import type { BillingService } from '../billing/service.ts';
import type { PaymentOrderRow } from '../billing/store.ts';
import type { PaymentsService } from '../billing/payments/service.ts';
import {
  serializeInvoice, serializeOrder, serializeOrderItem, serializeRefund,
} from '../billing/payments/service.ts';
import { creditsToMicro } from '../billing/units.ts';
import { clientMeta } from './http.ts';
import type { AdminService } from './service.ts';

export interface AdminBillingRoutesDeps {
  readonly billing: BillingService;
  readonly payments?: PaymentsService;
  /** Optional S6 admin service for audit logging and low-credit notifications. */
  readonly admin?: AdminService;
}

function errorResponse(c: { json: (body: unknown, status: number) => Response }, error: unknown): Response {
  if (isBillingError(error)) return c.json(error.toJSON(), error.status);
  if (isCloudError(error)) return c.json(error.toJSON(), error.status);
  throw error;
}

function serializeAdminOrder(order: PaymentOrderRow) {
  return {
    ...serializeOrder(order),
    workspaceId: order.workspaceId,
    userId: order.userId,
    riskFlag: order.riskFlag,
    riskReason: order.riskReason,
    idempotencyKey: order.idempotencyKey,
    metadata: order.metadata,
  };
}

function requireAdmin(c: Context<AuthEnv>) {
  const auth = getAuthContext(c);
  if (!hasMinRole(auth, 'admin') || !hasScope(auth, 'workspace:admin')) {
    throw new CloudError(
      'FORBIDDEN',
      'Billing administration requires admin role and workspace:admin scope',
      { status: 403 },
    );
  }
  return auth;
}

function parseLimitOffset(query: { limit?: string; offset?: string }): { limit: number; offset: number } {
  const limitRaw = Number(query.limit);
  const offsetRaw = Number(query.offset);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 200) : 50;
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
  return { limit, offset };
}

/**
 * Workspace-scoped billing operations backend mounted under `/motion-api`:
 * orders, refunds, manual credit adjustments, invoice fulfillment, reconciliation
 * and maintenance triggers. All routes require workspace admin role + scope.
 */
export function createAdminBillingRoutes(deps: AdminBillingRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  const recordAudit = async (
    c: Context<AuthEnv>,
    auth: ReturnType<typeof getAuthContext>,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: Record<string, unknown>,
  ) => {
    if (!deps.admin) return;
    try {
      await deps.admin.recordAudit({
        workspaceId: auth.workspaceId,
        actorUserId: auth.userId,
        action,
        targetType,
        targetId,
        metadata,
        ...clientMeta(c),
      });
    } catch {
      // Audit write failures must not lose the primary administrative result.
    }
  };

  const requirePayments = (): PaymentsService => {
    if (!deps.payments) {
      throw new BillingError('payment_provider_error', 'Payments are not enabled.', 503);
    }
    return deps.payments;
  };

  app.get('/admin/billing/orders', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const status = c.req.query('status')?.trim() || undefined;
      const orders = await payments.listOrders(auth.workspaceId, { ...page, ...(status ? { status } : {}) });
      return c.json({ orders: orders.map(serializeAdminOrder), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/billing/orders/:id', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const detail = await payments.getOrderDetail(auth.workspaceId, c.req.param('id'));
      return c.json({
        order: serializeAdminOrder(detail.order),
        items: detail.items.map(serializeOrderItem),
        refunds: detail.refunds.map(serializeRefund),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/billing/orders/:id/confirm', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const detail = await payments.confirmOrder(c.req.param('id'), auth.workspaceId);
      await recordAudit(c, auth, 'billing.order_confirm', 'payment_order', detail.order.id, {
        outTradeNo: detail.order.outTradeNo,
        status: detail.order.status,
        amountMinor: detail.order.amountMinor,
      });
      return c.json({
        order: serializeAdminOrder(detail.order),
        items: detail.items.map(serializeOrderItem),
        refunds: detail.refunds.map(serializeRefund),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/billing/orders/:id/refund', async (c) => {
    try {
      const auth = requireAdmin(c);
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
      await recordAudit(c, auth, 'billing.refund', 'payment_order', result.order.id, {
        refundId: result.refund.id,
        amountMinor: result.refund.amountMinor,
        status: result.refund.status,
        ...(reason ? { reason: reason.slice(0, 200) } : {}),
      });
      return c.json({ refund: serializeRefund(result.refund), order: serializeAdminOrder(result.order) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/billing/refunds', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const refunds = await payments.listRefunds(auth.workspaceId, page);
      return c.json({ refunds: refunds.map(serializeRefund) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/billing/credits/adjust', async (c) => {
    try {
      const auth = requireAdmin(c);
      const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new BillingError('invalid_billing_argument', 'Expected a JSON object body.');
      }
      if (typeof body.workspaceId === 'string' && body.workspaceId && body.workspaceId !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace credit adjustment is not permitted.', { status: 403 });
      }
      let amountMicro: number;
      if (typeof body.amountCredits === 'number' && Number.isFinite(body.amountCredits)) {
        amountMicro = creditsToMicro(body.amountCredits);
      } else if (typeof body.amountMicro === 'number' && Number.isFinite(body.amountMicro)) {
        amountMicro = Math.round(body.amountMicro);
      } else {
        throw new BillingError('invalid_billing_argument', 'amountCredits or amountMicro is required.');
      }
      if (amountMicro === 0) {
        throw new BillingError('invalid_billing_argument', 'Adjustment amount must be non-zero.');
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason) throw new BillingError('invalid_billing_argument', 'reason is required.');
      let expiresAt: Date | null = null;
      if (typeof body.expiresAt === 'string' && body.expiresAt.trim()) {
        const parsed = new Date(body.expiresAt);
        if (Number.isNaN(parsed.getTime())) {
          throw new BillingError('invalid_billing_argument', 'expiresAt must be a valid ISO date.');
        }
        expiresAt = parsed;
      }
      const idempotencyKey = c.req.header('Idempotency-Key')
        ?? (typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined)
        ?? `admin-adjust:${randomUUID()}`;
      if (deps.admin) {
        const result = await deps.admin.adjustWorkspaceCredits(
          auth,
          auth.workspaceId,
          {
            amountMicro,
            reason,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            idempotencyKey,
          },
          clientMeta(c),
        );
        return c.json({
          duplicate: result.duplicate,
          credits: result.credits as ReturnType<BillingService['toCreditsView']>,
          ledger: result.ledger,
        });
      }
      const result = await deps.billing.adjustCredits({
        workspaceId: auth.workspaceId,
        amountMicro,
        idempotencyKey,
        refType: 'admin',
        reason,
        expiresAt,
      });
      return c.json({
        duplicate: result.duplicate,
        credits: deps.billing.toCreditsView(result.account),
        ledger: {
          id: result.ledger.id,
          delta: result.ledger.delta,
          deltaDisplay: result.ledger.delta / 1_000_000,
          balanceAfter: result.ledger.balanceAfter,
          balanceAfterDisplay: result.ledger.balanceAfter / 1_000_000,
          entryType: result.ledger.entryType,
        },
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/billing/maintenance', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const summary = await payments.runMaintenance();
      await recordAudit(c, auth, 'billing.maintenance', 'payment_orders', null, {
        closedOrders: summary.closedOrders,
        polledOrders: summary.polledOrders,
        fulfilledOrders: summary.fulfilledOrders,
        failedFulfillments: summary.failedFulfillments,
        refundsUpdated: summary.refundsUpdated,
      });
      return c.json(summary);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/billing/reconcile', async (c) => {
    try {
      requireAdmin(c);
      const payments = requirePayments();
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const billDate = c.req.query('billDate')?.trim() || undefined;
      const provider = c.req.query('provider')?.trim() || undefined;
      const diffs = await payments.listReconcileDiffs({
        ...(billDate ? { billDate } : {}),
        ...(provider ? { provider } : {}),
        ...page,
      });
      return c.json({
        diffs: diffs.map(diff => ({
          id: diff.id,
          billDate: diff.billDate,
          provider: diff.provider,
          diffType: diff.diffType,
          outTradeNo: diff.outTradeNo,
          outRefundNo: diff.outRefundNo,
          providerTradeNo: diff.providerTradeNo,
          localAmountMinor: diff.localAmountMinor,
          providerAmountMinor: diff.providerAmountMinor,
          resolved: diff.resolved,
          note: diff.note,
          createdAt: diff.createdAt,
        })),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/billing/reconcile', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      const defaultDate = new Date(Date.now() - 24 * 60 * 60_000).toISOString().slice(0, 10);
      const billDate = typeof body.billDate === 'string' && body.billDate.trim()
        ? body.billDate.trim()
        : defaultDate;
      const provider = typeof body.provider === 'string' && body.provider.trim()
        ? body.provider.trim()
        : undefined;
      const result = await payments.runReconcile({ billDate, ...(provider ? { provider } : {}) });
      await recordAudit(c, auth, 'billing.reconcile', 'reconcile_diff', null, {
        billDate,
        ...(provider ? { provider } : {}),
        diffsCreated: result.diffsCreated,
        riskOrders: result.riskOrders,
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/billing/invoices', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const page = parseLimitOffset({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const invoices = await payments.listInvoices(auth.workspaceId, page);
      return c.json({ invoices: invoices.map(serializeInvoice) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.patch('/admin/billing/invoices/:id', async (c) => {
    try {
      const auth = requireAdmin(c);
      const payments = requirePayments();
      const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new BillingError('invalid_billing_argument', 'Expected a JSON object body.');
      }
      const status = body.status;
      if (status !== 'requested' && status !== 'processing' && status !== 'issued' && status !== 'rejected') {
        throw new BillingError('invalid_billing_argument', 'Invalid invoice status.');
      }
      const invoice = await payments.updateInvoice({
        workspaceId: auth.workspaceId,
        invoiceId: c.req.param('id'),
        status,
        ...(typeof body.invoiceNo === 'string' ? { invoiceNo: body.invoiceNo } : {}),
        ...(typeof body.downloadUrl === 'string' ? { downloadUrl: body.downloadUrl } : {}),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      });
      await recordAudit(c, auth, 'billing.invoice_update', 'invoice_request', invoice.id, {
        status,
        orderId: invoice.orderId,
        ...(invoice.invoiceNo ? { invoiceNo: invoice.invoiceNo } : {}),
      });
      return c.json({ invoice: serializeInvoice(invoice) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

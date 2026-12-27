import { Hono } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { CloudError } from '../contracts/errors.ts';
import { hasMinRole, hasScope } from '../contracts/auth.ts';
import type { NotificationService } from '../notifications/service.ts';
import {
  clientMeta, errorResponse, maskEmail, parseOptionalDate, parsePaging, readJsonObject,
} from './http.ts';
import { serializeOrder, serializeRefund } from '../billing/payments/service.ts';
import { serializeAuditLog, type AdminService } from './service.ts';

export interface AdminRoutesDeps {
  readonly admin: AdminService;
  readonly notifications?: NotificationService;
}

/**
 * Platform / workspace administration API mounted under `/motion-api`:
 * workspaces directory, suspension, manual credit adjustments, audit logs and
 * mail outbox inspection. Tenant isolation is enforced by AdminService.
 */
export function createAdminRoutes(deps: AdminRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/admin/workspaces', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const query = c.req.query('q')?.trim() || c.req.query('query')?.trim() || undefined;
      const result = await deps.admin.listWorkspaces(auth, {
        ...(query ? { query } : {}),
        ...page,
      });
      return c.json({ workspaces: result.items, total: result.total, limit: result.limit, offset: result.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/workspaces/:id', async (c) => {
    try {
      const auth = getAuthContext(c);
      const detail = await deps.admin.getWorkspaceDetail(auth, c.req.param('id'));
      return c.json(detail);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/workspaces/:id/status', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      const status = body.status;
      if (status !== 'active' && status !== 'suspended') {
        throw new CloudError('INVALID_ARGUMENT', "status must be 'active' or 'suspended'.");
      }
      const reason = typeof body.reason === 'string' ? body.reason : undefined;
      const result = await deps.admin.setWorkspaceStatus(
        auth,
        c.req.param('id'),
        { status, ...(reason !== undefined ? { reason } : {}) },
        clientMeta(c),
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/workspaces/:id/credits', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      const headerKey = c.req.header('Idempotency-Key');
      const result = await deps.admin.adjustWorkspaceCredits(
        auth,
        c.req.param('id'),
        {
          ...(typeof body.amountCredits === 'number' ? { amountCredits: body.amountCredits } : {}),
          ...(typeof body.amountMicro === 'number' ? { amountMicro: body.amountMicro } : {}),
          reason: typeof body.reason === 'string' ? body.reason : '',
          ...(typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
          ...(headerKey || typeof body.idempotencyKey === 'string'
            ? { idempotencyKey: headerKey ?? String(body.idempotencyKey) }
            : {}),
        },
        clientMeta(c),
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/workspaces/:id/orders/:orderId/refund', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      const headerKey = c.req.header('Idempotency-Key');
      const result = await deps.admin.refundWorkspaceOrder(
        auth,
        c.req.param('id'),
        c.req.param('orderId'),
        {
          ...(typeof body?.amountMinor === 'number' ? { amountMinor: body.amountMinor } : {}),
          ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
          ...(headerKey || typeof body?.idempotencyKey === 'string'
            ? { idempotencyKey: headerKey ?? String(body.idempotencyKey) }
            : {}),
        },
        clientMeta(c),
      );
      return c.json({ refund: serializeRefund(result.refund), order: serializeOrder(result.order) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/audit-logs', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const from = parseOptionalDate(c.req.query('from'), 'from');
      const to = parseOptionalDate(c.req.query('to'), 'to');
      const result = await deps.admin.listAuditLogs(auth, {
        ...(c.req.query('workspaceId')?.trim() ? { workspaceId: c.req.query('workspaceId')!.trim() } : {}),
        ...(c.req.query('action')?.trim() ? { action: c.req.query('action')!.trim() } : {}),
        ...(c.req.query('targetType')?.trim() ? { targetType: c.req.query('targetType')!.trim() } : {}),
        ...(c.req.query('targetId')?.trim() ? { targetId: c.req.query('targetId')!.trim() } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...page,
      });
      return c.json({
        logs: result.items.map(serializeAuditLog),
        total: result.total,
        limit: result.limit,
        offset: result.offset,
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/audit-logs/prune', async (c) => {
    try {
      const auth = getAuthContext(c);
      if (!deps.admin.isPlatformAdmin(auth)) {
        throw new CloudError('FORBIDDEN', 'Platform administrator access is required.');
      }
      const result = await deps.admin.pruneAuditLogs();
      await deps.admin.recordAudit({
        actorUserId: auth.userId,
        action: 'audit.prune',
        targetType: 'audit_log',
        metadata: { deleted: result.deleted, retentionDays: result.retentionDays },
        ...clientMeta(c),
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/outbox', async (c) => {
    try {
      if (!deps.notifications) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Notifications are not enabled.', { status: 503 });
      }
      const auth = getAuthContext(c);
      const platform = deps.admin.isPlatformAdmin(auth);
      if (!platform && (!hasMinRole(auth, 'admin') || !hasScope(auth, 'workspace:admin'))) {
        throw new CloudError('FORBIDDEN', 'Workspace administrator access is required.');
      }
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const workspaceId = platform
        ? (c.req.query('workspaceId')?.trim() || undefined)
        : auth.workspaceId;
      const status = c.req.query('status')?.trim() || undefined;
      const rows = await deps.notifications.listOutbox({
        ...(workspaceId ? { workspaceId } : {}),
        ...(status ? { status } : {}),
        ...page,
      });
      return c.json({
        entries: rows.map(row => ({
          id: row.id,
          workspaceId: row.workspaceId,
          userId: row.userId,
          toEmail: maskEmail(row.toEmail),
          template: row.template,
          locale: row.locale,
          subject: row.subject,
          status: row.status,
          attempts: row.attempts,
          maxAttempts: row.maxAttempts,
          nextAttemptAt: row.nextAttemptAt,
          lastError: row.lastError,
          sentAt: row.sentAt,
          createdAt: row.createdAt,
        })),
        limit: page.limit,
        offset: page.offset,
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/outbox/dispatch', async (c) => {
    try {
      if (!deps.notifications) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Notifications are not enabled.', { status: 503 });
      }
      const auth = getAuthContext(c);
      if (!deps.admin.isPlatformAdmin(auth)) {
        throw new CloudError('FORBIDDEN', 'Platform administrator access is required.');
      }
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      const limit = typeof body?.limit === 'number' && Number.isFinite(body.limit) ? Math.floor(body.limit) : undefined;
      const result = await deps.notifications.dispatchOutbox(limit !== undefined ? { limit } : {});
      await deps.admin.recordAudit({
        actorUserId: auth.userId,
        action: 'notifications.outbox_dispatch',
        targetType: 'mail_outbox',
        metadata: {
          scanned: result.scanned,
          sent: result.sent,
          retried: result.retried,
          failed: result.failed,
        },
        ...clientMeta(c),
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

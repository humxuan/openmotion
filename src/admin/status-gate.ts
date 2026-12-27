import type { Context, MiddlewareHandler } from 'hono';
import type { AuthEnv } from '../auth/middleware.ts';
import type { AdminService } from './service.ts';

/**
 * Blocks mutations and generation/export routes for suspended workspaces while
 * keeping read-only account/billing/notification visibility available.
 * Mount after authentication middleware on `/motion-api/*`.
 */
export function createWorkspaceStatusGate(admin: Pick<AdminService, 'getWorkspaceStatus'>): MiddlewareHandler<AuthEnv> {
  return async (c: Context<AuthEnv>, next) => {
    const auth = c.get('auth');
    if (!auth) return next();
    const state = await admin.getWorkspaceStatus(auth.workspaceId).catch(() => null);
    if (state?.status !== 'suspended') return next();
    const method = c.req.method.toUpperCase();
    const path = c.req.path;
    const readOnlyAllowed = (method === 'GET' || method === 'HEAD') && (
      path.startsWith('/motion-api/account/')
      || path === '/motion-api/billing/plans'
      || path === '/motion-api/billing/credit-packs'
      || path === '/motion-api/billing/subscription'
      || path === '/motion-api/billing/credits/ledger'
      || path === '/motion-api/billing/usage'
      || path === '/motion-api/billing/orders'
    );
    const notificationsAllowed = path === '/motion-api/notifications' || path.startsWith('/motion-api/notifications/');
    const privacyAllowed = (method === 'GET' || method === 'POST') && path.startsWith('/motion-api/privacy/');
    if (readOnlyAllowed || notificationsAllowed || privacyAllowed) return next();
    return c.json(
      {
        code: 'WORKSPACE_SUSPENDED',
        error: 'This workspace is suspended. Contact the platform administrator.',
        details: { status: 'suspended', reason: state.reason ?? null },
      },
      403,
    );
  };
}

import { Hono, type Context } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { hasMinRole, hasScope } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import { clientMeta, errorResponse, parsePaging, readJsonObject } from '../admin/http.ts';
import type { AdminService } from '../admin/service.ts';
import { serializePrivacyRequest, type PrivacyService } from './service.ts';

export interface PrivacyRoutesDeps {
  readonly privacy: PrivacyService;
  readonly admin?: AdminService;
}

export interface PrivacyAdminRoutesDeps {
  readonly privacy: PrivacyService;
  readonly admin: AdminService;
}

/** User privacy requests (data export / account deletion), mounted under `/motion-api`. */
export function createPrivacyRoutes(deps: PrivacyRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/privacy/requests', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 20);
      const requests = await deps.privacy.list({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        ...page,
      });
      return c.json({ requests: requests.map(serializePrivacyRequest), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/privacy/requests', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      if (body.type !== 'export' && body.type !== 'delete') {
        throw new CloudError('INVALID_ARGUMENT', "type must be 'export' or 'delete'.");
      }
      const request = await deps.privacy.create({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        type: body.type,
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
      });
      if (deps.admin) {
        try {
          await deps.admin.recordAudit({
            workspaceId: auth.workspaceId,
            actorUserId: auth.userId,
            action: 'privacy.request',
            targetType: 'privacy_request',
            targetId: request.id,
            metadata: { type: request.type },
            ...clientMeta(c),
          });
        } catch {
          // best-effort audit
        }
      }
      return c.json({ request: serializePrivacyRequest(request) }, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

/** Admin privacy request processing routes, mounted under `/motion-api` (auth + admin middleware). */
export function createPrivacyAdminRoutes(deps: PrivacyAdminRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  const audit = async (
    c: Context<AuthEnv>,
    auth: ReturnType<typeof getAuthContext>,
    workspaceId: string,
    action: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ) => {
    try {
      await deps.admin.recordAudit({
        workspaceId,
        actorUserId: auth.userId,
        action,
        targetType: 'privacy_request',
        targetId,
        metadata,
        ...clientMeta(c),
      });
    } catch {
      // best-effort audit
    }
  };

  app.get('/admin/privacy/requests', async (c) => {
    try {
      const auth = getAuthContext(c);
      const platform = deps.admin.isPlatformAdmin(auth);
      if (!platform && !(hasMinRole(auth, 'admin') && hasScope(auth, 'workspace:admin'))) {
        throw new CloudError('FORBIDDEN', 'Workspace administrator access is required.');
      }
      const requested = c.req.query('workspaceId')?.trim() || undefined;
      if (!platform && requested && requested !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace privacy access is not permitted.');
      }
      const workspaceId = platform ? requested : auth.workspaceId;
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const requests = await deps.privacy.list({
        ...(workspaceId ? { workspaceId } : {}),
        ...(c.req.query('status')?.trim() ? { status: c.req.query('status')!.trim() } : {}),
        ...page,
      });
      return c.json({ requests: requests.map(serializePrivacyRequest), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/privacy/requests/:id/process', async (c) => {
    try {
      const auth = getAuthContext(c);
      const platform = deps.admin.isPlatformAdmin(auth);
      if (!platform && !(hasMinRole(auth, 'admin') && hasScope(auth, 'workspace:admin'))) {
        throw new CloudError('FORBIDDEN', 'Workspace administrator access is required.');
      }
      const existing = await deps.privacy.get(c.req.param('id'));
      if (!existing || (!platform && existing.workspaceId !== auth.workspaceId)) {
        throw new CloudError('NOT_FOUND', 'Privacy request not found.', { status: 404 });
      }
      const body = await readJsonObject(c);
      if (typeof body.status !== 'string') throw new CloudError('INVALID_ARGUMENT', 'status is required.');
      let updated;
      try {
        updated = await deps.privacy.process({
          id: existing.id,
          status: body.status,
          processedBy: auth.userId,
          ...(typeof body.resolutionNote === 'string' ? { resolutionNote: body.resolutionNote } : {}),
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Invalid privacy request status') {
          throw new CloudError('INVALID_ARGUMENT', "status must be 'pending', 'processing', 'completed' or 'rejected'.");
        }
        throw error;
      }
      await audit(c, auth, existing.workspaceId, 'privacy.process', existing.id, {
        type: existing.type,
        status: updated.status,
      });
      return c.json({ request: serializePrivacyRequest(updated) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

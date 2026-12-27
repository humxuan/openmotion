import { Hono } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { NotificationService } from './service.ts';

export interface NotificationRoutesDeps {
  readonly notifications: NotificationService;
}

function errorResponse(c: { json: (body: unknown, status: number) => Response }, error: unknown): Response {
  if (isCloudError(error)) return c.json(error.toJSON(), error.status);
  throw error;
}

function serializeNotification(row: Awaited<ReturnType<NotificationService['listNotifications']>>['items'][number]) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    payload: row.payload,
    readAt: row.readAt,
    createdAt: row.createdAt,
  };
}

async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudError('INVALID_ARGUMENT', 'Expected a JSON object body.');
  }
  return raw as Record<string, unknown>;
}

function parsePaging(query: { limit?: string; offset?: string }): { limit: number; offset: number } {
  const limitRaw = Number(query.limit);
  const offsetRaw = Number(query.offset);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 100) : 30;
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
  return { limit, offset };
}

/**
 * In-app notification center and channel preferences, mounted under `/motion-api`.
 * Every route is scoped to the authenticated user and workspace.
 */
export function createNotificationRoutes(deps: NotificationRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/notifications', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') });
      const unreadOnly = c.req.query('unreadOnly') === '1' || c.req.query('unreadOnly') === 'true';
      const result = await deps.notifications.listNotifications(auth.workspaceId, auth.userId, {
        ...page,
        ...(unreadOnly ? { unreadOnly: true } : {}),
      });
      return c.json({
        notifications: result.items.map(serializeNotification),
        unreadCount: result.unreadCount,
        limit: result.limit,
        offset: result.offset,
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/notifications/unread-count', async (c) => {
    try {
      const auth = getAuthContext(c);
      const unreadCount = await deps.notifications.countUnread(auth.workspaceId, auth.userId);
      return c.json({ unreadCount });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/notifications/preferences', async (c) => {
    try {
      const auth = getAuthContext(c);
      const preferences = await deps.notifications.getPreferences(auth.workspaceId, auth.userId);
      return c.json({ preferences });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.put('/notifications/preferences', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      const rawList = Array.isArray(body.preferences) ? body.preferences : [body];
      if (rawList.length === 0 || rawList.length > 20) {
        throw new CloudError('INVALID_ARGUMENT', 'preferences must contain between 1 and 20 items.');
      }
      const updates: Array<{ category: string; emailEnabled?: boolean; inAppEnabled?: boolean }> = [];
      for (const entry of rawList) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new CloudError('INVALID_ARGUMENT', 'Each preference must be an object.');
        }
        const record = entry as Record<string, unknown>;
        if (typeof record.category !== 'string' || !record.category.trim()) {
          throw new CloudError('INVALID_ARGUMENT', 'Preference category is required.');
        }
        updates.push({
          category: record.category.trim(),
          ...(record.emailEnabled !== undefined ? { emailEnabled: record.emailEnabled as boolean } : {}),
          ...(record.inAppEnabled !== undefined ? { inAppEnabled: record.inAppEnabled as boolean } : {}),
        });
      }
      const preferences = await deps.notifications.updatePreferences(auth.workspaceId, auth.userId, updates);
      return c.json({ preferences });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/notifications/read-all', async (c) => {
    try {
      const auth = getAuthContext(c);
      const updated = await deps.notifications.markAllRead(auth.workspaceId, auth.userId);
      const unreadCount = await deps.notifications.countUnread(auth.workspaceId, auth.userId);
      return c.json({ updated, unreadCount });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/notifications/:id/read', async (c) => {
    try {
      const auth = getAuthContext(c);
      const row = await deps.notifications.markRead(auth.workspaceId, auth.userId, c.req.param('id'));
      if (!row) throw new CloudError('NOT_FOUND', 'Notification not found.', { status: 404 });
      const unreadCount = await deps.notifications.countUnread(auth.workspaceId, auth.userId);
      return c.json({ notification: serializeNotification(row), unreadCount });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

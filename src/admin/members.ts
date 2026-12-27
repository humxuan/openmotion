import { Hono } from 'hono';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { assertScope } from '../auth/middleware.ts';
import { CloudError } from '../contracts/errors.ts';
import { clientMeta, errorResponse, parsePaging, readJsonObject } from './http.ts';
import type { AdminService } from './service.ts';

export interface WorkspaceMemberRoutesDeps {
  readonly admin: AdminService;
}

/**
 * Workspace membership and invitation API mounted under `/motion-api`.
 * Mutations require admin role + workspace:admin scope; accepting an invitation
 * requires a signed-in user whose verified email matches the invitation.
 */
export function createWorkspaceMemberRoutes(deps: WorkspaceMemberRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/workspace/members', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:read');
      const members = await deps.admin.listMembers(auth);
      return c.json({ members });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.patch('/workspace/members/:userId', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      if (typeof body.role !== 'string') throw new CloudError('INVALID_ARGUMENT', 'role is required.');
      const member = await deps.admin.updateMemberRole(auth, c.req.param('userId'), body.role, clientMeta(c));
      return c.json({ member });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.delete('/workspace/members/:userId', async (c) => {
    try {
      const auth = getAuthContext(c);
      const result = await deps.admin.removeMember(auth, c.req.param('userId'), clientMeta(c));
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/workspace/invitations', async (c) => {
    try {
      const auth = getAuthContext(c);
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const invitations = await deps.admin.listInvitations(auth, page);
      return c.json({ invitations });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/workspace/invitations', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      if (typeof body.email !== 'string') throw new CloudError('INVALID_ARGUMENT', 'email is required.');
      const role = typeof body.role === 'string' && body.role.trim() ? body.role.trim() : 'editor';
      const result = await deps.admin.createInvitation(auth, { email: body.email, role }, clientMeta(c));
      return c.json(result, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.delete('/workspace/invitations/:id', async (c) => {
    try {
      const auth = getAuthContext(c);
      const result = await deps.admin.revokeInvitation(auth, c.req.param('id'), clientMeta(c));
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/invitations/accept', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      if (typeof body.token !== 'string' || !body.token.trim()) {
        throw new CloudError('INVALID_ARGUMENT', 'Invitation token is required.');
      }
      const result = await deps.admin.acceptInvitation(auth, body.token, clientMeta(c));
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

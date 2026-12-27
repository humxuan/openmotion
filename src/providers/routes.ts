import { Hono } from 'hono';
import { hasMinRole, hasScope } from '../contracts/auth.ts';
import { isCloudError } from '../contracts/errors.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { assertScope, getAuthContext } from '../auth/middleware.ts';
import { ProviderCryptoError } from './crypto.ts';
import {
  ProviderCredentialError,
  type ProviderCredentialService,
  type UpsertProviderCredentialInput,
} from './credentials.ts';

export interface ProviderRoutesDeps {
  readonly credentials: ProviderCredentialService;
  /** Platform-level provider keys must be gated by platform admin when the admin service is enabled. */
  readonly authorizePlatform?: (auth: AuthContext) => void | Promise<void>;
}

function errorResponse(c: { json: (body: unknown, status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503) => Response }, error: unknown): Response {
  if (error instanceof ProviderCredentialError) {
    const status = error.code === 'provider_not_found'
      ? 404
      : error.code === 'provider_not_configured'
        ? 503
        : 400;
    return c.json({ code: error.code.toUpperCase(), error: error.message }, status);
  }
  if (error instanceof ProviderCryptoError) {
    return c.json({ code: error.code.toUpperCase(), error: error.message }, error.code === 'provider_secret_corrupt' ? 500 : 503);
  }
  if (isCloudError(error)) {
    return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503);
  }
  throw error;
}

function parseCredentialBody(raw: unknown): UpsertProviderCredentialInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProviderCredentialError('invalid_provider_credential', 'Expected a JSON object.');
  }
  const body = raw as Record<string, unknown>;
  const input: UpsertProviderCredentialInput = {};
  if (typeof body.apiKey === 'string') input.apiKey = body.apiKey;
  if (body.baseUrl === null || typeof body.baseUrl === 'string') input.baseUrl = body.baseUrl as string | null;
  if (body.label === null || typeof body.label === 'string') input.label = body.label as string | null;
  if (typeof body.enabled === 'boolean') input.enabled = body.enabled;
  if (body.extra && typeof body.extra === 'object' && !Array.isArray(body.extra)) {
    input.extra = body.extra as Record<string, unknown>;
  }
  return input;
}

/**
 * Provider credential routes (metadata + masked hints only; plaintext secrets are never returned).
 * Mounted under `/motion-api`.
 */
export function createProviderRoutes(deps: ProviderRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get('/workspaces/current/providers', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const providers = await deps.credentials.listPublic(auth.workspaceId);
      return c.json({ providers });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.put('/workspaces/current/providers/:provider', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      if (!hasMinRole(auth, 'admin') || !hasScope(auth, 'workspace:admin')) {
        return c.json({ code: 'FORBIDDEN', error: 'Managing workspace provider keys requires admin role and workspace:admin scope.' }, 403);
      }
      const body = parseCredentialBody(await c.req.json().catch(() => null));
      const provider = await deps.credentials.upsert({ workspaceId: auth.workspaceId }, c.req.param('provider'), body, auth.userId);
      return c.json({ provider });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.delete('/workspaces/current/providers/:provider', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      if (!hasMinRole(auth, 'admin') || !hasScope(auth, 'workspace:admin')) {
        return c.json({ code: 'FORBIDDEN', error: 'Managing workspace provider keys requires admin role and workspace:admin scope.' }, 403);
      }
      const deleted = await deps.credentials.remove({ workspaceId: auth.workspaceId }, c.req.param('provider'));
      return c.json({ ok: true, deleted });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/models/providers', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      const providers = await deps.credentials.listPublic(auth.workspaceId);
      return c.json({
        providers: providers.map(provider => ({
          provider: provider.provider,
          configured: provider.configured,
          enabled: provider.enabled,
          credentialSource: provider.credentialSource,
          scope: provider.scope,
          ...(provider.keyHint ? { keyHint: provider.keyHint } : {}),
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          byokConfigured: provider.byokConfigured,
          platformConfigured: provider.platformConfigured,
        })),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.put('/models/providers/:provider', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      if (deps.authorizePlatform) {
        await deps.authorizePlatform(auth);
      } else if (!hasMinRole(auth, 'owner') || !hasScope(auth, 'workspace:admin')) {
        return c.json({ code: 'FORBIDDEN', error: 'Managing platform provider credentials requires the workspace owner role.' }, 403);
      }
      const body = parseCredentialBody(await c.req.json().catch(() => null));
      const provider = await deps.credentials.upsert({ workspaceId: null }, c.req.param('provider'), body, auth.userId);
      return c.json({ provider });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.delete('/models/providers/:provider', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'assets:read');
      if (deps.authorizePlatform) {
        await deps.authorizePlatform(auth);
      } else if (!hasMinRole(auth, 'owner') || !hasScope(auth, 'workspace:admin')) {
        return c.json({ code: 'FORBIDDEN', error: 'Managing platform provider credentials requires the workspace owner role.' }, 403);
      }
      const deleted = await deps.credentials.remove({ workspaceId: null }, c.req.param('provider'));
      return c.json({ ok: true, deleted });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

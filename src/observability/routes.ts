import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { AdminService } from '../admin/service.ts';
import type { ObservabilityService } from './service.ts';

export interface MetricsRoutesDeps {
  readonly observability: ObservabilityService;
  readonly token?: string;
}

/** Prometheus scrape endpoint mounted at `/metrics` (never under auth middleware). */
export function createMetricsRoutes(deps: MetricsRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  app.get('/metrics', async (c) => {
    if (deps.token) {
      const auth = c.req.header('authorization') ?? '';
      if (auth !== `Bearer ${deps.token}`) {
        return c.text('Unauthorized\n', 401);
      }
    }
    try {
      await deps.observability.refreshMetrics();
    } catch {
      // Serve the last known metrics even if a snapshot query fails.
    }
    return c.body(deps.observability.metrics.render(), 200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
    });
  });
  return app;
}

export interface ObservabilityAdminRoutesDeps {
  readonly observability: ObservabilityService;
  readonly admin: AdminService;
}

/** Platform-admin observability endpoints mounted under `/motion-api`. */
export function createObservabilityAdminRoutes(deps: ObservabilityAdminRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  const checkPlatform = (c: Context<AuthEnv>) => {
    const auth = getAuthContext(c);
    if (!deps.admin.isPlatformAdmin(auth)) {
      throw new CloudError('FORBIDDEN', 'Platform administrator access is required.');
    }
    return auth;
  };

  app.get('/admin/observability/alerts', (c) => {
    try {
      checkPlatform(c);
      return c.json({ evaluation: deps.observability.getLastEvaluation(), snapshot: deps.observability.getLastSnapshot() });
    } catch (error) {
      if (isCloudError(error)) return c.json(error.toJSON(), error.status as ContentfulStatusCode);
      throw error;
    }
  });

  app.post('/admin/observability/evaluate', async (c) => {
    try {
      checkPlatform(c);
      const evaluation = await deps.observability.evaluateAlerts();
      return c.json(evaluation);
    } catch (error) {
      if (isCloudError(error)) return c.json(error.toJSON(), error.status as ContentfulStatusCode);
      throw error;
    }
  });

  app.get('/admin/observability/metrics', async (c) => {
    try {
      checkPlatform(c);
      const snapshot = await deps.observability.refreshMetrics();
      return c.json({ snapshot });
    } catch (error) {
      if (isCloudError(error)) return c.json(error.toJSON(), error.status as ContentfulStatusCode);
      throw error;
    }
  });

  return app;
}

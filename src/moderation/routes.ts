import { Hono, type Context } from 'hono';
import { getAuthContext, assertScope, type AuthEnv } from '../auth/middleware.ts';
import { hasMinRole, hasScope } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { AiLabelingService } from '../compliance/service.ts';
import { serializeAiLabel } from '../compliance/service.ts';
import { clientMeta, errorResponse, parsePaging, readJsonObject } from '../admin/http.ts';
import type { AdminService } from '../admin/service.ts';
import type { ModerationService } from './service.ts';
import { serializeContentReport, serializeModerationFlag } from './service.ts';

export interface ModerationRoutesDeps {
  readonly moderation: ModerationService;
  readonly admin?: AdminService;
  readonly aiLabeling?: AiLabelingService;
}

export interface ModerationAdminRoutesDeps {
  readonly moderation: ModerationService;
  readonly admin: AdminService;
}

function requireModerationAdmin(auth: ReturnType<typeof getAuthContext>, admin: AdminService): boolean {
  const platform = admin.isPlatformAdmin(auth);
  if (!platform && !(hasMinRole(auth, 'admin') && hasScope(auth, 'workspace:admin'))) {
    throw new CloudError('FORBIDDEN', 'Workspace administrator access is required.');
  }
  return platform;
}

/** User-facing moderation reporting/status and AI-label lookup routes, mounted under `/motion-api`. */
export function createModerationRoutes(deps: ModerationRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  const audit = async (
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
      // Audit failures must not lose the user-visible outcome.
    }
  };

  app.post('/moderation/reports', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:read');
      const body = await readJsonObject(c);
      if (typeof body.targetType !== 'string' || typeof body.targetId !== 'string' || typeof body.reason !== 'string') {
        throw new CloudError('INVALID_ARGUMENT', 'targetType, targetId and reason are required.');
      }
      const report = await deps.moderation.createReport({
        workspaceId: auth.workspaceId,
        reporterUserId: auth.userId,
        targetType: body.targetType,
        targetId: body.targetId,
        reason: body.reason,
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
      });
      await audit(c, auth, 'moderation.report', 'content_report', report.id, {
        targetType: report.targetType,
        targetId: report.targetId,
        reason: report.reason,
      });
      return c.json({ report: serializeContentReport(report) }, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/moderation/status', async (c) => {
    try {
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:read');
      const targetType = c.req.query('targetType')?.trim();
      const targetId = c.req.query('targetId')?.trim();
      if (!targetType || !targetId) {
        throw new CloudError('INVALID_ARGUMENT', 'targetType and targetId query parameters are required.');
      }
      const status = await deps.moderation.getStatus(auth.workspaceId, targetType, targetId);
      return c.json(status);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/compliance/ai-label', async (c) => {
    try {
      const auth = getAuthContext(c);
      const targetType = c.req.query('targetType')?.trim();
      const targetId = c.req.query('targetId')?.trim();
      if (!targetType || !targetId) {
        throw new CloudError('INVALID_ARGUMENT', 'targetType and targetId query parameters are required.');
      }
      if (!deps.aiLabeling) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'AI content labeling is not enabled.', { status: 503 });
      }
      const row = await deps.aiLabeling.getLabel(auth.workspaceId, targetType, targetId);
      if (!row) throw new CloudError('NOT_FOUND', 'AI content label not found.', { status: 404 });
      return c.json({ label: serializeAiLabel(row) });
    } catch (error) {
      if (isCloudError(error)) return errorResponse(c, error);
      return errorResponse(c, error);
    }
  });

  app.get('/compliance/ai-labels', async (c) => {
    try {
      const auth = getAuthContext(c);
      if (!deps.aiLabeling) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'AI content labeling is not enabled.', { status: 503 });
      }
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const labels = await deps.aiLabeling.listLabels(auth.workspaceId, {
        ...(c.req.query('targetType')?.trim() ? { targetType: c.req.query('targetType')!.trim() } : {}),
        ...page,
      });
      return c.json({ labels: labels.map(serializeAiLabel), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

/** Admin moderation review routes, mounted under `/motion-api` (requires auth + admin middleware). */
export function createModerationAdminRoutes(deps: ModerationAdminRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  const audit = async (
    c: Context<AuthEnv>,
    auth: ReturnType<typeof getAuthContext>,
    workspaceId: string,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: Record<string, unknown>,
  ) => {
    try {
      await deps.admin.recordAudit({
        workspaceId,
        actorUserId: auth.userId,
        action,
        targetType,
        targetId,
        metadata,
        ...clientMeta(c),
      });
    } catch {
      // Audit failures must not hide the moderation result.
    }
  };

  const resolveWorkspace = async (auth: ReturnType<typeof getAuthContext>, requested?: string): Promise<string> => {
    const platform = requireModerationAdmin(auth, deps.admin);
    if (!platform) {
      if (requested && requested !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace moderation access is not permitted.');
      }
      return auth.workspaceId;
    }
    const workspaceId = requested?.trim() || auth.workspaceId;
    const workspace = await deps.admin.store.getWorkspace(workspaceId);
    if (!workspace) throw new CloudError('NOT_FOUND', 'Workspace not found.', { status: 404 });
    return workspaceId;
  };

  app.get('/admin/moderation/flags', async (c) => {
    try {
      const auth = getAuthContext(c);
      const platform = requireModerationAdmin(auth, deps.admin);
      const requested = c.req.query('workspaceId')?.trim() || undefined;
      if (!platform && requested && requested !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace moderation access is not permitted.');
      }
      const workspaceId = platform ? requested : auth.workspaceId;
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const flags = await deps.moderation.listFlags({
        ...(workspaceId ? { workspaceId } : {}),
        ...(c.req.query('targetType')?.trim() ? { targetType: c.req.query('targetType')!.trim() } : {}),
        ...(c.req.query('targetId')?.trim() ? { targetId: c.req.query('targetId')!.trim() } : {}),
        ...(c.req.query('status')?.trim() ? { status: c.req.query('status')!.trim() } : {}),
        ...page,
      });
      return c.json({ flags: flags.map(serializeModerationFlag), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/moderation/flags', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      if (typeof body.targetType !== 'string' || typeof body.targetId !== 'string') {
        throw new CloudError('INVALID_ARGUMENT', 'targetType and targetId are required.');
      }
      const workspaceId = await resolveWorkspace(auth, typeof body.workspaceId === 'string' ? body.workspaceId : undefined);
      const flag = await deps.moderation.flag({
        workspaceId,
        targetType: body.targetType,
        targetId: body.targetId,
        categories: Array.isArray(body.categories) ? body.categories as string[] : undefined,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        source: 'manual',
        createdBy: auth.userId,
        createdByType: 'admin',
      });
      await audit(c, auth, workspaceId, 'moderation.flag', 'moderation_flag', flag.id, {
        targetType: flag.targetType,
        targetId: flag.targetId,
        categories: flag.categories,
      });
      return c.json({ flag: serializeModerationFlag(flag) }, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/moderation/flags/:id/clear', async (c) => {
    try {
      const auth = getAuthContext(c);
      const platform = requireModerationAdmin(auth, deps.admin);
      const flag = await deps.moderation.getFlag(c.req.param('id'));
      if (!flag || (!platform && flag.workspaceId !== auth.workspaceId)) {
        throw new CloudError('NOT_FOUND', 'Moderation flag not found.', { status: 404 });
      }
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      const cleared = await deps.moderation.clearFlag({
        flagId: flag.id,
        workspaceId: flag.workspaceId,
        actorUserId: auth.userId,
        ...(typeof body?.note === 'string' ? { note: body.note } : {}),
      });
      await audit(c, auth, flag.workspaceId, 'moderation.clear', 'moderation_flag', flag.id, {
        targetType: flag.targetType,
        targetId: flag.targetId,
        ...(typeof body?.note === 'string' ? { note: body.note.slice(0, 200) } : {}),
      });
      return c.json({ flag: serializeModerationFlag(cleared) });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/admin/moderation/reports', async (c) => {
    try {
      const auth = getAuthContext(c);
      const platform = requireModerationAdmin(auth, deps.admin);
      const requested = c.req.query('workspaceId')?.trim() || undefined;
      if (!platform && requested && requested !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace moderation access is not permitted.');
      }
      const workspaceId = platform ? requested : auth.workspaceId;
      const page = parsePaging({ limit: c.req.query('limit'), offset: c.req.query('offset') }, 50);
      const reports = await deps.moderation.listReports({
        ...(workspaceId ? { workspaceId } : {}),
        ...(c.req.query('status')?.trim() ? { status: c.req.query('status')!.trim() } : {}),
        ...(c.req.query('targetType')?.trim() ? { targetType: c.req.query('targetType')!.trim() } : {}),
        ...(c.req.query('targetId')?.trim() ? { targetId: c.req.query('targetId')!.trim() } : {}),
        ...page,
      });
      return c.json({ reports: reports.map(serializeContentReport), limit: page.limit, offset: page.offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/admin/moderation/reports/:id/review', async (c) => {
    try {
      const auth = getAuthContext(c);
      const platform = requireModerationAdmin(auth, deps.admin);
      const report = await deps.moderation.getReport(c.req.param('id'));
      if (!report || (!platform && report.workspaceId !== auth.workspaceId)) {
        throw new CloudError('NOT_FOUND', 'Content report not found.', { status: 404 });
      }
      const body = await readJsonObject(c);
      const decision = body.decision;
      if (decision !== 'flag' && decision !== 'dismiss' && decision !== 'reviewing') {
        throw new CloudError('INVALID_ARGUMENT', "decision must be 'flag', 'dismiss' or 'reviewing'.");
      }
      const result = await deps.moderation.reviewReport({
        reportId: report.id,
        actorUserId: auth.userId,
        decision,
        ...(Array.isArray(body.categories) ? { categories: body.categories as string[] } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        ...(typeof body.resolutionNote === 'string' ? { resolutionNote: body.resolutionNote } : {}),
      });
      await audit(c, auth, report.workspaceId, 'moderation.report_review', 'content_report', report.id, {
        decision,
        targetType: report.targetType,
        targetId: report.targetId,
        ...(result.flag ? { flagId: result.flag.id } : {}),
      });
      return c.json({
        report: serializeContentReport(result.report),
        ...(result.flag ? { flag: serializeModerationFlag(result.flag) } : {}),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

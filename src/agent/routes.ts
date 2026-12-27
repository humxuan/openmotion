import { Hono } from 'hono';
import { assertScope, getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { AppConfig } from '../infra/config.ts';
import type { McpToolDispatcher } from '../mcp/tool-dispatcher.ts';
import type { BillingService } from '../billing/service.ts';
import type { ModerationService } from '../moderation/service.ts';
import { isBillingError } from '../billing/errors.ts';
import { validatePublicImportUrl } from '../services/asset-library-service.ts';
import { requireCaptcha } from '../security/captcha.ts';
import { AgentError, isAgentError } from './errors.ts';
import type { AgentRunQueue } from './queue.ts';
import { isSafeSkillName } from './skills.ts';
import type { AgentEventStore, AgentRunEvent } from './stream.ts';
import type { AgentRunRow, AgentStore } from './store.ts';
import { listAgentToolDefs, parseAllowedAgentTools } from './tools.ts';
import { requireService } from './service-auth.ts';

export interface AgentRoutesDeps {
  readonly config: AppConfig;
  readonly store: AgentStore;
  readonly events: AgentEventStore;
  readonly queue?: AgentRunQueue;
  readonly billing?: BillingService;
  readonly moderation?: Pick<ModerationService, 'assertTextAllowed'>;
  readonly captcha?: import('../security/captcha.ts').CaptchaService;
  readonly verifyProject?: (workspaceId: string, projectId: string) => Promise<boolean>;
  readonly streamPollMs?: number;
  readonly now?: () => Date;
}

export interface AgentInternalRoutesDeps {
  readonly config: AppConfig;
  readonly store: AgentStore;
  readonly dispatcher: McpToolDispatcher;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function errorResponse(c: { json: (body: unknown, status: number) => Response }, error: unknown): Response {
  if (isAgentError(error)) return c.json(error.toJSON(), error.status);
  if (isBillingError(error)) return c.json(error.toJSON(), error.status);
  if (isCloudError(error)) return c.json(error.toJSON(), error.status);
  return c.json({ code: 'agent_failed', error: 'Agent request failed.' }, 500);
}

async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AgentError('agent_invalid_argument', 'Expected a JSON object body.', 400);
  }
  return raw as Record<string, unknown>;
}

export function serializeAgentRun(run: AgentRunRow) {
  return {
    id: run.id,
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    userId: run.userId,
    status: run.status,
    model: run.model,
    prompt: run.prompt,
    options: run.options,
    errorCode: run.errorCode,
    errorMessage: run.errorMessage,
    stepCount: run.stepCount,
    creditsHeld: run.creditsHeld,
    creditsSettled: run.creditsSettled,
    cancelRequested: run.cancelRequested,
    result: run.result,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled']);

function isTerminalEvent(event: AgentRunEvent): boolean {
  return event.type === 'run.succeeded' || event.type === 'run.failed' || event.type === 'run.canceled';
}

/**
 * Hosted agent routes mounted under `/motion-api`:
 * - POST /agent/runs
 * - GET /agent/runs
 * - GET /agent/runs/:id
 * - GET /agent/runs/:id/stream (SSE)
 * - POST /agent/runs/:id/cancel
 */
export function createAgentRoutes(deps: AgentRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const now = deps.now ?? (() => new Date());
  const pollMs = Math.max(10, deps.streamPollMs ?? 200);

  const requireEnabled = () => {
    if (!deps.config.SAAS_AGENT_ENABLED) {
      throw new AgentError('agent_disabled', 'The hosted agent is disabled (SAAS_AGENT_ENABLED=false).', 503);
    }
  };

  const loadRunForWorkspace = async (auth: AuthContext, runId: string): Promise<AgentRunRow> => {
    const run = await deps.store.getRun(runId);
    if (!run || run.workspaceId !== auth.workspaceId) {
      throw new AgentError('agent_not_found', 'Agent run not found.', 404);
    }
    return run;
  };

  app.post('/agent/runs', async (c) => {
    try {
      requireEnabled();
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:write');
      const body = await readJsonObject(c);
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt || prompt.length > 20_000) {
        throw new AgentError('agent_invalid_argument', 'prompt is required (1-20000 characters).', 400);
      }
      await requireCaptcha(deps.captcha, c.req.raw.headers, body, c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null);
      if (deps.moderation) {
        await deps.moderation.assertTextAllowed({
          workspaceId: auth.workspaceId,
          text: prompt,
          targetType: 'agent_run',
          userId: auth.userId,
        });
      }
      let projectId: string | null = null;
      if (body.projectId !== undefined && body.projectId !== null && body.projectId !== '') {
        if (typeof body.projectId !== 'string' || !UUID_RE.test(body.projectId)) {
          throw new AgentError('agent_invalid_argument', 'projectId must be a UUID.', 400);
        }
        projectId = body.projectId;
        if (deps.verifyProject && !(await deps.verifyProject(auth.workspaceId, projectId))) {
          throw new AgentError('agent_not_found', 'Project not found in this workspace.', 404);
        }
      }
      const modelRaw = typeof body.model === 'string' ? body.model.trim() : '';
      if (modelRaw.length > 180) throw new AgentError('agent_invalid_argument', 'model is too long.', 400);
      const model = modelRaw || deps.config.AGENT_DEFAULT_MODEL || 'mock:mock-llm';
      let referenceUrl: string | undefined;
      if (body.referenceUrl !== undefined && body.referenceUrl !== null && body.referenceUrl !== '') {
        // SSRF guard: URLs are validated before being accepted into the run queue.
        referenceUrl = validatePublicImportUrl(body.referenceUrl);
      }
      let skills: string[] | undefined;
      if (body.skills !== undefined) {
        if (!Array.isArray(body.skills) || body.skills.length > 6
          || !body.skills.every(name => typeof name === 'string' && isSafeSkillName(name))) {
          throw new AgentError('agent_invalid_argument', 'skills must be an array of safe skill names (max 6).', 400);
        }
        skills = body.skills as string[];
      }
      const rawOptions = body.options && typeof body.options === 'object' && !Array.isArray(body.options)
        ? body.options as Record<string, unknown>
        : {};
      const options: Record<string, unknown> = {
        ...(skills ? { skills } : {}),
        ...(referenceUrl ? { referenceUrl } : {}),
      };
      for (const field of ['maxSteps', 'maxWallMs', 'stepTimeoutMs', 'maxToolCalls', 'maxTokens'] as const) {
        const value = rawOptions[field];
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
          options[field] = Math.floor(value);
        }
      }
      let inserted = await deps.store.insertRun({
        workspaceId: auth.workspaceId,
        projectId,
        userId: auth.userId,
        status: 'queued',
        model,
        prompt,
        options,
      });
      if (deps.billing) {
        try {
          const held = await deps.billing.holdAgentRun({
            workspaceId: auth.workspaceId,
            runId: inserted.id,
            model,
          });
          inserted = await deps.store.updateRun(inserted.id, { creditsHeld: held.amountMicro });
        } catch (error) {
          const code = isBillingError(error) ? error.code : 'agent_failed';
          const message = error instanceof Error ? error.message : 'Could not reserve credits for the agent run.';
          await deps.store.updateRun(inserted.id, {
            status: 'failed',
            errorCode: code,
            errorMessage: message,
            finishedAt: now(),
          });
          return errorResponse(c, error);
        }
      }
      if (!deps.queue) {
        if (deps.billing) {
          await deps.billing.releaseAgentRun({ workspaceId: auth.workspaceId, runId: inserted.id, reason: 'queue_unavailable' }).catch(() => undefined);
        }
        await deps.store.updateRun(inserted.id, {
          status: 'failed',
          errorCode: 'agent_unavailable',
          errorMessage: 'Agent run queue is not configured.',
          finishedAt: now(),
        });
        throw new AgentError('agent_unavailable', 'The hosted agent queue is not available.', 503);
      }
      try {
        await deps.queue.enqueueRun({ runId: inserted.id, workspaceId: auth.workspaceId });
      } catch {
        if (deps.billing) {
          await deps.billing.releaseAgentRun({ workspaceId: auth.workspaceId, runId: inserted.id, reason: 'enqueue_failed' }).catch(() => undefined);
        }
        await deps.store.updateRun(inserted.id, {
          status: 'failed',
          errorCode: 'agent_unavailable',
          errorMessage: 'Could not enqueue the agent run.',
          finishedAt: now(),
        });
        throw new AgentError('agent_unavailable', 'Could not enqueue the agent run.', 503);
      }
      return c.json({ runId: inserted.id, status: inserted.status, run: serializeAgentRun(inserted) }, 202);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/agent/runs', async (c) => {
    try {
      requireEnabled();
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:read');
      const limitRaw = Number(c.req.query('limit'));
      const offsetRaw = Number(c.req.query('offset'));
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 100) : 20;
      const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
      const runs = await deps.store.listRuns(auth.workspaceId, { limit, offset });
      return c.json({ runs: runs.map(serializeAgentRun), limit, offset });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/agent/runs/:id', async (c) => {
    try {
      requireEnabled();
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:read');
      const run = await loadRunForWorkspace(auth, c.req.param('id'));
      const steps = await deps.store.listSteps(run.id);
      return c.json({
        run: serializeAgentRun(run),
        steps: steps.map(step => ({
          id: step.id,
          stepIndex: step.stepIndex,
          stepType: step.stepType,
          toolName: step.toolName,
          toolArgsSummary: step.toolArgsSummary,
          toolResultSummary: step.toolResultSummary,
          tokensInput: step.tokensInput,
          tokensOutput: step.tokensOutput,
          durationMs: step.durationMs,
          error: step.error,
          createdAt: step.createdAt,
        })),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.get('/agent/runs/:id/stream', async (c) => {
    try {
      requireEnabled();
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:read');
      const run = await loadRunForWorkspace(auth, c.req.param('id'));
      const encoder = new TextEncoder();
      let closed = false;
      let lastId: string | undefined;
      const signal = c.req.raw.signal;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const write = (chunk: string) => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              closed = true;
            }
          };
          const writeEvent = (id: string | undefined, event: AgentRunEvent) => {
            write(`${id ? `id: ${id}\n` : ''}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          };
          const sleep = (ms: number) => new Promise<void>(resolve => {
            const timer = setTimeout(resolve, ms);
            timer.unref?.();
          });
          try {
            for (;;) {
              const stored = await deps.events.list(run.id, { ...(lastId ? { afterId: lastId } : {}), limit: 200 });
              let terminal = false;
              for (const item of stored) {
                lastId = item.id;
                writeEvent(item.id, item.event);
                if (isTerminalEvent(item.event)) terminal = true;
              }
              if (terminal) break;
              const fresh = await deps.store.getRun(run.id);
              if (!fresh) break;
              if (TERMINAL_STATUSES.has(fresh.status)) {
                // Ensure a terminal event is delivered even if the worker crashed after persisting status.
                const type = fresh.status === 'succeeded'
                  ? 'run.succeeded'
                  : fresh.status === 'canceled'
                    ? 'run.canceled'
                    : 'run.failed';
                writeEvent(undefined, {
                  type,
                  runId: fresh.id,
                  ...(fresh.errorCode ? { errorCode: fresh.errorCode } : {}),
                  ...(fresh.errorMessage ? { errorMessage: fresh.errorMessage } : {}),
                  ...(type === 'run.succeeded' ? { result: fresh.result, creditsSettled: fresh.creditsSettled } : {}),
                } as AgentRunEvent);
                break;
              }
              if (signal.aborted || closed) break;
              await sleep(pollMs);
            }
          } catch {
            // Close the stream on transient store errors; clients can reconnect.
          } finally {
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                // already closed
              }
            }
          }
        },
        cancel() {
          closed = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/agent/runs/:id/cancel', async (c) => {
    try {
      requireEnabled();
      const auth = getAuthContext(c);
      assertScope(auth, 'projects:write');
      const run = await loadRunForWorkspace(auth, c.req.param('id'));
      if (TERMINAL_STATUSES.has(run.status)) {
        return c.json({ run: serializeAgentRun(run), cancelRequested: false });
      }
      const updated = await deps.store.updateRun(run.id, { cancelRequested: true });
      return c.json({ run: serializeAgentRun(updated), cancelRequested: true });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

/**
 * Service-authenticated internal endpoints for the agent worker:
 * - GET /internal/agent/tools
 * - POST /internal/agent/tools
 * The service token must carry `role=service` and the run's workspace; project
 * binding is derived from the stored run rather than trusted request input.
 */
export function createAgentInternalRoutes(deps: AgentInternalRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  app.use(
    '/internal/agent/*',
    requireService({ secret: deps.config.SERVICE_TOKEN_SECRET, config: deps.config }),
  );

  app.get('/internal/agent/tools', async (c) => {
    try {
      getAuthContext(c);
      return c.json({
        tools: listAgentToolDefs({
          publicOrigin: deps.config.APP_PUBLIC_ORIGIN,
          allowedTools: parseAllowedAgentTools(deps.config.AGENT_ALLOWED_TOOLS),
        }),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  app.post('/internal/agent/tools', async (c) => {
    try {
      const auth = getAuthContext(c);
      const body = await readJsonObject(c);
      const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
      if (!tool) throw new AgentError('agent_invalid_argument', 'tool is required.', 400);
      const args = body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
        ? body.arguments as Record<string, unknown>
        : {};
      const runId = typeof body.runId === 'string' ? body.runId : '';
      if (!runId || !UUID_RE.test(runId)) {
        throw new AgentError('agent_invalid_argument', 'runId is required.', 400);
      }
      const run = await deps.store.getRun(runId);
      if (!run || run.workspaceId !== auth.workspaceId) {
        throw new AgentError('agent_not_found', 'Agent run not found.', 404);
      }
      const allowedTools = listAgentToolDefs({
        publicOrigin: deps.config.APP_PUBLIC_ORIGIN,
        allowedTools: parseAllowedAgentTools(deps.config.AGENT_ALLOWED_TOOLS),
      });
      if (!allowedTools.some(def => def.name === tool)) {
        throw new AgentError('agent_tool_denied', `Tool '${tool}' is not allowed for hosted agent runs.`, 403);
      }
      const result = await deps.dispatcher.dispatch(tool, args, {
        auth,
        ...(run.projectId ? { boundProjectId: run.projectId } : {}),
        supportsMcpAppsUi: false,
        skipMcpToolTracking: true,
      });
      const structured = result.structuredContent && typeof result.structuredContent === 'object'
        ? result.structuredContent
        : null;
      const firstText = result.content?.[0]?.type === 'text' ? result.content[0].text : undefined;
      if (result.isError) {
        const error = (structured as { error?: Record<string, unknown> } | null)?.error;
        const status = typeof error?.status === 'number' && error.status >= 400 && error.status <= 599
          ? error.status
          : 400;
        return c.json({
          isError: true,
          error: typeof error?.message === 'string' ? error.message : firstText ?? 'Tool execution failed.',
          code: typeof error?.code === 'string' ? error.code : 'TOOL_FAILED',
        }, status as 400);
      }
      return c.json({
        result: structured ?? firstText ?? '',
        ...(structured ? { structured } : {}),
        isError: false,
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return app;
}

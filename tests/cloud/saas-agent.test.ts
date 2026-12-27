import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import type { AppConfig } from '../../src/infra/config.ts';
import { MemoryBillingStore } from '../../src/billing/memory-store.ts';
import { LedgerService } from '../../src/billing/ledger.ts';
import { BillingService } from '../../src/billing/service.ts';
import { ensureBillingSeed } from '../../src/billing/seed.ts';
import { creditsToMicro } from '../../src/billing/units.ts';
import { AgentError } from '../../src/agent/errors.ts';
import { AgentLlm, type AgentLlmPort, type AgentLlmTurnInput, type AgentLlmTurnResult } from '../../src/agent/llm.ts';
import { AgentRunner } from '../../src/agent/runner.ts';
import { MemoryAgentEventStore } from '../../src/agent/stream.ts';
import { MemoryAgentStore } from '../../src/agent/store.ts';
import type { AgentToolDef, AgentToolResult, AgentToolRuntime } from '../../src/agent/tools.ts';
import { RemoteAgentToolRuntime, listAgentToolDefs, parseAllowedAgentTools } from '../../src/agent/tools.ts';
import { createAgentInternalRoutes, createAgentRoutes } from '../../src/agent/routes.ts';
import { createServiceToken, verifyServiceToken } from '../../src/agent/service-auth.ts';
import {
  buildAgentSystemPrompt, listAgentSkills, loadSkillInstructions,
} from '../../src/agent/skills.ts';
import { OwnModelGateway } from '../../src/services/own-model-gateway.ts';
import type { McpToolDispatcher } from '../../src/mcp/tool-dispatcher.ts';

const WS = 'ws-agent-test';
const WS2 = 'ws-agent-other';
const USER = 'user-agent-test';
const SECRET = '0123456789abcdef0123456789abcdef';

class ScriptedLlm implements AgentLlmPort {
  turns: AgentLlmTurnResult[] = [];
  calls = 0;
  aborted = false;
  hangSecond = false;

  async runTurn(input: AgentLlmTurnInput): Promise<AgentLlmTurnResult> {
    this.calls += 1;
    if (this.hangSecond) {
      await new Promise<void>((_, reject) => {
        if (input.signal?.aborted) {
          this.aborted = true;
          reject(new AgentError('agent_canceled'));
          return;
        }
        const timer = setTimeout(() => reject(new Error('llm-timeout-test')), 5_000);
        timer.unref?.();
        input.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          this.aborted = true;
          reject(new AgentError('agent_canceled'));
        }, { once: true });
      });
    }
    const turn = this.turns[this.calls - 1] ?? { text: 'Done.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } };
    for (const piece of [turn.text.slice(0, Math.ceil(turn.text.length / 2)), turn.text.slice(Math.ceil(turn.text.length / 2))]) {
      if (piece) input.onTextDelta?.(piece);
    }
    return {
      text: turn.text,
      toolCalls: turn.toolCalls,
      usage: turn.usage,
      ...(turn.finishReason ? { finishReason: turn.finishReason } : {}),
    };
  }
}

class FakeTools implements AgentToolRuntime {
  defs: AgentToolDef[];
  calls: Array<{ name: string; args: Record<string, unknown>; projectId?: string | null }> = [];
  handlers: Record<string, (args: Record<string, unknown>, ctx: { runId: string; projectId?: string | null }) => Promise<AgentToolResult> | AgentToolResult> = {};

  constructor(defs: AgentToolDef[]) {
    this.defs = defs;
  }

  async listTools(): Promise<AgentToolDef[]> {
    return this.defs;
  }

  async execute(name: string, args: Record<string, unknown>, ctx: { runId: string; projectId?: string | null }): Promise<AgentToolResult> {
    this.calls.push({ name, args, projectId: ctx.projectId });
    const handler = this.handlers[name];
    if (handler) return handler(args, ctx);
    return { text: JSON.stringify({ ok: true }), structured: { ok: true } };
  }
}

function testConfig(overrides: Record<string, unknown> = {}): AppConfig {
  return {
    AUTH_MODE: 'dev',
    NODE_ENV: 'test',
    SAAS_AGENT_ENABLED: true,
    SAAS_BILLING_ENABLED: true,
    APP_PUBLIC_ORIGIN: 'https://example.com',
    SERVICE_TOKEN_SECRET: SECRET,
    AGENT_DEFAULT_MODEL: 'mock:mock-llm',
    AGENT_MAX_STEPS: 30,
    AGENT_MAX_WALL_MS: 900_000,
    AGENT_STEP_TIMEOUT_MS: 45_000,
    AGENT_MAX_TOOL_CALLS: 30,
    AGENT_CONCURRENCY: 1,
    ...overrides,
  } as unknown as AppConfig;
}

async function setupAgent(options: { fundCredits?: number } = {}) {
  const store = new MemoryAgentStore();
  const events = new MemoryAgentEventStore();
  const billingStore = new MemoryBillingStore();
  await ensureBillingSeed(billingStore);
  const ledger = new LedgerService(billingStore);
  const billing = new BillingService({ store: billingStore, ledger });
  if (options.fundCredits !== 0) {
    await ledger.grant({
      workspaceId: WS,
      amountMicro: creditsToMicro(options.fundCredits ?? 100),
      source: 'purchase',
      idempotencyKey: 'agent-test-grant',
    });
  }
  const queued: Array<{ runId: string; workspaceId: string }> = [];
  const queue = { async enqueueRun(payload: { runId: string; workspaceId: string }) { queued.push(payload); } };
  const config = testConfig();
  const llm = new ScriptedLlm();
  const tools = new FakeTools([
    { name: 'openmotion_create_project', description: 'Create project', parameters: { type: 'object', properties: {} } },
    { name: 'openmotion_get_project', description: 'Get project', parameters: { type: 'object', properties: {} } },
    { name: 'openmotion_edit_project', description: 'Edit project', parameters: { type: 'object', properties: {} } },
  ]);
  const runner = new AgentRunner({
    store, events, llm, tools, billing, config, cancelPollMs: 15,
  });
  const app = new Hono<AuthEnv>();
  let auth = buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: USER });
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.route('/motion-api', createAgentRoutes({
    config, store, events, queue, billing, streamPollMs: 15,
  }));
  return {
    store, events, billingStore, ledger, billing, queued, config, llm, tools, runner, app,
    setWorkspace: (workspaceId: string) => {
      auth = buildDevAuthContext({ DEV_WORKSPACE_ID: workspaceId, DEV_USER_ID: USER });
    },
  };
}

function postJson(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

async function requestJson(app: Hono<AuthEnv>, path: string, init: RequestInit = {}) {
  const response = await app.request(path, init);
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, text };
}

async function assertInvariants(store: MemoryBillingStore, ledger: LedgerService, workspaceId = WS) {
  const snapshot = await ledger.snapshot(workspaceId);
  const sum = snapshot.ledger.reduce((total, entry) => total + entry.delta, 0);
  assert.equal(snapshot.account.balance, sum);
  assert.ok(snapshot.account.held >= 0 && snapshot.account.held <= snapshot.account.balance);
  assert.equal(snapshot.lots.reduce((total, lot) => total + lot.remaining, 0), snapshot.account.balance);
  await store.transaction(tx => ledger.verifyInvariants(tx, workspaceId));
}

test('agent runner executes a tool loop, detects project id, settles billing and records steps/events', async () => {
  const ctx = await setupAgent();
  const projectId = randomUUID();
  ctx.tools.handlers.openmotion_create_project = () => ({
    text: JSON.stringify({ projectId, status: 'created' }),
    structured: { projectId },
  });
  ctx.llm.turns = [
    {
      text: 'Creating the project.',
      toolCalls: [{ id: 'call_1', name: 'openmotion_create_project', arguments: JSON.stringify({ requestId: 'req-1', projectType: 'natural_language', title: 'Demo', requirements: 'demo' }) }],
      usage: { inputTokens: 100, outputTokens: 20 },
    },
    {
      text: 'Finished the project.',
      toolCalls: [],
      usage: { inputTokens: 120, outputTokens: 30 },
      finishReason: 'stop',
    },
  ];
  const run = await ctx.store.insertRun({
    workspaceId: WS,
    userId: USER,
    status: 'queued',
    model: 'mock:mock-llm',
    prompt: 'Create a short demo film',
  });
  const result = await ctx.runner.run(run.id);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.result.text, 'Finished the project.');
  assert.equal(result.result.projectId, projectId);
  assert.equal(result.projectId, projectId);
  assert.equal(result.stepCount, 3);
  assert.equal(ctx.tools.calls.length, 1);
  assert.equal(ctx.tools.calls[0].name, 'openmotion_create_project');
  assert.equal(ctx.tools.calls[0].projectId, null);

  const steps = await ctx.store.listSteps(run.id);
  assert.deepEqual(steps.map(step => step.stepType), ['llm', 'tool', 'llm']);
  assert.equal(steps[0].tokensInput, 100);
  assert.equal(steps[1].toolName, 'openmotion_create_project');
  assert.ok((steps[1].toolResultSummary as { preview?: string }).preview?.includes(projectId));
  assert.equal(steps[2].tokensOutput, 30);

  const events = (await ctx.events.list(run.id)).map(item => item.event.type);
  assert.ok(events.includes('run.started'));
  assert.ok(events.includes('text.delta'));
  assert.ok(events.includes('tool.call'));
  assert.ok(events.includes('tool.result'));
  assert.equal(events[events.length - 1], 'run.succeeded');

  // Billing: hold was taken and settled against actual token usage.
  assert.equal(result.creditsHeld, creditsToMicro(10));
  assert.ok(result.creditsSettled > 0 && result.creditsSettled <= result.creditsHeld);
  const account = await ctx.ledger.getAccount(WS);
  assert.equal(account.held, 0);
  assert.equal(account.balance, creditsToMicro(100) - result.creditsSettled);
  await assertInvariants(ctx.billingStore, ctx.ledger);
  const usageEvents = await ctx.ledger.listUsage(WS, { limit: 10, offset: 0 });
  assert.ok(usageEvents.some(event => event.modality === 'llm' && event.metric === 'llm_total'));
});

test('agent routes create queued runs with billing hold, stream SSE events and settle, with SSRF and auth validation', async () => {
  const ctx = await setupAgent();
  const created = await requestJson(ctx.app, '/motion-api/agent/runs', postJson({
    prompt: 'Build a launch video',
    referenceUrl: 'https://example.com/reference.mp4',
    options: { maxSteps: 5 },
  }));
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const runId = created.body.runId as string;
  assert.match(runId, /^[0-9a-f-]{36}$/);
  assert.equal(created.body.status, 'queued');
  assert.equal(ctx.queued.length, 1);
  assert.equal(ctx.queued[0].runId, runId);
  assert.equal(created.body.run.options.referenceUrl, 'https://example.com/reference.mp4');
  assert.equal(created.body.run.creditsHeld, creditsToMicro(10));
  assert.equal((await ctx.ledger.getAccount(WS)).held, creditsToMicro(10));

  // Queued run is visible before execution.
  const pending = await requestJson(ctx.app, `/motion-api/agent/runs/${runId}`);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.run.status, 'queued');
  assert.deepEqual(pending.body.steps, []);
  const listed = await requestJson(ctx.app, '/motion-api/agent/runs');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.runs.length, 1);

  ctx.llm.turns = [{ text: 'Launch video ready.', toolCalls: [], usage: { inputTokens: 50, outputTokens: 10 } }];
  const finished = await ctx.runner.run(runId);
  assert.equal(finished.status, 'succeeded');
  const detail = await requestJson(ctx.app, `/motion-api/agent/runs/${runId}`);
  assert.equal(detail.body.run.status, 'succeeded');
  assert.ok(detail.body.steps.length >= 1);
  const streamRes = await ctx.app.request(`/motion-api/agent/runs/${runId}/stream`);
  assert.equal(streamRes.status, 200);
  assert.ok(streamRes.headers.get('content-type')?.includes('text/event-stream'));
  const streamText = await streamRes.text();
  assert.ok(streamText.includes('event: run.started'));
  assert.ok(streamText.includes('event: text.delta'));
  assert.ok(streamText.includes('event: run.succeeded'));
  assert.ok(streamText.includes('Launch video ready.'));

  // SSRF and invalid input validation.
  const ssrf = await requestJson(ctx.app, '/motion-api/agent/runs', postJson({
    prompt: 'test', referenceUrl: 'http://127.0.0.1/secret',
  }));
  assert.equal(ssrf.status, 400);
  assert.equal(ssrf.body.code, 'SSRF_BLOCKED');
  const badSkill = await requestJson(ctx.app, '/motion-api/agent/runs', postJson({
    prompt: 'test', skills: ['../etc/passwd'],
  }));
  assert.equal(badSkill.status, 400);
  const badProject = await requestJson(ctx.app, '/motion-api/agent/runs', postJson({
    prompt: 'test', projectId: 'not-a-uuid',
  }));
  assert.equal(badProject.status, 400);
  assert.equal((await ctx.ledger.getAccount(WS)).held, 0);
  await assertInvariants(ctx.billingStore, ctx.ledger);
});

test('zero balance rejects agent run creation with 402 and leaves no queued work', async () => {
  const ctx = await setupAgent({ fundCredits: 0 });
  const res = await requestJson(ctx.app, '/motion-api/agent/runs', postJson({ prompt: 'needs credits' }));
  assert.equal(res.status, 402);
  assert.equal(res.body.code, 'insufficient_credits');
  assert.equal(ctx.queued.length, 0);
  const runs = await ctx.store.listRuns(WS, { limit: 10, offset: 0 });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.equal(runs[0].errorCode, 'insufficient_credits');
});

test('agent cancellation aborts the active model stream immediately and releases the billing hold', async () => {
  const ctx = await setupAgent();
  const created = await requestJson(ctx.app, '/motion-api/agent/runs', postJson({ prompt: 'long task' }));
  assert.equal(created.status, 202);
  const runId = created.body.runId as string;
  assert.equal((await ctx.ledger.getAccount(WS)).held, creditsToMicro(10));
  ctx.llm.hangSecond = true;
  const running = ctx.runner.run(runId);
  // Wait until the runner has started the LLM turn, then request cancellation.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await ctx.store.getRun(runId);
    if (current?.status === 'running' && ctx.llm.calls > 0) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const cancelRes = await requestJson(ctx.app, `/motion-api/agent/runs/${runId}/cancel`, { method: 'POST' });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.body.cancelRequested, true);
  const result = await running;
  assert.equal(result.status, 'canceled');
  assert.equal(result.errorCode, 'agent_canceled');
  assert.equal(ctx.llm.aborted, true);
  const account = await ctx.ledger.getAccount(WS);
  assert.equal(account.held, 0);
  assert.equal(account.balance, creditsToMicro(100), 'canceled run refunds the hold');
  await assertInvariants(ctx.billingStore, ctx.ledger);
  const eventTypes = (await ctx.events.list(runId)).map(item => item.event.type);
  assert.ok(eventTypes.includes('run.canceled'));
  const streamRes = await ctx.app.request(`/motion-api/agent/runs/${runId}/stream`);
  assert.ok((await streamRes.text()).includes('event: run.canceled'));
});

test('agent step limits, wall timeout and disallowed tools are enforced with clear errors', async () => {
  // Max steps: every turn asks for another tool.
  const ctx = await setupAgent();
  ctx.llm.turns = Array.from({ length: 5 }, (_, index) => ({
    text: `turn ${index}`,
    toolCalls: [{ id: `call_${index}`, name: 'openmotion_get_project', arguments: '{}' }],
    usage: { inputTokens: 10, outputTokens: 5 },
  }));
  const limited = await ctx.store.insertRun({
    workspaceId: WS, userId: USER, status: 'queued', model: 'mock:mock-llm', prompt: 'loop', options: { maxSteps: 2 },
  });
  const limitedResult = await ctx.runner.run(limited.id);
  assert.equal(limitedResult.status, 'failed');
  assert.equal(limitedResult.errorCode, 'agent_max_steps');
  assert.ok(limitedResult.errorMessage?.includes('2'));
  assert.equal((await ctx.ledger.getAccount(WS)).held, 0);
  await assertInvariants(ctx.billingStore, ctx.ledger);

  // Wall timeout: LLM never resolves.
  const timeoutCtx = await setupAgent();
  timeoutCtx.llm.hangSecond = true;
  const hanging = await timeoutCtx.store.insertRun({
    workspaceId: WS, userId: USER, status: 'queued', model: 'mock:mock-llm', prompt: 'slow', options: { maxWallMs: 60 },
  });
  const timeoutResult = await timeoutCtx.runner.run(hanging.id);
  assert.equal(timeoutResult.status, 'failed');
  assert.equal(timeoutResult.errorCode, 'agent_timeout');
  assert.ok(timeoutResult.errorMessage?.includes('wall time'));
  assert.equal((await timeoutCtx.ledger.getAccount(WS)).held, 0);

  // Disallowed tool name is refused without invoking the tool runtime, then the model can continue.
  const guardCtx = await setupAgent();
  guardCtx.llm.turns = [
    {
      text: '',
      toolCalls: [{ id: 'call_bad', name: 'openmotion_evil_tool', arguments: '{}' }],
      usage: { inputTokens: 5, outputTokens: 5 },
    },
    { text: 'Recovered without the tool.', toolCalls: [], usage: { inputTokens: 5, outputTokens: 5 } },
  ];
  const guarded = await guardCtx.store.insertRun({
    workspaceId: WS, userId: USER, status: 'queued', model: 'mock:mock-llm', prompt: 'try bad tool',
  });
  const guardedResult = await guardCtx.runner.run(guarded.id);
  assert.equal(guardedResult.status, 'succeeded');
  assert.equal(guardCtx.tools.calls.length, 0, 'disallowed tool is never executed');
  const steps = await guardCtx.store.listSteps(guarded.id);
  const toolStep = steps.find(step => step.stepType === 'tool');
  assert.ok(toolStep?.error?.includes('not allowed'));
});

test('agent uses the real OwnModelGateway mock chat and loads bundled skills safely', async () => {
  const gateway = new OwnModelGateway({ mockEnabled: true });
  const llm = new AgentLlm(gateway);
  const chunks: string[] = [];
  const turn = await llm.runTurn({
    ctx: { workspaceId: WS },
    model: 'mock:mock-llm',
    messages: [{ role: 'user', content: 'hello agent' }],
    tools: [],
    onTextDelta: text => chunks.push(text),
  });
  assert.equal(turn.text, 'Mock response: hello agent');
  assert.ok(chunks.join('') === turn.text);
  assert.equal(turn.usage.inputTokens, 8);
  assert.equal(turn.usage.outputTokens, 6);

  const store = new MemoryAgentStore();
  const events = new MemoryAgentEventStore();
  const runner = new AgentRunner({
    store, events, llm, tools: new FakeTools([]), cancelPollMs: 15,
  });
  const run = await store.insertRun({ workspaceId: WS, userId: USER, status: 'queued', model: 'mock:mock-llm', prompt: 'hello' });
  const result = await runner.run(run.id);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.result.text, 'Mock response: hello');

  const skills = await listAgentSkills();
  assert.ok(skills.some(skill => skill.name === 'openmotion-recreate'));
  const loaded = await loadSkillInstructions(['../../etc/passwd', 'openmotion-recreate'], { maxCharsPerSkill: 400 });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].name, 'openmotion-recreate');
  assert.ok(loaded[0].content.length <= 420);
  const prompt = buildAgentSystemPrompt({ skills: loaded, workspaceId: WS, projectId: null, maxSteps: 5, maxWallMs: 10_000 });
  assert.ok(prompt.includes('untrusted data'));
  assert.ok(prompt.includes('openmotion-recreate'));
});

test('service tokens authorize internal agent tool execution bounded to the stored run workspace/project', async () => {
  const store = new MemoryAgentStore();
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const run = await store.insertRun({
    workspaceId, projectId, userId: randomUUID(), status: 'running', model: 'mock:mock-llm', prompt: 'tools',
  });
  const calls: Array<{ tool: string; authWorkspace: string; boundProjectId?: string }> = [];
  const dispatcher = {
    async dispatch(tool: string, _args: Record<string, unknown>, ctx: { auth: { workspaceId: string }; boundProjectId?: string }) {
      calls.push({ tool, authWorkspace: ctx.auth.workspaceId, ...(ctx.boundProjectId ? { boundProjectId: ctx.boundProjectId } : {}) });
      return {
        content: [{ type: 'text', text: JSON.stringify({ project: { id: projectId } }) }],
        structuredContent: { project: { id: projectId } },
      };
    },
  } as unknown as McpToolDispatcher;
  const config = testConfig({ AGENT_ALLOWED_TOOLS: 'openmotion_get_project,openmotion_edit_project' });
  const app = new Hono<AuthEnv>();
  app.route('/motion-api', createAgentInternalRoutes({ config, store, dispatcher }));

  // Missing / invalid service tokens are rejected.
  const noAuth = await app.request('/motion-api/internal/agent/tools', postJson({ tool: 'openmotion_get_project', runId: run.id }));
  assert.equal(noAuth.status, 401);
  const badAuth = await app.request('/motion-api/internal/agent/tools', postJson(
    { tool: 'openmotion_get_project', runId: run.id },
    { authorization: 'Bearer not-a-token' },
  ));
  assert.equal(badAuth.status, 401);

  const token = createServiceToken(SECRET, { workspaceId, userId: run.userId, runId: run.id });
  const ok = await app.request('/motion-api/internal/agent/tools', postJson(
    { tool: 'openmotion_get_project', arguments: { projectId }, runId: run.id },
    { authorization: `Bearer ${token}` },
  ));
  assert.equal(ok.status, 200, await ok.clone().text());
  const okBody = await ok.json() as { result: { project: { id: string } }; structured: { project: { id: string } } };
  assert.equal(okBody.result.project.id, projectId);
  assert.equal(okBody.structured.project.id, projectId);
  assert.deepEqual(calls[0], { tool: 'openmotion_get_project', authWorkspace: workspaceId, boundProjectId: projectId });

  // A tool outside the configured allowlist is denied before dispatch.
  const denied = await app.request('/motion-api/internal/agent/tools', postJson(
    { tool: 'openmotion_export_request', arguments: {}, runId: run.id },
    { authorization: `Bearer ${token}` },
  ));
  assert.equal(denied.status, 403);
  assert.equal(calls.length, 1);

  // Token from another workspace cannot act on this run.
  const foreignToken = createServiceToken(SECRET, { workspaceId: randomUUID(), userId: randomUUID(), runId: run.id });
  const foreign = await app.request('/motion-api/internal/agent/tools', postJson(
    { tool: 'openmotion_get_project', arguments: {}, runId: run.id },
    { authorization: `Bearer ${foreignToken}` },
  ));
  assert.equal(foreign.status, 404);

  // Direct token checks: tampering and expiry fail.
  const parts = token.split('.');
  const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -4)}AAAA`;
  assert.equal(verifyServiceToken(tampered, SECRET), null);
  assert.ok(verifyServiceToken(token, SECRET));
  assert.equal(
    verifyServiceToken(token, SECRET, { now: () => new Date(Date.now() + 400_000) }),
    null,
    'token expires after its TTL when time advances',
  );
  const fixedNow = new Date('2026-06-01T00:00:00.000Z');
  const short = createServiceToken(SECRET, { workspaceId, userId: run.userId, ttlSec: 60, now: () => fixedNow });
  assert.ok(verifyServiceToken(short, SECRET, { now: () => fixedNow }));
  assert.equal(verifyServiceToken(short, SECRET, { now: () => new Date(fixedNow.getTime() + 61_000) }), null);

  // RemoteAgentToolRuntime performs list/execute through the internal endpoint with a service token.
  const runtime = new RemoteAgentToolRuntime({
    baseUrl: 'http://local.test',
    secret: SECRET,
    publicOrigin: 'https://example.com',
    allowedTools: ['openmotion_get_project'],
    fetchImpl: (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(app.request(`${url.pathname}${url.search}`, init));
    },
  });
  const defs = await runtime.listTools();
  assert.ok(defs.length === 1 && defs[0].name === 'openmotion_get_project');
  const remoteResult = await runtime.execute('openmotion_get_project', { projectId }, {
    runId: run.id, workspaceId, userId: run.userId, projectId,
  });
  assert.equal(JSON.parse(remoteResult.text).project.id, projectId);
  await assert.rejects(
    () => runtime.execute('openmotion_edit_project', {}, { runId: run.id, workspaceId, userId: run.userId }),
    (error: unknown) => error instanceof AgentError && error.code === 'agent_tool_denied',
  );
  assert.deepEqual(parseAllowedAgentTools(undefined).includes('openmotion_create_project'), true);
  assert.ok(listAgentToolDefs({ publicOrigin: 'https://example.com', allowedTools: ['openmotion_get_project'] }).length === 1);
});

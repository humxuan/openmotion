import type { ChatMessage, LlmChatInput, ToolSpec } from '../providers/types.ts';
import type { BillingService } from '../billing/service.ts';
import { isBillingError } from '../billing/errors.ts';
import { isCloudError } from '../contracts/errors.ts';
import type { AppConfig } from '../infra/config.ts';
import type { GatewayCallContext } from '../services/model-gateway.ts';
import { AgentError, isAgentError } from './errors.ts';
import { AgentLlm, type AgentLlmPort } from './llm.ts';
import {
  buildAgentSystemPrompt, DEFAULT_AGENT_SKILLS, loadSkillInstructions,
} from './skills.ts';
import type { AgentEventStore, AgentEventType, AgentRunEvent } from './stream.ts';
import type { AgentRunRow, AgentStore } from './store.ts';
import { summarizeToolValue, type AgentToolDef, type AgentToolResult, type AgentToolRuntime } from './tools.ts';
import {
  formatReferenceIngestForPrompt, summarizeReferenceIngest,
  type ReferenceIngestResult, type ReferenceIngestor,
} from './reference-ingest.ts';

export interface AgentRunnerOptions {
  readonly store: AgentStore;
  readonly events: AgentEventStore;
  readonly llm: AgentLlmPort;
  readonly tools: AgentToolRuntime;
  readonly referenceIngestor?: Pick<ReferenceIngestor, 'ingest'>;
  readonly billing?: BillingService | null;
  readonly config?: Partial<AppConfig>;
  readonly now?: () => Date;
  readonly logger?: {
    info?: (message: string, meta?: Record<string, unknown>) => void;
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
  readonly cancelPollMs?: number;
  readonly skillLoader?: (names: readonly string[]) => Promise<Array<{ name: string; content: string }>>;
}

const DEFAULT_MAX_STEPS = 30;
const DEFAULT_MAX_WALL_MS = 15 * 60_000;
const DEFAULT_STEP_TIMEOUT_MS = 45_000;
const MAX_TOOL_MESSAGE_CHARS = 12_000;
const MAX_AUDIT_TEXT = 1_500;

type AbortReason = 'canceled' | 'wall_timeout' | 'step_timeout';

class AgentInterrupted extends Error {
  readonly reason: AbortReason;

  constructor(reason: AbortReason) {
    super(`Agent interrupted: ${reason}`);
    this.name = 'AgentInterrupted';
    this.reason = reason;
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, parsed));
}

function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function detectProjectId(result: AgentToolResult): string | null {
  const candidates: unknown[] = [result.structured];
  if (!result.structured) {
    try {
      candidates.push(JSON.parse(result.text) as unknown);
    } catch {
      // not JSON
    }
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const project = record.project && typeof record.project === 'object' && !Array.isArray(record.project)
      ? record.project as Record<string, unknown>
      : null;
    const value = record.projectId ?? project?.id ?? project?.projectId;
    if (typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value)) return value;
  }
  return null;
}

function parseToolArguments(raw: string): { args: Record<string, unknown> } | { error: string } {
  if (!raw.trim()) return { args: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'Tool arguments must be a JSON object.' };
    }
    return { args: parsed as Record<string, unknown> };
  } catch {
    return { error: 'Tool arguments are not valid JSON.' };
  }
}

function escapeForModel(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
  } catch {
    return 'null';
  }
}

/**
 * Executes one hosted agent run: streams LLM turns, runs whitelisted OpenMotion tools
 * through the configured tool runtime, enforces step/wall/timeout/tool limits, settles
 * or releases the billing hold and publishes run events for SSE subscribers.
 */
export class AgentRunner {
  private readonly store: AgentStore;
  private readonly events: AgentEventStore;
  private readonly llm: AgentLlmPort;
  private readonly tools: AgentToolRuntime;
  private readonly referenceIngestor?: Pick<ReferenceIngestor, 'ingest'>;
  private readonly billing?: BillingService | null;
  private readonly config: Partial<AppConfig>;
  private readonly nowFn: () => Date;
  private readonly logger?: AgentRunnerOptions['logger'];
  private readonly cancelPollMs: number;
  private readonly skillLoader: (names: readonly string[]) => Promise<Array<{ name: string; content: string }>>;

  constructor(options: AgentRunnerOptions) {
    this.store = options.store;
    this.events = options.events;
    this.llm = options.llm;
    this.tools = options.tools;
    this.referenceIngestor = options.referenceIngestor;
    this.billing = options.billing ?? null;
    this.config = options.config ?? {};
    this.nowFn = options.now ?? (() => new Date());
    this.logger = options.logger;
    this.cancelPollMs = Math.max(10, options.cancelPollMs ?? 250);
    this.skillLoader = options.skillLoader ?? (names => loadSkillInstructions(names));
  }

  private now(): Date {
    return this.nowFn();
  }

  private async emit(runId: string, event: Record<string, unknown> & { type: AgentEventType }): Promise<void> {
    try {
      await this.events.publish(runId, { ...event, runId } as AgentRunEvent);
    } catch (error) {
      this.logger?.warn?.('Agent event publish failed', { runId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private mapFailure(error: unknown): { code: string; message: string } {
    if (isAgentError(error)) return { code: error.code, message: error.message };
    if (isBillingError(error)) return { code: error.code, message: error.message };
    if (isCloudError(error)) {
      const code = error.code === 'CONTENT_BLOCKED'
        ? 'content_blocked'
        : error.code === 'SSRF_BLOCKED' || error.code === 'INVALID_ARGUMENT'
          ? 'agent_invalid_argument'
          : 'agent_ingest_failed';
      return { code, message: error.message.slice(0, 300) };
    }
    return {
      code: 'agent_failed',
      message: error instanceof Error ? error.message.slice(0, 300) : 'Agent run failed.',
    };
  }

  async run(runId: string): Promise<AgentRunRow> {
    const initial = await this.store.getRun(runId);
    if (!initial) throw new AgentError('agent_not_found', 'Agent run not found.');
    if (['succeeded', 'failed', 'canceled'].includes(initial.status)) return initial;
    if (initial.cancelRequested) return this.finishCanceled(initial, 0, '', null, null);

    const startedAt = this.now();
    const model = initial.model
      ?? (typeof initial.options.model === 'string' && initial.options.model.trim() ? initial.options.model.trim() : null)
      ?? this.config.AGENT_DEFAULT_MODEL
      ?? 'mock:mock-llm';
    let run = await this.store.updateRun(runId, { status: 'running', startedAt, model });

    let hold: { provider: string; modelId: string } | null = null;
    let heldMicro = 0;
    if (this.billing) {
      try {
        const result = await this.billing.holdAgentRun({ workspaceId: run.workspaceId, runId: run.id, model });
        hold = { provider: result.provider, modelId: result.modelId };
        heldMicro = result.amountMicro;
        run = await this.store.updateRun(run.id, { creditsHeld: result.amountMicro });
      } catch (error) {
        const failure = this.mapFailure(error);
        const failed = await this.store.updateRun(run.id, {
          status: 'failed',
          errorCode: failure.code,
          errorMessage: failure.message,
          finishedAt: this.now(),
        });
        await this.emit(run.id, { type: 'run.failed', errorCode: failure.code, errorMessage: failure.message });
        return failed;
      }
    }

    const maxSteps = clampInt(run.options.maxSteps, this.config.AGENT_MAX_STEPS ?? DEFAULT_MAX_STEPS, 1, 200);
    const maxWallMs = clampInt(run.options.maxWallMs, this.config.AGENT_MAX_WALL_MS ?? DEFAULT_MAX_WALL_MS, 50, 3_600_000);
    const stepTimeoutMs = clampInt(run.options.stepTimeoutMs, this.config.AGENT_STEP_TIMEOUT_MS ?? DEFAULT_STEP_TIMEOUT_MS, 50, 600_000);
    const maxToolCalls = clampInt(run.options.maxToolCalls, this.config.AGENT_MAX_TOOL_CALLS ?? Math.max(maxSteps * 2, 20), 1, 1_000);
    await this.emit(run.id, { type: 'run.started', runId: run.id, model, stepLimit: maxSteps });
    const requestedSkills = Array.isArray(run.options.skills)
      ? run.options.skills.filter((name): name is string => typeof name === 'string')
      : [];
    const skills = await this.skillLoader(requestedSkills.length > 0 ? requestedSkills : DEFAULT_AGENT_SKILLS);
    const systemPrompt = buildAgentSystemPrompt({
      skills,
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      maxSteps,
      maxWallMs,
    });
    const referenceUrl = typeof run.options.referenceUrl === 'string' && run.options.referenceUrl.trim()
      ? run.options.referenceUrl.trim()
      : null;
    const basePrompt = referenceUrl
      ? `${run.prompt}\n\nReference video URL (validated ingestion source): ${referenceUrl}`
      : run.prompt;
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: basePrompt },
    ];
    const toolDefs: AgentToolDef[] = await this.tools.listTools();
    const toolByName = new Map(toolDefs.map(tool => [tool.name, tool]));
    const toolSpecs: ToolSpec[] = toolDefs.slice(0, 64).map(tool => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
    }));

    const parent = new AbortController();
    let interruptReason: AbortReason | null = null;
    const abortParent = (reason: AbortReason) => {
      if (parent.signal.aborted) return;
      interruptReason = reason;
      parent.abort(reason);
    };
    const wallTimer = setTimeout(() => abortParent('wall_timeout'), maxWallMs);
    const cancelTimer = setInterval(() => {
      void this.store.getRun(run.id).then((fresh) => {
        if (fresh && (fresh.cancelRequested || fresh.status === 'canceled')) abortParent('canceled');
      }).catch(() => undefined);
    }, this.cancelPollMs);
    cancelTimer.unref?.();

    const ctx: GatewayCallContext = {
      workspaceId: run.workspaceId,
      appUserId: run.userId,
      signal: parent.signal,
    };
    let stepIndex = 0;
    let loopCount = 0;
    let toolCallCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let assistantText = '';
    let detectedProjectId: string | null = run.projectId;
    let referenceSummary: Record<string, unknown> | undefined;

    const classifyInterruption = (error: unknown): AgentError | null => {
      if (interruptReason === 'canceled' || parent.signal.reason === 'canceled') {
        return new AgentError('agent_canceled', 'The agent run was canceled.');
      }
      if (interruptReason === 'wall_timeout' || parent.signal.reason === 'wall_timeout') {
        return new AgentError('agent_timeout', `Agent exceeded the maximum wall time of ${maxWallMs}ms.`);
      }
      if (error instanceof AgentInterrupted) {
        return error.reason === 'step_timeout'
          ? new AgentError('agent_timeout', `Agent step timed out after ${stepTimeoutMs}ms.`)
          : new AgentError('agent_canceled', 'The agent run was canceled.');
      }
      return null;
    };

    const childForCall = (): { controller: AbortController; cleanup: () => void } => {
      const child = new AbortController();
      const onParentAbort = () => child.abort(parent.signal.reason);
      if (parent.signal.aborted) child.abort(parent.signal.reason);
      else parent.signal.addEventListener('abort', onParentAbort, { once: true });
      return {
        controller: child,
        cleanup: () => parent.signal.removeEventListener('abort', onParentAbort),
      };
    };

    try {
      if (referenceUrl && this.referenceIngestor) {
        const ingestStarted = Date.now();
        await this.emit(run.id, { type: 'job.update', stage: 'reference_ingest', status: 'running', url: referenceUrl });
        const ingestChild = childForCall();
        let ingested: ReferenceIngestResult;
        try {
          ingested = await this.referenceIngestor.ingest({
            workspaceId: run.workspaceId,
            runId: run.id,
            url: referenceUrl,
            ...(run.userId ? { userId: run.userId } : {}),
            ...(ingestChild.controller.signal ? { signal: ingestChild.controller.signal } : {}),
          });
        } catch (error) {
          await this.emit(run.id, {
            type: 'job.update',
            stage: 'reference_ingest',
            status: 'failed',
            errorMessage: error instanceof Error ? error.message.slice(0, 300) : 'reference_ingest_failed',
          });
          throw error;
        } finally {
          ingestChild.cleanup();
        }
        if (parent.signal.aborted) {
          throw new AgentInterrupted(interruptReason === 'wall_timeout' ? 'wall_timeout' : 'canceled');
        }
        referenceSummary = summarizeReferenceIngest(ingested);
        messages[1] = { role: 'user', content: `${basePrompt}\n\n${formatReferenceIngestForPrompt(ingested)}` };
        const ingestDuration = Date.now() - ingestStarted;
        run = await this.store.updateRun(run.id, {
          options: { ...run.options, referenceIngest: referenceSummary },
        });
        await this.store.insertStep({
          runId: run.id,
          stepIndex: stepIndex++,
          stepType: 'ingest',
          toolName: 'reference_media',
          toolArgsSummary: { url: referenceUrl },
          toolResultSummary: {
            mimeType: ingested.mimeType,
            durationSec: ingested.durationSec ?? null,
            transcriptSegments: ingested.transcript.length,
            transcriptChars: ingested.transcriptText.length,
            keyframes: ingested.keyframes.length,
            warnings: ingested.warnings.slice(0, 6),
          },
          durationMs: ingestDuration,
        });
        run = await this.store.updateRun(run.id, { stepCount: stepIndex });
        await this.emit(run.id, {
          type: 'job.update',
          stage: 'reference_ingest',
          status: 'completed',
          mimeType: ingested.mimeType,
          durationSec: ingested.durationSec ?? null,
          transcriptSegments: ingested.transcript.length,
          keyframes: ingested.keyframes.length,
          warnings: ingested.warnings.length,
          durationMs: ingestDuration,
        });
      }

      while (true) {
        if (parent.signal.aborted) throw new AgentInterrupted(
          interruptReason === 'wall_timeout' ? 'wall_timeout' : 'canceled',
        );
        if (loopCount >= maxSteps) {
          throw new AgentError('agent_max_steps', `Agent reached the maximum of ${maxSteps} steps.`);
        }
        loopCount += 1;

        const llmStarted = Date.now();
        const llmStepIndex = stepIndex;
        const llmChild = childForCall();
        let stepTimeout: ReturnType<typeof setTimeout> | null = null;
        let turn;
        try {
          const turnPromise = this.llm.runTurn({
            ctx,
            model,
            messages,
            tools: toolSpecs,
            signal: llmChild.controller.signal,
            onTextDelta: (text) => {
              if (!text) return;
              assistantText += text;
              void this.emit(run.id, { type: 'text.delta', delta: text, step: llmStepIndex });
            },
          });
          const timeoutPromise = new Promise<never>((_, reject) => {
            stepTimeout = setTimeout(() => {
              llmChild.controller.abort('step_timeout');
              reject(new AgentInterrupted('step_timeout'));
            }, stepTimeoutMs);
          });
          turn = await Promise.race([turnPromise, timeoutPromise]);
        } catch (error) {
          const interrupted = classifyInterruption(error);
          if (interrupted) throw interrupted;
          throw error;
        } finally {
          if (stepTimeout) clearTimeout(stepTimeout);
          llmChild.cleanup();
        }

        inputTokens += Math.max(0, turn.usage.inputTokens);
        outputTokens += Math.max(0, turn.usage.outputTokens);
        const llmDuration = Date.now() - llmStarted;
        await this.store.insertStep({
          runId: run.id,
          stepIndex: stepIndex++,
          stepType: 'llm',
          toolName: null,
          toolArgsSummary: { model },
          toolResultSummary: {
            textPreview: truncateText(turn.text, 600),
            toolCalls: turn.toolCalls.map(call => call.name),
            ...(turn.finishReason ? { finishReason: turn.finishReason } : {}),
          },
          tokensInput: Math.max(0, turn.usage.inputTokens),
          tokensOutput: Math.max(0, turn.usage.outputTokens),
          durationMs: llmDuration,
        });
        run = await this.store.updateRun(run.id, { stepCount: stepIndex });

        if (turn.toolCalls.length === 0) {
          const finalText = turn.text;
          const settled = await this.settleRun(run, hold, inputTokens, outputTokens);
          const result = {
            text: finalText,
            model,
            steps: loopCount,
            toolCalls: toolCallCount,
            usage: { inputTokens, outputTokens },
            ...(detectedProjectId ? { projectId: detectedProjectId } : {}),
            ...(referenceSummary ? { reference: referenceSummary } : {}),
          };
          const succeeded = await this.store.updateRun(run.id, {
            status: 'succeeded',
            result,
            stepCount: stepIndex,
            creditsSettled: settled,
            finishedAt: this.now(),
          });
          await this.emit(run.id, {
            type: 'run.succeeded',
            result,
            creditsSettled: settled,
          });
          return succeeded;
        }

        messages.push({
          role: 'assistant',
          content: turn.text || null,
          toolCalls: turn.toolCalls.map(call => ({ id: call.id, name: call.name, arguments: call.arguments })),
        });

        for (const call of turn.toolCalls) {
          if (parent.signal.aborted) {
            throw new AgentInterrupted(interruptReason === 'wall_timeout' ? 'wall_timeout' : 'canceled');
          }
          if (toolCallCount >= maxToolCalls) {
            throw new AgentError('agent_max_steps', `Agent exceeded the maximum of ${maxToolCalls} tool calls.`);
          }
          toolCallCount += 1;
          const toolStepIndex = stepIndex;
          const toolStarted = Date.now();
          const parsedArgs = parseToolArguments(call.arguments);
          const known = toolByName.has(call.name);
          let result: AgentToolResult;
          let errorMessage: string | null = null;
          let argsForAudit: Record<string, unknown> = {};
          if ('error' in parsedArgs) {
            result = { text: JSON.stringify({ error: 'invalid_arguments', message: parsedArgs.error }), isError: true };
            errorMessage = parsedArgs.error;
            argsForAudit = { rawPreview: truncateText(call.arguments, 400) };
          } else if (!known) {
            result = { text: JSON.stringify({ error: 'tool_not_allowed', tool: call.name }), isError: true };
            errorMessage = `Tool '${call.name}' is not allowed.`;
            argsForAudit = summarizeToolValue(parsedArgs.args, MAX_AUDIT_TEXT);
          } else {
            argsForAudit = summarizeToolValue(parsedArgs.args, MAX_AUDIT_TEXT);
            await this.emit(run.id, {
              type: 'tool.call',
              toolCallId: call.id,
              tool: call.name,
              step: toolStepIndex,
              arguments: argsForAudit,
            });
            const toolChild = childForCall();
            let timer: ReturnType<typeof setTimeout> | null = null;
            try {
              const executePromise = this.tools.execute(call.name, parsedArgs.args, {
                runId: run.id,
                workspaceId: run.workspaceId,
                userId: run.userId,
                projectId: detectedProjectId,
                signal: toolChild.controller.signal,
              });
              const timeoutPromise = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  toolChild.controller.abort('step_timeout');
                  reject(new AgentInterrupted('step_timeout'));
                }, stepTimeoutMs);
              });
              result = await Promise.race([executePromise, timeoutPromise]);
            } catch (error) {
              if (parent.signal.aborted) {
                throw new AgentInterrupted(interruptReason === 'wall_timeout' ? 'wall_timeout' : 'canceled');
              }
              if (error instanceof AgentInterrupted) {
                result = { text: JSON.stringify({ error: 'tool_timeout', tool: call.name }), isError: true };
                errorMessage = 'Tool execution timed out.';
              } else if (isAgentError(error)) {
                result = { text: JSON.stringify({ error: error.code, message: error.message }), isError: true };
                errorMessage = error.message.slice(0, 300);
              } else {
                result = { text: JSON.stringify({ error: 'tool_failed' }), isError: true };
                errorMessage = error instanceof Error ? error.message.slice(0, 300) : 'Tool failed.';
              }
            } finally {
              if (timer) clearTimeout(timer);
              toolChild.cleanup();
            }
            const projectId = detectProjectId(result);
            if (projectId && !detectedProjectId) {
              detectedProjectId = projectId;
              run = await this.store.updateRun(run.id, { projectId });
            }
          }
          const resultText = result.text ?? '';
          const toolDuration = Date.now() - toolStarted;
          await this.store.insertStep({
            runId: run.id,
            stepIndex: stepIndex++,
            stepType: 'tool',
            toolName: call.name,
            toolArgsSummary: argsForAudit,
            toolResultSummary: {
              preview: truncateText(resultText, 900),
              ...(result.isError ? { isError: true } : {}),
            },
            durationMs: toolDuration,
            error: errorMessage,
          });
          run = await this.store.updateRun(run.id, { stepCount: stepIndex });
          await this.emit(run.id, {
            type: 'tool.result',
            toolCallId: call.id,
            tool: call.name,
            step: toolStepIndex,
            ok: !result.isError,
            durationMs: toolDuration,
            preview: truncateText(resultText, 600),
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            content: truncateText(resultText, MAX_TOOL_MESSAGE_CHARS),
          });
        }
      }
    } catch (error) {
      const interrupted = classifyInterruption(error);
      if (interrupted?.code === 'agent_canceled') {
        return this.finishCanceled(run, stepIndex, assistantText, detectedProjectId, hold);
      }
      const failure = this.mapFailure(interrupted ?? error);
      await this.releaseHold(run, hold);
      const failed = await this.store.updateRun(run.id, {
        status: 'failed',
        errorCode: failure.code,
        errorMessage: failure.message,
        stepCount: stepIndex,
        result: {
          ...(assistantText ? { partialText: assistantText } : {}),
          ...(detectedProjectId ? { projectId: detectedProjectId } : {}),
          ...(referenceSummary ? { reference: referenceSummary } : {}),
        },
        finishedAt: this.now(),
      });
      await this.emit(run.id, { type: 'run.failed', errorCode: failure.code, errorMessage: failure.message });
      return failed;
    } finally {
      clearTimeout(wallTimer);
      clearInterval(cancelTimer);
    }
  }

  private async settleRun(
    run: AgentRunRow,
    hold: { provider: string; modelId: string } | null,
    inputTokens: number,
    outputTokens: number,
  ): Promise<number> {
    if (!this.billing || !hold) return 0;
    try {
      const settled = await this.billing.settleAgentRun({
        workspaceId: run.workspaceId,
        runId: run.id,
        provider: hold.provider,
        modelId: hold.modelId,
        inputTokens,
        outputTokens,
      });
      return settled.charged;
    } catch (error) {
      this.logger?.warn?.('Agent billing settlement failed', {
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  private async releaseHold(run: AgentRunRow, _hold: { provider: string; modelId: string } | null): Promise<void> {
    if (!this.billing) return;
    try {
      await this.billing.releaseAgentRun({ workspaceId: run.workspaceId, runId: run.id, reason: 'agent_run_failed' });
    } catch (error) {
      this.logger?.warn?.('Agent billing hold release failed', {
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async finishCanceled(
    run: AgentRunRow,
    stepCount: number,
    partialText: string,
    projectId: string | null,
    hold: { provider: string; modelId: string } | null = null,
  ): Promise<AgentRunRow> {
    await this.releaseHold(run, hold);
    const canceled = await this.store.updateRun(run.id, {
      status: 'canceled',
      errorCode: 'agent_canceled',
      errorMessage: 'The agent run was canceled.',
      stepCount,
      result: {
        ...(partialText ? { partialText } : {}),
        ...(projectId ? { projectId } : {}),
      },
      finishedAt: this.now(),
    });
    await this.emit(run.id, { type: 'run.canceled' });
    return canceled;
  }
}

export function createAgentLlm(gateway: ConstructorParameters<typeof AgentLlm>[0]): AgentLlm {
  return new AgentLlm(gateway);
}

export type { AgentLlmPort, LlmChatInput };

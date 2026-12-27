import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import { agentRunSteps, agentRuns } from '../db/schema/saas/agent.ts';

export type AgentRunRow = typeof agentRuns.$inferSelect;
export type NewAgentRun = Partial<AgentRunRow> & Pick<AgentRunRow, 'workspaceId' | 'userId' | 'prompt'>;
export type AgentRunStepRow = typeof agentRunSteps.$inferSelect;
export type NewAgentRunStep = Partial<AgentRunStepRow> & Pick<AgentRunStepRow, 'runId' | 'stepIndex' | 'stepType'>;

export interface AgentStore {
  readonly kind: 'memory' | 'postgres';
  insertRun(values: NewAgentRun): Promise<AgentRunRow>;
  getRun(id: string): Promise<AgentRunRow | null>;
  updateRun(id: string, patch: Partial<Pick<AgentRunRow,
    | 'status' | 'model' | 'options' | 'errorCode' | 'errorMessage' | 'stepCount'
    | 'creditsHeld' | 'creditsSettled' | 'cancelRequested' | 'result'
    | 'startedAt' | 'finishedAt' | 'projectId'>>): Promise<AgentRunRow>;
  listRuns(workspaceId: string, options: { limit: number; offset: number }): Promise<AgentRunRow[]>;
  insertStep(values: NewAgentRunStep): Promise<AgentRunStepRow>;
  listSteps(runId: string): Promise<AgentRunStepRow[]>;
}

export class MemoryAgentStore implements AgentStore {
  readonly kind = 'memory' as const;
  private readonly runs = new Map<string, AgentRunRow>();
  private readonly steps: AgentRunStepRow[] = [];

  async insertRun(values: NewAgentRun): Promise<AgentRunRow> {
    const stamp = new Date();
    const row: AgentRunRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      projectId: values.projectId ?? null,
      userId: values.userId,
      status: values.status ?? 'queued',
      model: values.model ?? null,
      prompt: values.prompt,
      options: (values.options ?? {}) as Record<string, unknown>,
      errorCode: values.errorCode ?? null,
      errorMessage: values.errorMessage ?? null,
      stepCount: values.stepCount ?? 0,
      creditsHeld: values.creditsHeld ?? 0,
      creditsSettled: values.creditsSettled ?? 0,
      cancelRequested: values.cancelRequested ?? false,
      result: (values.result ?? {}) as Record<string, unknown>,
      createdAt: values.createdAt ?? stamp,
      startedAt: values.startedAt ?? null,
      finishedAt: values.finishedAt ?? null,
    };
    this.runs.set(row.id, row);
    return structuredClone(row);
  }

  async getRun(id: string): Promise<AgentRunRow | null> {
    const row = this.runs.get(id);
    return row ? structuredClone(row) : null;
  }

  async updateRun(id: string, patch: Parameters<AgentStore['updateRun']>[1]): Promise<AgentRunRow> {
    const current = this.runs.get(id);
    if (!current) throw new Error(`Agent run not found: ${id}`);
    const updated: AgentRunRow = { ...current, ...patch };
    this.runs.set(id, updated);
    return structuredClone(updated);
  }

  async listRuns(workspaceId: string, options: { limit: number; offset: number }): Promise<AgentRunRow[]> {
    const rows = [...this.runs.values()]
      .filter(run => run.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return structuredClone(rows.slice(options.offset, options.offset + options.limit));
  }

  async insertStep(values: NewAgentRunStep): Promise<AgentRunStepRow> {
    const row: AgentRunStepRow = {
      id: values.id ?? randomUUID(),
      runId: values.runId,
      stepIndex: values.stepIndex,
      stepType: values.stepType,
      toolName: values.toolName ?? null,
      toolArgsSummary: (values.toolArgsSummary ?? {}) as Record<string, unknown>,
      toolResultSummary: (values.toolResultSummary ?? {}) as Record<string, unknown>,
      tokensInput: values.tokensInput ?? 0,
      tokensOutput: values.tokensOutput ?? 0,
      durationMs: values.durationMs ?? 0,
      error: values.error ?? null,
      createdAt: values.createdAt ?? new Date(),
    };
    this.steps.push(row);
    return structuredClone(row);
  }

  async listSteps(runId: string): Promise<AgentRunStepRow[]> {
    return structuredClone(this.steps
      .filter(step => step.runId === runId)
      .sort((a, b) => a.stepIndex - b.stepIndex || a.createdAt.getTime() - b.createdAt.getTime()));
  }
}

type SaasDb = NodePgDatabase<typeof saasSchema>;

export class PgAgentStore implements AgentStore {
  readonly kind = 'postgres' as const;
  private readonly db: SaasDb;

  constructor(db: Database) {
    this.db = db as unknown as SaasDb;
  }

  async insertRun(values: NewAgentRun): Promise<AgentRunRow> {
    const [row] = await this.db.insert(agentRuns).values(asInsert(agentRuns, values)).returning();
    return row;
  }

  async getRun(id: string): Promise<AgentRunRow | null> {
    const [row] = await this.db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    return row ?? null;
  }

  async updateRun(id: string, patch: Parameters<AgentStore['updateRun']>[1]): Promise<AgentRunRow> {
    const [row] = await this.db
      .update(agentRuns)
      .set(asUpdate(agentRuns, patch))
      .where(eq(agentRuns.id, id))
      .returning();
    if (!row) throw new Error(`Agent run not found: ${id}`);
    return row;
  }

  async listRuns(workspaceId: string, options: { limit: number; offset: number }): Promise<AgentRunRow[]> {
    return this.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.workspaceId, workspaceId))
      .orderBy(desc(agentRuns.createdAt))
      .limit(options.limit)
      .offset(options.offset);
  }

  async insertStep(values: NewAgentRunStep): Promise<AgentRunStepRow> {
    const [row] = await this.db.insert(agentRunSteps).values(asInsert(agentRunSteps, values)).returning();
    return row;
  }

  async listSteps(runId: string): Promise<AgentRunStepRow[]> {
    return this.db
      .select()
      .from(agentRunSteps)
      .where(eq(agentRunSteps.runId, runId))
      .orderBy(asc(agentRunSteps.stepIndex), asc(agentRunSteps.createdAt));
  }
}

export function createPgAgentStore(db: Database): PgAgentStore {
  return new PgAgentStore(db);
}

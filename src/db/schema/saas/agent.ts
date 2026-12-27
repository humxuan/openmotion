import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, index, integer, jsonb, pgTable, text, timestamp, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from '../auth.ts';
import { projects } from '../projects.ts';

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Hosted agent runs (S3). One row per user prompt run; steps are kept for audit. */
export const agentRuns = pgTable('agent_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  status: text('status').notNull().default('queued'),
  model: text('model'),
  prompt: text('prompt').notNull(),
  options: jsonb('options').$type<Record<string, unknown>>().notNull().default({}),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  stepCount: integer('step_count').notNull().default(0),
  creditsHeld: bigint('credits_held', { mode: 'number' }).notNull().default(0),
  creditsSettled: bigint('credits_settled', { mode: 'number' }).notNull().default(0),
  cancelRequested: boolean('cancel_requested').notNull().default(false),
  result: jsonb('result').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
  startedAt: at('started_at'),
  finishedAt: at('finished_at'),
}, (table) => [
  index('idx_agent_runs_ws_time').on(table.workspaceId, table.createdAt),
  index('idx_agent_runs_status').on(table.status),
  check('chk_agent_runs_status', sql`${table.status} IN ('queued','running','succeeded','failed','canceled')`),
]);

export const agentRunSteps = pgTable('agent_run_steps', {
  id: uuid('id').defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  stepIndex: integer('step_index').notNull(),
  stepType: text('step_type').notNull(),
  toolName: text('tool_name'),
  toolArgsSummary: jsonb('tool_args_summary').$type<Record<string, unknown>>().notNull().default({}),
  toolResultSummary: jsonb('tool_result_summary').$type<Record<string, unknown>>().notNull().default({}),
  tokensInput: integer('tokens_input').notNull().default(0),
  tokensOutput: integer('tokens_output').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  error: text('error'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_agent_run_steps_run').on(table.runId, table.stepIndex),
  check('chk_agent_run_steps_type', sql`${table.stepType} IN ('llm','tool','status','error')`),
]);

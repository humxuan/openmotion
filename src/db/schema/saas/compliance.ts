import { sql } from 'drizzle-orm';
import {
  boolean, check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from '../auth.ts';

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Moderation flags block flagged content from export/download/share until cleared. */
export const moderationFlags = pgTable('moderation_flags', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),
  targetId: text('target_id').notNull(),
  status: text('status').notNull().default('flagged'),
  categories: jsonb('categories').$type<string[]>().notNull().default([]),
  reason: text('reason'),
  source: text('source').notNull().default('manual'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdByType: text('created_by_type').notNull().default('system'),
  clearedBy: uuid('cleared_by').references(() => users.id, { onDelete: 'set null' }),
  clearedAt: at('cleared_at'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  index('idx_moderation_flags_target').on(table.workspaceId, table.targetType, table.targetId, table.status),
  index('idx_moderation_flags_ws_time').on(table.workspaceId, table.createdAt),
  check('chk_moderation_flags_status', sql`${table.status} IN ('flagged','cleared')`),
  check('chk_moderation_flags_target_type', sql`${table.targetType} IN ('project','asset','generation','user','text','agent_run','workspace','other')`),
]);

/** User/admin reports that feed the moderation review queue. */
export const contentReports = pgTable('content_reports', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  reporterUserId: uuid('reporter_user_id').references(() => users.id, { onDelete: 'set null' }),
  targetType: text('target_type').notNull(),
  targetId: text('target_id').notNull(),
  reason: text('reason').notNull(),
  description: text('description'),
  status: text('status').notNull().default('open'),
  moderationFlagId: uuid('moderation_flag_id').references(() => moderationFlags.id, { onDelete: 'set null' }),
  resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
  resolvedAt: at('resolved_at'),
  resolutionNote: text('resolution_note'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  index('idx_content_reports_ws_status').on(table.workspaceId, table.status, table.createdAt),
  index('idx_content_reports_target').on(table.workspaceId, table.targetType, table.targetId),
  check('chk_content_reports_status', sql`${table.status} IN ('open','reviewing','resolved','dismissed')`),
  check('chk_content_reports_target_type', sql`${table.targetType} IN ('project','asset','text','user','generation','agent_run','workspace','other')`),
]);

/** Durable record of AI-generated content labeling (visible watermark + implicit metadata). */
export const aiContentLabels = pgTable('ai_content_labels', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  targetType: text('target_type').notNull(),
  targetId: text('target_id').notNull(),
  explicitVisible: boolean('explicit_visible').notNull().default(false),
  metadataFormats: jsonb('metadata_formats').$type<string[]>().notNull().default([]),
  label: jsonb('label').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_ai_content_labels_target').on(table.workspaceId, table.targetType, table.targetId),
  index('idx_ai_content_labels_ws_time').on(table.workspaceId, table.createdAt),
  check('chk_ai_content_labels_target_type', sql`${table.targetType} IN ('asset','export','generation')`),
]);

/** Data export / deletion requests (DSAR workflow; fulfilment is audited). */
export const privacyRequests = pgTable('privacy_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  status: text('status').notNull().default('pending'),
  note: text('note'),
  resolutionNote: text('resolution_note'),
  processedBy: uuid('processed_by').references(() => users.id, { onDelete: 'set null' }),
  processedAt: at('processed_at'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  index('idx_privacy_requests_ws_time').on(table.workspaceId, table.createdAt),
  index('idx_privacy_requests_user').on(table.workspaceId, table.userId, table.createdAt),
  check('chk_privacy_requests_type', sql`${table.type} IN ('export','delete')`),
  check('chk_privacy_requests_status', sql`${table.status} IN ('pending','processing','completed','rejected')`),
]);

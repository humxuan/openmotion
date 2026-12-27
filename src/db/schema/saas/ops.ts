import { sql } from 'drizzle-orm';
import {
  bigserial, boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from '../auth.ts';

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Operator audit trail (S6). Append-only; retention is enforced by AuditService pruning. */
export const auditLogs = pgTable('audit_logs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
  actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  ip: text('ip'),
  userAgent: text('user_agent'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_audit_logs_ws_time').on(table.workspaceId, table.createdAt),
  index('idx_audit_logs_action_time').on(table.action, table.createdAt),
]);

/**
 * Workspace suspension state, kept in a SaaS-owned table so upstream `workspaces`
 * schema/migrations stay untouched.
 */
export const workspaceStates = pgTable('workspace_states', {
  workspaceId: uuid('workspace_id').primaryKey().references(() => workspaces.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('active'),
  reason: text('reason'),
  suspendedBy: uuid('suspended_by').references(() => users.id, { onDelete: 'set null' }),
  suspendedAt: at('suspended_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  check('chk_workspace_states_status', sql`${table.status} IN ('active','suspended')`),
]);

/** Workspace invitations; only the SHA-256 token hash is stored. */
export const invitations = pgTable('invitations', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: text('role').notNull().default('editor'),
  tokenHash: text('token_hash').notNull().unique(),
  invitedBy: uuid('invited_by').notNull().references(() => users.id),
  expiresAt: at('expires_at').notNull(),
  acceptedAt: at('accepted_at'),
  acceptedBy: uuid('accepted_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_invitations_ws_email').on(table.workspaceId, table.email),
  check('chk_invitations_role', sql`${table.role} IN ('admin','editor','viewer')`),
]);

/** In-app notification center entries. */
export const notifications = pgTable('notifications', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  title: text('title').notNull(),
  body: text('body'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  readAt: at('read_at'),
  dedupeKey: text('dedupe_key'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_notifications_ws_user_time').on(table.workspaceId, table.userId, table.createdAt),
  index('idx_notifications_unread').on(table.workspaceId, table.userId, table.readAt),
  uniqueIndex('uq_notifications_dedupe').on(table.dedupeKey),
]);

/** Per-user notification channel preferences (non-transactional categories only). */
export const notificationPreferences = pgTable('notification_preferences', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  category: text('category').notNull(),
  emailEnabled: boolean('email_enabled').notNull().default(true),
  inAppEnabled: boolean('in_app_enabled').notNull().default(true),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_notification_prefs_user_category').on(table.workspaceId, table.userId, table.category),
]);

/** Transactional email outbox with exponential retry. Rendered content stays internal. */
export const mailOutbox = pgTable('mail_outbox', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  toEmail: text('to_email').notNull(),
  template: text('template').notNull(),
  locale: text('locale').notNull().default('zh-CN'),
  subject: text('subject').notNull(),
  html: text('html').notNull(),
  text: text('text').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  nextAttemptAt: at('next_attempt_at').notNull().defaultNow(),
  lockedAt: at('locked_at'),
  lastError: text('last_error'),
  messageId: text('message_id'),
  dedupeKey: text('dedupe_key'),
  sentAt: at('sent_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  index('idx_mail_outbox_due').on(table.status, table.nextAttemptAt),
  index('idx_mail_outbox_ws_time').on(table.workspaceId, table.createdAt),
  uniqueIndex('uq_mail_outbox_dedupe').on(table.dedupeKey),
  check('chk_mail_outbox_status', sql`${table.status} IN ('pending','sending','sent','failed')`),
]);

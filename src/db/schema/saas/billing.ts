import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, index, integer, jsonb, numeric, pgTable,
  text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from '../auth.ts';

const at = (name: string) => timestamp(name, { withTimezone: true });

/**
 * SaaS billing ledger (S4).
 *
 * Credits are stored as integer micro-credits (1 credit = 1,000,000 micro-credits).
 * Cash amounts are stored in minor currency units (CNY fen). The ledger is the
 * single source of truth for consumption; `billing_accounts` is the row-locked
 * balance cache used to serialize holds and settlements per workspace.
 */
export const plans = pgTable('plans', {
  id: uuid('id').defaultRandom().primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  priceCnyMinor: integer('price_cny_minor').notNull(),
  yearlyPriceCnyMinor: integer('yearly_price_cny_minor'),
  currency: text('currency').notNull().default('CNY'),
  period: text('period').notNull(),
  includedSeats: integer('included_seats').notNull().default(1),
  seatPriceCnyMinor: integer('seat_price_cny_minor').notNull().default(0),
  monthlyCredits: bigint('monthly_credits', { mode: 'number' }).notNull().default(0),
  trialDays: integer('trial_days').notNull().default(0),
  trialCredits: bigint('trial_credits', { mode: 'number' }).notNull().default(0),
  features: jsonb('features').$type<Record<string, unknown>>().notNull().default({}),
  refundPolicy: jsonb('refund_policy').$type<Record<string, unknown>>().notNull().default({}),
  active: boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  check('chk_plans_period', sql`${table.period} IN ('month','year')`),
]);

export const creditPacks = pgTable('credit_packs', {
  id: uuid('id').defaultRandom().primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  credits: bigint('credits', { mode: 'number' }).notNull(),
  bonusCredits: bigint('bonus_credits', { mode: 'number' }).notNull().default(0),
  priceCnyMinor: integer('price_cny_minor').notNull(),
  currency: text('currency').notNull().default('CNY'),
  validDays: integer('valid_days'),
  active: boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  check('chk_credit_packs_credits', sql`${table.credits} > 0`),
  check('chk_credit_packs_price', sql`${table.priceCnyMinor} > 0`),
]);

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  planId: uuid('plan_id').notNull().references(() => plans.id),
  status: text('status').notNull(),
  billingCycle: text('billing_cycle').notNull(),
  seats: integer('seats').notNull().default(1),
  currentPeriodStart: at('current_period_start').notNull(),
  currentPeriodEnd: at('current_period_end').notNull(),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  graceUntil: at('grace_until'),
  cancelReason: text('cancel_reason'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_subscriptions_active').on(table.workspaceId).where(sql`${table.status} IN ('trialing','active','past_due')`),
  check('chk_subscriptions_status', sql`${table.status} IN ('trialing','active','past_due','canceled','expired')`),
  check('chk_subscriptions_cycle', sql`${table.billingCycle} IN ('month','year')`),
  index('idx_subscriptions_workspace').on(table.workspaceId, table.createdAt),
]);

export const paymentOrders = pgTable('payment_orders', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  purpose: text('purpose').notNull(),
  provider: text('provider').notNull(),
  outTradeNo: text('out_trade_no').notNull().unique(),
  idempotencyKey: text('idempotency_key'),
  amountMinor: integer('amount_minor').notNull(),
  currency: text('currency').notNull().default('CNY'),
  subject: text('subject').notNull(),
  status: text('status').notNull().default('created'),
  providerTradeNo: text('provider_trade_no'),
  payScene: text('pay_scene'),
  payPayload: jsonb('pay_payload').$type<Record<string, unknown>>(),
  refundedMinor: integer('refunded_minor').notNull().default(0),
  riskFlag: boolean('risk_flag').notNull().default(false),
  riskReason: text('risk_reason'),
  expiresAt: at('expires_at').notNull(),
  paidAt: at('paid_at'),
  fulfillRef: text('fulfill_ref'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  index('idx_payment_orders_ws').on(table.workspaceId, table.createdAt),
  uniqueIndex('uq_payment_orders_ws_idempotency').on(table.workspaceId, table.idempotencyKey),
  check('chk_payment_orders_purpose', sql`${table.purpose} IN ('subscription','credits','seats','other')`),
  check('chk_payment_orders_provider', sql`${table.provider} IN ('wechat','alipay')`),
  check('chk_payment_orders_amount', sql`${table.amountMinor} > 0`),
  check('chk_payment_orders_refunded', sql`${table.refundedMinor} >= 0 AND ${table.refundedMinor} <= ${table.amountMinor}`),
  check('chk_payment_orders_status', sql`${table.status} IN ('created','pending_pay','paid','fulfilled','fulfill_failed','closed','refunding','refunded','partial_refunded')`),
]);

export const paymentOrderItems = pgTable('payment_order_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  orderId: uuid('order_id').notNull().references(() => paymentOrders.id, { onDelete: 'cascade' }),
  itemType: text('item_type').notNull(),
  planId: uuid('plan_id').references(() => plans.id),
  packId: uuid('pack_id').references(() => creditPacks.id),
  seats: integer('seats'),
  quantity: integer('quantity').notNull().default(1),
  amountMinor: integer('amount_minor').notNull(),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  fulfilledAt: at('fulfilled_at'),
  fulfillResult: jsonb('fulfill_result').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_payment_order_items_order').on(table.orderId),
  check('chk_payment_order_items_type', sql`${table.itemType} IN ('subscription','credits','seats')`),
  check('chk_payment_order_items_amount', sql`${table.amountMinor} >= 0`),
]);

export const paymentOrderEvents = pgTable('payment_order_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  provider: text('provider').notNull(),
  providerEventId: text('provider_event_id').notNull(),
  orderId: uuid('order_id').references(() => paymentOrders.id, { onDelete: 'set null' }),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  processedAt: at('processed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_payment_order_events_provider_event').on(table.provider, table.providerEventId),
  index('idx_payment_order_events_order').on(table.orderId),
]);

export const paymentRefunds = pgTable('payment_refunds', {
  id: uuid('id').defaultRandom().primaryKey(),
  orderId: uuid('order_id').notNull().references(() => paymentOrders.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull(),
  outRefundNo: text('out_refund_no').notNull().unique(),
  amountMinor: integer('amount_minor').notNull(),
  reason: text('reason'),
  status: text('status').notNull().default('pending'),
  providerRefundId: text('provider_refund_id'),
  failureReason: text('failure_reason'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  completedAt: at('completed_at'),
  initiatedBy: uuid('initiated_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  check('chk_payment_refunds_amount', sql`${table.amountMinor} > 0`),
  check('chk_payment_refunds_status', sql`${table.status} IN ('pending','processing','succeeded','failed')`),
  index('idx_payment_refunds_order').on(table.orderId),
  index('idx_payment_refunds_ws').on(table.workspaceId, table.createdAt),
]);

export const creditLots = pgTable('credit_lots', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  source: text('source').notNull(),
  amount: bigint('amount', { mode: 'number' }).notNull(),
  remaining: bigint('remaining', { mode: 'number' }).notNull(),
  expiresAt: at('expires_at'),
  expiryNotifiedAt: at('expiry_notified_at'),
  orderId: uuid('order_id').references(() => paymentOrders.id),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_credit_lots_ws_remaining').on(table.workspaceId, table.remaining, table.expiresAt),
  index('idx_credit_lots_expiry').on(table.expiresAt).where(sql`${table.remaining} > 0`),
  check('chk_credit_lots_source', sql`${table.source} IN ('plan_grant','purchase','bonus','refund_restore','admin_adjust','trial_grant')`),
  check('chk_credit_lots_amount', sql`${table.amount} > 0`),
  check('chk_credit_lots_remaining', sql`${table.remaining} >= 0`),
]);

export const creditLedger = pgTable('credit_ledger', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  lotId: uuid('lot_id').references(() => creditLots.id),
  delta: bigint('delta', { mode: 'number' }).notNull(),
  balanceAfter: bigint('balance_after', { mode: 'number' }).notNull(),
  entryType: text('entry_type').notNull(),
  refType: text('ref_type'),
  refId: uuid('ref_id'),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_credit_ledger_ws_time').on(table.workspaceId, table.createdAt),
  check('chk_credit_ledger_entry_type', sql`${table.entryType} IN ('grant','consume','refund','expire','adjust','hold','release','settle')`),
]);

export const billingAccounts = pgTable('billing_accounts', {
  workspaceId: uuid('workspace_id').primaryKey().references(() => workspaces.id, { onDelete: 'cascade' }),
  balance: bigint('balance', { mode: 'number' }).notNull().default(0),
  held: bigint('held', { mode: 'number' }).notNull().default(0),
  status: text('status').notNull().default('active'),
  spendCapMinor: bigint('spend_cap_minor', { mode: 'number' }),
  spendUsedMinor: bigint('spend_used_minor', { mode: 'number' }).notNull().default(0),
  spendPeriodStart: at('spend_period_start'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  check('chk_billing_accounts_status', sql`${table.status} IN ('active','grace','restricted','closed')`),
  check('chk_billing_accounts_balance', sql`${table.balance} >= 0`),
  check('chk_billing_accounts_held', sql`${table.held} >= 0`),
]);

export const usageEvents = pgTable('usage_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id'),
  agentRunId: uuid('agent_run_id'),
  jobId: uuid('job_id'),
  provider: text('provider').notNull(),
  model: text('model'),
  modality: text('modality').notNull(),
  metric: text('metric').notNull(),
  quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
  unit: text('unit').notNull(),
  unitPriceCredits: numeric('unit_price_credits', { precision: 20, scale: 6 }).notNull().default('0'),
  amountCredits: bigint('amount_credits', { mode: 'number' }).notNull(),
  providerCostMinor: numeric('provider_cost_minor', { precision: 20, scale: 6 }),
  status: text('status').notNull().default('reserved'),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_usage_events_ws_time').on(table.workspaceId, table.createdAt),
  index('idx_usage_events_job').on(table.jobId),
  check('chk_usage_events_status', sql`${table.status} IN ('reserved','settled','released')`),
]);

export const usageHolds = pgTable('usage_holds', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  refType: text('ref_type').notNull(),
  refId: uuid('ref_id').notNull(),
  amountCredits: bigint('amount_credits', { mode: 'number' }).notNull(),
  status: text('status').notNull().default('held'),
  expiresAt: at('expires_at').notNull(),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_usage_holds_ws_ref').on(table.workspaceId, table.refType, table.refId),
  index('idx_usage_holds_expiry').on(table.expiresAt).where(sql`${table.status} = 'held'`),
  check('chk_usage_holds_status', sql`${table.status} IN ('held','settled','released','expired')`),
  check('chk_usage_holds_amount', sql`${table.amountCredits} >= 0`),
]);

import { sql } from 'drizzle-orm';
import {
  boolean, check, date, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from '../auth.ts';
import { paymentOrders } from './billing.ts';

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Daily provider bill reconciliation differences (PAY-6). */
export const reconcileDiffs = pgTable('reconcile_diffs', {
  id: uuid('id').defaultRandom().primaryKey(),
  billDate: date('bill_date').notNull(),
  provider: text('provider').notNull(),
  diffType: text('diff_type').notNull(),
  outTradeNo: text('out_trade_no'),
  outRefundNo: text('out_refund_no'),
  providerTradeNo: text('provider_trade_no'),
  localAmountMinor: integer('local_amount_minor'),
  providerAmountMinor: integer('provider_amount_minor'),
  resolved: boolean('resolved').notNull().default(false),
  note: text('note'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_reconcile_diffs_date').on(table.billDate, table.provider),
  uniqueIndex('uq_reconcile_diffs_row').on(table.billDate, table.provider, table.diffType, table.outTradeNo, table.outRefundNo),
  check('chk_reconcile_diffs_type', sql`${table.diffType} IN ('missing_local','missing_remote','amount_mismatch','status_mismatch')`),
]);

/** Manual invoice requests (PAY-5): user submits title/tax number, operator fills in the result. */
export const invoiceRequests = pgTable('invoice_requests', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  orderId: uuid('order_id').references(() => paymentOrders.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  taxNo: text('tax_no').notNull(),
  email: text('email').notNull(),
  amountMinor: integer('amount_minor').notNull(),
  status: text('status').notNull().default('requested'),
  invoiceNo: text('invoice_no'),
  downloadUrl: text('download_url'),
  note: text('note'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  index('idx_invoice_requests_ws').on(table.workspaceId, table.createdAt),
  index('idx_invoice_requests_status').on(table.status),
  check('chk_invoice_requests_status', sql`${table.status} IN ('requested','processing','issued','rejected')`),
  check('chk_invoice_requests_amount', sql`${table.amountMinor} > 0`),
]);

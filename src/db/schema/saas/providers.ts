import { sql } from 'drizzle-orm';
import {
  boolean, check, index, integer, jsonb, numeric, pgTable, text,
  timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from '../auth.ts';

const at = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Provider credentials store encrypted secrets for the self-hosted model gateway.
 * `workspace_id IS NULL` rows are platform credentials managed by deployment admins;
 * workspace rows are tenant BYOK keys and take precedence for that workspace.
 */
export const providerCredentials = pgTable('provider_credentials', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').references(() => workspaces.id),
  provider: text('provider').notNull(),
  label: text('label'),
  baseUrl: text('base_url'),
  secretCiphertext: text('secret_ciphertext').notNull(),
  secretKeyVersion: integer('secret_key_version').notNull().default(1),
  keyHint: text('key_hint'),
  extra: jsonb('extra').$type<Record<string, unknown>>().notNull().default({}),
  enabled: boolean('enabled').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_provider_creds_ws_provider').on(table.workspaceId, table.provider),
  index('idx_provider_creds_provider').on(table.provider),
]);

/** Model catalog is the single source of truth for routing and display. */
export const modelCatalog = pgTable('model_catalog', {
  id: uuid('id').defaultRandom().primaryKey(),
  provider: text('provider').notNull(),
  modelId: text('model_id').notNull(),
  displayName: text('display_name').notNull(),
  modalities: text('modalities').array().$type<string[]>().notNull().default(sql`'{}'::text[]`),
  capabilities: jsonb('capabilities').$type<Record<string, unknown>>().notNull().default({}),
  enabled: boolean('enabled').notNull().default(true),
  isDefault: boolean('is_default').notNull().default(false),
  minPlan: text('min_plan'),
  inputPriceCredits: numeric('input_price_credits', { precision: 20, scale: 6 }).notNull().default('0'),
  outputPriceCredits: numeric('output_price_credits', { precision: 20, scale: 6 }).notNull().default('0'),
  unit: text('unit'),
  source: text('source').notNull().default('seed'),
  verified: boolean('verified').notNull().default(false),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_model_catalog_provider_model').on(table.provider, table.modelId),
  index('idx_model_catalog_enabled').on(table.enabled, table.provider),
  check('chk_model_catalog_source', sql`${table.source} IN ('seed','discovered','manual')`),
]);

/** Versioned pricing catalog (credits per unit) used by S4 billing settlement. */
export const pricingCatalog = pgTable('pricing_catalog', {
  id: uuid('id').defaultRandom().primaryKey(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  metric: text('metric').notNull(),
  unit: text('unit').notNull(),
  unitPriceCredits: numeric('unit_price_credits', { precision: 20, scale: 6 }).notNull(),
  providerCostMinor: numeric('provider_cost_minor', { precision: 20, scale: 6 }),
  enabled: boolean('enabled').notNull().default(true),
  effectiveFrom: at('effective_from').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_pricing_catalog_key').on(table.provider, table.model, table.metric, table.effectiveFrom),
]);

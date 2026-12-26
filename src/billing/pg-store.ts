import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, asc, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import {
  billingAccounts, creditLots, creditLedger, creditPacks, modelCatalog, plans, pricingCatalog,
  subscriptions, usageEvents, usageHolds,
} from '../db/schema/saas/index.ts';
import type { BillingAccountRow, BillingStore, BillingTx, CreditLotRow, UsageHoldRow } from './store.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;
type SaasTx = Parameters<Parameters<SaasDb['transaction']>[0]>[0];

function asDb<T>(value: T): SaasDb {
  return value as unknown as SaasDb;
}

function createPgTx(tx: SaasTx): BillingTx {
  return {
    async getAccount(workspaceId, options) {
      if (options?.create !== false) {
        await tx.insert(billingAccounts).values(asInsert(billingAccounts, { workspaceId })).onConflictDoNothing();
      }
      const query = tx.select().from(billingAccounts).where(eq(billingAccounts.workspaceId, workspaceId)).limit(1);
      const rows = options?.lock === false ? await query : await query.for('update');
      return rows[0] ?? null;
    },
    async updateAccount(workspaceId, patch) {
      const [row] = await tx
        .update(billingAccounts)
        .set(asUpdate(billingAccounts, { ...(patch as Record<string, unknown>), updatedAt: new Date() }))
        .where(eq(billingAccounts.workspaceId, workspaceId))
        .returning();
      if (!row) throw new Error(`Billing account missing for workspace ${workspaceId}`);
      return row;
    },
    async findLedgerByIdempotencyKey(key) {
      const [row] = await tx.select().from(creditLedger).where(eq(creditLedger.idempotencyKey, key)).limit(1);
      return row ?? null;
    },
    async insertLedger(values) {
      const [row] = await tx.insert(creditLedger).values(asInsert(creditLedger, values)).returning();
      return row;
    },
    async sumLedger(workspaceId) {
      const [row] = await tx
        .select({ total: sql<string>`coalesce(sum(${creditLedger.delta}), 0)` })
        .from(creditLedger)
        .where(eq(creditLedger.workspaceId, workspaceId));
      return Number(row?.total ?? 0);
    },
    async listLedger(workspaceId, options) {
      return tx
        .select()
        .from(creditLedger)
        .where(eq(creditLedger.workspaceId, workspaceId))
        .orderBy(desc(creditLedger.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
    async insertLot(values) {
      const [row] = await tx.insert(creditLots).values(asInsert(creditLots, values)).returning();
      return row;
    },
    async getLot(id) {
      const [row] = await tx.select().from(creditLots).where(eq(creditLots.id, id)).limit(1);
      return row ?? null;
    },
    async updateLot(id, patch) {
      const [row] = await tx.update(creditLots).set(asUpdate(creditLots, patch)).where(eq(creditLots.id, id)).returning();
      if (!row) throw new Error(`Credit lot not found: ${id}`);
      return row;
    },
    async listLots(workspaceId, options) {
      const base = tx.select().from(creditLots).where(eq(creditLots.workspaceId, workspaceId)).orderBy(desc(creditLots.createdAt));
      return options ? base.limit(options.limit).offset(options.offset) : base;
    },
    async listSpendableLots(workspaceId, at) {
      return tx
        .select()
        .from(creditLots)
        .where(and(
          eq(creditLots.workspaceId, workspaceId),
          gt(creditLots.remaining, 0),
          or(isNull(creditLots.expiresAt), gt(creditLots.expiresAt, at)),
        ))
        .orderBy(sql`${creditLots.expiresAt} ASC NULLS LAST`, asc(creditLots.createdAt));
    },
    async listExpiredLots(at) {
      return tx
        .select()
        .from(creditLots)
        .where(and(gt(creditLots.remaining, 0), lte(creditLots.expiresAt, at)));
    },
    async listExpiringLots(at, until) {
      return tx
        .select()
        .from(creditLots)
        .where(and(
          gt(creditLots.remaining, 0),
          isNull(creditLots.expiryNotifiedAt),
          lte(creditLots.expiresAt, until),
          gt(creditLots.expiresAt, at),
        ));
    },
    async insertHold(values) {
      const [row] = await tx.insert(usageHolds).values(asInsert(usageHolds, values)).returning();
      return row;
    },
    async getHold(id) {
      const [row] = await tx.select().from(usageHolds).where(eq(usageHolds.id, id)).limit(1);
      return row ?? null;
    },
    async findActiveHold(workspaceId, refType, refId) {
      const [row] = await tx
        .select()
        .from(usageHolds)
        .where(and(
          eq(usageHolds.workspaceId, workspaceId),
          eq(usageHolds.refType, refType),
          eq(usageHolds.refId, refId),
          eq(usageHolds.status, 'held'),
        ))
        .orderBy(desc(usageHolds.createdAt))
        .limit(1);
      return row ?? null;
    },
    async updateHold(id, patch) {
      const [row] = await tx.update(usageHolds).set(asUpdate(usageHolds, patch)).where(eq(usageHolds.id, id)).returning();
      if (!row) throw new Error(`Usage hold not found: ${id}`);
      return row;
    },
    async countActiveHolds(workspaceId) {
      const [row] = await tx
        .select({ count: sql<string>`count(*)` })
        .from(usageHolds)
        .where(and(eq(usageHolds.workspaceId, workspaceId), eq(usageHolds.status, 'held')));
      return Number(row?.count ?? 0);
    },
    async listExpiredHolds(at) {
      return tx
        .select()
        .from(usageHolds)
        .where(and(eq(usageHolds.status, 'held'), lte(usageHolds.expiresAt, at)));
    },
    async insertUsageEvent(values) {
      const [row] = await tx.insert(usageEvents).values(asInsert(usageEvents, values)).returning();
      return row;
    },
    async findUsageEventByIdempotencyKey(key) {
      const [row] = await tx.select().from(usageEvents).where(eq(usageEvents.idempotencyKey, key)).limit(1);
      return row ?? null;
    },
    async updateUsageEvent(id, patch) {
      const [row] = await tx.update(usageEvents).set(asUpdate(usageEvents, patch)).where(eq(usageEvents.id, id)).returning();
      if (!row) throw new Error(`Usage event not found: ${id}`);
      return row;
    },
    async listUsageEvents(workspaceId, options) {
      const filters = [eq(usageEvents.workspaceId, workspaceId)];
      if (options.modality) filters.push(eq(usageEvents.modality, options.modality));
      if (options.from) filters.push(gt(usageEvents.createdAt, options.from));
      if (options.to) filters.push(lte(usageEvents.createdAt, options.to));
      return tx
        .select()
        .from(usageEvents)
        .where(and(...filters))
        .orderBy(desc(usageEvents.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
    async listPlans(activeOnly) {
      const query = tx.select().from(plans);
      const filtered = activeOnly ? query.where(eq(plans.active, true)) : query;
      return filtered.orderBy(asc(plans.sortOrder), asc(plans.code));
    },
    async getPlanByCode(code) {
      const [row] = await tx.select().from(plans).where(eq(plans.code, code)).limit(1);
      return row ?? null;
    },
    async getPlanById(id) {
      const [row] = await tx.select().from(plans).where(eq(plans.id, id)).limit(1);
      return row ?? null;
    },
    async insertPlan(values) {
      const [row] = await tx.insert(plans).values(asInsert(plans, values)).returning();
      return row;
    },
    async updatePlan(id, patch) {
      const [row] = await tx.update(plans).set(asUpdate(plans, { ...(patch as Record<string, unknown>), updatedAt: new Date() })).where(eq(plans.id, id)).returning();
      if (!row) throw new Error(`Plan not found: ${id}`);
      return row;
    },
    async listCreditPacks(activeOnly) {
      const query = tx.select().from(creditPacks);
      const filtered = activeOnly ? query.where(eq(creditPacks.active, true)) : query;
      return filtered.orderBy(asc(creditPacks.sortOrder), asc(creditPacks.code));
    },
    async getCreditPackByCode(code) {
      const [row] = await tx.select().from(creditPacks).where(eq(creditPacks.code, code)).limit(1);
      return row ?? null;
    },
    async insertCreditPack(values) {
      const [row] = await tx.insert(creditPacks).values(asInsert(creditPacks, values)).returning();
      return row;
    },
    async updateCreditPack(id, patch) {
      const [row] = await tx.update(creditPacks).set(asUpdate(creditPacks, patch)).where(eq(creditPacks.id, id)).returning();
      if (!row) throw new Error(`Credit pack not found: ${id}`);
      return row;
    },
    async getActiveSubscription(workspaceId) {
      const [row] = await tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.workspaceId, workspaceId), sql`${subscriptions.status} IN ('trialing','active','past_due')`))
        .orderBy(desc(subscriptions.createdAt))
        .limit(1);
      return row ?? null;
    },
    async getLatestSubscription(workspaceId) {
      const [row] = await tx
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.workspaceId, workspaceId))
        .orderBy(desc(subscriptions.createdAt))
        .limit(1);
      return row ?? null;
    },
    async listTrialingEnding(at) {
      return tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.status, 'trialing'), lte(subscriptions.currentPeriodEnd, at)));
    },
    async insertSubscription(values) {
      const [row] = await tx.insert(subscriptions).values(asInsert(subscriptions, values)).returning();
      return row;
    },
    async updateSubscription(id, patch) {
      const [row] = await tx.update(subscriptions).set(asUpdate(subscriptions, { ...(patch as Record<string, unknown>), updatedAt: new Date() })).where(eq(subscriptions.id, id)).returning();
      if (!row) throw new Error(`Subscription not found: ${id}`);
      return row;
    },
    async findPricing(provider, model, metric, at = new Date()) {
      const [row] = await tx
        .select()
        .from(pricingCatalog)
        .where(and(
          eq(pricingCatalog.provider, provider),
          eq(pricingCatalog.model, model),
          eq(pricingCatalog.metric, metric),
          eq(pricingCatalog.enabled, true),
          lte(pricingCatalog.effectiveFrom, at),
        ))
        .orderBy(desc(pricingCatalog.effectiveFrom))
        .limit(1);
      return row ?? null;
    },
    async listPricing(provider, model) {
      const filters = [];
      if (provider) filters.push(eq(pricingCatalog.provider, provider));
      if (model) filters.push(eq(pricingCatalog.model, model));
      return filters.length > 0
        ? tx.select().from(pricingCatalog).where(and(...filters))
        : tx.select().from(pricingCatalog);
    },
    async insertPricing(values) {
      const [row] = await tx.insert(pricingCatalog).values(asInsert(pricingCatalog, values)).returning();
      return row;
    },
    async updatePricing(id, patch) {
      const [row] = await tx.update(pricingCatalog).set(asUpdate(pricingCatalog, patch)).where(eq(pricingCatalog.id, id)).returning();
      if (!row) throw new Error(`Pricing row not found: ${id}`);
      return row;
    },
    async findModelCatalog(provider, modelId) {
      const [row] = await tx
        .select({
          provider: modelCatalog.provider,
          modelId: modelCatalog.modelId,
          enabled: modelCatalog.enabled,
          minPlan: modelCatalog.minPlan,
        })
        .from(modelCatalog)
        .where(and(eq(modelCatalog.provider, provider), eq(modelCatalog.modelId, modelId)))
        .limit(1);
      return row ?? null;
    },
    async seedModelCatalog(rows) {
      if (rows.length === 0) return;
      await tx.insert(modelCatalog).values(rows.map(row => asInsert(modelCatalog, row))).onConflictDoNothing();
    },
    async seedPricingCatalog(rows) {
      if (rows.length === 0) return;
      await tx.insert(pricingCatalog).values(rows.map(row => asInsert(pricingCatalog, row))).onConflictDoNothing();
    },
    async listActiveModelCatalog() {
      return tx
        .select({
          provider: modelCatalog.provider,
          modelId: modelCatalog.modelId,
          displayName: modelCatalog.displayName,
          modalities: modelCatalog.modalities,
          capabilities: modelCatalog.capabilities,
          enabled: modelCatalog.enabled,
          isDefault: modelCatalog.isDefault,
          minPlan: modelCatalog.minPlan,
          inputPriceCredits: modelCatalog.inputPriceCredits,
          outputPriceCredits: modelCatalog.outputPriceCredits,
          unit: modelCatalog.unit,
        })
        .from(modelCatalog)
        .where(eq(modelCatalog.enabled, true));
    },
    async updateModelMinPlan(provider, modelId, minPlan) {
      await tx
        .update(modelCatalog)
        .set(asUpdate(modelCatalog, { minPlan, updatedAt: new Date() }))
        .where(and(eq(modelCatalog.provider, provider), eq(modelCatalog.modelId, modelId)));
    },
  };
}

/** PostgreSQL billing store backed by the SaaS migration journal tables. */
export class PostgresBillingStore implements BillingStore {
  readonly kind = 'postgres' as const;
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async transaction<T>(fn: (tx: BillingTx) => Promise<T>): Promise<T> {
    const saasDb = asDb(this.db);
    return saasDb.transaction(async (tx) => fn(createPgTx(tx as unknown as SaasTx)));
  }
}

export function createPostgresBillingStore(db: Database): PostgresBillingStore {
  return new PostgresBillingStore(db);
}

export type { BillingAccountRow, CreditLotRow, UsageHoldRow };

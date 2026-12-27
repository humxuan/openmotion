import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import {
  billingAccounts, creditLots, creditLedger, creditPacks, modelCatalog, paymentOrderEvents,
  paymentOrderItems, paymentOrders, paymentRefunds, plans, pricingCatalog, subscriptions,
  usageEvents, usageHolds,
} from '../db/schema/saas/index.ts';
import { invoiceRequests, reconcileDiffs } from '../db/schema/saas/payments.ts';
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
    async listRenewingSubscriptions(now, until) {
      return tx
        .select()
        .from(subscriptions)
        .where(and(
          eq(subscriptions.status, 'active'),
          eq(subscriptions.cancelAtPeriodEnd, false),
          gt(subscriptions.currentPeriodEnd, now),
          lte(subscriptions.currentPeriodEnd, until),
        ));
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
    async listLotsByOrder(orderId) {
      return tx.select().from(creditLots).where(eq(creditLots.orderId, orderId));
    },
    async insertOrder(values) {
      const [row] = await tx.insert(paymentOrders).values(asInsert(paymentOrders, values)).returning();
      return row;
    },
    async getOrder(id) {
      const [row] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, id)).limit(1);
      return row ?? null;
    },
    async getOrderByOutTradeNo(outTradeNo) {
      const [row] = await tx.select().from(paymentOrders).where(eq(paymentOrders.outTradeNo, outTradeNo)).limit(1);
      return row ?? null;
    },
    async findOrderByIdempotencyKey(workspaceId, key) {
      const [row] = await tx
        .select()
        .from(paymentOrders)
        .where(and(eq(paymentOrders.workspaceId, workspaceId), eq(paymentOrders.idempotencyKey, key)))
        .limit(1);
      return row ?? null;
    },
    async updateOrder(id, patch) {
      const [row] = await tx
        .update(paymentOrders)
        .set(asUpdate(paymentOrders, { ...(patch as Record<string, unknown>), updatedAt: new Date() }))
        .where(eq(paymentOrders.id, id))
        .returning();
      if (!row) throw new Error(`Payment order not found: ${id}`);
      return row;
    },
    async listOrders(workspaceId, options) {
      const filters = [eq(paymentOrders.workspaceId, workspaceId)];
      if (options.status) filters.push(eq(paymentOrders.status, options.status));
      return tx
        .select()
        .from(paymentOrders)
        .where(and(...filters))
        .orderBy(desc(paymentOrders.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
    async listOrdersByStatus(status) {
      return tx.select().from(paymentOrders).where(eq(paymentOrders.status, status));
    },
    async listOrdersForReconcile(provider, from, to) {
      return tx
        .select()
        .from(paymentOrders)
        .where(and(
          eq(paymentOrders.provider, provider),
          inArray(paymentOrders.status, ['paid', 'fulfilled', 'refunded', 'partial_refunded']),
          sql`coalesce(${paymentOrders.paidAt}, ${paymentOrders.createdAt}) >= ${from}`,
          sql`coalesce(${paymentOrders.paidAt}, ${paymentOrders.createdAt}) < ${to}`,
        ));
    },
    async insertOrderItem(values) {
      const [row] = await tx.insert(paymentOrderItems).values(asInsert(paymentOrderItems, values)).returning();
      return row;
    },
    async getOrderItem(id) {
      const [row] = await tx.select().from(paymentOrderItems).where(eq(paymentOrderItems.id, id)).limit(1);
      return row ?? null;
    },
    async listOrderItems(orderId) {
      return tx.select().from(paymentOrderItems).where(eq(paymentOrderItems.orderId, orderId)).orderBy(asc(paymentOrderItems.createdAt));
    },
    async updateOrderItem(id, patch) {
      const [row] = await tx
        .update(paymentOrderItems)
        .set(asUpdate(paymentOrderItems, patch))
        .where(eq(paymentOrderItems.id, id))
        .returning();
      if (!row) throw new Error(`Payment order item not found: ${id}`);
      return row;
    },
    async insertOrderEvent(values) {
      const [inserted] = await tx
        .insert(paymentOrderEvents)
        .values(asInsert(paymentOrderEvents, values))
        .onConflictDoNothing()
        .returning();
      if (inserted) return { inserted: true, row: inserted };
      const [existing] = await tx
        .select()
        .from(paymentOrderEvents)
        .where(and(
          eq(paymentOrderEvents.provider, values.provider),
          eq(paymentOrderEvents.providerEventId, values.providerEventId),
        ))
        .limit(1);
      if (!existing) throw new Error('Payment event insert conflicted without an existing row');
      return { inserted: false, row: existing };
    },
    async getOrderEvent(provider, providerEventId) {
      const [row] = await tx
        .select()
        .from(paymentOrderEvents)
        .where(and(eq(paymentOrderEvents.provider, provider), eq(paymentOrderEvents.providerEventId, providerEventId)))
        .limit(1);
      return row ?? null;
    },
    async markOrderEventProcessed(id, at) {
      await tx.update(paymentOrderEvents).set(asUpdate(paymentOrderEvents, { processedAt: at })).where(eq(paymentOrderEvents.id, id));
    },
    async insertRefund(values) {
      const [row] = await tx.insert(paymentRefunds).values(asInsert(paymentRefunds, values)).returning();
      return row;
    },
    async getRefund(id) {
      const [row] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.id, id)).limit(1);
      return row ?? null;
    },
    async getRefundByOutRefundNo(outRefundNo) {
      const [row] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.outRefundNo, outRefundNo)).limit(1);
      return row ?? null;
    },
    async updateRefund(id, patch) {
      const [row] = await tx
        .update(paymentRefunds)
        .set(asUpdate(paymentRefunds, { ...(patch as Record<string, unknown>), updatedAt: new Date() }))
        .where(eq(paymentRefunds.id, id))
        .returning();
      if (!row) throw new Error(`Payment refund not found: ${id}`);
      return row;
    },
    async listRefundsByOrder(orderId) {
      return tx.select().from(paymentRefunds).where(eq(paymentRefunds.orderId, orderId)).orderBy(asc(paymentRefunds.createdAt));
    },
    async listRefundsByStatus(status) {
      return tx.select().from(paymentRefunds).where(eq(paymentRefunds.status, status));
    },
    async listRefundsForReconcile(provider, from, to) {
      const rows = await tx
        .select({ refund: paymentRefunds })
        .from(paymentRefunds)
        .innerJoin(paymentOrders, eq(paymentRefunds.orderId, paymentOrders.id))
        .where(and(
          eq(paymentOrders.provider, provider),
          sql`coalesce(${paymentRefunds.completedAt}, ${paymentRefunds.updatedAt}, ${paymentRefunds.createdAt}) >= ${from}`,
          sql`coalesce(${paymentRefunds.completedAt}, ${paymentRefunds.updatedAt}, ${paymentRefunds.createdAt}) < ${to}`,
        ));
      return rows.map(row => row.refund);
    },
    async listRefunds(workspaceId, options) {
      return tx
        .select()
        .from(paymentRefunds)
        .where(eq(paymentRefunds.workspaceId, workspaceId))
        .orderBy(desc(paymentRefunds.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
    async insertReconcileDiff(values) {
      const [row] = await tx.insert(reconcileDiffs).values(asInsert(reconcileDiffs, values)).returning();
      return row;
    },
    async listReconcileDiffs(filter = {}) {
      const filters = [];
      if (filter.billDate) filters.push(eq(reconcileDiffs.billDate, filter.billDate));
      if (filter.provider) filters.push(eq(reconcileDiffs.provider, filter.provider));
      const base = filters.length > 0
        ? tx.select().from(reconcileDiffs).where(and(...filters))
        : tx.select().from(reconcileDiffs);
      const limit = filter.limit ?? 200;
      const offset = filter.offset ?? 0;
      return base.orderBy(desc(reconcileDiffs.createdAt)).limit(limit).offset(offset);
    },
    async insertInvoiceRequest(values) {
      const [row] = await tx.insert(invoiceRequests).values(asInsert(invoiceRequests, values)).returning();
      return row;
    },
    async getInvoiceRequest(id) {
      const [row] = await tx.select().from(invoiceRequests).where(eq(invoiceRequests.id, id)).limit(1);
      return row ?? null;
    },
    async listInvoiceRequests(workspaceId, options = { limit: 50, offset: 0 }) {
      return tx
        .select()
        .from(invoiceRequests)
        .where(eq(invoiceRequests.workspaceId, workspaceId))
        .orderBy(desc(invoiceRequests.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
    async updateInvoiceRequest(id, patch) {
      const [row] = await tx
        .update(invoiceRequests)
        .set(asUpdate(invoiceRequests, { ...(patch as Record<string, unknown>), updatedAt: new Date() }))
        .where(eq(invoiceRequests.id, id))
        .returning();
      if (!row) throw new Error(`Invoice request not found: ${id}`);
      return row;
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

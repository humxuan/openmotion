import type { Database } from '../db/client.ts';
import {
  billingAccounts, creditLots, creditLedger, creditPacks, plans,
  paymentOrderEvents, paymentOrderItems, paymentOrders, paymentRefunds,
  subscriptions, usageEvents, usageHolds,
} from '../db/schema/saas/billing.ts';
import { invoiceRequests, reconcileDiffs } from '../db/schema/saas/payments.ts';
import type { modelCatalog, pricingCatalog } from '../db/schema/saas/providers.ts';

export type PlanRow = typeof plans.$inferSelect;
/**
 * Drizzle's `$inferInsert` collapses optional columns under `strictNullChecks: false`
 * (the backend tsconfig). Define explicit partial shapes instead so new code keeps
 * full column typing on both strict and non-strict builds.
 */
export type NewPlan = Partial<PlanRow> & Pick<PlanRow, 'code' | 'name' | 'priceCnyMinor' | 'period'>;
export type CreditPackRow = typeof creditPacks.$inferSelect;
export type NewCreditPack = Partial<CreditPackRow> & Pick<CreditPackRow, 'code' | 'name' | 'credits' | 'priceCnyMinor'>;
export type SubscriptionRow = typeof subscriptions.$inferSelect;
export type NewSubscription = Partial<SubscriptionRow> & Pick<SubscriptionRow,
  'workspaceId' | 'planId' | 'status' | 'billingCycle' | 'currentPeriodStart' | 'currentPeriodEnd'>;
export type CreditLotRow = typeof creditLots.$inferSelect;
export type NewCreditLot = Partial<CreditLotRow> & Pick<CreditLotRow, 'workspaceId' | 'source' | 'amount'>;
export type CreditLedgerRow = typeof creditLedger.$inferSelect;
export type NewCreditLedger = Partial<CreditLedgerRow> & Pick<CreditLedgerRow,
  'workspaceId' | 'delta' | 'balanceAfter' | 'entryType' | 'idempotencyKey'>;
export type BillingAccountRow = typeof billingAccounts.$inferSelect;
export type UsageEventRow = typeof usageEvents.$inferSelect;
export type NewUsageEvent = Partial<UsageEventRow> & Pick<UsageEventRow,
  'workspaceId' | 'provider' | 'modality' | 'metric' | 'quantity' | 'unit' | 'amountCredits' | 'idempotencyKey'>;
export type UsageHoldRow = typeof usageHolds.$inferSelect;
export type NewUsageHold = Partial<UsageHoldRow> & Pick<UsageHoldRow,
  'workspaceId' | 'refType' | 'refId' | 'amountCredits' | 'expiresAt'>;
export type PricingRow = typeof pricingCatalog.$inferSelect;
export type NewPricingRow = Partial<PricingRow> & Pick<PricingRow, 'provider' | 'model' | 'metric' | 'unit' | 'unitPriceCredits'>;
export type ModelCatalogRow = typeof modelCatalog.$inferSelect;

export type PaymentOrderRow = typeof paymentOrders.$inferSelect;
export type NewPaymentOrder = Partial<PaymentOrderRow> & Pick<PaymentOrderRow,
  'workspaceId' | 'userId' | 'purpose' | 'provider' | 'outTradeNo' | 'amountMinor' | 'subject' | 'expiresAt'>;
export type PaymentOrderItemRow = typeof paymentOrderItems.$inferSelect;
export type NewPaymentOrderItem = Partial<PaymentOrderItemRow> & Pick<PaymentOrderItemRow,
  'orderId' | 'itemType' | 'amountMinor'>;
export type PaymentOrderEventRow = typeof paymentOrderEvents.$inferSelect;
export type NewPaymentOrderEvent = Partial<PaymentOrderEventRow> & Pick<PaymentOrderEventRow,
  'provider' | 'providerEventId' | 'eventType'>;
export type PaymentRefundRow = typeof paymentRefunds.$inferSelect;
export type NewPaymentRefund = Partial<PaymentRefundRow> & Pick<PaymentRefundRow,
  'orderId' | 'workspaceId' | 'outRefundNo' | 'amountMinor'>;
export type ReconcileDiffRow = typeof reconcileDiffs.$inferSelect;
export type NewReconcileDiff = Partial<ReconcileDiffRow> & Pick<ReconcileDiffRow,
  'billDate' | 'provider' | 'diffType'>;
export type InvoiceRequestRow = typeof invoiceRequests.$inferSelect;
export type NewInvoiceRequest = Partial<InvoiceRequestRow> & Pick<InvoiceRequestRow,
  'workspaceId' | 'userId' | 'title' | 'taxNo' | 'email' | 'amountMinor'>;

export interface OrderListOptions {
  limit: number;
  offset: number;
  status?: string;
}

export interface RefundListOptions {
  limit: number;
  offset: number;
}

export interface ReconcileDiffFilter {
  billDate?: string;
  provider?: string;
  limit?: number;
  offset?: number;
}

export interface LedgerListOptions {
  limit: number;
  offset: number;
}

export interface UsageListOptions {
  limit: number;
  offset: number;
  modality?: string;
  from?: Date;
  to?: Date;
}

/**
 * Transactional persistence boundary for billing. PostgreSQL implements this with
 * row locks (`SELECT ... FOR UPDATE`) inside a single transaction; the in-memory
 * implementation serializes transactions and snapshots state for rollback so the
 * same ledger invariants are exercised deterministically in unit tests.
 */
export interface BillingTx {
  getAccount(workspaceId: string, options?: { create?: boolean; lock?: boolean }): Promise<BillingAccountRow | null>;
  updateAccount(workspaceId: string, patch: Partial<Pick<BillingAccountRow,
    'balance' | 'held' | 'status' | 'spendCapMinor' | 'spendUsedMinor' | 'spendPeriodStart'>>): Promise<BillingAccountRow>;
  findLedgerByIdempotencyKey(key: string): Promise<CreditLedgerRow | null>;
  insertLedger(values: NewCreditLedger): Promise<CreditLedgerRow>;
  sumLedger(workspaceId: string): Promise<number>;
  listLedger(workspaceId: string, options: LedgerListOptions): Promise<CreditLedgerRow[]>;
  insertLot(values: NewCreditLot): Promise<CreditLotRow>;
  getLot(id: string): Promise<CreditLotRow | null>;
  updateLot(id: string, patch: Partial<Pick<CreditLotRow, 'remaining' | 'expiryNotifiedAt'>>): Promise<CreditLotRow>;
  listLots(workspaceId: string, options?: LedgerListOptions): Promise<CreditLotRow[]>;
  listSpendableLots(workspaceId: string, now: Date): Promise<CreditLotRow[]>;
  listExpiredLots(now: Date): Promise<CreditLotRow[]>;
  listExpiringLots(now: Date, until: Date): Promise<CreditLotRow[]>;
  insertHold(values: NewUsageHold): Promise<UsageHoldRow>;
  getHold(id: string): Promise<UsageHoldRow | null>;
  findActiveHold(workspaceId: string, refType: string, refId: string): Promise<UsageHoldRow | null>;
  updateHold(id: string, patch: Partial<Pick<UsageHoldRow, 'status' | 'amountCredits' | 'expiresAt'>>): Promise<UsageHoldRow>;
  countActiveHolds(workspaceId: string): Promise<number>;
  listExpiredHolds(now: Date): Promise<UsageHoldRow[]>;
  insertUsageEvent(values: NewUsageEvent): Promise<UsageEventRow>;
  findUsageEventByIdempotencyKey(key: string): Promise<UsageEventRow | null>;
  updateUsageEvent(id: string, patch: Partial<Pick<UsageEventRow, 'status' | 'amountCredits' | 'providerCostMinor'>>): Promise<UsageEventRow>;
  listUsageEvents(workspaceId: string, options: UsageListOptions): Promise<UsageEventRow[]>;
  listPlans(activeOnly: boolean): Promise<PlanRow[]>;
  getPlanByCode(code: string): Promise<PlanRow | null>;
  getPlanById(id: string): Promise<PlanRow | null>;
  insertPlan(values: NewPlan): Promise<PlanRow>;
  updatePlan(id: string, patch: Partial<Pick<PlanRow, 'active' | 'features' | 'priceCnyMinor' | 'yearlyPriceCnyMinor' | 'monthlyCredits' | 'trialDays' | 'trialCredits' | 'includedSeats' | 'seatPriceCnyMinor' | 'refundPolicy' | 'name' | 'description' | 'sortOrder'>>): Promise<PlanRow>;
  listCreditPacks(activeOnly: boolean): Promise<CreditPackRow[]>;
  getCreditPackByCode(code: string): Promise<CreditPackRow | null>;
  insertCreditPack(values: NewCreditPack): Promise<CreditPackRow>;
  updateCreditPack(id: string, patch: Partial<Pick<CreditPackRow, 'active' | 'credits' | 'bonusCredits' | 'priceCnyMinor' | 'validDays' | 'name' | 'sortOrder'>>): Promise<CreditPackRow>;
  getActiveSubscription(workspaceId: string): Promise<SubscriptionRow | null>;
  getLatestSubscription(workspaceId: string): Promise<SubscriptionRow | null>;
  listTrialingEnding(at: Date): Promise<SubscriptionRow[]>;
  listRenewingSubscriptions(now: Date, until: Date): Promise<SubscriptionRow[]>;
  insertSubscription(values: NewSubscription): Promise<SubscriptionRow>;
  updateSubscription(id: string, patch: Partial<Pick<SubscriptionRow,
    'planId' | 'status' | 'billingCycle' | 'seats' | 'currentPeriodStart' | 'currentPeriodEnd'
    | 'cancelAtPeriodEnd' | 'graceUntil' | 'cancelReason'>>): Promise<SubscriptionRow>;
  findPricing(provider: string, model: string, metric: string, at?: Date): Promise<PricingRow | null>;
  listPricing(provider?: string, model?: string): Promise<PricingRow[]>;
  insertPricing(values: NewPricingRow): Promise<PricingRow>;
  updatePricing(id: string, patch: Partial<Pick<PricingRow, 'unitPriceCredits' | 'providerCostMinor' | 'enabled'>>): Promise<PricingRow>;
  findModelCatalog(provider: string, modelId: string): Promise<Pick<ModelCatalogRow, 'provider' | 'modelId' | 'enabled' | 'minPlan'> | null>;
  seedModelCatalog(rows: Array<Partial<ModelCatalogRow> & Pick<ModelCatalogRow, 'provider' | 'modelId' | 'displayName'>>): Promise<void>;
  seedPricingCatalog(rows: NewPricingRow[]): Promise<void>;
  listActiveModelCatalog(): Promise<Array<Pick<ModelCatalogRow, 'provider' | 'modelId' | 'displayName' | 'modalities' | 'capabilities' | 'enabled' | 'isDefault' | 'minPlan' | 'inputPriceCredits' | 'outputPriceCredits' | 'unit'>>>;
  updateModelMinPlan(provider: string, modelId: string, minPlan: string | null): Promise<void>;
  listLotsByOrder(orderId: string): Promise<CreditLotRow[]>;

  // Payment orders, events, refunds, reconciliation and invoices (S5).
  insertOrder(values: NewPaymentOrder): Promise<PaymentOrderRow>;
  getOrder(id: string): Promise<PaymentOrderRow | null>;
  getOrderByOutTradeNo(outTradeNo: string): Promise<PaymentOrderRow | null>;
  findOrderByIdempotencyKey(workspaceId: string, key: string): Promise<PaymentOrderRow | null>;
  updateOrder(id: string, patch: Partial<Pick<PaymentOrderRow,
    'status' | 'providerTradeNo' | 'payScene' | 'payPayload' | 'paidAt' | 'fulfillRef'
    | 'metadata' | 'refundedMinor' | 'riskFlag' | 'riskReason'>>): Promise<PaymentOrderRow>;
  listOrders(workspaceId: string, options: OrderListOptions): Promise<PaymentOrderRow[]>;
  listOrdersByStatus(status: string): Promise<PaymentOrderRow[]>;
  listOrdersForReconcile(provider: string, from: Date, to: Date): Promise<PaymentOrderRow[]>;
  insertOrderItem(values: NewPaymentOrderItem): Promise<PaymentOrderItemRow>;
  getOrderItem(id: string): Promise<PaymentOrderItemRow | null>;
  listOrderItems(orderId: string): Promise<PaymentOrderItemRow[]>;
  updateOrderItem(id: string, patch: Partial<Pick<PaymentOrderItemRow, 'fulfilledAt' | 'fulfillResult' | 'metadata'>>): Promise<PaymentOrderItemRow>;
  insertOrderEvent(values: NewPaymentOrderEvent): Promise<{ inserted: boolean; row: PaymentOrderEventRow }>;
  getOrderEvent(provider: string, providerEventId: string): Promise<PaymentOrderEventRow | null>;
  markOrderEventProcessed(id: string, at: Date): Promise<void>;
  insertRefund(values: NewPaymentRefund): Promise<PaymentRefundRow>;
  getRefund(id: string): Promise<PaymentRefundRow | null>;
  getRefundByOutRefundNo(outRefundNo: string): Promise<PaymentRefundRow | null>;
  updateRefund(id: string, patch: Partial<Pick<PaymentRefundRow,
    'status' | 'providerRefundId' | 'failureReason' | 'metadata' | 'completedAt'>>): Promise<PaymentRefundRow>;
  listRefundsByOrder(orderId: string): Promise<PaymentRefundRow[]>;
  listRefundsByStatus(status: string): Promise<PaymentRefundRow[]>;
  listRefundsForReconcile(provider: string, from: Date, to: Date): Promise<PaymentRefundRow[]>;
  listRefunds(workspaceId: string, options: RefundListOptions): Promise<PaymentRefundRow[]>;
  insertReconcileDiff(values: NewReconcileDiff): Promise<ReconcileDiffRow>;
  listReconcileDiffs(filter?: ReconcileDiffFilter): Promise<ReconcileDiffRow[]>;
  insertInvoiceRequest(values: NewInvoiceRequest): Promise<InvoiceRequestRow>;
  getInvoiceRequest(id: string): Promise<InvoiceRequestRow | null>;
  listInvoiceRequests(workspaceId: string, options?: RefundListOptions): Promise<InvoiceRequestRow[]>;
  updateInvoiceRequest(id: string, patch: Partial<Pick<InvoiceRequestRow,
    'status' | 'invoiceNo' | 'downloadUrl' | 'note'>>): Promise<InvoiceRequestRow>;
}

export interface BillingStore {
  transaction<T>(fn: (tx: BillingTx) => Promise<T>): Promise<T>;
  readonly kind: 'memory' | 'postgres';
}

export type BillingDb = Database;

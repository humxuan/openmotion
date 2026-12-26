import { BillingError } from './errors.ts';
import type { BillingStore, PaymentOrderRow, PaymentRefundRow } from './store.ts';
import type { PaymentProviderRegistry } from './payments/registry.ts';
import type { ProviderBillRow } from './payments/types.ts';

const SESSION_WINDOW_MS = 24 * 60 * 60_000;

export interface PaymentReconcileLogger {
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface PaymentReconcileDeps {
  readonly store: BillingStore;
  readonly providers: PaymentProviderRegistry;
  readonly logger?: PaymentReconcileLogger;
}

export interface ReconcileResult {
  billDate: string;
  providers: Array<{ provider: string; bills: number; diffs: number; error?: string }>;
  diffsCreated: number;
  riskOrders: number;
}

function safeReconcileError(error: unknown): string {
  if (error instanceof BillingError) return error.message.slice(0, 300);
  if (error instanceof Error) return error.message.replace(/\s+/g, ' ').slice(0, 200);
  return 'Unknown payment error';
}

/** Daily payment bill reconciliation against local orders and refunds (PAY-6). */
export async function runPaymentReconcile(
  deps: PaymentReconcileDeps,
  input: { billDate: string; provider?: string },
): Promise<ReconcileResult> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.billDate)) {
      throw new BillingError('invalid_billing_argument', 'billDate must be formatted as YYYY-MM-DD.');
    }
    const start = new Date(`${input.billDate}T00:00:00.000Z`);
    const end = new Date(start.getTime() + SESSION_WINDOW_MS);
    const providers = deps.providers.list().filter(provider =>
      (!input.provider || provider.id === input.provider) && typeof provider.fetchBill === 'function');
    if (input.provider && providers.length === 0) {
      throw new BillingError('payment_provider_error', `Payment provider '${input.provider}' is not configured for reconciliation.`, 503);
    }
    const result: ReconcileResult = { billDate: input.billDate, providers: [], diffsCreated: 0, riskOrders: 0 };
    for (const provider of providers) {
      let bills: ProviderBillRow[];
      try {
        bills = await provider.fetchBill!(input.billDate);
      } catch (error) {
        result.providers.push({ provider: provider.id, bills: 0, diffs: 0, error: safeReconcileError(error) });
        deps.logger?.warn?.('Reconciliation bill fetch failed', { provider: provider.id, billDate: input.billDate, reason: safeReconcileError(error) });
        continue;
      }
      const localOrders = await deps.store.transaction(tx => tx.listOrdersForReconcile(provider.id, start, end));
      const localByTradeNo = new Map(localOrders.map(order => [order.outTradeNo, order]));
      const ordersById = new Map(localOrders.map(order => [order.id, order]));
      const localReconcileRefunds = await deps.store.transaction(tx => tx.listRefundsForReconcile(provider.id, start, end));
      const localRefundsByNo = new Map<string, { refund: PaymentRefundRow; order: PaymentOrderRow }>();
      for (const refund of localReconcileRefunds) {
        let order = ordersById.get(refund.orderId);
        if (!order) {
          order = (await deps.store.transaction(tx => tx.getOrder(refund.orderId))) ?? undefined;
          if (order) ordersById.set(order.id, order);
        }
        if (order) localRefundsByNo.set(refund.outRefundNo, { refund, order });
      }
      const existing = await deps.store.transaction(tx => tx.listReconcileDiffs({ billDate: input.billDate, provider: provider.id }));
      const existingKeys = new Set(existing.map(diff =>
        `${diff.diffType}:${diff.outTradeNo ?? ''}:${diff.outRefundNo ?? ''}`));
      const pendingDiffs: Array<{
        diffType: 'missing_local' | 'missing_remote' | 'amount_mismatch' | 'status_mismatch';
        outTradeNo?: string | null;
        outRefundNo?: string | null;
        providerTradeNo?: string | null;
        localAmountMinor?: number | null;
        providerAmountMinor?: number | null;
        note?: string;
      }> = [];
      const seenPaymentTrades = new Set<string>();
      const seenRefunds = new Set<string>();
      for (const bill of bills) {
        if (bill.type === 'payment' && bill.outTradeNo) {
          seenPaymentTrades.add(bill.outTradeNo);
          const local = localByTradeNo.get(bill.outTradeNo);
          if (!local) {
            pendingDiffs.push({
              diffType: 'missing_local',
              outTradeNo: bill.outTradeNo,
              providerTradeNo: bill.providerTradeNo ?? null,
              providerAmountMinor: bill.amountMinor,
              note: `Provider collected payment but no local order exists (${bill.status}).`,
            });
          } else if (local.amountMinor !== bill.amountMinor) {
            pendingDiffs.push({
              diffType: 'amount_mismatch',
              outTradeNo: bill.outTradeNo,
              providerTradeNo: bill.providerTradeNo ?? local.providerTradeNo ?? null,
              localAmountMinor: local.amountMinor,
              providerAmountMinor: bill.amountMinor,
              note: 'Provider payment amount differs from the local order amount.',
            });
          }
        } else if (bill.type === 'refund' && bill.outRefundNo) {
          seenRefunds.add(bill.outRefundNo);
          let local = localRefundsByNo.get(bill.outRefundNo);
          if (!local) {
            const found = await deps.store.transaction(tx => tx.getRefundByOutRefundNo(bill.outRefundNo!));
            if (found) {
              let order = ordersById.get(found.orderId);
              if (!order) {
                order = (await deps.store.transaction(tx => tx.getOrder(found.orderId))) ?? undefined;
                if (order) ordersById.set(order.id, order);
              }
              if (order) {
                local = { refund: found, order };
                localRefundsByNo.set(found.outRefundNo, local);
              }
            }
          }
          if (!local) {
            pendingDiffs.push({
              diffType: 'missing_local',
              outTradeNo: bill.outTradeNo ?? null,
              outRefundNo: bill.outRefundNo,
              providerAmountMinor: bill.amountMinor,
              note: 'Provider refund has no local refund record.',
            });
          } else if (local.refund.amountMinor !== bill.amountMinor) {
            pendingDiffs.push({
              diffType: 'amount_mismatch',
              outTradeNo: local.order.outTradeNo,
              outRefundNo: bill.outRefundNo,
              localAmountMinor: local.refund.amountMinor,
              providerAmountMinor: bill.amountMinor,
              note: 'Provider refund amount differs from the local refund amount.',
            });
          } else if (local.refund.status !== 'succeeded') {
            pendingDiffs.push({
              diffType: 'status_mismatch',
              outTradeNo: local.order.outTradeNo,
              outRefundNo: bill.outRefundNo,
              localAmountMinor: local.refund.amountMinor,
              providerAmountMinor: bill.amountMinor,
              note: `Local refund status is '${local.refund.status}' but provider reports success.`,
            });
          }
        }
      }
      for (const local of localOrders) {
        if (!seenPaymentTrades.has(local.outTradeNo)) {
          pendingDiffs.push({
            diffType: 'missing_remote',
            outTradeNo: local.outTradeNo,
            providerTradeNo: local.providerTradeNo,
            localAmountMinor: local.amountMinor,
            note: 'Local order has no matching provider bill record; flagged as risk.',
          });
        }
      }
      for (const refund of localReconcileRefunds) {
        const local = localRefundsByNo.get(refund.outRefundNo);
        if (local && local.refund.status === 'succeeded' && !seenRefunds.has(refund.outRefundNo)) {
          pendingDiffs.push({
            diffType: 'missing_remote',
            outTradeNo: local.order.outTradeNo,
            outRefundNo: refund.outRefundNo,
            localAmountMinor: local.refund.amountMinor,
            note: 'Local refund has no matching provider bill record.',
          });
        }
      }
      let providerDiffCount = 0;
      for (const diff of pendingDiffs) {
        const key = `${diff.diffType}:${diff.outTradeNo ?? ''}:${diff.outRefundNo ?? ''}`;
        if (existingKeys.has(key)) continue;
        await deps.store.transaction(tx => tx.insertReconcileDiff({
          billDate: input.billDate,
          provider: provider.id,
          diffType: diff.diffType,
          outTradeNo: diff.outTradeNo ?? null,
          outRefundNo: diff.outRefundNo ?? null,
          providerTradeNo: diff.providerTradeNo ?? null,
          localAmountMinor: diff.localAmountMinor ?? null,
          providerAmountMinor: diff.providerAmountMinor ?? null,
          note: diff.note ?? null,
        }));
        existingKeys.add(key);
        providerDiffCount += 1;
        result.diffsCreated += 1;
        deps.logger?.warn?.('Reconciliation difference detected', { provider: provider.id, billDate: input.billDate, diffType: diff.diffType, outTradeNo: diff.outTradeNo ?? null });
        if (diff.diffType === 'missing_remote' && diff.outTradeNo) {
          const order = localByTradeNo.get(diff.outTradeNo);
          if (order && !order.riskFlag) {
            await deps.store.transaction(tx => tx.updateOrder(order.id, {
              riskFlag: true,
              riskReason: 'missing_remote',
            }));
            result.riskOrders += 1;
          }
        }
      }
      result.providers.push({ provider: provider.id, bills: bills.length, diffs: providerDiffCount });
    }
    return result;
}

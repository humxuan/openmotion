import { createHash, randomBytes } from 'node:crypto';
import { BillingError, isBillingError } from '../errors.ts';
import type { PaymentNotificationPort } from '../notifier.ts';
import { runPaymentReconcile, type ReconcileResult } from '../reconcile.ts';
import { computeProrationMinor, type BillingService } from '../service.ts';
import type {
  BillingTx, InvoiceRequestRow, PaymentOrderItemRow, PaymentOrderRow, PaymentRefundRow, PlanRow,
  SubscriptionRow,
} from '../store.ts';
import type { PaymentProviderRegistry } from './registry.ts';
import { planRank } from '../units.ts';
import {
  type CreatePaymentInput, type NotifyAck, type PaymentClientMeta, type PaymentNotifyEvent,
  type PaymentProvider, type PaymentScene, type ProviderBillRow, type RefundResult,
} from './types.ts';
import type { PaymentOrderPurpose } from './types.ts';

export interface PaymentLogger {
  info?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface PaymentsServiceOptions {
  billing: BillingService;
  providers: PaymentProviderRegistry;
  now?: () => Date;
  orderTtlMinutes?: number;
  logger?: PaymentLogger;
  /** Optional notification hook (payment/refund emails and in-app notices). */
  notifications?: PaymentNotificationPort;
}

export interface CheckoutResult {
  order: PaymentOrderRow | null;
  items: PaymentOrderItemRow[];
  pay: Record<string, unknown> | null;
  trialGranted: boolean;
  subscription: SubscriptionRow | null;
  requiresPayment: boolean;
}

export interface PaymentMaintenanceResult {
  closedOrders: number;
  polledOrders: number;
  fulfilledOrders: number;
  failedFulfillments: number;
  refundsUpdated: number;
}

const DEFAULT_ORDER_TTL_MINUTES = 15;
const SESSION_WINDOW_MS = 24 * 60 * 60_000;

function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const targetMonth = result.getUTCMonth() + months;
  const day = result.getUTCDate();
  result.setUTCMonth(targetMonth, 1);
  const daysInMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, daysInMonth));
  return result;
}

function addPeriod(date: Date, cycle: 'month' | 'year'): Date {
  return cycle === 'year' ? addMonths(date, 12) : addMonths(date, 1);
}

function generateTradeNo(prefix: 'OM' | 'RF', now: Date): string {
  const stamp = now.toISOString().replace(/\D/g, '').slice(0, 14);
  const random = randomBytes(4).toString('hex');
  return `${prefix}${stamp}${random}`;
}

function planPriceMinor(plan: PlanRow, cycle: 'month' | 'year'): number {
  if (cycle === 'year') return plan.yearlyPriceCnyMinor ?? plan.priceCnyMinor * 12;
  return plan.priceCnyMinor;
}

function sanitizeEventPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  try {
    const text = JSON.stringify(raw);
    if (text.length > 16_000) return { truncated: true };
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function safeErrorText(error: unknown): string {
  if (error instanceof BillingError) return error.message.slice(0, 300);
  if (error instanceof Error) return error.message.replace(/\s+/g, ' ').slice(0, 200);
  return 'Unknown payment error';
}

export function serializeOrder(order: PaymentOrderRow) {
  return {
    id: order.id,
    purpose: order.purpose,
    provider: order.provider,
    outTradeNo: order.outTradeNo,
    amountMinor: order.amountMinor,
    currency: order.currency,
    subject: order.subject,
    status: order.status,
    providerTradeNo: order.providerTradeNo,
    payScene: order.payScene,
    payPayload: order.payPayload,
    refundedMinor: order.refundedMinor,
    expiresAt: order.expiresAt,
    paidAt: order.paidAt,
    fulfillRef: order.fulfillRef,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export function serializeOrderItem(item: PaymentOrderItemRow) {
  return {
    id: item.id,
    itemType: item.itemType,
    planId: item.planId,
    packId: item.packId,
    seats: item.seats,
    quantity: item.quantity,
    amountMinor: item.amountMinor,
    metadata: item.metadata,
    fulfilledAt: item.fulfilledAt,
  };
}

export function serializeRefund(refund: PaymentRefundRow) {
  return {
    id: refund.id,
    orderId: refund.orderId,
    outRefundNo: refund.outRefundNo,
    amountMinor: refund.amountMinor,
    reason: refund.reason,
    status: refund.status,
    providerRefundId: refund.providerRefundId,
    failureReason: refund.failureReason,
    completedAt: refund.completedAt,
    createdAt: refund.createdAt,
    updatedAt: refund.updatedAt,
  };
}

export function serializeInvoice(invoice: InvoiceRequestRow) {
  return {
    id: invoice.id,
    orderId: invoice.orderId,
    title: invoice.title,
    taxNo: invoice.taxNo,
    email: invoice.email,
    amountMinor: invoice.amountMinor,
    status: invoice.status,
    invoiceNo: invoice.invoiceNo,
    downloadUrl: invoice.downloadUrl,
    note: invoice.note,
    createdAt: invoice.createdAt,
    updatedAt: invoice.updatedAt,
  };
}

export class PaymentsService {
  private readonly billing: BillingService;
  readonly providers: PaymentProviderRegistry;
  private readonly nowFn: () => Date;
  private readonly orderTtlMinutes: number;
  private readonly logger?: PaymentLogger;
  private readonly notifications?: PaymentNotificationPort;
  /** Test hook: force the next fulfillment attempt to fail once. */
  failNextFulfillment = false;

  constructor(options: PaymentsServiceOptions) {
    this.billing = options.billing;
    this.providers = options.providers;
    this.nowFn = options.now ?? (() => new Date());
    this.orderTtlMinutes = options.orderTtlMinutes ?? DEFAULT_ORDER_TTL_MINUTES;
    this.logger = options.logger;
    this.notifications = options.notifications;
  }

  private now(): Date {
    return this.nowFn();
  }

  private get store() {
    return this.billing.store;
  }

  private normalizeIdempotencyKey(value: string | undefined): string | undefined {
    if (value === undefined || value === null) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > 128) {
      throw new BillingError('invalid_billing_argument', 'Idempotency-Key must be at most 128 characters.');
    }
    return trimmed;
  }

  // -------------------------------------------------------------------------
  // Checkout
  // -------------------------------------------------------------------------

  async createSubscriptionCheckout(input: {
    workspaceId: string;
    userId: string;
    planCode: string;
    cycle?: 'month' | 'year';
    seats?: number;
    provider: string;
    scene: string;
    trial?: boolean;
    clientMeta?: PaymentClientMeta;
    idempotencyKey?: string;
  }): Promise<CheckoutResult> {
    const cycle: 'month' | 'year' = input.cycle === 'year' ? 'year' : 'month';
    const scene = this.assertScene(input.provider, input.scene);
    const idempotencyKey = this.normalizeIdempotencyKey(input.idempotencyKey);
    const plan = await this.store.transaction(tx => tx.getPlanByCode(input.planCode));
    if (!plan || !plan.active) throw new BillingError('plan_not_found', `Plan '${input.planCode}' is not available.`);
    const seats = Math.max(
      plan.includedSeats,
      Number.isFinite(input.seats) ? Math.max(1, Math.min(10_000, Math.floor(input.seats as number))) : plan.includedSeats,
    );
    if (input.trial) {
      if (plan.trialDays <= 0) {
        throw new BillingError('invalid_billing_argument', `Plan '${plan.code}' does not offer a trial.`);
      }
      const latest = await this.store.transaction(tx => tx.getLatestSubscription(input.workspaceId));
      if (latest) {
        throw new BillingError('invalid_billing_argument', 'A trial is only available for first-time subscriptions.');
      }
      const started = await this.billing.startSubscription({
        workspaceId: input.workspaceId,
        planCode: plan.code,
        cycle,
        seats,
        trial: true,
      });
      return {
        order: null,
        items: [],
        pay: null,
        trialGranted: started.trialGranted,
        subscription: started.subscription,
        requiresPayment: false,
      };
    }
    const basePrice = planPriceMinor(plan, cycle);
    const extraSeats = Math.max(0, seats - plan.includedSeats);
    const seatCharge = extraSeats * plan.seatPriceCnyMinor;
    const total = basePrice + seatCharge;
    if (total <= 0) {
      // Free plan activation does not require a payment order.
      if (idempotencyKey) {
        const existing = await this.store.transaction(tx => tx.findOrderByIdempotencyKey(input.workspaceId, idempotencyKey));
        if (existing) {
          return this.checkoutFromExisting(existing);
        }
      }
      const started = await this.billing.startSubscription({
        workspaceId: input.workspaceId,
        planCode: plan.code,
        cycle,
        seats,
      });
      return {
        order: null,
        items: [],
        pay: null,
        trialGranted: false,
        subscription: started.subscription,
        requiresPayment: false,
      };
    }
    const provider = this.providers.require(input.provider);
    const subject = `${plan.name} (${cycle === 'year' ? 'yearly' : 'monthly'})`;
    const items: Array<{
      itemType: 'subscription' | 'seats';
      planId: string;
      packId?: null;
      seats?: number | null;
      quantity: number;
      amountMinor: number;
      metadata: Record<string, unknown>;
    }> = [{
      itemType: 'subscription',
      planId: plan.id,
      quantity: 1,
      amountMinor: basePrice,
      metadata: { planCode: plan.code, cycle, seats },
    }];
    if (extraSeats > 0 && seatCharge > 0) {
      items.push({
        itemType: 'seats',
        planId: plan.id,
        seats: extraSeats,
        quantity: extraSeats,
        amountMinor: seatCharge,
        metadata: { planCode: plan.code, targetSeats: seats, extraSeats },
      });
    }
    const created = await this.createOrderWithItems({
      workspaceId: input.workspaceId,
      userId: input.userId,
      purpose: 'subscription',
      provider: provider.id,
      amountMinor: total,
      subject,
      idempotencyKey,
      metadata: { planCode: plan.code, cycle, seats },
      items,
    });
    if (!created.created) return this.checkoutFromExisting(created.order, created.items);
    return this.submitOrderToProvider({
      provider,
      order: created.order,
      items: created.items,
      scene,
      ...(input.clientMeta ? { clientMeta: input.clientMeta } : {}),
    });
  }

  async createCreditsCheckout(input: {
    workspaceId: string;
    userId: string;
    packCode: string;
    provider: string;
    scene: string;
    clientMeta?: PaymentClientMeta;
    idempotencyKey?: string;
  }): Promise<CheckoutResult> {
    const scene = this.assertScene(input.provider, input.scene);
    const idempotencyKey = this.normalizeIdempotencyKey(input.idempotencyKey);
    const pack = await this.store.transaction(tx => tx.getCreditPackByCode(input.packCode));
    if (!pack || !pack.active) throw new BillingError('pack_not_found', `Credit pack '${input.packCode}' is not available.`);
    const provider = this.providers.require(input.provider);
    const created = await this.createOrderWithItems({
      workspaceId: input.workspaceId,
      userId: input.userId,
      purpose: 'credits',
      provider: provider.id,
      amountMinor: pack.priceCnyMinor,
      subject: pack.name.slice(0, 127),
      idempotencyKey,
      metadata: { packCode: pack.code },
      items: [{
        itemType: 'credits',
        packId: pack.id,
        quantity: 1,
        amountMinor: pack.priceCnyMinor,
        metadata: {
          packCode: pack.code,
          credits: pack.credits,
          bonusCredits: pack.bonusCredits,
          validDays: pack.validDays,
        },
      }],
    });
    if (!created.created) return this.checkoutFromExisting(created.order, created.items);
    return this.submitOrderToProvider({
      provider,
      order: created.order,
      items: created.items,
      scene,
      ...(input.clientMeta ? { clientMeta: input.clientMeta } : {}),
    });
  }

  async createSubscriptionChangeCheckout(input: {
    workspaceId: string;
    userId: string;
    planCode?: string;
    seats?: number;
    immediate?: boolean;
    provider?: string;
    scene?: string;
    clientMeta?: PaymentClientMeta;
    idempotencyKey?: string;
  }): Promise<CheckoutResult & { effective?: 'immediate' | 'period_end'; prorationMinor?: number }> {
    const idempotencyKey = this.normalizeIdempotencyKey(input.idempotencyKey);
    if (idempotencyKey) {
      const existing = await this.store.transaction(tx => tx.findOrderByIdempotencyKey(input.workspaceId, idempotencyKey));
      if (existing) {
        const hydrated = await this.hydrateCheckout(existing);
        return { ...hydrated, effective: 'immediate' as const, prorationMinor: existing.amountMinor };
      }
    }
    const subscription = await this.store.transaction(tx => tx.getActiveSubscription(input.workspaceId));
    if (!subscription) {
      if (input.planCode) {
        const changed = await this.billing.changePlan({
          workspaceId: input.workspaceId,
          planCode: input.planCode,
          ...(input.immediate === true ? { immediate: true } : {}),
        });
        return {
          order: null, items: [], pay: null, trialGranted: false, requiresPayment: false,
          subscription: changed.subscription, effective: changed.effective, prorationMinor: changed.prorationMinor,
        };
      }
      throw new BillingError('invalid_billing_argument', 'No active subscription to change.');
    }
    const now = this.now();
    const currentPlan = await this.store.transaction(tx => tx.getPlanById(subscription.planId));
    if (!currentPlan) throw new BillingError('plan_not_found', 'Current plan is missing.');
    const targetPlan = input.planCode
      ? await this.store.transaction(tx => tx.getPlanByCode(input.planCode!))
      : currentPlan;
    if (!targetPlan || !targetPlan.active) {
      throw new BillingError('plan_not_found', `Plan '${input.planCode ?? currentPlan.code}' is not available.`);
    }
    const planChanged = targetPlan.id !== currentPlan.id;
    const upgrading = planChanged && planRank(targetPlan.code) > planRank(currentPlan.code);
    const downgrading = planChanged && !upgrading;
    if (downgrading && input.immediate !== true) {
      const changed = await this.billing.changePlan({ workspaceId: input.workspaceId, planCode: targetPlan.code });
      return {
        order: null, items: [], pay: null, trialGranted: false, requiresPayment: false,
        subscription: changed.subscription, effective: changed.effective, prorationMinor: changed.prorationMinor,
      };
    }
    if (input.seats !== undefined && (!Number.isFinite(input.seats) || input.seats < 1)) {
      throw new BillingError('invalid_billing_argument', 'seats must be a positive integer.');
    }
    const requestedSeats = input.seats !== undefined ? Math.floor(input.seats) : undefined;
    const targetSeats = requestedSeats !== undefined
      ? Math.max(1, requestedSeats)
      : Math.max(subscription.seats, targetPlan.includedSeats);
    const cycle = subscription.billingCycle as 'month' | 'year';
    const planProration = planChanged
      ? computeProrationMinor({
          currentPriceMinor: planPriceMinor(currentPlan, cycle),
          newPriceMinor: planPriceMinor(targetPlan, cycle),
          periodStart: subscription.currentPeriodStart,
          periodEnd: subscription.currentPeriodEnd,
          now,
        })
      : 0;
    const currentBillableSeats = Math.max(currentPlan.includedSeats, subscription.seats);
    const targetBillableSeats = Math.max(targetPlan.includedSeats, targetSeats);
    const addedSeats = Math.max(0, targetBillableSeats - currentBillableSeats);
    const totalMs = subscription.currentPeriodEnd.getTime() - subscription.currentPeriodStart.getTime();
    const remainingMs = Math.max(0, Math.min(totalMs, subscription.currentPeriodEnd.getTime() - now.getTime()));
    const seatProration = addedSeats > 0 && totalMs > 0 && targetPlan.seatPriceCnyMinor > 0
      ? Math.floor((remainingMs / totalMs) * addedSeats * targetPlan.seatPriceCnyMinor)
      : 0;
    const total = planProration + seatProration;
    if (total <= 0) {
      let nextSubscription = subscription;
      let effective: 'immediate' | 'period_end' = 'immediate';
      if (planChanged) {
        const changed = await this.billing.changePlan({
          workspaceId: input.workspaceId,
          planCode: targetPlan.code,
          ...(input.immediate === true ? { immediate: true } : {}),
        });
        nextSubscription = changed.subscription;
        effective = changed.effective;
      }
      if (requestedSeats !== undefined && targetSeats !== subscription.seats) {
        const seated = await this.billing.changeSeats({ workspaceId: input.workspaceId, seats: targetSeats });
        nextSubscription = seated.subscription;
      }
      return {
        order: null, items: [], pay: null, trialGranted: false, requiresPayment: false,
        subscription: nextSubscription, effective, prorationMinor: 0,
      };
    }
    if (!input.provider || !input.scene) {
      throw new BillingError('invalid_billing_argument', 'provider and scene are required for paid subscription changes.');
    }
    const scene = this.assertScene(input.provider, input.scene);
    const provider = this.providers.require(input.provider);
    const items: Array<{
      itemType: 'subscription' | 'seats';
      planId: string;
      seats?: number | null;
      quantity: number;
      amountMinor: number;
      metadata: Record<string, unknown>;
    }> = [];
    if (planProration > 0) {
      items.push({
        itemType: 'subscription',
        planId: targetPlan.id,
        quantity: 1,
        amountMinor: planProration,
        metadata: {
          mode: 'change',
          planCode: targetPlan.code,
          cycle,
          seats: targetSeats,
        },
      });
    }
    if (seatProration > 0) {
      items.push({
        itemType: 'seats',
        planId: targetPlan.id,
        seats: addedSeats,
        quantity: addedSeats,
        amountMinor: seatProration,
        metadata: { planCode: targetPlan.code, targetSeats, extraSeats: addedSeats },
      });
    }
    const created = await this.createOrderWithItems({
      workspaceId: input.workspaceId,
      userId: input.userId,
      purpose: planChanged ? 'subscription' : 'seats',
      provider: provider.id,
      amountMinor: total,
      subject: `Subscription change: ${currentPlan.name} -> ${targetPlan.name}`,
      idempotencyKey,
      metadata: {
        change: true,
        currentPlanCode: currentPlan.code,
        planCode: targetPlan.code,
        seats: targetSeats,
      },
      items,
    });
    if (!created.created) {
      const hydrated = await this.checkoutFromExisting(created.order, created.items);
      return { ...hydrated, effective: 'immediate', prorationMinor: total };
    }
    const submitted = await this.submitOrderToProvider({
      provider,
      order: created.order,
      items: created.items,
      scene,
      ...(input.clientMeta ? { clientMeta: input.clientMeta } : {}),
    });
    return { ...submitted, effective: 'immediate', prorationMinor: total };
  }

  private assertScene(provider: string, scene: string): PaymentScene {
    if (provider !== 'wechat' && provider !== 'alipay') {
      throw new BillingError('invalid_billing_argument', `Unsupported payment provider '${provider}'.`);
    }
    const allowed: Record<string, string[]> = {
      wechat: ['native', 'jsapi', 'h5'],
      alipay: ['page', 'wap', 'native', 'jsapi', 'h5'],
    };
    if (!allowed[provider].includes(scene)) {
      throw new BillingError('invalid_billing_argument', `Payment scene '${scene}' is not supported by '${provider}'.`);
    }
    return scene as PaymentScene;
  }

  private checkoutFromExisting(order: PaymentOrderRow, items?: PaymentOrderItemRow[]): Promise<CheckoutResult> {
    return this.hydrateCheckout(order, items);
  }

  private async hydrateCheckout(order: PaymentOrderRow, items?: PaymentOrderItemRow[]): Promise<CheckoutResult> {
    const resolvedItems = items ?? await this.store.transaction(tx => tx.listOrderItems(order.id));
    return {
      order,
      items: resolvedItems,
      pay: order.payPayload,
      trialGranted: false,
      subscription: null,
      requiresPayment: true,
    };
  }

  private async createOrderWithItems(input: {
    workspaceId: string;
    userId: string;
    purpose: PaymentOrderPurpose;
    provider: string;
    amountMinor: number;
    subject: string;
    idempotencyKey?: string;
    metadata: Record<string, unknown>;
    items: Array<{
      itemType: 'subscription' | 'credits' | 'seats' | 'other';
      planId?: string | null;
      packId?: string | null;
      seats?: number | null;
      quantity: number;
      amountMinor: number;
      metadata: Record<string, unknown>;
    }>;
  }): Promise<{ created: boolean; order: PaymentOrderRow; items: PaymentOrderItemRow[] }> {
    if (!Number.isFinite(input.amountMinor) || input.amountMinor <= 0) {
      throw new BillingError('invalid_billing_argument', 'Order amount must be positive.');
    }
    const itemsTotal = input.items.reduce((sum, item) => sum + item.amountMinor, 0);
    if (itemsTotal !== input.amountMinor) {
      throw new BillingError('invalid_billing_argument', 'Order item amounts must sum to the order amount.');
    }
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.orderTtlMinutes * 60_000);
    try {
      const result = await this.store.transaction(async (tx) => {
        if (input.idempotencyKey) {
          const existing = await tx.findOrderByIdempotencyKey(input.workspaceId, input.idempotencyKey);
          if (existing) {
            return { created: false, order: existing, items: await tx.listOrderItems(existing.id) };
          }
        }
        const order = await tx.insertOrder({
          workspaceId: input.workspaceId,
          userId: input.userId,
          purpose: input.purpose,
          provider: input.provider,
          outTradeNo: generateTradeNo('OM', now),
          amountMinor: input.amountMinor,
          currency: 'CNY',
          subject: input.subject,
          status: 'created',
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          expiresAt,
          metadata: input.metadata,
        });
        const items: PaymentOrderItemRow[] = [];
        for (const item of input.items) {
          items.push(await tx.insertOrderItem({
            orderId: order.id,
            itemType: item.itemType,
            planId: item.planId ?? null,
            packId: item.packId ?? null,
            seats: item.seats ?? null,
            quantity: item.quantity,
            amountMinor: item.amountMinor,
            metadata: item.metadata,
          }));
        }
        return { created: true, order, items };
      });
      return result;
    } catch (error) {
      if (input.idempotencyKey) {
        const existing = await this.store.transaction(tx => tx.findOrderByIdempotencyKey(input.workspaceId, input.idempotencyKey!));
        if (existing) {
          const items = await this.store.transaction(tx => tx.listOrderItems(existing.id));
          return { created: false, order: existing, items };
        }
      }
      throw error;
    }
  }

  private async submitOrderToProvider(input: {
    provider: PaymentProvider;
    order: PaymentOrderRow;
    items: PaymentOrderItemRow[];
    scene: PaymentScene;
    clientMeta?: PaymentClientMeta;
  }): Promise<CheckoutResult> {
    try {
      const payment = await input.provider.createPayment({
        orderId: input.order.id,
        outTradeNo: input.order.outTradeNo,
        amountMinor: input.order.amountMinor,
        subject: input.order.subject,
        scene: input.scene,
        ...(input.clientMeta ? { clientMeta: input.clientMeta } : {}),
        expiresAt: input.order.expiresAt,
      });
      const payload: Record<string, unknown> = { ...payment };
      const updated = await this.store.transaction(tx => tx.updateOrder(input.order.id, {
        status: 'pending_pay',
        payScene: input.scene,
        payPayload: payload,
      }));
      return {
        order: updated,
        items: input.items,
        pay: payload,
        trialGranted: false,
        subscription: null,
        requiresPayment: true,
      };
    } catch (error) {
      const message = safeErrorText(error);
      await this.store.transaction(tx => tx.updateOrder(input.order.id, {
        status: 'closed',
        metadata: { ...input.order.metadata, closeReason: 'create_failed', createError: message },
      })).catch(() => undefined);
      if (isBillingError(error)) throw error;
      throw new BillingError('payment_provider_error', 'Payment provider could not create the payment.', 502);
    }
  }

  // -------------------------------------------------------------------------
  // Orders, close, confirm
  // -------------------------------------------------------------------------

  async getOrderDetail(workspaceId: string, orderId: string): Promise<{
    order: PaymentOrderRow;
    items: PaymentOrderItemRow[];
    refunds: PaymentRefundRow[];
  }> {
    return this.store.transaction(async (tx) => {
      const order = await tx.getOrder(orderId);
      if (!order || order.workspaceId !== workspaceId) {
        throw new BillingError('payment_not_found', 'Payment order not found.');
      }
      return {
        order,
        items: await tx.listOrderItems(order.id),
        refunds: await tx.listRefundsByOrder(order.id),
      };
    });
  }

  async listOrders(workspaceId: string, options: { limit?: number; offset?: number; status?: string } = {}): Promise<PaymentOrderRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    return this.store.transaction(tx => tx.listOrders(workspaceId, {
      limit,
      offset,
      ...(options.status ? { status: options.status } : {}),
    }));
  }

  async getOrderForWorkspace(workspaceId: string, orderId: string): Promise<PaymentOrderRow> {
    const order = await this.store.transaction(tx => tx.getOrder(orderId));
    if (!order || order.workspaceId !== workspaceId) throw new BillingError('payment_not_found', 'Payment order not found.');
    return order;
  }

  async closeOrder(workspaceId: string, orderId: string): Promise<{ order: PaymentOrderRow; items: PaymentOrderItemRow[]; refunds: PaymentRefundRow[] }> {
    const detail = await this.getOrderDetail(workspaceId, orderId);
    const { order } = detail;
    if (order.status !== 'created' && order.status !== 'pending_pay') {
      throw new BillingError('order_not_payable', `Order status '${order.status}' cannot be closed.`);
    }
    if (order.status === 'pending_pay') {
      const provider = this.providers.require(order.provider);
      try {
        await provider.close(order.outTradeNo);
      } catch (error) {
        if (isBillingError(error)) throw error;
        throw new BillingError('payment_provider_error', 'Payment provider could not close the order.', 502);
      }
    }
    const updated = await this.store.transaction(async (tx) => {
      const fresh = await tx.getOrder(order.id);
      if (!fresh) throw new BillingError('payment_not_found', 'Payment order not found.');
      if (fresh.status !== 'created' && fresh.status !== 'pending_pay') return fresh;
      return tx.updateOrder(fresh.id, {
        status: 'closed',
        metadata: { ...fresh.metadata, closeReason: 'user_cancelled' },
      });
    });
    return { ...detail, order: updated };
  }

  async confirmOrder(orderId: string, workspaceId?: string): Promise<{
    order: PaymentOrderRow;
    items: PaymentOrderItemRow[];
    refunds: PaymentRefundRow[];
  }> {
    const order = await this.store.transaction(tx => tx.getOrder(orderId));
    if (!order || (workspaceId && order.workspaceId !== workspaceId)) {
      throw new BillingError('payment_not_found', 'Payment order not found.');
    }
    const provider = this.providers.require(order.provider);
    let query;
    try {
      query = await provider.query(order.outTradeNo);
    } catch (error) {
      if (isBillingError(error)) throw error;
      throw new BillingError('payment_provider_error', 'Payment provider query failed.', 502);
    }
    if (query.status === 'paid') {
      if (query.paidAmountMinor !== undefined && query.paidAmountMinor !== order.amountMinor) {
        await this.store.transaction(tx => tx.updateOrder(order.id, {
          riskFlag: true,
          riskReason: 'amount_mismatch',
          metadata: { ...order.metadata, queryPaidAmountMinor: query.paidAmountMinor },
        }));
        throw new BillingError('payment_amount_mismatch', 'Paid amount does not match the order amount.', 409);
      }
      await this.markOrderPaidFromQuery(order, query.providerTradeNo, query.paidAt);
      await this.fulfillOrder(order.id).catch((error) => {
        this.logger?.warn?.('Order paid but fulfillment deferred', { orderId: order.id, reason: safeErrorText(error) });
      });
    } else if (query.status === 'closed' && (order.status === 'pending_pay' || order.status === 'created')) {
      await this.store.transaction(tx => tx.updateOrder(order.id, {
        status: 'closed',
        metadata: { ...order.metadata, closeReason: 'provider_closed' },
      }));
    } else if (query.status === 'refunded' && order.status !== 'refunded') {
      // Refund state is tracked from local refund rows; nothing else to do here.
    }
    return this.getOrderDetail(order.workspaceId, order.id);
  }

  private async markOrderPaidFromQuery(order: PaymentOrderRow, providerTradeNo?: string, paidAt?: Date): Promise<void> {
    await this.store.transaction(async (tx) => {
      const fresh = await tx.getOrder(order.id);
      if (!fresh) throw new BillingError('payment_not_found', 'Payment order not found.');
      if (['paid', 'fulfilled', 'fulfill_failed', 'refunded', 'partial_refunded', 'refunding'].includes(fresh.status)) return;
      await tx.updateOrder(fresh.id, {
        status: 'paid',
        ...(providerTradeNo ? { providerTradeNo } : {}),
        paidAt: paidAt ?? this.now(),
        metadata: { ...fresh.metadata, confirmedByQueryAt: this.now().toISOString() },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Notifications
  // -------------------------------------------------------------------------

  async handleNotify(providerId: string, raw: { headers: Record<string, string>; body: string }): Promise<{
    ack: NotifyAck;
    duplicate: boolean;
    event: PaymentNotifyEvent;
  }> {
    const provider = this.providers.require(providerId);
    const event = await provider.verifyNotify(raw);
    if (event.type === 'payment.succeeded') {
      return this.applyPaymentSucceeded(provider, event);
    }
    if (event.type === 'payment.closed') {
      return this.applyPaymentClosed(provider, event);
    }
    if (event.type === 'refund.succeeded' || event.type === 'refund.failed') {
      return this.applyRefundNotification(provider, event);
    }
    const now = this.now();
    const result = await this.store.transaction(async (tx) => {
      const inserted = await tx.insertOrderEvent({
        provider: provider.id,
        providerEventId: event.providerEventId,
        eventType: event.type,
        payload: sanitizeEventPayload(event.raw),
        processedAt: now,
      });
      return { duplicate: !inserted.inserted && Boolean(inserted.row.processedAt) };
    });
    return { ack: provider.ackNotify(true), duplicate: result.duplicate, event };
  }

  private async applyPaymentSucceeded(provider: PaymentProvider, event: PaymentNotifyEvent) {
    if (!event.outTradeNo) {
      throw new BillingError('payment_not_found', 'Payment notification is missing out_trade_no.');
    }
    const order = await this.store.transaction(tx => tx.getOrderByOutTradeNo(event.outTradeNo!));
    if (!order) {
      throw new BillingError('payment_not_found', 'Payment order not found for notification.');
    }
    const now = this.now();
    if (event.amountMinor !== undefined && event.amountMinor !== order.amountMinor) {
      await this.store.transaction(async (tx) => {
        const inserted = await tx.insertOrderEvent({
          provider: provider.id,
          providerEventId: event.providerEventId,
          orderId: order.id,
          eventType: 'payment.amount_mismatch',
          payload: sanitizeEventPayload({ ...event.raw as Record<string, unknown>, expectedMinor: order.amountMinor, receivedMinor: event.amountMinor }),
          processedAt: now,
        });
        if (inserted.inserted) {
          const fresh = await tx.getOrder(order.id);
          if (fresh) {
            await tx.updateOrder(fresh.id, {
              riskFlag: true,
              riskReason: 'amount_mismatch',
              metadata: { ...fresh.metadata, amountMismatch: { expectedMinor: fresh.amountMinor, receivedMinor: event.amountMinor } },
            });
          }
        }
      });
      this.logger?.warn?.('Payment notification amount mismatch', { orderId: order.id, expectedMinor: order.amountMinor, receivedMinor: event.amountMinor });
      throw new BillingError('payment_amount_mismatch', 'Payment notification amount does not match the order.', 409);
    }
    const result = await this.store.transaction(async (tx) => {
      const fresh = await tx.getOrder(order.id);
      if (!fresh) throw new BillingError('payment_not_found', 'Payment order not found for notification.');
      const inserted = await tx.insertOrderEvent({
        provider: provider.id,
        providerEventId: event.providerEventId,
        orderId: fresh.id,
        eventType: 'payment.succeeded',
        payload: sanitizeEventPayload(event.raw),
      });
      if (!inserted.inserted && inserted.row.processedAt) {
        return { duplicate: true, order: fresh };
      }
      let updated = fresh;
      if (!['fulfilled', 'refunded', 'partial_refunded'].includes(fresh.status)) {
        updated = await tx.updateOrder(fresh.id, {
          status: 'paid',
          ...(event.providerTradeNo ? { providerTradeNo: event.providerTradeNo } : {}),
          paidAt: fresh.paidAt ?? event.paidAt ?? now,
          metadata: {
            ...fresh.metadata,
            ...(event.amountMinor !== undefined ? { paidAmountMinor: event.amountMinor } : {}),
            notifiedAt: now.toISOString(),
          },
        });
      }
      await tx.markOrderEventProcessed(inserted.row.id, now);
      return { duplicate: false, order: updated };
    });
    if (result.duplicate) {
      return { ack: provider.ackNotify(true), duplicate: true, event };
    }
    if (result.order.status === 'paid' || result.order.status === 'fulfill_failed') {
      try {
        await this.fulfillOrder(result.order.id);
      } catch (error) {
        this.logger?.warn?.('Payment succeeded but fulfillment deferred', {
          orderId: result.order.id,
          reason: safeErrorText(error),
        });
      }
    }
    return { ack: provider.ackNotify(true), duplicate: false, event };
  }

  private async applyPaymentClosed(provider: PaymentProvider, event: PaymentNotifyEvent) {
    if (!event.outTradeNo) {
      throw new BillingError('payment_not_found', 'Payment close notification is missing out_trade_no.');
    }
    const order = await this.store.transaction(tx => tx.getOrderByOutTradeNo(event.outTradeNo!));
    if (!order) throw new BillingError('payment_not_found', 'Payment order not found for notification.');
    const now = this.now();
    const result = await this.store.transaction(async (tx) => {
      const fresh = await tx.getOrder(order.id);
      if (!fresh) throw new BillingError('payment_not_found', 'Payment order not found for notification.');
      const inserted = await tx.insertOrderEvent({
        provider: provider.id,
        providerEventId: event.providerEventId,
        orderId: fresh.id,
        eventType: 'payment.closed',
        payload: sanitizeEventPayload(event.raw),
      });
      if (!inserted.inserted && inserted.row.processedAt) return { duplicate: true };
      if (fresh.status === 'created' || fresh.status === 'pending_pay') {
        await tx.updateOrder(fresh.id, {
          status: 'closed',
          metadata: { ...fresh.metadata, closeReason: 'provider_closed' },
        });
      }
      await tx.markOrderEventProcessed(inserted.row.id, now);
      return { duplicate: false };
    });
    return { ack: provider.ackNotify(true), duplicate: result.duplicate, event };
  }

  private async applyRefundNotification(provider: PaymentProvider, event: PaymentNotifyEvent) {
    if (!event.outRefundNo) {
      throw new BillingError('payment_not_found', 'Refund notification is missing out_refund_no.');
    }
    const refund = await this.store.transaction(tx => tx.getRefundByOutRefundNo(event.outRefundNo!));
    if (!refund) throw new BillingError('payment_not_found', 'Refund record not found for notification.');
    const now = this.now();
    const result = await this.store.transaction(async (tx) => {
      const inserted = await tx.insertOrderEvent({
        provider: provider.id,
        providerEventId: event.providerEventId,
        orderId: refund.orderId,
        eventType: event.type,
        payload: sanitizeEventPayload(event.raw),
      });
      if (!inserted.inserted && inserted.row.processedAt) return { duplicate: true };
      await tx.markOrderEventProcessed(inserted.row.id, now);
      return { duplicate: false };
    });
    if (result.duplicate) {
      return { ack: provider.ackNotify(true), duplicate: true, event };
    }
    try {
      if (event.type === 'refund.succeeded') {
        await this.finalizeRefund(refund.id, event.providerTradeNo);
      } else {
        await this.store.transaction(tx => tx.updateRefund(refund.id, {
          status: 'failed',
          failureReason: 'provider_refund_failed',
          completedAt: now,
        }));
      }
    } catch (error) {
      this.logger?.warn?.('Refund notification processed with error', { refundId: refund.id, reason: safeErrorText(error) });
      throw error;
    }
    return { ack: provider.ackNotify(true), duplicate: false, event };
  }

  // -------------------------------------------------------------------------
  // Fulfillment
  // -------------------------------------------------------------------------

  async fulfillOrder(orderId: string): Promise<{ order: PaymentOrderRow; duplicate: boolean }> {
    if (this.failNextFulfillment) {
      this.failNextFulfillment = false;
      throw new Error('Injected fulfillment failure');
    }
    const order = await this.store.transaction(tx => tx.getOrder(orderId));
    if (!order) throw new BillingError('payment_not_found', 'Payment order not found.');
    if (order.status === 'fulfilled') {
      return { order, duplicate: true };
    }
    if (order.riskFlag) {
      throw new BillingError('order_not_payable', `Order is flagged for risk review (${order.riskReason ?? 'risk'}).`);
    }
    if (!['paid', 'fulfill_failed', 'closed', 'pending_pay', 'created', 'partial_refunded'].includes(order.status)) {
      throw new BillingError('order_not_payable', `Order status '${order.status}' cannot be fulfilled.`);
    }
    if (order.status === 'closed') {
      // Late paid callbacks after timeout/close still fulfill from verified provider collections.
      const verified = order.paidAt !== null;
      if (!verified) {
        const provider = this.providers.require(order.provider);
        const query = await provider.query(order.outTradeNo);
        if (query.status !== 'paid') {
          throw new BillingError('order_not_payable', 'Closed order has no verified payment.');
        }
        await this.markOrderPaidFromQuery(order, query.providerTradeNo, query.paidAt);
      }
    }
    if (order.status === 'created' || order.status === 'pending_pay') {
      throw new BillingError('order_not_payable', 'Order has not been paid.');
    }
    const items = await this.store.transaction(tx => tx.listOrderItems(order.id));
    for (const item of items) {
      if (item.fulfilledAt) continue;
      await this.applyOrderItem(order, item);
    }
    const updated = await this.store.transaction(async (tx) => {
      const fresh = await tx.getOrder(order.id);
      if (!fresh) throw new BillingError('payment_not_found', 'Payment order not found.');
      if (fresh.status === 'fulfilled') return fresh;
      return tx.updateOrder(fresh.id, {
        status: 'fulfilled',
        fulfillRef: `items:${items.length}`,
        metadata: { ...fresh.metadata, fulfilledAt: this.now().toISOString() },
      });
    });
    if (this.notifications) {
      try {
        const fulfilledItems = await this.store.transaction(tx => tx.listOrderItems(updated.id));
        await this.notifications.paymentSucceeded({
          workspaceId: updated.workspaceId,
          userId: updated.userId,
          order: updated,
          items: fulfilledItems,
        });
      } catch (error) {
        this.logger?.warn?.('Payment notification failed', {
          orderId: updated.id,
          reason: safeErrorText(error),
        });
      }
    }
    return { order: updated, duplicate: false };
  }

  private async applyOrderItem(order: PaymentOrderRow, item: PaymentOrderItemRow): Promise<void> {
    if (item.itemType === 'subscription') {
      await this.fulfillSubscriptionItem(order, item);
      return;
    }
    if (item.itemType === 'seats') {
      await this.fulfillSeatsItem(order, item);
      return;
    }
    if (item.itemType === 'credits') {
      await this.fulfillCreditsItem(order, item);
      return;
    }
    await this.store.transaction(tx => tx.updateOrderItem(item.id, {
      fulfilledAt: this.now(),
      fulfillResult: { skipped: true },
    }));
  }

  private async fulfillSubscriptionItem(order: PaymentOrderRow, item: PaymentOrderItemRow): Promise<void> {
    const metadata = item.metadata ?? {};
    const planId = item.planId ?? (typeof metadata.planCode === 'string'
      ? (await this.store.transaction(tx => tx.getPlanByCode(metadata.planCode as string)))?.id ?? null
      : null);
    if (!planId) throw new BillingError('plan_not_found', 'Subscription order item has no plan.');
    const cycle: 'month' | 'year' = metadata.cycle === 'year' ? 'year' : 'month';
    const requestedSeats = typeof metadata.seats === 'number' ? Math.max(1, Math.floor(metadata.seats)) : null;
    const now = this.now();
    let periodEnd!: Date;
    await this.store.transaction(async (tx) => {
      const freshItem = await tx.getOrderItem(item.id);
      if (!freshItem || freshItem.fulfilledAt) return;
      const plan = await tx.getPlanById(planId);
      if (!plan) throw new BillingError('plan_not_found', 'Plan missing for subscription fulfillment.');
      const active = await tx.getActiveSubscription(order.workspaceId);
      const seats = requestedSeats ?? active?.seats ?? plan.includedSeats;
      if (metadata.mode === 'change') {
        if (!active) throw new BillingError('invalid_billing_argument', 'No active subscription to change.');
        const targetSeats = Math.max(active.seats, seats);
        await tx.updateSubscription(active.id, {
          planId: plan.id,
          status: 'active',
          seats: targetSeats,
          cancelAtPeriodEnd: false,
          cancelReason: null,
        });
        await tx.updateOrderItem(item.id, {
          fulfilledAt: now,
          fulfillResult: { mode: 'change', planCode: plan.code, seats: targetSeats },
        });
        return;
      }
      if (active && active.planId === plan.id) {
        // Renewal: extend the current period from its existing end date.
        const base = active.currentPeriodEnd.getTime() > now.getTime() ? active.currentPeriodEnd : now;
        periodEnd = addPeriod(base, cycle);
        await tx.updateSubscription(active.id, {
          status: 'active',
          billingCycle: cycle,
          seats: Math.max(active.seats, seats),
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          graceUntil: null,
          cancelReason: null,
        });
      } else if (active) {
        // Plan change: new period starts now; existing row is updated in place.
        periodEnd = addPeriod(now, cycle);
        await tx.updateSubscription(active.id, {
          planId: plan.id,
          status: 'active',
          billingCycle: cycle,
          seats,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          cancelReason: null,
        });
      } else {
        periodEnd = addPeriod(now, cycle);
        await tx.insertSubscription({
          workspaceId: order.workspaceId,
          planId: plan.id,
          status: 'active',
          billingCycle: cycle,
          seats,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
        });
      }
      const planGrant = plan.monthlyCredits;
      if (planGrant > 0) {
        await this.billing.ledger.grantInTx(tx, {
          workspaceId: order.workspaceId,
          amountMicro: planGrant,
          source: 'plan_grant',
          idempotencyKey: `fulfill:${order.id}:item:${item.id}:plan`,
          expiresAt: periodEnd,
          orderId: order.id,
          refType: 'payment_order',
          refId: order.id,
          metadata: { planCode: plan.code, cycle, seats, itemId: item.id },
        });
      }
      await tx.updateOrderItem(item.id, {
        fulfilledAt: now,
        fulfillResult: { planCode: plan.code, cycle, seats, periodEnd: periodEnd.toISOString(), credits: planGrant },
      });
    });
  }

  private async fulfillSeatsItem(order: PaymentOrderRow, item: PaymentOrderItemRow): Promise<void> {
    const metadata = item.metadata ?? {};
    const targetSeats = typeof metadata.targetSeats === 'number' ? Math.max(1, Math.floor(metadata.targetSeats)) : null;
    const now = this.now();
    await this.store.transaction(async (tx) => {
      const freshItem = await tx.getOrderItem(item.id);
      if (!freshItem || freshItem.fulfilledAt) return;
      const active = await tx.getActiveSubscription(order.workspaceId);
      if (active && targetSeats !== null) {
        await tx.updateSubscription(active.id, { seats: Math.max(active.seats, targetSeats) });
      }
      await tx.updateOrderItem(item.id, {
        fulfilledAt: now,
        fulfillResult: { seats: targetSeats },
      });
    });
  }

  private async fulfillCreditsItem(order: PaymentOrderRow, item: PaymentOrderItemRow): Promise<void> {
    const metadata = item.metadata ?? {};
    const credits = typeof metadata.credits === 'number' ? metadata.credits : 0;
    const bonus = typeof metadata.bonusCredits === 'number' ? metadata.bonusCredits : 0;
    const validDays = typeof metadata.validDays === 'number' && metadata.validDays > 0 ? metadata.validDays : null;
    const total = Math.round(credits + bonus);
    if (total <= 0) {
      await this.store.transaction(tx => tx.updateOrderItem(item.id, {
        fulfilledAt: this.now(),
        fulfillResult: { credits: 0 },
      }));
      return;
    }
    const now = this.now();
    const expiresAt = validDays ? new Date(now.getTime() + validDays * SESSION_WINDOW_MS) : null;
    await this.store.transaction(async (tx) => {
      const freshItem = await tx.getOrderItem(item.id);
      if (!freshItem || freshItem.fulfilledAt) return;
      await this.billing.ledger.grantInTx(tx, {
        workspaceId: order.workspaceId,
        amountMicro: total,
        source: 'purchase',
        idempotencyKey: `fulfill:${order.id}:item:${item.id}:credits`,
        expiresAt,
        orderId: order.id,
        refType: 'payment_order',
        refId: order.id,
        metadata: {
          packCode: typeof metadata.packCode === 'string' ? metadata.packCode : undefined,
          credits,
          bonusCredits: bonus,
          itemId: item.id,
        },
      });
      await tx.updateOrderItem(item.id, {
        fulfilledAt: now,
        fulfillResult: { credits: total, expiresAt: expiresAt ? expiresAt.toISOString() : null },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Refunds
  // -------------------------------------------------------------------------

  async requestRefund(input: {
    workspaceId: string;
    userId?: string;
    orderId: string;
    amountMinor?: number;
    reason?: string;
    idempotencyKey?: string;
  }): Promise<{ refund: PaymentRefundRow; order: PaymentOrderRow }> {
    const order = await this.getOrderForWorkspace(input.workspaceId, input.orderId);
    const key = this.normalizeIdempotencyKey(input.idempotencyKey);
    const deterministicOutRefundNo = key
      ? `RF${createHash('sha256').update(`${order.workspaceId}:${key}`).digest('hex').slice(0, 30)}`
      : null;
    if (deterministicOutRefundNo) {
      const existing = await this.store.transaction(tx => tx.getRefundByOutRefundNo(deterministicOutRefundNo));
      if (existing) {
        if (existing.orderId !== order.id
          || (input.amountMinor !== undefined && existing.amountMinor !== Math.floor(input.amountMinor))) {
          throw new BillingError('idempotency_conflict', 'Idempotency-Key was reused with a different refund request.');
        }
        const latestOrder = await this.getOrderForWorkspace(input.workspaceId, order.id);
        return { refund: existing, order: latestOrder };
      }
    }
    if (order.status === 'refunded') {
      throw new BillingError('refund_not_allowed', 'Order has already been fully refunded.');
    }
    if (!['paid', 'fulfilled', 'fulfill_failed', 'partial_refunded'].includes(order.status)) {
      throw new BillingError('refund_not_allowed', `Order status '${order.status}' cannot be refunded.`);
    }
    const refundable = order.amountMinor - order.refundedMinor;
    const requested = input.amountMinor === undefined ? refundable : Math.floor(input.amountMinor);
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new BillingError('invalid_billing_argument', 'Refund amount must be a positive integer in minor units.');
    }
    if (requested > refundable) {
      throw new BillingError('refund_not_allowed', `Refund amount exceeds the refundable balance (${refundable}).`);
    }
    const now = this.now();
    const lots = await this.store.transaction(tx => tx.listLotsByOrder(order.id));
    const totalGranted = lots.reduce((sum, lot) => sum + lot.amount, 0);
    const totalRemaining = lots.reduce((sum, lot) => sum + lot.remaining, 0);
    if (totalGranted > 0) {
      const maxByUsage = Math.floor((order.amountMinor * totalRemaining) / totalGranted);
      if (requested > maxByUsage) {
        throw new BillingError('refund_not_allowed', 'Used credits are deducted from the refundable amount.');
      }
    }
    if (order.purpose === 'subscription' && order.paidAt) {
      const policy = await this.subscriptionRefundPolicy(order);
      if (policy.mode === 'non_refundable' || policy.allowed === false) {
        throw new BillingError('refund_not_allowed', 'This subscription is not refundable under the plan policy.');
      }
      const windowDays = typeof policy.windowDays === 'number' && policy.windowDays > 0 ? policy.windowDays : 7;
      if (now.getTime() - order.paidAt.getTime() > windowDays * SESSION_WINDOW_MS) {
        throw new BillingError('refund_not_allowed', `Refund window of ${windowDays} days has elapsed.`);
      }
    }
    const outRefundNo = deterministicOutRefundNo ?? generateTradeNo('RF', now);
    const existing = await this.store.transaction(tx => tx.getRefundByOutRefundNo(outRefundNo));
    if (existing) {
      if (existing.orderId !== order.id) {
        throw new BillingError('idempotency_conflict', 'Idempotency-Key was reused with a different refund request.');
      }
      const latestOrder = await this.getOrderForWorkspace(input.workspaceId, order.id);
      return { refund: existing, order: latestOrder };
    }
    const provider = this.providers.require(order.provider);
    const refund = await this.store.transaction(tx => tx.insertRefund({
      orderId: order.id,
      workspaceId: order.workspaceId,
      outRefundNo,
      amountMinor: requested,
      reason: input.reason?.slice(0, 200) ?? 'customer_refund',
      status: 'pending',
      ...(input.idempotencyKey ? { metadata: { idempotencyKey: key } } : {}),
      ...(input.userId ? { initiatedBy: input.userId } : {}),
    }));
    let result: RefundResult;
    try {
      result = await provider.refund({
        outTradeNo: order.outTradeNo,
        outRefundNo,
        amountMinor: requested,
        totalMinor: order.amountMinor,
        reason: input.reason ?? 'customer_refund',
      });
    } catch (error) {
      const message = safeErrorText(error);
      await this.store.transaction(tx => tx.updateRefund(refund.id, {
        status: 'failed',
        failureReason: message,
        completedAt: this.now(),
      }));
      if (isBillingError(error)) throw error;
      throw new BillingError('payment_provider_error', 'Payment provider rejected the refund.', 502);
    }
    if (result.status === 'success') {
      await this.finalizeRefund(refund.id, result.providerRefundId);
    } else if (result.status === 'processing') {
      await this.store.transaction(tx => tx.updateRefund(refund.id, {
        status: 'processing',
        ...(result.providerRefundId ? { providerRefundId: result.providerRefundId } : {}),
      }));
    } else {
      await this.store.transaction(tx => tx.updateRefund(refund.id, {
        status: 'failed',
        failureReason: result.failureReason ?? 'provider_refund_failed',
        completedAt: this.now(),
      }));
      const latestOrder = await this.getOrderForWorkspace(input.workspaceId, order.id);
      const latestRefund = await this.store.transaction(tx => tx.getRefund(refund.id));
      return { refund: latestRefund ?? refund, order: latestOrder };
    }
    const latestRefund = await this.store.transaction(tx => tx.getRefund(refund.id));
    const latestOrder = await this.getOrderForWorkspace(input.workspaceId, order.id);
    return { refund: latestRefund ?? refund, order: latestOrder };
  }

  private async subscriptionRefundPolicy(order: PaymentOrderRow): Promise<Record<string, unknown>> {
    let plan: PlanRow | null = null;
    if (order.purpose === 'subscription') {
      const items = await this.store.transaction(tx => tx.listOrderItems(order.id));
      const subItem = items.find(item => item.itemType === 'subscription');
      if (subItem?.planId) {
        plan = await this.store.transaction(tx => tx.getPlanById(subItem.planId!));
      }
    }
    return plan?.refundPolicy ?? {};
  }

  async finalizeRefund(refundId: string, providerRefundId?: string): Promise<{ refund: PaymentRefundRow; order: PaymentOrderRow; duplicate: boolean }> {
    const preview = await this.store.transaction(async (tx) => {
      const refund = await tx.getRefund(refundId);
      if (!refund) throw new BillingError('payment_not_found', 'Refund record not found.');
      const order = await tx.getOrder(refund.orderId);
      if (!order) throw new BillingError('payment_not_found', 'Payment order not found for refund.');
      return { refund, order };
    });
    if (preview.refund.status === 'succeeded') {
      return { refund: preview.refund, order: preview.order, duplicate: true };
    }
    const { refund, order } = preview;
    const lots = await this.store.transaction(tx => tx.listLotsByOrder(order.id));
    const totalGranted = lots.reduce((sum, lot) => sum + lot.amount, 0);
    if (totalGranted > 0) {
      const clawbackMicro = Math.floor((totalGranted * refund.amountMinor) / order.amountMinor);
      if (clawbackMicro > 0) {
        await this.billing.ledger.refundOrder({
          workspaceId: order.workspaceId,
          orderId: order.id,
          maxMicro: clawbackMicro,
          idempotencyKey: `refund-clawback:${refund.id}`,
          refType: 'refund',
          refId: refund.id,
        });
      }
    }
    const now = this.now();
    const updated = await this.store.transaction(async (tx) => {
      const freshRefund = await tx.getRefund(refund.id);
      if (!freshRefund) throw new BillingError('payment_not_found', 'Refund record not found.');
      if (freshRefund.status === 'succeeded') {
        const orderNow = await tx.getOrder(freshRefund.orderId);
        return { refund: freshRefund, order: orderNow!, duplicate: true };
      }
      const freshOrder = await tx.getOrder(freshRefund.orderId);
      if (!freshOrder) throw new BillingError('payment_not_found', 'Payment order not found for refund.');
      const nextRefund = await tx.updateRefund(freshRefund.id, {
        status: 'succeeded',
        ...(providerRefundId ? { providerRefundId } : {}),
        completedAt: now,
        failureReason: null,
      });
      const refundedMinor = Math.min(freshOrder.amountMinor, freshOrder.refundedMinor + freshRefund.amountMinor);
      const nextOrder = await tx.updateOrder(freshOrder.id, {
        refundedMinor,
        status: refundedMinor >= freshOrder.amountMinor ? 'refunded' : 'partial_refunded',
      });
      return { refund: nextRefund, order: nextOrder, duplicate: false };
    });
    if (!updated.duplicate && updated.order.purpose === 'subscription' && updated.order.refundedMinor >= updated.order.amountMinor) {
      try {
        await this.billing.cancelSubscription({
          workspaceId: updated.order.workspaceId,
          immediate: true,
          reason: 'payment_refunded',
        });
      } catch (error) {
        if (!(error instanceof BillingError)) throw error;
      }
    }
    if (this.notifications && !updated.duplicate) {
      try {
        await this.notifications.refundSucceeded({
          workspaceId: updated.order.workspaceId,
          userId: updated.order.userId,
          order: updated.order,
          refund: updated.refund,
        });
      } catch (error) {
        this.logger?.warn?.('Refund notification failed', {
          refundId: updated.refund.id,
          reason: safeErrorText(error),
        });
      }
    }
    return updated;
  }

  async listRefunds(workspaceId: string, options: { limit?: number; offset?: number } = {}): Promise<PaymentRefundRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    return this.store.transaction(tx => tx.listRefunds(workspaceId, { limit, offset }));
  }

  // -------------------------------------------------------------------------
  // Maintenance: timeout close, active polling, fulfillment and refund retries
  // -------------------------------------------------------------------------

  async runMaintenance(now = this.now()): Promise<PaymentMaintenanceResult> {
    const result: PaymentMaintenanceResult = {
      closedOrders: 0,
      polledOrders: 0,
      fulfilledOrders: 0,
      failedFulfillments: 0,
      refundsUpdated: 0,
    };
    const pending = await this.store.transaction(tx => tx.listOrdersByStatus('pending_pay'));
    for (const order of pending) {
      if (order.expiresAt.getTime() <= now.getTime()) {
        const provider = this.providers.get(order.provider);
        if (provider) {
          try {
            await provider.close(order.outTradeNo);
          } catch (error) {
            this.logger?.warn?.('Expired order close failed; will retry', { orderId: order.id, reason: safeErrorText(error) });
            continue;
          }
        }
        await this.store.transaction(async (tx) => {
          const fresh = await tx.getOrder(order.id);
          if (fresh && fresh.status === 'pending_pay') {
            await tx.updateOrder(fresh.id, {
              status: 'closed',
              metadata: { ...fresh.metadata, closeReason: 'expired' },
            });
          }
        });
        result.closedOrders += 1;
        continue;
      }
      const provider = this.providers.get(order.provider);
      if (!provider) continue;
      result.polledOrders += 1;
      try {
        const query = await provider.query(order.outTradeNo);
        if (query.status === 'paid') {
          if (query.paidAmountMinor !== undefined && query.paidAmountMinor !== order.amountMinor) {
            await this.store.transaction(tx => tx.updateOrder(order.id, {
              riskFlag: true,
              riskReason: 'amount_mismatch',
              metadata: { ...order.metadata, queryPaidAmountMinor: query.paidAmountMinor },
            }));
            continue;
          }
          await this.markOrderPaidFromQuery(order, query.providerTradeNo, query.paidAt);
        } else if (query.status === 'closed') {
          await this.store.transaction(async (tx) => {
            const fresh = await tx.getOrder(order.id);
            if (fresh && fresh.status === 'pending_pay') {
              await tx.updateOrder(fresh.id, {
                status: 'closed',
                metadata: { ...fresh.metadata, closeReason: 'provider_closed' },
              });
            }
          });
          result.closedOrders += 1;
        }
      } catch (error) {
        this.logger?.warn?.('Pending order poll failed', { orderId: order.id, reason: safeErrorText(error) });
      }
    }
    const created = await this.store.transaction(tx => tx.listOrdersByStatus('created'));
    for (const order of created) {
      if (order.expiresAt.getTime() <= now.getTime()) {
        await this.store.transaction(async (tx) => {
          const fresh = await tx.getOrder(order.id);
          if (fresh && fresh.status === 'created') {
            await tx.updateOrder(fresh.id, {
              status: 'closed',
              metadata: { ...fresh.metadata, closeReason: 'expired' },
            });
          }
        });
        result.closedOrders += 1;
      }
    }
    for (const status of ['paid', 'fulfill_failed']) {
      const orders = await this.store.transaction(tx => tx.listOrdersByStatus(status));
      for (const order of orders) {
        try {
          const fulfilled = await this.fulfillOrder(order.id);
          if (!fulfilled.duplicate) result.fulfilledOrders += 1;
        } catch (error) {
          result.failedFulfillments += 1;
          if (order.status !== 'fulfill_failed') {
            await this.store.transaction(tx => tx.updateOrder(order.id, {
              status: 'fulfill_failed',
              metadata: { ...order.metadata, lastFulfillError: safeErrorText(error) },
            })).catch(() => undefined);
          }
          this.logger?.warn?.('Order fulfillment retry failed', { orderId: order.id, reason: safeErrorText(error) });
        }
      }
    }
    const processingRefunds = await this.store.transaction(tx => tx.listRefundsByStatus('processing'));
    for (const refund of processingRefunds) {
      const order = await this.store.transaction(tx => tx.getOrder(refund.orderId));
      const provider = order ? this.providers.get(order.provider) : undefined;
      if (!provider?.queryRefund) continue;
      try {
        const query = await provider.queryRefund(refund.outRefundNo);
        if (query.status === 'success') {
          await this.finalizeRefund(refund.id, query.providerRefundId);
          result.refundsUpdated += 1;
        } else if (query.status === 'failed') {
          await this.store.transaction(tx => tx.updateRefund(refund.id, {
            status: 'failed',
            failureReason: query.failureReason ?? 'provider_refund_failed',
            completedAt: now,
          }));
          result.refundsUpdated += 1;
        }
      } catch (error) {
        this.logger?.warn?.('Refund query failed', { refundId: refund.id, reason: safeErrorText(error) });
      }
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------

  async runReconcile(input: { billDate: string; provider?: string }): Promise<ReconcileResult> {
    return runPaymentReconcile(
      { store: this.store, providers: this.providers, ...(this.logger ? { logger: this.logger } : {}) },
      input,
    );
  }

  async listReconcileDiffs(filter: { billDate?: string; provider?: string; limit?: number; offset?: number } = {}) {
    return this.store.transaction(tx => tx.listReconcileDiffs(filter));
  }

  // -------------------------------------------------------------------------
  // Invoices
  // -------------------------------------------------------------------------

  async requestInvoice(input: {
    workspaceId: string;
    userId: string;
    orderId: string;
    title: string;
    taxNo: string;
    email: string;
  }): Promise<InvoiceRequestRow> {
    const title = input.title?.trim();
    const taxNo = input.taxNo?.trim();
    const email = input.email?.trim();
    if (!title || title.length > 200) throw new BillingError('invalid_billing_argument', 'Invoice title is required.');
    if (!taxNo || !/^[A-Za-z0-9]{6,32}$/.test(taxNo)) {
      throw new BillingError('invalid_billing_argument', 'A valid taxpayer identification number is required.');
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BillingError('invalid_billing_argument', 'A valid invoice email is required.');
    }
    const order = await this.getOrderForWorkspace(input.workspaceId, input.orderId);
    if (!['paid', 'fulfilled', 'partial_refunded'].includes(order.status)) {
      throw new BillingError('order_not_payable', 'Only paid orders can request an invoice.');
    }
    return this.store.transaction(tx => tx.insertInvoiceRequest({
      workspaceId: input.workspaceId,
      userId: input.userId,
      orderId: order.id,
      title,
      taxNo,
      email,
      amountMinor: order.amountMinor - order.refundedMinor,
      status: 'requested',
    }));
  }

  async listInvoices(workspaceId: string, options: { limit?: number; offset?: number } = {}): Promise<InvoiceRequestRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    return this.store.transaction(tx => tx.listInvoiceRequests(workspaceId, { limit, offset }));
  }

  async updateInvoice(input: {
    workspaceId?: string;
    invoiceId: string;
    status: 'requested' | 'processing' | 'issued' | 'rejected';
    invoiceNo?: string;
    downloadUrl?: string;
    note?: string;
  }): Promise<InvoiceRequestRow> {
    if (!['requested', 'processing', 'issued', 'rejected'].includes(input.status)) {
      throw new BillingError('invalid_billing_argument', 'Invalid invoice status.');
    }
    return this.store.transaction(async (tx) => {
      const invoice = await tx.getInvoiceRequest(input.invoiceId);
      if (!invoice || (input.workspaceId && invoice.workspaceId !== input.workspaceId)) {
        throw new BillingError('payment_not_found', 'Invoice request not found.');
      }
      const invoiceNo = input.invoiceNo?.trim();
      const downloadUrl = input.downloadUrl?.trim();
      if (input.status === 'issued' && !invoiceNo) {
        throw new BillingError('invalid_billing_argument', 'Issued invoices require an invoice number.');
      }
      return tx.updateInvoiceRequest(invoice.id, {
        status: input.status,
        ...(invoiceNo !== undefined ? { invoiceNo: invoiceNo || null } : {}),
        ...(downloadUrl !== undefined ? { downloadUrl: downloadUrl || null } : {}),
        ...(input.note !== undefined ? { note: input.note.trim() || null } : {}),
      });
    });
  }

  async getInvoice(workspaceId: string, invoiceId: string): Promise<InvoiceRequestRow> {
    const invoice = await this.store.transaction(tx => tx.getInvoiceRequest(invoiceId));
    if (!invoice || invoice.workspaceId !== workspaceId) {
      throw new BillingError('payment_not_found', 'Invoice request not found.');
    }
    return invoice;
  }
}

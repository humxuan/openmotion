import type {
  PaymentOrderItemRow, PaymentOrderRow, PaymentRefundRow, PlanRow, SubscriptionRow,
} from './store.ts';

/** Lifecycle hook implemented by `NotificationService` (S6) and injected into billing. */
export interface BillingLifecycleNotifier {
  creditExpiryReminder(input: {
    workspaceId: string;
    lotId: string;
    remainingMicro: number;
    expiresAt: Date | null;
    daysLeft: number;
  }): Promise<void>;
  renewalReminder(input: {
    workspaceId: string;
    subscription: SubscriptionRow;
    plan: PlanRow | null;
  }): Promise<void>;
  creditsLow(input: {
    workspaceId: string;
    availableMicro: number;
    userId?: string | null;
  }): Promise<void>;
}

/** Lifecycle hook implemented by `NotificationService` and injected into PaymentsService. */
export interface PaymentNotificationPort {
  paymentSucceeded(input: {
    workspaceId: string;
    userId: string;
    order: PaymentOrderRow;
    items: PaymentOrderItemRow[];
  }): Promise<void>;
  refundSucceeded(input: {
    workspaceId: string;
    userId?: string | null;
    order: PaymentOrderRow;
    refund: PaymentRefundRow;
  }): Promise<void>;
}

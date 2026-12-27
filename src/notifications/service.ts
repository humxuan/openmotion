import { CloudError } from '../contracts/errors.ts';
import type { AppConfig } from '../infra/config.ts';
import type { BillingLifecycleNotifier, PaymentNotificationPort } from '../billing/notifier.ts';
import type {
  PaymentOrderItemRow, PaymentOrderRow, PaymentRefundRow, PlanRow, SubscriptionRow,
} from '../billing/store.ts';
import { creditsToMicro } from '../billing/units.ts';
import type { Mailer, SmtpMessage } from './mailer.ts';
import {
  OPTOUT_NOTIFICATION_TYPES, isNotificationType, isOptOutCategory, isTransactionalNotification,
  type NotificationType,
} from './types.ts';
import { formatCreditCount, renderEmailTemplate, type EmailLocale } from './templates.ts';
import type {
  ListNotificationsOptions, ListOutboxOptions, MailOutboxRow, NotificationPreferenceRow,
  NotificationRow, NotificationStore,
} from './store.ts';

export type NotificationConfig = Partial<Pick<AppConfig,
  | 'SITE_NAME' | 'SITE_ORIGIN' | 'SITE_SUPPORT_EMAIL' | 'APP_PUBLIC_ORIGIN' | 'BILLING_CURRENCY'
  | 'NOTIFICATION_OUTBOX_BATCH_SIZE' | 'NOTIFICATION_OUTBOX_MAX_ATTEMPTS'
  | 'NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS'
>>;

export interface NotificationRecipient {
  readonly email?: string | null;
  readonly displayName?: string | null;
  readonly locale?: string | null;
}

export interface ResolvedOwner extends NotificationRecipient {
  readonly userId: string;
}

export interface NotificationResolvers {
  resolveUser?: (workspaceId: string, userId: string) => Promise<NotificationRecipient | null>;
  resolveWorkspaceOwner?: (workspaceId: string) => Promise<ResolvedOwner | null>;
  resolveWorkspaceName?: (workspaceId: string) => Promise<string | null>;
}

export interface NotificationServiceOptions {
  readonly store: NotificationStore;
  readonly mailer: Mailer;
  readonly config?: NotificationConfig;
  readonly now?: () => Date;
  readonly resolvers?: NotificationResolvers;
}

export interface NotifyInput {
  workspaceId: string;
  userId?: string | null;
  email?: string | null;
  locale?: string | null;
  type: NotificationType;
  templateVars?: Record<string, unknown>;
  workspaceName?: string | null;
  dedupeKey?: string;
  /** Explicitly skip the in-app entry (used for email-only invitation delivery). */
  inApp?: boolean;
}

export interface NotifyResult {
  notification: NotificationRow | null;
  outbox: MailOutboxRow | null;
  channels: { inApp: boolean; email: boolean };
  skipped?: 'preference' | 'no_recipient_email';
}

export interface DispatchOutboxResult {
  scanned: number;
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  resetStuck: number;
}

export interface NotificationPreferencesView {
  category: NotificationType;
  emailEnabled: boolean;
  inAppEnabled: boolean;
  transactional: false;
}

const SENSITIVE_KEY_RE = /token|secret|password|pass|key|accepturl/i;

/** Strip secrets/tokens before persisting notification metadata for display. */
export function sanitizeNotificationPayload(vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(vars)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 300);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

function stringField(vars: Record<string, unknown>, key: string): string {
  const value = vars[key];
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

function numberField(vars: Record<string, unknown>, key: string): number | undefined {
  const value = vars[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

export class NotificationService implements BillingLifecycleNotifier, PaymentNotificationPort {
  readonly store: NotificationStore;
  private readonly mailer: Mailer;
  private readonly config: NotificationConfig;
  private readonly nowFn: () => Date;
  private readonly resolvers: NotificationResolvers;

  constructor(options: NotificationServiceOptions) {
    this.store = options.store;
    this.mailer = options.mailer;
    this.config = options.config ?? {};
    this.nowFn = options.now ?? (() => new Date());
    this.resolvers = options.resolvers ?? {};
  }

  private now(): Date {
    return this.nowFn();
  }

  private siteName(): string {
    return this.config.SITE_NAME?.trim() || 'OpenMotion';
  }

  private siteOrigin(): string {
    return (this.config.SITE_ORIGIN ?? this.config.APP_PUBLIC_ORIGIN ?? '').replace(/\/+$/, '');
  }

  private baseVars(): { siteName: string; siteOrigin: string; supportEmail?: string } {
    const supportEmail = this.config.SITE_SUPPORT_EMAIL?.trim();
    return {
      siteName: this.siteName(),
      siteOrigin: this.siteOrigin(),
      ...(supportEmail ? { supportEmail } : {}),
    };
  }

  private async workspaceNameFor(workspaceId: string, explicit?: string | null): Promise<string | undefined> {
    if (explicit) return explicit;
    if (!this.resolvers.resolveWorkspaceName) return undefined;
    try {
      const name = await this.resolvers.resolveWorkspaceName(workspaceId);
      return name ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async recipientFor(workspaceId: string, userId?: string | null, explicitEmail?: string | null): Promise<NotificationRecipient | null> {
    let base: NotificationRecipient | null = null;
    if (userId && this.resolvers.resolveUser) {
      try {
        base = await this.resolvers.resolveUser(workspaceId, userId);
      } catch {
        base = null;
      }
    }
    if (!base && explicitEmail) return { email: explicitEmail };
    if (!base) return null;
    return {
      ...base,
      ...(explicitEmail ? { email: explicitEmail } : {}),
    };
  }

  private async ownerFor(workspaceId: string): Promise<ResolvedOwner | null> {
    if (!this.resolvers.resolveWorkspaceOwner) return null;
    try {
      return await this.resolvers.resolveWorkspaceOwner(workspaceId);
    } catch {
      return null;
    }
  }

  async notify(input: NotifyInput): Promise<NotifyResult> {
    if (!isNotificationType(input.type)) {
      throw new CloudError('INVALID_ARGUMENT', `Unknown notification type '${String(input.type)}'.`);
    }
    const transactional = isTransactionalNotification(input.type);
    const templateVars = input.templateVars ?? {};
    const workspaceName = await this.workspaceNameFor(input.workspaceId, (input.workspaceName ?? stringField(templateVars, 'workspaceName')) || null);

    let inAppAllowed = true;
    let emailAllowed = true;
    if (!transactional && input.userId) {
      const prefs = await this.store.listPreferences(input.workspaceId, input.userId);
      const pref = prefs.find(row => row.category === input.type);
      if (pref) {
        inAppAllowed = pref.inAppEnabled;
        emailAllowed = pref.emailEnabled;
      }
    }

    const recipient = await this.recipientFor(input.workspaceId, input.userId, input.email);
    const locale: EmailLocale = (input.locale ?? recipient?.locale ?? 'zh-CN').toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
    const rendered = renderEmailTemplate(
      input.type,
      {
        ...this.baseVars(),
        ...(workspaceName ? { workspaceName } : {}),
        ...templateVars,
      } as Parameters<typeof renderEmailTemplate>[1],
      locale,
    );
    const payload = sanitizeNotificationPayload(templateVars);
    const dedupeKey = input.dedupeKey?.trim() || undefined;

    let notification: NotificationRow | null = null;
    let outbox: MailOutboxRow | null = null;

    const wantInApp = input.inApp !== false && Boolean(input.userId) && input.type !== 'invitation' && (transactional || inAppAllowed);
    if (wantInApp && input.userId) {
      const inserted = await this.store.insertNotification({
        workspaceId: input.workspaceId,
        userId: input.userId,
        type: input.type,
        title: rendered.subject,
        body: rendered.text.slice(0, 1000),
        payload,
        ...(dedupeKey ? { dedupeKey } : {}),
      });
      notification = inserted.row;
    }

    const toEmail = recipient?.email?.trim();
    const wantEmail = emailAllowed && Boolean(toEmail);
    if (wantEmail && toEmail) {
      const inserted = await this.store.insertOutbox({
        workspaceId: input.workspaceId,
        ...(input.userId ? { userId: input.userId } : {}),
        toEmail,
        template: input.type,
        locale,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        payload,
        status: 'pending',
        attempts: 0,
        maxAttempts: Math.max(1, this.config.NOTIFICATION_OUTBOX_MAX_ATTEMPTS ?? 5),
        nextAttemptAt: this.now(),
        ...(dedupeKey ? { dedupeKey: `${dedupeKey}:email` } : {}),
      });
      outbox = inserted.row;
    }

    const result: NotifyResult = {
      notification,
      outbox,
      channels: { inApp: Boolean(notification), email: Boolean(outbox) },
    };
    if (!notification && !outbox) {
      if (!wantEmail && !toEmail) result.skipped = 'no_recipient_email';
      else if (!transactional && !inAppAllowed && !emailAllowed) result.skipped = 'preference';
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Domain helpers (called by admin routes, billing and payments)
  // -------------------------------------------------------------------------

  async notifyInvitation(input: {
    workspaceId: string;
    email: string;
    role: string;
    inviterName: string;
    workspaceName?: string | null;
    token: string;
    expiresAt: Date;
    locale?: string | null;
  }): Promise<NotifyResult> {
    const acceptUrl = `${this.siteOrigin()}/invitations/accept?token=${encodeURIComponent(input.token)}`;
    return this.notify({
      workspaceId: input.workspaceId,
      email: input.email,
      type: 'invitation',
      inApp: false,
      ...(input.locale ? { locale: input.locale } : {}),
      ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
      templateVars: {
        inviterName: input.inviterName,
        role: input.role,
        acceptUrl,
        expiresAt: input.expiresAt.toISOString(),
      },
    });
  }

  async paymentSucceeded(input: {
    workspaceId: string;
    userId: string;
    order: PaymentOrderRow;
    items: PaymentOrderItemRow[];
  }): Promise<void> {
    let creditsMicro = 0;
    for (const item of input.items) {
      const result = item.fulfillResult as Record<string, unknown> | null;
      if (result && typeof result.credits === 'number' && Number.isFinite(result.credits)) {
        creditsMicro += result.credits;
      }
    }
    await this.notify({
      workspaceId: input.workspaceId,
      userId: input.userId,
      type: 'payment_succeeded',
      dedupeKey: `payment:${input.order.id}`,
      templateVars: {
        productName: input.order.subject,
        outTradeNo: input.order.outTradeNo,
        amountMinor: input.order.amountMinor,
        currency: input.order.currency,
        paidAt: (input.order.paidAt ?? this.now()).toISOString(),
        ...(creditsMicro > 0 ? { credits: creditsMicro / 1_000_000 } : {}),
      },
    });
  }

  async refundSucceeded(input: {
    workspaceId: string;
    userId?: string | null;
    order: PaymentOrderRow;
    refund: PaymentRefundRow;
  }): Promise<void> {
    await this.notify({
      workspaceId: input.workspaceId,
      ...(input.userId ? { userId: input.userId } : {}),
      type: 'refund_succeeded',
      dedupeKey: `refund:${input.refund.id}`,
      templateVars: {
        outTradeNo: input.order.outTradeNo,
        outRefundNo: input.refund.outRefundNo,
        amountMinor: input.refund.amountMinor,
        currency: input.order.currency,
        completedAt: (input.refund.completedAt ?? this.now()).toISOString(),
      },
    });
  }

  async creditsLow(input: {
    workspaceId: string;
    availableMicro: number;
    userId?: string | null;
  }): Promise<void> {
    const thresholdCredits = this.config.NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS ?? 10;
    const availableCredits = input.availableMicro / 1_000_000;
    if (thresholdCredits <= 0 || availableCredits > thresholdCredits) return;
    const owner = input.userId ? null : await this.ownerFor(input.workspaceId);
    const userId = input.userId ?? owner?.userId ?? null;
    const now = this.now();
    const dayKey = now.toISOString().slice(0, 10);
    await this.notify({
      workspaceId: input.workspaceId,
      ...(userId ? { userId } : {}),
      type: 'credits_low',
      dedupeKey: `credits-low:${input.workspaceId}:${dayKey}`,
      templateVars: {
        availableCredits: Math.max(0, availableCredits),
        thresholdCredits,
        topUpUrl: `${this.siteOrigin()}/saas`,
      },
    });
  }

  async creditExpiryReminder(input: {
    workspaceId: string;
    lotId: string;
    remainingMicro: number;
    expiresAt: Date | null;
    daysLeft: number;
  }): Promise<void> {
    if (!input.expiresAt) return;
    const owner = await this.ownerFor(input.workspaceId);
    await this.notify({
      workspaceId: input.workspaceId,
      ...(owner ? { userId: owner.userId } : {}),
      type: 'credit_expiry',
      dedupeKey: `credit-expiry:${input.lotId}:${input.expiresAt.toISOString()}`,
      templateVars: {
        credits: input.remainingMicro / 1_000_000,
        expiresAt: input.expiresAt.toISOString(),
        daysLeft: input.daysLeft,
        topUpUrl: `${this.siteOrigin()}/saas`,
      },
    });
  }

  async renewalReminder(input: {
    workspaceId: string;
    subscription: SubscriptionRow;
    plan: PlanRow | null;
  }): Promise<void> {
    const owner = await this.ownerFor(input.workspaceId);
    const planName = input.plan?.name ?? 'Plan';
    const amountMinor = input.plan
      ? (input.subscription.billingCycle === 'year'
          ? input.plan.yearlyPriceCnyMinor ?? input.plan.priceCnyMinor * 12
          : input.plan.priceCnyMinor)
      : undefined;
    await this.notify({
      workspaceId: input.workspaceId,
      ...(owner ? { userId: owner.userId } : {}),
      type: 'renewal_reminder',
      dedupeKey: `renewal:${input.subscription.id}:${input.subscription.currentPeriodEnd.toISOString()}`,
      templateVars: {
        planName,
        planCode: input.plan?.code,
        periodEnd: input.subscription.currentPeriodEnd.toISOString(),
        ...(amountMinor !== undefined
          ? { amountMinor, currency: this.config.BILLING_CURRENCY ?? 'CNY' }
          : {}),
        renewUrl: `${this.siteOrigin()}/saas`,
      },
    });
  }

  // -------------------------------------------------------------------------
  // In-app notification center + preferences
  // -------------------------------------------------------------------------

  async listNotifications(workspaceId: string, userId: string, options: Partial<ListNotificationsOptions> = {}): Promise<{
    items: NotificationRow[];
    unreadCount: number;
    limit: number;
    offset: number;
  }> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 30)), 100);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const [items, unreadCount] = await Promise.all([
      this.store.listNotifications(workspaceId, userId, {
        limit,
        offset,
        ...(options.unreadOnly ? { unreadOnly: true } : {}),
      }),
      this.store.countUnread(workspaceId, userId),
    ]);
    return { items, unreadCount, limit, offset };
  }

  async countUnread(workspaceId: string, userId: string): Promise<number> {
    return this.store.countUnread(workspaceId, userId);
  }

  async markRead(workspaceId: string, userId: string, id: string): Promise<NotificationRow | null> {
    return this.store.markNotificationRead(id, workspaceId, userId, this.now());
  }

  async markAllRead(workspaceId: string, userId: string): Promise<number> {
    return this.store.markAllNotificationsRead(workspaceId, userId, this.now());
  }

  async getPreferences(workspaceId: string, userId: string): Promise<NotificationPreferencesView[]> {
    const stored = await this.store.listPreferences(workspaceId, userId);
    const byCategory = new Map(stored.map(row => [row.category, row]));
    return OPTOUT_NOTIFICATION_TYPES.map(category => {
      const row = byCategory.get(category);
      return {
        category,
        emailEnabled: row?.emailEnabled ?? true,
        inAppEnabled: row?.inAppEnabled ?? true,
        transactional: false as const,
      };
    });
  }

  async updatePreferences(
    workspaceId: string,
    userId: string,
    updates: Array<{ category: string; emailEnabled?: boolean; inAppEnabled?: boolean }>,
  ): Promise<NotificationPreferencesView[]> {
    for (const update of updates) {
      if (!isOptOutCategory(update.category)) {
        throw new CloudError(
          'INVALID_ARGUMENT',
          'Only non-transactional notification categories can be configured.',
          { details: { category: update.category, allowed: OPTOUT_NOTIFICATION_TYPES } },
        );
      }
      if (update.emailEnabled !== undefined && typeof update.emailEnabled !== 'boolean') {
        throw new CloudError('INVALID_ARGUMENT', 'emailEnabled must be a boolean.');
      }
      if (update.inAppEnabled !== undefined && typeof update.inAppEnabled !== 'boolean') {
        throw new CloudError('INVALID_ARGUMENT', 'inAppEnabled must be a boolean.');
      }
      await this.store.upsertPreference({
        workspaceId,
        userId,
        category: update.category,
        ...(update.emailEnabled !== undefined ? { emailEnabled: update.emailEnabled } : {}),
        ...(update.inAppEnabled !== undefined ? { inAppEnabled: update.inAppEnabled } : {}),
        updatedAt: this.now(),
      });
    }
    return this.getPreferences(workspaceId, userId);
  }

  // -------------------------------------------------------------------------
  // Outbox dispatch (durable retry queue; invoked by timer or tests)
  // -------------------------------------------------------------------------

  async dispatchOutbox(options: { limit?: number } = {}): Promise<DispatchOutboxResult> {
    const now = this.now();
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? this.config.NOTIFICATION_OUTBOX_BATCH_SIZE ?? 20)), 200);
    const resetStuck = await this.store.resetStuckOutbox(new Date(now.getTime() - 10 * 60_000), now);
    const due = await this.store.listDueOutbox(now, limit);
    const result: DispatchOutboxResult = { scanned: due.length, claimed: 0, sent: 0, retried: 0, failed: 0, resetStuck };
    for (const candidate of due) {
      const row = await this.store.claimOutbox(candidate.id, now);
      if (!row) continue;
      result.claimed += 1;
      const message: SmtpMessage = {
        to: row.toEmail,
        subject: row.subject,
        text: row.text,
        html: row.html,
        headers: {
          'Auto-Submitted': 'auto-generated',
          ...(!isTransactionalNotification(row.template as NotificationType)
            ? { 'List-Unsubscribe': `<mailto:${this.config.SITE_SUPPORT_EMAIL ?? 'support@localhost'}?subject=unsubscribe>` }
            : {}),
        },
      };
      try {
        const sent = await this.mailer.send(message);
        await this.store.markOutboxSent(row.id, sent.messageId, now);
        result.sent += 1;
      } catch (error) {
        const messageText = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 300) : 'mail delivery failed';
        const terminal = row.attempts >= row.maxAttempts;
        const delayMs = Math.min(60 * 60_000, 60_000 * 2 ** Math.max(0, row.attempts - 1));
        await this.store.rescheduleOutbox(
          row.id,
          {
            error: messageText || 'mail delivery failed',
            nextAttemptAt: terminal ? null : new Date(now.getTime() + delayMs),
            terminal,
          },
          now,
        );
        if (terminal) result.failed += 1;
        else result.retried += 1;
      }
    }
    return result;
  }

  async listOutbox(options: Partial<ListOutboxOptions> = {}): Promise<MailOutboxRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    return this.store.listOutbox({
      limit,
      offset,
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.status ? { status: options.status } : {}),
    });
  }
}

// Re-export small helpers so route/admin code can format consistently.
export { formatCreditCount, creditsToMicro };
export type { PlanRow, SubscriptionRow, PaymentOrderRow, PaymentRefundRow };

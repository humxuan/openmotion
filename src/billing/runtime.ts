import type { AppConfig } from '../infra/config.ts';
import type { Database } from '../db/client.ts';
import { BillingService } from './service.ts';
import type { BillingLifecycleNotifier } from './notifier.ts';
import { createPostgresBillingStore } from './pg-store.ts';

export type BillingConfig = Partial<Pick<AppConfig,
  | 'BILLING_CURRENCY' | 'BILLING_GRACE_DAYS' | 'BILLING_DEFAULT_PLAN'
  | 'BILLING_PRORATION_MODE' | 'CREDIT_EXPIRY_REMIND_DAYS' | 'CREDIT_PLAN_GRANT_ROLLOVER'
  | 'PROVIDER_DAILY_SPEND_CAP_MINOR' | 'PROVIDER_KILL_SWITCH' | 'AGENT_HOLD_CREDITS'
  | 'RENEWAL_REMIND_DAYS'
>>;

export interface BillingRuntimeOptions {
  readonly notifier?: BillingLifecycleNotifier;
  readonly now?: () => Date;
}

export function parseExpiryRemindDays(raw: string | undefined): number[] {
  if (!raw?.trim()) return [7, 3, 1];
  const days = raw
    .split(',')
    .map(part => Number(part.trim()))
    .filter(value => Number.isFinite(value) && value > 0)
    .map(value => Math.floor(value));
  return days.length > 0 ? days : [7, 3, 1];
}

export function createBillingServiceForDb(
  db: Database,
  config: BillingConfig = {},
  options: BillingRuntimeOptions = {},
): BillingService {
  return new BillingService({
    store: createPostgresBillingStore(db),
    ...(config.BILLING_DEFAULT_PLAN ? { defaultPlanCode: config.BILLING_DEFAULT_PLAN } : {}),
    ...(config.BILLING_CURRENCY ? { currency: config.BILLING_CURRENCY } : {}),
    ...(config.PROVIDER_DAILY_SPEND_CAP_MINOR !== undefined
      ? { providerDailySpendCapMinor: config.PROVIDER_DAILY_SPEND_CAP_MINOR }
      : {}),
    ...(config.PROVIDER_KILL_SWITCH !== undefined ? { providerKillSwitch: config.PROVIDER_KILL_SWITCH } : {}),
    ...(config.BILLING_GRACE_DAYS !== undefined ? { graceDays: config.BILLING_GRACE_DAYS } : {}),
    ...(config.CREDIT_EXPIRY_REMIND_DAYS !== undefined
      ? { expiryRemindDays: parseExpiryRemindDays(config.CREDIT_EXPIRY_REMIND_DAYS) }
      : {}),
    ...(config.RENEWAL_REMIND_DAYS !== undefined ? { renewalRemindDays: config.RENEWAL_REMIND_DAYS } : {}),
    ...(config.AGENT_HOLD_CREDITS !== undefined
      ? { agentHoldMicro: Math.round(config.AGENT_HOLD_CREDITS * 1_000_000) }
      : {}),
    ...(options.notifier ? { notifier: options.notifier } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

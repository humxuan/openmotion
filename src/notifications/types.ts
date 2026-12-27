/**
 * Notification types used by the self-hosted SaaS layer (S6).
 *
 * Transactional messages (invitation, payment, refund) are always delivered and
 * cannot be opted out of. Lifecycle reminders (renewal, low credits, credit expiry)
 * respect per-user `notification_preferences` for both email and in-app channels.
 */
export const NOTIFICATION_TYPES = [
  'invitation',
  'payment_succeeded',
  'renewal_reminder',
  'credits_low',
  'refund_succeeded',
  'credit_expiry',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const TRANSACTIONAL_NOTIFICATION_TYPES: readonly NotificationType[] = [
  'invitation',
  'payment_succeeded',
  'refund_succeeded',
] as const;

export const OPTOUT_NOTIFICATION_TYPES: readonly NotificationType[] = [
  'renewal_reminder',
  'credits_low',
  'credit_expiry',
] as const;

export function isTransactionalNotification(type: NotificationType): boolean {
  return TRANSACTIONAL_NOTIFICATION_TYPES.includes(type);
}

export function isNotificationType(value: unknown): value is NotificationType {
  return typeof value === 'string' && (NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isOptOutCategory(value: unknown): value is NotificationType {
  return typeof value === 'string' && (OPTOUT_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export interface NotificationTemplateVars {
  siteName: string;
  siteOrigin: string;
  supportEmail?: string;
  workspaceName?: string;
  [key: string]: string | number | undefined;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface MailOutboxClaimResult {
  claimed: boolean;
}

export type MailOutboxStatus = 'pending' | 'sending' | 'sent' | 'failed';

import { randomUUID } from 'node:crypto';
import type {
  mailOutbox, notificationPreferences, notifications,
} from '../db/schema/saas/ops.ts';

export type NotificationRow = typeof notifications.$inferSelect;
export type NewNotification = Partial<NotificationRow> & Pick<NotificationRow, 'workspaceId' | 'userId' | 'type' | 'title'>;
export type NotificationPreferenceRow = typeof notificationPreferences.$inferSelect;
export type NewNotificationPreference = Partial<NotificationPreferenceRow> & Pick<NotificationPreferenceRow, 'workspaceId' | 'userId' | 'category'>;
export type MailOutboxRow = typeof mailOutbox.$inferSelect;
export type NewMailOutbox = Partial<MailOutboxRow> & Pick<MailOutboxRow, 'toEmail' | 'template' | 'subject' | 'html' | 'text'>;

export interface ListNotificationsOptions {
  limit: number;
  offset: number;
  unreadOnly?: boolean;
}

export interface ListOutboxOptions {
  workspaceId?: string;
  status?: string;
  limit: number;
  offset: number;
}

export interface NotificationStore {
  readonly kind: 'memory' | 'postgres';
  insertNotification(values: NewNotification): Promise<{ inserted: boolean; row: NotificationRow }>;
  getNotificationByDedupeKey(dedupeKey: string): Promise<NotificationRow | null>;
  listNotifications(workspaceId: string, userId: string, options: ListNotificationsOptions): Promise<NotificationRow[]>;
  countUnread(workspaceId: string, userId: string): Promise<number>;
  markNotificationRead(id: string, workspaceId: string, userId: string, at: Date): Promise<NotificationRow | null>;
  markAllNotificationsRead(workspaceId: string, userId: string, at: Date): Promise<number>;
  listPreferences(workspaceId: string, userId: string): Promise<NotificationPreferenceRow[]>;
  upsertPreference(values: NewNotificationPreference): Promise<NotificationPreferenceRow>;
  insertOutbox(values: NewMailOutbox): Promise<{ inserted: boolean; row: MailOutboxRow }>;
  getOutbox(id: string): Promise<MailOutboxRow | null>;
  getOutboxByDedupeKey(dedupeKey: string): Promise<MailOutboxRow | null>;
  listDueOutbox(now: Date, limit: number): Promise<MailOutboxRow[]>;
  claimOutbox(id: string, now: Date): Promise<MailOutboxRow | null>;
  markOutboxSent(id: string, messageId: string, now: Date): Promise<MailOutboxRow | null>;
  rescheduleOutbox(id: string, input: { error: string; nextAttemptAt: Date | null; terminal: boolean }, now: Date): Promise<MailOutboxRow | null>;
  resetStuckOutbox(lockedBefore: Date, now: Date): Promise<number>;
  listOutbox(options: ListOutboxOptions): Promise<MailOutboxRow[]>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryNotificationStore implements NotificationStore {
  readonly kind = 'memory' as const;
  private readonly notifications: NotificationRow[] = [];
  private readonly preferences: NotificationPreferenceRow[] = [];
  private readonly outbox: MailOutboxRow[] = [];

  async insertNotification(values: NewNotification): Promise<{ inserted: boolean; row: NotificationRow }> {
    if (values.dedupeKey) {
      const existing = this.notifications.find(row => row.dedupeKey === values.dedupeKey);
      if (existing) return { inserted: false, row: clone(existing) };
    }
    const row: NotificationRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      userId: values.userId,
      type: values.type,
      title: values.title,
      body: values.body ?? null,
      payload: (values.payload ?? {}) as Record<string, unknown>,
      readAt: values.readAt ?? null,
      dedupeKey: values.dedupeKey ?? null,
      createdAt: values.createdAt ?? new Date(),
    };
    this.notifications.push(row);
    return { inserted: true, row: clone(row) };
  }

  async getNotificationByDedupeKey(dedupeKey: string): Promise<NotificationRow | null> {
    const row = this.notifications.find(item => item.dedupeKey === dedupeKey);
    return row ? clone(row) : null;
  }

  async listNotifications(workspaceId: string, userId: string, options: ListNotificationsOptions): Promise<NotificationRow[]> {
    return clone(
      this.notifications
        .filter(row => row.workspaceId === workspaceId && row.userId === userId)
        .filter(row => (options.unreadOnly ? row.readAt === null : true))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(options.offset, options.offset + options.limit),
    );
  }

  async countUnread(workspaceId: string, userId: string): Promise<number> {
    return this.notifications.filter(row =>
      row.workspaceId === workspaceId && row.userId === userId && row.readAt === null).length;
  }

  async markNotificationRead(id: string, workspaceId: string, userId: string, at: Date): Promise<NotificationRow | null> {
    const row = this.notifications.find(item =>
      item.id === id && item.workspaceId === workspaceId && item.userId === userId);
    if (!row) return null;
    if (!row.readAt) row.readAt = at;
    return clone(row);
  }

  async markAllNotificationsRead(workspaceId: string, userId: string, at: Date): Promise<number> {
    let count = 0;
    for (const row of this.notifications) {
      if (row.workspaceId === workspaceId && row.userId === userId && row.readAt === null) {
        row.readAt = at;
        count += 1;
      }
    }
    return count;
  }

  async listPreferences(workspaceId: string, userId: string): Promise<NotificationPreferenceRow[]> {
    return clone(this.preferences.filter(row => row.workspaceId === workspaceId && row.userId === userId));
  }

  async upsertPreference(values: NewNotificationPreference): Promise<NotificationPreferenceRow> {
    const existing = this.preferences.find(row =>
      row.workspaceId === values.workspaceId && row.userId === values.userId && row.category === values.category);
    const stamp = values.updatedAt ?? new Date();
    if (existing) {
      if (values.emailEnabled !== undefined) existing.emailEnabled = values.emailEnabled;
      if (values.inAppEnabled !== undefined) existing.inAppEnabled = values.inAppEnabled;
      existing.updatedAt = stamp;
      return clone(existing);
    }
    const row: NotificationPreferenceRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      userId: values.userId,
      category: values.category,
      emailEnabled: values.emailEnabled ?? true,
      inAppEnabled: values.inAppEnabled ?? true,
      createdAt: values.createdAt ?? stamp,
      updatedAt: stamp,
    };
    this.preferences.push(row);
    return clone(row);
  }

  async insertOutbox(values: NewMailOutbox): Promise<{ inserted: boolean; row: MailOutboxRow }> {
    if (values.dedupeKey) {
      const existing = this.outbox.find(row => row.dedupeKey === values.dedupeKey);
      if (existing) return { inserted: false, row: clone(existing) };
    }
    const stamp = values.createdAt ?? new Date();
    const row: MailOutboxRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId ?? null,
      userId: values.userId ?? null,
      toEmail: values.toEmail,
      template: values.template,
      locale: values.locale ?? 'zh-CN',
      subject: values.subject,
      html: values.html,
      text: values.text,
      payload: (values.payload ?? {}) as Record<string, unknown>,
      status: values.status ?? 'pending',
      attempts: values.attempts ?? 0,
      maxAttempts: values.maxAttempts ?? 5,
      nextAttemptAt: values.nextAttemptAt ?? stamp,
      lockedAt: values.lockedAt ?? null,
      lastError: values.lastError ?? null,
      messageId: values.messageId ?? null,
      dedupeKey: values.dedupeKey ?? null,
      sentAt: values.sentAt ?? null,
      createdAt: stamp,
      updatedAt: values.updatedAt ?? stamp,
    };
    this.outbox.push(row);
    return { inserted: true, row: clone(row) };
  }

  async getOutbox(id: string): Promise<MailOutboxRow | null> {
    const row = this.outbox.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async getOutboxByDedupeKey(dedupeKey: string): Promise<MailOutboxRow | null> {
    const row = this.outbox.find(item => item.dedupeKey === dedupeKey);
    return row ? clone(row) : null;
  }

  async listDueOutbox(now: Date, limit: number): Promise<MailOutboxRow[]> {
    return clone(
      this.outbox
        .filter(row => row.status === 'pending' && row.nextAttemptAt.getTime() <= now.getTime())
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
        .slice(0, Math.max(0, limit)),
    );
  }

  async claimOutbox(id: string, now: Date): Promise<MailOutboxRow | null> {
    const row = this.outbox.find(item => item.id === id);
    if (!row || row.status !== 'pending' || row.nextAttemptAt.getTime() > now.getTime()) return null;
    row.status = 'sending';
    row.lockedAt = now;
    row.attempts += 1;
    row.updatedAt = now;
    return clone(row);
  }

  async markOutboxSent(id: string, messageId: string, now: Date): Promise<MailOutboxRow | null> {
    const row = this.outbox.find(item => item.id === id);
    if (!row) return null;
    row.status = 'sent';
    row.messageId = messageId;
    row.sentAt = now;
    row.lockedAt = null;
    row.lastError = null;
    row.updatedAt = now;
    return clone(row);
  }

  async rescheduleOutbox(
    id: string,
    input: { error: string; nextAttemptAt: Date | null; terminal: boolean },
    now: Date,
  ): Promise<MailOutboxRow | null> {
    const row = this.outbox.find(item => item.id === id);
    if (!row) return null;
    row.status = input.terminal ? 'failed' : 'pending';
    row.lastError = input.error.slice(0, 500);
    row.lockedAt = null;
    if (!input.terminal && input.nextAttemptAt) row.nextAttemptAt = input.nextAttemptAt;
    row.updatedAt = now;
    return clone(row);
  }

  async resetStuckOutbox(lockedBefore: Date, now: Date): Promise<number> {
    let count = 0;
    for (const row of this.outbox) {
      if (row.status === 'sending' && row.lockedAt && row.lockedAt.getTime() < lockedBefore.getTime()) {
        row.status = 'pending';
        row.lockedAt = null;
        row.nextAttemptAt = now;
        row.updatedAt = now;
        count += 1;
      }
    }
    return count;
  }

  async listOutbox(options: ListOutboxOptions): Promise<MailOutboxRow[]> {
    return clone(
      this.outbox
        .filter(row => (options.workspaceId ? row.workspaceId === options.workspaceId : true))
        .filter(row => (options.status ? row.status === options.status : true))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(options.offset, options.offset + options.limit),
    );
  }
}

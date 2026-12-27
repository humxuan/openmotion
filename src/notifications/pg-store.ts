import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, asc, desc, eq, isNull, lt, lte, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import { mailOutbox, notificationPreferences, notifications } from '../db/schema/saas/ops.ts';
import type {
  ListNotificationsOptions, ListOutboxOptions, MailOutboxRow, NewMailOutbox, NewNotification,
  NewNotificationPreference, NotificationPreferenceRow, NotificationRow, NotificationStore,
} from './store.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;

function asDb(db: Database): SaasDb {
  return db as unknown as SaasDb;
}

export function createPostgresNotificationStore(db: Database): NotificationStore {
  const sdb = asDb(db);

  return {
    kind: 'postgres',

    async insertNotification(values: NewNotification): Promise<{ inserted: boolean; row: NotificationRow }> {
      const rows = await sdb
        .insert(notifications)
        .values(asInsert(notifications, values))
        .onConflictDoNothing({ target: notifications.dedupeKey })
        .returning();
      if (rows[0]) return { inserted: true, row: rows[0] };
      if (values.dedupeKey) {
        const existing = await sdb.select().from(notifications)
          .where(eq(notifications.dedupeKey, values.dedupeKey)).limit(1);
        if (existing[0]) return { inserted: false, row: existing[0] };
      }
      throw new Error('Failed to insert notification');
    },

    async getNotificationByDedupeKey(dedupeKey: string): Promise<NotificationRow | null> {
      const rows = await sdb.select().from(notifications)
        .where(eq(notifications.dedupeKey, dedupeKey)).limit(1);
      return rows[0] ?? null;
    },

    async listNotifications(workspaceId: string, userId: string, options: ListNotificationsOptions): Promise<NotificationRow[]> {
      const filters = [eq(notifications.workspaceId, workspaceId), eq(notifications.userId, userId)];
      if (options.unreadOnly) filters.push(isNull(notifications.readAt));
      return sdb.select().from(notifications)
        .where(and(...filters))
        .orderBy(desc(notifications.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },

    async countUnread(workspaceId: string, userId: string): Promise<number> {
      const [row] = await sdb
        .select({ count: sql<string>`count(*)` })
        .from(notifications)
        .where(and(
          eq(notifications.workspaceId, workspaceId),
          eq(notifications.userId, userId),
          isNull(notifications.readAt),
        ));
      return Number(row?.count ?? 0);
    },

    async markNotificationRead(id: string, workspaceId: string, userId: string, at: Date): Promise<NotificationRow | null> {
      const [row] = await sdb
        .update(notifications)
        .set(asUpdate(notifications, { readAt: sql`coalesce(${notifications.readAt}, ${at})` }))
        .where(and(
          eq(notifications.id, id),
          eq(notifications.workspaceId, workspaceId),
          eq(notifications.userId, userId),
        ))
        .returning();
      return row ?? null;
    },

    async markAllNotificationsRead(workspaceId: string, userId: string, at: Date): Promise<number> {
      const rows = await sdb
        .update(notifications)
        .set(asUpdate(notifications, { readAt: at }))
        .where(and(
          eq(notifications.workspaceId, workspaceId),
          eq(notifications.userId, userId),
          isNull(notifications.readAt),
        ))
        .returning({ id: notifications.id });
      return rows.length;
    },

    async listPreferences(workspaceId: string, userId: string): Promise<NotificationPreferenceRow[]> {
      return sdb.select().from(notificationPreferences)
        .where(and(
          eq(notificationPreferences.workspaceId, workspaceId),
          eq(notificationPreferences.userId, userId),
        ))
        .orderBy(asc(notificationPreferences.category));
    },

    async upsertPreference(values: NewNotificationPreference): Promise<NotificationPreferenceRow> {
      const stamp = values.updatedAt ?? new Date();
      const [row] = await sdb
        .insert(notificationPreferences)
        .values(asInsert(notificationPreferences, { ...values, createdAt: values.createdAt ?? stamp, updatedAt: stamp }))
        .onConflictDoUpdate({
          target: [notificationPreferences.workspaceId, notificationPreferences.userId, notificationPreferences.category],
          set: asUpdate(notificationPreferences, {
            ...(values.emailEnabled !== undefined ? { emailEnabled: values.emailEnabled } : {}),
            ...(values.inAppEnabled !== undefined ? { inAppEnabled: values.inAppEnabled } : {}),
            updatedAt: stamp,
          }),
        })
        .returning();
      if (!row) throw new Error('Failed to upsert notification preference');
      return row;
    },

    async insertOutbox(values: NewMailOutbox): Promise<{ inserted: boolean; row: MailOutboxRow }> {
      const stamp = values.createdAt ?? new Date();
      const rows = await sdb
        .insert(mailOutbox)
        .values(asInsert(mailOutbox, {
          ...values,
          createdAt: stamp,
          updatedAt: values.updatedAt ?? stamp,
          nextAttemptAt: values.nextAttemptAt ?? stamp,
        }))
        .onConflictDoNothing({ target: mailOutbox.dedupeKey })
        .returning();
      if (rows[0]) return { inserted: true, row: rows[0] };
      if (values.dedupeKey) {
        const existing = await sdb.select().from(mailOutbox)
          .where(eq(mailOutbox.dedupeKey, values.dedupeKey)).limit(1);
        if (existing[0]) return { inserted: false, row: existing[0] };
      }
      throw new Error('Failed to insert mail outbox entry');
    },

    async getOutbox(id: string): Promise<MailOutboxRow | null> {
      const rows = await sdb.select().from(mailOutbox).where(eq(mailOutbox.id, id)).limit(1);
      return rows[0] ?? null;
    },

    async getOutboxByDedupeKey(dedupeKey: string): Promise<MailOutboxRow | null> {
      const rows = await sdb.select().from(mailOutbox).where(eq(mailOutbox.dedupeKey, dedupeKey)).limit(1);
      return rows[0] ?? null;
    },

    async listDueOutbox(now: Date, limit: number): Promise<MailOutboxRow[]> {
      return sdb.select().from(mailOutbox)
        .where(and(eq(mailOutbox.status, 'pending'), lte(mailOutbox.nextAttemptAt, now)))
        .orderBy(asc(mailOutbox.nextAttemptAt))
        .limit(Math.max(0, limit));
    },

    async claimOutbox(id: string, now: Date): Promise<MailOutboxRow | null> {
      const [row] = await sdb
        .update(mailOutbox)
        .set(asUpdate(mailOutbox, {
          status: 'sending',
          lockedAt: now,
          attempts: sql`${mailOutbox.attempts} + 1`,
          updatedAt: now,
        }))
        .where(and(
          eq(mailOutbox.id, id),
          eq(mailOutbox.status, 'pending'),
          lte(mailOutbox.nextAttemptAt, now),
        ))
        .returning();
      return row ?? null;
    },

    async markOutboxSent(id: string, messageId: string, now: Date): Promise<MailOutboxRow | null> {
      const [row] = await sdb
        .update(mailOutbox)
        .set(asUpdate(mailOutbox, {
          status: 'sent',
          messageId,
          sentAt: now,
          lockedAt: null,
          lastError: null,
          updatedAt: now,
        }))
        .where(eq(mailOutbox.id, id))
        .returning();
      return row ?? null;
    },

    async rescheduleOutbox(
      id: string,
      input: { error: string; nextAttemptAt: Date | null; terminal: boolean },
      now: Date,
    ): Promise<MailOutboxRow | null> {
      const [row] = await sdb
        .update(mailOutbox)
        .set(asUpdate(mailOutbox, {
          status: input.terminal ? 'failed' : 'pending',
          lastError: input.error.slice(0, 500),
          lockedAt: null,
          ...(!input.terminal && input.nextAttemptAt ? { nextAttemptAt: input.nextAttemptAt } : {}),
          updatedAt: now,
        }))
        .where(eq(mailOutbox.id, id))
        .returning();
      return row ?? null;
    },

    async resetStuckOutbox(lockedBefore: Date, now: Date): Promise<number> {
      const rows = await sdb
        .update(mailOutbox)
        .set(asUpdate(mailOutbox, {
          status: 'pending',
          lockedAt: null,
          nextAttemptAt: now,
          updatedAt: now,
        }))
        .where(and(
          eq(mailOutbox.status, 'sending'),
          lt(mailOutbox.lockedAt, lockedBefore),
        ))
        .returning({ id: mailOutbox.id });
      return rows.length;
    },

    async listOutbox(options: ListOutboxOptions): Promise<MailOutboxRow[]> {
      const filters = [];
      if (options.workspaceId) filters.push(eq(mailOutbox.workspaceId, options.workspaceId));
      if (options.status) filters.push(eq(mailOutbox.status, options.status));
      return sdb.select().from(mailOutbox)
        .where(filters.length > 0 ? and(...filters) : undefined)
        .orderBy(desc(mailOutbox.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
  };
}

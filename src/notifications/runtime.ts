import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import type { AppConfig } from '../infra/config.ts';
import { users, workspaces } from '../db/schema/auth.ts';
import { createMailerFromConfig, type Mailer } from './mailer.ts';
import { createPostgresNotificationStore } from './pg-store.ts';
import { NotificationService } from './service.ts';
import type { NotificationStore } from './store.ts';

export type NotificationRuntimeConfig = Partial<Pick<AppConfig,
  | 'SITE_NAME' | 'SITE_ORIGIN' | 'SITE_SUPPORT_EMAIL' | 'APP_PUBLIC_ORIGIN' | 'BILLING_CURRENCY'
  | 'MAIL_PROVIDER' | 'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_USER' | 'SMTP_PASS'
  | 'SMTP_SECURE' | 'SMTP_REQUIRE_TLS' | 'SMTP_FROM' | 'SMTP_TIMEOUT_MS'
  | 'NOTIFICATION_OUTBOX_BATCH_SIZE' | 'NOTIFICATION_OUTBOX_MAX_ATTEMPTS'
  | 'NOTIFICATION_OUTBOX_POLL_MS' | 'NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS'
>>;

export interface CreateNotificationServiceOptions {
  readonly store?: NotificationStore;
  readonly mailer?: Mailer;
  readonly now?: () => Date;
}

export function createNotificationServiceForDb(
  db: Database,
  config: NotificationRuntimeConfig,
  options: CreateNotificationServiceOptions = {},
): NotificationService {
  return new NotificationService({
    store: options.store ?? createPostgresNotificationStore(db),
    mailer: options.mailer ?? createMailerFromConfig(config),
    config,
    ...(options.now ? { now: options.now } : {}),
    resolvers: {
      async resolveUser(_workspaceId, userId) {
        const rows = await db
          .select({ email: users.email, displayName: users.displayName })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        const row = rows[0];
        return row ? { email: row.email, displayName: row.displayName } : null;
      },
      async resolveWorkspaceOwner(workspaceId) {
        const rows = await db
          .select({ userId: users.id, email: users.email, displayName: users.displayName })
          .from(workspaces)
          .innerJoin(users, eq(workspaces.ownerUserId, users.id))
          .where(eq(workspaces.id, workspaceId))
          .limit(1);
        const row = rows[0];
        return row ? { userId: row.userId, email: row.email, displayName: row.displayName } : null;
      },
      async resolveWorkspaceName(workspaceId) {
        const rows = await db
          .select({ name: workspaces.name })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .limit(1);
        return rows[0]?.name ?? null;
      },
    },
  });
}

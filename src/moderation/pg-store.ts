import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import { contentReports, moderationFlags } from '../db/schema/saas/compliance.ts';
import type {
  ContentReportFilter, ContentReportRow, ModerationFlagFilter, ModerationFlagRow, ModerationStore,
  NewContentReport, NewModerationFlag,
} from './store.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;

export function createPostgresModerationStore(db: Database): ModerationStore {
  const sdb = db as unknown as SaasDb;

  const getFlag = async (id: string): Promise<ModerationFlagRow | null> => {
    const rows = await sdb.select().from(moderationFlags).where(eq(moderationFlags.id, id)).limit(1);
    return rows[0] ?? null;
  };

  return {
    kind: 'postgres',

    async insertFlag(values: NewModerationFlag): Promise<ModerationFlagRow> {
      const now = values.createdAt ?? new Date();
      const [row] = await sdb
        .insert(moderationFlags)
        .values(asInsert(moderationFlags, {
          ...values,
          status: values.status ?? 'flagged',
          categories: values.categories ?? [],
          source: values.source ?? 'manual',
          createdByType: values.createdByType ?? 'system',
          metadata: values.metadata ?? {},
          createdAt: now,
          updatedAt: values.updatedAt ?? now,
        }))
        .returning();
      if (!row) throw new Error('Failed to insert moderation flag');
      return row;
    },

    async getFlag(id: string): Promise<ModerationFlagRow | null> {
      return getFlag(id);
    },

    async listFlags(filter: ModerationFlagFilter): Promise<ModerationFlagRow[]> {
      const conditions = [];
      if (filter.workspaceId) conditions.push(eq(moderationFlags.workspaceId, filter.workspaceId));
      if (filter.targetType) conditions.push(eq(moderationFlags.targetType, filter.targetType));
      if (filter.targetId) conditions.push(eq(moderationFlags.targetId, filter.targetId));
      if (filter.status) conditions.push(eq(moderationFlags.status, filter.status));
      return sdb.select().from(moderationFlags)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(moderationFlags.createdAt))
        .limit(filter.limit)
        .offset(filter.offset);
    },

    async listBlockingFlags(workspaceId: string, targetType: string, targetId: string): Promise<ModerationFlagRow[]> {
      return sdb.select().from(moderationFlags)
        .where(and(
          eq(moderationFlags.workspaceId, workspaceId),
          eq(moderationFlags.targetType, targetType),
          eq(moderationFlags.targetId, targetId),
          eq(moderationFlags.status, 'flagged'),
        ));
    },

    async clearFlag(id: string, input: { clearedBy?: string | null; clearedAt: Date; note?: string | null }): Promise<ModerationFlagRow> {
      const existing = await getFlag(id);
      if (!existing) throw new Error(`Moderation flag not found: ${id}`);
      const metadata = input.note
        ? { ...existing.metadata, clearNote: input.note.slice(0, 500) }
        : existing.metadata;
      const [row] = await sdb
        .update(moderationFlags)
        .set(asUpdate(moderationFlags, {
          status: 'cleared',
          clearedBy: input.clearedBy ?? null,
          clearedAt: input.clearedAt,
          updatedAt: input.clearedAt,
          metadata,
        }))
        .where(eq(moderationFlags.id, id))
        .returning();
      if (!row) throw new Error(`Moderation flag not found: ${id}`);
      return row;
    },

    async insertReport(values: NewContentReport): Promise<ContentReportRow> {
      const now = values.createdAt ?? new Date();
      const [row] = await sdb
        .insert(contentReports)
        .values(asInsert(contentReports, {
          ...values,
          status: values.status ?? 'open',
          createdAt: now,
          updatedAt: values.updatedAt ?? now,
        }))
        .returning();
      if (!row) throw new Error('Failed to insert content report');
      return row;
    },

    async getReport(id: string): Promise<ContentReportRow | null> {
      const rows = await sdb.select().from(contentReports).where(eq(contentReports.id, id)).limit(1);
      return rows[0] ?? null;
    },

    async listReports(filter: ContentReportFilter): Promise<ContentReportRow[]> {
      const conditions = [];
      if (filter.workspaceId) conditions.push(eq(contentReports.workspaceId, filter.workspaceId));
      if (filter.status) conditions.push(eq(contentReports.status, filter.status));
      if (filter.targetType) conditions.push(eq(contentReports.targetType, filter.targetType));
      if (filter.targetId) conditions.push(eq(contentReports.targetId, filter.targetId));
      return sdb.select().from(contentReports)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(contentReports.createdAt))
        .limit(filter.limit)
        .offset(filter.offset);
    },

    async updateReport(id: string, patch: Partial<Pick<ContentReportRow,
      'status' | 'moderationFlagId' | 'resolvedBy' | 'resolvedAt' | 'resolutionNote'>>): Promise<ContentReportRow> {
      const clean: Record<string, unknown> = { updatedAt: new Date() };
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) clean[key] = value;
      }
      const [row] = await sdb
        .update(contentReports)
        .set(asUpdate(contentReports, clean))
        .where(eq(contentReports.id, id))
        .returning();
      if (!row) throw new Error(`Content report not found: ${id}`);
      return row;
    },
  };
}

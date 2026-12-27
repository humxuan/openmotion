import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import { aiContentLabels, privacyRequests } from '../db/schema/saas/compliance.ts';
import type {
  AiContentLabelRow, ComplianceStore, NewAiContentLabel, NewPrivacyRequest, PrivacyListFilter,
  PrivacyRequestRow,
} from './store.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;

export function createPostgresComplianceStore(db: Database): ComplianceStore {
  const sdb = db as unknown as SaasDb;

  return {
    kind: 'postgres',

    async upsertLabel(values: NewAiContentLabel): Promise<AiContentLabelRow> {
      const now = values.updatedAt ?? new Date();
      const [row] = await sdb
        .insert(aiContentLabels)
        .values(asInsert(aiContentLabels, {
          ...values,
          explicitVisible: values.explicitVisible ?? false,
          metadataFormats: values.metadataFormats ?? [],
          label: values.label ?? {},
          createdAt: values.createdAt ?? now,
          updatedAt: now,
        }))
        .onConflictDoUpdate({
          target: [aiContentLabels.workspaceId, aiContentLabels.targetType, aiContentLabels.targetId],
          set: asUpdate(aiContentLabels, {
            explicitVisible: values.explicitVisible ?? false,
            metadataFormats: values.metadataFormats ?? [],
            label: values.label ?? {},
            updatedAt: now,
          }),
        })
        .returning();
      if (!row) throw new Error('Failed to upsert AI content label');
      return row;
    },

    async getLabel(workspaceId: string, targetType: string, targetId: string): Promise<AiContentLabelRow | null> {
      const rows = await sdb.select().from(aiContentLabels)
        .where(and(
          eq(aiContentLabels.workspaceId, workspaceId),
          eq(aiContentLabels.targetType, targetType),
          eq(aiContentLabels.targetId, targetId),
        ))
        .limit(1);
      return rows[0] ?? null;
    },

    async listLabels(workspaceId: string, options: { targetType?: string; limit: number; offset: number }): Promise<AiContentLabelRow[]> {
      const conditions = [eq(aiContentLabels.workspaceId, workspaceId)];
      if (options.targetType) conditions.push(eq(aiContentLabels.targetType, options.targetType));
      return sdb.select().from(aiContentLabels)
        .where(and(...conditions))
        .orderBy(desc(aiContentLabels.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },

    async insertPrivacyRequest(values: NewPrivacyRequest): Promise<PrivacyRequestRow> {
      const now = values.createdAt ?? new Date();
      const [row] = await sdb
        .insert(privacyRequests)
        .values(asInsert(privacyRequests, {
          ...values,
          status: values.status ?? 'pending',
          payload: values.payload ?? {},
          createdAt: now,
          updatedAt: values.updatedAt ?? now,
        }))
        .returning();
      if (!row) throw new Error('Failed to insert privacy request');
      return row;
    },

    async getPrivacyRequest(id: string): Promise<PrivacyRequestRow | null> {
      const rows = await sdb.select().from(privacyRequests).where(eq(privacyRequests.id, id)).limit(1);
      return rows[0] ?? null;
    },

    async listPrivacyRequests(filter: PrivacyListFilter): Promise<PrivacyRequestRow[]> {
      const conditions = [];
      if (filter.workspaceId) conditions.push(eq(privacyRequests.workspaceId, filter.workspaceId));
      if (filter.userId) conditions.push(eq(privacyRequests.userId, filter.userId));
      if (filter.status) conditions.push(eq(privacyRequests.status, filter.status));
      return sdb.select().from(privacyRequests)
        .where(conditions.length > 0 ? and(...conditions) : sql`true`)
        .orderBy(desc(privacyRequests.createdAt))
        .limit(filter.limit)
        .offset(filter.offset);
    },

    async updatePrivacyRequest(id: string, patch: Partial<Pick<PrivacyRequestRow,
      'status' | 'resolutionNote' | 'processedBy' | 'processedAt' | 'payload'>>): Promise<PrivacyRequestRow> {
      const clean: Record<string, unknown> = { updatedAt: new Date() };
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) clean[key] = value;
      }
      const [row] = await sdb
        .update(privacyRequests)
        .set(asUpdate(privacyRequests, clean))
        .where(eq(privacyRequests.id, id))
        .returning();
      if (!row) throw new Error(`Privacy request not found: ${id}`);
      return row;
    },
  };
}

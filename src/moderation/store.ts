import { randomUUID } from 'node:crypto';
import type { contentReports, moderationFlags } from '../db/schema/saas/compliance.ts';

export type ModerationFlagRow = typeof moderationFlags.$inferSelect;
export type NewModerationFlag = Partial<ModerationFlagRow> & Pick<ModerationFlagRow,
  'workspaceId' | 'targetType' | 'targetId'>;
export type ContentReportRow = typeof contentReports.$inferSelect;
export type NewContentReport = Partial<ContentReportRow> & Pick<ContentReportRow,
  'workspaceId' | 'targetType' | 'targetId' | 'reason'>;

export interface ModerationFlagFilter {
  workspaceId?: string;
  targetType?: string;
  targetId?: string;
  status?: string;
  limit: number;
  offset: number;
}

export interface ContentReportFilter {
  workspaceId?: string;
  status?: string;
  targetType?: string;
  targetId?: string;
  limit: number;
  offset: number;
}

export interface ModerationStore {
  readonly kind: 'memory' | 'postgres';
  insertFlag(values: NewModerationFlag): Promise<ModerationFlagRow>;
  getFlag(id: string): Promise<ModerationFlagRow | null>;
  listFlags(filter: ModerationFlagFilter): Promise<ModerationFlagRow[]>;
  listBlockingFlags(workspaceId: string, targetType: string, targetId: string): Promise<ModerationFlagRow[]>;
  clearFlag(id: string, input: { clearedBy?: string | null; clearedAt: Date; note?: string | null }): Promise<ModerationFlagRow>;
  insertReport(values: NewContentReport): Promise<ContentReportRow>;
  getReport(id: string): Promise<ContentReportRow | null>;
  listReports(filter: ContentReportFilter): Promise<ContentReportRow[]>;
  updateReport(id: string, patch: Partial<Pick<ContentReportRow,
    'status' | 'moderationFlagId' | 'resolvedBy' | 'resolvedAt' | 'resolutionNote'>>): Promise<ContentReportRow>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryModerationStore implements ModerationStore {
  readonly kind = 'memory' as const;
  private readonly flags: ModerationFlagRow[] = [];
  private readonly reports: ContentReportRow[] = [];

  async insertFlag(values: NewModerationFlag): Promise<ModerationFlagRow> {
    const now = values.createdAt ?? new Date();
    const row: ModerationFlagRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      targetType: values.targetType,
      targetId: values.targetId,
      status: values.status ?? 'flagged',
      categories: values.categories ?? [],
      reason: values.reason ?? null,
      source: values.source ?? 'manual',
      createdBy: values.createdBy ?? null,
      createdByType: values.createdByType ?? 'system',
      clearedBy: values.clearedBy ?? null,
      clearedAt: values.clearedAt ?? null,
      metadata: values.metadata ?? {},
      createdAt: now,
      updatedAt: values.updatedAt ?? now,
    };
    this.flags.push(row);
    return clone(row);
  }

  async getFlag(id: string): Promise<ModerationFlagRow | null> {
    const row = this.flags.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async listFlags(filter: ModerationFlagFilter): Promise<ModerationFlagRow[]> {
    return clone(this.flags
      .filter(row => (filter.workspaceId ? row.workspaceId === filter.workspaceId : true))
      .filter(row => (filter.targetType ? row.targetType === filter.targetType : true))
      .filter(row => (filter.targetId ? row.targetId === filter.targetId : true))
      .filter(row => (filter.status ? row.status === filter.status : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(filter.offset, filter.offset + filter.limit));
  }

  async listBlockingFlags(workspaceId: string, targetType: string, targetId: string): Promise<ModerationFlagRow[]> {
    return clone(this.flags.filter(row =>
      row.workspaceId === workspaceId
      && row.targetType === targetType
      && row.targetId === targetId
      && row.status === 'flagged'));
  }

  async clearFlag(id: string, input: { clearedBy?: string | null; clearedAt: Date; note?: string | null }): Promise<ModerationFlagRow> {
    const row = this.flags.find(item => item.id === id);
    if (!row) throw new Error(`Moderation flag not found: ${id}`);
    row.status = 'cleared';
    row.clearedBy = input.clearedBy ?? null;
    row.clearedAt = input.clearedAt;
    row.updatedAt = input.clearedAt;
    if (input.note) row.metadata = { ...row.metadata, clearNote: input.note.slice(0, 500) };
    return clone(row);
  }

  async insertReport(values: NewContentReport): Promise<ContentReportRow> {
    const now = values.createdAt ?? new Date();
    const row: ContentReportRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      reporterUserId: values.reporterUserId ?? null,
      targetType: values.targetType,
      targetId: values.targetId,
      reason: values.reason,
      description: values.description ?? null,
      status: values.status ?? 'open',
      moderationFlagId: values.moderationFlagId ?? null,
      resolvedBy: values.resolvedBy ?? null,
      resolvedAt: values.resolvedAt ?? null,
      resolutionNote: values.resolutionNote ?? null,
      createdAt: now,
      updatedAt: values.updatedAt ?? now,
    };
    this.reports.push(row);
    return clone(row);
  }

  async getReport(id: string): Promise<ContentReportRow | null> {
    const row = this.reports.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async listReports(filter: ContentReportFilter): Promise<ContentReportRow[]> {
    return clone(this.reports
      .filter(row => (filter.workspaceId ? row.workspaceId === filter.workspaceId : true))
      .filter(row => (filter.status ? row.status === filter.status : true))
      .filter(row => (filter.targetType ? row.targetType === filter.targetType : true))
      .filter(row => (filter.targetId ? row.targetId === filter.targetId : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(filter.offset, filter.offset + filter.limit));
  }

  async updateReport(id: string, patch: Partial<Pick<ContentReportRow,
    'status' | 'moderationFlagId' | 'resolvedBy' | 'resolvedAt' | 'resolutionNote'>>): Promise<ContentReportRow> {
    const row = this.reports.find(item => item.id === id);
    if (!row) throw new Error(`Content report not found: ${id}`);
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.moderationFlagId !== undefined) row.moderationFlagId = patch.moderationFlagId;
    if (patch.resolvedBy !== undefined) row.resolvedBy = patch.resolvedBy;
    if (patch.resolvedAt !== undefined) row.resolvedAt = patch.resolvedAt;
    if (patch.resolutionNote !== undefined) row.resolutionNote = patch.resolutionNote;
    row.updatedAt = new Date();
    return clone(row);
  }
}

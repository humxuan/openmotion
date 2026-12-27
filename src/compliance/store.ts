import { randomUUID } from 'node:crypto';
import type { aiContentLabels, privacyRequests } from '../db/schema/saas/compliance.ts';

export type AiContentLabelRow = typeof aiContentLabels.$inferSelect;
export type NewAiContentLabel = Partial<AiContentLabelRow> & Pick<AiContentLabelRow, 'workspaceId' | 'targetType' | 'targetId'>;
export type PrivacyRequestRow = typeof privacyRequests.$inferSelect;
export type NewPrivacyRequest = Partial<PrivacyRequestRow> & Pick<PrivacyRequestRow, 'workspaceId' | 'userId' | 'type'>;

export interface PrivacyListFilter {
  workspaceId?: string;
  userId?: string;
  status?: string;
  limit: number;
  offset: number;
}

export interface ComplianceStore {
  readonly kind: 'memory' | 'postgres';
  upsertLabel(values: NewAiContentLabel): Promise<AiContentLabelRow>;
  getLabel(workspaceId: string, targetType: string, targetId: string): Promise<AiContentLabelRow | null>;
  listLabels(workspaceId: string, options: { targetType?: string; limit: number; offset: number }): Promise<AiContentLabelRow[]>;
  insertPrivacyRequest(values: NewPrivacyRequest): Promise<PrivacyRequestRow>;
  getPrivacyRequest(id: string): Promise<PrivacyRequestRow | null>;
  listPrivacyRequests(filter: PrivacyListFilter): Promise<PrivacyRequestRow[]>;
  updatePrivacyRequest(id: string, patch: Partial<Pick<PrivacyRequestRow,
    'status' | 'resolutionNote' | 'processedBy' | 'processedAt' | 'payload'>>): Promise<PrivacyRequestRow>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryComplianceStore implements ComplianceStore {
  readonly kind = 'memory' as const;
  private readonly labels: AiContentLabelRow[] = [];
  private readonly requests: PrivacyRequestRow[] = [];

  async upsertLabel(values: NewAiContentLabel): Promise<AiContentLabelRow> {
    const now = values.updatedAt ?? new Date();
    const index = this.labels.findIndex(row =>
      row.workspaceId === values.workspaceId && row.targetType === values.targetType && row.targetId === values.targetId);
    if (index >= 0) {
      this.labels[index] = {
        ...this.labels[index],
        ...(values.explicitVisible !== undefined ? { explicitVisible: values.explicitVisible } : {}),
        ...(values.metadataFormats !== undefined ? { metadataFormats: values.metadataFormats } : {}),
        ...(values.label !== undefined ? { label: values.label } : {}),
        updatedAt: now,
      };
      return clone(this.labels[index]);
    }
    const row: AiContentLabelRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      targetType: values.targetType,
      targetId: values.targetId,
      explicitVisible: values.explicitVisible ?? false,
      metadataFormats: values.metadataFormats ?? [],
      label: values.label ?? {},
      createdAt: values.createdAt ?? now,
      updatedAt: now,
    };
    this.labels.push(row);
    return clone(row);
  }

  async getLabel(workspaceId: string, targetType: string, targetId: string): Promise<AiContentLabelRow | null> {
    const row = this.labels.find(item =>
      item.workspaceId === workspaceId && item.targetType === targetType && item.targetId === targetId);
    return row ? clone(row) : null;
  }

  async listLabels(workspaceId: string, options: { targetType?: string; limit: number; offset: number }): Promise<AiContentLabelRow[]> {
    return clone(this.labels
      .filter(row => row.workspaceId === workspaceId)
      .filter(row => (options.targetType ? row.targetType === options.targetType : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(options.offset, options.offset + options.limit));
  }

  async insertPrivacyRequest(values: NewPrivacyRequest): Promise<PrivacyRequestRow> {
    const now = values.createdAt ?? new Date();
    const row: PrivacyRequestRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      userId: values.userId,
      type: values.type,
      status: values.status ?? 'pending',
      note: values.note ?? null,
      resolutionNote: values.resolutionNote ?? null,
      processedBy: values.processedBy ?? null,
      processedAt: values.processedAt ?? null,
      payload: values.payload ?? {},
      createdAt: now,
      updatedAt: values.updatedAt ?? now,
    };
    this.requests.push(row);
    return clone(row);
  }

  async getPrivacyRequest(id: string): Promise<PrivacyRequestRow | null> {
    const row = this.requests.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async listPrivacyRequests(filter: PrivacyListFilter): Promise<PrivacyRequestRow[]> {
    return clone(this.requests
      .filter(row => (filter.workspaceId ? row.workspaceId === filter.workspaceId : true))
      .filter(row => (filter.userId ? row.userId === filter.userId : true))
      .filter(row => (filter.status ? row.status === filter.status : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(filter.offset, filter.offset + filter.limit));
  }

  async updatePrivacyRequest(id: string, patch: Partial<Pick<PrivacyRequestRow,
    'status' | 'resolutionNote' | 'processedBy' | 'processedAt' | 'payload'>>): Promise<PrivacyRequestRow> {
    const row = this.requests.find(item => item.id === id);
    if (!row) throw new Error(`Privacy request not found: ${id}`);
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.resolutionNote !== undefined) row.resolutionNote = patch.resolutionNote;
    if (patch.processedBy !== undefined) row.processedBy = patch.processedBy;
    if (patch.processedAt !== undefined) row.processedAt = patch.processedAt;
    if (patch.payload !== undefined) row.payload = patch.payload;
    row.updatedAt = new Date();
    return clone(row);
  }
}

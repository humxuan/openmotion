import { createHash } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Database } from '../db/client.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import { CloudError } from '../contracts/errors.ts';
import type { AppConfig } from '../infra/config.ts';
import {
  createModerationProviderFromConfig, type ModerationConfig, type ModerationProvider, type ModerationVerdict,
} from './provider.ts';
import { createPostgresModerationStore } from './pg-store.ts';
import type {
  ContentReportFilter, ContentReportRow, ModerationFlagFilter, ModerationFlagRow, ModerationStore,
  NewModerationFlag,
} from './store.ts';

const FLAG_TARGET_TYPES = new Set(['project', 'asset', 'generation', 'user', 'text', 'agent_run', 'workspace', 'other']);
const REPORT_TARGET_TYPES = new Set(['project', 'asset', 'text', 'user', 'generation', 'agent_run', 'workspace', 'other']);

export interface ModerationServiceOptions {
  store: ModerationStore;
  provider?: ModerationProvider;
  enabled?: boolean;
  failClosed?: boolean;
  now?: () => Date;
  config?: ModerationConfig;
}

export interface FlagInput {
  workspaceId: string;
  targetType: string;
  targetId: string;
  categories?: string[];
  reason?: string;
  source?: string;
  createdBy?: string | null;
  createdByType?: 'user' | 'system' | 'admin' | 'provider' | 'report';
  metadata?: Record<string, unknown>;
}

function sanitizeCategories(categories: unknown): string[] {
  if (!Array.isArray(categories)) return [];
  const out: string[] = [];
  for (const item of categories) {
    if (typeof item !== 'string') continue;
    const value = item.trim().slice(0, 60);
    if (value && !out.includes(value)) out.push(value);
    if (out.length >= 20) break;
  }
  return out;
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function serializeModerationFlag(row: ModerationFlagRow) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    targetType: row.targetType,
    targetId: row.targetId,
    status: row.status,
    categories: row.categories,
    reason: row.reason,
    source: row.source,
    createdBy: row.createdBy,
    createdByType: row.createdByType,
    clearedBy: row.clearedBy,
    clearedAt: row.clearedAt,
    metadata: row.metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function serializeContentReport(row: ContentReportRow) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    reporterUserId: row.reporterUserId,
    targetType: row.targetType,
    targetId: row.targetId,
    reason: row.reason,
    description: row.description,
    status: row.status,
    moderationFlagId: row.moderationFlagId,
    resolvedBy: row.resolvedBy,
    resolvedAt: row.resolvedAt,
    resolutionNote: row.resolutionNote,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class ModerationService {
  private readonly store: ModerationStore;
  private readonly provider: ModerationProvider;
  private readonly enabled: boolean;
  private readonly failClosed: boolean;
  private readonly nowFn: () => Date;

  constructor(options: ModerationServiceOptions) {
    this.store = options.store;
    this.config = options.config;
    this.provider = options.provider ?? createModerationProviderFromConfig(options.config ?? {});
    this.enabled = options.enabled ?? options.config?.MODERATION_ENABLED ?? true;
    this.failClosed = options.failClosed ?? options.config?.MODERATION_FAIL_CLOSED ?? true;
    this.nowFn = options.now ?? (() => new Date());
  }

  private readonly config?: ModerationConfig;

  private now(): Date {
    return this.nowFn();
  }

  get active(): boolean {
    return this.enabled;
  }

  get providerName(): string {
    return this.provider.name;
  }

  async flag(input: FlagInput): Promise<ModerationFlagRow> {
    if (!FLAG_TARGET_TYPES.has(input.targetType)) {
      throw new CloudError('INVALID_ARGUMENT', `Unsupported moderation target type '${input.targetType}'.`);
    }
    const targetId = input.targetId.trim().slice(0, 200);
    if (!targetId) throw new CloudError('INVALID_ARGUMENT', 'targetId is required.');
    const existing = await this.store.listBlockingFlags(input.workspaceId, input.targetType, targetId);
    if (existing.length > 0) return existing[0];
    const categories = sanitizeCategories(input.categories);
    const values: NewModerationFlag = {
      workspaceId: input.workspaceId,
      targetType: input.targetType,
      targetId,
      status: 'flagged',
      categories: categories.length > 0 ? categories : ['policy'],
      reason: input.reason?.trim().slice(0, 500) || null,
      source: input.source?.trim().slice(0, 60) || 'manual',
      createdBy: input.createdBy ?? null,
      createdByType: input.createdByType ?? 'system',
      metadata: input.metadata ?? {},
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    return this.store.insertFlag(values);
  }

  async getFlag(id: string): Promise<ModerationFlagRow | null> {
    return this.store.getFlag(id);
  }

  async listFlags(filter: Partial<ModerationFlagFilter> = {}): Promise<ModerationFlagRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    return this.store.listFlags({
      ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
      ...(filter.targetType ? { targetType: filter.targetType } : {}),
      ...(filter.targetId ? { targetId: filter.targetId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      limit,
      offset,
    });
  }

  async clearFlag(input: {
    flagId: string;
    workspaceId?: string;
    actorUserId?: string | null;
    note?: string;
  }): Promise<ModerationFlagRow> {
    const flag = await this.store.getFlag(input.flagId);
    if (!flag || (input.workspaceId && flag.workspaceId !== input.workspaceId)) {
      throw new CloudError('NOT_FOUND', 'Moderation flag not found.', { status: 404 });
    }
    if (flag.status === 'cleared') return flag;
    return this.store.clearFlag(flag.id, {
      clearedBy: input.actorUserId ?? null,
      clearedAt: this.now(),
      ...(input.note ? { note: input.note } : {}),
    });
  }

  async getStatus(workspaceId: string, targetType: string, targetId: string): Promise<{
    blocked: boolean;
    flags: Array<{ id: string; categories: string[]; reason: string | null; createdAt: Date }>;
  }> {
    const [workspaceFlags, targetFlags] = await Promise.all([
      this.store.listBlockingFlags(workspaceId, 'workspace', workspaceId),
      this.store.listBlockingFlags(workspaceId, targetType, targetId),
    ]);
    const flags = [...workspaceFlags, ...targetFlags];
    return {
      blocked: flags.length > 0,
      flags: flags.map(flag => ({
        id: flag.id,
        categories: flag.categories,
        reason: flag.reason,
        createdAt: flag.createdAt,
      })),
    };
  }

  async assertTargetAllowed(input: {
    workspaceId: string;
    targetType: string;
    targetId: string;
    action?: 'export' | 'share' | 'download' | 'publish';
  }): Promise<void> {
    if (!this.enabled) return;
    const status = await this.getStatus(input.workspaceId, input.targetType, input.targetId);
    if (!status.blocked) return;
    const action = input.action ?? 'export';
    const verb = action === 'export' ? 'exported' : action === 'share' ? 'shared' : action === 'download' ? 'downloaded' : 'published';
    throw new CloudError('CONTENT_BLOCKED', `This ${input.targetType} has been flagged by moderation and cannot be ${verb}.`, {
      status: 403,
      details: {
        targetType: input.targetType,
        targetId: input.targetId,
        action,
        categories: [...new Set(status.flags.flatMap(flag => flag.categories))],
        flagIds: status.flags.map(flag => flag.id),
      },
    });
  }

  async assertProjectAllowed(workspaceId: string, projectId: string, action: 'export' | 'share' | 'download' | 'publish' = 'export'): Promise<void> {
    await this.assertTargetAllowed({ workspaceId, targetType: 'project', targetId: projectId, action });
  }

  async assertAssetAllowed(workspaceId: string, assetId: string, action: 'export' | 'share' | 'download' | 'publish' = 'download'): Promise<void> {
    await this.assertTargetAllowed({ workspaceId, targetType: 'asset', targetId: assetId, action });
  }

  async assertTextAllowed(input: {
    workspaceId: string;
    text: string;
    targetType?: string;
    targetId?: string;
    userId?: string;
  }): Promise<ModerationVerdict> {
    if (!this.enabled) return { flagged: false, categories: [], source: 'disabled' };
    const targetType = input.targetType && FLAG_TARGET_TYPES.has(input.targetType) ? input.targetType : 'text';
    const targetId = input.targetId?.trim() || `text:${hashText(input.text)}`;
    let verdict: ModerationVerdict;
    try {
      verdict = await this.provider.reviewText({
        workspaceId: input.workspaceId,
        text: input.text,
        targetType,
        targetId,
        ...(input.userId ? { userId: input.userId } : {}),
      });
    } catch (error) {
      if (this.failClosed) {
        throw new CloudError('MODERATION_UNAVAILABLE', 'Content moderation is temporarily unavailable. Try again later.', {
          status: 503,
          details: { provider: this.provider.name, reason: error instanceof Error ? error.message.slice(0, 160) : 'provider_error' },
        });
      }
      return { flagged: false, categories: [], source: 'unavailable' };
    }
    if (!verdict.flagged) return verdict;
    const flag = await this.flag({
      workspaceId: input.workspaceId,
      targetType,
      targetId,
      categories: verdict.categories.length > 0 ? verdict.categories : ['policy'],
      reason: verdict.reason ?? 'Content blocked by moderation provider.',
      source: verdict.source || this.provider.name,
      createdBy: input.userId ?? null,
      createdByType: 'user',
      metadata: { modality: 'text', ...(verdict.score !== undefined ? { score: verdict.score } : {}) },
    });
    throw new CloudError('CONTENT_BLOCKED', 'Content violates the content safety policy.', {
      status: 403,
      details: {
        categories: flag.categories,
        targetType: flag.targetType,
        targetId: flag.targetId,
        flagId: flag.id,
      },
    });
  }

  async reviewMedia(input: {
    workspaceId: string;
    targetType?: string;
    targetId: string;
    bytes: Buffer;
    mimeType: string;
    filename?: string;
    modality?: string;
    userId?: string;
  }): Promise<{ verdict: ModerationVerdict; flag: ModerationFlagRow | null }> {
    if (!this.enabled) return { verdict: { flagged: false, categories: [], source: 'disabled' }, flag: null };
    const targetType = input.targetType && FLAG_TARGET_TYPES.has(input.targetType) ? input.targetType : 'asset';
    let verdict: ModerationVerdict;
    try {
      verdict = await this.provider.reviewMedia({
        workspaceId: input.workspaceId,
        bytes: input.bytes,
        mimeType: input.mimeType,
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.modality ? { modality: input.modality } : {}),
        targetType,
        targetId: input.targetId,
      });
    } catch (error) {
      if (!this.failClosed) {
        return { verdict: { flagged: false, categories: [], source: 'unavailable' }, flag: null };
      }
      const flag = await this.flag({
        workspaceId: input.workspaceId,
        targetType,
        targetId: input.targetId,
        categories: ['moderation_unavailable'],
        reason: 'Moderation provider was unavailable; asset is held for review.',
        source: 'system',
        createdByType: 'system',
        metadata: {
          modality: input.modality ?? 'media',
          mimeType: input.mimeType,
          providerError: error instanceof Error ? error.message.slice(0, 160) : 'provider_error',
        },
      });
      return {
        verdict: { flagged: true, categories: ['moderation_unavailable'], source: 'system', reason: flag.reason ?? undefined },
        flag,
      };
    }
    if (!verdict.flagged) return { verdict, flag: null };
    const flag = await this.flag({
      workspaceId: input.workspaceId,
      targetType,
      targetId: input.targetId,
      categories: verdict.categories.length > 0 ? verdict.categories : ['policy'],
      reason: verdict.reason ?? 'Media blocked by moderation provider.',
      source: verdict.source || this.provider.name,
      createdByType: 'system',
      metadata: {
        modality: input.modality ?? 'media',
        mimeType: input.mimeType,
        ...(input.filename ? { filename: input.filename.slice(0, 200) } : {}),
        bytes: input.bytes.length,
        ...(verdict.score !== undefined ? { score: verdict.score } : {}),
      },
    });
    return { verdict, flag };
  }

  // -------------------------------------------------------------------------
  // User reports + review workflow
  // -------------------------------------------------------------------------

  async createReport(input: {
    workspaceId: string;
    reporterUserId?: string | null;
    targetType: string;
    targetId: string;
    reason: string;
    description?: string;
  }): Promise<ContentReportRow> {
    const targetType = input.targetType.trim();
    if (!REPORT_TARGET_TYPES.has(targetType)) {
      throw new CloudError('INVALID_ARGUMENT', `Unsupported report target type '${targetType}'.`);
    }
    const targetId = input.targetId.trim().slice(0, 200);
    if (!targetId) throw new CloudError('INVALID_ARGUMENT', 'targetId is required.');
    const reason = input.reason.trim().slice(0, 200);
    if (!reason) throw new CloudError('INVALID_ARGUMENT', 'reason is required.');
    const description = input.description?.trim().slice(0, 2000);
    return this.store.insertReport({
      workspaceId: input.workspaceId,
      reporterUserId: input.reporterUserId ?? null,
      targetType,
      targetId,
      reason,
      ...(description ? { description } : {}),
      status: 'open',
      createdAt: this.now(),
      updatedAt: this.now(),
    });
  }

  async getReport(id: string): Promise<ContentReportRow | null> {
    return this.store.getReport(id);
  }

  async listReports(filter: Partial<ContentReportFilter> = {}): Promise<ContentReportRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    return this.store.listReports({
      ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.targetType ? { targetType: filter.targetType } : {}),
      ...(filter.targetId ? { targetId: filter.targetId } : {}),
      limit,
      offset,
    });
  }

  async reviewReport(input: {
    reportId: string;
    workspaceId?: string;
    actorUserId: string;
    decision: 'flag' | 'dismiss' | 'reviewing';
    categories?: string[];
    reason?: string;
    resolutionNote?: string;
  }): Promise<{ report: ContentReportRow; flag: ModerationFlagRow | null }> {
    const report = await this.store.getReport(input.reportId);
    if (!report || (input.workspaceId && report.workspaceId !== input.workspaceId)) {
      throw new CloudError('NOT_FOUND', 'Content report not found.', { status: 404 });
    }
    const now = this.now();
    if (input.decision === 'reviewing') {
      const updated = await this.store.updateReport(report.id, {
        status: 'reviewing',
        ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote.slice(0, 1000) } : {}),
      });
      return { report: updated, flag: null };
    }
    if (input.decision === 'dismiss') {
      const updated = await this.store.updateReport(report.id, {
        status: 'dismissed',
        resolvedBy: input.actorUserId,
        resolvedAt: now,
        ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote.slice(0, 1000) } : {}),
      });
      return { report: updated, flag: null };
    }
    if (input.decision !== 'flag') {
      throw new CloudError('INVALID_ARGUMENT', "decision must be 'flag', 'dismiss' or 'reviewing'.");
    }
    const flag = await this.flag({
      workspaceId: report.workspaceId,
      targetType: report.targetType,
      targetId: report.targetId,
      categories: input.categories && input.categories.length > 0 ? input.categories : ['user_report'],
      reason: input.reason?.trim() || `Reported: ${report.reason}`,
      source: 'report',
      createdBy: input.actorUserId,
      createdByType: 'admin',
      metadata: { reportId: report.id, reportReason: report.reason },
    });
    const updated = await this.store.updateReport(report.id, {
      status: 'resolved',
      moderationFlagId: flag.id,
      resolvedBy: input.actorUserId,
      resolvedAt: now,
      ...(input.resolutionNote !== undefined
        ? { resolutionNote: input.resolutionNote.slice(0, 1000) }
        : { resolutionNote: input.reason ?? null }),
    });
    return { report: updated, flag };
  }
}

export function createModerationServiceFromConfig(
  config: ModerationConfig,
  options: { store: ModerationStore; provider?: ModerationProvider; fetchImpl?: typeof fetch; now?: () => Date },
): ModerationService {
  return new ModerationService({
    store: options.store,
    config,
    enabled: config.MODERATION_ENABLED ?? false,
    failClosed: config.MODERATION_FAIL_CLOSED ?? true,
    ...(options.provider
      ? { provider: options.provider }
      : { provider: createModerationProviderFromConfig(config, options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }),
    ...(options.now ? { now: options.now } : {}),
  });
}

export function createModerationServiceForDb(
  db: Database,
  config: ModerationConfig,
  options: { provider?: ModerationProvider; fetchImpl?: typeof fetch; now?: () => Date; store?: ModerationStore } = {},
): ModerationService {
  void (db as unknown as NodePgDatabase<typeof saasSchema>);
  return createModerationServiceFromConfig(config, {
    store: options.store ?? createPostgresModerationStore(db),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

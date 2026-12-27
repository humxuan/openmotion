import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../infra/config.ts';
import {
  buildAiLabelMetadata, labelExportFile, labelMediaBuffer, type AiLabelMetadata, type AiLabelRecord,
} from './ai-label.ts';
import type { AiContentLabelRow, ComplianceStore, PrivacyRequestRow } from './store.ts';

export interface AiLabelingConfig {
  enabled: boolean;
  watermarkText: string;
  producer: string;
  siteName?: string;
  videoWatermark: boolean;
  ffmpegPath?: string;
}

export type AiLabelingConfigSource = Partial<Pick<AppConfig,
  | 'AI_CONTENT_LABELING_ENABLED' | 'AI_LABEL_TEXT' | 'AI_LABEL_PRODUCER' | 'AI_LABEL_VIDEO_WATERMARK'
  | 'SITE_NAME'
>>;

export function aiLabelingConfigFromAppConfig(config: AiLabelingConfigSource): AiLabelingConfig {
  return {
    enabled: config.AI_CONTENT_LABELING_ENABLED ?? true,
    watermarkText: config.AI_LABEL_TEXT?.trim() || 'AI生成',
    producer: config.AI_LABEL_PRODUCER?.trim() || config.SITE_NAME?.trim() || 'OpenMotion',
    ...(config.SITE_NAME?.trim() ? { siteName: config.SITE_NAME.trim() } : {}),
    videoWatermark: config.AI_LABEL_VIDEO_WATERMARK ?? true,
  };
}

export interface LabelMediaResult {
  bytes: Buffer;
  explicitVisible: boolean;
  metadataFormats: string[];
  record: AiLabelRecord;
}

export interface LabelExportResult {
  explicitVisible: boolean;
  metadataFormats: string[];
  sha256: string;
  record: AiLabelRecord;
}

export class AiLabelingService {
  readonly config: AiLabelingConfig;
  private readonly store?: ComplianceStore;
  private readonly nowFn: () => Date;

  constructor(options: { config: AiLabelingConfig; store?: ComplianceStore; now?: () => Date }) {
    this.config = options.config;
    this.store = options.store;
    this.nowFn = options.now ?? (() => new Date());
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  private buildRecord(produceId: string, explicitVisible: boolean, metadataFormats: string[]): AiLabelRecord {
    const metadata = buildAiLabelMetadata({ producer: this.config.producer, produceId });
    return {
      version: 1,
      metadata,
      explicit: {
        visibleWatermark: explicitVisible,
        watermarkText: this.config.watermarkText,
        ...(this.config.siteName ? { siteName: this.config.siteName } : {}),
      },
      implicit: { formats: metadataFormats },
    };
  }

  async labelBuffer(input: {
    bytes: Buffer;
    mimeType: string;
    format?: string;
    produceId: string;
    visibleWatermark?: boolean;
  }): Promise<LabelMediaResult | null> {
    if (!this.config.enabled) return null;
    const metadata = buildAiLabelMetadata({ producer: this.config.producer, produceId: input.produceId });
    const labeled = await labelMediaBuffer({
      bytes: input.bytes,
      mimeType: input.mimeType,
      ...(input.format ? { format: input.format } : {}),
      metadata,
      visibleWatermark: input.visibleWatermark ?? true,
      watermarkText: this.config.watermarkText,
      ...(this.config.siteName ? { siteName: this.config.siteName } : {}),
      videoWatermark: this.config.videoWatermark,
    });
    return {
      bytes: labeled.bytes,
      explicitVisible: labeled.explicitVisible,
      metadataFormats: labeled.metadataFormats,
      record: this.buildRecord(input.produceId, labeled.explicitVisible, labeled.metadataFormats),
    };
  }

  async labelExportFile(input: {
    filePath: string;
    format: string;
    mimeType: string;
    produceId: string;
  }): Promise<LabelExportResult | null> {
    if (!this.config.enabled) return null;
    const metadata = buildAiLabelMetadata({ producer: this.config.producer, produceId: input.produceId });
    const labeled = await labelExportFile({
      filePath: input.filePath,
      format: input.format,
      mimeType: input.mimeType,
      metadata,
      visibleWatermark: true,
      watermarkText: this.config.watermarkText,
      ...(this.config.siteName ? { siteName: this.config.siteName } : {}),
      videoWatermark: this.config.videoWatermark,
      ...(this.config.ffmpegPath ? { ffmpegPath: this.config.ffmpegPath } : {}),
    });
    return {
      explicitVisible: labeled.explicitVisible,
      metadataFormats: labeled.metadataFormats,
      sha256: labeled.sha256,
      record: this.buildRecord(input.produceId, labeled.explicitVisible, labeled.metadataFormats),
    };
  }

  async recordLabel(input: {
    workspaceId: string;
    targetType: 'asset' | 'export' | 'generation';
    targetId: string;
    record: AiLabelRecord;
  }): Promise<AiContentLabelRow | null> {
    if (!this.store) return null;
    return this.store.upsertLabel({
      workspaceId: input.workspaceId,
      targetType: input.targetType,
      targetId: input.targetId,
      explicitVisible: input.record.explicit.visibleWatermark,
      metadataFormats: input.record.implicit.formats,
      label: input.record as unknown as Record<string, unknown>,
      updatedAt: this.nowFn(),
    });
  }

  async getLabel(workspaceId: string, targetType: string, targetId: string): Promise<AiContentLabelRow | null> {
    if (!this.store) return null;
    return this.store.getLabel(workspaceId, targetType, targetId);
  }

  async listLabels(workspaceId: string, options: { targetType?: string; limit?: number; offset?: number } = {}): Promise<AiContentLabelRow[]> {
    if (!this.store) return [];
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    return this.store.listLabels(workspaceId, {
      ...(options.targetType ? { targetType: options.targetType } : {}),
      limit,
      offset,
    });
  }
}

export const PRIVACY_REQUEST_TYPES = ['export', 'delete'] as const;
export type PrivacyRequestType = (typeof PRIVACY_REQUEST_TYPES)[number];
export const PRIVACY_REQUEST_STATUSES = ['pending', 'processing', 'completed', 'rejected'] as const;
export type PrivacyRequestStatus = (typeof PRIVACY_REQUEST_STATUSES)[number];

export class PrivacyService {
  private readonly store: ComplianceStore;
  private readonly nowFn: () => Date;

  constructor(options: { store: ComplianceStore; now?: () => Date }) {
    this.store = options.store;
    this.nowFn = options.now ?? (() => new Date());
  }

  async create(input: {
    workspaceId: string;
    userId: string;
    type: string;
    note?: string;
  }): Promise<PrivacyRequestRow> {
    if (!(PRIVACY_REQUEST_TYPES as readonly string[]).includes(input.type)) {
      throw new Error('Invalid privacy request type');
    }
    const note = input.note?.trim().slice(0, 500);
    return this.store.insertPrivacyRequest({
      workspaceId: input.workspaceId,
      userId: input.userId,
      type: input.type,
      status: 'pending',
      ...(note ? { note } : {}),
      payload: { requestedAt: this.nowFn().toISOString() },
    });
  }

  async get(id: string): Promise<PrivacyRequestRow | null> {
    return this.store.getPrivacyRequest(id);
  }

  async list(filter: {
    workspaceId?: string;
    userId?: string;
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<PrivacyRequestRow[]> {
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    return this.store.listPrivacyRequests({
      ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
      ...(filter.userId ? { userId: filter.userId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      limit,
      offset,
    });
  }

  async process(input: {
    id: string;
    status: string;
    resolutionNote?: string;
    processedBy: string;
  }): Promise<PrivacyRequestRow> {
    if (!(PRIVACY_REQUEST_STATUSES as readonly string[]).includes(input.status)) {
      throw new Error('Invalid privacy request status');
    }
    const existing = await this.store.getPrivacyRequest(input.id);
    if (!existing) throw new Error('Privacy request not found');
    return this.store.updatePrivacyRequest(input.id, {
      status: input.status,
      ...(input.resolutionNote !== undefined ? { resolutionNote: input.resolutionNote.slice(0, 1000) } : {}),
      processedBy: input.processedBy,
      processedAt: this.nowFn(),
    });
  }
}

export function serializePrivacyRequest(row: PrivacyRequestRow) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    type: row.type,
    status: row.status,
    note: row.note,
    resolutionNote: row.resolutionNote,
    processedBy: row.processedBy,
    processedAt: row.processedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function serializeAiLabel(row: AiContentLabelRow) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    targetType: row.targetType,
    targetId: row.targetId,
    explicitVisible: row.explicitVisible,
    metadataFormats: row.metadataFormats,
    label: row.label,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Generate a deterministic produce id for ad-hoc labeling when no asset/job id is available. */
export function deriveProduceId(seed: string | undefined): string {
  return seed?.trim() || randomUUID();
}

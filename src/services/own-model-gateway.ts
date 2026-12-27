import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Modality, Model } from '../../shared/gateway.ts';
import { LedgerBillingHooks, NoopBillingHooks, type BillingHooks } from '../billing/hooks.ts';
import { BillingError } from '../billing/errors.ts';
import { isCloudError } from '../contracts/errors.ts';
import type { ModerationService } from '../moderation/service.ts';
import type { BillingService } from '../billing/service.ts';
import { createBillingServiceForDb } from '../billing/runtime.ts';
import { createDb, createDbPool, type Database } from '../db/client.ts';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as saasSchema from '../db/schema/saas/index.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;
import { modelCatalog } from '../db/schema/saas/providers.ts';
import type { AppConfig } from '../infra/config.ts';
import { ensureSeedCatalog, seedModelRows } from '../providers/catalog.ts';
import {
  ProviderCredentialService,
  type PublicProviderCredential,
} from '../providers/credentials.ts';
import { ProviderHttpError, providerDownloadStream, sanitizeProviderText } from '../providers/http.ts';
import {
  findProviderDefinition,
  listProviderDefinitions,
  parseAllowedHosts,
  providerCapabilities,
  resolveProviderAdapter,
} from '../providers/registry.ts';
import type { LlmChatInput, LlmChunk, ProviderCapabilities } from '../providers/types.ts';
import { MockLlmProvider } from '../providers/mock.ts';
import { MockModelGateway, type MockModelGatewayOptions } from './mock-model-adapter.ts';
import {
  GatewayError,
  type GatewayBillingSummary,
  type GatewayCallContext,
  type GatewayStatusProvider,
  type GatewaySubmitInput,
  type GatewayTaskOutput,
  type GatewayTaskPollResult,
  type LinkModelEntry,
  type PlatformModelGateway,
  type TranscriptSegment,
} from './model-gateway.ts';

export interface OwnModelGatewayOptions {
  /** Provider overrides used by deterministic local development and tests. */
  mock?: MockModelGatewayOptions;
  /** Placeholder plan label until the billing ledger (S4) replaces the local summary. */
  plan?: string;
  /** Shared application database; when omitted a lazy pool is created only if `lazyDb` is true. */
  db?: Database;
  config?: Partial<AppConfig>;
  credentials?: ProviderCredentialService;
  logger?: {
    info?: (message: string, meta?: Record<string, unknown>) => void;
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
  fetchImpl?: typeof fetch;
  /** Create a small lazy database pool from `config.DATABASE_URL` (worker processes). */
  lazyDb?: boolean;
  /** Override `PROVIDER_MOCK_ENABLED` (defaults to config value, or true when no config is supplied). */
  mockEnabled?: boolean;
  billingHooks?: BillingHooks;
  /** Ledger-backed billing service used for the local subscription/credit summary. */
  billing?: BillingService;
  /** Optional S6 content moderation check applied to generation prompts before holds. */
  moderation?: Pick<ModerationService, 'assertTextAllowed'>;
}

interface CatalogModelRow {
  provider: string;
  modelId: string;
  displayName: string;
  modalities: string[];
  capabilities: Record<string, unknown>;
  enabled: boolean;
}

type ParsedModelRoute = { provider: string; modelId: string };

function parseModelRoute(raw: string): ParsedModelRoute {
  const index = raw.indexOf(':');
  if (index > 0) {
    return { provider: raw.slice(0, index), modelId: raw.slice(index + 1) };
  }
  // Legacy unprefixed IDs are the deterministic mock provider.
  return { provider: 'mock', modelId: raw };
}

function routeFromRemoteTaskId(remoteTaskId: string): { provider: string; nativeId: string } | null {
  if (!remoteTaskId.startsWith('own:')) return null;
  const rest = remoteTaskId.slice(4);
  const index = rest.indexOf(':');
  if (index <= 0) return null;
  return { provider: rest.slice(0, index), nativeId: rest.slice(index + 1) };
}

function capabilitiesForProvider(provider: string): ProviderCapabilities {
  return provider === 'mock' || provider === 'opendesign'
    ? { llm: true, vision: true, image: true, video: true, speech: true, tts: true, asr: true }
    : providerCapabilities(provider);
}

function capabilitySupportsModality(capabilities: ProviderCapabilities, modality: Modality): boolean {
  if (modality === 'image') return Boolean(capabilities.image);
  if (modality === 'video') return Boolean(capabilities.video);
  return Boolean(capabilities.tts || capabilities.speech);
}

function modalityFromCatalogRow(row: CatalogModelRow): Modality | null {
  if (!row.enabled) return null;
  if (row.modalities.includes('image')) return 'image';
  if (row.modalities.includes('video')) return 'video';
  if (row.modalities.includes('audio') || row.modalities.includes('tts')) return 'audio';
  return null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function catalogRowToModel(row: CatalogModelRow, modality: Modality): Model {
  const caps = stringArray(row.capabilities.caps);
  const supportsEdit = caps.includes('edit') || caps.includes('i2i') || caps.includes('image_edit');
  const supportsI2v = caps.includes('i2v') || caps.some(cap => cap.includes('first_frame'));
  const supportsImageReference = modality === 'image' ? supportsEdit : modality === 'video' ? supportsI2v : false;
  const mode = modality === 'image'
    ? supportsEdit ? 'image-to-image' : 'text-to-image'
    : modality === 'video'
      ? supportsI2v ? 'image-to-video' : 'text-to-video'
      : 'text-to-speech';
  return {
    id: `${row.provider}:${row.modelId}`,
    provider: row.provider,
    modelId: row.modelId,
    label: row.displayName || row.modelId,
    modality,
    source: 'live',
    mode,
    supportsImageReference,
    maxInputImages: supportsImageReference ? 1 : 0,
  };
}

function gatewayErrorFromProviderError(error: ProviderHttpError): GatewayError {
  const statusByCode: Record<string, number> = {
    provider_not_configured: 503,
    provider_unauthorized: 502,
    provider_rate_limited: 429,
    provider_quota_exhausted: 502,
    content_policy_rejected: 422,
    provider_timeout: 504,
    provider_unreachable: 502,
    provider_host_blocked: 400,
    provider_configuration_invalid: 400,
    invalid_request: 400,
    request_cancelled: 499,
  };
  return new GatewayError(error.code, error.message, {
    status: statusByCode[error.code] ?? 502,
    retryable: error.retryable,
    outcomeUnknown: error.outcomeUnknown,
  });
}

/**
 * Self-hosted `PlatformModelGateway` (`MODEL_GATEWAY_MODE=own`).
 *
 * Routes models by `<provider>:<modelId>` through `src/providers` adapters using
 * platform or workspace BYOK credentials; the deterministic mock provider remains
 * available only when explicitly enabled (`PROVIDER_MOCK_ENABLED=true`) so offline
 * development and tests keep working alongside real channels.
 */
export class OwnModelGateway implements PlatformModelGateway {
  readonly providerId = 'own' as const;
  readonly mode = 'own' as const;
  private readonly mockGateway: MockModelGateway;
  private readonly plan: string;
  private readonly config?: Partial<AppConfig>;
  private readonly logger?: OwnModelGatewayOptions['logger'];
  private readonly fetchImpl?: typeof fetch;
  private readonly lazyDb: boolean;
  private readonly mockEnabled: boolean;
  private readonly allowedHosts: string[];
  private readonly billingHooks: BillingHooks;
  private billingService?: BillingService;
  private readonly moderation?: Pick<ModerationService, 'assertTextAllowed'>;
  private readonly credentials: ProviderCredentialService;
  private db?: Database;
  private pool?: ReturnType<typeof createDbPool>;
  private seedPromise?: Promise<void>;
  private catalogRows?: CatalogModelRow[];
  private catalogLoadedAt = 0;
  private readonly references = new Map<string, { bytes: Buffer; mimeType: string }>();

  constructor(options: OwnModelGatewayOptions = {}) {
    this.config = options.config;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl;
    this.lazyDb = Boolean(options.lazyDb);
    this.db = options.db;
    this.plan = options.plan ?? 'self-hosted';
    this.mockEnabled = options.mockEnabled
      ?? options.config?.PROVIDER_MOCK_ENABLED
      ?? (options.config === undefined);
    this.allowedHosts = parseAllowedHosts(options.config?.PROVIDER_ALLOWED_HOSTS);
    this.billingHooks = options.billingHooks ?? new NoopBillingHooks();
    this.billingService = options.billing;
    this.moderation = options.moderation;
    this.credentials = options.credentials ?? new ProviderCredentialService({
      db: options.db,
      getDb: options.db ? undefined : () => this.getDb(),
      config: options.config,
    });
    this.mockGateway = new MockModelGateway(options.mock);
  }

  private getDb(): Database | undefined {
    if (this.db) return this.db;
    if (this.lazyDb && this.config?.DATABASE_URL) {
      this.pool = createDbPool({
        connectionString: this.config.DATABASE_URL,
        max: 2,
        allowExitOnIdle: true,
      });
      this.db = createDb(this.pool);
      return this.db;
    }
    return undefined;
  }

  private async loadCatalogRows(refresh: boolean): Promise<CatalogModelRow[]> {
    const now = Date.now();
    if (!refresh && this.catalogRows && now - this.catalogLoadedAt < 5_000) {
      return this.catalogRows;
    }
    const db = this.getDb();
    if (!db) {
      const rows = seedModelRows();
      this.catalogRows = rows;
      this.catalogLoadedAt = now;
      return rows;
    }
    try {
      if (!this.seedPromise) {
        this.seedPromise = ensureSeedCatalog(db).catch((error) => {
          this.logger?.warn?.('Could not seed model catalog', { error: error instanceof Error ? error.message : String(error) });
        });
      }
      await this.seedPromise;
      const rows = await (db as unknown as SaasDb)
        .select({
          provider: modelCatalog.provider,
          modelId: modelCatalog.modelId,
          displayName: modelCatalog.displayName,
          modalities: modelCatalog.modalities,
          capabilities: modelCatalog.capabilities,
          enabled: modelCatalog.enabled,
        })
        .from(modelCatalog)
        .where(eq(modelCatalog.enabled, true));
      const mapped: CatalogModelRow[] = rows.map(row => ({
        provider: row.provider,
        modelId: row.modelId,
        displayName: row.displayName,
        modalities: Array.isArray(row.modalities) ? row.modalities : [],
        capabilities: row.capabilities && typeof row.capabilities === 'object' ? row.capabilities : {},
        enabled: row.enabled,
      }));
      this.catalogRows = mapped.length > 0 ? mapped : seedModelRows();
      this.catalogLoadedAt = now;
      return this.catalogRows;
    } catch (error) {
      this.logger?.warn?.('Model catalog query failed; falling back to seed presets', {
        error: error instanceof Error ? error.message : String(error),
      });
      const rows = seedModelRows();
      this.catalogRows = rows;
      this.catalogLoadedAt = now;
      return rows;
    }
  }

  private async configuredProviderStates(workspaceId: string | null): Promise<{
    states: PublicProviderCredential[];
    byProvider: Map<string, PublicProviderCredential>;
  }> {
    const providerIds = listProviderDefinitions().map(definition => definition.id);
    const states = await this.credentials.listPublic(workspaceId, providerIds);
    const byProvider = new Map(states.map(state => [state.provider, state]));
    return { states, byProvider };
  }

  async listMediaModels(ctx: GatewayCallContext, options?: { refresh?: boolean }): Promise<Model[]> {
    const rows = await this.loadCatalogRows(Boolean(options?.refresh));
    const { byProvider } = await this.configuredProviderStates(ctx.workspaceId ?? null);
    const models: Model[] = [];
    for (const row of rows) {
      const modality = modalityFromCatalogRow(row);
      if (!modality) continue;
      if (!byProvider.get(row.provider)?.configured) continue;
      if (!capabilitySupportsModality(capabilitiesForProvider(row.provider), modality)) continue;
      models.push(catalogRowToModel(row, modality));
    }
    if (this.mockEnabled) {
      const mockModels = await this.mockGateway.listMediaModels(ctx);
      models.push(...mockModels);
    }
    return models;
  }

  async listLinkModels(ctx: GatewayCallContext): Promise<LinkModelEntry[]> {
    if (this.mockEnabled) return this.mockGateway.listLinkModels?.(ctx) ?? [];
    return [];
  }

  async listProviders(ctx: GatewayCallContext): Promise<GatewayStatusProvider[]> {
    const { states } = await this.configuredProviderStates(ctx.workspaceId ?? null);
    const providers: GatewayStatusProvider[] = [];
    for (const state of states) {
      if (!state.configured) continue;
      const definition = findProviderDefinition(state.provider);
      providers.push({
        id: state.provider,
        label: definition?.label ?? state.provider,
        reason: definition ? `Self-hosted model gateway (${definition.label})` : 'Self-hosted model gateway',
        enabled: true,
        configured: true,
        credentialSource: state.scope === 'environment' ? 'environment' : 'stored',
        verification: 'verified',
      });
    }
    if (this.mockEnabled) {
      providers.push({
        id: 'opendesign',
        label: this.config?.SITE_NAME?.trim() || 'Self-hosted gateway',
        reason: 'Self-hosted model gateway',
        enabled: true,
        configured: true,
        credentialSource: 'environment',
        verification: 'verified',
      });
    }
    return providers;
  }

  async uploadReference(
    _ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }> {
    const remoteAssetId = `ref_${randomUUID()}`;
    this.references.set(remoteAssetId, { bytes: Buffer.from(input.bytes), mimeType: input.mimeType });
    if (this.references.size > 500) {
      const oldest = this.references.keys().next().value;
      if (oldest) this.references.delete(oldest);
    }
    return { remoteAssetId };
  }

  private resolveReference = (remoteAssetId: string): { bytes: Buffer; mimeType: string } | undefined => {
    return this.references.get(remoteAssetId);
  };

  async submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }> {
    const route = parseModelRoute(input.modelId);
    const isMockRoute = route.provider === 'mock' || route.provider === 'opendesign';
    if (isMockRoute) {
      if (!this.mockEnabled) {
        throw new GatewayError(
          'provider_not_configured',
          'The legacy mock provider is disabled. Configure a real provider channel or set PROVIDER_MOCK_ENABLED=true.',
          { status: 503 },
        );
      }
    } else {
      if (!findProviderDefinition(route.provider)) {
        throw new GatewayError('invalid_request', `Unknown model provider '${route.provider}'.`, { status: 400 });
      }
      if (this.config?.PROVIDER_KILL_SWITCH) {
        throw new GatewayError('provider_kill_switch', undefined, { status: 503 });
      }
    }
    if (this.moderation) {
      try {
        await this.moderation.assertTextAllowed({
          workspaceId: ctx.workspaceId,
          text: input.prompt,
          targetType: 'generation',
          targetId: input.jobId,
          ...(ctx.appUserId ? { userId: ctx.appUserId } : {}),
        });
      } catch (error) {
        if (isCloudError(error)) {
          throw new GatewayError(
            'content_policy_rejected',
            error.message,
            { status: error.status === 503 ? 503 : 403 },
          );
        }
        throw error;
      }
    }
    const billingCtx = {
      workspaceId: ctx.workspaceId,
      jobId: input.jobId,
      modality: input.modality,
      provider: route.provider,
      modelId: route.modelId,
      prompt: input.prompt,
      parameters: input.parameters,
    };
    let holdId: string | undefined;
    const billingHooks = this.resolveBillingHooks();
    try {
      const hold = await billingHooks.assertAndHold(billingCtx);
      if (hold && typeof hold === 'object') holdId = hold.holdId;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      if (error instanceof BillingError) {
        throw new GatewayError(error.code, error.message, { status: error.status });
      }
      throw new GatewayError('insufficient_credits', error instanceof Error ? error.message : undefined, { status: 402 });
    }
    try {
      if (isMockRoute) {
        const submitted = await this.mockGateway.submitTask(ctx, { ...input, modelId: route.modelId });
        return { remoteTaskId: submitted.remoteTaskId };
      }
      const resolved = await resolveProviderAdapter(route.provider, {
        credentials: this.credentials,
        workspaceId: ctx.workspaceId,
        allowedHosts: this.allowedHosts,
        signal: ctx.signal,
        fetchImpl: this.fetchImpl,
        resolveReference: this.resolveReference,
      });
      if (!resolved) {
        throw new GatewayError(
          'provider_not_configured',
          `Provider '${route.provider}' is not configured. Add a platform credential or workspace BYOK key.`,
          { status: 503 },
        );
      }
      const nativeInput: GatewaySubmitInput = { ...input, modelId: route.modelId };
      const submitted = await resolved.adapter.submit(nativeInput, resolved.runtime);
      return { remoteTaskId: `own:${route.provider}:${submitted.remoteTaskId}` };
    } catch (error) {
      await Promise.resolve(billingHooks.release?.({ ...billingCtx, ...(holdId ? { holdId } : {}), reason: 'submit_failed' })).catch(() => undefined);
      if (error instanceof GatewayError) throw error;
      if (error instanceof ProviderHttpError) throw gatewayErrorFromProviderError(error);
      throw new GatewayError(
        'provider_error',
        error instanceof Error ? sanitizeProviderText(error.message, { apiKey: '', extra: {} }) : undefined,
        { status: 502 },
      );
    }
  }

  async pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult> {
    const route = routeFromRemoteTaskId(input.remoteTaskId);
    if (!route) {
      if (this.mockEnabled) return this.mockGateway.pollTask(ctx, input);
      throw new GatewayError('invalid_request', `Unknown remote task id '${input.remoteTaskId}'.`, { status: 400 });
    }
    if (!findProviderDefinition(route.provider)) {
      throw new GatewayError('invalid_request', `Unknown model provider '${route.provider}'.`, { status: 400 });
    }
    const resolved = await resolveProviderAdapter(route.provider, {
      credentials: this.credentials,
      workspaceId: ctx.workspaceId,
      allowedHosts: this.allowedHosts,
      signal: ctx.signal,
      fetchImpl: this.fetchImpl,
      resolveReference: this.resolveReference,
    });
    if (!resolved) {
      throw new GatewayError(
        'provider_not_configured',
        `Provider '${route.provider}' credentials are unavailable while polling this task.`,
        { status: 503 },
      );
    }
    try {
      return await resolved.adapter.poll({ modality: input.modality, remoteTaskId: route.nativeId }, resolved.runtime);
    } catch (error) {
      if (error instanceof ProviderHttpError) throw gatewayErrorFromProviderError(error);
      throw error;
    }
  }

  async cancelTask(ctx: GatewayCallContext, input: { modality: Modality; remoteTaskId: string }): Promise<void> {
    const route = routeFromRemoteTaskId(input.remoteTaskId);
    if (!route) return;
    const resolved = await resolveProviderAdapter(route.provider, {
      credentials: this.credentials,
      workspaceId: ctx.workspaceId,
      allowedHosts: this.allowedHosts,
      signal: ctx.signal,
      fetchImpl: this.fetchImpl,
      resolveReference: this.resolveReference,
    });
    await resolved?.adapter.cancel?.({ modality: input.modality, remoteTaskId: route.nativeId }, resolved.runtime);
  }

  downloadOutput(ctx: GatewayCallContext, output: GatewayTaskOutput): Promise<ReadableStream<Uint8Array>> {
    if (output.inlineBytes) {
      const bytes = output.inlineBytes;
      return Promise.resolve(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      }));
    }
    if (output.downloadUrl) {
      return providerDownloadStream({
        provider: 'openai-compatible',
        baseUrl: '',
        apiKey: '',
        extra: {},
        allowedHosts: this.allowedHosts,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      }, output.downloadUrl);
    }
    return Promise.reject(new GatewayError('provider_error', 'Generation output has no downloadable content.', { status: 502 }));
  }

  /** Lazily build the ledger-backed billing service for worker gateways that use a lazy DB. */
  private resolveBillingService(): BillingService | undefined {
    if (this.billingService) return this.billingService;
    if (!this.lazyDb || !this.config?.SAAS_BILLING_ENABLED) return undefined;
    const db = this.getDb();
    if (!db) return undefined;
    this.billingService = createBillingServiceForDb(db, this.config);
    return this.billingService;
  }

  private resolveBillingHooks(): BillingHooks {
    if (!(this.billingHooks instanceof NoopBillingHooks)) return this.billingHooks;
    const billing = this.resolveBillingService();
    return billing ? new LedgerBillingHooks(billing) : this.billingHooks;
  }

  /** Local subscription/credit summary from the SaaS billing ledger when wiring is enabled. */
  async getBillingSummary(ctx: GatewayCallContext): Promise<GatewayBillingSummary> {
    const billing = this.resolveBillingService();
    if (billing) {
      const summary = await billing.getGatewaySummary(ctx.workspaceId);
      return {
        plan: summary.plan,
        planCode: summary.planCode,
        mediaEntitlement: summary.mediaEntitlement,
        hasBalance: summary.hasBalance,
        credits: summary.credits,
      };
    }
    return {
      plan: this.plan,
      mediaEntitlement: 'included',
      hasBalance: true,
    };
  }

  async transcribeAudio(
    ctx: GatewayCallContext,
    input: {
      audioWav: Buffer;
      modelId?: string;
      language?: string;
      parameters?: Record<string, unknown>;
    },
  ): Promise<TranscriptSegment[]> {
    const requested = input.modelId?.trim();
    const route = requested ? parseModelRoute(requested) : { provider: 'self-hosted', modelId: 'faster-whisper-large-v3' };
    const isMockRoute = route.provider === 'mock' || route.provider === 'opendesign';
    if (isMockRoute && !this.mockEnabled) {
      throw new GatewayError('provider_not_configured', 'The legacy mock provider is disabled.', { status: 503 });
    }
    let asrRefId: string | undefined;
    const billing = this.resolveBillingService();
    if (billing) {
      asrRefId = randomUUID();
      try {
        await billing.authorizeAsrAndHold({
          workspaceId: ctx.workspaceId,
          refId: asrRefId,
          provider: route.provider,
          modelId: route.modelId,
          bytes: input.audioWav.byteLength,
        });
      } catch (error) {
        if (error instanceof BillingError) {
          throw new GatewayError(error.code, error.message, { status: error.status });
        }
        throw error;
      }
    }
    try {
      let segments: TranscriptSegment[];
      if (isMockRoute) {
        segments = await this.mockGateway.transcribeAudio?.(ctx, input) ?? [];
      } else {
        const resolved = await resolveProviderAdapter(route.provider, {
          credentials: this.credentials,
          workspaceId: ctx.workspaceId,
          allowedHosts: this.allowedHosts,
          signal: ctx.signal,
          fetchImpl: this.fetchImpl,
        });
        if (!resolved?.adapter.transcribe) {
          throw new GatewayError(
            'provider_not_configured',
            `No transcription provider is configured for '${route.provider}'. Configure SELF_HOSTED_BASE_URL for Whisper-compatible ASR.`,
            { status: 503 },
          );
        }
        segments = await resolved.adapter.transcribe(input.audioWav, {
          model: route.modelId,
          ...(input.language ? { language: input.language } : {}),
        }, resolved.runtime);
      }
      if (billing && asrRefId) {
        await billing.settleAsr({
          workspaceId: ctx.workspaceId,
          refId: asrRefId,
          seconds: 0.1,
        }).catch(() => undefined);
      }
      return segments;
    } catch (error) {
      if (billing && asrRefId) {
        await billing.releaseJob({
          workspaceId: ctx.workspaceId,
          refType: 'asr',
          refId: asrRefId,
          reason: 'asr_failed',
        }).catch(() => undefined);
      }
      throw error;
    }
  }

  /** Streaming LLM chat used by the hosted agent (S3). */
  async *chatCompletion(ctx: GatewayCallContext, input: LlmChatInput): AsyncGenerator<LlmChunk> {
    const route = parseModelRoute(input.model);
    const isMockRoute = route.provider === 'mock' || route.provider === 'opendesign';
    if (isMockRoute) {
      if (!this.mockEnabled) {
        throw new GatewayError(
          'provider_not_configured',
          'The legacy mock provider is disabled. Configure a real provider channel or set PROVIDER_MOCK_ENABLED=true.',
          { status: 503 },
        );
      }
      const mock = new MockLlmProvider();
      yield* mock.chat({
        messages: input.messages as Array<{ role: string; content: unknown }>,
        model: route.modelId,
      });
      return;
    }
    if (!findProviderDefinition(route.provider)) {
      throw new GatewayError('invalid_request', `Unknown model provider '${route.provider}'.`, { status: 400 });
    }
    if (this.config?.PROVIDER_KILL_SWITCH) {
      throw new GatewayError('provider_kill_switch', undefined, { status: 503 });
    }
    const signal = input.signal ?? ctx.signal;
    const resolved = await resolveProviderAdapter(route.provider, {
      credentials: this.credentials,
      workspaceId: ctx.workspaceId,
      allowedHosts: this.allowedHosts,
      ...(signal ? { signal } : {}),
      fetchImpl: this.fetchImpl,
    });
    if (!resolved || !resolved.adapter.capabilities.llm) {
      throw new GatewayError(
        'provider_not_configured',
        `Provider '${route.provider}' is not configured for LLM chat. Add a credential or configure the provider environment.`,
        { status: 503 },
      );
    }
    yield* resolved.adapter.chat({ ...input, model: route.modelId, ...(signal ? { signal } : {}) });
  }

  async settleBillingJob(input: {
    workspaceId: string;
    jobId: string;
    modality?: Modality;
    provider?: string;
    modelId?: string;
    usage?: Record<string, unknown>;
  }): Promise<void> {
    const billing = this.resolveBillingService();
    if (billing) {
      await billing.settleJob(input);
      return;
    }
    await this.billingHooks.settleJob?.(input);
  }

  async releaseBillingJob(input: { workspaceId: string; jobId: string; reason?: string }): Promise<void> {
    const billing = this.resolveBillingService();
    if (billing) {
      await billing.releaseJob({ workspaceId: input.workspaceId, jobId: input.jobId, ...(input.reason ? { reason: input.reason } : {}) });
      return;
    }
    await this.billingHooks.releaseJob?.(input);
  }
}

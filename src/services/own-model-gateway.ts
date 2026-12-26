import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Modality, Model } from '../../shared/gateway.ts';
import { NoopBillingHooks, type BillingHooks } from '../billing/hooks.ts';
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
import type { ProviderCapabilities } from '../providers/types.ts';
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
    if (route.provider === 'mock' || route.provider === 'opendesign') {
      if (!this.mockEnabled) {
        throw new GatewayError(
          'provider_not_configured',
          'The legacy mock provider is disabled. Configure a real provider channel or set PROVIDER_MOCK_ENABLED=true.',
          { status: 503 },
        );
      }
      return this.mockGateway.submitTask(ctx, { ...input, modelId: route.modelId });
    }
    if (!findProviderDefinition(route.provider)) {
      throw new GatewayError('invalid_request', `Unknown model provider '${route.provider}'.`, { status: 400 });
    }
    if (this.config?.PROVIDER_KILL_SWITCH) {
      throw new GatewayError('provider_kill_switch', undefined, { status: 503 });
    }
    const billingCtx = {
      workspaceId: ctx.workspaceId,
      jobId: input.jobId,
      modality: input.modality,
      provider: route.provider,
      modelId: route.modelId,
    };
    let holdId: string | undefined;
    try {
      const hold = await this.billingHooks.assertAndHold(billingCtx);
      if (hold && typeof hold === 'object') holdId = hold.holdId;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      throw new GatewayError('insufficient_credits', error instanceof Error ? error.message : undefined, { status: 402 });
    }
    try {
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
      await Promise.resolve(this.billingHooks.release?.({ ...billingCtx, ...(holdId ? { holdId } : {}), reason: 'submit_failed' })).catch(() => undefined);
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

  /** Local placeholder subscription summary until S4 wires billing accounts and ledgers. */
  async getBillingSummary(_ctx: GatewayCallContext): Promise<GatewayBillingSummary> {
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
    if (route.provider === 'mock' || route.provider === 'opendesign') {
      if (this.mockEnabled) return this.mockGateway.transcribeAudio?.(ctx, input) ?? [];
      throw new GatewayError('provider_not_configured', 'The legacy mock provider is disabled.', { status: 503 });
    }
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
    return resolved.adapter.transcribe(input.audioWav, {
      model: route.modelId,
      ...(input.language ? { language: input.language } : {}),
    }, resolved.runtime);
  }
}

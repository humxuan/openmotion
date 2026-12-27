import type { GatewayStatus, Modality, Model, ProviderState } from '../../shared/gateway.ts';
import type { LlmChatInput, LlmChunk } from '../providers/types.ts';
import type { AuthContext } from '../contracts/auth.ts';
import type { WorkspaceDefaultModels } from '../db/schema/auth.ts';
import type { AppConfig } from '../infra/config.ts';
import { MockModelGateway, type MockModelGatewayOptions } from './mock-model-adapter.ts';
import { OpenDesignModelGateway, type OpenDesignGatewayOptions } from './opendesign-adapter.ts';
import { OwnModelGateway, type OwnModelGatewayOptions } from './own-model-gateway.ts';

export interface GatewayCallContext {
  readonly workspaceId: string;
  readonly externalWorkspaceId?: string | null;
  readonly externalUserId?: string | null;
  readonly appUserId?: string | null;
  readonly amrWorkspaceMemberId?: string | null;
  readonly amrWorkspaceRole?: 'owner' | 'admin' | 'member' | null;
  readonly amrWorkspaceLifecycleState?: string | null;
  readonly signal?: AbortSignal;
  readonly idempotencyKey?: string;
}

export function gatewayCallContextFromAuth(
  auth: Pick<
    AuthContext,
    | 'workspaceId'
    | 'externalWorkspaceId'
    | 'authUserId'
    | 'appUserId'
    | 'amrWorkspaceMemberId'
    | 'amrWorkspaceRole'
    | 'amrWorkspaceLifecycleState'
  >,
  extra: Pick<GatewayCallContext, 'signal' | 'idempotencyKey'> = {},
): GatewayCallContext {
  return {
    workspaceId: auth.workspaceId,
    externalWorkspaceId: auth.externalWorkspaceId,
    externalUserId: auth.authUserId ?? null,
    appUserId: auth.appUserId ?? null,
    amrWorkspaceMemberId: auth.amrWorkspaceMemberId ?? null,
    amrWorkspaceRole: auth.amrWorkspaceRole ?? null,
    amrWorkspaceLifecycleState: auth.amrWorkspaceLifecycleState ?? null,
    ...extra,
  };
}

export interface GatewayUploadedInput {
  readonly remoteAssetId: string;
  readonly role?: 'first_frame' | 'last_frame' | 'reference';
}

export interface GatewaySubmitInput {
  readonly jobId: string;
  readonly modality: Modality;
  readonly mode: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech';
  readonly modelId: string; // Unprefixed OpenDesign model ID, e.g. 'wan-2.7'
  readonly prompt: string;
  readonly parameters: Record<string, unknown>;
  readonly inputs: readonly GatewayUploadedInput[];
  readonly model?: Model;
}

export interface GatewayTaskOutput {
  readonly remoteAssetId?: string;
  readonly downloadUrl?: string;
  readonly contentPath?: string;
  readonly inlineBytes?: Buffer;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}

export interface GatewayTaskError {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly outcomeUnknown?: boolean;
  /** The remote task has settled: querying it again returns this same error, even when the outcome is unknown. */
  readonly remoteTerminal?: boolean;
}

export interface GatewayTaskPollResult {
  readonly remoteTaskId: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly outputs?: readonly GatewayTaskOutput[];
  readonly metadata?: Record<string, unknown>;
  readonly error?: GatewayTaskError;
}

export interface GatewayBillingSummary {
  readonly plan: string;
  readonly mediaEntitlement: 'included' | 'not-included' | 'unknown';
  readonly hasBalance?: boolean;
  readonly balanceUsd?: string | null;
  readonly planCode?: string;
  readonly credits?: {
    readonly balanceMicro: number;
    readonly heldMicro: number;
    readonly availableMicro: number;
    readonly availableCredits: number;
    readonly unit: 'micro_credit';
  };
  readonly quota?: {
    readonly kind: '5h' | '7d';
    readonly remainingPercent: number;
    readonly resetsAt: string | null;
  };
  readonly unavailable?: boolean;
  readonly errorStatus?: number;
}

export interface LinkModelEntry {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
}

export interface TranscriptSegment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface PlatformModelGateway {
  readonly providerId: 'opendesign' | 'own';
  readonly mode: 'opendesign' | 'mock' | 'own';
  listMediaModels(ctx: GatewayCallContext, options?: { refresh?: boolean }): Promise<Model[]>;
  listLinkModels?(ctx: GatewayCallContext): Promise<LinkModelEntry[]>;
  /** Per-provider status rows for multi-provider gateways (own mode). */
  listProviders?(ctx: GatewayCallContext): Promise<GatewayStatusProvider[]>;
  uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }>;
  submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }>;
  pollTask(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult>;
  downloadOutput(
    ctx: GatewayCallContext,
    output: GatewayTaskOutput,
  ): Promise<ReadableStream<Uint8Array>>;
  getBillingSummary?(
    ctx: GatewayCallContext,
    options?: { refresh?: boolean; includeQuota?: boolean },
  ): Promise<GatewayBillingSummary>;
  transcribeAudio?(
    ctx: GatewayCallContext,
    input: {
      audioWav: Buffer;
      modelId?: string;
      language?: string;
      parameters?: Record<string, unknown>;
    },
  ): Promise<TranscriptSegment[]>;
  /** LLM streaming chat used by the hosted agent (S3). */
  chatCompletion?(ctx: GatewayCallContext, input: LlmChatInput): AsyncIterable<LlmChunk>;
  /** Best-effort upstream cancel when a queued job is aborted locally. */
  cancelTask?(
    ctx: GatewayCallContext,
    input: { modality: Modality; remoteTaskId: string },
  ): Promise<void>;
  /** Worker-side billing settlement when a media job reaches a successful terminal state. */
  settleBillingJob?(input: {
    workspaceId: string;
    jobId: string;
    modality?: Modality;
    provider?: string;
    modelId?: string;
    usage?: Record<string, unknown>;
  }): Promise<void>;
  /** Worker-side billing release when a media job fails, times out or is cancelled. */
  releaseBillingJob?(input: {
    workspaceId: string;
    jobId: string;
    reason?: string;
  }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Normalized Gateway Error Taxonomy (Aligned with OpenDesign Media API)
// ---------------------------------------------------------------------------

export const GATEWAY_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  unauthorized:
    'Model gateway credentials were rejected. Check the deployment provider configuration.',
  forbidden_api_key:
    'The configured model provider key is suspended or forbidden. Contact your deployment administrator.',
  tier_model_not_entitled:
    'The current plan does not include this model. Choose another model or upgrade your plan.',
  tier_request_kind_not_entitled:
    'The current plan does not include this model. Choose another model or upgrade your plan.',
  model_access_denied:
    'The current plan does not include this model. Choose another model or upgrade your plan.',
  insufficient_balance:
    'The current balance is too low for this request. Top up, then try again.',
  tier_limit_exceeded:
    'Media rate or concurrency limit reached. Wait for running tasks to finish, then try again.',
  rate_limited:
    'Media rate or concurrency limit reached. Wait for running tasks to finish, then try again.',
  invalid_request:
    'The request was rejected for the selected model. Choose another model or adjust parameters.',
  asset_too_large:
    'The reference image exceeds the upload size limit.',
  unsupported_media_type:
    'This reference media format is not supported.',
  request_state_unknown:
    'The provider could not confirm whether this request ran, so it was not resubmitted. Inspect the original task before retrying.',
  media_execution_unknown:
    'The provider could not confirm whether this request ran, so it was not resubmitted. Inspect the original task before retrying.',
  audio_outcome_unknown:
    'The provider could not confirm whether this audio was generated. The original task has ended and cannot be checked again. Generate again to create a new request.',
  provider_error:
    'The model provider could not complete this request. Try again later or choose another model.',
  provider_not_configured:
    'No provider credential is configured for this model. Add a platform key or workspace BYOK key, then try again.',
  provider_unauthorized:
    'The model provider rejected the configured credentials. Check the provider key and permissions.',
  provider_rate_limited:
    'The model provider rate limit was reached. Wait a moment, then try again.',
  provider_quota_exhausted:
    'The model provider quota or balance was exhausted. Check the provider account or choose another model.',
  provider_timeout:
    'The model provider timed out. Try again later; the original task was not resubmitted automatically.',
  provider_unreachable:
    'The model provider endpoint could not be reached. Check the provider base URL and network policy.',
  provider_host_blocked:
    'The model provider host is blocked by outbound policy. Add self-hosted hosts to PROVIDER_ALLOWED_HOSTS.',
  provider_configuration_invalid:
    'The model provider configuration is invalid. Check the provider base URL and credentials.',
  provider_kill_switch:
    'Model generation is temporarily paused by the deployment operator (PROVIDER_KILL_SWITCH).',
  content_policy_rejected:
    'The request was rejected by content policy. Adjust the prompt or reference media, then try again.',
  insufficient_credits:
    'The current balance is too low for this request. Top up, then try again.',
  plan_limit_exceeded:
    'The current plan does not include this capability. Choose another model or upgrade your plan.',
  asr_provider_unconfigured:
    'ASR transcription is not configured (OPENDESIGN_ASR_URL is unset). Manual captions and SRT/VTT import remain available.',
};

export const OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set([
  'request_state_unknown',
  'media_execution_unknown',
  'audio_outcome_unknown',
]);

export class GatewayError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly outcomeUnknown: boolean;

  constructor(
    code: string,
    message?: string,
    options: { status?: number; retryable?: boolean; outcomeUnknown?: boolean } = {},
  ) {
    super(message ?? GATEWAY_ERROR_MESSAGES[code] ?? 'Model gateway request failed');
    this.name = 'GatewayError';
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.outcomeUnknown = options.outcomeUnknown ?? OUTCOME_UNKNOWN_CODES.has(code);
  }
}

export function normalizeGatewayErrorMessage(code?: string, status?: number): string {
  if (code && Object.hasOwn(GATEWAY_ERROR_MESSAGES, code)) {
    return GATEWAY_ERROR_MESSAGES[code];
  }
  if (status === 401) return GATEWAY_ERROR_MESSAGES.unauthorized;
  if (status === 403) return GATEWAY_ERROR_MESSAGES.forbidden_api_key;
  if (status === 429) return GATEWAY_ERROR_MESSAGES.rate_limited;
  return GATEWAY_ERROR_MESSAGES.provider_error;
}

/**
 * The media API settles an audio task once and never resubmits it, so querying
 * a failed or cancelled audio task again returns the same result.
 */
export function buildGatewayPollError(input: {
  modality: Modality;
  code: string;
  retryable?: boolean;
  message?: string;
}): GatewayTaskError {
  return {
    code: input.code,
    message: input.message ?? normalizeGatewayErrorMessage(input.code),
    retryable: input.retryable ?? false,
    outcomeUnknown: OUTCOME_UNKNOWN_CODES.has(input.code),
    ...(input.modality === 'audio' ? { remoteTerminal: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Gateway Factory & Unified Single-Provider Status Builder
// ---------------------------------------------------------------------------

export interface CreateGatewayOptions {
  opendesign?: Partial<OpenDesignGatewayOptions>;
  mock?: MockModelGatewayOptions;
  own?: OwnModelGatewayOptions;
}

export function createPlatformModelGateway(
  config: Pick<
    AppConfig,
    | 'MODEL_GATEWAY_MODE'
    | 'OPENDESIGN_LINK_URL'
    | 'OPENDESIGN_S2S_API_KEY'
    | 'OPENDESIGN_ASR_URL'
    | 'OPENDESIGN_BILLING_SYNC_ENABLED'
  > &
    Partial<Pick<AppConfig,
      | 'OPENDESIGN_API_URL' | 'OPENDESIGN_INTERNAL_API_TOKEN' | 'OPENDESIGN_LEGACY_ENABLED'
      | 'PROVIDER_MOCK_ENABLED' | 'PROVIDER_ENCRYPTION_KEY' | 'PROVIDER_ENCRYPTION_KEY_VERSION'
      | 'PROVIDER_ENCRYPTION_PREVIOUS_KEYS' | 'PROVIDER_ALLOWED_HOSTS' | 'PROVIDER_DAILY_SPEND_CAP_MINOR'
      | 'PROVIDER_KILL_SWITCH' | 'MODEL_ROUTES_JSON' | 'PROVIDER_MOCK_ENABLED'
      | 'VOLCENGINE_ARK_BASE_URL' | 'VOLCENGINE_ARK_API_KEY' | 'VOLCENGINE_SPEECH_APP_ID' | 'VOLCENGINE_SPEECH_ACCESS_TOKEN'
      | 'DEEPSEEK_BASE_URL' | 'DEEPSEEK_API_KEY'
      | 'ALIYUN_BAILIAN_BASE_URL' | 'ALIYUN_BAILIAN_API_KEY'
      | 'MINIMAX_BASE_URL' | 'MINIMAX_API_KEY'
      | 'KLING_BASE_URL' | 'KLING_ACCESS_KEY' | 'KLING_SECRET_KEY'
      | 'OPENAI_COMPAT_BASE_URL' | 'OPENAI_COMPAT_API_KEY'
      | 'SELF_HOSTED_BASE_URL' | 'SELF_HOSTED_PROVIDER_TOKEN'
      | 'SITE_NAME' | 'DATABASE_URL'
    >>,
  options: CreateGatewayOptions = {},
): PlatformModelGateway {
  if (config.MODEL_GATEWAY_MODE === 'own') {
    return new OwnModelGateway({ config, ...options.own });
  }
  if (config.MODEL_GATEWAY_MODE === 'mock') {
    return new MockModelGateway(options.mock);
  }
  if (!config.OPENDESIGN_LEGACY_ENABLED) {
    throw new GatewayError(
      'unauthorized',
      'MODEL_GATEWAY_MODE=opendesign is a legacy path; set OPENDESIGN_LEGACY_ENABLED=true or use MODEL_GATEWAY_MODE=own',
      { status: 500 },
    );
  }
  const internalToken = config.OPENDESIGN_INTERNAL_API_TOKEN ?? config.OPENDESIGN_S2S_API_KEY;
  if (!internalToken || !config.OPENDESIGN_API_URL || !config.OPENDESIGN_LINK_URL) {
    throw new GatewayError(
      'unauthorized',
      'MODEL_GATEWAY_MODE=opendesign requires OPENDESIGN_API_URL, OPENDESIGN_LINK_URL and OPENDESIGN_INTERNAL_API_TOKEN (or OPENDESIGN_S2S_API_KEY)',
      { status: 500 },
    );
  }
  return new OpenDesignModelGateway({
    apiUrl: config.OPENDESIGN_API_URL,
    linkUrl: config.OPENDESIGN_LINK_URL,
    internalToken,
    s2sApiKey: internalToken,
    asrUrl: config.OPENDESIGN_ASR_URL,
    billingSyncEnabled: config.OPENDESIGN_BILLING_SYNC_ENABLED,
    ...options.opendesign,
  });
}

export interface GatewayStatusProvider {
  readonly id: string;
  readonly label: string;
  readonly reason?: string;
  readonly enabled?: boolean;
  readonly configured?: boolean;
  readonly available?: boolean;
  readonly credentialSource?: ProviderState['credentialSource'];
  readonly verification?: ProviderState['verification'];
}

export function buildGatewayStatus(
  models: readonly Model[],
  defaultModels: WorkspaceDefaultModels,
  billing?: GatewayBillingSummary | null,
  provider: GatewayStatusProvider | readonly GatewayStatusProvider[] = { id: 'opendesign', label: 'Model gateway' },
): GatewayStatus {
  const modalities: readonly Modality[] = ['image', 'video', 'audio'];
  const capabilities = modalities.map((modality) => {
    const matching = models.filter((model) => model.modality === modality);
    const preferred = defaultModels[modality];
    const selectedModelId =
      preferred && matching.some((m) => m.id === preferred || m.modelId === preferred)
        ? preferred
        : matching[0]?.id;
    return {
      modality,
      available: matching.length > 0,
      modelIds: matching.map((m) => m.id),
      ...(selectedModelId ? { selectedModelId } : {}),
    };
  });

  const routes: Partial<Record<Modality, string>> = {};
  for (const cap of capabilities) {
    if (cap.selectedModelId) routes[cap.modality] = cap.selectedModelId;
  }

  const entries: readonly GatewayStatusProvider[] = Array.isArray(provider) ? provider : [provider];
  const providers: ProviderState[] = entries.map((entry) => {
    const entryModels = models.filter((model) =>
      model.provider === entry.id || (entry.id === 'opendesign' && model.provider === 'mock'));
    const available = entry.available ?? entryModels.length > 0;
    const reason =
      entry.reason ??
      (available
        ? 'Model gateway available'
        : billing?.mediaEntitlement === 'not-included'
          ? 'The current plan does not include multimodal media models.'
          : 'No media models are currently available. Check provider configuration or sync models.');
    return {
      id: entry.id,
      label: entry.label,
      enabled: entry.enabled ?? true,
      configured: entry.configured ?? true,
      available,
      credentialSource: entry.credentialSource ?? 'environment',
      verification: entry.verification ?? 'verified',
      reason,
      ...(billing
        ? {
            mediaEntitlement: billing.mediaEntitlement,
            ...(!billing.unavailable && billing.plan ? { plan: billing.plan } : {}),
            ...(billing.hasBalance !== undefined ? { hasBalance: billing.hasBalance } : {}),
            ...(billing.mediaEntitlement === 'not-included'
              ? { entitledModelIds: entryModels.map((m) => m.id) }
              : {}),
          }
        : { mediaEntitlement: 'unknown' as const }),
    };
  });

  return {
    providers,
    agents: [],
    routes,
    capabilities,
  };
}

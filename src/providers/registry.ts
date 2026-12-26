import type { ProviderCredentialService } from './credentials.ts';
import { seedProviderDefinitions, type SeedProviderDefinition } from './catalog.ts';
import { defaultProviderBaseUrl, type ProviderEnvConfig } from './env.ts';
import { AliyunBailianAdapter } from './aliyun-bailian.ts';
import { DeepSeekAdapter } from './deepseek.ts';
import { KlingAdapter } from './kling.ts';
import { MiniMaxAdapter } from './minimax.ts';
import { OpenAICompatibleAdapter } from './openai-compatible.ts';
import { SelfHostedAdapter } from './self-hosted.ts';
import type { ProviderAdapter, ProviderCapabilities, ProviderId, ProviderRuntimeCtx } from './types.ts';
import { VolcengineArkAdapter } from './volcengine-ark.ts';

/**
 * Local provider registry for the self-hosted model gateway.
 *
 * `/motion-api/models/providers/:provider/reference` returns workflow references from here.
 * S2 adds real channel adapters (Volcengine Ark, DeepSeek, Bailian, MiniMax, Kling,
 * OpenAI-compatible gateways and self-hosted inference endpoints).
 */
export interface LocalProviderReference {
  readonly id: string;
  readonly label: string;
  readonly uri: string;
  readonly content: string;
}

const SELF_HOSTED_REFERENCE = `# Self-hosted model gateway

This deployment routes image, video and speech generation through model providers
configured by the workspace administrator. Credentials never leave the server.

- \`MODEL_GATEWAY_MODE=own\` uses the configured provider registry.
- \`MODEL_GATEWAY_MODE=mock\` produces deterministic local media for development and tests.
- Provider availability is reported by \`GET /motion-api/models/status\`.
`;

const LEGACY_REFERENCE = `# Legacy gateway reference

This deployment keeps the legacy cloud gateway reference for backward compatibility.
New workspaces should use \`own\` providers configured on the server.
`;

export const LOCAL_PROVIDER_REFERENCES: Readonly<Record<string, LocalProviderReference>> = {
  own: {
    id: 'own',
    label: 'Self-hosted gateway',
    uri: 'openmotion://workflow/media/own',
    content: SELF_HOSTED_REFERENCE,
  },
  opendesign: {
    id: 'opendesign',
    label: 'Legacy gateway',
    uri: 'openmotion://workflow/media/legacy',
    content: LEGACY_REFERENCE,
  },
};

/** Returns a workflow reference for a built-in or registered provider id. */
export function findLocalProviderReference(id: string): LocalProviderReference | undefined {
  if (Object.hasOwn(LOCAL_PROVIDER_REFERENCES, id)) return LOCAL_PROVIDER_REFERENCES[id];
  const definition = seedProviderDefinitions().find(item => item.id === id);
  if (!definition) return undefined;
  return {
    id: definition.id,
    label: definition.label,
    uri: `openmotion://workflow/media/provider/${definition.id}`,
    content: `# ${definition.label}

- Provider id: \`${definition.id}\`
- Default endpoint: \`${definition.baseUrl || defaultProviderBaseUrl(definition.id) || 'configured by deployment'}\`
- Capabilities: ${definition.capabilities.join(', ') || 'media'}
- Configure a platform credential with \`PUT /motion-api/models/providers/${definition.id}\` or per-workspace BYOK with \`PUT /motion-api/workspaces/current/providers/${definition.id}\`.
- Secrets are stored encrypted (AES-256-GCM); APIs only return the last four characters.
`,
  };
}

export interface ProviderDefinition extends SeedProviderDefinition {
  readonly protocol: 'openai' | 'media';
  readonly category: 'multimodal' | 'language' | 'local' | 'custom';
  readonly kinds: readonly string[];
}

export function listProviderDefinitions(): ProviderDefinition[] {
  return seedProviderDefinitions().map((definition) => {
    const capabilities = new Set(definition.capabilities);
    const isLocal = definition.id === 'self-hosted';
    const isCustom = definition.id === 'openai-compatible';
    const protocol = definition.id === 'volcengine' || definition.id === 'kling' ? 'media' : 'openai';
    return {
      ...definition,
      protocol,
      category: isLocal ? 'local' : isCustom ? 'custom' : capabilities.has('llm') && capabilities.size === 1 ? 'language' : 'multimodal',
      kinds: capabilities.has('llm')
        ? ['text', 'image', 'video', 'audio']
        : definition.id === 'kling'
          ? ['video']
          : ['image', 'video', 'audio'],
    };
  });
}

export function findProviderDefinition(id: string): ProviderDefinition | undefined {
  return listProviderDefinitions().find(definition => definition.id === id);
}

export function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(',')
    .map(host => host.trim())
    .filter(Boolean);
}

export function buildProviderRuntimeContext(
  provider: string,
  runtime: { apiKey: string; baseUrl: string; extra: Record<string, unknown>; source: 'stored' | 'environment' },
  options: {
    allowedHosts?: readonly string[];
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    resolveReference?: ProviderRuntimeCtx['resolveReference'];
  } = {},
): ProviderRuntimeCtx {
  return {
    provider: provider as ProviderId,
    baseUrl: runtime.baseUrl,
    apiKey: runtime.apiKey,
    extra: runtime.extra,
    allowedHosts: options.allowedHosts ?? [],
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.resolveReference ? { resolveReference: options.resolveReference } : {}),
  };
}

/** Static capability matrix per provider (kept in sync with the concrete adapters). */
export function providerCapabilities(provider: string): ProviderCapabilities {
  switch (provider) {
    case 'volcengine':
      return { llm: true, vision: true, image: true, video: true, speech: true, tts: true, asr: false };
    case 'deepseek':
      return { llm: true, vision: false, image: false, video: false, speech: false, tts: false, asr: false };
    case 'aliyun':
      return { llm: true, vision: true, image: false, video: false, speech: false, tts: false, asr: false };
    case 'minimax':
      return { llm: true, vision: false, image: false, video: false, speech: false, tts: false, asr: false };
    case 'kling':
      return { video: true };
    case 'openai-compatible':
    case 'self-hosted':
      return { llm: true, vision: true, image: true, video: false, speech: true, tts: true, asr: true };
    default:
      return {};
  }
}

/** Instantiates the adapter for a provider. `mock` is handled by OwnModelGateway's mock backend. */
export function createProviderAdapter(provider: string, ctx: ProviderRuntimeCtx): ProviderAdapter | undefined {
  switch (provider) {
    case 'volcengine':
      return new VolcengineArkAdapter(ctx);
    case 'deepseek':
      return new DeepSeekAdapter(ctx);
    case 'aliyun':
      return new AliyunBailianAdapter(ctx);
    case 'minimax':
      return new MiniMaxAdapter(ctx);
    case 'kling':
      return new KlingAdapter(ctx) as unknown as ProviderAdapter;
    case 'openai-compatible':
      return new OpenAICompatibleAdapter('openai-compatible', ctx, {
        capabilities: { llm: true, vision: true, image: true, video: true, tts: true, asr: true },
      });
    case 'self-hosted':
      return new SelfHostedAdapter(ctx);
    default:
      return undefined;
  }
}

export interface ResolvedProviderAdapter {
  readonly provider: string;
  readonly adapter: ProviderAdapter;
  readonly runtime: ProviderRuntimeCtx;
  readonly source: 'stored' | 'environment';
  readonly scope: 'workspace' | 'platform' | 'environment';
  readonly env: ProviderEnvConfig;
}

/** Resolves credentials (BYOK -> platform -> env) and constructs a ready-to-call adapter. */
export async function resolveProviderAdapter(
  provider: string,
  options: {
    credentials: ProviderCredentialService;
    workspaceId?: string | null;
    allowedHosts?: readonly string[];
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    resolveReference?: ProviderRuntimeCtx['resolveReference'];
  },
): Promise<ResolvedProviderAdapter | undefined> {
  if (!findProviderDefinition(provider)) return undefined;
  const resolved = await options.credentials.resolveRuntime(options.workspaceId ?? null, provider);
  if (!resolved) return undefined;
  const runtime = buildProviderRuntimeContext(provider, resolved, {
    allowedHosts: options.allowedHosts,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    resolveReference: options.resolveReference,
  });
  const adapter = createProviderAdapter(provider, runtime);
  if (!adapter) return undefined;
  return {
    provider,
    adapter,
    runtime,
    source: resolved.source,
    scope: resolved.scope,
    env: options.credentials.envConfig(provider),
  };
}

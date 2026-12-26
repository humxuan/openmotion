import type { Model } from '../../shared/gateway.ts';
import type {
  GatewaySubmitInput,
  GatewayTaskOutput,
  GatewayTaskPollResult,
  TranscriptSegment,
} from '../services/model-gateway.ts';

export type ProviderId =
  | 'volcengine'
  | 'deepseek'
  | 'aliyun'
  | 'minimax'
  | 'kling'
  | 'openai-compatible'
  | 'self-hosted'
  | 'mock';

export interface ProviderConfig {
  id: ProviderId;
  label: string;
  baseUrl: string;
  apiKey: string;
  extra?: Record<string, unknown>;
}

/** Runtime options injected into every adapter call (never serialized to clients). */
export interface ProviderRuntimeCtx {
  readonly provider: ProviderId;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly extra: Record<string, unknown>;
  readonly signal?: AbortSignal;
  /** Comma separated `PROVIDER_ALLOWED_HOSTS` allowlist for private/self-hosted endpoints. */
  readonly allowedHosts?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  /** Resolves an in-process reference token (from uploadReference) back to bytes for multipart/data URLs. */
  readonly resolveReference?: (remoteAssetId: string) => { bytes: Buffer; mimeType: string } | undefined;
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; imageUrl: string };

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | {
      role: 'assistant';
      content?: string | null;
      toolCalls?: Array<{ id: string; name: string; arguments: string }>;
    }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ToolSpec {
  name: string;
  description?: string;
  /** JSON schema for the function parameters (OpenAI function calling shape). */
  parameters?: Record<string, unknown>;
}

export interface LlmChatInput {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  toolChoice?: 'auto' | 'none' | { name: string };
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  signal?: AbortSignal;
}

export type LlmChunk =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call-delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; totalTokens?: number }
  | { type: 'finish'; reason: string };

export interface LlmProvider {
  chat(input: LlmChatInput): AsyncIterable<LlmChunk>;
  embed?(input: { model: string; texts: string[] }): Promise<number[][]>;
}

export interface ProviderCapabilities {
  llm?: boolean;
  vision?: boolean;
  image?: boolean;
  video?: boolean;
  speech?: boolean;
  tts?: boolean;
  asr?: boolean;
}

export interface MediaProviderAdapter {
  id: ProviderId;
  capabilities: ProviderCapabilities;
  listModels?(): Promise<Model[]>;
  submit(input: GatewaySubmitInput, ctx: ProviderRuntimeCtx): Promise<{ remoteTaskId: string }>;
  poll(
    input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string },
    ctx: ProviderRuntimeCtx,
  ): Promise<GatewayTaskPollResult>;
  cancel?(
    input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string },
    ctx: ProviderRuntimeCtx,
  ): Promise<void>;
  download?(output: GatewayTaskOutput, ctx: ProviderRuntimeCtx): Promise<ReadableStream<Uint8Array>>;
  transcribe?(
    audio: Buffer | string,
    opts: { model?: string; language?: string },
    ctx: ProviderRuntimeCtx,
  ): Promise<TranscriptSegment[]>;
  synthesize?(
    input: { text: string; voice?: string; model?: string; format?: string },
    ctx: ProviderRuntimeCtx,
  ): Promise<{ bytes: Buffer; mimeType: string; durationMs?: number }>;
}

/** Combined adapter surface implemented by concrete provider classes. */
export interface ProviderAdapter extends MediaProviderAdapter, LlmProvider {}

/** Minimal capability helper used when building a registry adapter. */
export function hasCapability(adapter: MediaProviderAdapter, capability: keyof ProviderCapabilities): boolean {
  return Boolean(adapter.capabilities[capability]);
}

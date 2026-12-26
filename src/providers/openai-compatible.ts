import type { GatewaySubmitInput, GatewayTaskOutput, GatewayTaskPollResult, TranscriptSegment } from '../services/model-gateway.ts';
import {
  ProviderHttpError,
  joinProviderUrl,
  parseSseStream,
  providerDownloadBytes,
  providerDownloadStream,
  providerFetch,
  providerRequestJson,
  sanitizeProviderText,
} from './http.ts';
import { getSyncResult, putSyncResult } from './sync-results.ts';
import type {
  ChatMessage,
  LlmChatInput,
  LlmChunk,
  ProviderCapabilities,
  ProviderId,
  ProviderRuntimeCtx,
} from './types.ts';

function toOpenAiMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((message) => {
    if (message.role === 'assistant') {
      const toolCalls = message.toolCalls?.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }));
      return {
        role: 'assistant',
        content: message.content ?? null,
        ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      };
    }
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    }
    if (message.role === 'user' && Array.isArray(message.content)) {
      return {
        role: 'user',
        content: message.content.map(part => (
          part.type === 'image_url'
            ? { type: 'image_url', image_url: { url: part.imageUrl } }
            : { type: 'text', text: part.text }
        )),
      };
    }
    return { role: message.role, content: message.content };
  });
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function parseUsage(usage: unknown): LlmChunk | null {
  if (!usage || typeof usage !== 'object') return null;
  const data = usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; input_tokens?: number; output_tokens?: number };
  const inputTokens = data.prompt_tokens ?? data.input_tokens;
  const outputTokens = data.completion_tokens ?? data.output_tokens;
  const totalTokens = data.total_tokens;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return null;
  return {
    type: 'usage',
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function chunkToLlmChunks(raw: unknown): LlmChunk[] {
  if (!raw || typeof raw !== 'object') return [];
  const data = raw as {
    choices?: Array<{
      delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
      message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
      finish_reason?: string | null;
    }>;
    usage?: unknown;
  };
  const chunks: LlmChunk[] = [];
  const choice = data.choices?.[0];
  if (choice) {
    const delta = choice.delta ?? choice.message;
    if (delta) {
      const text = contentToText(delta.content);
      if (text) chunks.push({ type: 'text-delta', text });
      const reasoning = contentToText(delta.reasoning_content ?? delta.reasoning);
      if (reasoning) chunks.push({ type: 'reasoning-delta', text: reasoning });
      if (Array.isArray(delta.tool_calls)) {
        for (const [fallbackIndex, call] of delta.tool_calls.entries()) {
          chunks.push({
            type: 'tool-call-delta',
            index: call.index ?? fallbackIndex,
            ...(call.id ? { id: call.id } : {}),
            ...(call.function?.name ? { name: call.function.name } : {}),
            ...(call.function?.arguments ? { argumentsDelta: call.function.arguments } : {}),
          });
        }
      }
    }
    if (choice.finish_reason) chunks.push({ type: 'finish', reason: choice.finish_reason });
  }
  const usage = parseUsage(data.usage);
  if (usage) chunks.push(usage);
  return chunks;
}

function referenceDataUrl(ctx: ProviderRuntimeCtx, remoteAssetId: string): string | undefined {
  const ref = ctx.resolveReference?.(remoteAssetId);
  if (!ref) return undefined;
  return `data:${ref.mimeType};base64,${ref.bytes.toString('base64')}`;
}

export interface OpenAICompatibleOptions {
  capabilities?: Partial<ProviderCapabilities>;
  /** Optional path overrides for gateways that mount endpoints under a custom prefix. */
  paths?: { chat?: string; images?: string; speech?: string; transcriptions?: string };
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  llm: true,
  vision: true,
  image: true,
  tts: true,
  asr: true,
};

/** OpenAI-compatible chat/images/speech/transcriptions adapter (also base for vendor adapters). */
export class OpenAICompatibleAdapter {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  protected readonly ctx: ProviderRuntimeCtx;
  private readonly paths: Required<NonNullable<OpenAICompatibleOptions['paths']>>;

  constructor(id: ProviderId, ctx: ProviderRuntimeCtx, options: OpenAICompatibleOptions = {}) {
    this.id = id;
    this.ctx = ctx;
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...(options.capabilities ?? {}) };
    this.paths = {
      chat: options.paths?.chat ?? '/chat/completions',
      images: options.paths?.images ?? '/images/generations',
      speech: options.paths?.speech ?? '/audio/speech',
      transcriptions: options.paths?.transcriptions ?? '/audio/transcriptions',
    };
  }

  protected headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.ctx.apiKey ? { Authorization: `Bearer ${this.ctx.apiKey}` } : {}),
      ...extra,
    };
  }

  async *chat(input: LlmChatInput): AsyncGenerator<LlmChunk> {
    const stream = input.stream !== false;
    const body: Record<string, unknown> = {
      model: input.model,
      messages: toOpenAiMessages(input.messages),
      stream,
    };
    if (input.tools && input.tools.length > 0) {
      body.tools = input.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
      }));
      if (input.toolChoice === 'auto' || input.toolChoice === 'none') {
        body.tool_choice = input.toolChoice;
      } else if (input.toolChoice && typeof input.toolChoice === 'object') {
        body.tool_choice = { type: 'function', function: { name: input.toolChoice.name } };
      }
    }
    if (input.temperature !== undefined) body.temperature = input.temperature;
    if (input.maxTokens !== undefined) body.max_tokens = input.maxTokens;

    const ctx = { ...this.ctx, ...(input.signal ? { signal: input.signal } : {}) };
    const response = await providerFetch(ctx, joinProviderUrl(this.ctx.baseUrl, this.paths.chat), {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' }),
      body: JSON.stringify(body),
      ...(input.signal ? { signal: input.signal } : {}),
    }, { timeoutMs: 180_000, outcomeUnknownOnNetworkError: false });

    const contentType = response.headers.get('content-type') ?? '';
    if (!stream || !contentType.includes('text/event-stream') || !response.body) {
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ProviderHttpError(this.id, 'provider_error', `Provider returned a non-JSON response: ${sanitizeProviderText(text, this.ctx)}`);
      }
      const record = parsed as { error?: unknown };
      if (record?.error && !(parsed as { choices?: unknown }).choices) {
        throw new ProviderHttpError(this.id, 'provider_error', `Provider error: ${sanitizeProviderText(JSON.stringify(record.error), this.ctx)}`);
      }
      yield* chunkToLlmChunks(parsed);
      return;
    }

    for await (const event of parseSseStream(response.body)) {
      if (!event.data) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        continue;
      }
      const record = parsed as { error?: unknown; choices?: unknown };
      if (record?.error && !record.choices) {
        throw new ProviderHttpError(this.id, 'provider_error', `Provider error: ${sanitizeProviderText(JSON.stringify(record.error), this.ctx)}`);
      }
      for (const chunk of chunkToLlmChunks(parsed)) yield chunk;
    }
  }

  async generateImageInline(
    input: { model: string; prompt: string; parameters?: Record<string, unknown>; references?: string[] },
  ): Promise<{ bytes: Buffer; mimeType: string; metadata?: Record<string, unknown> }> {
    const parameters = input.parameters ?? {};
    const body: Record<string, unknown> = {
      model: input.model,
      prompt: input.prompt,
      response_format: 'b64_json',
    };
    for (const key of ['size', 'seed', 'guidance_scale', 'watermark', 'negative_prompt', 'n', 'sequential_image_generation', 'aspect_ratio', 'resolution'] as const) {
      if (parameters[key] !== undefined) body[key] = parameters[key];
    }
    if (input.references && input.references.length > 0) {
      body.image = input.references.length === 1 ? input.references[0] : input.references;
    }
    const response = await providerRequestJson<{
      data?: Array<{ b64_json?: string; url?: string; mime_type?: string }>;
      images?: Array<{ b64_json?: string; url?: string; mime_type?: string }>;
    }>(this.ctx, joinProviderUrl(this.ctx.baseUrl, this.paths.images), {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    }, { timeoutMs: 180_000, outcomeUnknownOnNetworkError: true, maxBytes: 64 * 1024 * 1024 });

    const item = response.data?.[0] ?? response.images?.[0];
    if (!item) {
      throw new ProviderHttpError(this.id, 'provider_error', 'Provider returned no image output.');
    }
    if (item.b64_json) {
      return {
        bytes: Buffer.from(item.b64_json, 'base64'),
        mimeType: item.mime_type || 'image/png',
      };
    }
    if (item.url) {
      const bytes = await providerDownloadBytes(this.ctx, item.url, { timeoutMs: 120_000 });
      return { bytes, mimeType: item.mime_type || 'image/png' };
    }
    throw new ProviderHttpError(this.id, 'provider_error', 'Provider image output was empty.');
  }

  async synthesizeSpeech(input: {
    model: string;
    text: string;
    voice?: string;
    format?: string;
    parameters?: Record<string, unknown>;
  }): Promise<{ bytes: Buffer; mimeType: string }> {
    const format = input.format ?? (typeof input.parameters?.format === 'string' ? input.parameters.format : 'mp3');
    const response = await providerFetch(this.ctx, joinProviderUrl(this.ctx.baseUrl, this.paths.speech), {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        model: input.model,
        input: input.text,
        voice: input.voice ?? 'alloy',
        response_format: format,
      }),
    }, { timeoutMs: 180_000, outcomeUnknownOnNetworkError: true });
    const bytes = Buffer.from(await response.arrayBuffer());
    const mimeType = format === 'wav' ? 'audio/wav' : format === 'opus' ? 'audio/ogg' : format === 'pcm' ? 'audio/pcm' : 'audio/mpeg';
    return { bytes, mimeType };
  }

  async transcribeAudio(input: {
    audio: Buffer | string;
    model: string;
    language?: string;
  }): Promise<TranscriptSegment[]> {
    const bytes = Buffer.isBuffer(input.audio) ? input.audio : Buffer.from(input.audio, 'base64');
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }), 'audio.wav');
    form.append('model', input.model);
    form.append('response_format', 'verbose_json');
    if (input.language) form.append('language', input.language);
    const response = await providerRequestJson<{
      text?: string;
      segments?: Array<{ start?: number; end?: number; text?: string }>;
    }>(this.ctx, joinProviderUrl(this.ctx.baseUrl, this.paths.transcriptions), {
      method: 'POST',
      headers: this.headers(),
      body: form,
    }, { timeoutMs: 180_000, outcomeUnknownOnNetworkError: true });
    if (Array.isArray(response.segments) && response.segments.length > 0) {
      return response.segments.map(segment => ({
        start: Number(segment.start ?? 0),
        end: Number(segment.end ?? 0),
        text: String(segment.text ?? '').trim(),
      }));
    }
    if (typeof response.text === 'string' && response.text.trim()) {
      return [{ start: 0, end: 0, text: response.text.trim() }];
    }
    return [];
  }

  // -------------------------------------------------------------------------
  // MediaProviderAdapter surface (synchronous image/speech -> cached result)
  // -------------------------------------------------------------------------

  async submit(input: GatewaySubmitInput, ctx: ProviderRuntimeCtx = this.ctx): Promise<{ remoteTaskId: string }> {
    if (input.modality === 'image') {
      const references = input.inputs
        .map(item => referenceDataUrl(ctx, item.remoteAssetId))
        .filter((value): value is string => Boolean(value));
      const result = await this.generateImageInline({
        model: input.modelId,
        prompt: input.prompt,
        parameters: input.parameters,
        references,
      });
      const remoteTaskId = putSyncResult({
        status: 'succeeded',
        outputs: [{ inlineBytes: result.bytes, mimeType: result.mimeType, sizeBytes: result.bytes.byteLength }],
      });
      return { remoteTaskId };
    }
    if (input.modality === 'audio') {
      const result = await this.synthesizeSpeech({
        model: input.modelId,
        text: input.prompt,
        voice: typeof input.parameters.voice === 'string' ? input.parameters.voice : undefined,
        format: typeof input.parameters.format === 'string' ? input.parameters.format : undefined,
        parameters: input.parameters,
      });
      const remoteTaskId = putSyncResult({
        status: 'succeeded',
        outputs: [{ inlineBytes: result.bytes, mimeType: result.mimeType, sizeBytes: result.bytes.byteLength }],
      });
      return { remoteTaskId };
    }
    throw new ProviderHttpError(this.id, 'invalid_request', `Provider '${this.id}' does not support synchronous ${input.modality} generation through this adapter.`);
  }

  async poll(
    input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string },
    _ctx: ProviderRuntimeCtx = this.ctx,
  ): Promise<GatewayTaskPollResult> {
    const result = getSyncResult(input.remoteTaskId);
    if (result) return result;
    return {
      remoteTaskId: input.remoteTaskId,
      status: 'failed',
      error: {
        code: 'media_execution_unknown',
        message: 'The synchronous provider result is no longer available in this worker. The task was not resubmitted.',
        outcomeUnknown: true,
        remoteTerminal: false,
      },
    };
  }

  async cancel(
    _input?: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string },
    _ctx?: ProviderRuntimeCtx,
  ): Promise<void> {
    // Synchronous provider requests already completed before submit returned.
  }

  async transcribe(
    audio: Buffer | string,
    opts: { model?: string; language?: string },
    _ctx: ProviderRuntimeCtx,
  ): Promise<TranscriptSegment[]> {
    return this.transcribeAudio({
      audio,
      model: opts.model ?? 'whisper-1',
      ...(opts.language ? { language: opts.language } : {}),
    });
  }

  async synthesize(
    input: { text: string; voice?: string; model?: string; format?: string },
    _ctx: ProviderRuntimeCtx,
  ): Promise<{ bytes: Buffer; mimeType: string; durationMs?: number }> {
    return this.synthesizeSpeech({
      model: input.model ?? 'tts-1',
      text: input.text,
      ...(input.voice ? { voice: input.voice } : {}),
      ...(input.format ? { format: input.format } : {}),
    });
  }

  async download(output: GatewayTaskOutput, ctx: ProviderRuntimeCtx = this.ctx): Promise<ReadableStream<Uint8Array>> {
    if (output.downloadUrl) return providerDownloadStream(ctx, output.downloadUrl);
    if (output.inlineBytes) {
      const bytes = output.inlineBytes;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      });
    }
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider output has no downloadable content.');
  }
}

import type { ChatMessage, LlmChatInput, ToolSpec } from '../providers/types.ts';
import type { GatewayCallContext, PlatformModelGateway } from '../services/model-gateway.ts';
import { AgentError } from './errors.ts';

export interface AgentToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments string as produced by the model. */
  arguments: string;
}

export interface AgentLlmTurnResult {
  text: string;
  toolCalls: AgentToolCall[];
  usage: { inputTokens: number; outputTokens: number };
  finishReason?: string;
}

export interface AgentLlmTurnInput {
  ctx: GatewayCallContext;
  model: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (text: string) => void;
}

export interface AgentLlmPort {
  runTurn(input: AgentLlmTurnInput): Promise<AgentLlmTurnResult>;
}

/** Streams one LLM turn through the configured model gateway and accumulates text, tool calls and usage. */
export class AgentLlm implements AgentLlmPort {
  private readonly gateway: PlatformModelGateway;

  constructor(gateway: PlatformModelGateway) {
    this.gateway = gateway;
  }

  async runTurn(input: AgentLlmTurnInput): Promise<AgentLlmTurnResult> {
    const chat = this.gateway.chatCompletion;
    if (!chat) {
      throw new AgentError('agent_llm_unavailable', 'The configured model gateway does not support chat completions.');
    }
    const request: LlmChatInput = {
      model: input.model,
      messages: input.messages,
      tools: input.tools,
      toolChoice: input.tools.length > 0 ? 'auto' : 'none',
      stream: true,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };
    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason: string | undefined;
    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    try {
      for await (const chunk of this.gateway.chatCompletion!(input.ctx, request)) {
        if (input.signal?.aborted) throw new AgentError('agent_canceled');
        if (chunk.type === 'text-delta') {
          text += chunk.text;
          input.onTextDelta?.(chunk.text);
        } else if (chunk.type === 'tool-call-delta') {
          const current = calls.get(chunk.index) ?? { id: chunk.id ?? `call_${chunk.index}`, name: '', arguments: '' };
          if (chunk.id) current.id = chunk.id;
          if (chunk.name) current.name = chunk.name;
          if (chunk.argumentsDelta) current.arguments += chunk.argumentsDelta;
          calls.set(chunk.index, current);
        } else if (chunk.type === 'usage') {
          if (typeof chunk.inputTokens === 'number' && Number.isFinite(chunk.inputTokens)) inputTokens += chunk.inputTokens;
          if (typeof chunk.outputTokens === 'number' && Number.isFinite(chunk.outputTokens)) outputTokens += chunk.outputTokens;
        } else if (chunk.type === 'finish') {
          finishReason = chunk.reason;
        }
      }
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (input.signal?.aborted) throw new AgentError('agent_canceled');
      // Never expose provider credentials or raw upstream payloads in agent errors.
      throw new AgentError('agent_llm_failed', 'The language model request failed.');
    }
    const toolCalls: AgentToolCall[] = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => ({ id: call.id, name: call.name, arguments: call.arguments || '{}' }))
      .filter(call => call.name.trim().length > 0);
    return {
      text,
      toolCalls,
      usage: { inputTokens, outputTokens },
      ...(finishReason ? { finishReason } : {}),
    };
  }
}

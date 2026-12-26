import type { LlmChunk } from './types.ts';

/** Deterministic in-process LLM provider for offline development and tests. */
export class MockLlmProvider {
  async *chat(input: { messages: Array<{ role: string; content: unknown }>; model?: string }): AsyncGenerator<LlmChunk> {
    const lastUser = [...input.messages].reverse().find(message => message.role === 'user');
    const text = typeof lastUser?.content === 'string' ? lastUser.content : 'hello';
    yield { type: 'text-delta', text: `Mock response: ${text}` };
    yield { type: 'usage', inputTokens: 8, outputTokens: 6, totalTokens: 14 };
    yield { type: 'finish', reason: 'stop' };
  }
}

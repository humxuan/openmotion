import { OpenAICompatibleAdapter } from './openai-compatible.ts';
import type { ProviderRuntimeCtx } from './types.ts';

/** MiniMax OpenAI-compatible LLM adapter (additional voice/video endpoints pending verification). */
export class MiniMaxAdapter extends OpenAICompatibleAdapter {
  constructor(ctx: ProviderRuntimeCtx) {
    super('minimax', ctx, {
      capabilities: { llm: true, vision: false, image: false, video: false, speech: false, tts: false, asr: false },
    });
  }
}

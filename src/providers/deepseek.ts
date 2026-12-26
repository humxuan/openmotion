import { OpenAICompatibleAdapter } from './openai-compatible.ts';
import type { ProviderRuntimeCtx } from './types.ts';

/** DeepSeek OpenAI-compatible chat/LLM adapter (text models). */
export class DeepSeekAdapter extends OpenAICompatibleAdapter {
  constructor(ctx: ProviderRuntimeCtx) {
    super('deepseek', ctx, {
      capabilities: { llm: true, vision: false, image: false, video: false, speech: false, tts: false, asr: false },
    });
  }
}

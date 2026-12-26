import { OpenAICompatibleAdapter } from './openai-compatible.ts';
import type { ProviderRuntimeCtx } from './types.ts';

/**
 * Self-hosted inference adapter (vLLM / Ollama / Whisper / CosyVoice compatible servers).
 * Private endpoints are reachable only when listed in PROVIDER_ALLOWED_HOSTS.
 */
export class SelfHostedAdapter extends OpenAICompatibleAdapter {
  constructor(ctx: ProviderRuntimeCtx) {
    super('self-hosted', ctx, {
      capabilities: { llm: true, vision: true, image: true, video: false, speech: true, tts: true, asr: true },
    });
  }
}

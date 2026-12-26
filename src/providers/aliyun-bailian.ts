import { OpenAICompatibleAdapter } from './openai-compatible.ts';
import type { ProviderRuntimeCtx } from './types.ts';

/**
 * Aliyun Bailian / DashScope adapter.
 *
 * Text and vision go through the OpenAI-compatible endpoint; image/video native
 * DashScope task endpoints remain disabled until model IDs are verified in the console.
 */
export class AliyunBailianAdapter extends OpenAICompatibleAdapter {
  constructor(ctx: ProviderRuntimeCtx) {
    super('aliyun', ctx, {
      capabilities: { llm: true, vision: true, image: false, video: false, speech: false, tts: false, asr: false },
    });
  }
}

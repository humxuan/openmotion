import { randomUUID } from 'node:crypto';
import type { GatewaySubmitInput, GatewayTaskPollResult } from '../services/model-gateway.ts';
import {
  ProviderHttpError,
  joinProviderUrl,
  providerRequestJson,
  sanitizeProviderText,
} from './http.ts';
import { OpenAICompatibleAdapter } from './openai-compatible.ts';
import type { ProviderRuntimeCtx } from './types.ts';

const ARK_TASKS_PATH = '/contents/generations/tasks';

function referenceDataUrl(ctx: ProviderRuntimeCtx, remoteAssetId: string): string | undefined {
  const ref = ctx.resolveReference?.(remoteAssetId);
  return ref ? `data:${ref.mimeType};base64,${ref.bytes.toString('base64')}` : undefined;
}

function mapTaskStatus(status: string): 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | null {
  const normalized = status.trim().toLowerCase();
  if (['queued', 'pending', 'submitted', 'created', 'waiting'].includes(normalized)) return 'pending';
  if (['running', 'processing', 'generating', 'in_progress'].includes(normalized)) return 'running';
  if (['succeeded', 'success', 'completed', 'done'].includes(normalized)) return 'succeeded';
  if (['failed', 'error'].includes(normalized)) return 'failed';
  if (['cancelled', 'canceled'].includes(normalized)) return 'cancelled';
  return null;
}

function extractVideoUrl(payload: Record<string, unknown>): string | undefined {
  const content = payload.content;
  if (content && typeof content === 'object') {
    const record = content as { video_url?: unknown; videoUrl?: unknown; url?: unknown; audio_url?: unknown };
    for (const candidate of [record.video_url, record.videoUrl, record.url]) {
      if (typeof candidate === 'string' && candidate) return candidate;
    }
  }
  if (Array.isArray(payload.content)) {
    for (const part of payload.content) {
      if (part && typeof part === 'object') {
        const url = (part as { video_url?: unknown; url?: unknown }).video_url ?? (part as { url?: unknown }).url;
        if (typeof url === 'string' && url) return url;
      }
    }
  }
  for (const key of ['video_url', 'videoUrl', 'url', 'download_url']) {
    const candidate = payload[key];
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

/**
 * Volcengine Ark (火山引擎方舟) adapter:
 * - LLM/vision via OpenAI-compatible `/chat/completions`
 * - Seedream images via OpenAI-compatible `/images/generations`
 * - Seedance video via async `/contents/generations/tasks`
 * - Volcengine speech TTS via standalone speech endpoint when configured
 */
export class VolcengineArkAdapter extends OpenAICompatibleAdapter {
  private readonly baseCtx: ProviderRuntimeCtx;

  constructor(ctx: ProviderRuntimeCtx) {
    super('volcengine', ctx, {
      capabilities: { llm: true, vision: true, image: true, video: true, speech: true, tts: true, asr: false },
    });
    this.baseCtx = ctx;
  }

  override async submit(input: GatewaySubmitInput, ctx: ProviderRuntimeCtx = this.ctx): Promise<{ remoteTaskId: string }> {
    if (input.modality !== 'video') {
      return super.submit(input, ctx);
    }
    const body: Record<string, unknown> = {
      model: input.modelId,
      content: [
        { type: 'text', text: input.prompt },
        ...input.inputs
          .map(item => {
            const url = referenceDataUrl(ctx, item.remoteAssetId);
            if (!url) return null;
            const role = item.role === 'first_frame'
              ? 'first_frame'
              : item.role === 'last_frame'
                ? 'last_frame'
                : 'reference_image';
            return { type: 'image_url', image_url: { url }, role };
          })
          .filter((item): item is { type: string; image_url: { url: string }; role: string } => item !== null),
      ],
    };
    const parameters = input.parameters ?? {};
    for (const key of ['duration', 'ratio', 'resolution', 'seed', 'watermark', 'camera_fixed', 'fps', 'n', 'generate_audio', 'draft', 'return_last_frame', 'callback_url']) {
      if (parameters[key] !== undefined) body[key] = parameters[key];
    }
    if (body.ratio === undefined && typeof parameters.aspect_ratio === 'string') body.ratio = parameters.aspect_ratio;
    if (input.mode === 'text-to-image') body.mode = 'text-to-video';

    const response = await providerRequestJson<{ id?: string; task_id?: string; error?: unknown }>(
      ctx,
      joinProviderUrl(ctx.baseUrl, ARK_TASKS_PATH),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      { timeoutMs: 120_000, outcomeUnknownOnNetworkError: true },
    );
    const remoteTaskId = response.id ?? response.task_id;
    if (!remoteTaskId) {
      throw new ProviderHttpError(
        ctx.provider,
        'provider_error',
        `Volcengine video task was not accepted: ${sanitizeProviderText(JSON.stringify(response), ctx)}`,
      );
    }
    return { remoteTaskId };
  }

  override async poll(input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string }, ctx: ProviderRuntimeCtx = this.ctx): Promise<GatewayTaskPollResult> {
    if (input.modality !== 'video' || input.remoteTaskId.startsWith('sync_')) {
      return super.poll(input, ctx);
    }
    const payload = await providerRequestJson<Record<string, unknown>>(
      ctx,
      joinProviderUrl(ctx.baseUrl, `${ARK_TASKS_PATH}/${encodeURIComponent(input.remoteTaskId)}`),
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${ctx.apiKey}` },
      },
      { timeoutMs: 60_000, outcomeUnknownOnNetworkError: false },
    );
    const rawStatus = typeof payload.status === 'string' ? payload.status : 'unknown';
    const status = mapTaskStatus(rawStatus);
    if (!status) {
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'running',
        metadata: { providerStatus: rawStatus },
      };
    }
    if (status === 'succeeded') {
      const url = extractVideoUrl(payload);
      if (!url) {
        return {
          remoteTaskId: input.remoteTaskId,
          status: 'failed',
          error: {
            code: 'provider_error',
            message: 'Volcengine video task succeeded without an output URL.',
            remoteTerminal: true,
          },
        };
      }
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'succeeded',
        outputs: [{ downloadUrl: url, mimeType: 'video/mp4' }],
        metadata: { providerStatus: rawStatus },
      };
    }
    if (status === 'failed' || status === 'cancelled') {
      const errorRecord = payload.error && typeof payload.error === 'object'
        ? payload.error as { code?: unknown; message?: unknown }
        : {};
      const message = typeof errorRecord.message === 'string'
        ? errorRecord.message
        : typeof payload.message === 'string'
          ? payload.message
          : `Volcengine video task ${rawStatus}.`;
      const policyHit = /policy|sensitive|moderation|safety|审核|违规/i.test(message);
      return {
        remoteTaskId: input.remoteTaskId,
        status,
        error: {
          code: policyHit ? 'content_policy_rejected' : status === 'cancelled' ? 'provider_task_cancelled' : 'provider_error',
          message: sanitizeProviderText(message, ctx),
          remoteTerminal: true,
        },
      };
    }
    return { remoteTaskId: input.remoteTaskId, status, metadata: { providerStatus: rawStatus } };
  }

  override async cancel(input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string }, ctx: ProviderRuntimeCtx = this.ctx): Promise<void> {
    if (input.modality !== 'video' || input.remoteTaskId.startsWith('sync_')) return;
    try {
      await providerRequestJson<Record<string, unknown>>(
        ctx,
        joinProviderUrl(ctx.baseUrl, `${ARK_TASKS_PATH}/${encodeURIComponent(input.remoteTaskId)}`),
        { method: 'DELETE', headers: { Authorization: `Bearer ${ctx.apiKey}` } },
        { timeoutMs: 30_000 },
      );
    } catch {
      // Cancellation is best-effort; the poll loop converges on the provider terminal state.
    }
  }

  override async synthesizeSpeech(input: {
    model: string;
    text: string;
    voice?: string;
    format?: string;
    parameters?: Record<string, unknown>;
  }): Promise<{ bytes: Buffer; mimeType: string }> {
    const appId = typeof this.baseCtx.extra.speechAppId === 'string' ? this.baseCtx.extra.speechAppId : '';
    const accessToken = typeof this.baseCtx.extra.speechAccessToken === 'string' ? this.baseCtx.extra.speechAccessToken : '';
    if (!appId || !accessToken) {
      throw new ProviderHttpError(
        'volcengine',
        'provider_not_configured',
        'Volcengine speech requires VOLCENGINE_SPEECH_APP_ID and VOLCENGINE_SPEECH_ACCESS_TOKEN.',
      );
    }
    const speechBaseUrl = typeof this.baseCtx.extra.speechBaseUrl === 'string' && this.baseCtx.extra.speechBaseUrl
      ? this.baseCtx.extra.speechBaseUrl
      : 'https://openspeech.bytedance.com/api/v1/tts';
    const format = input.format ?? 'mp3';
    const cluster = typeof this.baseCtx.extra.speechCluster === 'string'
      ? this.baseCtx.extra.speechCluster
      : typeof input.parameters?.cluster === 'string'
        ? input.parameters.cluster
        : 'volcano_tts';
    const voiceType = input.voice ?? (typeof this.baseCtx.extra.speechVoice === 'string' ? this.baseCtx.extra.speechVoice : 'zh_female_shuangkuaisisi_moon_bigtts');
    const payload = await providerRequestJson<{
      code?: number;
      message?: string;
      data?: string;
    }>(this.baseCtx, speechBaseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer;${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        app: { appid: appId, token: accessToken, cluster },
        user: { uid: 'openmotion' },
        audio: { voice_type: voiceType, encoding: format, speed_ratio: 1.0 },
        request: { reqid: randomUUID(), text: input.text, operation: 'query' },
      }),
    }, { timeoutMs: 120_000, outcomeUnknownOnNetworkError: true });
    if (typeof payload.data !== 'string' || !payload.data) {
      throw new ProviderHttpError(
        'volcengine',
        'provider_error',
        `Volcengine TTS failed (${payload.code ?? 'unknown'}): ${payload.message ?? 'missing audio data'}`,
      );
    }
    const bytes = Buffer.from(payload.data, 'base64');
    const mimeType = format === 'wav' ? 'audio/wav' : format === 'ogg' ? 'audio/ogg' : 'audio/mpeg';
    return { bytes, mimeType };
  }
}

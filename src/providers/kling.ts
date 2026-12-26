import { createHmac } from 'node:crypto';
import type { GatewaySubmitInput, GatewayTaskPollResult } from '../services/model-gateway.ts';
import {
  ProviderHttpError,
  joinProviderUrl,
  providerDownloadStream,
  providerRequestJson,
  sanitizeProviderText,
} from './http.ts';
import type { LlmChunk, ProviderCapabilities, ProviderId, ProviderRuntimeCtx } from './types.ts';

function base64Url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** Kling (可灵) uses short-lived HS256 JWTs derived from the access/secret key pair. */
export function signKlingJwt(accessKey: string, secretKey: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ iss: accessKey, exp: nowSec + 1800, nbf: nowSec - 5 }));
  const signature = createHmac('sha256', secretKey).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

interface KlingEnvelope {
  code?: number;
  message?: string;
  data?: {
    task_id?: string;
    task_status?: string;
    task_status_msg?: string;
    task_result?: { videos?: Array<{ url?: string; duration?: string }> };
  };
}

function klingStatus(raw: string | undefined): 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | null {
  const status = (raw ?? '').toLowerCase();
  if (['submitted', 'queued', 'pending'].includes(status)) return 'pending';
  if (['processing', 'running'].includes(status)) return 'running';
  if (['succeed', 'succeeded', 'success', 'completed'].includes(status)) return 'succeeded';
  if (['failed', 'error'].includes(status)) return 'failed';
  if (['cancelled', 'canceled'].includes(status)) return 'cancelled';
  return null;
}

export class KlingAdapter {
  readonly id: ProviderId = 'kling';
  readonly capabilities: ProviderCapabilities = { video: true };
  private readonly ctx: ProviderRuntimeCtx;

  constructor(ctx: ProviderRuntimeCtx) {
    this.ctx = ctx;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const secretKey = typeof this.ctx.extra.secretKey === 'string' ? this.ctx.extra.secretKey : '';
    if (!this.ctx.apiKey || !secretKey) {
      throw new ProviderHttpError('kling', 'provider_not_configured', 'Kling requires access key and secret key.');
    }
    return {
      Authorization: `Bearer ${signKlingJwt(this.ctx.apiKey, secretKey)}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async *chat(): AsyncGenerator<LlmChunk> {
    throw new ProviderHttpError('kling', 'invalid_request', 'Kling does not provide chat completions.');
  }

  async submit(input: GatewaySubmitInput, ctx: ProviderRuntimeCtx): Promise<{ remoteTaskId: string }> {
    if (input.modality !== 'video') {
      throw new ProviderHttpError('kling', 'invalid_request', 'Kling only supports video generation.');
    }
    const firstInput = input.inputs[0];
    const ref = firstInput ? ctx.resolveReference?.(firstInput.remoteAssetId) : undefined;
    const imageToVideo = Boolean(ref);
    const path = imageToVideo ? '/v1/videos/image2video' : '/v1/videos/text2video';
    const body: Record<string, unknown> = {
      model_name: input.modelId,
      prompt: input.prompt,
      ...(imageToVideo && ref ? { image: ref.bytes.toString('base64') } : {}),
    };
    const parameters = input.parameters ?? {};
    for (const key of ['negative_prompt', 'cfg_scale', 'mode', 'duration', 'aspect_ratio', 'camera_control', 'callback_url']) {
      if (parameters[key] !== undefined) body[key] = parameters[key];
    }
    const envelope = await providerRequestJson<KlingEnvelope>(ctx, joinProviderUrl(ctx.baseUrl, path), {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify(body),
    }, { timeoutMs: 120_000, outcomeUnknownOnNetworkError: true });
    if (envelope.code !== 0 || !envelope.data?.task_id) {
      throw new ProviderHttpError(
        'kling',
        'provider_error',
        `Kling submission failed (${envelope.code ?? 'unknown'}): ${sanitizeProviderText(envelope.message ?? '', ctx)}`,
      );
    }
    return { remoteTaskId: `${imageToVideo ? 'i2v' : 't2v'}:${envelope.data.task_id}` };
  }

  async poll(input: { modality: 'image' | 'video' | 'audio'; remoteTaskId: string }, ctx: ProviderRuntimeCtx): Promise<GatewayTaskPollResult> {
    const [kind, taskId] = input.remoteTaskId.split(':', 2);
    const path = kind === 'i2v' ? `/v1/videos/image2video/${encodeURIComponent(taskId ?? '')}` : `/v1/videos/text2video/${encodeURIComponent(taskId ?? '')}`;
    const envelope = await providerRequestJson<KlingEnvelope>(ctx, joinProviderUrl(ctx.baseUrl, path), {
      method: 'GET',
      headers: this.authHeaders(),
    }, { timeoutMs: 60_000, outcomeUnknownOnNetworkError: false });
    if (envelope.code !== 0) {
      return {
        remoteTaskId: input.remoteTaskId,
        status: 'failed',
        error: {
          code: /policy|sensitive|moderation|审核|违规/i.test(envelope.message ?? '') ? 'content_policy_rejected' : 'provider_error',
          message: sanitizeProviderText(envelope.message ?? 'Kling task query failed.', ctx),
          remoteTerminal: true,
        },
      };
    }
    const status = klingStatus(envelope.data?.task_status);
    if (!status) return { remoteTaskId: input.remoteTaskId, status: 'running' };
    if (status === 'succeeded') {
      const url = envelope.data?.task_result?.videos?.[0]?.url;
      if (!url) {
        return {
          remoteTaskId: input.remoteTaskId,
          status: 'failed',
          error: { code: 'provider_error', message: 'Kling task succeeded without a video URL.', remoteTerminal: true },
        };
      }
      return { remoteTaskId: input.remoteTaskId, status: 'succeeded', outputs: [{ downloadUrl: url, mimeType: 'video/mp4' }] };
    }
    if (status === 'failed' || status === 'cancelled') {
      const message = envelope.data?.task_status_msg ?? `Kling task ${status}.`;
      return {
        remoteTaskId: input.remoteTaskId,
        status,
        error: {
          code: /policy|sensitive|moderation|审核|违规/i.test(message) ? 'content_policy_rejected' : 'provider_error',
          message: sanitizeProviderText(message, ctx),
          remoteTerminal: true,
        },
      };
    }
    return { remoteTaskId: input.remoteTaskId, status };
  }

  async download(output: { downloadUrl?: string }, ctx: ProviderRuntimeCtx): Promise<ReadableStream<Uint8Array>> {
    if (!output.downloadUrl) {
      throw new ProviderHttpError('kling', 'provider_error', 'Kling output has no download URL.');
    }
    return providerDownloadStream(ctx, output.downloadUrl);
  }
}

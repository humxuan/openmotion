import type { AppConfig } from '../infra/config.ts';

export interface ModerationVerdict {
  flagged: boolean;
  categories: string[];
  source: string;
  score?: number;
  reason?: string;
  details?: Record<string, unknown>;
}

export interface ModerationTextInput {
  workspaceId: string;
  text: string;
  targetType?: string;
  targetId?: string;
  userId?: string;
}

export interface ModerationMediaInput {
  workspaceId: string;
  bytes: Buffer;
  mimeType: string;
  filename?: string;
  modality?: string;
  targetType?: string;
  targetId?: string;
}

export interface ModerationProvider {
  readonly name: string;
  reviewText(input: ModerationTextInput): Promise<ModerationVerdict>;
  reviewMedia(input: ModerationMediaInput): Promise<ModerationVerdict>;
}

export type ModerationConfig = Partial<Pick<AppConfig,
  | 'MODERATION_ENABLED' | 'MODERATION_PROVIDER' | 'MODERATION_BLOCKED_TERMS'
  | 'MODERATION_HTTP_URL' | 'MODERATION_HTTP_TOKEN' | 'MODERATION_HTTP_TIMEOUT_MS'
  | 'MODERATION_MAX_HTTP_BYTES' | 'MODERATION_FAIL_CLOSED'
>>;

export class ModerationProviderError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ModerationProviderError';
    this.code = code;
  }
}

export function parseBlockedTerms(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of raw.split(/[\n,，;；]/)) {
    const term = part.trim().toLowerCase();
    if (!term || term.length > 100 || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
    if (terms.length >= 500) break;
  }
  return terms;
}

/** Deterministic keyword rules; usable offline or as a fast pre-filter. */
export class RuleModerationProvider implements ModerationProvider {
  readonly name = 'rules';
  private readonly terms: string[];

  constructor(terms: string[]) {
    this.terms = terms.map(term => term.trim().toLowerCase()).filter(Boolean);
  }

  async reviewText(input: ModerationTextInput): Promise<ModerationVerdict> {
    const normalized = input.text.toLowerCase();
    for (const term of this.terms) {
      if (normalized.includes(term)) {
        return {
          flagged: true,
          categories: ['blocked_term'],
          source: this.name,
          reason: 'Text matched a configured moderation rule.',
        };
      }
    }
    return { flagged: false, categories: [], source: this.name };
  }

  async reviewMedia(_input: ModerationMediaInput): Promise<ModerationVerdict> {
    return { flagged: false, categories: [], source: this.name };
  }
}

/** HTTP moderation gateway (image/video/text provider adapter). */
export class HttpModerationProvider implements ModerationProvider {
  readonly name = 'http';
  private readonly url: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly maxMediaBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    url: string;
    token?: string;
    timeoutMs?: number;
    maxMediaBytes?: number;
    fetchImpl?: typeof fetch;
  }) {
    this.url = options.url;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxMediaBytes = options.maxMediaBytes ?? 25 * 1024 * 1024;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(payload: Record<string, unknown>): Promise<ModerationVerdict> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new ModerationProviderError('provider_http_error', `Moderation provider returned HTTP ${response.status}.`);
      }
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body.flagged !== 'boolean') {
        throw new ModerationProviderError('provider_invalid_response', 'Moderation provider returned an invalid payload.');
      }
      const categories = Array.isArray(body.categories)
        ? body.categories.filter((item): item is string => typeof item === 'string').slice(0, 20)
        : [];
      return {
        flagged: body.flagged,
        categories: body.flagged ? (categories.length > 0 ? categories : ['policy']) : [],
        source: this.name,
        ...(typeof body.score === 'number' && Number.isFinite(body.score) ? { score: body.score } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason.slice(0, 300) } : {}),
      };
    } catch (error) {
      if (error instanceof ModerationProviderError) throw error;
      const aborted = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
      throw new ModerationProviderError(
        aborted ? 'provider_timeout' : 'provider_unreachable',
        aborted ? 'Moderation provider timed out.' : 'Moderation provider request failed.',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async reviewText(input: ModerationTextInput): Promise<ModerationVerdict> {
    return this.request({
      modality: 'text',
      workspaceId: input.workspaceId,
      text: input.text,
      ...(input.targetType ? { targetType: input.targetType } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {}),
    });
  }

  async reviewMedia(input: ModerationMediaInput): Promise<ModerationVerdict> {
    if (input.bytes.length > this.maxMediaBytes) {
      throw new ModerationProviderError(
        'media_too_large',
        `Media exceeds the moderation upload limit (${this.maxMediaBytes} bytes).`,
      );
    }
    return this.request({
      modality: input.modality ?? 'media',
      workspaceId: input.workspaceId,
      mimeType: input.mimeType,
      ...(input.filename ? { filename: input.filename } : {}),
      mediaBase64: input.bytes.toString('base64'),
      ...(input.targetType ? { targetType: input.targetType } : {}),
      ...(input.targetId ? { targetId: input.targetId } : {}),
    });
  }
}

export function createModerationProviderFromConfig(
  config: ModerationConfig,
  options: { fetchImpl?: typeof fetch; terms?: string[] } = {},
): ModerationProvider {
  const provider = config.MODERATION_PROVIDER?.trim().toLowerCase();
  if (provider === 'http' || config.MODERATION_HTTP_URL) {
    if (config.MODERATION_HTTP_URL) {
      return new HttpModerationProvider({
        url: config.MODERATION_HTTP_URL,
        ...(config.MODERATION_HTTP_TOKEN ? { token: config.MODERATION_HTTP_TOKEN } : {}),
        ...(config.MODERATION_HTTP_TIMEOUT_MS !== undefined ? { timeoutMs: config.MODERATION_HTTP_TIMEOUT_MS } : {}),
        ...(config.MODERATION_MAX_HTTP_BYTES !== undefined ? { maxMediaBytes: config.MODERATION_MAX_HTTP_BYTES } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    }
  }
  return new RuleModerationProvider(options.terms ?? parseBlockedTerms(config.MODERATION_BLOCKED_TERMS));
}

import { randomBytes } from 'node:crypto';

export interface SentryReporterOptions {
  readonly dsn?: string;
  readonly environment?: string;
  readonly release?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface SentryContext {
  readonly tags?: Record<string, string>;
  readonly extra?: Record<string, unknown>;
}

export interface ParsedSentryDsn {
  readonly endpoint: string;
  readonly publicKey: string;
  readonly raw: string;
}

/** Parse an https://<public-key>@<host>/<project-id> DSN (http loopback allowed for tests). */
export function parseBackendSentryDsn(dsn: string | undefined): ParsedSentryDsn | null {
  if (!dsn?.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(dsn.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const publicKey = parsed.username;
  const projectId = parsed.pathname.replace(/^\/+/, '').split('/')[0];
  if (!publicKey || !projectId) return null;
  return {
    endpoint: `${parsed.origin}/api/${projectId}/envelope/`,
    publicKey,
    raw: dsn.trim(),
  };
}

/** Dependency-free Sentry envelope reporter for backend unhandled errors. */
export class SentryReporter {
  private readonly parsed: ParsedSentryDsn | null;
  private readonly environment: string;
  private readonly release: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SentryReporterOptions) {
    this.parsed = parseBackendSentryDsn(options.dsn);
    this.environment = options.environment ?? process.env.NODE_ENV ?? 'production';
    this.release = options.release ?? 'openmotion';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 3000;
  }

  get enabled(): boolean {
    return this.parsed !== null;
  }

  async captureException(error: unknown, context: SentryContext = {}): Promise<boolean> {
    if (!this.parsed) return false;
    const err = error instanceof Error ? error : new Error(String(error));
    const eventId = randomBytes(16).toString('hex');
    const sentAt = new Date().toISOString();
    const header = JSON.stringify({ event_id: eventId, dsn: this.parsed.raw, sent_at: sentAt });
    const item = JSON.stringify({ type: 'event' });
    const event = JSON.stringify({
      event_id: eventId,
      timestamp: Math.floor(Date.now() / 1000),
      platform: 'node',
      level: 'error',
      environment: this.environment,
      release: this.release,
      exception: {
        values: [{
          type: err.name || 'Error',
          value: (err.message || 'Unknown error').slice(0, 1000),
          stacktrace: err.stack ? { frames: [] } : undefined,
        }],
      },
      ...(context.tags ? { tags: context.tags } : {}),
      ...(context.extra ? { extra: context.extra } : {}),
    });
    const envelope = `${header}\n${item}\n${event}\n`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.parsed.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_client=openmotion/1.0, sentry_key=${this.parsed.publicKey}`,
        },
        body: envelope,
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

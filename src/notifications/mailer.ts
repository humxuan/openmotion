import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../infra/config.ts';
import { SmtpClient, SmtpError, type SmtpConfig, type SmtpMessage } from './smtp.ts';

export type { SmtpMessage };

export interface MailSendResult {
  readonly messageId: string;
}

export interface Mailer {
  send(message: SmtpMessage): Promise<MailSendResult>;
}

export type MailerErrorCode = 'smtp_not_configured' | 'smtp_send_failed';

export class MailerError extends Error {
  readonly code: MailerErrorCode;

  constructor(code: MailerErrorCode, message: string) {
    super(message);
    this.name = 'MailerError';
    this.code = code;
  }
}

export type MailConfig = Partial<Pick<AppConfig,
  | 'MAIL_PROVIDER' | 'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_USER' | 'SMTP_PASS'
  | 'SMTP_SECURE' | 'SMTP_REQUIRE_TLS' | 'SMTP_FROM' | 'SMTP_TIMEOUT_MS'
>>;

/** Build the transport config from app env, defaulting to implicit TLS on 465. */
export function smtpConfigFromAppConfig(config: MailConfig): SmtpConfig | null {
  if (!config.SMTP_HOST) return null;
  const secure = config.SMTP_SECURE ?? true;
  const from = config.SMTP_FROM?.trim() || `no-reply@${config.SMTP_HOST.replace(/^smtp\./i, '')}`;
  return {
    host: config.SMTP_HOST,
    port: config.SMTP_PORT ?? (secure ? 465 : 587),
    secure,
    requireTls: config.SMTP_REQUIRE_TLS ?? true,
    from,
    ...(config.SMTP_USER ? { user: config.SMTP_USER } : {}),
    ...(config.SMTP_PASS ? { pass: config.SMTP_PASS } : {}),
    ...(config.SMTP_TIMEOUT_MS !== undefined ? { timeoutMs: config.SMTP_TIMEOUT_MS } : {}),
  };
}

export class SmtpMailer implements Mailer {
  private readonly transport: SmtpConfig;
  private readonly client: SmtpClient;

  constructor(config: SmtpConfig) {
    this.transport = config;
    this.client = new SmtpClient(config);
  }

  async send(message: SmtpMessage): Promise<MailSendResult> {
    try {
      return await this.client.send({ ...message, from: message.from ?? this.transport.from });
    } catch (error) {
      if (error instanceof SmtpError) {
        // Preserve the classified code in the message prefix without exposing credentials.
        throw new MailerError('smtp_send_failed', `${error.code}: ${error.message}`.slice(0, 300));
      }
      throw new MailerError('smtp_send_failed', 'SMTP delivery failed.');
    }
  }
}

/** Development/test transport: delivery succeeds without network access. */
export class NoopMailer implements Mailer {
  readonly sent: SmtpMessage[] = [];

  async send(message: SmtpMessage): Promise<MailSendResult> {
    this.sent.push(message);
    return { messageId: `<noop-${randomUUID()}@localhost>` };
  }
}

/** Fails every delivery until SMTP is configured (visible in outbox last_error). */
export class UnconfiguredMailer implements Mailer {
  async send(): Promise<MailSendResult> {
    throw new MailerError('smtp_not_configured', 'SMTP is not configured (set SMTP_HOST or MAIL_PROVIDER=noop).');
  }
}

/** In-memory transport used by tests to assert rendered emails and inject failures. */
export class RecordingMailer implements Mailer {
  readonly sent: SmtpMessage[] = [];
  failuresRemaining = 0;
  failWith = 'smtp_temporary_failure';

  async send(message: SmtpMessage): Promise<MailSendResult> {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new MailerError('smtp_send_failed', this.failWith);
    }
    this.sent.push(message);
    return { messageId: `<recorded-${this.sent.length}-${randomUUID()}@localhost>` };
  }
}

export function createMailerFromConfig(config: MailConfig): Mailer {
  const provider = (config.MAIL_PROVIDER ?? 'smtp').trim().toLowerCase();
  if (provider === 'noop' || provider === 'memory' || provider === 'log') return new NoopMailer();
  if (provider !== 'smtp') return new UnconfiguredMailer();
  const smtp = smtpConfigFromAppConfig(config);
  if (!smtp) return new UnconfiguredMailer();
  return new SmtpMailer(smtp);
}

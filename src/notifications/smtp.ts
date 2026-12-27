import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  /** Implicit TLS (SMTPS, typically port 465). */
  readonly secure: boolean;
  /** Upgrade with STARTTLS when the server advertises it. Defaults to true. */
  readonly requireTls?: boolean;
  readonly user?: string;
  readonly pass?: string;
  readonly from: string;
  readonly timeoutMs?: number;
  readonly clientName?: string;
  readonly rejectUnauthorized?: boolean;
}

export interface SmtpMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly from?: string;
  readonly headers?: Record<string, string>;
}

export type SmtpErrorCode =
  | 'smtp_connect_failed'
  | 'smtp_timeout'
  | 'smtp_tls_required'
  | 'smtp_auth_failed'
  | 'smtp_command_failed'
  | 'smtp_protocol_error';

export class SmtpError extends Error {
  readonly code: SmtpErrorCode;
  readonly responseCode?: number;

  constructor(code: SmtpErrorCode, message: string, responseCode?: number) {
    super(message);
    this.name = 'SmtpError';
    this.code = code;
    this.responseCode = responseCode;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER = 64 * 1024;

function parseMailbox(raw: string): { header: string; address: string } {
  const trimmed = raw.trim();
  const bracket = trimmed.match(/<([^<>]+)>/);
  const address = (bracket ? bracket[1] : trimmed).trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) {
    throw new SmtpError('smtp_protocol_error', 'Invalid email address configured for SMTP.');
  }
  const header = /[^\x20-\x7e]/.test(trimmed)
    ? (bracket ? `=?UTF-8?B?${Buffer.from(trimmed.slice(0, bracket.index), 'utf8').toString('base64')}?= <${address}>` : address)
    : trimmed;
  return { header, address };
}

function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function wrapBase64(value: string): string {
  const encoded = Buffer.from(value, 'utf8').toString('base64');
  return encoded.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

/** Build a multipart/alternative MIME message (base64 UTF-8 parts). */
export function buildMimeMessage(message: SmtpMessage, defaultFrom: string): { raw: string; messageId: string; fromAddress: string; toAddress: string } {
  const from = parseMailbox(message.from ?? defaultFrom);
  const to = parseMailbox(message.to);
  const domain = from.address.split('@')[1] || 'localhost';
  const messageId = `<${randomUUID()}@${domain}>`;
  const boundary = `----=_om_${randomUUID()}`;
  const headers = [
    `From: ${from.header}`,
    `To: ${to.header}`,
    `Subject: ${encodeHeaderValue(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
  ];
  for (const [key, value] of Object.entries(message.headers ?? {})) {
    if (!/^[A-Za-z0-9-]+$/.test(key)) continue;
    headers.push(`${key}: ${encodeHeaderValue(value.replace(/[\r\n]+/g, ' '))}`);
  }
  if (message.html) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const raw = [
      headers.join('\r\n'),
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(message.text),
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(message.html),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return { raw, messageId, fromAddress: from.address, toAddress: to.address };
  }
  headers.push('Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64');
  return {
    raw: `${headers.join('\r\n')}\r\n\r\n${wrapBase64(message.text)}\r\n`,
    messageId,
    fromAddress: from.address,
    toAddress: to.address,
  };
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpConnection {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<() => void> = [];
  private failure: Error | null = null;
  private ended = false;
  private readonly timeoutMs: number;

  constructor(socket: net.Socket | tls.TLSSocket, timeoutMs: number) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.attach(socket);
  }

  private attach(socket: net.Socket | tls.TLSSocket): void {
    this.socket = socket;
    socket.setTimeout(this.timeoutMs);
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      if (this.buffer.length > MAX_BUFFER) {
        this.fail(new SmtpError('smtp_protocol_error', 'SMTP response exceeded size limit.'));
        socket.destroy();
        return;
      }
      this.wake();
    });
    socket.on('error', (error: Error) => {
      this.fail(new SmtpError('smtp_connect_failed', `SMTP connection error: ${error.message.slice(0, 120)}`));
    });
    socket.on('timeout', () => {
      this.fail(new SmtpError('smtp_timeout', 'SMTP server timed out.'));
      socket.destroy();
    });
    socket.on('close', () => {
      this.ended = true;
      this.wake();
    });
  }

  private wake(): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const resolve of pending) resolve();
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    this.wake();
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const index = this.buffer.indexOf('\n');
      if (index >= 0) {
        const line = this.buffer.slice(0, index).replace(/\r$/, '');
        this.buffer = this.buffer.slice(index + 1);
        return line;
      }
      if (this.failure) throw this.failure;
      if (this.ended) throw new SmtpError('smtp_protocol_error', 'SMTP connection closed unexpectedly.');
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  async readResponse(): Promise<SmtpResponse> {
    const lines: string[] = [];
    let code = 0;
    for (;;) {
      const line = await this.readLine();
      if (!/^\d{3}[ -]/.test(line)) {
        throw new SmtpError('smtp_protocol_error', 'Malformed SMTP response.');
      }
      code = Number(line.slice(0, 3));
      lines.push(line.slice(4));
      if (line[3] === ' ') return { code, lines };
    }
  }

  async command(line: string, options: { secret?: boolean } = {}): Promise<SmtpResponse> {
    this.socket.write(`${line}\r\n`);
    try {
      return await this.readResponse();
    } catch (error) {
      if (options.secret && !(error instanceof SmtpError)) {
        throw new SmtpError('smtp_command_failed', 'SMTP authentication command failed.');
      }
      throw error;
    }
  }

  writeRaw(data: string): void {
    this.socket.write(data);
  }

  async upgradeTls(host: string, rejectUnauthorized: boolean): Promise<void> {
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('timeout');
    plain.removeAllListeners('close');
    plain.setTimeout(0);
    const secured = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const socket = tls.connect({
        socket: plain,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized,
      }, () => resolve(socket));
      socket.once('error', (error) => reject(new SmtpError('smtp_connect_failed', `SMTP TLS handshake failed: ${error.message.slice(0, 120)}`)));
    });
    this.buffer = '';
    this.ended = false;
    this.failure = null;
    this.attach(secured);
  }

  close(): void {
    try {
      this.socket.end();
    } catch {
      // already closed
    }
  }
}

function connectSocket(config: SmtpConfig, timeoutMs: number): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const common = {
      host: config.host,
      port: config.port,
      timeout: timeoutMs,
    };
    const rejectUnauthorized = config.rejectUnauthorized ?? true;
    const socket = config.secure
      ? tls.connect({
          ...common,
          servername: net.isIP(config.host) ? undefined : config.host,
          rejectUnauthorized,
        })
      : net.connect(common);
    const onError = (error: Error) => {
      cleanup();
      reject(new SmtpError('smtp_connect_failed', `SMTP connection failed: ${error.message.slice(0, 120)}`));
    };
    const onTimeout = () => {
      cleanup();
      socket.destroy();
      reject(new SmtpError('smtp_timeout', 'SMTP connection timed out.'));
    };
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const cleanup = () => {
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      socket.off(config.secure ? 'secureConnect' : 'connect', onConnect);
    };
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
    socket.once(config.secure ? 'secureConnect' : 'connect', onConnect);
  });
}

function assertResponse(response: SmtpResponse, expected: number[], code: SmtpErrorCode, label: string): void {
  if (!expected.includes(response.code)) {
    const detail = (response.lines.join(' ').trim() || 'no detail').slice(0, 160);
    throw new SmtpError(code, `SMTP ${label} failed (${response.code}: ${detail}).`, response.code);
  }
}

function authMechanisms(response: SmtpResponse): string[] {
  for (const line of response.lines) {
    const match = line.match(/\bAUTH[ =](.+)$/i);
    if (match) return match[1].trim().toUpperCase().split(/\s+/);
  }
  return [];
}

/**
 * Minimal SMTP client: implicit TLS or STARTTLS, AUTH PLAIN/LOGIN, multipart
 * UTF-8 MIME. It intentionally has no dependencies and never logs credentials.
 */
export class SmtpClient {
  private readonly config: SmtpConfig;

  constructor(config: SmtpConfig) {
    this.config = config;
  }

  async send(message: SmtpMessage): Promise<{ messageId: string }> {
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const requireTls = this.config.requireTls ?? true;
    const built = buildMimeMessage(message, this.config.from);
    const socket = await connectSocket(this.config, timeoutMs);
    const connection = new SmtpConnection(socket, timeoutMs);
    try {
      const greeting = await connection.readResponse();
      assertResponse(greeting, [220], 'smtp_connect_failed', 'greeting');
      const clientName = (this.config.clientName || 'localhost').replace(/[^A-Za-z0-9.-]/g, '');
      let ehlo = await connection.command(`EHLO ${clientName}`);
      assertResponse(ehlo, [250], 'smtp_command_failed', 'EHLO');
      let tlsActive = this.config.secure;

      if (!this.config.secure) {
        const supportsStartTls = ehlo.lines.some(line => /^STARTTLS\b/i.test(line.trim()));
        if (supportsStartTls) {
          const starttls = await connection.command('STARTTLS');
          assertResponse(starttls, [220], 'smtp_tls_required', 'STARTTLS');
          await connection.upgradeTls(this.config.host, this.config.rejectUnauthorized ?? true);
          tlsActive = true;
          ehlo = await connection.command(`EHLO ${clientName}`);
          assertResponse(ehlo, [250], 'smtp_command_failed', 'EHLO');
        } else if (requireTls) {
          throw new SmtpError('smtp_tls_required', 'SMTP server does not support STARTTLS and SMTP_SECURE=false.');
        }
      }

      if (this.config.user) {
        if (!tlsActive && requireTls) {
          throw new SmtpError('smtp_tls_required', 'Refusing to send SMTP credentials over an unencrypted connection.');
        }
        const mechanisms = authMechanisms(ehlo);
        const plain = mechanisms.includes('PLAIN') || mechanisms.length === 0;
        if (plain) {
          const token = Buffer.from(`\0${this.config.user}\0${this.config.pass ?? ''}`, 'utf8').toString('base64');
          const auth = await connection.command(`AUTH PLAIN ${token}`, { secret: true });
          if (auth.code !== 235) {
            throw new SmtpError('smtp_auth_failed', `SMTP authentication failed (${auth.code}).`, auth.code);
          }
        } else if (mechanisms.includes('LOGIN')) {
          const start = await connection.command('AUTH LOGIN');
          if (start.code !== 334) throw new SmtpError('smtp_auth_failed', `SMTP authentication failed (${start.code}).`, start.code);
          await connection.command(Buffer.from(this.config.user, 'utf8').toString('base64'), { secret: true });
          const pass = await connection.command(Buffer.from(this.config.pass ?? '', 'utf8').toString('base64'), { secret: true });
          if (pass.code !== 235) throw new SmtpError('smtp_auth_failed', `SMTP authentication failed (${pass.code}).`, pass.code);
        } else {
          throw new SmtpError('smtp_auth_failed', 'SMTP server does not advertise a supported AUTH mechanism.');
        }
      }

      const mailFrom = await connection.command(`MAIL FROM:<${built.fromAddress}>`);
      assertResponse(mailFrom, [250], 'smtp_command_failed', 'MAIL FROM');
      const rcptTo = await connection.command(`RCPT TO:<${built.toAddress}>`);
      assertResponse(rcptTo, [250, 251], 'smtp_command_failed', 'RCPT TO');
      const data = await connection.command('DATA');
      assertResponse(data, [354], 'smtp_command_failed', 'DATA');
      const stuffed = built.raw
        .replace(/\r?\n/g, '\r\n')
        .split('\r\n')
        .map(line => (line.startsWith('.') ? `.${line}` : line))
        .join('\r\n');
      connection.writeRaw(`${stuffed}\r\n.\r\n`);
      const accepted = await connection.readResponse();
      assertResponse(accepted, [250], 'smtp_command_failed', 'message delivery');
      try {
        await connection.command('QUIT');
      } catch {
        // best effort
      }
      return { messageId: built.messageId };
    } finally {
      connection.close();
    }
  }
}

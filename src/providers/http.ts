import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { redactProviderSecrets } from './crypto.ts';
import type { ProviderRuntimeCtx } from './types.ts';

export class ProviderHttpError extends Error {
  readonly provider: string;
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly outcomeUnknown: boolean;

  constructor(
    provider: string,
    code: string,
    message: string,
    options: { status?: number; retryable?: boolean; outcomeUnknown?: boolean } = {},
  ) {
    super(message);
    this.name = 'ProviderHttpError';
    this.provider = provider;
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.outcomeUnknown = options.outcomeUnknown ?? false;
  }
}

export interface ProviderUrlPolicy {
  readonly allowedHosts?: readonly string[];
  /** Output URLs come from provider responses (CDNs); still block private networks. */
  readonly allowOutput?: boolean;
  readonly requireHttps?: boolean;
}

export function joinProviderUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.replace(/^\/+/, '');
  return `${base}/${suffix}`;
}

export function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

export function isHostAllowlisted(hostname: string, port: string | number | undefined, allowedHosts: readonly string[] = []): boolean {
  const host = normalizeHostname(hostname);
  const portText = port ? String(port) : '';
  for (const entry of allowedHosts) {
    const normalized = entry.trim().toLowerCase();
    if (!normalized) continue;
    const [entryHostRaw, entryPort] = normalized.includes(':') && !normalized.includes('::')
      ? normalized.split(':')
      : [normalized, undefined];
    const entryHost = normalizeHostname(entryHostRaw);
    if (entryPort && portText && entryPort !== portText) continue;
    if (entryHost === host) return true;
    if (entryHost.startsWith('*.') && (host === entryHost.slice(2) || host.endsWith(entryHost.slice(1)))) return true;
  }
  return false;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(part => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIpv6(raw: string): boolean {
  const ip = raw.toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return isPrivateIpv4(mapped);
    return true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // unique local fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // link-local fe80::/10
  if (ip.startsWith('ff')) return true; // multicast
  if (ip.startsWith('2001:db8:')) return true; // documentation range
  return false;
}

export function isPrivateIpAddress(ip: string): boolean {
  const normalized = normalizeHostname(ip);
  const version = isIP(normalized);
  if (version === 4) return isPrivateIpv4(normalized);
  if (version === 6) return isPrivateIpv6(normalized);
  return true;
}

/**
 * Validates a provider endpoint against the SSRF policy before every outbound call.
 * Public endpoints must use HTTPS; private/loopback endpoints must be explicitly
 * allowlisted with `PROVIDER_ALLOWED_HOSTS`.
 */
export async function assertProviderUrlAllowed(rawUrl: string, policy: ProviderUrlPolicy = {}, provider = 'provider'): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderHttpError(provider, 'provider_configuration_invalid', 'Provider endpoint URL is invalid.');
  }
  if (url.username || url.password) {
    throw new ProviderHttpError(provider, 'provider_configuration_invalid', 'Provider endpoint URL must not embed credentials.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProviderHttpError(provider, 'provider_configuration_invalid', 'Provider endpoint must use http(s).');
  }
  const allowed = isHostAllowlisted(url.hostname, url.port, policy.allowedHosts ?? []);
  if (url.protocol === 'http:' && !allowed && policy.requireHttps !== false) {
    throw new ProviderHttpError(
      provider,
      'provider_host_blocked',
      `Provider endpoint must use HTTPS (or allowlist ${url.hostname} via PROVIDER_ALLOWED_HOSTS).`,
    );
  }
  const hostname = normalizeHostname(url.hostname);
  let addresses: string[] = [];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const records = await lookup(hostname, { all: true, verbatim: true });
      addresses = records.map(record => record.address);
    } catch {
      throw new ProviderHttpError(provider, 'provider_unreachable', `Provider host '${url.hostname}' could not be resolved.`, { retryable: true });
    }
  }
  if (addresses.length === 0) {
    throw new ProviderHttpError(provider, 'provider_unreachable', `Provider host '${url.hostname}' resolved to no addresses.`, { retryable: true });
  }
  if (!allowed && addresses.some(address => isPrivateIpAddress(address))) {
    throw new ProviderHttpError(provider, 'provider_host_blocked', `Provider host '${url.hostname}' resolves to a private address; add it to PROVIDER_ALLOWED_HOSTS to allow.`);
  }
  return url;
}

function providerSecrets(ctx: Pick<ProviderRuntimeCtx, 'apiKey' | 'extra'>): string[] {
  const secrets: string[] = [ctx.apiKey];
  for (const [key, value] of Object.entries(ctx.extra ?? {})) {
    if (typeof value === 'string' && /secret|token|key|password/i.test(key)) secrets.push(value);
  }
  return secrets.filter((value): value is string => typeof value === 'string');
}

export function sanitizeProviderText(text: string, ctx: Pick<ProviderRuntimeCtx, 'apiKey' | 'extra'>): string {
  return redactProviderSecrets(text, providerSecrets(ctx)).slice(0, 500);
}

export function classifyProviderStatus(status: number, bodyText: string): { code: string; retryable: boolean } {
  const body = bodyText.toLowerCase();
  if (status === 401 || status === 403) return { code: 'provider_unauthorized', retryable: false };
  if (status === 429) return { code: 'provider_rate_limited', retryable: true };
  if (status === 402 || /quota|credit|balance|insufficient|quota_exceeded|arrearage/.test(body)) {
    return { code: 'provider_quota_exhausted', retryable: false };
  }
  if (/content[_\s-]?policy|sensitive|moderation|safety|risk control|审核|违规/.test(body)) {
    return { code: 'content_policy_rejected', retryable: false };
  }
  if (status === 400 || status === 422) return { code: 'invalid_request', retryable: false };
  if (status === 408 || status === 504) return { code: 'provider_timeout', retryable: true };
  if (status >= 500) return { code: 'provider_error', retryable: true };
  return { code: 'provider_error', retryable: false };
}

export interface ProviderFetchOptions {
  readonly timeoutMs?: number;
  readonly outcomeUnknownOnNetworkError?: boolean;
  readonly policy?: ProviderUrlPolicy;
  readonly maxBytes?: number;
}

function buildSignal(timeoutMs: number, callerSignal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([callerSignal, timeout]);
  return timeout;
}

export async function providerFetch(
  ctx: ProviderRuntimeCtx,
  url: string,
  init: RequestInit = {},
  options: ProviderFetchOptions = {},
): Promise<Response> {
  const policy = options.policy ?? { allowedHosts: ctx.allowedHosts };
  await assertProviderUrlAllowed(url, policy, ctx.provider);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const fetchImpl = ctx.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: buildSignal(timeoutMs, init.signal ?? ctx.signal),
    });
  } catch (error) {
    if (init.signal?.aborted || ctx.signal?.aborted) {
      // Caller cancelled (job cancel); do not mark as provider failure.
      throw new ProviderHttpError(ctx.provider, 'request_cancelled', 'Provider request was cancelled.');
    }
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const message = sanitizeProviderText(error instanceof Error ? error.message : String(error), ctx);
    throw new ProviderHttpError(
      ctx.provider,
      isTimeout ? 'provider_timeout' : 'provider_unreachable',
      `${isTimeout ? 'Provider request timed out' : 'Provider request failed'}: ${message}`,
      {
        retryable: true,
        outcomeUnknown: Boolean(options.outcomeUnknownOnNetworkError),
      },
    );
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider endpoint returned a redirect, which is not allowed.', {
      status: response.status,
    });
  }
  if (!response.ok) {
    const rawText = await response.text().catch(() => '');
    const detail = sanitizeProviderText(rawText, ctx);
    const classified = classifyProviderStatus(response.status, rawText);
    throw new ProviderHttpError(
      ctx.provider,
      classified.code,
      `Provider request failed (${response.status} ${classified.code})${detail ? `: ${detail}` : ''}`,
      { status: response.status, retryable: classified.retryable, outcomeUnknown: false },
    );
  }
  return response;
}

export async function providerRequestJson<T>(
  ctx: ProviderRuntimeCtx,
  url: string,
  init: RequestInit = {},
  options: ProviderFetchOptions = {},
): Promise<T> {
  const response = await providerFetch(ctx, url, init, options);
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  const contentLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider response exceeded the size limit.');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider response exceeded the size limit.');
  }
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider returned a non-JSON response.');
  }
}

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
}

/** Parses a Server-Sent Events stream into raw events, stopping at `[DONE]`. */
export async function* parseSseStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + (buffer[boundary] === '\r' ? 4 : 2));
        const event = parseSseBlock(rawEvent);
        if (event) {
          if (event.data === '[DONE]') return;
          yield event;
        }
        boundary = buffer.search(/\r?\n\r?\n/);
      }
    }
    if (buffer.trim()) {
      const event = parseSseBlock(buffer);
      if (event && event.data !== '[DONE]') yield event;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseSseBlock(block: string): SseEvent | null {
  let eventName: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  return { ...(eventName ? { event: eventName } : {}), data: dataLines.join('\n') };
}

/** Downloads a provider output stream with the same SSRF guard and a bounded response. */
export async function providerDownloadBytes(
  ctx: ProviderRuntimeCtx,
  url: string,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<Buffer> {
  const response = await providerFetch(ctx, url, {}, {
    timeoutMs: options.timeoutMs ?? 120_000,
    policy: { allowedHosts: ctx.allowedHosts, allowOutput: true },
  });
  const contentLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  const maxBytes = options.maxBytes ?? 512 * 1024 * 1024;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider output exceeded the size limit.');
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new ProviderHttpError(ctx.provider, 'provider_error', 'Provider output exceeded the size limit.');
  }
  return buffer;
}

export function providerDownloadStream(ctx: ProviderRuntimeCtx, url: string): Promise<ReadableStream<Uint8Array>> {
  return providerFetch(ctx, url, {}, {
    timeoutMs: 120_000,
    policy: { allowedHosts: ctx.allowedHosts, allowOutput: true },
  }).then(response => response.body ?? new ReadableStream({ start(controller) { controller.close(); } }));
}

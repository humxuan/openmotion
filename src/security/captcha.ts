import { createHmac } from 'node:crypto';
import type { AppConfig } from '../infra/config.ts';
import { CloudError } from '../contracts/errors.ts';

export type CaptchaConfig = Partial<Pick<AppConfig,
  | 'CAPTCHA_PROVIDER' | 'CAPTCHA_SECRET' | 'CAPTCHA_SITE_KEY' | 'CAPTCHA_VERIFY_URL'
>>;

export interface CaptchaVerifyResult {
  ok: boolean;
  provider: string;
  error?: string;
}

export interface CaptchaServiceOptions {
  readonly provider?: string;
  readonly secret?: string;
  readonly siteKey?: string;
  readonly verifyUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function normalizeProvider(value: string | undefined): string {
  const provider = value?.trim().toLowerCase() ?? '';
  if (!provider || provider === 'none' || provider === 'off' || provider === 'false') return '';
  return provider;
}

export function createCaptchaServiceFromConfig(
  config: CaptchaConfig,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): CaptchaService {
  return new CaptchaService({
    provider: config.CAPTCHA_PROVIDER,
    secret: config.CAPTCHA_SECRET,
    siteKey: config.CAPTCHA_SITE_KEY,
    verifyUrl: config.CAPTCHA_VERIFY_URL,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

/**
 * Server-side captcha verification (Cloudflare Turnstile / GeeTest v4).
 * Disabled when CAPTCHA_PROVIDER is empty; existing routes remain compatible.
 */
export class CaptchaService {
  readonly provider: string;
  private readonly secret?: string;
  private readonly siteKey?: string;
  private readonly verifyUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: CaptchaServiceOptions) {
    this.provider = normalizeProvider(options.provider);
    this.secret = options.secret;
    this.siteKey = options.siteKey;
    this.verifyUrl = options.verifyUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  get enabled(): boolean {
    return this.provider !== '';
  }

  async verify(input: { token?: string | null; remoteIp?: string | null; action?: string }): Promise<CaptchaVerifyResult> {
    if (!this.enabled) return { ok: true, provider: 'disabled' };
    const token = input.token?.trim();
    if (!token) return { ok: false, provider: this.provider, error: 'captcha_token_missing' };
    if (!this.secret) return { ok: false, provider: this.provider, error: 'captcha_secret_missing' };
    try {
      if (this.provider === 'turnstile') {
        const url = this.verifyUrl ?? 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
        const form = new URLSearchParams();
        form.set('secret', this.secret);
        form.set('response', token);
        if (input.remoteIp) form.set('remoteip', input.remoteIp);
        const response = await this.post(url, form);
        if (!response.ok) return { ok: false, provider: this.provider, error: `http_${response.status}` };
        const body = await response.json().catch(() => null) as Record<string, unknown> | null;
        const ok = body?.success === true;
        return ok ? { ok: true, provider: this.provider } : { ok: false, provider: this.provider, error: 'captcha_invalid' };
      }
      if (this.provider === 'geetest') {
        const parsed = JSON.parse(token) as Record<string, unknown>;
        const lotNumber = typeof parsed.lot_number === 'string' ? parsed.lot_number : '';
        const captchaOutput = typeof parsed.captcha_output === 'string' ? parsed.captcha_output : '';
        const passToken = typeof parsed.pass_token === 'string' ? parsed.pass_token : '';
        const genTime = typeof parsed.gen_time === 'string' ? parsed.gen_time : '';
        if (!lotNumber || !captchaOutput || !passToken || !genTime) {
          return { ok: false, provider: this.provider, error: 'captcha_payload_invalid' };
        }
        const captchaId = this.siteKey ?? '';
        const url = this.verifyUrl ?? `https://gcaptcha4.geetest.com/validate?captcha_id=${encodeURIComponent(captchaId)}`;
        const form = new URLSearchParams();
        form.set('lot_number', lotNumber);
        form.set('captcha_output', captchaOutput);
        form.set('pass_token', passToken);
        form.set('gen_time', genTime);
        form.set('sign_token', createHmac('sha256', this.secret).update(lotNumber, 'utf8').digest('hex'));
        const response = await this.post(url, form);
        if (!response.ok) return { ok: false, provider: this.provider, error: `http_${response.status}` };
        const body = await response.json().catch(() => null) as Record<string, unknown> | null;
        return body?.result === 'success'
          ? { ok: true, provider: this.provider }
          : { ok: false, provider: this.provider, error: 'captcha_invalid' };
      }
      return { ok: false, provider: this.provider, error: 'captcha_provider_unsupported' };
    } catch {
      return { ok: false, provider: this.provider, error: 'captcha_verification_failed' };
    }
  }

  private async post(url: string, form: URLSearchParams): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Extract a captcha token from the request header or JSON body. */
export function extractCaptchaToken(
  headers: { get(name: string): string | null },
  body?: Record<string, unknown> | null,
): string | undefined {
  const header = headers.get('x-captcha-token') ?? headers.get('x-turnstile-token');
  if (header?.trim()) return header.trim();
  if (body && typeof body.captchaToken === 'string' && body.captchaToken.trim()) return body.captchaToken.trim();
  if (body && typeof body.turnstileToken === 'string' && body.turnstileToken.trim()) return body.turnstileToken.trim();
  return undefined;
}

/** Throw CloudError('CAPTCHA_REQUIRED') when captcha is enabled and verification fails. */
export async function requireCaptcha(
  captcha: CaptchaService | undefined,
  headers: { get(name: string): string | null },
  body?: Record<string, unknown> | null,
  remoteIp?: string | null,
): Promise<void> {
  if (!captcha?.enabled) return;
  const token = extractCaptchaToken(headers, body);
  const result = await captcha.verify({ token, remoteIp: remoteIp ?? null });
  if (!result.ok) {
    throw new CloudError('CAPTCHA_REQUIRED', 'Captcha verification is required for this action.', {
      status: 400,
      details: { provider: result.provider, reason: result.error ?? 'captcha_failed' },
    });
  }
}

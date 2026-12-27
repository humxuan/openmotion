import type { Context } from 'hono';
import type { AuthEnv } from '../auth/middleware.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import { isBillingError } from '../billing/errors.ts';
import type { AdminClientMeta } from './service.ts';

export function errorResponse(c: { json: (body: unknown, status: number) => Response }, error: unknown): Response {
  if (isBillingError(error)) return c.json(error.toJSON(), error.status);
  if (isCloudError(error)) return c.json(error.toJSON(), error.status as 400 | 401 | 402 | 403 | 404 | 409 | 429 | 500 | 503);
  throw error;
}

export function clientMeta(c: Context<AuthEnv>): AdminClientMeta {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  const rawIp = forwarded || c.req.header('x-real-ip')?.trim() || c.req.header('cf-connecting-ip')?.trim() || null;
  const ip = rawIp && rawIp.length <= 64 && /^[0-9a-fA-F:.,\s-]+$/.test(rawIp) ? rawIp : null;
  const userAgent = c.req.header('user-agent')?.slice(0, 300) ?? null;
  return { ip, userAgent };
}

export async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const raw = await c.req.json().catch(() => null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudError('INVALID_ARGUMENT', 'Expected a JSON object body.');
  }
  return raw as Record<string, unknown>;
}

export function parsePaging(query: { limit?: string; offset?: string }, defaultLimit = 50): { limit: number; offset: number } {
  const limitRaw = Number(query.limit);
  const offsetRaw = Number(query.offset);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 200) : defaultLimit;
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
  return { limit, offset };
}

export function parseOptionalDate(value: string | undefined, label: string): Date | undefined {
  if (!value || !value.trim()) return undefined;
  const parsed = new Date(value.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new CloudError('INVALID_ARGUMENT', `${label} must be a valid ISO date.`);
  }
  return parsed;
}

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const visible = local.length <= 1 ? local : local.slice(0, 1);
  return `${visible}***@${domain}`;
}

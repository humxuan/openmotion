import { createHmac, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { PAT_SCOPES, type AuthContext } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import type { AppConfig } from '../infra/config.ts';

export interface ServiceTokenClaims {
  role: 'service';
  workspaceId: string;
  userId: string;
  projectId?: string;
  runId?: string;
  iat: number;
  exp: number;
}

export interface CreateServiceTokenInput {
  workspaceId: string;
  userId: string;
  projectId?: string;
  runId?: string;
  ttlSec?: number;
  now?: () => Date;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signSegment(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

/** Create an HS256 JWT service token scoped to one workspace (and optional project/run). */
export function createServiceToken(secret: string, input: CreateServiceTokenInput): string {
  if (!secret || secret.length < 16) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'SERVICE_TOKEN_SECRET is not configured', { status: 503 });
  }
  const nowMs = (input.now?.() ?? new Date()).getTime();
  const ttlSec = Math.max(1, Math.min(input.ttlSec ?? 300, 3600));
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload: ServiceTokenClaims = {
    role: 'service',
    workspaceId: input.workspaceId,
    userId: input.userId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + ttlSec,
  };
  const body = base64url(JSON.stringify(payload));
  const signature = signSegment(secret, `${header}.${body}`);
  return `${header}.${body}.${signature}`;
}

/** Verify a service JWT. Returns null for malformed, wrong-signature or expired tokens. */
export function verifyServiceToken(
  token: string,
  secret: string,
  options: { now?: () => Date } = {},
): ServiceTokenClaims | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  const expected = signSegment(secret, `${header}.${body}`);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let headerObj: { alg?: string; typ?: string };
  let payload: Partial<ServiceTokenClaims>;
  try {
    headerObj = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as { alg?: string; typ?: string };
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<ServiceTokenClaims>;
  } catch {
    return null;
  }
  if (headerObj.alg !== 'HS256' || headerObj.typ !== 'JWT') return null;
  if (payload.role !== 'service' || typeof payload.workspaceId !== 'string' || typeof payload.userId !== 'string') {
    return null;
  }
  const nowSec = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.iat !== 'number') return null;
  return {
    role: 'service',
    workspaceId: payload.workspaceId,
    userId: payload.userId,
    ...(typeof payload.projectId === 'string' ? { projectId: payload.projectId } : {}),
    ...(typeof payload.runId === 'string' ? { runId: payload.runId } : {}),
    iat: payload.iat,
    exp: payload.exp,
  };
}

export function serviceAuthContext(
  claims: ServiceTokenClaims,
  config: Pick<AppConfig, 'AUTH_MODE'>,
): AuthContext {
  return {
    workspaceId: claims.workspaceId,
    userId: claims.userId,
    role: 'admin',
    scopes: [...PAT_SCOPES],
    authMode: config.AUTH_MODE,
    authMethod: 'pat',
    entry: 'api',
    effectiveWriteAccess: 'writable',
  };
}

export function extractServiceBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** Hono middleware that authenticates `Authorization: Bearer <SERVICE_TOKEN>` as a service identity. */
export function requireService(options: {
  secret?: string;
  config: Pick<AppConfig, 'AUTH_MODE'>;
  now?: () => Date;
}): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const fail = (status: 401 | 503, code: string, message: string) => c.json({ code, error: message }, status);
    if (!options.secret || options.secret.length < 16) {
      return fail(503, 'SERVICE_UNAVAILABLE', 'Service authentication is not configured');
    }
    const token = extractServiceBearer(c.req.header('authorization'));
    if (!token) {
      return fail(401, 'UNAUTHORIZED', 'A service Bearer token is required');
    }
    const claims = verifyServiceToken(token, options.secret, options.now ? { now: options.now } : {});
    if (!claims) {
      return fail(401, 'UNAUTHORIZED', 'Invalid or expired service token');
    }
    c.set('auth', serviceAuthContext(claims, options.config));
    await next();
  };
}

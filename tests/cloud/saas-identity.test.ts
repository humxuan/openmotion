import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { DESKTOP_HANDOFF_START_PATH } from '../../shared/desktop-auth-handoff.ts';
import { parseConfig, type AppConfig } from '../../src/infra/config.ts';
import {
  InMemoryAuthCache,
  InMemoryAuthStore,
  OidcService,
  SESSION_COOKIE_NAME,
  createAuthRoutes,
  oidcConfigFromAppConfig,
  type AuthEnv,
} from '../../src/auth/index.ts';

function makeOidcConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return parseConfig({
    NODE_ENV: 'test',
    WORKER_ROLE: 'api',
    APP_PUBLIC_ORIGIN: 'https://motion.example.test',
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: 'https://idp.example.test',
    OIDC_CLIENT_ID: 'openmotion-cloud-client',
    OIDC_CLIENT_SECRET: 'ephemeral-test-client-secret',
    SESSION_SECRET: '0'.repeat(32),
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    ...overrides,
  });
}

async function createEphemeralOidcFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'saas-identity-kid';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  const signJwt = (claims: Record<string, unknown>) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'saas-identity-kid' })
      .setIssuedAt()
      .setIssuer('https://idp.example.test')
      .setAudience('openmotion-cloud-client')
      .setExpirationTime('1h')
      .sign(privateKey);
  return { jwks, signJwt };
}

function cookieValue(setCookieHeaders: string[], name: string): string | null {
  for (const header of setCookieHeaders) {
    const match = new RegExp(`^${name}=([^;]+)`).exec(header.trim());
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

describe('Self-hosted OIDC login without AMR identity', () => {
  for (const [label, overrides] of [
    ['AMR_ENABLED unset (default off)', {}],
    ['AMR_ENABLED=false', { AMR_ENABLED: 'false' }],
  ] as const) {
    it(`completes login, session and /auth/me with ${label} and hides AMR-only routes`, async () => {
      const config = makeOidcConfig(overrides);
      assert.equal(config.AMR_ENABLED, false);
      const store = new InMemoryAuthStore();
      const cache = new InMemoryAuthCache();
      const { jwks, signJwt } = await createEphemeralOidcFixture();

      let nonce = '';
      const oidc = new OidcService(
        {
          ...oidcConfigFromAppConfig(config),
          discovery: {
            issuer: 'https://idp.example.test',
            authorization_endpoint: 'https://idp.example.test/authorize',
            token_endpoint: 'https://idp.example.test/token',
            jwks_uri: 'https://idp.example.test/jwks.json',
            end_session_endpoint: 'https://idp.example.test/logout',
          },
          jwks,
          fetcher: async () => {
            const idToken = await signJwt({
              sub: 'self-hosted-user-1',
              email: 'bob@example.test',
              name: 'Bob Selfhost',
              nonce,
            });
            return new Response(JSON.stringify({ id_token: idToken, access_token: 'ext_at' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
        },
        cache,
      );

      const app = new Hono<AuthEnv>();
      app.route('/', createAuthRoutes({ config, store, cache, oidc }));

      // Step 1: /auth/login redirects to the configured IdP with state + PKCE.
      const loginRes = await app.request('/auth/login?returnTo=/explore');
      assert.equal(loginRes.status, 302);
      const location = new URL(loginRes.headers.get('location')!);
      assert.equal(location.origin, 'https://idp.example.test');
      const state = location.searchParams.get('state')!;
      nonce = location.searchParams.get('nonce')!;
      const txCookie = cookieValue(loginRes.headers.getSetCookie(), 'om_oidc_tx');
      assert.ok(txCookie);

      // Step 2: /auth/callback creates a local user + workspace and a browser session cookie.
      const callbackRes = await app.request(
        `/auth/callback?code=code-123&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: `om_oidc_tx=${encodeURIComponent(txCookie)}` } },
      );
      assert.equal(callbackRes.status, 302);
      const sessionToken = cookieValue(callbackRes.headers.getSetCookie(), SESSION_COOKIE_NAME);
      assert.ok(sessionToken);
      const user = await store.findUserByOidcSub('self-hosted-user-1');
      assert.equal(user?.email, 'bob@example.test');

      // Step 3: /auth/me resolves the local session.
      const meRes = await app.request('/auth/me', {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
      });
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as { authMethod: string; user: { email: string } };
      assert.equal(me.authMethod, 'session_cookie');
      assert.equal(me.user.email, 'bob@example.test');

      // AMR-only entry points are not mounted when AMR_ENABLED is off.
      for (const [method, path] of [
        ['POST', '/auth/one-tap/challenge'],
        ['POST', '/auth/one-tap'],
        ['GET', '/auth/upgrade-handoff'],
        ['GET', DESKTOP_HANDOFF_START_PATH],
      ] as const) {
        const res = await app.request(path, { method });
        assert.equal(res.status, 404, `${method} ${path} must be disabled`);
      }
    });
  }
});

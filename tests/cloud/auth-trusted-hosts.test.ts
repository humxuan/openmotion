import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import {
  InMemoryAuthCache,
  InMemoryAuthStore,
  OidcService,
  OIDC_TX_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  createAuthMiddleware,
  createAuthRoutes,
  generatePkcePair,
  oidcConfigFromAppConfig,
  oidcEndSessionOnLogoutCacheKey,
  type AuthEnv,
} from '../../src/auth/index.ts';
import { createDesktopHandoffRoutes } from '../../src/auth/desktop-handoff.ts';
import { parseConfig } from '../../src/infra/config.ts';

const primary = 'https://motion.example.test';
const alternate = 'https://additional.example.test';
const issuer = 'https://identity.example.test';
const primaryClient = 'primary-client';
const primarySecret = randomBytes(32).toString('hex');
const additionalHost = {
  origin: alternate,
  clientId: 'additional-client',
  clientSecret: randomBytes(32).toString('hex'),
  callbackUrl: `${alternate}/auth/callback`,
  postLogoutRedirectUri: `${alternate}/`,
  cookieDomain: null,
};

function config(overrides: Record<string, string | undefined> = {}) {
  return parseConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://localhost/test',
    REDIS_URL: 'redis://localhost',
    MODEL_GATEWAY_MODE: 'mock',
    AMR_ENABLED: 'true',
    APP_PUBLIC_ORIGIN: primary,
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: primaryClient,
    OIDC_CLIENT_SECRET: primarySecret,
    SESSION_SECRET: randomBytes(32).toString('hex'),
    OIDC_TRUSTED_HOSTS: JSON.stringify([additionalHost]),
    ...overrides,
  });
}

function cookie(response: Response, name: string): string {
  const header = response.headers.getSetCookie().find(value => value.startsWith(`${name}=`));
  assert.ok(header);
  assert.match(header, /; Secure/);
  assert.match(header, /; HttpOnly/);
  assert.doesNotMatch(header, /(?:^|;)\s*Domain=/i);
  return header.split(';', 1)[0]!;
}

test('rejects invalid, ambiguous, or non-host-only trusted host configurations at startup', () => {
  for (const entry of [
    { ...additionalHost, origin: `${alternate}/path` },
    { ...additionalHost, origin: 'http://additional.example.test' },
    { ...additionalHost, callbackUrl: `${primary}/auth/callback` },
    { ...additionalHost, postLogoutRedirectUri: `${primary}/` },
    { ...additionalHost, cookieDomain: '.example.test' },
    { ...additionalHost, clientSecret: '   ' },
    { ...additionalHost, postLogoutRedirectUri: `${alternate}/one/../` },
    { ...additionalHost, origin: primary, callbackUrl: `${primary}/auth/callback`, postLogoutRedirectUri: `${primary}/` },
  ]) {
    assert.throws(() => config({ OIDC_TRUSTED_HOSTS: JSON.stringify([entry]) }), /OIDC_TRUSTED_HOSTS/);
  }
  assert.throws(() => config({ OIDC_TRUSTED_HOSTS: 'invalid json' }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({ OIDC_TRUSTED_HOSTS: JSON.stringify([additionalHost, additionalHost]) }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({ PREVIEW_PUBLIC_ORIGIN: alternate }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({ GAME_PLAY_PUBLIC_ORIGIN: alternate }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({ APP_REDIRECT_FROM_HOSTS: new URL(alternate).host }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({ GAME_PLAY_PUBLIC_ORIGIN: 'https://games.additional.example.test' }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({ AUTH_MODE: 'dev' }), /OIDC_TRUSTED_HOSTS/);
  assert.throws(() => config({
    OIDC_TRUSTED_HOSTS: JSON.stringify([{ ...additionalHost, cookieDomain: additionalHost.clientSecret }]),
  }), (error: unknown) => error instanceof Error &&
    error.message.includes('OIDC_TRUSTED_HOSTS') && !error.message.includes(additionalHost.clientSecret));
});

test('an additional public OIDC client does not inherit the canonical client secret', () => {
  const cfg = config({ OIDC_TRUSTED_HOSTS: JSON.stringify([{ ...additionalHost, clientSecret: undefined }]) });
  const oidc = oidcConfigFromAppConfig(cfg, cfg.OIDC_TRUSTED_HOSTS![0]);
  assert.equal(oidc.clientSecret, undefined);
  assert.equal(oidc.clientId, additionalHost.clientId);
});

test('uses explicit client and callback per trusted host, while preserving the canonical session and logout behavior', async (t) => {
  const cfg = config();
  const cache = new InMemoryAuthCache();
  const store = new InMemoryAuthStore();
  const nonces = new Map<string, string>();
  const logoutRequests: URL[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        end_session_endpoint: `${issuer}/logout`,
        id_token_signing_alg_values_supported: ['HS256'],
      });
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(String(init?.body));
      const client = form.get('client_id')!;
      const isPrimary = client === primaryClient;
      assert.equal(client, isPrimary ? primaryClient : additionalHost.clientId);
      assert.equal(form.get('redirect_uri'), isPrimary ? `${primary}/auth/callback` : additionalHost.callbackUrl);
      const secret = isPrimary ? primarySecret : additionalHost.clientSecret;
      assert.ok(form.get('client_secret') === secret);
      const idToken = await new SignJWT({ sub: 'shared-user', nonce: nonces.get(client) })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuer(issuer)
        .setAudience(client)
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(secret));
      return Response.json({ id_token: idToken });
    }
    if (url.pathname === '/logout') {
      logoutRequests.push(url);
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected fixture request');
  };
  t.mock.method(globalThis, 'fetch', fetcher);
  const oidc = new OidcService(oidcConfigFromAppConfig(cfg), cache);
  const app = new Hono<AuthEnv>();
  const deps = { config: cfg, cache, store, oidc };
  app.route('/', createAuthRoutes(deps));
  app.post('/protected', createAuthMiddleware(deps), c => c.json({ ok: true }));

  async function signIn(origin: string, client: string) {
    // Model the internal HTTP request received after external HTTPS termination.
    const login = await app.request('http://motion-api.internal/auth/login?returnTo=/assets', {
      headers: { Host: `${new URL(origin).host}:443` },
    });
    assert.equal(login.status, 302);
    const authorization = new URL(login.headers.get('location')!);
    assert.equal(authorization.searchParams.get('client_id'), client);
    assert.equal(authorization.searchParams.get('redirect_uri'), `${origin}/auth/callback`);
    nonces.set(client, authorization.searchParams.get('nonce')!);
    const callback = await app.request(`http://motion-api.internal/auth/callback?code=fixture&state=${authorization.searchParams.get('state')}`, {
      headers: { Host: new URL(origin).host, Cookie: cookie(login, OIDC_TX_COOKIE_NAME) },
    });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/assets');
    const session = cookie(callback, SESSION_COOKIE_NAME);
    const me = await app.request(`${origin}/auth/me`, { headers: { Cookie: session } });
    assert.equal(me.status, 200);
    return { session, user: (await me.json()).user.id };
  }

  const pending = await app.request(`${alternate}/auth/login?returnTo=/assets`);
  const pendingState = new URL(pending.headers.get('location')!).searchParams.get('state')!;
  const pendingCookie = cookie(pending, OIDC_TX_COOKIE_NAME);
  const wrongHostCallback = await app.request(`${primary}/auth/callback?code=fixture&state=${pendingState}`, {
    headers: { Cookie: pendingCookie },
  });
  assert.equal(wrongHostCallback.status, 401);
  assert.equal(wrongHostCallback.headers.getSetCookie().some(value => value.startsWith(`${SESSION_COOKIE_NAME}=`)), false);
  const cancel = await app.request(`${alternate}/auth/callback?error=access_denied&state=${pendingState}`, {
    headers: { Cookie: pendingCookie },
  });
  assert.equal(cancel.status, 302);
  assert.match(cancel.headers.get('location')!, /^\/assets(?:\?|$)/);

  const old = await signIn(primary, primaryClient);
  const next = await signIn(alternate, additionalHost.clientId);
  assert.equal(old.user, next.user, 'both clients use the same identity store');
  assert.notEqual(old.session, next.session, 'each host issues its own session');
  const post = (origin: string, path: string, session: string, browserOrigin = origin) =>
    app.request(`${origin}${path}`, { method: 'POST', headers: { Cookie: session, Origin: browserOrigin } });
  assert.equal((await post(alternate, '/protected', next.session)).status, 200);
  assert.equal((await post(alternate, '/protected', next.session, primary)).status, 403);
  assert.equal((await post(alternate, '/auth/logout', next.session, primary)).status, 403);
  // Hosted sign-out never ends the upstream session.
  const logout = await post(alternate, '/auth/logout', next.session);
  assert.equal(logout.status, 200);
  assert.match(cookie(logout, SESSION_COOKIE_NAME), /^om_session=$/);
  assert.equal(logoutRequests.length, 0);
  assert.equal((await app.request(`${alternate}/auth/me`, { headers: { Cookie: next.session } })).status, 401);
  assert.equal((await app.request(`${primary}/auth/me`, { headers: { Cookie: old.session } })).status, 200);

  // Desktop-marked sessions use the corresponding client, without changing legacy logout parameters.
  const browser = await signIn(alternate, additionalHost.clientId);
  const { codeChallenge, codeVerifier } = generatePkcePair();
  const redirectUri = 'http://127.0.0.1:45123/callback';
  const params = new URLSearchParams({
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    redirect_uri: redirectUri,
    state: 'fixture-state',
  });
  const handoff = await app.request(`${alternate}/auth/desktop/start?${params}`, {
    headers: { Cookie: browser.session },
  });
  assert.equal(handoff.status, 302);
  const code = new URL(handoff.headers.get('location')!).searchParams.get('code');
  assert.ok(code);
  const exchange = await app.request(`${alternate}/auth/desktop/exchange`, {
    method: 'POST',
    headers: { Origin: alternate, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier, redirectUri }),
  });
  assert.equal(exchange.status, 200);
  assert.equal((await post(alternate, '/auth/logout', cookie(exchange, SESSION_COOKIE_NAME))).status, 200);
  assert.equal(logoutRequests[0]?.searchParams.get('client_id'), additionalHost.clientId);
  assert.equal(logoutRequests[0]?.searchParams.get('post_logout_redirect_uri'), additionalHost.postLogoutRedirectUri);
  await cache.set(oidcEndSessionOnLogoutCacheKey(old.session.split('=', 2)[1]!), '1', 60);
  assert.equal((await post(primary, '/auth/logout', old.session)).status, 200);
  assert.equal(logoutRequests[1]?.searchParams.get('client_id'), primaryClient);
  assert.equal(logoutRequests[1]?.searchParams.has('post_logout_redirect_uri'), false);

  const unknown = 'https://unlisted.example.test';
  for (const origin of [unknown, alternate]) {
    for (const method of ['GET', 'POST']) {
      assert.equal((await app.request(`${origin}/oauth/authorize`, { method })).status, 403);
    }
  }
  assert.equal((await post(unknown, '/protected', browser.session)).status, 403);
  for (const [method, path] of [
    ['GET', '/auth/login'],
    ['GET', '/auth/callback'],
    ['GET', '/auth/me'],
    ['GET', '/auth/silent-complete'],
    ['GET', '/auth/desktop/start'],
    ['GET', '/auth/upgrade-handoff'],
    ['POST', '/auth/logout'],
    ['POST', '/auth/one-tap/challenge'],
    ['POST', '/auth/one-tap'],
    ['POST', '/auth/desktop/exchange'],
  ] as const) {
    const response = await app.request(unknown + path, { method });
    assert.equal(response.status, 403, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
    assert.equal(response.headers.has('set-cookie'), false);
  }
});

test('standalone desktop handoff rejects untrusted hosts without caching', async () => {
  const app = createDesktopHandoffRoutes({ config: config(), store: new InMemoryAuthStore() });
  for (const [method, path] of [
    ['GET', '/auth/desktop/start'],
    ['POST', '/auth/desktop/exchange'],
  ] as const) {
    const response = await app.request('https://unlisted.example.test' + path, { method });
    assert.equal(response.status, 403, path);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
  }
});

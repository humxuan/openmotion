import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { parseConfig } from '../../src/infra/config.ts';
import { createModelRoutes } from '../../src/routes/models.ts';
import { InMemoryAuthStore, createBrowserSession, SESSION_COOKIE_NAME, createAuthMiddleware } from '../../src/auth/index.ts';
import { createPlatformModelGateway } from '../../src/services/model-gateway.ts';
import { OwnModelGateway } from '../../src/services/own-model-gateway.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';

function ownConfig(overrides: Record<string, string | undefined> = {}) {
  return parseConfig({
    NODE_ENV: 'development',
    WORKER_ROLE: 'api',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'own',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    ...overrides,
  });
}

test('MODEL_GATEWAY_MODE defaults to own and the factory returns OwnModelGateway', async () => {
  const config = parseConfig({
    NODE_ENV: 'development',
    WORKER_ROLE: 'api',
    AUTH_MODE: 'dev',
    PROVIDER_MOCK_ENABLED: 'true',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  assert.equal(config.MODEL_GATEWAY_MODE, 'own');
  const gateway = createPlatformModelGateway(config);
  assert.ok(gateway instanceof OwnModelGateway);
  assert.equal(gateway.providerId, 'own');
  assert.equal(gateway.mode, 'own');

  const models = await gateway.listMediaModels({ workspaceId: 'ws-own' });
  assert.ok(models.some(model => model.modality === 'image'));
  assert.ok(models.some(model => model.modality === 'video'));

  const billing = await gateway.getBillingSummary!({ workspaceId: 'ws-own' });
  assert.equal(billing.plan, 'self-hosted');
  assert.equal(billing.mediaEntitlement, 'included');

  const submitted = await gateway.submitTask(
    { workspaceId: 'ws-own', idempotencyKey: 'own-image-1' },
    {
      jobId: 'job-own-image-1',
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'mock-image-1',
      prompt: 'self-hosted image',
      parameters: {},
      inputs: [],
    },
  );
  const result = await gateway.pollTask(
    { workspaceId: 'ws-own' },
    { modality: 'image', remoteTaskId: submitted.remoteTaskId },
  );
  assert.equal(result.status, 'succeeded');
  assert.equal(result.outputs?.[0]?.mimeType, 'image/png');
  assert.ok((result.outputs?.[0]?.inlineBytes?.byteLength ?? 0) > 0);
});

test('legacy opendesign gateway requires OPENDESIGN_LEGACY_ENABLED', () => {
  assert.throws(
    () => createPlatformModelGateway(ownConfig({ MODEL_GATEWAY_MODE: 'opendesign', OPENDESIGN_S2S_API_KEY: 'legacy-key' })),
    /OPENDESIGN_LEGACY_ENABLED/,
  );
});

test('/models/status reports the local self-hosted state aligned with own-mode models', async () => {
  const config = ownConfig({ SITE_NAME: 'Acme Motion' });
  const gateway = new OwnModelGateway();
  const authStore = new InMemoryAuthStore();
  const ws = authStore.seedWorkspace({ role: 'owner', name: 'Self-hosted Studio' });
  const session = await createBrowserSession(authStore, { userId: ws.user.id, workspaceId: ws.workspace.id });

  const app = new Hono<AuthEnv>();
  app.use('/motion-api/*', createAuthMiddleware({ config, store: authStore }));
  app.route('/motion-api/models', createModelRoutes({ gateway, authStore, siteName: config.SITE_NAME }));

  const modelsRes = await app.request('/motion-api/models', {
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
  });
  assert.equal(modelsRes.status, 200);
  const modelsBody = (await modelsRes.json()) as { provider: string; mode: string; models: Array<{ provider: string }> };
  assert.equal(modelsBody.provider, 'own');
  assert.equal(modelsBody.mode, 'own');
  const modelProviders = new Set(modelsBody.models.map(model => model.provider));

  const statusRes = await app.request('/motion-api/models/status', {
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as {
    providers: Array<{ id: string; label: string; available: boolean; reason: string; plan?: string; mediaEntitlement?: string }>;
  };
  assert.equal(statusBody.providers.length, 1);
  const [provider] = statusBody.providers;
  assert.equal(provider.label, 'Acme Motion');
  assert.equal(provider.available, true);
  assert.equal(provider.reason, 'Self-hosted model gateway');
  assert.equal(provider.plan, 'self-hosted');
  assert.equal(provider.mediaEntitlement, 'included');
  // Status provider id must match the model providers served by the gateway so Studio gating works.
  assert.deepEqual([...modelProviders], [provider.id]);

  const referenceRes = await app.request('/motion-api/models/providers/own/reference', {
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
  });
  assert.equal(referenceRes.status, 200);
  assert.equal(((await referenceRes.json()) as { provider: string }).provider, 'own');

  const unknownRef = await app.request('/motion-api/models/providers/unknown/reference', {
    headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
  });
  assert.equal(unknownRef.status, 404);
});

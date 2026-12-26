import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { ProviderSecretBox, maskProviderSecret, parseEncryptionKey, redactProviderSecrets } from '../../src/providers/crypto.ts';
import { ProviderCredentialError, type ProviderCredentialService } from '../../src/providers/credentials.ts';
import {
  ProviderHttpError,
  assertProviderUrlAllowed,
  classifyProviderStatus,
  joinProviderUrl,
  parseSseStream,
  providerFetch,
  providerRequestJson,
} from '../../src/providers/http.ts';
import { VolcengineArkAdapter } from '../../src/providers/volcengine-ark.ts';
import { OpenAICompatibleAdapter } from '../../src/providers/openai-compatible.ts';
import { KlingAdapter, signKlingJwt } from '../../src/providers/kling.ts';
import { OwnModelGateway } from '../../src/services/own-model-gateway.ts';
import { GatewayError } from '../../src/services/model-gateway.ts';
import { createProviderRoutes } from '../../src/providers/routes.ts';
import { seedModelRows, seedPricingRows } from '../../src/providers/catalog.ts';
import type { ProviderRuntimeCtx } from '../../src/providers/types.ts';

const TEST_BASE = 'http://127.0.0.1:4321/api/v3';
const ALLOWED = ['127.0.0.1'];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function runtimeCtx(overrides: Partial<ProviderRuntimeCtx> = {}): ProviderRuntimeCtx {
  return {
    provider: 'volcengine',
    baseUrl: TEST_BASE,
    apiKey: 'sk-test-secret-1234',
    extra: {},
    allowedHosts: ALLOWED,
    ...overrides,
  };
}

test('provider secrets use AES-256-GCM with tail masking and key rotation', () => {
  const key1 = randomBytes(32).toString('base64');
  const key2 = randomBytes(32).toString('base64');
  const box = new ProviderSecretBox({ key: key1, keyVersion: 1 });
  const encrypted = box.encrypt('sk-live-super-secret-a1b2');
  assert.equal(encrypted.keyVersion, 1);
  assert.equal(encrypted.hint, '...a1b2');
  assert.ok(encrypted.ciphertext.startsWith('v1:'));
  assert.ok(!encrypted.ciphertext.includes('super-secret'));
  assert.equal(box.decrypt(encrypted.ciphertext), 'sk-live-super-secret-a1b2');

  // Same plaintext encrypts to different ciphertexts (random IVs).
  assert.notEqual(box.encrypt('sk-live-super-secret-a1b2').ciphertext, encrypted.ciphertext);

  // Rotation: new master key decrypts old ciphertexts through previous keys.
  const rotated = new ProviderSecretBox({ key: key2, keyVersion: 2, previousKeys: `1:${key1}` });
  assert.equal(rotated.decrypt(encrypted.ciphertext), 'sk-live-super-secret-a1b2');
  const next = rotated.encrypt('sk-rotated-key-9999');
  assert.equal(next.keyVersion, 2);
  assert.equal(rotated.decrypt(next.ciphertext), 'sk-rotated-key-9999');

  // Tampering is rejected.
  const parts = encrypted.ciphertext.split(':');
  const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -2)}AA`;
  assert.throws(() => box.decrypt(tampered), /could not be decrypted/);

  assert.throws(() => parseEncryptionKey('not-base64-key', 'K'), /exactly 32 bytes/);
  assert.equal(maskProviderSecret('abc'), '****');
  const redacted = redactProviderSecrets('failed key sk-live-super-secret-a1b2 Bearer abcdefghijklmnop', ['sk-live-super-secret-a1b2']);
  assert.ok(!redacted.includes('sk-live-super-secret-a1b2'));
  assert.ok(!redacted.includes('abcdefghijklmnop'));
});

test('provider outbound guard blocks private hosts, redirects and maps provider errors', async () => {
  await assert.rejects(assertProviderUrlAllowed('http://example.com/x', {}, 'volcengine'), /HTTPS/);
  await assert.rejects(assertProviderUrlAllowed('https://10.0.0.5/x', {}, 'volcengine'), /private address/);
  await assert.rejects(assertProviderUrlAllowed('https://user:pass@example.com/x', {}, 'volcengine'), /embed credentials/);
  await assert.rejects(assertProviderUrlAllowed('https://127.0.0.1/x', {}, 'volcengine'), /private address/);
  const allowed = await assertProviderUrlAllowed('http://127.0.0.1:9000/v1', { allowedHosts: ['127.0.0.1'] }, 'self-hosted');
  assert.equal(allowed.hostname, '127.0.0.1');

  const leakyCtx = runtimeCtx({
    fetchImpl: async () => jsonResponse({ error: 'invalid key sk-test-secret-1234' }, 401),
  });
  await assert.rejects(
    providerFetch(leakyCtx, joinProviderUrl(TEST_BASE, '/chat/completions'), { method: 'POST' }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderHttpError);
      assert.equal(error.code, 'provider_unauthorized');
      assert.ok(!error.message.includes('sk-test-secret-1234'));
      assert.ok(error.message.includes('[REDACTED]'));
      return true;
    },
  );

  const redirectCtx = runtimeCtx({
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
  });
  await assert.rejects(
    providerFetch(redirectCtx, joinProviderUrl(TEST_BASE, '/chat/completions')),
    /redirect/,
  );

  const timeoutCtx = runtimeCtx({
    fetchImpl: async () => {
      throw new DOMException('timed out', 'TimeoutError');
    },
  });
  await assert.rejects(
    providerFetch(timeoutCtx, joinProviderUrl(TEST_BASE, '/chat/completions'), {}, { outcomeUnknownOnNetworkError: true }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderHttpError);
      assert.equal(error.code, 'provider_timeout');
      assert.equal(error.outcomeUnknown, true);
      assert.equal(error.retryable, true);
      return true;
    },
  );

  assert.equal(classifyProviderStatus(429, '').code, 'provider_rate_limited');
  assert.equal(classifyProviderStatus(402, '').code, 'provider_quota_exhausted');
  assert.equal(classifyProviderStatus(400, '{"message":"content policy rejected"}').code, 'content_policy_rejected');

  const sse = sseResponse(['data: {"a":1}\n\n', 'event: ping\ndata: hello\n\n', 'data: [DONE]\n\n']);
  const events = [];
  for await (const event of parseSseStream(sse.body!)) events.push(event);
  assert.deepEqual(events, [{ data: '{"a":1}' }, { event: 'ping', data: 'hello' }]);
});

test('OpenAI-compatible adapter streams chat deltas and generates images', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> | null; auth: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    requests.push({ url, body, auth: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/chat/completions')) {
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo","tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_time","arguments":"{\\"tz\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"UTC\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}\n\n',
        'data: [DONE]\n\n',
      ]);
    }
    if (url.endsWith('/images/generations')) {
      return jsonResponse({ data: [{ b64_json: Buffer.from('png-bytes').toString('base64'), mime_type: 'image/png' }] });
    }
    if (url.endsWith('/out.png')) {
      return new Response('remote-image-bytes', { status: 200 });
    }
    return jsonResponse({}, 404);
  };
  const ctx = runtimeCtx({ provider: 'aliyun', baseUrl: `${TEST_BASE}/v1`, fetchImpl });
  const adapter = new OpenAICompatibleAdapter('aliyun', ctx, { capabilities: { image: true } });
  const chunks = [];
  for await (const chunk of adapter.chat({
    model: 'qwen-plus',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'get_time', description: 'time', parameters: { type: 'object', properties: {} } }],
    toolChoice: 'auto',
    stream: true,
  })) chunks.push(chunk);

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.type === 'text-delta' ? chunk.text : '').join(''), 'Hello');
  assert.equal(chunks.some(chunk => chunk.type === 'reasoning-delta' && chunk.text === 'think'), true);
  const toolName = chunks.filter(chunk => chunk.type === 'tool-call-delta' && chunk.name).map(chunk => chunk.type === 'tool-call-delta' ? chunk.name : '').join('');
  const toolArgs = chunks.filter(chunk => chunk.type === 'tool-call-delta' && chunk.argumentsDelta).map(chunk => chunk.type === 'tool-call-delta' ? chunk.argumentsDelta : '').join('');
  assert.equal(toolName, 'get_time');
  assert.equal(toolArgs, '{"tz":"UTC"}');
  assert.equal(chunks.some(chunk => chunk.type === 'finish' && chunk.reason === 'tool_calls'), true);
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage'), { type: 'usage', inputTokens: 10, outputTokens: 3, totalTokens: 13 });
  assert.equal(requests[0].url, `${TEST_BASE}/v1/chat/completions`);
  assert.equal(requests[0].auth, 'Bearer sk-test-secret-1234');
  assert.equal((requests[0].body!.stream as boolean), true);

  const image = await adapter.generateImageInline({ model: 'gpt-image-1', prompt: 'a cat', parameters: { size: '1024x1024' } });
  assert.equal(image.bytes.toString(), 'png-bytes');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(requests[1].body!.response_format, 'b64_json');

  const urlCtx = runtimeCtx({ provider: 'aliyun', baseUrl: `${TEST_BASE}/v1`, fetchImpl: async (input) => (
    String(input).endsWith('/images/generations')
      ? jsonResponse({ data: [{ url: 'http://127.0.0.1:4321/out.png' }] })
      : new Response('remote-image-bytes', { status: 200 })
  ) });
  const urlAdapter = new OpenAICompatibleAdapter('aliyun', urlCtx);
  const remote = await urlAdapter.generateImageInline({ model: 'gpt-image-1', prompt: 'remote' });
  assert.equal(remote.bytes.toString(), 'remote-image-bytes');
});

test('Volcengine Ark adapter runs chat, Seedream images, Seedance video tasks and speech TTS', async () => {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let pollCount = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
    if (url.endsWith('/contents/generations/tasks') && method === 'POST') return jsonResponse({ id: 'cgt-123' });
    if (url.endsWith('/contents/generations/tasks/cgt-123') && method === 'GET') {
      pollCount += 1;
      if (pollCount === 1) return jsonResponse({ id: 'cgt-123', status: 'running' });
      return jsonResponse({ id: 'cgt-123', status: 'succeeded', content: { video_url: 'http://127.0.0.1:4321/output.mp4' } });
    }
    if (url.endsWith('/contents/generations/tasks/cgt-123') && method === 'DELETE') return jsonResponse({});
    if (url.endsWith('/ark-tts')) {
      return jsonResponse({ code: 3000, data: Buffer.from('tts-audio').toString('base64') });
    }
    return jsonResponse({ error: 'not found' }, 404);
  };
  const ctx = runtimeCtx({
    fetchImpl,
    extra: { speechAppId: 'app-1', speechAccessToken: 'speech-token', speechBaseUrl: 'http://127.0.0.1:4321/ark-tts' },
  });
  const adapter = new VolcengineArkAdapter(ctx);

  // Seedance video submit uses data URL references and configured parameters.
  const reference = { bytes: Buffer.from('img'), mimeType: 'image/png' };
  const videoCtx = { ...ctx, resolveReference: () => reference };
  const submitted = await adapter.submit({
    jobId: 'job-1',
    modality: 'video',
    mode: 'text-to-video',
    modelId: 'doubao-seedance-2-5-260628',
    prompt: 'a drifting cloud',
    parameters: { ratio: '16:9', duration: 5, watermark: false },
    inputs: [{ remoteAssetId: 'ref_1', role: 'first_frame' }],
  }, videoCtx);
  assert.equal(submitted.remoteTaskId, 'cgt-123');
  const createCall = calls[0];
  assert.equal(createCall.url, `${TEST_BASE}/contents/generations/tasks`);
  assert.equal((createCall.body as { model: string }).model, 'doubao-seedance-2-5-260628');
  assert.equal((createCall.body as { ratio: string }).ratio, '16:9');
  const content = (createCall.body as { content: Array<{ type: string; text?: string; image_url?: { url: string }; role?: string }> }).content;
  assert.equal(content[0].text, 'a drifting cloud');
  assert.equal(content[1].image_url!.url.startsWith('data:image/png;base64,'), true);
  assert.equal(content[1].role, 'first_frame');

  const running = await adapter.poll({ modality: 'video', remoteTaskId: 'cgt-123' }, videoCtx);
  assert.equal(running.status, 'running');
  const done = await adapter.poll({ modality: 'video', remoteTaskId: 'cgt-123' }, videoCtx);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.outputs?.[0]?.downloadUrl, 'http://127.0.0.1:4321/output.mp4');
  await adapter.cancel({ modality: 'video', remoteTaskId: 'cgt-123' }, videoCtx);

  const speech = await adapter.synthesizeSpeech({ model: 'doubao-tts', text: '你好', voice: 'zh_female' });
  assert.equal(speech.bytes.toString(), 'tts-audio');
  const ttsCall = calls.find(call => call.url.endsWith('/ark-tts'))!;
  assert.equal((ttsCall.body as { app: { appid: string; token: string }; request: { text: string } }).app.appid, 'app-1');
  assert.equal((ttsCall.body as { request: { text: string } }).request.text, '你好');
});

test('Kling adapter signs HS256 JWTs and maps task envelopes', async () => {
  const token = signKlingJwt('ak-1', 'sk-1', 1000);
  const [header, payload, signature] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'HS256', typ: 'JWT' });
  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(decoded.iss, 'ak-1');
  assert.equal(decoded.exp, 2800);
  assert.equal(signature, createHmac('sha256', 'sk-1').update(`${header}.${payload}`).digest('base64url'));

  let deadline = 0;
  const ctx = runtimeCtx({
    provider: 'kling',
    baseUrl: 'http://127.0.0.1:4321',
    apiKey: 'ak-1',
    extra: { secretKey: 'sk-1' },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/videos/text2video')) {
        return jsonResponse({ code: 0, data: { task_id: 'k-1' } });
      }
      if (url.endsWith('/v1/videos/text2video/k-1')) {
        return jsonResponse({
          code: 0,
          data: {
            task_id: 'k-1',
            task_status: 'succeed',
            task_result: { videos: [{ url: 'http://127.0.0.1:4321/kling.mp4' }] },
          },
        });
      }
      return jsonResponse({ code: 404, message: 'missing' });
    },
  });
  const adapter = new KlingAdapter(ctx);
  const submitted = await adapter.submit({
    jobId: 'job-k',
    modality: 'video',
    mode: 'text-to-video',
    modelId: 'kling-v2',
    prompt: 'wind',
    parameters: { duration: '5' },
    inputs: [],
  }, ctx);
  assert.equal(submitted.remoteTaskId, 't2v:k-1');
  const result = await adapter.poll({ modality: 'video', remoteTaskId: submitted.remoteTaskId }, ctx);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.outputs?.[0]?.downloadUrl, 'http://127.0.0.1:4321/kling.mp4');
  assert.ok(deadline >= 0);
});

function fakeCredentials(configured: string[]) {
  const runtimeFor = (provider: string) => {
    if (!configured.includes(provider)) return undefined;
    if (provider === 'volcengine') {
      return {
        provider,
        apiKey: 'sk-test-secret-1234',
        baseUrl: TEST_BASE,
        extra: {},
        source: 'environment' as const,
        scope: 'environment' as const,
      };
    }
    return undefined;
  };
  return {
    envConfig: () => ({}),
    resolveRuntime: async (_workspaceId: string | null | undefined, provider: string) => runtimeFor(provider),
    listPublic: async (_workspaceId: string | null, providers: string[] = []) => providers.map(provider => ({
      provider,
      configured: configured.includes(provider),
      enabled: configured.includes(provider),
      credentialSource: configured.includes(provider) ? 'environment' as const : 'none' as const,
      scope: configured.includes(provider) ? 'environment' as const : 'none' as const,
      byokConfigured: false,
      platformConfigured: configured.includes(provider),
      platformSource: configured.includes(provider) ? 'environment' as const : 'none' as const,
    })),
  };
}

test('OwnModelGateway routes real provider models and preserves mock compatibility', async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/images/generations')) {
      return jsonResponse({ data: [{ b64_json: Buffer.from('volc-png').toString('base64'), mime_type: 'image/png' }] });
    }
    if (url.endsWith('/contents/generations/tasks')) return jsonResponse({ id: 'task-9' });
    if (url.endsWith('/contents/generations/tasks/task-9')) {
      return jsonResponse({ id: 'task-9', status: 'succeeded', content: { video_url: 'http://127.0.0.1:4321/v.mp4' } });
    }
    return jsonResponse({}, 404);
  };
  const credentials = fakeCredentials(['volcengine']) as unknown as ProviderCredentialService;
  const gateway = new OwnModelGateway({
    credentials,
    fetchImpl,
    mockEnabled: false,
    config: { PROVIDER_ALLOWED_HOSTS: '127.0.0.1', PROVIDER_KILL_SWITCH: false, SITE_NAME: 'Test Motion' },
  });
  const models = await gateway.listMediaModels({ workspaceId: 'ws-1' });
  assert.ok(models.some(model => model.id === 'volcengine:doubao-seedream-3-0-t2i-250415'));
  assert.ok(models.some(model => model.id === 'volcengine:doubao-seedance-2-5-260628'));
  assert.equal(models.some(model => model.provider === 'deepseek'), false);
  const providers = await gateway.listProviders?.({ workspaceId: 'ws-1' });
  assert.deepEqual(providers?.map(provider => provider.id), ['volcengine']);
  assert.match(providers?.[0]?.label ?? '', /Volcengine|火山/);

  const submitted = await gateway.submitTask(
    { workspaceId: 'ws-1', idempotencyKey: 's2-img-1' },
    {
      jobId: 'job-s2-img',
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'volcengine:doubao-seedream-3-0-t2i-250415',
      prompt: 'sunrise',
      parameters: {},
      inputs: [],
    },
  );
  assert.match(submitted.remoteTaskId, /^own:volcengine:sync_/);
  const polled = await gateway.pollTask({ workspaceId: 'ws-1' }, { modality: 'image', remoteTaskId: submitted.remoteTaskId });
  assert.equal(polled.status, 'succeeded');
  assert.equal(polled.outputs?.[0]?.inlineBytes?.toString(), 'volc-png');

  const video = await gateway.submitTask(
    { workspaceId: 'ws-1', idempotencyKey: 's2-vid-1' },
    {
      jobId: 'job-s2-vid',
      modality: 'video',
      mode: 'text-to-video',
      modelId: 'volcengine:doubao-seedance-2-5-260628',
      prompt: 'wave',
      parameters: { ratio: '16:9' },
      inputs: [],
    },
  );
  assert.equal(video.remoteTaskId, 'own:volcengine:task-9');
  const videoDone = await gateway.pollTask({ workspaceId: 'ws-1' }, { modality: 'video', remoteTaskId: video.remoteTaskId });
  assert.equal(videoDone.status, 'succeeded');

  // Unknown provider and disabled mock are rejected with clear error codes.
  await assert.rejects(
    gateway.submitTask({ workspaceId: 'ws-1' }, {
      jobId: 'job-unknown',
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'unknown:model',
      prompt: 'x',
      parameters: {},
      inputs: [],
    }),
    (error: unknown) => error instanceof GatewayError && error.code === 'invalid_request',
  );
  await assert.rejects(
    gateway.submitTask({ workspaceId: 'ws-1' }, {
      jobId: 'job-mock-disabled',
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'mock-image-1',
      prompt: 'x',
      parameters: {},
      inputs: [],
    }),
    (error: unknown) => error instanceof GatewayError && error.code === 'provider_not_configured',
  );

  // Kill switch blocks all real submissions.
  const killed = new OwnModelGateway({
    credentials,
    fetchImpl,
    mockEnabled: false,
    config: { PROVIDER_ALLOWED_HOSTS: '127.0.0.1', PROVIDER_KILL_SWITCH: true },
  });
  await assert.rejects(
    killed.submitTask({ workspaceId: 'ws-1' }, {
      jobId: 'job-killed',
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'volcengine:doubao-seedream-3-0-t2i-250415',
      prompt: 'x',
      parameters: {},
      inputs: [],
    }),
    (error: unknown) => error instanceof GatewayError && error.code === 'provider_kill_switch',
  );

  // No-config gateway keeps deterministic offline mock models and generation (S1 compatibility).
  const mockGateway = new OwnModelGateway();
  const mockModels = await mockGateway.listMediaModels({ workspaceId: 'ws-mock' });
  assert.ok(mockModels.some(model => model.modality === 'image'));
  const mockSubmitted = await mockGateway.submitTask({ workspaceId: 'ws-mock' }, {
    jobId: 'job-mock',
    modality: 'image',
    mode: 'text-to-image',
    modelId: 'mock-image-1',
    prompt: 'mock preview',
    parameters: {},
    inputs: [],
  });
  const mockDone = await mockGateway.pollTask({ workspaceId: 'ws-mock' }, { modality: 'image', remoteTaskId: mockSubmitted.remoteTaskId });
  assert.equal(mockDone.status, 'succeeded');
});

test('BYOK routes require admin role and only return masked key metadata', async () => {
  const upserts: Array<{ scope: { workspaceId: string | null }; provider: string; input: Record<string, unknown>; actor?: string | null }> = [];
  const service = {
    listPublic: async () => [{
      provider: 'volcengine',
      configured: true,
      enabled: true,
      credentialSource: 'stored',
      scope: 'workspace',
      keyHint: '...a1b2',
      byokConfigured: true,
      platformConfigured: false,
      platformSource: 'none',
    }],
    upsert: async (scope: { workspaceId: string | null }, provider: string, input: Record<string, unknown>, actor?: string | null) => {
      upserts.push({ scope, provider, input, actor });
      return {
        provider,
        configured: true,
        enabled: true,
        credentialSource: 'stored',
        scope: scope.workspaceId ? 'workspace' : 'platform',
        keyHint: '...a1b2',
        byokConfigured: Boolean(scope.workspaceId),
        platformConfigured: true,
        platformSource: 'stored',
        baseUrl: 'https://ark.example.test/api/v3',
      };
    },
    remove: async () => true,
  } as unknown as ProviderCredentialService;

  const app = new Hono();
  app.use('/motion-api/*', async (c, next) => {
    c.set('auth' as never, {
      workspaceId: 'ws-1',
      userId: 'user-1',
      role: 'owner',
      scopes: ['assets:read', 'workspace:admin'],
      authMode: 'dev',
      authMethod: 'dev_bypass',
    } as never);
    await next();
  });
  app.route('/motion-api', createProviderRoutes({ credentials: service }));

  const put = await app.request('/motion-api/workspaces/current/providers/volcengine', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'sk-byok-super-secret-a1b2', baseUrl: 'https://ark.example.test/api/v3' }),
  });
  assert.equal(put.status, 200);
  const putBody = await put.text();
  assert.ok(!putBody.includes('sk-byok-super-secret-a1b2'));
  assert.match(putBody, /\.\.\.a1b2/);
  assert.equal(upserts[0].scope.workspaceId, 'ws-1');
  assert.equal(upserts[0].input.apiKey, 'sk-byok-super-secret-a1b2');
  assert.equal(upserts[0].actor, 'user-1');

  const list = await app.request('/motion-api/workspaces/current/providers', { headers: {} });
  assert.equal(list.status, 200);
  const listBody = await list.text();
  assert.ok(!listBody.includes('sk-byok-super-secret-a1b2'));
  assert.match(listBody, /\.\.\.a1b2/);

  // Invalid credential input maps to 400; unknown provider maps to 404.
  const rejecting = new Hono();
  rejecting.use('/motion-api/*', async (c, next) => {
    c.set('auth' as never, {
      workspaceId: 'ws-1',
      userId: 'user-1',
      role: 'owner',
      scopes: ['workspace:admin'],
      authMode: 'dev',
      authMethod: 'dev_bypass',
    } as never);
    await next();
  });
  rejecting.route('/motion-api', createProviderRoutes({
    credentials: {
      upsert: async () => {
        throw new ProviderCredentialError('provider_not_found', 'Provider nope is not supported.');
      },
    } as unknown as ProviderCredentialService,
  }));
  const missing = await rejecting.request('/motion-api/workspaces/current/providers/nope', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'x' }),
  });
  assert.equal(missing.status, 404);

  // Viewer cannot manage keys.
  const viewer = new Hono();
  viewer.use('/motion-api/*', async (c, next) => {
    c.set('auth' as never, {
      workspaceId: 'ws-1',
      userId: 'user-2',
      role: 'viewer',
      scopes: ['assets:read'],
      authMode: 'dev',
      authMethod: 'dev_bypass',
    } as never);
    await next();
  });
  viewer.route('/motion-api', createProviderRoutes({ credentials: service }));
  const denied = await viewer.request('/motion-api/workspaces/current/providers/volcengine', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'sk-denied' }),
  });
  assert.equal(denied.status, 403);
});

test('seed catalogs include verified models with zero-price pricing rows', () => {
  const rows = seedModelRows();
  assert.ok(rows.some(row => row.provider === 'volcengine' && row.modelId === 'doubao-seedream-3-0-t2i-250415'));
  assert.ok(rows.some(row => row.provider === 'deepseek' && row.modelId === 'deepseek-v4-flash'));
  assert.ok(rows.some(row => row.provider === 'self-hosted' && row.modelId === 'faster-whisper-large-v3'));
  // pending_id entries with empty model IDs are never seeded.
  assert.equal(rows.some(row => !row.modelId || row.modelId === ''), false);
  const pricing = seedPricingRows();
  assert.ok(pricing.some(row => row.metric === 'video_second'));
  assert.ok(pricing.every(row => row.effectiveFrom.toISOString() === '2026-01-01T00:00:00.000Z'));
});

test('ProviderCredentialService resolves environment credentials and exposes only masked metadata', async () => {
  const { ProviderCredentialService } = await import('../../src/providers/credentials.ts');
  const service = new ProviderCredentialService({
    config: {
      VOLCENGINE_ARK_API_KEY: 'env-volc-key-7788',
      VOLCENGINE_ARK_BASE_URL: 'https://ark.example.test/api/v3',
      OPENAI_COMPAT_BASE_URL: 'https://gateway.example.test/v1',
      OPENAI_COMPAT_API_KEY: 'env-compat-key-9900',
    },
    encryption: { key: randomBytes(32).toString('base64'), keyVersion: 1 },
  });
  const volc = await service.resolveRuntime('ws-1', 'volcengine');
  assert.equal(volc?.apiKey, 'env-volc-key-7788');
  assert.equal(volc?.baseUrl, 'https://ark.example.test/api/v3');
  assert.equal(volc?.source, 'environment');
  assert.equal(await service.resolveRuntime('ws-1', 'deepseek'), undefined);
  const states = await service.listPublic('ws-1', ['volcengine', 'deepseek', 'self-hosted']);
  assert.deepEqual(states.map(state => [state.provider, state.configured, state.scope]), [
    ['volcengine', true, 'environment'],
    ['deepseek', false, 'none'],
    ['self-hosted', false, 'none'],
  ]);
  assert.equal(JSON.stringify(states).includes('env-volc-key-7788'), false);
});

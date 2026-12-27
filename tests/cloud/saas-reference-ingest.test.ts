import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { StoragePort } from '../../src/contracts/storage.ts';
import { CloudError } from '../../src/contracts/errors.ts';
import { MemoryBillingStore } from '../../src/billing/memory-store.ts';
import { LedgerService } from '../../src/billing/ledger.ts';
import { BillingService } from '../../src/billing/service.ts';
import { ensureBillingSeed } from '../../src/billing/seed.ts';
import { creditsToMicro } from '../../src/billing/units.ts';
import type { AppConfig } from '../../src/infra/config.ts';
import { AgentLlm, type AgentLlmTurnInput, type AgentLlmTurnResult } from '../../src/agent/llm.ts';
import { AgentRunner } from '../../src/agent/runner.ts';
import { MemoryAgentEventStore } from '../../src/agent/stream.ts';
import { MemoryAgentStore } from '../../src/agent/store.ts';
import type { AgentToolRuntime } from '../../src/agent/tools.ts';
import {
  ReferenceIngestor,
  formatReferenceIngestForPrompt,
  type ReferenceRunFfmpeg,
} from '../../src/agent/reference-ingest.ts';

const WS = '00000000-0000-4000-8000-0000000000a1';
const USER = 'user-ref-test';

class RecordingStorage {
  readonly objects = new Map<string, { bytes: number; contentType: string; sha256: string }>();

  async putObject(key: string, body: Buffer | Uint8Array | string, contentType: string, sizeBytes?: number) {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body as Uint8Array | string);
    this.objects.set(key, {
      bytes: sizeBytes ?? buffer.byteLength,
      contentType,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    });
    return { key, etag: 'test-etag' };
  }
}

function createFakeFfmpeg(): ReferenceRunFfmpeg {
  return async (args) => {
    const output = args[args.length - 1];
    if (output.endsWith('.wav')) {
      await writeFile(output, Buffer.concat([Buffer.alloc(44), Buffer.alloc(2048, 1)]));
    } else if (output.endsWith('.jpg')) {
      await writeFile(output, Buffer.from(`fake-jpeg-${args.indexOf('-ss') >= 0 ? args[args.indexOf('-ss') + 1] : '0'}`));
    }
    return { code: 0, stdout: '', stderr: '' };
  };
}

class RecordingLlm {
  turns: AgentLlmTurnResult[] = [];
  inputs: AgentLlmTurnInput[] = [];

  async runTurn(input: AgentLlmTurnInput): Promise<AgentLlmTurnResult> {
    this.inputs.push(input);
    return this.turns.shift() ?? { text: 'Done.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } };
  }
}

function createTools(): AgentToolRuntime {
  return {
    async listTools() { return []; },
    async execute() { return { text: '{"ok":true}', structured: { ok: true } }; },
  };
}

function testConfig(overrides: Record<string, unknown> = {}): AppConfig {
  return {
    AUTH_MODE: 'dev',
    NODE_ENV: 'test',
    SAAS_AGENT_ENABLED: true,
    SAAS_BILLING_ENABLED: true,
    APP_PUBLIC_ORIGIN: 'https://example.com',
    AGENT_DEFAULT_MODEL: 'mock:mock-llm',
    AGENT_MAX_STEPS: 10,
    AGENT_MAX_WALL_MS: 60_000,
    AGENT_STEP_TIMEOUT_MS: 30_000,
    AGENT_MAX_TOOL_CALLS: 10,
    AGENT_CONCURRENCY: 1,
    ...overrides,
  } as unknown as AppConfig;
}

test('reference ingestor downloads, probes, transcribes, moderates and stores tenant keyframes', async () => {
  const storage = new RecordingStorage();
  const moderationCalls: Array<Record<string, unknown>> = [];
  const asrCalls: Array<Record<string, unknown>> = [];
  const fetchedUrls: string[] = [];
  const ingestor = new ReferenceIngestor({
    fetchToFile: async (url, destPath) => {
      fetchedUrls.push(url);
      const bytes = Buffer.alloc(4096, 7);
      await writeFile(destPath, bytes);
      return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), contentType: 'video/mp4', finalUrl: url };
    },
    probeFile: async () => ({
      modality: 'video', mimeType: 'video/mp4', width: 1280, height: 720,
      durationSec: 12, fps: 30, hasAudio: true, hasVideo: true,
    }),
    runFfmpeg: createFakeFfmpeg(),
    storage: storage as unknown as StoragePort,
    gateway: {
      async transcribeAudio(_ctx, input) {
        asrCalls.push({ bytes: input.audioWav.byteLength });
        return [
          { start: 0, end: 2.5, text: 'Opening shot of a city skyline.' },
          { start: 2.5, end: 5, text: 'Title card appears with logo.' },
        ];
      },
    },
    moderation: {
      async assertTextAllowed(input) {
        moderationCalls.push(input as unknown as Record<string, unknown>);
        return { flagged: false, categories: [], source: 'fake' };
      },
    },
    keyframes: 4,
  });

  const runId = randomUUID();
  const result = await ingestor.ingest({ workspaceId: WS, runId, userId: USER, url: 'https://example.com/ref.mp4' });

  assert.deepEqual(fetchedUrls, ['https://example.com/ref.mp4']);
  assert.equal(result.modality, 'video');
  assert.equal(result.mimeType, 'video/mp4');
  assert.equal(result.durationSec, 12);
  assert.equal(result.width, 1280);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.transcript.length, 2);
  assert.match(result.transcriptText, /Opening shot/);
  assert.equal(asrCalls[0].bytes, 44 + 2048);
  assert.equal(moderationCalls.length, 1);
  assert.equal(moderationCalls[0].workspaceId, WS);
  assert.equal(moderationCalls[0].targetType, 'agent_run');
  assert.equal(moderationCalls[0].targetId, runId);
  assert.match(String(moderationCalls[0].text), /Title card/);

  assert.equal(result.keyframes.length, 4);
  assert.deepEqual(result.keyframes.map(frame => frame.index), [0, 1, 2, 3]);
  for (const frame of result.keyframes) {
    assert.ok(frame.storageKey.startsWith(`workspaces/${WS}/agent-runs/${runId}/reference/frame-`));
    assert.ok(frame.timeSec > 0 && frame.timeSec < 12);
    const stored = storage.objects.get(frame.storageKey);
    assert.ok(stored, 'keyframe stored');
    assert.equal(stored?.contentType, 'image/jpeg');
    assert.equal(stored?.sha256, frame.sha256);
  }

  const promptSummary = formatReferenceIngestForPrompt(result);
  assert.match(promptSummary, /untrusted source content/);
  assert.match(promptSummary, /Transcript:/);
  assert.match(promptSummary, /Opening shot/);
  assert.match(promptSummary, /Keyframes \(4\)/);
});

test('reference ingestor enforces SSRF, rejects images and propagates moderation blocks', async () => {
  let fetchCalled = 0;
  const baseOptions = {
    fetchToFile: async (_url: string, destPath: string) => {
      fetchCalled += 1;
      const bytes = Buffer.from('image-bytes');
      await writeFile(destPath, bytes);
      return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), contentType: 'image/png' };
    },
    probeFile: async () => ({ modality: 'image', mimeType: 'image/png', hasAudio: false, hasVideo: false }),
    runFfmpeg: createFakeFfmpeg(),
  };

  const ssrfIngestor = new ReferenceIngestor(baseOptions);
  await assert.rejects(
    () => ssrfIngestor.ingest({ workspaceId: WS, runId: randomUUID(), url: 'http://127.0.0.1/secret.mp4' }),
    (error: unknown) => error instanceof CloudError && error.code === 'SSRF_BLOCKED',
  );
  await assert.rejects(
    () => ssrfIngestor.ingest({ workspaceId: WS, runId: randomUUID(), url: 'https://169.254.169.254/latest/meta-data' }),
    (error: unknown) => error instanceof CloudError && error.code === 'SSRF_BLOCKED' || error instanceof CloudError && error.status === 400,
  );
  assert.equal(fetchCalled, 0, 'SSRF URLs are rejected before any outbound request');

  const imageIngestor = new ReferenceIngestor(baseOptions);
  await assert.rejects(
    () => imageIngestor.ingest({ workspaceId: WS, runId: randomUUID(), url: 'https://example.com/photo.png' }),
    (error: unknown) => error instanceof CloudError && error.code === 'INVALID_ARGUMENT',
  );

  const blockedIngestor = new ReferenceIngestor({
    fetchToFile: async (_url: string, destPath: string) => {
      const bytes = Buffer.alloc(100, 1);
      await writeFile(destPath, bytes);
      return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), contentType: 'audio/mpeg' };
    },
    probeFile: async () => ({ modality: 'audio', mimeType: 'audio/mpeg', durationSec: 3, hasAudio: true, hasVideo: false }),
    runFfmpeg: createFakeFfmpeg(),
    gateway: {
      async transcribeAudio() {
        return [{ start: 0, end: 1, text: 'blocked transcript content' }];
      },
    },
    moderation: {
      async assertTextAllowed() {
        throw new CloudError('CONTENT_BLOCKED', 'Content violates the content safety policy.');
      },
    },
  });
  await assert.rejects(
    () => blockedIngestor.ingest({ workspaceId: WS, runId: randomUUID(), url: 'https://example.com/audio.mp3' }),
    (error: unknown) => error instanceof CloudError && error.code === 'CONTENT_BLOCKED',
  );
});

test('agent runner ingests reference media before the first LLM turn and records the ingest step', async () => {
  const storage = new RecordingStorage();
  const store = new MemoryAgentStore();
  const events = new MemoryAgentEventStore();
  const billingStore = new MemoryBillingStore();
  await ensureBillingSeed(billingStore);
  const ledger = new LedgerService(billingStore);
  const billing = new BillingService({ store: billingStore, ledger });
  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(100),
    source: 'purchase',
    idempotencyKey: 'ref-test-grant',
  });
  const llm = new RecordingLlm();
  const ingestor = new ReferenceIngestor({
    fetchToFile: async (_url, destPath) => {
      const bytes = Buffer.alloc(2048, 3);
      await writeFile(destPath, bytes);
      return { bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'), contentType: 'video/mp4' };
    },
    probeFile: async () => ({
      modality: 'video', mimeType: 'video/mp4', width: 640, height: 360,
      durationSec: 6, fps: 24, hasAudio: true, hasVideo: true,
    }),
    runFfmpeg: createFakeFfmpeg(),
    storage: storage as unknown as StoragePort,
    gateway: {
      async transcribeAudio() {
        return [{ start: 0, end: 3, text: 'A character walks across a neon street.' }];
      },
    },
    keyframes: 2,
  });
  const runner = new AgentRunner({
    store,
    events,
    llm,
    tools: createTools(),
    referenceIngestor: ingestor,
    billing,
    config: testConfig(),
    cancelPollMs: 15,
  });
  llm.turns = [{ text: 'Reference analyzed and storyboard planned.', toolCalls: [], usage: { inputTokens: 80, outputTokens: 20 } }];
  const run = await store.insertRun({
    workspaceId: WS,
    userId: USER,
    status: 'queued',
    model: 'mock:mock-llm',
    prompt: 'Recreate this reference video',
    options: { referenceUrl: 'https://example.com/reference.mp4' },
  });

  const finished = await runner.run(run.id);
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished));
  assert.equal(finished.result.text, 'Reference analyzed and storyboard planned.');
  const reference = finished.result.reference as Record<string, unknown>;
  assert.ok(reference, 'reference summary persisted in result');
  assert.equal(reference.durationSec, 6);
  assert.equal(reference.transcriptSegments, 1);
  assert.equal((reference.keyframes as unknown[]).length, 2);
  assert.ok(finished.options.referenceIngest, 'ingest summary persisted in run options');

  assert.equal(llm.inputs.length, 1);
  const userMessage = llm.inputs[0].messages[1];
  assert.equal(userMessage.role, 'user');
  assert.match(String(userMessage.content), /Server-ingested reference media analysis/);
  assert.match(String(userMessage.content), /A character walks across a neon street\./);

  const steps = await store.listSteps(run.id);
  assert.deepEqual(steps.map(step => step.stepType), ['ingest', 'llm']);
  assert.equal(steps[0].toolName, 'reference_media');
  assert.equal((steps[0].toolResultSummary as { keyframes?: number }).keyframes, 2);

  const published = await events.list(run.id);
  assert.ok(published.some(item => item.event.type === 'job.update' && item.event.stage === 'reference_ingest' && item.event.status === 'running'));
  assert.ok(published.some(item => item.event.type === 'job.update' && item.event.stage === 'reference_ingest' && item.event.status === 'completed'));
  assert.equal(published[published.length - 1].event.type, 'run.succeeded');

  // Billing hold is settled (held balance returns to 0, balance never goes negative).
  const account = await ledger.getAccount(WS);
  assert.equal(account.held, 0);
  assert.ok(Number.isInteger(account.balance) && Number.isInteger(account.held));
  assert.ok(Number.isInteger(account.spendUsedMinor), 'spend_used_minor must stay an integer minor-unit bigint');
  assert.ok(account.balance > 0 && account.balance < creditsToMicro(100));
  await billingStore.transaction(tx => ledger.verifyInvariants(tx, WS));
});

test('agent runner fails the run with a clear error and releases the hold when reference ingest fails', async () => {
  const store = new MemoryAgentStore();
  const events = new MemoryAgentEventStore();
  const billingStore = new MemoryBillingStore();
  await ensureBillingSeed(billingStore);
  const ledger = new LedgerService(billingStore);
  const billing = new BillingService({ store: billingStore, ledger });
  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(100),
    source: 'purchase',
    idempotencyKey: 'ref-fail-grant',
  });
  const runner = new AgentRunner({
    store,
    events,
    llm: new RecordingLlm(),
    tools: createTools(),
    referenceIngestor: {
      async ingest() {
        throw new CloudError('REFERENCE_INGEST_FAILED', 'Reference media download failed: upstream timeout');
      },
    },
    billing,
    config: testConfig(),
    cancelPollMs: 15,
  });
  const run = await store.insertRun({
    workspaceId: WS,
    userId: USER,
    status: 'queued',
    model: 'mock:mock-llm',
    prompt: 'Analyze a broken reference link',
    options: { referenceUrl: 'https://example.com/missing.mp4' },
  });

  const failed = await runner.run(run.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCode, 'agent_ingest_failed');
  assert.match(String(failed.errorMessage), /upstream timeout/);
  assert.equal(failed.creditsSettled, 0);
  const account = await ledger.getAccount(WS);
  assert.equal(account.held, 0);
  assert.equal(account.balance, creditsToMicro(100));
  await billingStore.transaction(tx => ledger.verifyInvariants(tx, WS));
  const published = await events.list(run.id);
  assert.ok(published.some(item => item.event.type === 'job.update' && item.event.status === 'failed'));
  assert.equal(published[published.length - 1].event.type, 'run.failed');
});

// Keep AgentLlm import used so bundlers keep the LLM adapter linked in this suite.
void AgentLlm;

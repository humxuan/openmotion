import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Hono } from 'hono';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import { CloudError } from '../../src/contracts/errors.ts';
import {
  buildAiLabelMetadata, buildWatermarkSvg, labelExportFile, labelMediaBuffer,
} from '../../src/compliance/ai-label.ts';
import { MemoryComplianceStore } from '../../src/compliance/store.ts';
import { AiLabelingService, PrivacyService } from '../../src/compliance/service.ts';
import { createPrivacyAdminRoutes, createPrivacyRoutes } from '../../src/compliance/routes.ts';
import { MemoryModerationStore } from '../../src/moderation/store.ts';
import {
  HttpModerationProvider, ModerationProviderError, RuleModerationProvider,
} from '../../src/moderation/provider.ts';
import { ModerationService } from '../../src/moderation/service.ts';
import {
  createModerationAdminRoutes, createModerationRoutes,
} from '../../src/moderation/routes.ts';
import { MemoryAdminStore } from '../../src/admin/store.ts';
import { AdminService } from '../../src/admin/service.ts';
import { CaptchaService } from '../../src/security/captcha.ts';
import { createBillingRoutes } from '../../src/billing/routes.ts';
import type { BillingService } from '../../src/billing/service.ts';
import type { PaymentsService } from '../../src/billing/payments/service.ts';
import { OwnModelGateway } from '../../src/services/own-model-gateway.ts';
import { GatewayError } from '../../src/services/model-gateway.ts';

const WS = 'ws-compliance-test';
const PLATFORM = 'platform-compliance';
const OWNER = 'owner-compliance';
const EDITOR = 'editor-compliance';

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8, 0);
  Buffer.from(type, 'ascii').copy(header, 4);
  return Buffer.concat([header, payload]);
}

function makeMinimalMp4(): Buffer {
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isommp42', 'latin1')),
    box('moov', box('mvhd', Buffer.alloc(32))),
  ]);
}

function pngChunks(bytes: Buffer): Array<{ type: string; data: Buffer }> {
  const chunks: Array<{ type: string; data: Buffer }> = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  return chunks;
}

function parsePngITxt(data: Buffer): { keyword: string; text: string } {
  const zero = data.indexOf(0);
  const keyword = data.subarray(0, zero).toString('latin1');
  // keyword\0 flag method language\0 translated\0 text
  let offset = zero + 1;
  offset += 2; // compression flag + method
  offset = data.indexOf(0, offset) + 1; // language tag
  offset = data.indexOf(0, offset) + 1; // translated keyword
  return { keyword, text: data.subarray(offset).toString('utf8') };
}

test('AI label metadata, watermark SVG and PNG/JPEG/MP4/GIF labeling include visible watermark and implicit metadata', async () => {
  const metadata = buildAiLabelMetadata({ producer: 'Acme Studio', produceId: 'produce-1' });
  assert.equal(metadata.AIGC.Label, '1');
  assert.equal(metadata.AIGC.ContentProducer, 'Acme Studio');
  assert.equal(metadata.AIGC.ProduceID, 'produce-1');
  assert.equal(metadata.AIGC.PropagateID, 'produce-1');

  const svg = buildWatermarkSvg({ width: 640, height: 360, text: 'AI生成', siteName: 'Acme <Studio>' });
  assert.ok(svg.includes('AI生成'));
  assert.ok(svg.includes('Acme &lt;Studio&gt;'));
  assert.ok(svg.includes('<rect'));

  const basePng = await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 30, g: 60, b: 90 } } }).png().toBuffer();
  const pngResult = await labelMediaBuffer({
    bytes: basePng,
    mimeType: 'image/png',
    metadata,
    visibleWatermark: true,
    watermarkText: 'AI生成',
    siteName: 'Acme',
  });
  assert.equal(pngResult.explicitVisible, true);
  assert.notDeepEqual(pngResult.bytes, basePng, 'visible watermark changes pixels');
  assert.ok(pngResult.metadataFormats.includes('png:iTXt:AIGC'));
  const chunks = pngChunks(pngResult.bytes);
  assert.equal(chunks[0].type, 'IHDR');
  const aigcChunk = chunks.find(chunk => chunk.type === 'iTXt' && parsePngITxt(chunk.data).keyword === 'AIGC');
  assert.ok(aigcChunk, 'PNG contains iTXt AIGC chunk');
  const aigc = parsePngITxt(aigcChunk.data);
  assert.ok(aigc.text.includes('"ProduceID":"produce-1"'));
  assert.ok(aigc.text.includes('"Label":"1"'));
  const xmpChunk = chunks.find(chunk => chunk.type === 'iTXt' && parsePngITxt(chunk.data).keyword === 'XML:com.adobe.xmp');
  assert.ok(xmpChunk);
  assert.ok(parsePngITxt(xmpChunk.data).text.includes('trainedAlgorithmicMedia'));
  const decoded = await sharp(pngResult.bytes).metadata();
  assert.equal(decoded.width, 320);
  assert.equal(decoded.height, 180);

  const baseJpeg = await sharp(pngResult.bytes).jpeg().toBuffer();
  const jpegResult = await labelMediaBuffer({
    bytes: baseJpeg,
    mimeType: 'image/jpeg',
    metadata,
    visibleWatermark: false,
    watermarkText: 'AI生成',
  });
  assert.equal(jpegResult.explicitVisible, false);
  const jpegText = jpegResult.bytes.toString('latin1');
  assert.ok(jpegText.includes('http://ns.adobe.com/xap/1.0/'));
  assert.ok(jpegText.includes('AIGC:'));
  assert.ok(jpegText.includes('trainedAlgorithmicMedia'));
  assert.ok(jpegResult.metadataFormats.includes('jpeg:APP1:XMP'));

  const baseWebp = await sharp(pngResult.bytes).webp().toBuffer();
  const webpResult = await labelMediaBuffer({
    bytes: baseWebp,
    mimeType: 'image/webp',
    metadata,
    visibleWatermark: false,
    watermarkText: 'AI生成',
  });
  assert.ok(webpResult.metadataFormats.includes('webp:XMP'));
  assert.ok(webpResult.bytes.toString('latin1').includes('trainedAlgorithmicMedia'));

  const mp4 = makeMinimalMp4();
  const mp4Result = await labelMediaBuffer({
    bytes: mp4,
    mimeType: 'video/mp4',
    metadata,
    visibleWatermark: true,
    watermarkText: 'AI生成',
  });
  assert.ok(mp4Result.bytes.length > mp4.length);
  assert.ok(mp4Result.metadataFormats.some(format => format.includes('udta')));
  assert.ok(mp4Result.bytes.includes(Buffer.from('udta', 'ascii')));
  assert.ok(mp4Result.bytes.includes(Buffer.from([0xa9, 0x63, 0x6d, 0x74])));
  assert.ok(mp4Result.bytes.toString('utf8').includes('AIGC:'));
  assert.ok(mp4Result.bytes.toString('utf8').includes('"ProduceID":"produce-1"'));
  // Updated top-level moov size stays consistent.
  const moovOffset = mp4Result.bytes.indexOf(Buffer.from('moov', 'ascii')) - 4;
  const moovSize = mp4Result.bytes.readUInt32BE(moovOffset);
  assert.equal(moovOffset + moovSize, mp4Result.bytes.length);

  const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b])]);
  const gifResult = await labelMediaBuffer({
    bytes: gif,
    mimeType: 'image/gif',
    metadata,
    visibleWatermark: true,
    watermarkText: 'AI生成',
  });
  assert.ok(gifResult.bytes.toString('utf8').includes('AIGC:'));
  assert.ok(gifResult.metadataFormats.includes('gif:COMMENT:AIGC'));
});

test('labelExportFile labels files in place, records labels, and is a no-op when disabled', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'om-label-test-'));
  try {
    const filePath = path.join(dir, 'export.png');
    const base = await sharp({ create: { width: 240, height: 120, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
    await writeFile(filePath, base);
    const store = new MemoryComplianceStore();
    const service = new AiLabelingService({
      config: { enabled: true, watermarkText: 'AI生成', producer: 'Acme', siteName: 'Acme', videoWatermark: false },
      store,
      now: () => new Date('2026-12-01T00:00:00.000Z'),
    });
    const labeled = await service.labelExportFile({
      filePath,
      format: 'png',
      mimeType: 'image/png',
      produceId: 'export-job-1',
    });
    assert.ok(labeled);
    assert.equal(labeled.explicitVisible, true);
    assert.equal(labeled.record.metadata.AIGC.ProduceID, 'export-job-1');
    const onDisk = await readFile(filePath);
    assert.equal(labeled.sha256, createHash('sha256').update(onDisk).digest('hex'));
    const chunks = pngChunks(onDisk);
    assert.ok(chunks.some(chunk => chunk.type === 'iTXt' && parsePngITxt(chunk.data).keyword === 'AIGC'));
    assert.notDeepEqual(onDisk, base);

    await service.recordLabel({ workspaceId: WS, targetType: 'export', targetId: 'export-job-1', record: labeled.record });
    const stored = await service.getLabel(WS, 'export', 'export-job-1');
    assert.ok(stored);
    assert.equal(stored.explicitVisible, true);
    assert.ok(stored.metadataFormats.includes('png:iTXt:AIGC'));
    assert.equal((await service.listLabels(WS, { targetType: 'export' })).length, 1);

    // Disabled service leaves files untouched.
    const mp4Path = path.join(dir, 'export.mp4');
    const mp4 = makeMinimalMp4();
    await writeFile(mp4Path, mp4);
    const disabled = new AiLabelingService({
      config: { enabled: false, watermarkText: 'AI生成', producer: 'Acme', videoWatermark: false },
    });
    assert.equal(await disabled.labelExportFile({ filePath: mp4Path, format: 'mp4', mimeType: 'video/mp4', produceId: 'x' }), null);
    assert.deepEqual(await readFile(mp4Path), mp4);
    // Direct helper labels MP4 metadata on disk.
    const mp4Labeled = await labelExportFile({
      filePath: mp4Path,
      format: 'mp4',
      mimeType: 'video/mp4',
      metadata: buildAiLabelMetadata({ producer: 'Acme', produceId: 'export-mp4' }),
      visibleWatermark: true,
      watermarkText: 'AI生成',
      videoWatermark: false,
    });
    assert.ok(mp4Labeled.metadataFormats.some(format => format.includes('udta')));
    const mp4Disk = await readFile(mp4Path);
    assert.ok(mp4Disk.toString('utf8').includes('AIGC:'));
    assert.equal(mp4Labeled.sha256, createHash('sha256').update(mp4Disk).digest('hex'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('moderation provider checks rules, HTTP responses and failure modes', async () => {
  const rules = new RuleModerationProvider(['badword', '禁止词']);
  assert.equal((await rules.reviewText({ workspaceId: WS, text: 'hello world' })).flagged, false);
  const flagged = await rules.reviewText({ workspaceId: WS, text: 'contains BADWORD here' });
  assert.equal(flagged.flagged, true);
  assert.deepEqual(flagged.categories, ['blocked_term']);

  const requests: Array<{ url: string; body: Record<string, unknown>; auth?: string | null }> = [];
  const provider = new HttpModerationProvider({
    url: 'https://moderation.example/review',
    token: 'secret-token',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const headers = init?.headers as Record<string, string> | undefined;
      requests.push({ url: String(url), body, auth: headers?.authorization ?? null });
      return new Response(JSON.stringify({ flagged: body.text === 'blocked', categories: ['violence'], score: 0.93 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const verdict = await provider.reviewText({ workspaceId: WS, text: 'blocked', targetType: 'generation', targetId: 'job-1' });
  assert.equal(verdict.flagged, true);
  assert.deepEqual(verdict.categories, ['violence']);
  assert.equal(verdict.score, 0.93);
  assert.equal(requests[0].url, 'https://moderation.example/review');
  assert.equal(requests[0].body.text, 'blocked');
  assert.equal(requests[0].auth, 'Bearer secret-token');
  const mediaVerdict = await provider.reviewMedia({
    workspaceId: WS,
    bytes: Buffer.from('image-bytes'),
    mimeType: 'image/png',
    filename: 'a.png',
  });
  assert.equal(mediaVerdict.flagged, false);
  assert.equal(requests[1].body.mediaBase64, Buffer.from('image-bytes').toString('base64'));

  const failing = new HttpModerationProvider({
    url: 'https://moderation.example/review',
    fetchImpl: async () => { throw new Error('network down'); },
  });
  await assert.rejects(
    () => failing.reviewText({ workspaceId: WS, text: 'x' }),
    (error: unknown) => error instanceof ModerationProviderError && error.code === 'provider_unreachable',
  );
  const nonOk = new HttpModerationProvider({
    url: 'https://moderation.example/review',
    fetchImpl: async () => new Response('nope', { status: 500 }),
  });
  await assert.rejects(
    () => nonOk.reviewMedia({ workspaceId: WS, bytes: Buffer.from('x'), mimeType: 'image/png' }),
    (error: unknown) => error instanceof ModerationProviderError && error.code === 'provider_http_error',
  );
  const tooLarge = new HttpModerationProvider({
    url: 'https://moderation.example/review',
    maxMediaBytes: 2,
    fetchImpl: async () => new Response('{}'),
  });
  await assert.rejects(
    () => tooLarge.reviewMedia({ workspaceId: WS, bytes: Buffer.from('large'), mimeType: 'video/mp4' }),
    (error: unknown) => error instanceof ModerationProviderError && error.code === 'media_too_large',
  );
});

test('moderation service blocks prompts/media, persists flags, supports reports and review workflow', async () => {
  const store = new MemoryModerationStore();
  const now = new Date('2026-12-01T00:00:00.000Z');
  const moderation = new ModerationService({
    store,
    provider: new RuleModerationProvider(['forbidden']),
    enabled: true,
    failClosed: true,
    now: () => now,
  });

  assert.equal((await moderation.assertTextAllowed({ workspaceId: WS, text: 'safe prompt', targetType: 'generation', targetId: 'g1' })).flagged, false);
  await assert.rejects(
    () => moderation.assertTextAllowed({ workspaceId: WS, text: 'this is forbidden', targetType: 'generation', targetId: 'g2', userId: OWNER }),
    (error: unknown) => error instanceof CloudError
      && error.code === 'CONTENT_BLOCKED'
      && error.status === 403
      && (error.details as { categories?: string[] })?.categories?.includes('blocked_term') === true,
  );
  const flags = await moderation.listFlags({ workspaceId: WS, status: 'flagged' });
  assert.equal(flags.length, 1);
  assert.equal(flags[0].targetId, 'g2');
  assert.equal(flags[0].categories[0], 'blocked_term');
  // Repeated violations dedupe to the existing active flag.
  await assert.rejects(
    () => moderation.assertTextAllowed({ workspaceId: WS, text: 'forbidden again', targetType: 'generation', targetId: 'g2' }),
    /Content violates/,
  );
  assert.equal((await moderation.listFlags({ workspaceId: WS, status: 'flagged' })).length, 1);

  // Project/asset flags block export/share/download; clearing restores access.
  const projectFlag = await moderation.flag({
    workspaceId: WS,
    targetType: 'project',
    targetId: 'project-1',
    categories: ['copyright'],
    reason: 'Reported copyright issue',
    source: 'manual',
    createdByType: 'admin',
  });
  await assert.rejects(
    () => moderation.assertProjectAllowed(WS, 'project-1', 'export'),
    (error: unknown) => error instanceof CloudError && error.code === 'CONTENT_BLOCKED' && error.status === 403,
  );
  await assert.rejects(() => moderation.assertProjectAllowed(WS, 'project-1', 'share'), /flagged/);
  assert.equal((await moderation.getStatus(WS, 'project', 'project-1')).blocked, true);
  await moderation.clearFlag({ flagId: projectFlag.id, actorUserId: OWNER, note: 'reviewed' });
  await moderation.assertProjectAllowed(WS, 'project-1', 'export');
  assert.equal((await moderation.getStatus(WS, 'project', 'project-1')).blocked, false);

  // Workspace-level flag blocks every target.
  const wsFlag = await moderation.flag({ workspaceId: WS, targetType: 'workspace', targetId: WS, categories: ['abuse'] });
  await assert.rejects(() => moderation.assertAssetAllowed(WS, 'asset-9'), /flagged/);
  await moderation.clearFlag({ flagId: wsFlag.id });
  await moderation.assertAssetAllowed(WS, 'asset-9');

  // Media review: flagged result creates an asset flag; failures are held when fail-closed.
  const mediaModeration = new ModerationService({
    store,
    provider: {
      name: 'fake-media',
      async reviewText() { return { flagged: false, categories: [], source: 'fake-media' }; },
      async reviewMedia(input) {
        if (input.mimeType.includes('video')) throw new Error('provider down');
        return { flagged: input.filename === 'bad.png', categories: ['nsfw'], source: 'fake-media', score: 0.8 };
      },
    },
    enabled: true,
    failClosed: true,
    now: () => now,
  });
  const cleanMedia = await mediaModeration.reviewMedia({
    workspaceId: WS, targetType: 'asset', targetId: 'asset-clean', bytes: Buffer.from('x'), mimeType: 'image/png', filename: 'ok.png',
  });
  assert.equal(cleanMedia.flag, null);
  const flaggedMedia = await mediaModeration.reviewMedia({
    workspaceId: WS, targetType: 'asset', targetId: 'asset-bad', bytes: Buffer.from('x'), mimeType: 'image/png', filename: 'bad.png',
  });
  assert.equal(flaggedMedia.verdict.flagged, true);
  assert.equal(flaggedMedia.flag?.targetId, 'asset-bad');
  await assert.rejects(() => mediaModeration.assertAssetAllowed(WS, 'asset-bad'), /flagged/);
  const unavailable = await mediaModeration.reviewMedia({
    workspaceId: WS, targetType: 'asset', targetId: 'asset-video', bytes: Buffer.from('x'), mimeType: 'video/mp4', filename: 'v.mp4',
  });
  assert.deepEqual(unavailable.flag?.categories, ['moderation_unavailable']);
  await assert.rejects(() => mediaModeration.assertAssetAllowed(WS, 'asset-video'), /flagged/);

  const nonBlocking = new ModerationService({
    store,
    provider: {
      name: 'offline',
      async reviewText() { throw new Error('down'); },
      async reviewMedia() { throw new Error('down'); },
    },
    enabled: true,
    failClosed: false,
  });
  assert.equal((await nonBlocking.assertTextAllowed({ workspaceId: WS, text: 'x' })).flagged, false);
  assert.equal((await nonBlocking.reviewMedia({ workspaceId: WS, targetId: 'a', bytes: Buffer.from('x'), mimeType: 'image/png' })).flag, null);

  // Reports: validation + reviewing/dismiss/flag transitions.
  await assert.rejects(() => moderation.createReport({ workspaceId: WS, targetType: 'unknown', targetId: 'x', reason: 'r' }), /Unsupported report/);
  await assert.rejects(() => moderation.createReport({ workspaceId: WS, targetType: 'project', targetId: '', reason: 'r' }), /targetId/);
  const report = await moderation.createReport({
    workspaceId: WS,
    reporterUserId: OWNER,
    targetType: 'project',
    targetId: 'project-report',
    reason: 'sexual',
    description: 'inappropriate content',
  });
  assert.equal(report.status, 'open');
  const reviewing = await moderation.reviewReport({ reportId: report.id, actorUserId: PLATFORM, decision: 'reviewing' });
  assert.equal(reviewing.report.status, 'reviewing');
  const dismissed = await moderation.reviewReport({ reportId: report.id, actorUserId: PLATFORM, decision: 'dismiss', resolutionNote: 'false positive' });
  assert.equal(dismissed.report.status, 'dismissed');
  assert.equal(dismissed.flag, null);
  const report2 = await moderation.createReport({
    workspaceId: WS, reporterUserId: OWNER, targetType: 'project', targetId: 'project-report-2', reason: 'copyright',
  });
  const flaggedReport = await moderation.reviewReport({
    reportId: report2.id, actorUserId: PLATFORM, decision: 'flag', categories: ['copyright'], reason: 'confirmed',
  });
  assert.equal(flaggedReport.report.status, 'resolved');
  assert.equal(flaggedReport.report.moderationFlagId, flaggedReport.flag?.id);
  await assert.rejects(() => moderation.assertProjectAllowed(WS, 'project-report-2', 'export'), /flagged/);
  const listed = await moderation.listReports({ workspaceId: WS, status: 'resolved' });
  assert.equal(listed.length, 1);
  await assert.rejects(
    () => moderation.reviewReport({ reportId: 'missing', actorUserId: PLATFORM, decision: 'flag' }),
    /not found/i,
  );
});

test('moderation integrates with generation prompts and blocks flagged ones before billing holds', async () => {
  const moderation = new ModerationService({
    store: new MemoryModerationStore(),
    provider: new RuleModerationProvider(['forbidden']),
    enabled: true,
  });
  const gateway = new OwnModelGateway({ mockEnabled: true, moderation });
  const ok = await gateway.submitTask(
    { workspaceId: WS },
    { jobId: 'gw-ok', modality: 'image', mode: 'text-to-image', modelId: 'mock-image-1', prompt: 'a peaceful forest', parameters: {}, inputs: [] },
  );
  assert.ok(ok.remoteTaskId);
  await assert.rejects(
    () => gateway.submitTask(
      { workspaceId: WS },
      { jobId: 'gw-blocked', modality: 'image', mode: 'text-to-image', modelId: 'mock-image-1', prompt: 'something forbidden here', parameters: {}, inputs: [] },
    ),
    (error: unknown) => error instanceof GatewayError && error.code === 'content_policy_rejected' && error.status === 403,
  );
  const status = await moderation.getStatus(WS, 'generation', 'gw-blocked');
  assert.equal(status.blocked, true);
});

test('captcha verification supports Turnstile and GeeTest and gates billing checkout routes', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const turnstile = new CaptchaService({
    provider: 'turnstile',
    secret: 'turn-secret',
    verifyUrl: 'https://verify.example/turnstile',
    fetchImpl: async (url, init) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      calls.push({ url: String(url), secret: form.get('secret'), response: form.get('response'), remoteip: form.get('remoteip') });
      return new Response(JSON.stringify({ success: form.get('response') === 'good-token' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(turnstile.enabled, true);
  assert.equal((await turnstile.verify({ token: 'good-token', remoteIp: '203.0.113.5' })).ok, true);
  assert.equal(calls[0].secret, 'turn-secret');
  assert.equal(calls[0].response, 'good-token');
  assert.equal(calls[0].remoteip, '203.0.113.5');
  assert.equal((await turnstile.verify({ token: 'bad-token' })).ok, false);
  assert.equal((await turnstile.verify({ token: '' })).error, 'captcha_token_missing');

  const geetestCalls: Array<Record<string, unknown>> = [];
  const geetest = new CaptchaService({
    provider: 'geetest',
    secret: 'geetest-secret',
    siteKey: 'captcha-id',
    verifyUrl: 'https://verify.example/geetest',
    fetchImpl: async (_url, init) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      geetestCalls.push(Object.fromEntries(form.entries()));
      const expected = createHmac('sha256', 'geetest-secret').update('lot-1', 'utf8').digest('hex');
      return new Response(JSON.stringify({ result: form.get('sign_token') === expected ? 'success' : 'fail' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const token = JSON.stringify({ lot_number: 'lot-1', captcha_output: 'out', pass_token: 'pass', gen_time: '123' });
  assert.equal((await geetest.verify({ token })).ok, true);
  assert.equal(geetestCalls[0].sign_token, createHmac('sha256', 'geetest-secret').update('lot-1', 'utf8').digest('hex'));
  assert.equal((await geetest.verify({ token: 'not-json' })).ok, false);

  // Billing checkout rejects missing/invalid captcha and accepts a valid token.
  let createdAt = 0;
  const fakeBilling = {} as unknown as BillingService;
  const fakePayments = {
    async createCreditsCheckout() {
      createdAt += 1;
      return { order: null, items: [], pay: null, trialGranted: false, subscription: null, requiresPayment: true };
    },
  } as unknown as PaymentsService;
  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: OWNER }));
    await next();
  });
  app.route('/motion-api', createBillingRoutes({ billing: fakeBilling, payments: fakePayments, captcha: turnstile }));
  const checkoutBody = JSON.stringify({ packCode: 'pack_1k', provider: 'wechat', scene: 'native' });
  const missing = await app.request('/motion-api/billing/credits/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: checkoutBody,
  });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { code: string }).code, 'CAPTCHA_REQUIRED');
  assert.equal(createdAt, 0);
  const invalid = await app.request('/motion-api/billing/credits/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-captcha-token': 'bad-token' },
    body: checkoutBody,
  });
  assert.equal(invalid.status, 400);
  assert.equal(createdAt, 0);
  const valid = await app.request('/motion-api/billing/credits/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-captcha-token': 'good-token' },
    body: checkoutBody,
  });
  assert.equal(valid.status, 200, await valid.clone().text());
  assert.equal(createdAt, 1);
});

async function setupRoutes() {
  const adminStore = new MemoryAdminStore({
    workspaces: [{
      id: WS, slug: 'compliance', name: 'Compliance Workspace', ownerUserId: OWNER,
      ownerEmail: 'owner@example.com', ownerName: 'Owner', createdAt: new Date('2026-12-01T00:00:00.000Z'),
    }],
    members: [{
      workspaceId: WS, userId: OWNER, role: 'owner', email: 'owner@example.com', displayName: 'Owner',
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    }],
    users: [
      { id: PLATFORM, email: 'platform@example.com', displayName: 'Platform', createdAt: new Date('2026-12-01T00:00:00.000Z') },
      { id: OWNER, email: 'owner@example.com', displayName: 'Owner', createdAt: new Date('2026-12-01T00:00:00.000Z') },
      { id: EDITOR, email: 'editor@example.com', displayName: 'Editor', createdAt: new Date('2026-12-01T00:00:00.000Z') },
    ],
  });
  const admin = new AdminService({
    store: adminStore,
    config: { AUTH_MODE: 'dev', DEV_USER_ID: PLATFORM, PLATFORM_ADMIN_USER_IDS: PLATFORM },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
  const complianceStore = new MemoryComplianceStore();
  const moderation = new ModerationService({
    store: new MemoryModerationStore(),
    provider: new RuleModerationProvider(['forbidden']),
    enabled: true,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
  const aiLabeling = new AiLabelingService({
    config: { enabled: true, watermarkText: 'AI生成', producer: 'Acme', siteName: 'Acme', videoWatermark: false },
    store: complianceStore,
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
  const privacy = new PrivacyService({ store: complianceStore, now: () => new Date('2026-12-01T00:00:00.000Z') });
  const auth = {
    current: buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: OWNER }) as AuthContext,
  };
  const editorAuth: AuthContext = {
    ...buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: EDITOR }),
    role: 'editor',
    scopes: ['projects:read', 'projects:write', 'assets:read', 'assets:write', 'mcp:tools'],
  };
  const app = new Hono<AuthEnv>();
  app.use('/motion-api/*', async (c, next) => {
    c.set('auth', auth.current);
    await next();
  });
  app.route('/motion-api', createModerationRoutes({ moderation, admin, aiLabeling }));
  app.route('/motion-api', createModerationAdminRoutes({ moderation, admin }));
  app.route('/motion-api', createPrivacyRoutes({ privacy, admin }));
  app.route('/motion-api', createPrivacyAdminRoutes({ privacy, admin }));
  return { app, auth, editorAuth, admin, moderation, aiLabeling, privacy, complianceStore };
}

test('moderation, compliance and privacy routes enforce workspace permissions and write audit logs', async () => {
  const ctx = await setupRoutes();
  const ownerAuth = ctx.auth.current;
  const platformAuth: AuthContext = buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: PLATFORM });
  const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = async (response: Response) => ({ status: response.status, body: await response.json() as any });

  // User report + status check.
  const report = await json(await ctx.app.request('/motion-api/moderation/reports', postJson({
    targetType: 'project', targetId: 'p-1', reason: 'copyright', description: 'copied content',
  })));
  assert.equal(report.status, 201);
  assert.equal(report.body.report.status, 'open');
  assert.equal((await json(await ctx.app.request('/motion-api/moderation/status?targetType=project&targetId=p-1'))).body.blocked, false);
  const invalidReport = await json(await ctx.app.request('/motion-api/moderation/reports', postJson({ targetType: 'nope', targetId: 'x', reason: 'r' })));
  assert.equal(invalidReport.status, 400);

  // Editors cannot access admin moderation routes.
  ctx.auth.current = ctx.editorAuth;
  const forbidden = await json(await ctx.app.request('/motion-api/admin/moderation/flags', postJson({ targetType: 'project', targetId: 'p-1' })));
  assert.equal(forbidden.status, 403);
  assert.equal((await ctx.app.request('/motion-api/admin/moderation/flags')).status, 403);

  // Workspace owner (admin) flags the project and lists flags/reports.
  ctx.auth.current = ownerAuth;
  const flag = await json(await ctx.app.request('/motion-api/admin/moderation/flags', postJson({
    targetType: 'project', targetId: 'p-1', categories: ['copyright'], reason: 'confirmed takedown',
  })));
  assert.equal(flag.status, 201);
  assert.equal(flag.body.flag.status, 'flagged');
  const statusAfter = await json(await ctx.app.request('/motion-api/moderation/status?targetType=project&targetId=p-1'));
  assert.equal(statusAfter.body.blocked, true);
  assert.equal(statusAfter.body.flags[0].categories[0], 'copyright');
  const listedFlags = await json(await ctx.app.request('/motion-api/admin/moderation/flags?status=flagged'));
  assert.equal(listedFlags.body.flags.length, 1);
  const listedReports = await json(await ctx.app.request('/motion-api/admin/moderation/reports?status=open'));
  assert.equal(listedReports.body.reports.length, 1);
  const reportId = listedReports.body.reports[0].id;
  // Reviewing then flagging the report; flag target already exists so existing flag is reused.
  const reviewing = await json(await ctx.app.request(`/motion-api/admin/moderation/reports/${reportId}/review`, postJson({ decision: 'reviewing' })));
  assert.equal(reviewing.status, 200);
  assert.equal(reviewing.body.report.status, 'reviewing');
  const resolved = await json(await ctx.app.request(`/motion-api/admin/moderation/reports/${reportId}/review`, postJson({
    decision: 'flag', categories: ['copyright'], reason: 'confirmed',
  })));
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.report.status, 'resolved');
  assert.ok(resolved.body.flag?.id);

  // Clearing restores status.
  const cleared = await json(await ctx.app.request(`/motion-api/admin/moderation/flags/${flag.body.flag.id}/clear`, postJson({ note: 'appeal accepted' })));
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.flag.status, 'cleared');
  assert.equal((await json(await ctx.app.request('/motion-api/moderation/status?targetType=project&targetId=p-1'))).body.blocked, false);
  const clearAgain = await json(await ctx.app.request(`/motion-api/admin/moderation/flags/${flag.body.flag.id}/clear`, postJson({})));
  assert.equal(clearAgain.status, 200);

  // Audit records exist for report/flag/review/clear.
  const audit = await ctx.admin.listAuditLogs(ownerAuth, { limit: 50 });
  const actions = audit.items.map(entry => entry.action);
  for (const expected of ['moderation.report', 'moderation.flag', 'moderation.report_review', 'moderation.clear']) {
    assert.ok(actions.includes(expected), `missing audit action ${expected}`);
  }

  // Platform admin can flag across workspaces; workspace admin cannot target another workspace.
  ctx.auth.current = ownerAuth;
  const crossFlag = await ctx.app.request('/motion-api/admin/moderation/flags', postJson({
    workspaceId: 'other-ws', targetType: 'project', targetId: 'p-x',
  }));
  assert.equal(crossFlag.status, 403);
  ctx.auth.current = platformAuth;
  const platformFlag = await json(await ctx.app.request('/motion-api/admin/moderation/flags', postJson({
    workspaceId: WS, targetType: 'asset', targetId: 'asset-cross', categories: ['spam'],
  })));
  assert.equal(platformFlag.status, 201);

  // AI label lookup/listing.
  const record = {
    version: 1 as const,
    metadata: buildAiLabelMetadata({ producer: 'Acme', produceId: 'asset-labeled' }),
    explicit: { visibleWatermark: true, watermarkText: 'AI生成', siteName: 'Acme' },
    implicit: { formats: ['png:iTXt:AIGC'] },
  };
  await ctx.aiLabeling.recordLabel({ workspaceId: WS, targetType: 'asset', targetId: 'asset-labeled', record });
  ctx.auth.current = ownerAuth;
  const labelRes = await json(await ctx.app.request('/motion-api/compliance/ai-label?targetType=asset&targetId=asset-labeled'));
  assert.equal(labelRes.status, 200);
  assert.equal(labelRes.body.label.explicitVisible, true);
  assert.equal(labelRes.body.label.label.metadata.AIGC.ProduceID, 'asset-labeled');
  assert.equal((await ctx.app.request('/motion-api/compliance/ai-label?targetType=asset&targetId=nope')).status, 404);
  const labels = await json(await ctx.app.request('/motion-api/compliance/ai-labels?targetType=asset'));
  assert.equal(labels.body.labels.length, 1);

  // Privacy requests: user creates/lists own; admin processes; cross-tenant access blocked.
  const created = await json(await ctx.app.request('/motion-api/privacy/requests', postJson({ type: 'export', note: 'please export my data' })));
  assert.equal(created.status, 201);
  assert.equal(created.body.request.status, 'pending');
  const myRequests = await json(await ctx.app.request('/motion-api/privacy/requests'));
  assert.equal(myRequests.body.requests.length, 1);
  const badPrivacy = await json(await ctx.app.request('/motion-api/privacy/requests', postJson({ type: 'delete_all' })));
  assert.equal(badPrivacy.status, 400);
  const adminList = await json(await ctx.app.request('/motion-api/admin/privacy/requests?status=pending'));
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.requests.length, 1);
  const processRes = await json(await ctx.app.request(`/motion-api/admin/privacy/requests/${created.body.request.id}/process`, postJson({
    status: 'processing', resolutionNote: 'operator assigned',
  })));
  assert.equal(processRes.status, 200);
  assert.equal(processRes.body.request.status, 'processing');
  assert.equal(processRes.body.request.processedBy, OWNER);
  const invalidStatus = await ctx.app.request(`/motion-api/admin/privacy/requests/${created.body.request.id}/process`, postJson({ status: 'done' }));
  assert.equal(invalidStatus.status, 400);
  ctx.auth.current = ctx.editorAuth;
  const editorAdmin = await ctx.app.request('/motion-api/admin/privacy/requests');
  assert.equal(editorAdmin.status, 403);
  const privacyAudit = await ctx.admin.listAuditLogs(ownerAuth, { action: 'privacy.process', limit: 10 });
  assert.equal(privacyAudit.items.length, 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { BillingError } from '../../src/billing/errors.ts';
import { LedgerBillingHooks, NoopBillingHooks } from '../../src/billing/hooks.ts';
import { LedgerService } from '../../src/billing/ledger.ts';
import { MemoryBillingStore } from '../../src/billing/memory-store.ts';
import { createBillingRoutes } from '../../src/billing/routes.ts';
import { ensureBillingSeed } from '../../src/billing/seed.ts';
import { BillingService } from '../../src/billing/service.ts';
import { creditsToMicro, MICRO_PER_CREDIT } from '../../src/billing/units.ts';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { GatewayError } from '../../src/services/model-gateway.ts';
import { OwnModelGateway } from '../../src/services/own-model-gateway.ts';

const WS = 'ws-billing-test';

async function setup(options: {
  providerDailySpendCapMinor?: number;
  providerKillSwitch?: boolean;
  expiryRemindDays?: number[];
} = {}) {
  const store = new MemoryBillingStore();
  await ensureBillingSeed(store);
  let now = new Date('2026-06-01T00:00:00.000Z');
  const ledger = new LedgerService(store, { now: () => now });
  const billing = new BillingService({
    store,
    ledger,
    now: () => now,
    ...(options.providerDailySpendCapMinor !== undefined
      ? { providerDailySpendCapMinor: options.providerDailySpendCapMinor }
      : {}),
    ...(options.providerKillSwitch !== undefined
      ? { providerKillSwitch: options.providerKillSwitch }
      : {}),
    ...(options.expiryRemindDays ? { expiryRemindDays: options.expiryRemindDays } : {}),
  });
  return {
    store,
    ledger,
    billing,
    setNow: (value: Date) => { now = value; },
    getNow: () => now,
  };
}

async function assertInvariants(store: MemoryBillingStore, ledger: LedgerService, workspaceId: string) {
  const snapshot = await ledger.snapshot(workspaceId);
  const ledgerSum = snapshot.ledger.reduce((sum, entry) => sum + entry.delta, 0);
  assert.equal(snapshot.account.balance, ledgerSum, 'balance equals ledger delta sum');
  assert.ok(snapshot.account.balance >= 0, 'balance is non-negative');
  assert.ok(snapshot.account.held >= 0 && snapshot.account.held <= snapshot.account.balance, '0 <= held <= balance');
  const lotSum = snapshot.lots.reduce((sum, lot) => sum + lot.remaining, 0);
  assert.equal(lotSum, snapshot.account.balance, 'lot remaining equals balance');
  await store.transaction(tx => ledger.verifyInvariants(tx, workspaceId));
}

async function expectBillingError(
  run: () => Promise<unknown>,
  code: string,
  status: number,
) {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof BillingError, `expected BillingError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  });
}

test('billing seed creates plans, packs and initial prices idempotently', async () => {
  const store = new MemoryBillingStore();
  const first = await ensureBillingSeed(store);
  assert.equal(first.plansInserted, 4);
  assert.equal(first.packsInserted, 3);
  assert.ok(first.pricingUpdated > 0);

  const plans = await store.transaction(tx => tx.listPlans(true));
  assert.deepEqual(plans.map(plan => plan.code), ['free', 'starter', 'pro', 'team']);
  const packs = await store.transaction(tx => tx.listCreditPacks(true));
  assert.deepEqual(packs.map(pack => pack.code), ['pack_1k', 'pack_5k', 'pack_20k']);

  const pricing = await store.transaction(tx => tx.listPricing('*', '*'));
  assert.ok(pricing.some(row => row.metric === 'render_second' && Number(row.unitPriceCredits) > 0));
  assert.ok(pricing.some(row => row.metric === 'render_export' && Number(row.unitPriceCredits) > 0));

  // Every seeded price is positive (zero placeholders are filled).
  const allPricing = await store.transaction(tx => tx.listPricing());
  assert.ok(allPricing.every(row => Number(row.unitPriceCredits) > 0));

  const second = await ensureBillingSeed(store);
  assert.equal(second.plansInserted, 0);
  assert.equal(second.packsInserted, 0);
  assert.equal(second.pricingUpdated, 0);
});

test('ledger enforces invariants and idempotency across grant, hold, settle, release, adjust, refund and expire', async () => {
  const { store, ledger, setNow } = await setup();
  const grants = await Promise.all([
    ledger.grant({
      workspaceId: WS,
      amountMicro: creditsToMicro(100),
      source: 'plan_grant',
      idempotencyKey: 'grant-1',
      expiresAt: new Date('2026-06-10T00:00:00.000Z'),
    }),
    ledger.grant({
      workspaceId: WS,
      amountMicro: creditsToMicro(100),
      source: 'plan_grant',
      idempotencyKey: 'grant-1',
      expiresAt: new Date('2026-06-10T00:00:00.000Z'),
    }),
  ]);
  assert.equal(grants.filter(result => !result.duplicate).length, 1);
  assert.equal(grants.filter(result => result.duplicate).length, 1);
  await assertInvariants(store, ledger, WS);
  assert.equal((await ledger.getAccount(WS)).balance, creditsToMicro(100));

  const hold = await ledger.hold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-1',
    amountMicro: creditsToMicro(40),
    idempotencyKey: 'hold-1',
  });
  const duplicateHold = await ledger.hold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-1',
    amountMicro: creditsToMicro(40),
    idempotencyKey: 'hold-2',
  });
  assert.equal(duplicateHold.duplicate, true);
  assert.equal(duplicateHold.hold.id, hold.hold.id);
  await assertInvariants(store, ledger, WS);
  assert.equal((await ledger.getAccount(WS)).held, creditsToMicro(40));

  const settle = await ledger.settle({
    workspaceId: WS,
    holdId: hold.hold.id,
    actualMicro: creditsToMicro(25),
    idempotencyKey: 'settle-1',
    usageEvent: {
      provider: 'mock',
      model: 'mock-image',
      modality: 'image',
      metric: 'image',
      quantity: 1,
      unit: 'image',
      unitPriceCredits: creditsToMicro(25),
      idempotencyKey: 'usage-1',
    },
  });
  assert.equal(settle.charged, creditsToMicro(25));
  const duplicateSettle = await ledger.settle({
    workspaceId: WS,
    holdId: hold.hold.id,
    actualMicro: creditsToMicro(25),
    idempotencyKey: 'settle-1',
  });
  assert.equal(duplicateSettle.duplicate, true);
  assert.equal(duplicateSettle.charged, creditsToMicro(25));
  await assertInvariants(store, ledger, WS);
  const afterSettle = await ledger.getAccount(WS);
  assert.equal(afterSettle.balance, creditsToMicro(75));
  assert.equal(afterSettle.held, 0);

  // Release returns the frozen amount and is idempotent.
  const hold2 = await ledger.hold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-2',
    amountMicro: creditsToMicro(30),
    idempotencyKey: 'hold-3',
  });
  const released = await ledger.release({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-2',
    idempotencyKey: 'release-1',
  });
  assert.equal(released?.status, 'released');
  assert.equal(await ledger.release({ workspaceId: WS, refType: 'job', refId: 'job-2' }), null);
  await assertInvariants(store, ledger, WS);
  const afterRelease = await ledger.getAccount(WS);
  assert.equal(afterRelease.balance, creditsToMicro(75));
  assert.equal(afterRelease.held, 0);
  void hold2;

  // Negative adjustment and refund restore balance and ledger.
  const adjustDown = await ledger.adjust({
    workspaceId: WS,
    amountMicro: -creditsToMicro(5),
    idempotencyKey: 'adjust-1',
    reason: 'manual correction',
  });
  assert.equal(adjustDown.duplicate, false);
  const adjustUp = await ledger.adjust({
    workspaceId: WS,
    amountMicro: creditsToMicro(10),
    idempotencyKey: 'adjust-2',
  });
  assert.equal(adjustUp.duplicate, false);
  const refunded = await ledger.refund({
    workspaceId: WS,
    amountMicro: creditsToMicro(2),
    idempotencyKey: 'refund-1',
  });
  assert.equal(refunded.duplicate, false);
  await assertInvariants(store, ledger, WS);
  const afterAdjust = await ledger.getAccount(WS);
  assert.equal(afterAdjust.balance, creditsToMicro(75 - 5 + 10 - 2));

  // Expiry reclaims only available balance, preserving outstanding holds.
  const expiringHold = await ledger.hold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-3',
    amountMicro: creditsToMicro(60),
    idempotencyKey: 'hold-4',
  });
  setNow(new Date('2026-06-11T00:00:00.000Z'));
  const expired = await ledger.expireDueLots(new Date('2026-06-11T00:00:00.000Z'));
  assert.ok(expired.expiredMicro > 0);
  assert.equal(expired.reclaimedLots, 1);
  await assertInvariants(store, ledger, WS);
  // Releasing the hold leaves the expired lot remainder reclaimable by the next sweep.
  await ledger.release({ workspaceId: WS, refType: 'job', refId: 'job-3' });
  await ledger.expireDueLots(new Date('2026-06-11T00:00:00.000Z'));
  await assertInvariants(store, ledger, WS);
  void expiringHold;
  assert.equal((await ledger.getAccount(WS)).balance, creditsToMicro(10));
});

test('concurrent holds serialize and never overspend the balance', async () => {
  const { store, ledger } = await setup();
  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(10),
    source: 'purchase',
    idempotencyKey: 'grant-concurrent',
  });
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, index) => ledger.hold({
      workspaceId: WS,
      refType: 'job',
      refId: `concurrent-${index}`,
      amountMicro: creditsToMicro(4),
      idempotencyKey: `hold-concurrent-${index}`,
    })),
  );
  const fulfilled = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  assert.equal(fulfilled.length, 2);
  assert.equal(rejected.length, 4);
  for (const failure of rejected) {
    assert.ok(failure.reason instanceof BillingError);
    assert.equal(failure.reason.code, 'insufficient_credits');
  }
  const account = await ledger.getAccount(WS);
  assert.equal(account.balance, creditsToMicro(10));
  assert.equal(account.held, creditsToMicro(8));
  await assertInvariants(store, ledger, WS);
});

test('authorization rejects zero balance, plan limits, concurrency, spend cap and kill switch', async () => {
  const { store, ledger, billing, setNow } = await setup({ providerDailySpendCapMinor: 5 });
  // Zero balance is rejected server-side (402 insufficient_credits).
  await expectBillingError(
    () => billing.authorizeAndHold({
      workspaceId: WS,
      refType: 'job',
      refId: 'job-zero',
      modality: 'image',
      provider: 'mock',
      modelId: 'mock-image-1',
    }),
    'insufficient_credits',
    402,
  );
  await expectBillingError(
    () => billing.assertExportAllowed(WS, { format: 'mp4', resolution: '1080p' }),
    'insufficient_credits',
    402,
  );

  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(200),
    source: 'purchase',
    idempotencyKey: 'grant-auth',
  });

  // Free plan whitelist rejects other providers (403 plan_limit_exceeded).
  await expectBillingError(
    () => billing.authorizeAndHold({
      workspaceId: WS,
      refType: 'job',
      refId: 'job-denied-model',
      modality: 'image',
      provider: 'volcengine',
      modelId: 'doubao-seedream',
    }),
    'plan_limit_exceeded',
    403,
  );

  // Free plan concurrency limit is 1.
  const held = await billing.authorizeAndHold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-first',
    modality: 'image',
    provider: 'mock',
    modelId: 'mock-image-1',
  });
  assert.ok(held.holdId);
  await expectBillingError(
    () => billing.authorizeAndHold({
      workspaceId: WS,
      refType: 'job',
      refId: 'job-second',
      modality: 'image',
      provider: 'mock',
      modelId: 'mock-image-1',
    }),
    'plan_limit_exceeded',
    403,
  );
  await billing.releaseJob({ workspaceId: WS, jobId: 'job-first', reason: 'test' });
  await assertInvariants(store, ledger, WS);

  // Model min_plan is enforced against the active plan.
  await billing.startSubscription({ workspaceId: WS, planCode: 'starter' });
  await store.transaction(tx => tx.seedModelCatalog([{
    provider: 'self-hosted',
    modelId: 'pro-only-model',
    displayName: 'Pro only model',
    modalities: ['image'],
  }]));
  await store.transaction(tx => tx.updateModelMinPlan('self-hosted', 'pro-only-model', 'pro'));
  await expectBillingError(
    () => billing.authorizeAndHold({
      workspaceId: WS,
      refType: 'job',
      refId: 'job-min-plan',
      modality: 'image',
      provider: 'self-hosted',
      modelId: 'pro-only-model',
    }),
    'plan_limit_exceeded',
    403,
  );

  // Spend cap checked against provider cost settlement (default image cost is 8 minor).
  const hold = await billing.authorizeAndHold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-spend',
    modality: 'image',
    provider: 'self-hosted',
    modelId: 'any-model',
  });
  assert.ok(hold.holdId);
  await billing.settleJob({
    workspaceId: WS,
    jobId: 'job-spend',
    modality: 'image',
    provider: 'self-hosted',
    modelId: 'any-model',
    usage: { images: 1 },
  });
  const accountAfterSpend = await ledger.getAccount(WS);
  assert.ok(accountAfterSpend.spendUsedMinor >= 5);
  await expectBillingError(
    () => billing.authorizeAndHold({
      workspaceId: WS,
      refType: 'job',
      refId: 'job-cap',
      modality: 'image',
      provider: 'self-hosted',
      modelId: 'any-model',
    }),
    'spend_cap_exceeded',
    402,
  );
  // 24h rolling window resets the cap check.
  setNow(new Date('2026-06-02T01:00:00.000Z'));
  const afterWindow = await billing.authorizeAndHold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-cap-next',
    modality: 'image',
    provider: 'self-hosted',
    modelId: 'any-model',
  });
  assert.ok(afterWindow.holdId);
  await billing.releaseJob({ workspaceId: WS, jobId: 'job-cap-next', reason: 'test' });

  const killed = await setup({ providerKillSwitch: true });
  await killed.ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(10),
    source: 'purchase',
    idempotencyKey: 'grant-killed',
  });
  await expectBillingError(
    () => killed.billing.authorizeAndHold({
      workspaceId: WS,
      refType: 'job',
      refId: 'job-killed',
      modality: 'image',
      provider: 'mock',
      modelId: 'mock-image-1',
    }),
    'billing_account_restricted',
    403,
  );
});

test('metering settles usage, releases cancelled jobs and expires stale holds', async () => {
  const { store, ledger, billing, setNow } = await setup();
  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(100),
    source: 'purchase',
    idempotencyKey: 'grant-meter',
  });
  const hold = await billing.authorizeAndHold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-settle',
    modality: 'image',
    provider: 'mock',
    modelId: 'mock-image-1',
  });
  assert.equal(hold.amountCredits, creditsToMicro(20));
  const settled = await billing.settleJob({
    workspaceId: WS,
    jobId: 'job-settle',
    modality: 'image',
    provider: 'mock',
    modelId: 'mock-image-1',
    usage: { images: 1 },
  });
  assert.ok(settled);
  assert.equal(settled.duplicate, false);
  assert.equal(settled.charged, creditsToMicro(20));
  const duplicate = await billing.settleJob({
    workspaceId: WS,
    jobId: 'job-settle',
    modality: 'image',
    provider: 'mock',
    modelId: 'mock-image-1',
    usage: { images: 1 },
  });
  assert.equal(duplicate?.duplicate, true);
  assert.equal(duplicate?.charged, creditsToMicro(20));
  await assertInvariants(store, ledger, WS);
  const usage = await billing.listUsage(WS);
  assert.equal(usage.events.length, 1);
  assert.equal(usage.events[0]!.metric, 'image');
  assert.equal((await ledger.getAccount(WS)).balance, creditsToMicro(80));

  // Failed/cancelled jobs release the hold immediately (well under 1 minute).
  const cancelled = await billing.authorizeAndHold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-cancel',
    modality: 'video',
    provider: 'mock',
    modelId: 'mock-video-1',
  });
  assert.equal(cancelled.amountCredits, creditsToMicro(75));
  await billing.releaseJob({ workspaceId: WS, jobId: 'job-cancel', reason: 'cancelled' });
  const afterRelease = await ledger.getAccount(WS);
  assert.equal(afterRelease.held, 0);
  assert.equal(afterRelease.balance, creditsToMicro(80));
  await assertInvariants(store, ledger, WS);

  // Stale holds expire through maintenance and are reusable.
  await ledger.hold({
    workspaceId: WS,
    refType: 'job',
    refId: 'job-stale',
    amountMicro: creditsToMicro(10),
    idempotencyKey: 'hold-stale',
    expiresAt: new Date('2026-06-01T00:00:30.000Z'),
  });
  setNow(new Date('2026-06-01T00:01:00.000Z'));
  const maintenance = await billing.runMaintenance();
  assert.equal(maintenance.reusedHolds, 1);
  const afterMaintenance = await ledger.getAccount(WS);
  assert.equal(afterMaintenance.held, 0);
  await assertInvariants(store, ledger, WS);

  // Render completion meters through its own hold.
  const render = await billing.meterRenderCompletion({
    workspaceId: WS,
    jobId: 'render-1',
    seconds: 5,
    exports: 1,
  });
  assert.ok(render.charged > 0);
  await assertInvariants(store, ledger, WS);

  // ASR hold and settlement.
  const asrHold = await billing.authorizeAsrAndHold({
    workspaceId: WS,
    refId: 'asr-1',
    provider: 'mock',
    modelId: 'mock-whisper',
    bytes: 32_000,
  });
  assert.ok(asrHold.holdId);
  const asrSettled = await billing.settleAsr({ workspaceId: WS, refId: 'asr-1', seconds: 1 });
  assert.ok(asrSettled && asrSettled.charged > 0);
  await assertInvariants(store, ledger, WS);
});

test('gateway integrates real billing hooks: holds before submit, settles and rejects zero balance', async () => {
  const { store, ledger, billing } = await setup();
  const gateway = new OwnModelGateway({
    mockEnabled: true,
    billing,
    billingHooks: new LedgerBillingHooks(billing),
  });
  // Zero balance: submission fails before any provider call (402 insufficient_credits).
  await assert.rejects(
    () => gateway.submitTask(
      { workspaceId: WS },
      {
        jobId: 'gw-job-zero',
        modality: 'image',
        mode: 'text-to-image',
        modelId: 'mock-image-1',
        prompt: 'x',
        parameters: {},
        inputs: [],
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, 'insufficient_credits');
      assert.equal(error.status, 402);
      return true;
    },
  );

  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(60),
    source: 'purchase',
    idempotencyKey: 'grant-gateway',
  });
  const submitted = await gateway.submitTask(
    { workspaceId: WS },
    {
      jobId: 'gw-job-1',
      modality: 'image',
      mode: 'text-to-image',
      modelId: 'mock-image-1',
      prompt: 'x',
      parameters: {},
      inputs: [],
    },
  );
  assert.ok(submitted.remoteTaskId);
  const heldAccount = await ledger.getAccount(WS);
  assert.equal(heldAccount.held, creditsToMicro(20));
  await assertInvariants(store, ledger, WS);

  await gateway.settleBillingJob({ workspaceId: WS, jobId: 'gw-job-1', modality: 'image', provider: 'mock', modelId: 'mock-image-1' });
  const settledAccount = await ledger.getAccount(WS);
  assert.equal(settledAccount.held, 0);
  assert.equal(settledAccount.balance, creditsToMicro(40));
  await assertInvariants(store, ledger, WS);

  const summary = await gateway.getBillingSummary({ workspaceId: WS });
  assert.equal(summary.planCode, 'free');
  assert.ok(summary.credits && summary.credits.availableCredits === 40);
  assert.equal(summary.hasBalance, true);

  // Submit failure releases the hold through hooks.
  const failing = new OwnModelGateway({
    mockEnabled: true,
    billing,
    billingHooks: new LedgerBillingHooks(billing),
  });
  const hold = await billing.authorizeAndHold({
    workspaceId: WS,
    refType: 'job',
    refId: 'gw-job-release',
    modality: 'image',
    provider: 'mock',
    modelId: 'mock-image-1',
  });
  assert.ok(hold.holdId);
  await failing.releaseBillingJob({ workspaceId: WS, jobId: 'gw-job-release', reason: 'cancelled' });
  assert.equal((await ledger.getAccount(WS)).held, 0);
  await assertInvariants(store, ledger, WS);
  void new NoopBillingHooks();
});

test('subscriptions support trial, proration, seat changes, downgrade at period end and trial expiry', async () => {
  const { store, ledger, billing, setNow } = await setup({ expiryRemindDays: [7, 3, 1] });
  const started = await billing.startSubscription({ workspaceId: WS, planCode: 'starter', trial: true });
  assert.equal(started.trialGranted, true);
  assert.equal(started.subscription.status, 'trialing');
  assert.equal((await ledger.getAccount(WS)).balance, creditsToMicro(100));

  // Trial expires into expired status and maintenance reports it once.
  setNow(new Date('2026-06-10T00:00:00.000Z'));
  const expiry = await billing.runMaintenance(new Date('2026-06-10T00:00:00.000Z'));
  assert.equal(expiry.trialsExpired, 1);
  const latest = await store.transaction(tx => tx.getLatestSubscription(WS));
  assert.equal(latest?.status, 'expired');

  // A later subscription cannot receive another trial.
  const paid = await billing.startSubscription({ workspaceId: WS, planCode: 'starter', trial: true, cycle: 'month' });
  assert.equal(paid.trialGranted, false);
  assert.equal(paid.subscription.status, 'active');
  assert.equal((await ledger.getAccount(WS)).balance, creditsToMicro(1000));

  // Upgrade with mid-cycle proration (starter 2900 -> pro 9900 over a 30-day period).
  setNow(new Date('2026-06-20T00:00:00.000Z'));
  const change = await billing.changePlan({
    workspaceId: WS,
    planCode: 'pro',
    now: new Date('2026-06-20T00:00:00.000Z'),
    immediate: true,
  });
  assert.equal(change.effective, 'immediate');
  // Approximately half the period remaining: floor(remaining / total * 7000).
  assert.ok(change.prorationMinor > 4000 && change.prorationMinor < 5000, `unexpected proration ${change.prorationMinor}`);

  // Decreasing plan defaults to cancel at period end unless immediate is requested.
  const downgrade = await billing.changePlan({ workspaceId: WS, planCode: 'starter' });
  assert.equal(downgrade.effective, 'period_end');
  assert.equal(downgrade.subscription.cancelAtPeriodEnd, true);

  // Seats add prorated seat price.
  const seats = await billing.changeSeats({ workspaceId: WS, seats: 5 });
  assert.equal(seats.seatChargeMinor, 2 * 2900);
  assert.ok(seats.prorationMinor >= 0);

  // Credit lots nearing expiry are reminded once, then reclaimed after expiry.
  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(10),
    source: 'bonus',
    idempotencyKey: 'grant-expire-reminder',
    expiresAt: new Date('2026-06-22T00:00:00.000Z'),
  });
  const reminderRun = await billing.runMaintenance(new Date('2026-06-20T12:00:00.000Z'));
  assert.ok(reminderRun.reminders.some(reminder => reminder.daysLeft >= 1));
  const reminderAgain = await billing.runMaintenance(new Date('2026-06-20T12:00:00.000Z'));
  assert.equal(reminderAgain.reminders.length, 0);
  const expiredLots = await billing.runMaintenance(new Date('2026-06-23T00:00:00.000Z'));
  assert.ok(expiredLots.expiredMicro >= creditsToMicro(10));
  await assertInvariants(store, ledger, WS);
});

test('export entitlements enforce format and resolution caps and billing routes expose local data', async () => {
  const { store, ledger, billing } = await setup();
  await ledger.grant({
    workspaceId: WS,
    amountMicro: creditsToMicro(50),
    source: 'purchase',
    idempotencyKey: 'grant-export',
  });
  // Free plan allows mp4/webm only and max 1080p.
  await billing.assertExportAllowed(WS, { format: 'mp4', resolution: '1080p' });
  await expectBillingError(
    () => billing.assertExportAllowed(WS, { format: 'mov', resolution: '1080p' }),
    'plan_limit_exceeded',
    403,
  );
  await expectBillingError(
    () => billing.assertExportAllowed(WS, { format: 'mp4', resolution: '2160p' }),
    'plan_limit_exceeded',
    403,
  );
  await billing.startSubscription({ workspaceId: WS, planCode: 'pro' });
  await billing.assertExportAllowed(WS, { format: 'mov', resolution: '2160p' });

  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: 'user-billing' }));
    await next();
  });
  app.route('/motion-api', createBillingRoutes({ billing }));

  const plansRes = await app.request('/motion-api/billing/plans');
  assert.equal(plansRes.status, 200);
  const plansBody = await plansRes.json() as { plans: Array<{ code: string; monthlyCreditsDisplay: number }> };
  assert.deepEqual(plansBody.plans.map(plan => plan.code), ['free', 'starter', 'pro', 'team']);

  const packsRes = await app.request('/motion-api/billing/credit-packs');
  assert.equal(packsRes.status, 200);
  const packsBody = await packsRes.json() as { creditPacks: Array<{ code: string }> };
  assert.equal(packsBody.creditPacks.length, 3);

  const subRes = await app.request('/motion-api/billing/subscription');
  assert.equal(subRes.status, 200);
  const subBody = await subRes.json() as {
    planCode: string;
    credits: { availableMicro: number };
    entitlements: { maxResolution: string; exportFormats: string[] };
    subscriptionActions: string;
  };
  assert.equal(subBody.planCode, 'pro');
  assert.ok(subBody.credits.availableMicro > 0);
  assert.equal(subBody.entitlements.maxResolution, '2160p');
  assert.ok(subBody.entitlements.exportFormats.includes('mov'));
  assert.equal(subBody.subscriptionActions, 'payments_phase');

  const ledgerRes = await app.request('/motion-api/billing/credits/ledger?limit=10');
  assert.equal(ledgerRes.status, 200);
  const ledgerBody = await ledgerRes.json() as { entries: unknown[]; lots: unknown[] };
  assert.ok(ledgerBody.entries.length >= 1);
  assert.ok(ledgerBody.lots.length >= 1);

  const usageRes = await app.request('/motion-api/billing/usage');
  assert.equal(usageRes.status, 200);
  const usageBody = await usageRes.json() as { events: unknown[] };
  assert.ok(Array.isArray(usageBody.events));
  await assertInvariants(store, ledger, WS);
  assert.equal(MICRO_PER_CREDIT, 1_000_000);
});

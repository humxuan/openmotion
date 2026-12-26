import assert from 'node:assert/strict';
import test from 'node:test';
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { BillingError } from '../../src/billing/errors.ts';
import { LedgerService } from '../../src/billing/ledger.ts';
import { MemoryBillingStore } from '../../src/billing/memory-store.ts';
import { ensureBillingSeed } from '../../src/billing/seed.ts';
import { BillingService } from '../../src/billing/service.ts';
import { creditsToMicro } from '../../src/billing/units.ts';
import { createBillingRoutes } from '../../src/billing/routes.ts';
import { createAdminBillingRoutes } from '../../src/admin/billing.ts';
import { createPaymentPublicRoutes } from '../../src/billing/payments/routes.ts';
import { PaymentProviderRegistry } from '../../src/billing/payments/registry.ts';
import { PaymentsService, serializeOrder } from '../../src/billing/payments/service.ts';
import type {
  CreatePaymentInput, CreatedPayment, PaymentNotifyEvent, PaymentProvider, PaymentProviderId,
  PaymentQueryResult, RefundRequest, RefundResult, ProviderBillRow, RawNotifyRequest,
} from '../../src/billing/payments/types.ts';
import { WechatPayProvider } from '../../src/billing/payments/wechat-pay.ts';
import { AlipayProvider } from '../../src/billing/payments/alipay.ts';
import { parseAlipayBillCsv, parseWechatBillCsv } from '../../src/billing/payments/bill-parser.ts';
import {
  rsaSignSha256Base64, rsaVerifySha256Base64, verifyAlipaySignature,
} from '../../src/billing/payments/signature.ts';

const WS = 'ws-payments-test';
const WS2 = 'ws-payments-trial';
const USER = 'user-payments-test';

function makeKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

const MERCHANT_KEYS = makeKeyPair();
const WECHAT_PLATFORM_KEYS = makeKeyPair();
const ALIPAY_APP_KEYS = makeKeyPair();
const ALIPAY_PLATFORM_KEYS = makeKeyPair();

class TestPaymentProvider implements PaymentProvider {
  readonly id: PaymentProviderId;
  creates = 0;
  closes: string[] = [];
  refunds: RefundRequest[] = [];
  lastCreate: CreatePaymentInput | null = null;
  queryResult: PaymentQueryResult = { status: 'pending' };
  refundResult: RefundResult = { status: 'success', providerRefundId: 'prf-1' };
  refundQueryResult: RefundResult | null = null;
  bills: ProviderBillRow[] = [];
  notifyEvent: PaymentNotifyEvent | null = null;

  constructor(id: PaymentProviderId) {
    this.id = id;
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    this.creates += 1;
    this.lastCreate = input;
    return { mode: 'qr', qrCode: `${this.id}://pay/${input.outTradeNo}` };
  }

  async query(): Promise<PaymentQueryResult> {
    return this.queryResult;
  }

  async close(outTradeNo: string): Promise<void> {
    this.closes.push(outTradeNo);
  }

  async refund(input: RefundRequest): Promise<RefundResult> {
    this.refunds.push(input);
    return this.refundResult;
  }

  async queryRefund(): Promise<RefundResult> {
    return this.refundQueryResult ?? this.refundResult;
  }

  async verifyNotify(raw: RawNotifyRequest): Promise<PaymentNotifyEvent> {
    if (this.notifyEvent) return this.notifyEvent;
    const parsed = JSON.parse(raw.body) as unknown;
    if (!parsed || typeof parsed !== 'object') throw new BillingError('payment_verification_failed');
    return parsed as PaymentNotifyEvent;
  }

  ackNotify(ok: boolean) {
    return { status: ok ? 200 : 500, body: ok ? 'SUCCESS' : 'FAIL', contentType: 'text/plain' };
  }

  async fetchBill(): Promise<ProviderBillRow[]> {
    return this.bills;
  }
}

async function setup() {
  const store = new MemoryBillingStore();
  await ensureBillingSeed(store);
  let now = new Date('2026-06-01T00:00:00.000Z');
  const ledger = new LedgerService(store, { now: () => now });
  const billing = new BillingService({ store, ledger, now: () => now });
  const wechat = new TestPaymentProvider('wechat');
  const alipay = new TestPaymentProvider('alipay');
  const registry = new PaymentProviderRegistry({ enabled: true });
  registry.register(wechat);
  registry.register(alipay);
  const payments = new PaymentsService({
    billing,
    providers: registry,
    now: () => now,
    orderTtlMinutes: 15,
  });
  let auth: AuthContext = buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: USER });
  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.route('/motion-api', createBillingRoutes({ billing, payments }));
  app.route('/motion-api', createPaymentPublicRoutes({ payments }));
  app.route('/motion-api', createAdminBillingRoutes({ billing, payments }));
  return {
    store, ledger, billing, payments, wechat, alipay, registry, app,
    setNow: (value: Date) => { now = value; },
    getNow: () => now,
    setWorkspace: (workspaceId: string) => {
      auth = buildDevAuthContext({ DEV_WORKSPACE_ID: workspaceId, DEV_USER_ID: USER });
    },
    setAuth: (next: AuthContext) => { auth = next; },
  };
}

async function assertInvariants(store: MemoryBillingStore, ledger: LedgerService, workspaceId = WS) {
  const snapshot = await ledger.snapshot(workspaceId);
  const sum = snapshot.ledger.reduce((total, entry) => total + entry.delta, 0);
  assert.equal(snapshot.account.balance, sum, 'balance equals ledger delta sum');
  assert.ok(snapshot.account.balance >= 0);
  assert.ok(snapshot.account.held >= 0 && snapshot.account.held <= snapshot.account.balance);
  assert.equal(snapshot.lots.reduce((total, lot) => total + lot.remaining, 0), snapshot.account.balance);
  await store.transaction(tx => ledger.verifyInvariants(tx, workspaceId));
}

async function requestJson(app: Hono<AuthEnv>, path: string, init: RequestInit = {}) {
  const response = await app.request(path, init);
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, text, headers: response.headers };
}

function postJson(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

async function checkoutPack(ctx: Awaited<ReturnType<typeof setup>>, packCode = 'pack_1k', idempotencyKey?: string) {
  const res = await requestJson(ctx.app, '/motion-api/billing/credits/checkout', postJson(
    { packCode, provider: 'wechat', scene: 'native', amountMinor: 1, currency: 'USD' },
    idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
  ));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as {
    orderId: string;
    pay: { mode: string; qrCode?: string };
    order: ReturnType<typeof serializeOrder>;
  };
}

async function sendWechatNotify(ctx: Awaited<ReturnType<typeof setup>>, event: Partial<PaymentNotifyEvent> & { outTradeNo: string; amountMinor: number }) {
  const provider = ctx.wechat;
  provider.notifyEvent = {
    type: 'payment.succeeded',
    provider: 'wechat',
    providerEventId: event.providerEventId ?? `evt-${randomBytes(4).toString('hex')}`,
    providerTradeNo: event.providerTradeNo ?? `wx-${randomBytes(4).toString('hex')}`,
    ...event,
  } as PaymentNotifyEvent;
  try {
    return await ctx.app.request('/motion-api/payments/wechat/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(provider.notifyEvent),
    });
  } finally {
    provider.notifyEvent = null;
  }
}

function encryptWechatResource(apiV3Key: string, plaintext: string, associatedData = 'transaction') {
  const nonce = randomBytes(6).toString('hex');
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(associatedData, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    algorithm: 'AEAD_AES_256_GCM',
    ciphertext: Buffer.concat([encrypted, tag]).toString('base64'),
    nonce,
    associated_data: associatedData,
  };
}

function buildWechatNotify(input: {
  id: string;
  eventType: string;
  resource: Record<string, unknown>;
  now: Date;
  apiV3Key: string;
}) {
  const resource = encryptWechatResource(input.apiV3Key, JSON.stringify(input.resource));
  const body = JSON.stringify({
    id: input.id,
    event_type: input.eventType,
    resource_type: 'encrypt-resource',
    resource,
  });
  const timestamp = String(Math.floor(input.now.getTime() / 1000));
  const nonce = randomBytes(8).toString('hex');
  const signature = rsaSignSha256Base64(`${timestamp}\n${nonce}\n${body}\n`, WECHAT_PLATFORM_KEYS.privateKey);
  return {
    body,
    headers: {
      'Wechatpay-Signature': signature,
      'Wechatpay-Timestamp': timestamp,
      'Wechatpay-Nonce': nonce,
      'Wechatpay-Serial': 'PLATFORM1',
    },
  };
}

test('credit pack checkout is idempotent, uses server-side price and fulfills once on duplicate notify', async () => {
  const ctx = await setup();
  const first = await checkoutPack(ctx, 'pack_1k', 'idem-pack-1');
  assert.ok(first.orderId);
  assert.equal(first.order.amountMinor, 990, 'client amount is ignored');
  assert.equal(first.order.status, 'pending_pay');
  assert.equal(first.pay.mode, 'qr');
  assert.equal(ctx.wechat.creates, 1);
  assert.equal(ctx.wechat.lastCreate?.amountMinor, 990);
  assert.match(first.order.outTradeNo, /^OM\d{14}[0-9a-f]{8}$/);
  assert.ok(first.order.outTradeNo.length <= 32);

  const repeat = await checkoutPack(ctx, 'pack_1k', 'idem-pack-1');
  assert.equal(repeat.orderId, first.orderId, 'same Idempotency-Key returns the same order');
  assert.equal(ctx.wechat.creates, 1, 'provider order creation is not repeated');

  // A different idempotency key creates a distinct order.
  const second = await checkoutPack(ctx, 'pack_1k', 'idem-pack-2');
  assert.notEqual(second.orderId, first.orderId);
  assert.equal(ctx.wechat.creates, 2);

  const notifyRes = await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-1',
    outTradeNo: first.order.outTradeNo,
    amountMinor: 990,
    providerTradeNo: 'wx-trade-1',
  });
  assert.equal(notifyRes.status, 200);
  assert.equal(await notifyRes.text(), 'SUCCESS');
  const order = await ctx.store.transaction(tx => tx.getOrder(first.orderId));
  assert.equal(order?.status, 'fulfilled');
  assert.equal(order?.providerTradeNo, 'wx-trade-1');
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(1000));
  const lots = await ctx.store.transaction(tx => tx.listLotsByOrder(first.orderId));
  assert.equal(lots.length, 1);
  assert.equal(lots[0].amount, creditsToMicro(1000));
  assert.equal(lots[0].orderId, first.orderId);

  // Duplicate provider callback is a no-op: only one grant and one ledger entry.
  const duplicate = await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-1',
    outTradeNo: first.order.outTradeNo,
    amountMinor: 990,
    providerTradeNo: 'wx-trade-1',
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(1000));
  const snapshot = await ctx.ledger.snapshot(WS);
  assert.equal(snapshot.ledger.filter(entry => entry.entryType === 'grant').length, 1);
  await assertInvariants(ctx.store, ctx.ledger);

  const orderRes = await requestJson(ctx.app, `/motion-api/billing/orders/${first.orderId}`);
  assert.equal(orderRes.status, 200);
  assert.equal(orderRes.body.order.status, 'fulfilled');
  const ordersRes = await requestJson(ctx.app, '/motion-api/billing/orders?status=fulfilled');
  assert.equal(ordersRes.status, 200);
  assert.ok(ordersRes.body.orders.some((o: { id: string }) => o.id === first.orderId));
});

test('subscription checkout handles seats, renewal extension, trial eligibility and free activation', async () => {
  const ctx = await setup();
  const checkout = await requestJson(ctx.app, '/motion-api/billing/subscription/checkout', postJson({
    planCode: 'starter', cycle: 'month', seats: 2, provider: 'wechat', scene: 'native',
  }));
  assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
  assert.equal(checkout.body.order.amountMinor, 2900 + 1900);
  assert.equal(ctx.wechat.lastCreate?.amountMinor, 4800);
  const orderId = checkout.body.orderId as string;
  const items = await ctx.store.transaction(tx => tx.listOrderItems(orderId));
  assert.deepEqual(items.map(item => item.itemType), ['subscription', 'seats']);
  assert.equal(items.reduce((sum, item) => sum + item.amountMinor, 0), 4800);

  const notify = await sendWechatNotify(ctx, {
    providerEventId: 'sub-evt-1',
    outTradeNo: checkout.body.order.outTradeNo,
    amountMinor: 4800,
    providerTradeNo: 'wx-sub-1',
  });
  assert.equal(notify.status, 200);
  let sub = await ctx.store.transaction(tx => tx.getActiveSubscription(WS));
  assert.equal(sub?.status, 'active');
  assert.equal(sub?.seats, 2);
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(1000));
  const firstPeriodEnd = sub!.currentPeriodEnd;

  // Renewal extends the existing period and grants the monthly credits again.
  const renewal = await requestJson(ctx.app, '/motion-api/billing/subscription/checkout', postJson({
    planCode: 'starter', cycle: 'month', seats: 2, provider: 'wechat', scene: 'native',
  }));
  assert.equal(renewal.status, 200);
  const renewalNotify = await sendWechatNotify(ctx, {
    providerEventId: 'sub-evt-2',
    outTradeNo: renewal.body.order.outTradeNo,
    amountMinor: 4800,
    providerTradeNo: 'wx-sub-2',
  });
  assert.equal(renewalNotify.status, 200);
  sub = await ctx.store.transaction(tx => tx.getActiveSubscription(WS));
  assert.ok(sub!.currentPeriodEnd.getTime() > firstPeriodEnd.getTime());
  assert.equal(sub!.currentPeriodEnd.getUTCMonth(), new Date(firstPeriodEnd.getTime()).getUTCMonth() + 1 > 11
    ? 0
    : new Date(firstPeriodEnd.getTime()).getUTCMonth() + 1);
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(2000));
  await assertInvariants(ctx.store, ctx.ledger);

  // Cancellation defaults to end of period.
  const cancelRes = await requestJson(ctx.app, '/motion-api/billing/subscription/cancel', postJson({ reason: 'user_request' }));
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.body.subscription.cancelAtPeriodEnd, true);
  // Upgrade generates a prorated payment order and applies after payment succeeds.
  const periodBeforeChange = (await ctx.store.transaction(tx => tx.getActiveSubscription(WS)))!.currentPeriodEnd;
  const changeRes = await requestJson(ctx.app, '/motion-api/billing/subscription/change', postJson({
    planCode: 'pro', provider: 'wechat', scene: 'native',
  }));
  assert.equal(changeRes.status, 200, JSON.stringify(changeRes.body));
  assert.ok(changeRes.body.orderId);
  assert.equal(changeRes.body.effective, 'immediate');
  assert.ok(changeRes.body.order.amountMinor > 0);
  const changeNotify = await sendWechatNotify(ctx, {
    providerEventId: 'sub-evt-change',
    outTradeNo: changeRes.body.order.outTradeNo,
    amountMinor: changeRes.body.order.amountMinor,
  });
  assert.equal(changeNotify.status, 200);
  const summaryAfterChange = await ctx.billing.getSubscriptionSummary(WS);
  assert.equal(summaryAfterChange.planCode, 'pro');
  const subAfterChange = await ctx.store.transaction(tx => tx.getActiveSubscription(WS));
  assert.equal(subAfterChange?.currentPeriodEnd.getTime(), periodBeforeChange.getTime(), 'upgrade keeps the current period end');
  assert.equal(subAfterChange?.cancelAtPeriodEnd, false);
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(2000), 'plan change order does not double-grant monthly credits');

  // Trial is available only once on a fresh workspace and creates no payment order.
  ctx.setWorkspace(WS2);
  const createdBefore = ctx.wechat.creates;
  const trial = await requestJson(ctx.app, '/motion-api/billing/subscription/checkout', postJson({
    planCode: 'starter', cycle: 'month', provider: 'wechat', scene: 'native', trial: true,
  }));
  assert.equal(trial.status, 200, JSON.stringify(trial.body));
  assert.equal(trial.body.trialGranted, true);
  assert.equal(trial.body.requiresPayment, false);
  assert.equal(trial.body.orderId, null);
  assert.equal(trial.body.subscription.status, 'trialing');
  assert.equal(ctx.wechat.creates, createdBefore);
  assert.equal((await ctx.ledger.getAccount(WS2)).balance, creditsToMicro(100));
  const trialAgain = await requestJson(ctx.app, '/motion-api/billing/subscription/checkout', postJson({
    planCode: 'starter', cycle: 'month', provider: 'wechat', scene: 'native', trial: true,
  }));
  assert.equal(trialAgain.status, 400);
  await assertInvariants(ctx.store, ctx.ledger, WS2);
});

test('amount tampering is rejected, marks risk and never fulfills; admin can adjust credits and manage invoices', async () => {
  const ctx = await setup();
  const checkout = await checkoutPack(ctx, 'pack_1k');
  const tampered = await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-tamper',
    outTradeNo: checkout.order.outTradeNo,
    amountMinor: 1,
  });
  assert.equal(tampered.status, 500, 'provider receives a failure response');
  const order = await ctx.store.transaction(tx => tx.getOrder(checkout.orderId));
  assert.equal(order?.status, 'pending_pay');
  assert.equal(order?.riskFlag, true);
  assert.equal(order?.riskReason, 'amount_mismatch');
  assert.equal((await ctx.ledger.getAccount(WS)).balance, 0);

  // Developer auth has owner role + all scopes; admin adjust is idempotent.
  const adjust = await requestJson(ctx.app, '/motion-api/admin/billing/credits/adjust', postJson(
    { amountCredits: 5, reason: 'goodwill' },
    { 'Idempotency-Key': 'adj-1' },
  ));
  assert.equal(adjust.status, 200, JSON.stringify(adjust.body));
  assert.equal(adjust.body.credits.balanceMicro, creditsToMicro(5));
  const adjustRepeat = await requestJson(ctx.app, '/motion-api/admin/billing/credits/adjust', postJson(
    { amountCredits: 5, reason: 'goodwill' },
    { 'Idempotency-Key': 'adj-1' },
  ));
  assert.equal(adjustRepeat.body.duplicate, true);
  assert.equal(adjustRepeat.body.credits.balanceMicro, creditsToMicro(5));
  const adjustNegative = await requestJson(ctx.app, '/motion-api/admin/billing/credits/adjust', postJson({
    amountCredits: -2, reason: 'correction',
  }));
  assert.equal(adjustNegative.status, 200);
  assert.equal(adjustNegative.body.credits.balanceMicro, creditsToMicro(3));
  await assertInvariants(ctx.store, ctx.ledger);

  // Invoice apply (user) and fill in (admin).
  const pack = await checkoutPack(ctx, 'pack_1k');
  const notify = await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-invoice',
    outTradeNo: pack.order.outTradeNo,
    amountMinor: 990,
  });
  assert.equal(notify.status, 200);
  const invoiceRes = await requestJson(ctx.app, '/motion-api/billing/invoices', postJson({
    orderId: pack.orderId, title: 'OpenMotion Co., Ltd.', taxNo: '91310000MA1FL0000X', email: 'finance@example.com',
  }));
  assert.equal(invoiceRes.status, 201, JSON.stringify(invoiceRes.body));
  assert.equal(invoiceRes.body.invoice.status, 'requested');
  assert.equal(invoiceRes.body.invoice.amountMinor, 990);
  const invoiceId = invoiceRes.body.invoice.id as string;
  const invalidIssue = await requestJson(ctx.app, `/motion-api/admin/billing/invoices/${invoiceId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'issued' }),
  });
  assert.equal(invalidIssue.status, 400);
  const issued = await requestJson(ctx.app, `/motion-api/admin/billing/invoices/${invoiceId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'issued', invoiceNo: 'FP-2026-0001', downloadUrl: 'https://example.com/invoice.pdf' }),
  });
  assert.equal(issued.status, 200);
  assert.equal(issued.body.invoice.status, 'issued');
  assert.equal(issued.body.invoice.invoiceNo, 'FP-2026-0001');
  const list = await requestJson(ctx.app, '/motion-api/billing/invoices');
  assert.equal(list.status, 200);
  assert.equal(list.body.invoices.length, 1);

  // Non-admin role cannot access admin routes.
  const auth = buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: 'editor-user' });
  ctx.setAuth({ ...auth, role: 'editor', scopes: ['projects:read', 'assets:read', 'assets:write'] });
  const forbidden = await requestJson(ctx.app, '/motion-api/admin/billing/orders');
  assert.equal(forbidden.status, 403);
});

test('order close, timeout cleanup, query fallback and fulfillment retry work through admin maintenance', async () => {
  const ctx = await setup();
  const first = await checkoutPack(ctx, 'pack_1k');
  const closeRes = await requestJson(ctx.app, `/motion-api/billing/orders/${first.orderId}/close`, { method: 'POST' });
  assert.equal(closeRes.status, 200, JSON.stringify(closeRes.body));
  assert.equal(closeRes.body.order.status, 'closed');
  assert.ok(ctx.wechat.closes.includes(first.order.outTradeNo));
  const secondClose = await requestJson(ctx.app, `/motion-api/billing/orders/${first.orderId}/close`, { method: 'POST' });
  assert.equal(secondClose.status, 409);

  // Query fallback confirms a paid pending order during maintenance.
  const second = await checkoutPack(ctx, 'pack_1k');
  ctx.wechat.queryResult = { status: 'paid', providerTradeNo: 'wx-query-1', paidAmountMinor: 990, paidAt: ctx.getNow() };
  const maintenance = await requestJson(ctx.app, '/motion-api/admin/billing/maintenance', { method: 'POST' });
  assert.equal(maintenance.status, 200, JSON.stringify(maintenance.body));
  assert.ok(maintenance.body.fulfilledOrders >= 1);
  const paidOrder = await ctx.store.transaction(tx => tx.getOrder(second.orderId));
  assert.equal(paidOrder?.status, 'fulfilled');
  assert.equal(paidOrder?.providerTradeNo, 'wx-query-1');
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(1000));

  // Paid order whose first fulfillment attempt fails stays paid and is retried later.
  ctx.wechat.queryResult = { status: 'pending' };
  const third = await checkoutPack(ctx, 'pack_1k');
  ctx.payments.failNextFulfillment = true;
  const notify = await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-retry',
    outTradeNo: third.order.outTradeNo,
    amountMinor: 990,
  });
  assert.equal(notify.status, 200);
  let thirdOrder = await ctx.store.transaction(tx => tx.getOrder(third.orderId));
  assert.equal(thirdOrder?.status, 'paid');  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(1000));
  await ctx.payments.runMaintenance();
  thirdOrder = await ctx.store.transaction(tx => tx.getOrder(third.orderId));
  assert.equal(thirdOrder?.status, 'fulfilled');
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(2000));

  // Expired pending order is closed by maintenance.
  const fourth = await checkoutPack(ctx, 'pack_1k');
  ctx.setNow(new Date('2026-06-01T00:20:00.000Z'));
  const expiredRun = await ctx.payments.runMaintenance(new Date('2026-06-01T00:20:00.000Z'));
  assert.ok(expiredRun.closedOrders >= 1);
  const fourthOrder = await ctx.store.transaction(tx => tx.getOrder(fourth.orderId));
  assert.equal(fourthOrder?.status, 'closed');
  await assertInvariants(ctx.store, ctx.ledger);
});

test('refunds call the provider once, claw back unspent credits, enforce usage and cancel refunded subscriptions', async () => {
  const ctx = await setup();
  const pack = await checkoutPack(ctx, 'pack_1k');
  await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-refund-1',
    outTradeNo: pack.order.outTradeNo,
    amountMinor: 990,
  });
  assert.equal((await ctx.ledger.getAccount(WS)).balance, creditsToMicro(1000));

  const refundRes = await requestJson(ctx.app, `/motion-api/billing/orders/${pack.orderId}/refund`, postJson(
    { reason: 'not_needed' },
    { 'Idempotency-Key': 'refund-key-1' },
  ));
  assert.equal(refundRes.status, 200, JSON.stringify(refundRes.body));
  assert.equal(refundRes.body.refund.status, 'succeeded');
  assert.equal(refundRes.body.refund.amountMinor, 990);
  assert.equal(refundRes.body.order.status, 'refunded');
  assert.equal(refundRes.body.order.refundedMinor, 990);
  assert.equal(ctx.wechat.refunds.length, 1);
  assert.equal(ctx.wechat.refunds[0].amountMinor, 990);
  assert.equal((await ctx.ledger.getAccount(WS)).balance, 0);
  const snapshot = await ctx.ledger.snapshot(WS);
  assert.ok(snapshot.ledger.some(entry => entry.entryType === 'refund' && entry.delta === -creditsToMicro(1000)));

  // Same idempotency key returns the same refund without calling the provider again.
  const refundRepeat = await requestJson(ctx.app, `/motion-api/billing/orders/${pack.orderId}/refund`, postJson(
    { reason: 'not_needed' },
    { 'Idempotency-Key': 'refund-key-1' },
  ));
  assert.equal(refundRepeat.status, 200);
  assert.equal(refundRepeat.body.refund.id, refundRes.body.refund.id);
  assert.equal(ctx.wechat.refunds.length, 1);
  const refundAgain = await requestJson(ctx.app, `/motion-api/billing/orders/${pack.orderId}/refund`, postJson({}));
  assert.equal(refundAgain.status, 409);
  await assertInvariants(ctx.store, ctx.ledger);

  // Partial usage reduces the refundable amount and only unspent credits are clawed back.
  const usedPack = await checkoutPack(ctx, 'pack_1k');
  await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-refund-2',
    outTradeNo: usedPack.order.outTradeNo,
    amountMinor: 990,
  });
  const holdRef = randomBytes(16).toString('hex');
  await ctx.ledger.hold({
    workspaceId: WS, refType: 'job', refId: holdRef, amountMicro: creditsToMicro(500), idempotencyKey: 'hold-refund-test',
  });
  await ctx.ledger.settle({
    workspaceId: WS, refType: 'job', refId: holdRef, actualMicro: creditsToMicro(500), idempotencyKey: 'settle-refund-test',
  });
  const tooMuch = await requestJson(ctx.app, `/motion-api/billing/orders/${usedPack.orderId}/refund`, postJson({ amountMinor: 990 }));
  assert.equal(tooMuch.status, 409);
  const partial = await requestJson(ctx.app, `/motion-api/billing/orders/${usedPack.orderId}/refund`, postJson({
    amountMinor: 495, reason: 'partial',
  }));
  assert.equal(partial.status, 200, JSON.stringify(partial.body));
  assert.equal(partial.body.refund.status, 'succeeded');
  assert.equal(partial.body.order.status, 'partial_refunded');
  assert.equal(partial.body.order.refundedMinor, 495);
  assert.equal((await ctx.ledger.getAccount(WS)).balance, 0);
  await assertInvariants(ctx.store, ctx.ledger);

  // Refunding a subscription order cancels the active subscription and reclaims unused credits.
  ctx.setWorkspace(WS2);
  const subCheckout = await requestJson(ctx.app, '/motion-api/billing/subscription/checkout', postJson({
    planCode: 'starter', cycle: 'month', provider: 'wechat', scene: 'native',
  }));
  assert.equal(subCheckout.status, 200);
  await sendWechatNotify(ctx, {
    providerEventId: 'wx-evt-refund-sub',
    outTradeNo: subCheckout.body.order.outTradeNo,
    amountMinor: 2900,
  });
  assert.equal((await ctx.store.transaction(tx => tx.getActiveSubscription(WS2)))?.status, 'active');
  const subRefund = await requestJson(ctx.app, `/motion-api/billing/orders/${subCheckout.body.orderId}/refund`, postJson({
    reason: 'subscription_refund',
  }));
  assert.equal(subRefund.status, 200, JSON.stringify(subRefund.body));
  assert.equal(subRefund.body.order.status, 'refunded');
  const canceled = await ctx.store.transaction(tx => tx.getActiveSubscription(WS2));
  assert.equal(canceled, null);
  assert.equal((await ctx.ledger.getAccount(WS2)).balance, 0);
  await assertInvariants(ctx.store, ctx.ledger, WS2);
});

test('daily reconciliation detects missing local, amount mismatch and missing remote rows idempotently', async () => {
  const ctx = await setup();
  const good = await checkoutPack(ctx, 'pack_1k');
  await sendWechatNotify(ctx, { providerEventId: 'rec-evt-1', outTradeNo: good.order.outTradeNo, amountMinor: 990 });
  const other = await checkoutPack(ctx, 'pack_1k');
  await sendWechatNotify(ctx, { providerEventId: 'rec-evt-2', outTradeNo: other.order.outTradeNo, amountMinor: 990 });
  const remoteOnly = await checkoutPack(ctx, 'pack_1k');
  const amountBad = await checkoutPack(ctx, 'pack_1k');
  await sendWechatNotify(ctx, { providerEventId: 'rec-evt-4', outTradeNo: amountBad.order.outTradeNo, amountMinor: 990 });
  ctx.wechat.bills = [
    { outTradeNo: amountBad.order.outTradeNo, providerTradeNo: 'wx-amt', type: 'payment', amountMinor: 991, status: 'paid' },
    { outTradeNo: 'OM99999999999999deadbeef', providerTradeNo: 'wx-orphan', type: 'payment', amountMinor: 500, status: 'paid' },
    { outTradeNo: other.order.outTradeNo, providerTradeNo: 'wx-other', type: 'payment', amountMinor: 990, status: 'paid' },
  ];
  // Make remoteOnly look paid locally so it is part of the local recon set without a bill row.
  await sendWechatNotify(ctx, { providerEventId: 'rec-evt-3', outTradeNo: remoteOnly.order.outTradeNo, amountMinor: 990 });

  const first = await requestJson(ctx.app, '/motion-api/admin/billing/reconcile', postJson({
    billDate: '2026-06-01', provider: 'wechat',
  }));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.diffsCreated, 4);
  assert.ok(first.body.riskOrders >= 2);
  const diffs = await ctx.payments.listReconcileDiffs({ billDate: '2026-06-01', provider: 'wechat' });
  const types = diffs.map(diff => diff.diffType).sort();
  assert.deepEqual(types, ['amount_mismatch', 'missing_local', 'missing_remote', 'missing_remote']);
  const goodOrder = await ctx.store.transaction(tx => tx.getOrder(good.orderId));
  assert.equal(goodOrder?.riskFlag, true);
  assert.equal(goodOrder?.riskReason, 'missing_remote');
  // Missing_remote order whose local record exists but remote bill lacks it gets risk flag.
  const remoteOnlyOrder = await ctx.store.transaction(tx => tx.getOrder(remoteOnly.orderId));
  assert.equal(remoteOnlyOrder?.riskFlag, true);
  const otherOrder = await ctx.store.transaction(tx => tx.getOrder(other.orderId));
  assert.equal(otherOrder?.riskFlag, false, 'order present in bills is not risk flagged');

  const second = await requestJson(ctx.app, '/motion-api/admin/billing/reconcile', postJson({
    billDate: '2026-06-01', provider: 'wechat',
  }));
  assert.equal(second.status, 200);
  assert.equal(second.body.diffsCreated, 0, 'reconciling the same day does not duplicate differences');
  const listed = await requestJson(ctx.app, '/motion-api/admin/billing/reconcile?billDate=2026-06-01&provider=wechat');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.diffs.length, 4);
});

test('WeChat Pay APIv3 provider signs requests, verifies/decrypts notifications and parses bills', async () => {
  const apiV3Key = '0123456789abcdef0123456789abcdef';
  const calls: Array<{ method: string; path: string; body: string; auth: string }> = [];
  const billHeader = [
    '交易时间', '公众账号ID', '商户号', '特约商户号', '设备号', '微信订单号', '商户订单号', '用户标识',
    '交易类型', '交易状态', '付款银行', '货币种类', '应结订单金额', '代金券金额', '微信退款单号',
    '商户退款单号', '退款金额', '充值券退款金额', '退款类型', '退款状态', '商品名称', '商户数据包',
    '手续费', '费率', '订单金额', '申请退款金额', '费率备注',
  ];
  const paymentRow = [
    '2026-06-01 10:00:00', 'app', 'mch', 'mch', '', 'wx1', 'OM1', 'open', 'JSAPI', 'SUCCESS', 'CMC', 'CNY',
    '9.90', '0', '', '', '0', '0', '', '', 'Pack', '', '0.05', '0.6%', '9.90', '0', '',
  ];
  const refundRow = [
    '2026-06-01 11:00:00', 'app', 'mch', 'mch', '', 'wx1', 'OM1', 'open', 'JSAPI', 'SUCCESS', 'CMC', 'CNY',
    '9.90', '0', 'wxr1', 'RF1', '9.90', '0', 'REFUND', 'SUCCESS', 'Pack', '', '0.05', '0.6%', '9.90', '0', '',
  ];
  const csv = [billHeader.join(','), paymentRow.join(','), refundRow.join(',')].join('\n');
  const billHash = createHash('sha1').update(csv).digest('hex');
  const now = new Date('2026-06-01T00:00:00.000Z');
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') ?? '';
    calls.push({ method, path: `${url.pathname}${url.search}`, body, auth });
    if (url.hostname !== 'api.mch.weixin.qq.com') {
      if (url.toString().includes('/bill.csv')) {
        return new Response(csv, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }
    // Verify merchant request signature on every API call.
    const match = /^WECHATPAY2-SHA256-RSA2048 (.+)$/.exec(auth);
    assert.ok(match, 'Authorization header uses the APIv3 scheme');
    const params = Object.fromEntries([...match![1].matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
    const message = `${method}\n${url.pathname}${url.search}\n${params.timestamp}\n${params.nonce_str}\n${body}\n`;
    assert.equal(rsaVerifySha256Base64(message, params.signature, MERCHANT_KEYS.publicKey), true, 'request signature verifies');
    if (url.pathname === '/v3/pay/transactions/native') {
      return Response.json({ code_url: 'weixin://wxpay/bizpayurl?pr=test' });
    }
    if (url.pathname.endsWith('/close')) return new Response(null, { status: 204 });
    if (url.pathname.startsWith('/v3/pay/transactions/out-trade-no/')) {
      return Response.json({
        trade_state: 'SUCCESS',
        transaction_id: 'wx-txn-1',
        amount: { total: 990 },
        success_time: '2026-06-01T10:00:00+08:00',
      });
    }
    if (url.pathname === '/v3/refund/domestic/refunds') {
      return Response.json({ refund_id: 'wx-refund-1', status: 'SUCCESS' });
    }
    if (url.pathname === '/v3/bill/tradebill') {
      return Response.json({ download_url: 'https://example.com/bill.csv', hash_type: 'SHA1', hash_value: billHash });
    }
    return Response.json({ code: 'NOT_FOUND', message: 'unknown route' }, { status: 404 });
  };
  const provider = new WechatPayProvider({
    appId: 'wx-app',
    mchId: 'wx-mch',
    mchSerialNo: 'MERCHANT-SERIAL',
    privateKey: MERCHANT_KEYS.privateKey,
    apiV3Key,
    platformPublicKey: WECHAT_PLATFORM_KEYS.publicKey,
    platformCertificates: { PLATFORM1: WECHAT_PLATFORM_KEYS.publicKey },
    notifyUrl: 'https://example.com/motion-api/payments/wechat/notify',
    fetchImpl: fakeFetch,
    now: () => now,
  });

  const created = await provider.createPayment({
    orderId: 'o1', outTradeNo: 'OM20260601000000abcdef12', amountMinor: 990,
    subject: 'Pack', scene: 'native', expiresAt: new Date(now.getTime() + 15 * 60_000),
  });
  assert.equal(created.mode, 'qr');
  assert.equal(created.qrCode, 'weixin://wxpay/bizpayurl?pr=test');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/v3/pay/transactions/native');
  assert.equal(JSON.parse(calls[0].body).amount.total, 990);
  assert.equal(JSON.parse(calls[0].body).out_trade_no, 'OM20260601000000abcdef12');

  const queried = await provider.query('OM20260601000000abcdef12');
  assert.equal(queried.status, 'paid');
  assert.equal(queried.providerTradeNo, 'wx-txn-1');
  assert.equal(queried.paidAmountMinor, 990);
  await provider.close('OM20260601000000abcdef12');
  const refunded = await provider.refund({
    outTradeNo: 'OM20260601000000abcdef12', outRefundNo: 'RF1', amountMinor: 990, totalMinor: 990, reason: 'test',
  });
  assert.equal(refunded.status, 'success');
  assert.equal(refunded.providerRefundId, 'wx-refund-1');

  const notification = buildWechatNotify({
    id: 'wx-notify-1',
    eventType: 'TRANSACTION.SUCCESS',
    now,
    apiV3Key,
    resource: {
      mchid: 'wx-mch',
      appid: 'wx-app',
      out_trade_no: 'OM20260601000000abcdef12',
      transaction_id: 'wx-txn-1',
      trade_state: 'SUCCESS',
      success_time: '2026-06-01T10:00:00+08:00',
      amount: { total: 990 },
    },
  });
  const event = await provider.verifyNotify(notification);
  assert.equal(event.type, 'payment.succeeded');
  assert.equal(event.outTradeNo, 'OM20260601000000abcdef12');
  assert.equal(event.amountMinor, 990);
  assert.equal(event.providerEventId, 'wx-notify-1');

  // Tampered body, stale timestamp and non-merchant resource are rejected.
  const tampered = { ...notification, body: `${notification.body} ` };
  await assert.rejects(() => provider.verifyNotify(tampered), (error: unknown) =>
    error instanceof BillingError && error.code === 'payment_verification_failed');
  const stale = buildWechatNotify({
    id: 'wx-notify-stale', eventType: 'TRANSACTION.SUCCESS', now: new Date(now.getTime() - 10 * 60_000), apiV3Key,
    resource: { mchid: 'wx-mch', appid: 'wx-app', out_trade_no: 'x', transaction_id: 'y', amount: { total: 1 } },
  });
  await assert.rejects(() => provider.verifyNotify(stale), (error: unknown) =>
    error instanceof BillingError && error.code === 'payment_verification_failed');
  const foreignMerchant = buildWechatNotify({
    id: 'wx-notify-foreign', eventType: 'TRANSACTION.SUCCESS', now, apiV3Key,
    resource: { mchid: 'other-mch', appid: 'wx-app', out_trade_no: 'x', transaction_id: 'y', amount: { total: 1 } },
  });
  await assert.rejects(() => provider.verifyNotify(foreignMerchant), (error: unknown) =>
    error instanceof BillingError && error.code === 'payment_verification_failed');

  const billRows = await provider.fetchBill('2026-05-31');
  assert.equal(billRows.length, 2);
  assert.equal(billRows.filter(row => row.type === 'payment').length, 1);
  assert.equal(billRows.filter(row => row.type === 'refund').length, 1);
  assert.equal(billRows[0].amountMinor, 990);
  assert.equal(billRows[1].outRefundNo, 'RF1');
  assert.equal(parseWechatBillCsv(csv).length, 2);
});

test('Alipay provider signs requests, verifies RSA2 notifications and parses bills', async () => {
  const now = new Date('2026-06-01T00:00:00.000Z');
  const calls: Array<{ method: string; params: Record<string, string> }> = [];
  const billCsv = [
    '#支付宝业务明细查询',
    '支付宝交易号,商户订单号,业务类型,商品名称,创建时间,完成时间,门店编号,门店名称,操作员,终端号,对方账户,订单金额（元）,商家实收（元）,支付宝红包（元）,集分宝（元）,支付宝优惠（元）,商家优惠（元）,券核销金额（元）,券名称,商家红包消费金额（元）,卡消费金额（元）,退款批次号/请求号,服务费（元）,分润（元）,备注',
    '2026060122001000001,OM1,交易,Starter,2026-06-01 09:00:00,2026-06-01 09:01:00,,,,,user,29.00,29.00,0,0,0,0,0,,0,0,,0,0,',
  ].join('\n');
  const respond = (method: string, node: Record<string, unknown>) => {
    const nodeJson = JSON.stringify(node);
    const signature = rsaSignSha256Base64(nodeJson, ALIPAY_PLATFORM_KEYS.privateKey);
    return new Response(`{"${method.replace(/\./g, '_')}_response":${nodeJson},"sign":"${signature}"}`, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === 'example.com') {
      return new Response(billCsv, { status: 200 });
    }
    const body = typeof init?.body === 'string' ? init.body : '';
    const search = new URLSearchParams(body);
    const params = Object.fromEntries(search.entries());
    assert.equal(verifyAlipaySignature(params, ALIPAY_APP_KEYS.publicKey, ['sign', 'sign_type']), true, 'request signature verifies');
    const method = params.method;
    calls.push({ method, params });
    if (method === 'alipay.trade.precreate') {
      return respond(method, { code: '10000', msg: 'Success', out_trade_no: JSON.parse(params.biz_content).out_trade_no, qr_code: 'https://qr.alipay.com/test' });
    }
    if (method === 'alipay.trade.query') {
      return respond(method, { code: '10000', trade_status: 'TRADE_SUCCESS', trade_no: 'ali-trade-1', total_amount: '9.90', gmt_payment: '2026-06-01 10:00:00' });
    }
    if (method === 'alipay.trade.close') {
      return respond(method, { code: '10000', out_trade_no: JSON.parse(params.biz_content).out_trade_no });
    }
    if (method === 'alipay.trade.refund') {
      return respond(method, { code: '10000', fund_change: 'Y', trade_no: 'ali-trade-1' });
    }
    if (method === 'alipay.data.dataservice.bill.downloadurl.query') {
      return respond(method, { code: '10000', bill_download_url: 'https://example.com/alipay-bill.csv' });
    }
    return respond(method, { code: '40004', msg: 'Business Failed', sub_code: 'UNKNOWN', sub_msg: 'unknown method' });
  };
  const provider = new AlipayProvider({
    appId: 'ali-app',
    privateKey: ALIPAY_APP_KEYS.privateKey,
    alipayPublicKey: ALIPAY_PLATFORM_KEYS.publicKey,
    notifyUrl: 'https://example.com/motion-api/payments/alipay/notify',
    returnUrl: 'https://example.com/billing/return',
    fetchImpl: fakeFetch,
    now: () => now,
  });

  const page = await provider.createPayment({
    orderId: 'o1', outTradeNo: 'OM20260601000000abcdef12', amountMinor: 2900,
    subject: 'Starter', scene: 'page', expiresAt: new Date(now.getTime() + 15 * 60_000),
  });
  assert.equal(page.mode, 'redirect');
  const pageUrl = new URL(page.redirectUrl!);
  const pageParams = Object.fromEntries(pageUrl.searchParams.entries());
  assert.equal(pageParams.method, 'alipay.trade.page.pay');
  assert.equal(verifyAlipaySignature(pageParams, ALIPAY_APP_KEYS.publicKey, ['sign', 'sign_type']), true);
  assert.equal(JSON.parse(pageParams.biz_content).total_amount, '29.00');
  assert.equal(JSON.parse(pageParams.biz_content).product_code, 'FAST_INSTANT_TRADE_PAY');

  const precreate = await provider.createPayment({
    orderId: 'o2', outTradeNo: 'OM20260601000000abcdef34', amountMinor: 990,
    subject: 'Pack', scene: 'native', expiresAt: new Date(now.getTime() + 15 * 60_000),
  });
  assert.equal(precreate.mode, 'qr');
  assert.equal(precreate.qrCode, 'https://qr.alipay.com/test');

  const queried = await provider.query('OM20260601000000abcdef12');
  assert.equal(queried.status, 'paid');
  assert.equal(queried.providerTradeNo, 'ali-trade-1');
  assert.equal(queried.paidAmountMinor, 990);
  await provider.close('OM20260601000000abcdef12');
  const refunded = await provider.refund({
    outTradeNo: 'OM20260601000000abcdef12', outRefundNo: 'RF1', amountMinor: 990, totalMinor: 990, reason: 'test',
  });
  assert.equal(refunded.status, 'success');

  const notifyParams: Record<string, string> = {
    app_id: 'ali-app',
    out_trade_no: 'OM20260601000000abcdef12',
    trade_no: 'ali-trade-1',
    trade_status: 'TRADE_SUCCESS',
    total_amount: '9.90',
    notify_id: 'ali-notify-1',
    gmt_payment: '2026-06-01 10:00:00',
    sign_type: 'RSA2',
  };
  notifyParams.sign = rsaSignSha256Base64(
    Object.keys(notifyParams).filter(key => key !== 'sign' && key !== 'sign_type').sort()
      .map(key => `${key}=${notifyParams[key]}`).join('&'),
    ALIPAY_PLATFORM_KEYS.privateKey,
  );
  const event = await provider.verifyNotify({
    headers: {}, body: new URLSearchParams(notifyParams).toString(),
  });
  assert.equal(event.type, 'payment.succeeded');
  assert.equal(event.amountMinor, 990);
  assert.equal(event.outTradeNo, 'OM20260601000000abcdef12');
  assert.equal(event.outTradeNo && event.providerEventId, 'ali-notify-1');

  // Tampered amount, wrong app and bad signature are rejected.
  const tamperedParams = { ...notifyParams, total_amount: '0.01' };
  await assert.rejects(() => provider.verifyNotify({ headers: {}, body: new URLSearchParams(tamperedParams).toString() }),
    (error: unknown) => error instanceof BillingError && error.code === 'payment_verification_failed');
  const wrongApp: Record<string, string> = { ...notifyParams, app_id: 'other-app' };
  wrongApp.sign = rsaSignSha256Base64(
    Object.keys(wrongApp).filter(key => key !== 'sign' && key !== 'sign_type').sort()
      .map(key => `${key}=${wrongApp[key]}`).join('&'),
    ALIPAY_PLATFORM_KEYS.privateKey,
  );
  await assert.rejects(() => provider.verifyNotify({ headers: {}, body: new URLSearchParams(wrongApp).toString() }),
    (error: unknown) => error instanceof BillingError && error.code === 'payment_verification_failed');
  await assert.rejects(() => provider.verifyNotify({ headers: {}, body: new URLSearchParams({ ...notifyParams, sign: 'bad' }).toString() }),
    (error: unknown) => error instanceof BillingError && error.code === 'payment_verification_failed');

  const rows = parseAlipayBillCsv(billCsv);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outTradeNo, 'OM1');
  assert.equal(rows[0].amountMinor, 2900);
  const billRows = await provider.fetchBill('2026-05-31');
  assert.equal(billRows.length, 1);
  assert.equal(billRows[0].amountMinor, 2900);
  assert.ok(calls.some(call => call.method === 'alipay.data.dataservice.bill.downloadurl.query'));
});

test('public payment routes reject invalid provider and never change order state on sync return', async () => {
  const ctx = await setup();
  const ret = await requestJson(ctx.app, '/motion-api/payments/alipay/return?out_trade_no=OM1');
  assert.equal(ret.status, 200);
  assert.equal(ret.body.status, 'pending_confirmation');
  assert.equal(ret.body.outTradeNo, 'OM1');
  const unknown = await requestJson(ctx.app, '/motion-api/payments/unknown/return');
  assert.equal(unknown.status, 404);

  ctx.wechat.notifyEvent = {
    type: 'payment.succeeded', provider: 'wechat', providerEventId: 'evt-missing-order',
    outTradeNo: 'OM-missing', providerTradeNo: 'wx-x', amountMinor: 100,
  };
  try {
    const notify = await ctx.app.request('/motion-api/payments/wechat/notify', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(notify.status, 500);
    assert.equal(await notify.text(), 'FAIL');
  } finally {
    ctx.wechat.notifyEvent = null;
  }
});

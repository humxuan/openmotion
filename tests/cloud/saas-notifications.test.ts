import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import { MemoryBillingStore } from '../../src/billing/memory-store.ts';
import { LedgerService } from '../../src/billing/ledger.ts';
import { BillingService } from '../../src/billing/service.ts';
import { ensureBillingSeed } from '../../src/billing/seed.ts';
import { creditsToMicro } from '../../src/billing/units.ts';
import { PaymentProviderRegistry } from '../../src/billing/payments/registry.ts';
import { PaymentsService } from '../../src/billing/payments/service.ts';
import type {
  CreatePaymentInput, CreatedPayment, PaymentNotifyEvent, PaymentProvider, PaymentProviderId,
  PaymentQueryResult, RawNotifyRequest, RefundRequest, RefundResult, ProviderBillRow,
} from '../../src/billing/payments/types.ts';
import { SmtpClient, SmtpError } from '../../src/notifications/smtp.ts';
import { RecordingMailer } from '../../src/notifications/mailer.ts';
import { MemoryNotificationStore } from '../../src/notifications/store.ts';
import { NotificationService } from '../../src/notifications/service.ts';
import { createNotificationRoutes } from '../../src/notifications/routes.ts';
import { renderEmailTemplate } from '../../src/notifications/templates.ts';

const WS = 'ws-notify-test';
const USER = 'user-notify-test';
const OWNER = 'owner-notify-test';

function makeNotifications(overrides: { now?: () => Date } = {}) {
  const store = new MemoryNotificationStore();
  const mailer = new RecordingMailer();
  const notifications = new NotificationService({
    store,
    mailer,
    config: {
      SITE_NAME: 'Acme Motion',
      SITE_ORIGIN: 'https://motion.example.com',
      SITE_SUPPORT_EMAIL: 'support@example.com',
      NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS: 10,
    },
    ...(overrides.now ? { now: overrides.now } : {}),
    resolvers: {
      async resolveUser(_workspaceId, userId) {
        if (userId === USER) return { email: 'member@example.com', displayName: 'Member' };
        if (userId === OWNER) return { email: 'owner@example.com', displayName: 'Owner' };
        return null;
      },
      async resolveWorkspaceOwner() {
        return { userId: OWNER, email: 'owner@example.com', displayName: 'Owner' };
      },
      async resolveWorkspaceName() {
        return 'Acme Workspace';
      },
    },
  });
  return { store, mailer, notifications };
}

test('email templates render all six notifications with escaping and localized links', () => {
  const vars = {
    siteName: 'Acme & Co',
    siteOrigin: 'https://motion.example.com',
    workspaceName: 'Team <script>alert(1)</script>',
    supportEmail: 'support@example.com',
  };
  const invitation = renderEmailTemplate('invitation', {
    ...vars,
    inviterName: 'Admin',
    role: 'editor',
    acceptUrl: 'https://motion.example.com/invitations/accept?token=secret-token',
    expiresAt: '2026-12-31T00:00:00.000Z',
  }, 'en');
  assert.match(invitation.subject, /invitation/i);
  assert.match(invitation.html, /https:\/\/motion\.example\.com\/invitations\/accept\?token=secret-token/);
  assert.ok(invitation.html.includes('Team &lt;script&gt;alert(1)&lt;/script&gt;'), 'escapes html input');
  assert.ok(!invitation.html.includes('<script>alert(1)</script>'));
  assert.ok(invitation.text.includes('Accept invitation'));

  const payment = renderEmailTemplate('payment_succeeded', {
    ...vars,
    productName: 'Starter plan',
    outTradeNo: 'OM202612010001',
    amountMinor: 2900,
    currency: 'CNY',
    credits: 1000,
    paidAt: '2026-12-01T00:00:00.000Z',
  });
  assert.match(payment.subject, /支付成功/);
  assert.ok(payment.html.includes('¥29.00'));
  assert.ok(payment.html.includes('OM202612010001'));
  assert.ok(payment.text.includes('1000'));

  const refund = renderEmailTemplate('refund_succeeded', {
    ...vars,
    outTradeNo: 'OM1',
    outRefundNo: 'RF1',
    amountMinor: 990,
    currency: 'CNY',
    completedAt: '2026-12-02T00:00:00.000Z',
  });
  assert.ok(refund.html.includes('退款已完成'));

  const renewal = renderEmailTemplate('renewal_reminder', {
    ...vars,
    planName: 'Pro',
    periodEnd: '2026-12-31T00:00:00.000Z',
    amountMinor: 9900,
    currency: 'CNY',
  });
  assert.ok(renewal.subject.includes('Pro'));
  assert.ok(renewal.html.includes('¥99.00'));

  const low = renderEmailTemplate('credits_low', {
    ...vars,
    availableCredits: 3.5,
    thresholdCredits: 10,
    topUpUrl: 'https://motion.example.com/saas',
  });
  assert.ok(low.subject.includes('3.5'));
  assert.ok(low.html.includes('¥'.length ? 'https://motion.example.com/saas' : ''));

  const expiry = renderEmailTemplate('credit_expiry', {
    ...vars,
    credits: 100,
    expiresAt: '2026-12-10T00:00:00.000Z',
    daysLeft: 3,
  });
  assert.ok(expiry.subject.includes('100'));
  assert.ok(expiry.text.includes('3'));
});

async function startFakeSmtp(options: { auth?: 'PLAIN' | 'LOGIN' | 'none'; rejectAuth?: boolean } = {}) {
  const commands: string[] = [];
  const messages: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let authStage: 'none' | 'user' | 'pass' = 'none';
    const handleLine = (line: string) => {
      if (inData) {
        if (line === '.') {
          inData = false;
          messages.push(dataLines.join('\r\n'));
          dataLines = [];
          socket.write('250 2.0.0 queued\r\n');
        } else {
          dataLines.push(line);
        }
        return;
      }
      if (authStage === 'user') {
        authStage = 'pass';
        const decoded = Buffer.from(line, 'base64').toString('utf8');
        commands.push(`AUTH-LOGIN-USER:${decoded}`);
        socket.write('334 UGFzc3dvcmQ6\r\n');
        return;
      }
      if (authStage === 'pass') {
        authStage = 'none';
        const decoded = Buffer.from(line, 'base64').toString('utf8');
        commands.push(`AUTH-LOGIN-PASS:${decoded}`);
        socket.write(decoded === 'secret-pass' && !options.rejectAuth ? '235 2.7.0 authenticated\r\n' : '535 5.7.8 bad credentials\r\n');
        return;
      }
      commands.push(line);
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        const authLine = options.auth === 'PLAIN'
          ? '250-AUTH PLAIN\r\n'
          : options.auth === 'LOGIN'
            ? '250-AUTH LOGIN\r\n'
            : '';
        socket.write(`250-localhost\r\n${authLine}250 SIZE 1048576\r\n`);
      } else if (upper.startsWith('AUTH PLAIN ')) {
        const token = Buffer.from(line.slice('AUTH PLAIN '.length), 'base64').toString('utf8');
        const parts = token.split('\0');
        const ok = !options.rejectAuth && parts[1] === 'smtp-user' && parts[2] === 'secret-pass';
        socket.write(ok ? '235 2.7.0 authenticated\r\n' : '535 5.7.8 bad credentials\r\n');
      } else if (upper === 'AUTH LOGIN') {
        authStage = 'user';
        socket.write('334 VXNlcm5hbWU6\r\n');
      } else if (upper.startsWith('MAIL FROM:')) {
        socket.write('250 2.1.0 ok\r\n');
      } else if (upper.startsWith('RCPT TO:')) {
        socket.write('250 2.1.5 ok\r\n');
      } else if (upper === 'DATA') {
        inData = true;
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (upper === 'QUIT') {
        socket.write('221 Bye\r\n');
        socket.end();
      } else if (upper === 'STARTTLS') {
        socket.write('454 TLS not available\r\n');
      } else {
        socket.write('250 OK\r\n');
      }
    };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        handleLine(line);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    commands,
    messages,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('SMTP client sends multipart UTF-8 mail with AUTH PLAIN and blocks cleartext credentials when TLS is required', async () => {
  const server = await startFakeSmtp({ auth: 'PLAIN' });
  try {
    const client = new SmtpClient({
      host: '127.0.0.1',
      port: server.port,
      secure: false,
      requireTls: false,
      user: 'smtp-user',
      pass: 'secret-pass',
      from: 'Acme <no-reply@example.com>',
      timeoutMs: 5000,
    });
    const sent = await client.send({
      to: 'member@example.com',
      subject: '支付成功通知',
      text: 'Hello\n.dot-line\nEnd',
      html: '<p>Hello <strong>dot-line</strong></p>',
    });
    assert.match(sent.messageId, /^<.+@example\.com>$/);
    assert.ok(server.commands.some(line => line.startsWith('MAIL FROM:<no-reply@example.com>')));
    assert.ok(server.commands.some(line => line.startsWith('RCPT TO:<member@example.com>')));
    assert.equal(server.messages.length, 1);
    const raw = server.messages[0];
    assert.match(raw, /Subject: =\?UTF-8\?B\?/);
    const subjectMatch = raw.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/);
    assert.ok(subjectMatch);
    assert.equal(Buffer.from(subjectMatch[1], 'base64').toString('utf8'), '支付成功通知');
    assert.ok(raw.includes('Content-Transfer-Encoding: base64'));
    assert.ok(raw.includes('Content-Type: multipart/alternative; boundary='));

    // TLS required (default) on a plain server must reject before sending credentials.
    const strict = new SmtpClient({
      host: '127.0.0.1',
      port: server.port,
      secure: false,
      user: 'smtp-user',
      pass: 'secret-pass',
      from: 'no-reply@example.com',
      timeoutMs: 5000,
    });
    await assert.rejects(
      () => strict.send({ to: 'member@example.com', subject: 'blocked', text: 'nope' }),
      (error: unknown) => error instanceof SmtpError && error.code === 'smtp_tls_required',
    );
    // The previous successful delivery is the only one received.
    assert.equal(server.messages.length, 1);
  } finally {
    await server.close();
  }
});

test('SMTP client supports AUTH LOGIN and reports authentication failures', async () => {
  const server = await startFakeSmtp({ auth: 'LOGIN' });
  try {
    const client = new SmtpClient({
      host: '127.0.0.1',
      port: server.port,
      secure: false,
      requireTls: false,
      user: 'smtp-user',
      pass: 'secret-pass',
      from: 'no-reply@example.com',
      timeoutMs: 5000,
    });
    await client.send({ to: 'owner@example.com', subject: 'Login path', text: 'plain body' });
    assert.ok(server.commands.includes('AUTH-LOGIN-USER:smtp-user'));
    assert.ok(server.commands.includes('AUTH-LOGIN-PASS:secret-pass'));
    assert.equal(server.messages.length, 1);
    assert.ok(server.messages[0].includes('Content-Type: text/plain; charset=UTF-8'));

    const bad = new SmtpClient({
      host: '127.0.0.1',
      port: server.port,
      secure: false,
      requireTls: false,
      user: 'smtp-user',
      pass: 'wrong-pass',
      from: 'no-reply@example.com',
      timeoutMs: 5000,
    });
    await assert.rejects(
      () => bad.send({ to: 'owner@example.com', subject: 'bad', text: 'x' }),
      (error: unknown) => error instanceof SmtpError && error.code === 'smtp_auth_failed',
    );
  } finally {
    await server.close();
  }
});

test('notification service deduplicates in-app and outbox entries, respects preferences and retries mail', async () => {
  let now = new Date('2026-12-01T00:00:00.000Z');
  const { store, mailer, notifications } = makeNotifications({ now: () => now });

  const first = await notifications.notify({
    workspaceId: WS,
    userId: USER,
    type: 'payment_succeeded',
    dedupeKey: 'payment:order-1',
    templateVars: { productName: 'Starter', outTradeNo: 'OM1', amountMinor: 2900, currency: 'CNY', credits: 1000 },
  });
  assert.ok(first.notification);
  assert.ok(first.outbox);
  assert.equal(first.notification.readAt, null);
  assert.equal(first.outbox.toEmail, 'member@example.com');
  assert.equal(first.outbox.status, 'pending');
  assert.equal((await notifications.countUnread(WS, USER)), 1);

  const duplicate = await notifications.notify({
    workspaceId: WS,
    userId: USER,
    type: 'payment_succeeded',
    dedupeKey: 'payment:order-1',
    templateVars: { productName: 'Starter', outTradeNo: 'OM1', amountMinor: 2900, currency: 'CNY', credits: 1000 },
  });
  assert.equal(duplicate.notification?.id, first.notification.id);
  assert.equal(duplicate.outbox?.id, first.outbox.id);
  assert.equal((await store.listOutbox({ limit: 10, offset: 0 })).length, 1);
  assert.equal((await store.listNotifications(WS, USER, { limit: 10, offset: 0 })).length, 1);

  // Non-transactional categories honour preferences for each channel.
  await notifications.updatePreferences(WS, USER, [{ category: 'credits_low', emailEnabled: false, inAppEnabled: false }]);
  const skipped = await notifications.notify({
    workspaceId: WS,
    userId: USER,
    type: 'credits_low',
    dedupeKey: 'low:1',
    templateVars: { availableCredits: 2, thresholdCredits: 10 },
  });
  assert.equal(skipped.skipped, 'preference');
  assert.equal(skipped.notification, null);
  assert.equal(skipped.outbox, null);

  await notifications.updatePreferences(WS, USER, [{ category: 'credits_low', emailEnabled: false, inAppEnabled: true }]);
  const inAppOnly = await notifications.notify({
    workspaceId: WS,
    userId: USER,
    type: 'credits_low',
    dedupeKey: 'low:2',
    templateVars: { availableCredits: 2, thresholdCredits: 10 },
  });
  assert.ok(inAppOnly.notification);
  assert.equal(inAppOnly.outbox, null);

  // Mark read / mark all read and tenant isolation.
  const read = await notifications.markRead(WS, USER, first.notification.id);
  assert.ok(read?.readAt);
  assert.equal(await notifications.markRead(WS, 'someone-else', first.notification.id), null);
  assert.equal(await notifications.countUnread(WS, USER), 1);
  const markedAll = await notifications.markAllRead(WS, USER);
  assert.equal(markedAll, 1);
  assert.equal(await notifications.countUnread(WS, USER), 0);

  const prefs = await notifications.getPreferences(WS, USER);
  assert.equal(prefs.length, 3);
  const lowPref = prefs.find(item => item.category === 'credits_low');
  assert.equal(lowPref?.emailEnabled, false);
  assert.equal(lowPref?.inAppEnabled, true);
  await assert.rejects(
    () => notifications.updatePreferences(WS, USER, [{ category: 'payment_succeeded', emailEnabled: false }]),
    /non-transactional/i,
  );

  // Successful dispatch marks the outbox row sent.
  const sentRun = await notifications.dispatchOutbox({ limit: 10 });
  assert.ok(sentRun.sent >= 1);
  assert.equal(mailer.sent.length, sentRun.sent);
  assert.equal((await store.getOutbox(first.outbox.id))?.status, 'sent');

  // A transient failure reschedules with exponential backoff, then succeeds.
  mailer.failuresRemaining = 1;
  const reminder = await notifications.notify({
    workspaceId: WS,
    userId: USER,
    type: 'renewal_reminder',
    dedupeKey: 'renewal:sub-1',
    templateVars: { planName: 'Pro', periodEnd: '2026-12-31T00:00:00.000Z', amountMinor: 9900, currency: 'CNY' },
  });
  assert.ok(reminder.outbox);
  const retryRun = await notifications.dispatchOutbox({ limit: 10 });
  assert.equal(retryRun.retried, 1);
  const pendingRow = await store.getOutbox(reminder.outbox.id);
  assert.equal(pendingRow?.status, 'pending');
  assert.ok(pendingRow?.attempts === 1);
  assert.ok((pendingRow?.lastError ?? '').includes('smtp_temporary_failure'));
  assert.ok(pendingRow && pendingRow.nextAttemptAt.getTime() > now.getTime());
  assert.equal((await notifications.dispatchOutbox({ limit: 10 })).scanned, 0, 'backoff prevents immediate retry');
  now = new Date(now.getTime() + 61_000);
  const successRun = await notifications.dispatchOutbox({ limit: 10 });
  assert.equal(successRun.sent, 1);
  assert.equal((await store.getOutbox(reminder.outbox.id))?.status, 'sent');

  // Exhausted attempts become terminal failures.
  mailer.failuresRemaining = 5;
  const terminal = await store.insertOutbox({
    workspaceId: WS,
    userId: USER,
    toEmail: 'member@example.com',
    template: 'credits_low',
    subject: 'Low',
    html: '<p>Low</p>',
    text: 'Low',
    status: 'pending',
    attempts: 0,
    maxAttempts: 1,
    nextAttemptAt: now,
  });
  const terminalRun = await notifications.dispatchOutbox({ limit: 10 });
  assert.equal(terminalRun.failed, 1);
  const failedRow = await store.getOutbox(terminal.row.id);
  assert.equal(failedRow?.status, 'failed');
  assert.equal((await notifications.dispatchOutbox({ limit: 10 })).scanned, 0);
});

test('invitation, low-credit and expiry helpers enqueue the right channels without leaking tokens', async () => {
  const { store, mailer, notifications } = makeNotifications();

  const invitation = await notifications.notifyInvitation({
    workspaceId: WS,
    email: 'invitee@example.com',
    role: 'editor',
    inviterName: 'Owner',
    workspaceName: 'Acme Workspace',
    token: 'one-time-secret-token',
    expiresAt: new Date('2026-12-08T00:00:00.000Z'),
  });
  assert.equal(invitation.notification, null, 'invitations are email-only');
  assert.ok(invitation.outbox);
  assert.equal(invitation.outbox.toEmail, 'invitee@example.com');
  assert.ok(invitation.outbox.html.includes('token=one-time-secret-token'));
  assert.ok(!JSON.stringify(invitation.outbox.payload).includes('secret-token'), 'payload redacts tokens');
  assert.ok(!JSON.stringify(invitation.outbox.payload).includes('acceptUrl'), 'payload omits accept links');

  const low = await notifications.creditsLow({ workspaceId: WS, availableMicro: creditsToMicro(4) });
  assert.equal(low, undefined);
  assert.ok((await store.countUnread(WS, OWNER)) >= 1, 'owner is notified in-app');
  const outboxAfterLow = await store.listOutbox({ limit: 20, offset: 0 });
  const lowMail = outboxAfterLow.find(row => row.template === 'credits_low');
  assert.ok(lowMail);
  assert.equal(lowMail.userId, OWNER);
  assert.ok(lowMail.subject.includes('4'));

  // Above threshold sends nothing new.
  const before = (await store.listOutbox({ limit: 50, offset: 0 })).length;
  await notifications.creditsLow({ workspaceId: WS, availableMicro: creditsToMicro(50) });
  assert.equal((await store.listOutbox({ limit: 50, offset: 0 })).length, before);

  await notifications.dispatchOutbox({ limit: 20 });
  assert.ok(mailer.sent.some(message => message.to === 'invitee@example.com'));
  assert.ok(mailer.sent.some(message => message.to === 'owner@example.com'));
});

test('notification routes expose scoped notifications and preferences', async () => {
  const { notifications } = makeNotifications();
  await notifications.notify({
    workspaceId: WS,
    userId: USER,
    type: 'payment_succeeded',
    dedupeKey: 'route-payment',
    templateVars: { productName: 'Pack', outTradeNo: 'OM2', amountMinor: 990, currency: 'CNY' },
  });
  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', buildDevAuthContext({ DEV_WORKSPACE_ID: WS, DEV_USER_ID: USER }));
    await next();
  });
  app.route('/motion-api', createNotificationRoutes({ notifications }));

  const list = await app.request('/motion-api/notifications?limit=10');
  assert.equal(list.status, 200);
  const listBody = await list.json() as { notifications: Array<{ id: string; title: string }>; unreadCount: number };
  assert.equal(listBody.notifications.length, 1);
  assert.equal(listBody.unreadCount, 1);
  const id = listBody.notifications[0].id;

  const count = await app.request('/motion-api/notifications/unread-count');
  assert.equal(((await count.json()) as { unreadCount: number }).unreadCount, 1);

  const markOne = await app.request(`/motion-api/notifications/${id}/read`, { method: 'POST' });
  assert.equal(markOne.status, 200);
  assert.equal(((await markOne.json()) as { unreadCount: number }).unreadCount, 0);

  const missing = await app.request('/motion-api/notifications/00000000-0000-4000-8000-000000000000/read', { method: 'POST' });
  assert.equal(missing.status, 404);

  const prefs = await app.request('/motion-api/notifications/preferences');
  assert.equal(prefs.status, 200);
  const update = await app.request('/motion-api/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preferences: [{ category: 'renewal_reminder', emailEnabled: false, inAppEnabled: true }] }),
  });
  assert.equal(update.status, 200);
  const updated = await update.json() as { preferences: Array<{ category: string; emailEnabled: boolean }> };
  assert.equal(updated.preferences.find(item => item.category === 'renewal_reminder')?.emailEnabled, false);
  const invalid = await app.request('/motion-api/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preferences: [{ category: 'payment_succeeded', emailEnabled: false }] }),
  });
  assert.equal(invalid.status, 400);
});

test('billing maintenance notifies renewal and credit expiry reminders idempotently', async () => {
  let now = new Date('2026-06-01T00:00:00.000Z');
  const store = new MemoryBillingStore();
  await ensureBillingSeed(store);
  const ledger = new LedgerService(store, { now: () => now });
  const { store: notificationStore, notifications } = makeNotifications({ now: () => now });
  const billing = new BillingService({
    store,
    ledger,
    now: () => now,
    defaultPlanCode: 'free',
    renewalRemindDays: 3,
    notifier: notifications,
  });
  await billing.startSubscription({ workspaceId: WS, planCode: 'starter' });
  // Grant a lot expiring in two days; the plan grant itself expires in a month.
  await billing.grantCredits({
    workspaceId: WS,
    amountMicro: creditsToMicro(25),
    idempotencyKey: 'expiring-grant',
    source: 'admin_adjust',
    expiresAt: new Date('2026-06-29T00:00:00.000Z'),
  });
  now = new Date('2026-06-28T12:00:00.000Z');
  const first = await billing.runMaintenance(now);
  assert.equal(first.renewals.length, 1, 'subscription is inside the renewal reminder window');
  assert.ok(first.reminders.length >= 1, 'expiring lot is reminded');
  const renewalRows = (await notificationStore.listOutbox({ limit: 50, offset: 0 })).filter(row => row.template === 'renewal_reminder');
  assert.equal(renewalRows.length, 1);
  assert.equal(renewalRows[0].toEmail, 'owner@example.com');
  const expiryRows = (await notificationStore.listOutbox({ limit: 50, offset: 0 })).filter(row => row.template === 'credit_expiry');
  assert.ok(expiryRows.length >= 1);
  const customExpiry = expiryRows.find(row => row.subject.includes('25'));
  assert.ok(customExpiry, 'expiring credit lot produces an expiry email');
  assert.ok(renewalRows[0].html.includes('¥29.00'));
  const expiryCount = expiryRows.length;

  // Running maintenance again in the same window must not duplicate emails/notifications.
  await billing.runMaintenance(new Date('2026-06-28T13:00:00.000Z'));
  const afterAgain = await notificationStore.listOutbox({ limit: 50, offset: 0 });
  assert.equal(afterAgain.filter(row => row.template === 'renewal_reminder').length, 1);
  assert.equal(afterAgain.filter(row => row.template === 'credit_expiry').length, expiryCount);
});

class FakePaymentProvider implements PaymentProvider {
  readonly id: PaymentProviderId = 'wechat';
  notifyEvent: PaymentNotifyEvent | null = null;
  async createPayment(input: CreatePaymentInput): Promise<CreatedPayment> {
    return { mode: 'qr', qrCode: `fake://pay/${input.outTradeNo}` };
  }
  async query(): Promise<PaymentQueryResult> { return { status: 'pending' }; }
  async close(): Promise<void> {}
  async refund(_input: RefundRequest): Promise<RefundResult> { return { status: 'success', providerRefundId: 'fake-refund' }; }
  async queryRefund(): Promise<RefundResult> { return { status: 'success' }; }
  async verifyNotify(raw: RawNotifyRequest): Promise<PaymentNotifyEvent> {
    if (this.notifyEvent) return this.notifyEvent;
    return JSON.parse(raw.body) as PaymentNotifyEvent;
  }
  ackNotify(ok: boolean) { return { status: ok ? 200 : 500, body: ok ? 'SUCCESS' : 'FAIL', contentType: 'text/plain' }; }
  async fetchBill(): Promise<ProviderBillRow[]> { return []; }
}

test('payments and refunds emit notification entries through the ledger hook', async () => {
  const store = new MemoryBillingStore();
  await ensureBillingSeed(store);
  const now = new Date('2026-06-01T00:00:00.000Z');
  const ledger = new LedgerService(store, { now: () => now });
  const billing = new BillingService({ store, ledger, now: () => now });
  const { store: notificationStore, notifications } = makeNotifications({ now: () => now });
  const provider = new FakePaymentProvider();
  const registry = new PaymentProviderRegistry({ enabled: true });
  registry.register(provider);
  const payments = new PaymentsService({ billing, providers: registry, now: () => now, notifications });

  const checkout = await payments.createCreditsCheckout({
    workspaceId: WS,
    userId: USER,
    packCode: 'pack_1k',
    provider: 'wechat',
    scene: 'native',
  });
  assert.ok(checkout.order);
  provider.notifyEvent = {
    type: 'payment.succeeded',
    provider: 'wechat',
    providerEventId: 'evt-pay-notify-1',
    providerTradeNo: 'wx-trade-1',
    outTradeNo: checkout.order.outTradeNo,
    amountMinor: checkout.order.amountMinor,
  };
  await payments.handleNotify('wechat', { headers: {}, body: JSON.stringify(provider.notifyEvent) });
  const afterPay = await notificationStore.listNotifications(WS, USER, { limit: 20, offset: 0 });
  assert.equal(afterPay.length, 1);
  assert.equal(afterPay[0].type, 'payment_succeeded');
  assert.ok(afterPay[0].title.includes('支付成功'));
  const payOutbox = await notificationStore.listOutbox({ limit: 20, offset: 0 });
  assert.equal(payOutbox.length, 1);
  assert.equal(payOutbox[0].template, 'payment_succeeded');
  assert.ok(payOutbox[0].html.includes('1000'));

  // Replaying the same callback must not duplicate notifications or emails.
  await payments.handleNotify('wechat', { headers: {}, body: JSON.stringify(provider.notifyEvent) });
  assert.equal((await notificationStore.listNotifications(WS, USER, { limit: 20, offset: 0 })).length, 1);
  assert.equal((await notificationStore.listOutbox({ limit: 20, offset: 0 })).length, 1);

  const refund = await payments.requestRefund({ workspaceId: WS, orderId: checkout.order.id, userId: USER });
  assert.equal(refund.refund.status, 'succeeded');
  const afterRefund = await notificationStore.listNotifications(WS, USER, { limit: 20, offset: 0 });
  assert.equal(afterRefund.length, 2);
  assert.ok(afterRefund.some(row => row.type === 'refund_succeeded'));
  assert.equal((await notificationStore.listOutbox({ limit: 20, offset: 0 })).filter(row => row.template === 'refund_succeeded').length, 1);
});

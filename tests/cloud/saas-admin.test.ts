import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import { MemoryAdminStore, type WorkspaceDirectoryRow, type WorkspaceMemberRow, type UserDirectoryRow } from '../../src/admin/store.ts';
import { AdminService, serializeAuditLog } from '../../src/admin/service.ts';
import { createAdminRoutes } from '../../src/admin/routes.ts';
import { createWorkspaceMemberRoutes } from '../../src/admin/members.ts';
import { createWorkspaceStatusGate } from '../../src/admin/status-gate.ts';
import { MemoryNotificationStore } from '../../src/notifications/store.ts';
import { RecordingMailer } from '../../src/notifications/mailer.ts';
import { NotificationService } from '../../src/notifications/service.ts';
import { MemoryBillingStore } from '../../src/billing/memory-store.ts';
import { LedgerService } from '../../src/billing/ledger.ts';
import { BillingService } from '../../src/billing/service.ts';
import { ensureBillingSeed } from '../../src/billing/seed.ts';
import { creditsToMicro } from '../../src/billing/units.ts';
import type { PaymentOrderRow, PaymentRefundRow } from '../../src/billing/store.ts';
import type { PaymentsService } from '../../src/billing/payments/service.ts';

const PLATFORM_USER = 'platform-admin';
const WS_A = 'ws-admin-a';
const WS_B = 'ws-admin-b';
const USER_A = 'user-owner-a';
const USER_B = 'user-owner-b';
const EDITOR_A = 'user-editor-a';
const INVITEE = 'user-invitee';

const T0 = new Date('2026-12-01T00:00:00.000Z');

function directoryRow(id: string, slug: string, name: string, ownerUserId: string, ownerEmail: string): WorkspaceDirectoryRow {
  return { id, slug, name, ownerUserId, ownerEmail, ownerName: ownerEmail.split('@')[0], createdAt: T0 };
}

function userRow(id: string, email: string, displayName: string): UserDirectoryRow {
  return { id, email, displayName, createdAt: T0 };
}

function memberRow(workspaceId: string, userId: string, role: WorkspaceMemberRow['role'], email: string, displayName: string): WorkspaceMemberRow {
  return { workspaceId, userId, role, email, displayName, createdAt: T0 };
}

function authFor(userId: string, workspaceId: string): AuthContext {
  return buildDevAuthContext({ DEV_USER_ID: userId, DEV_WORKSPACE_ID: workspaceId });
}

function editorAuthFor(userId: string, workspaceId: string): AuthContext {
  return {
    ...buildDevAuthContext({ DEV_USER_ID: userId, DEV_WORKSPACE_ID: workspaceId }),
    role: 'editor',
    scopes: ['projects:read', 'projects:write', 'assets:read', 'assets:write', 'exports:write', 'media:generate', 'mcp:tools'],
  };
}

async function setup(overrides: { platformIds?: string; authMode?: 'dev' | 'oidc' } = {}) {
  const adminStore = new MemoryAdminStore({
    workspaces: [
      directoryRow(WS_A, 'alpha', 'Alpha Workspace', USER_A, 'owner-a@example.com'),
      directoryRow(WS_B, 'beta', 'Beta Workspace', USER_B, 'owner-b@example.com'),
    ],
    members: [
      memberRow(WS_A, USER_A, 'owner', 'owner-a@example.com', 'Owner A'),
      memberRow(WS_A, EDITOR_A, 'editor', 'editor-a@example.com', 'Editor A'),
      memberRow(WS_B, USER_B, 'owner', 'owner-b@example.com', 'Owner B'),
    ],
    users: [
      userRow(PLATFORM_USER, 'platform@example.com', 'Platform Admin'),
      userRow(USER_A, 'owner-a@example.com', 'Owner A'),
      userRow(USER_B, 'owner-b@example.com', 'Owner B'),
      userRow(EDITOR_A, 'editor-a@example.com', 'Editor A'),
      userRow(INVITEE, 'invitee@example.com', 'Invitee'),
    ],
  });
  const billingStore = new MemoryBillingStore();
  await ensureBillingSeed(billingStore);
  const now = T0;
  const ledger = new LedgerService(billingStore, { now: () => now });
  const billing = new BillingService({ store: billingStore, ledger, now: () => now, defaultPlanCode: 'free' });
  const notificationStore = new MemoryNotificationStore();
  const mailer = new RecordingMailer();
  const notifications = new NotificationService({
    store: notificationStore,
    mailer,
    config: {
      SITE_NAME: 'Acme Motion',
      SITE_ORIGIN: 'https://motion.example.com',
      NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS: 10,
    },
    now: () => now,
    resolvers: {
      async resolveUser(_workspaceId, userId) {
        const row = await adminStore.findUserById(userId);
        return row ? { email: row.email, displayName: row.displayName } : null;
      },
      async resolveWorkspaceOwner(workspaceId) {
        const workspace = await adminStore.getWorkspace(workspaceId);
        if (!workspace) return null;
        return { userId: workspace.ownerUserId, email: workspace.ownerEmail, displayName: workspace.ownerName };
      },
      async resolveWorkspaceName(workspaceId) {
        return (await adminStore.getWorkspace(workspaceId))?.name ?? null;
      },
    },
  });
  const admin = new AdminService({
    store: adminStore,
    config: {
      AUTH_MODE: overrides.authMode ?? 'dev',
      DEV_USER_ID: PLATFORM_USER,
      ...(overrides.platformIds !== undefined ? { PLATFORM_ADMIN_USER_IDS: overrides.platformIds } : {}),
      AUDIT_LOG_RETENTION_DAYS: 30,
      INVITATION_TTL_DAYS: 7,
    },
    billing,
    notifications,
    now: () => now,
  });
  return { adminStore, billingStore, ledger, billing, notificationStore, mailer, notifications, admin };
}

async function jsonRequest(app: Hono<AuthEnv>, path: string, init: RequestInit = {}) {
  const response = await app.request(path, init);
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, text };
}

function postJson(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function mountRoutes(ctx: Awaited<ReturnType<typeof setup>>, auth: { current: AuthContext }) {
  const app = new Hono<AuthEnv>();
  app.use('/motion-api/*', async (c, next) => {
    c.set('auth', auth.current);
    await next();
  });
  app.use('/motion-api/*', createWorkspaceStatusGate(ctx.admin));
  app.route('/motion-api', createAdminRoutes({ admin: ctx.admin, notifications: ctx.notifications }));
  app.route('/motion-api', createWorkspaceMemberRoutes({ admin: ctx.admin }));
  app.get('/motion-api/account/summary', (c) => c.json({ ok: true }));
  app.post('/motion-api/models/generate', (c) => c.json({ ok: true }));
  app.get('/motion-api/notifications', (c) => c.json({ notifications: [] }));
  return app;
}

test('platform admin detection uses explicit IDs or the dev user fallback', async () => {
  const dev = await setup();
  assert.equal(dev.admin.isPlatformAdmin(authFor(PLATFORM_USER, WS_A)), true);
  assert.equal(dev.admin.isPlatformAdmin(authFor(USER_A, WS_A)), false);

  const explicit = await setup({ platformIds: `${USER_B}, another-admin`, authMode: 'oidc' });
  assert.equal(explicit.admin.isPlatformAdmin(authFor(USER_B, WS_B)), true);
  assert.equal(explicit.admin.isPlatformAdmin(authFor(PLATFORM_USER, WS_A)), false);
  assert.equal(explicit.admin.isPlatformAdmin(authFor(USER_A, WS_A)), false);
});

test('admin workspace listing, suspension and credit adjustments are audited with tenant isolation', async () => {
  const ctx = await setup();
  const platformAuth = authFor(PLATFORM_USER, WS_A);
  const ownerAuth = authFor(USER_A, WS_A);
  const otherOwnerAuth = authFor(USER_B, WS_B);

  const list = await ctx.admin.listWorkspaces(platformAuth, { query: 'alpha' });
  assert.equal(list.total, 1);
  assert.equal(list.items[0].id, WS_A);
  assert.equal(list.items[0].status, 'active');
  assert.equal(list.items[0].planCode, 'free');
  assert.equal(list.items[0].credits?.availableCredits, 0);

  await assert.rejects(() => ctx.admin.listWorkspaces(ownerAuth), /Platform administrator access is required/);

  // Grant credits via platform admin on another workspace.
  const adjust = await ctx.admin.adjustWorkspaceCredits(
    platformAuth,
    WS_B,
    { amountCredits: 25, reason: 'support goodwill', idempotencyKey: 'admin-credit-1' },
    { ip: '203.0.113.10', userAgent: 'AdminConsole/1.0' },
  );
  assert.equal(adjust.duplicate, false);
  assert.equal(adjust.credits.availableCredits, 25);
  const replay = await ctx.admin.adjustWorkspaceCredits(
    platformAuth,
    WS_B,
    { amountCredits: 25, reason: 'support goodwill', idempotencyKey: 'admin-credit-1' },
  );
  assert.equal(replay.duplicate, true);
  assert.equal((await ctx.billing.getCredits(WS_B)).balanceMicro, creditsToMicro(25));

  // Workspace owner can adjust their own workspace but not another tenant's.
  await assert.rejects(
    () => ctx.admin.adjustWorkspaceCredits(ownerAuth, WS_B, { amountCredits: 1, reason: 'nope' }),
    /Cross-workspace credit adjustment is not permitted/,
  );
  const ownAdjust = await ctx.admin.adjustWorkspaceCredits(ownerAuth, WS_A, { amountCredits: 5, reason: 'own promo' });
  assert.equal(ownAdjust.credits.availableCredits, 5);

  // Low-credit notification is triggered by an admin adjustment below the threshold.
  await ctx.notifications.dispatchOutbox({ limit: 20 });
  assert.ok(ctx.mailer.sent.some(message => message.subject.includes('5') && message.to === 'owner-a@example.com'));
  await ctx.notifications.dispatchOutbox({ limit: 20 });
  assert.equal(ctx.notificationStore !== null, true);

  // Suspend/re-activate is platform-admin only and writes audit records.
  await assert.rejects(
    () => ctx.admin.setWorkspaceStatus(ownerAuth, WS_B, { status: 'suspended', reason: 'nope' }),
    /Platform administrator access is required/,
  );
  const suspended = await ctx.admin.setWorkspaceStatus(platformAuth, WS_A, { status: 'suspended', reason: 'payment risk' }, { ip: '203.0.113.10' });
  assert.equal(suspended.state.status, 'suspended');
  assert.equal(suspended.state.reason, 'payment risk');
  assert.equal((await ctx.admin.getWorkspaceStatus(WS_A))?.status, 'suspended');
  const reactivated = await ctx.admin.setWorkspaceStatus(platformAuth, WS_A, { status: 'active' });
  assert.equal(reactivated.state.status, 'active');

  // Workspace admin sees only their own audit log; platform admin sees all/filtered.
  const ownLogs = await ctx.admin.listAuditLogs(ownerAuth, { limit: 50 });
  assert.ok(ownLogs.items.length >= 1);
  assert.ok(ownLogs.items.every(entry => entry.workspaceId === WS_A));
  assert.ok(ownLogs.items.some(entry => entry.action === 'billing.credits_adjust'));
  const platformAll = await ctx.admin.listAuditLogs(platformAuth, { limit: 50 });
  assert.ok(platformAll.items.some(entry => entry.workspaceId === WS_B && entry.action === 'billing.credits_adjust'));
  const suspendedLog = platformAll.items.find(entry => entry.action === 'workspace.suspend');
  assert.equal(suspendedLog?.targetId, WS_A);
  assert.equal(suspendedLog?.ip, '203.0.113.10');
  assert.ok(!JSON.stringify(suspendedLog?.metadata ?? {}).includes('idempotency'));
  const otherOwnerLogs = await ctx.admin.listAuditLogs(otherOwnerAuth, { limit: 50 });
  assert.ok(otherOwnerLogs.items.length >= 1);
  assert.ok(otherOwnerLogs.items.every(entry => entry.workspaceId === WS_B));
  await assert.rejects(
    () => ctx.admin.listAuditLogs(ownerAuth, { workspaceId: WS_B, limit: 10 }),
    /Cross-workspace audit access is not permitted/,
  );
  await assert.rejects(() => ctx.admin.listAuditLogs(editorAuthFor(EDITOR_A, WS_A), { limit: 10 }), /Workspace administrator access is required/);
});

test('audit log retention never prunes below 180 days', async () => {
  const ctx = await setup();
  const platformAuth = authFor(PLATFORM_USER, WS_A);
  const oldDate = new Date('2026-01-01T00:00:00.000Z');
  const recentDate = new Date('2026-05-01T00:00:00.000Z');
  await ctx.adminStore.insertAudit({ workspaceId: WS_A, action: 'old.action', createdAt: oldDate });
  await ctx.adminStore.insertAudit({ workspaceId: WS_A, action: 'new.action', createdAt: recentDate });
  const prune = await ctx.admin.pruneAuditLogs(new Date('2026-12-01T00:00:00.000Z'));
  assert.equal(prune.retentionDays, 180, 'configured 30 days is raised to the legal minimum');
  // 2026-12-01 minus 180 days = 2026-06-04; both test rows are older and pruned, but retentionDays proves the floor.
  assert.ok(prune.cutoff.getTime() <= new Date('2026-06-05T00:00:00.000Z').getTime());
  const remaining = await ctx.adminStore.listAudit({ limit: 50, offset: 0 });
  assert.ok(!remaining.items.some(entry => entry.action === 'old.action'));
  assert.ok(!remaining.items.some(entry => entry.action === 'new.action'));
  // Platform admin can trigger pruning via API and the action is audited.
  const app = mountRoutes(ctx, { current: platformAuth });
  const recent = await ctx.adminStore.insertAudit({ workspaceId: WS_A, action: 'fresh.action', createdAt: new Date('2026-11-30T00:00:00.000Z') });
  const res = await jsonRequest(app, '/motion-api/admin/audit-logs/prune', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.retentionDays, 180);
  const after = await ctx.adminStore.listAudit({ limit: 50, offset: 0 });
  assert.ok(after.items.some(entry => entry.id === recent.id));
  assert.ok(after.items.some(entry => entry.action === 'audit.prune' && entry.workspaceId === null));
});

test('workspace status gate blocks mutations for suspended tenants but allows read-only status', async () => {
  const ctx = await setup();
  const platformAuth = authFor(PLATFORM_USER, WS_A);
  const ownerAuth = authFor(USER_A, WS_A);
  const stateRef = { current: ownerAuth };
  const app = mountRoutes(ctx, stateRef);

  assert.equal((await jsonRequest(app, '/motion-api/models/generate', postJson({ prompt: 'x' }))).status, 200);
  await ctx.admin.setWorkspaceStatus(platformAuth, WS_A, { status: 'suspended', reason: 'abuse' });

  const blocked = await jsonRequest(app, '/motion-api/models/generate', postJson({ prompt: 'x' }));
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, 'WORKSPACE_SUSPENDED');
  assert.equal(blocked.body.details.reason, 'abuse');
  assert.equal((await jsonRequest(app, '/motion-api/admin/workspaces')).status, 403, 'mutations by tenant admin are blocked too');
  assert.equal((await jsonRequest(app, '/motion-api/account/summary')).status, 200);
  assert.equal((await jsonRequest(app, '/motion-api/notifications')).status, 200);
  assert.equal((await jsonRequest(app, '/motion-api/account/summary', postJson({}))).status, 403);

  // Another active workspace is unaffected.
  stateRef.current = authFor(USER_B, WS_B);
  assert.equal((await jsonRequest(app, '/motion-api/models/generate', postJson({ prompt: 'x' }))).status, 200);

  // Reactivation restores the suspended workspace.
  await ctx.admin.setWorkspaceStatus(platformAuth, WS_A, { status: 'active' });
  stateRef.current = ownerAuth;
  assert.equal((await jsonRequest(app, '/motion-api/models/generate', postJson({ prompt: 'x' }))).status, 200);
});

test('invitation flow sends email, enforces matching email and single use, and supports revoke/role management', async () => {
  const ctx = await setup();
  const ownerAuth = authFor(USER_A, WS_A);
  const platformAuth = authFor(PLATFORM_USER, WS_A);
  const stateRef = { current: ownerAuth };
  const app = mountRoutes(ctx, stateRef);

  // Editors cannot invite.
  stateRef.current = editorAuthFor(EDITOR_A, WS_A);
  const forbidden = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'invitee@example.com', role: 'editor' }));
  assert.equal(forbidden.status, 403);

  stateRef.current = ownerAuth;
  const created = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'Invitee@Example.com', role: 'editor' }));
  assert.equal(created.status, 201);
  assert.equal(created.body.invitation.email, 'invitee@example.com');
  assert.equal(created.body.invitation.status, 'pending');
  assert.equal(created.body.emailQueued, true);
  assert.equal(created.body.invitation.tokenHash, undefined, 'token hash is never exposed');
  assert.ok(!JSON.stringify(created.body).includes('token'), 'raw token is not returned by API');

  // Invitation email is queued with a one-time link and sanitized metadata.
  const outbox = await ctx.notificationStore.listOutbox({ limit: 10, offset: 0 });
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].template, 'invitation');
  assert.equal(outbox[0].toEmail, 'invitee@example.com');
  const tokenMatch = outbox[0].text.match(/token=([A-Za-z0-9_-]+)/);
  assert.ok(tokenMatch, 'email contains the one-time token');
  const token = tokenMatch[1];
  assert.ok(!JSON.stringify(outbox[0].payload).includes(token));
  assert.ok(!JSON.stringify(outbox[0].payload).includes('acceptUrl'));
  await ctx.notifications.dispatchOutbox({ limit: 10 });
  assert.ok(ctx.mailer.sent.some(message => message.to === 'invitee@example.com' && message.text.includes('token=')));

  // Re-inviting reuses the pending invitation and rotates the token.
  const resent = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'invitee@example.com', role: 'viewer' }));
  assert.equal(resent.status, 201);
  assert.equal(resent.body.reused, true);
  assert.equal(resent.body.invitation.role, 'viewer');
  const allOutbox = await ctx.notificationStore.listOutbox({ limit: 10, offset: 0 });
  const newestToken = allOutbox
    .filter(row => row.template === 'invitation')
    .map(row => row.text.match(/token=([A-Za-z0-9_-]+)/)?.[1])
    .find(value => value && value !== token);
  assert.ok(newestToken, 're-invite issues a fresh token');
  const oldToken = token;

  // A different signed-in user cannot accept (email mismatch).
  stateRef.current = authFor(USER_B, WS_B);
  const mismatch = await jsonRequest(app, '/motion-api/invitations/accept', postJson({ token: newestToken }));
  assert.equal(mismatch.status, 403);

  // Matching email accepts once; the old token was revoked by re-issue.
  stateRef.current = authFor(INVITEE, WS_A);
  const stale = await jsonRequest(app, '/motion-api/invitations/accept', postJson({ token: oldToken }));
  assert.notEqual(stale.status, 200);
  const accepted = await jsonRequest(app, '/motion-api/invitations/accept', postJson({ token: newestToken }));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.workspaceId, WS_A);
  assert.equal(accepted.body.role, 'viewer');
  const member = await ctx.adminStore.getMember(WS_A, INVITEE);
  assert.equal(member?.role, 'viewer');
  const reused = await jsonRequest(app, '/motion-api/invitations/accept', postJson({ token: newestToken }));
  assert.equal(reused.status, 400);

  // Role updates and removal follow owner/self safeguards.
  stateRef.current = ownerAuth;
  const promoted = await jsonRequest(app, `/motion-api/workspace/members/${INVITEE}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'editor' }),
  });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.member.role, 'editor');
  const demoteOwner = await jsonRequest(app, `/motion-api/workspace/members/${USER_A}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'editor' }),
  });
  assert.equal(demoteOwner.status, 403);
  const removeOwner = await jsonRequest(app, `/motion-api/workspace/members/${USER_A}`, { method: 'DELETE' });
  assert.equal(removeOwner.status, 403);
  const removeSelf = await jsonRequest(app, `/motion-api/workspace/members/${USER_A}`, { method: 'DELETE' });
  assert.equal(removeSelf.status, 403);
  const removed = await jsonRequest(app, `/motion-api/workspace/members/${INVITEE}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(await ctx.adminStore.getMember(WS_A, INVITEE), null);

  // Revoke pending invitation.
  const invitedAgain = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'another@example.com', role: 'viewer' }));
  assert.equal(invitedAgain.status, 201);
  const inviteId = invitedAgain.body.invitation.id;
  const revoked = await jsonRequest(app, `/motion-api/workspace/invitations/${inviteId}`, { method: 'DELETE' });
  assert.equal(revoked.status, 200);
  const listed = await jsonRequest(app, '/motion-api/workspace/invitations');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.invitations.find((item: { id: string }) => item.id === inviteId)?.status, 'expired');

  // Audit trail records invitations without tokens.
  const audit = await ctx.admin.listAuditLogs(ownerAuth, { limit: 100 });
  const actions = audit.items.map(entry => entry.action);
  assert.ok(actions.includes('member.invite'));
  assert.ok(actions.includes('member.invite_resend'));
  assert.ok(actions.includes('member.accept'));
  assert.ok(actions.includes('member.role_update'));
  assert.ok(actions.includes('member.remove'));
  assert.ok(actions.includes('member.invite_revoke'));
  assert.ok(!JSON.stringify(audit.items).includes(newestToken));
  assert.ok(serializeAuditLog(audit.items[0]).action.length > 0);

  // Platform admin can view the workspace detail including members.
  stateRef.current = platformAuth;
  const detail = await jsonRequest(app, `/motion-api/admin/workspaces/${WS_A}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.workspace.id, WS_A);
  assert.ok(detail.body.members.some((item: { userId: string }) => item.userId === USER_A));
  // Workspace admin cannot read another workspace's detail.
  stateRef.current = ownerAuth;
  const crossDetail = await jsonRequest(app, `/motion-api/admin/workspaces/${WS_B}`);
  assert.equal(crossDetail.status, 403);
});

test('admin routes expose workspaces, credits, refunds, outbox masking and audit logs with permissions', async () => {
  const ctx = await setup();
  const platformAuth = authFor(PLATFORM_USER, WS_A);
  const ownerAuth = authFor(USER_A, WS_A);
  const stateRef = { current: platformAuth };
  const app = mountRoutes(ctx, stateRef);

  const list = await jsonRequest(app, '/motion-api/admin/workspaces');
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 2);

  stateRef.current = ownerAuth;
  const forbiddenList = await jsonRequest(app, '/motion-api/admin/workspaces');
  assert.equal(forbiddenList.status, 403);
  const ownDetail = await jsonRequest(app, `/motion-api/admin/workspaces/${WS_A}`);
  assert.equal(ownDetail.status, 200);

  stateRef.current = platformAuth;
  const status = await jsonRequest(app, `/motion-api/admin/workspaces/${WS_B}/status`, postJson({ status: 'suspended', reason: 'chargeback' }));
  assert.equal(status.status, 200);
  assert.equal(status.body.state.status, 'suspended');
  const reactivate = await jsonRequest(app, `/motion-api/admin/workspaces/${WS_B}/status`, postJson({ status: 'active' }));
  assert.equal(reactivate.status, 200);

  const credit = await jsonRequest(
    app,
    `/motion-api/admin/workspaces/${WS_B}/credits`,
    postJson({ amountCredits: 12, reason: 'manual grant' }, { 'Idempotency-Key': 'route-credit-1' }),
  );
  assert.equal(credit.status, 200);
  assert.equal(credit.body.credits.availableCredits, 12);
  const creditReplay = await jsonRequest(
    app,
    `/motion-api/admin/workspaces/${WS_B}/credits`,
    postJson({ amountCredits: 12, reason: 'manual grant' }, { 'Idempotency-Key': 'route-credit-1' }),
  );
  assert.equal(creditReplay.status, 200);
  assert.equal(creditReplay.body.duplicate, true);

  // Cross-workspace refund delegates to PaymentsService and records an audit row.
  const refundedOrder = { id: 'order-1', workspaceId: WS_B, outTradeNo: 'OM-ORDER-1', amountMinor: 990, currency: 'CNY', status: 'refunded' } as unknown as PaymentOrderRow;
  const refundRow = { id: 'refund-1', orderId: 'order-1', outRefundNo: 'RF-1', amountMinor: 990, status: 'succeeded' } as unknown as PaymentRefundRow;
  let refundArgs: Record<string, unknown> | null = null;
  (ctx.admin as unknown as { payments: unknown }).payments = {
    async requestRefund(input: Record<string, unknown>) {
      refundArgs = input;
      return { refund: refundRow, order: refundedOrder };
    },
  } as unknown as PaymentsService;
  const refund = await jsonRequest(app, `/motion-api/admin/workspaces/${WS_B}/orders/order-1/refund`, postJson({ reason: 'admin refund' }));
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
  assert.equal(refund.body.refund.id, 'refund-1');
  assert.equal(runningWorkspace(refundArgs), WS_B);
  const refundLogs = await ctx.admin.listAuditLogs(platformAuth, { action: 'billing.refund', workspaceId: WS_B, limit: 10 });
  assert.equal(refundLogs.items.length, 1);
  assert.equal(refundLogs.items[0].targetId, 'order-1');

  // Outbox listing masks recipient emails and never leaks rendered bodies.
  await ctx.notifications.notifyInvitation({
    workspaceId: WS_A,
    email: 'outbox-recipient@example.com',
    role: 'viewer',
    inviterName: 'Owner A',
    token: 'outbox-secret-token',
    expiresAt: new Date('2026-12-08T00:00:00.000Z'),
  });
  const outboxRes = await jsonRequest(app, `/motion-api/admin/outbox?workspaceId=${WS_A}`);
  assert.equal(outboxRes.status, 200);
  const entry = outboxRes.body.entries.find((row: { template: string }) => row.template === 'invitation');
  assert.ok(entry);
  assert.equal(entry.toEmail, 'o***@example.com');
  assert.equal(entry.html, undefined);
  assert.equal(entry.text, undefined);
  assert.ok(!outboxRes.text.includes('outbox-secret-token'));
  const dispatch = await jsonRequest(app, '/motion-api/admin/outbox/dispatch', postJson({ limit: 10 }));
  assert.equal(dispatch.status, 200);
  assert.ok(ctx.mailer.sent.some(message => message.to === 'outbox-recipient@example.com'));

  stateRef.current = ownerAuth;
  const dispatchForbidden = await jsonRequest(app, '/motion-api/admin/outbox/dispatch', postJson({}));
  assert.equal(dispatchForbidden.status, 403);
  const ownerOutbox = await jsonRequest(app, `/motion-api/admin/outbox?workspaceId=${WS_B}`);
  assert.equal(ownerOutbox.status, 200);
  assert.ok(ownerOutbox.body.entries.every((row: { workspaceId: string }) => row.workspaceId === WS_A || row.workspaceId === null));

  const logs = await jsonRequest(app, '/motion-api/admin/audit-logs?limit=50');
  assert.equal(logs.status, 200);
  assert.ok(logs.body.logs.every((row: { workspaceId: string | null }) => row.workspaceId === WS_A || row.workspaceId === null));
});

function runningWorkspace(input: Record<string, unknown> | null): unknown {
  return input?.workspaceId;
}

test('member endpoints reject non-admin mutations and malformed payloads', async () => {
  const ctx = await setup();
  const editorAuth = editorAuthFor(EDITOR_A, WS_A);
  const ownerAuth = authFor(USER_A, WS_A);
  const stateRef = { current: editorAuth };
  const app = mountRoutes(ctx, stateRef);

  const listMembers = await jsonRequest(app, '/motion-api/workspace/members');
  assert.equal(listMembers.status, 200);
  assert.ok(listMembers.body.members.length >= 2);
  const invalidInvite = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'not-an-email', role: 'editor' }));
  assert.equal(invalidInvite.status, 403, 'editor lacks admin permission before payload validation');

  stateRef.current = ownerAuth;
  const badEmail = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'not-an-email', role: 'editor' }));
  assert.equal(badEmail.status, 400);
  const badRole = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'someone@example.com', role: 'owner' }));
  assert.equal(badRole.status, 400);
  const existingMember = await jsonRequest(app, '/motion-api/workspace/invitations', postJson({ email: 'editor-a@example.com', role: 'editor' }));
  assert.equal(existingMember.status, 400);
  const unknownAccept = await jsonRequest(app, '/motion-api/invitations/accept', postJson({ token: 'not-a-real-token' }));
  assert.equal(unknownAccept.status, 404);
});

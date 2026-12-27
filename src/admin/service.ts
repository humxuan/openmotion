import { createHash, randomBytes } from 'node:crypto';
import { CloudError } from '../contracts/errors.ts';
import { hasMinRole, hasScope, type AuthContext, type WorkspaceRole } from '../contracts/auth.ts';
import type { AppConfig } from '../infra/config.ts';
import { BillingError } from '../billing/errors.ts';
import type { BillingService } from '../billing/service.ts';
import type { PaymentOrderRow, PaymentRefundRow } from '../billing/store.ts';
import type { PaymentsService } from '../billing/payments/service.ts';
import type { NotificationService } from '../notifications/service.ts';
import { creditsToMicro } from '../billing/units.ts';
import type {
  AdminStore, AuditLogRow, InvitationRow, WorkspaceDirectoryRow, WorkspaceMemberRow,
  WorkspaceStateRow, WorkspaceStatus,
} from './store.ts';

export interface AdminClientMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface AdminServiceOptions {
  store: AdminStore;
  config: Partial<Pick<AppConfig,
    | 'AUTH_MODE' | 'DEV_USER_ID' | 'PLATFORM_ADMIN_USER_IDS' | 'AUDIT_LOG_RETENTION_DAYS'
    | 'INVITATION_TTL_DAYS' | 'SITE_NAME' | 'SITE_ORIGIN'
  >>;
  billing?: BillingService;
  payments?: PaymentsService;
  notifications?: NotificationService;
  now?: () => Date;
}

export interface AdminWorkspaceView {
  id: string;
  slug: string;
  name: string;
  ownerUserId: string;
  ownerEmail: string | null;
  ownerName: string | null;
  createdAt: Date;
  status: WorkspaceStatus;
  state: {
    status: WorkspaceStatus;
    reason: string | null;
    suspendedAt: Date | null;
  };
  planCode: string | null;
  planName: string | null;
  subscription: {
    status: string;
    billingCycle: string;
    seats: number;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
  } | null;
  credits: {
    balanceCredits: number;
    availableCredits: number;
    heldCredits: number;
    balanceMicro: number;
    availableMicro: number;
    heldMicro: number;
  } | null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_ROLES = ['admin', 'editor', 'viewer'] as const;
const MB_ROLE_RANK: Record<WorkspaceRole, number> = { viewer: 1, editor: 2, admin: 3, owner: 4 };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function serializeAuditLog(row: AuditLogRow) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorUserId: row.actorUserId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    ip: row.ip,
    userAgent: row.userAgent,
    metadata: row.metadata,
    createdAt: row.createdAt,
  };
}

export function serializeInvitation(row: InvitationRow, now: Date = new Date()) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    email: row.email,
    role: row.role,
    invitedBy: row.invitedBy,
    expiresAt: row.expiresAt,
    acceptedAt: row.acceptedAt,
    acceptedBy: row.acceptedBy,
    createdAt: row.createdAt,
    status: row.acceptedAt ? 'accepted' : row.expiresAt.getTime() <= now.getTime() ? 'expired' : 'pending',
  };
}

export function serializeMember(row: WorkspaceMemberRow) {
  return {
    userId: row.userId,
    role: row.role,
    email: row.email,
    displayName: row.displayName,
    createdAt: row.createdAt,
  };
}

export class AdminService {
  readonly store: AdminStore;
  private readonly config: AdminServiceOptions['config'];
  private readonly billing?: BillingService;
  private readonly payments?: PaymentsService;
  private readonly notifications?: NotificationService;
  private readonly nowFn: () => Date;

  constructor(options: AdminServiceOptions) {
    this.store = options.store;
    this.config = options.config;
    this.billing = options.billing;
    this.payments = options.payments;
    this.notifications = options.notifications;
    this.nowFn = options.now ?? (() => new Date());
  }

  private now(): Date {
    return this.nowFn();
  }

  private platformAdminIds(): string[] {
    return (this.config.PLATFORM_ADMIN_USER_IDS ?? '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean);
  }

  isPlatformAdmin(auth: Pick<AuthContext, 'userId' | 'authMode' | 'authMethod'>): boolean {
    const ids = this.platformAdminIds();
    if (ids.length > 0) return ids.includes(auth.userId);
    if (this.config.AUTH_MODE === 'dev') return auth.userId === this.config.DEV_USER_ID;
    return false;
  }

  private assertPlatformAdmin(auth: AuthContext): void {
    if (!this.isPlatformAdmin(auth)) {
      throw new CloudError('FORBIDDEN', 'Platform administrator access is required.');
    }
  }

  private assertWorkspaceAdmin(auth: AuthContext): void {
    if (!hasMinRole(auth, 'admin') || !hasScope(auth, 'workspace:admin')) {
      throw new CloudError('FORBIDDEN', 'Workspace administrator access is required.');
    }
  }

  // -------------------------------------------------------------------------
  // Audit logging
  // -------------------------------------------------------------------------

  async recordAudit(input: {
    workspaceId?: string | null;
    actorUserId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown>;
    ip?: string | null;
    userAgent?: string | null;
  }): Promise<AuditLogRow> {
    return this.store.insertAudit({
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : { workspaceId: null }),
      ...(input.actorUserId ? { actorUserId: input.actorUserId } : { actorUserId: null }),
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ? input.userAgent.slice(0, 300) : null,
      metadata: input.metadata ?? {},
      createdAt: this.now(),
    });
  }

  async listAuditLogs(auth: AuthContext, filter: {
    workspaceId?: string;
    action?: string;
    targetType?: string;
    targetId?: string;
    from?: Date;
    to?: Date;
    limit?: number;
    offset?: number;
  }): Promise<{ items: AuditLogRow[]; total: number; limit: number; offset: number }> {
    const platform = this.isPlatformAdmin(auth);
    let workspaceId = filter.workspaceId;
    if (platform) {
      // all workspaces unless filtered
    } else {
      this.assertWorkspaceAdmin(auth);
      if (workspaceId && workspaceId !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace audit access is not permitted.');
      }
      workspaceId = auth.workspaceId;
    }
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    const result = await this.store.listAudit({
      ...(workspaceId ? { workspaceId } : {}),
      ...(filter.action ? { action: filter.action } : {}),
      ...(filter.targetType ? { targetType: filter.targetType } : {}),
      ...(filter.targetId ? { targetId: filter.targetId } : {}),
      ...(filter.from ? { from: filter.from } : {}),
      ...(filter.to ? { to: filter.to } : {}),
      limit,
      offset,
    });
    return { ...result, limit, offset };
  }

  /** Prune audit rows older than the retention window (never below the legal 6 months). */
  async pruneAuditLogs(now = this.now()): Promise<{ retentionDays: number; cutoff: Date; deleted: number }> {
    const configured = this.config.AUDIT_LOG_RETENTION_DAYS ?? 180;
    const retentionDays = Math.max(180, Math.floor(Number.isFinite(configured) ? configured : 180));
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60_000);
    const deleted = await this.store.pruneAudit(cutoff);
    return { retentionDays, cutoff, deleted };
  }

  // -------------------------------------------------------------------------
  // Workspaces: list, detail, status, credits
  // -------------------------------------------------------------------------

  async getWorkspaceStatus(workspaceId: string): Promise<WorkspaceStateRow | null> {
    return this.store.getWorkspaceState(workspaceId);
  }

  private async workspaceView(workspace: WorkspaceDirectoryRow): Promise<AdminWorkspaceView> {
    const state = await this.store.getWorkspaceState(workspace.id);
    const status: WorkspaceStatus = state?.status === 'suspended' ? 'suspended' : 'active';
    let planCode: string | null = null;
    let planName: string | null = null;
    let subscription: AdminWorkspaceView['subscription'] = null;
    let credits: AdminWorkspaceView['credits'] = null;
    if (this.billing) {
      try {
        const summary = await this.billing.getSubscriptionSummary(workspace.id);
        planCode = summary.planCode;
        planName = summary.planName;
        subscription = summary.subscription
          ? {
              status: summary.subscription.status,
              billingCycle: summary.subscription.billingCycle,
              seats: summary.subscription.seats,
              currentPeriodEnd: summary.subscription.currentPeriodEnd,
              cancelAtPeriodEnd: summary.subscription.cancelAtPeriodEnd,
            }
          : null;
        credits = {
          balanceCredits: summary.credits.balanceCredits,
          availableCredits: summary.credits.availableCredits,
          heldCredits: summary.credits.heldCredits,
          balanceMicro: summary.credits.balanceMicro,
          availableMicro: summary.credits.availableMicro,
          heldMicro: summary.credits.heldMicro,
        };
      } catch {
        // Billing not seeded / unavailable must not break the admin directory.
      }
    }
    return {
      ...workspace,
      status,
      state: {
        status,
        reason: state?.reason ?? null,
        suspendedAt: state?.suspendedAt ?? null,
      },
      planCode,
      planName,
      subscription,
      credits,
    };
  }

  async listWorkspaces(auth: AuthContext, options: { query?: string; limit?: number; offset?: number } = {}): Promise<{
    items: AdminWorkspaceView[];
    total: number;
    limit: number;
    offset: number;
  }> {
    this.assertPlatformAdmin(auth);
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const page = await this.store.listWorkspaces({
      ...(options.query ? { query: options.query } : {}),
      limit,
      offset,
    });
    const items = await Promise.all(page.items.map(workspace => this.workspaceView(workspace)));
    return { items, total: page.total, limit, offset };
  }

  async getWorkspaceDetail(auth: AuthContext, workspaceId: string): Promise<{
    workspace: AdminWorkspaceView;
    members: ReturnType<typeof serializeMember>[];
    recentOrders: Record<string, unknown>[];
    recentAudit: ReturnType<typeof serializeAuditLog>[];
  }> {
    const platform = this.isPlatformAdmin(auth);
    if (!platform) {
      this.assertWorkspaceAdmin(auth);
      if (workspaceId !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace administration is not permitted.');
      }
    }
    const workspace = await this.store.getWorkspace(workspaceId);
    if (!workspace) throw new CloudError('NOT_FOUND', 'Workspace not found.', { status: 404 });
    const [view, members, recentAudit] = await Promise.all([
      this.workspaceView(workspace),
      this.store.listMembers(workspaceId),
      this.store.listAudit({ workspaceId, limit: 10, offset: 0 }),
    ]);
    let recentOrders: Record<string, unknown>[] = [];
    if (this.payments) {
      try {
        const orders = await this.payments.listOrders(workspaceId, { limit: 10, offset: 0 });
        recentOrders = orders.map(order => ({
          id: order.id,
          outTradeNo: order.outTradeNo,
          purpose: order.purpose,
          provider: order.provider,
          amountMinor: order.amountMinor,
          currency: order.currency,
          status: order.status,
          createdAt: order.createdAt,
        }));
      } catch {
        recentOrders = [];
      }
    }
    return {
      workspace: view,
      members: members.map(serializeMember),
      recentOrders,
      recentAudit: recentAudit.items.map(serializeAuditLog),
    };
  }

  async setWorkspaceStatus(
    auth: AuthContext,
    workspaceId: string,
    input: { status: WorkspaceStatus; reason?: string },
    meta: AdminClientMeta = {},
  ): Promise<{ workspace: AdminWorkspaceView; state: WorkspaceStateRow }> {
    this.assertPlatformAdmin(auth);
    if (input.status !== 'active' && input.status !== 'suspended') {
      throw new CloudError('INVALID_ARGUMENT', "status must be 'active' or 'suspended'.");
    }
    const workspace = await this.store.getWorkspace(workspaceId);
    if (!workspace) throw new CloudError('NOT_FOUND', 'Workspace not found.', { status: 404 });
    const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
    const state = await this.store.setWorkspaceState({
      workspaceId,
      status: input.status,
      reason: reason || null,
      suspendedBy: input.status === 'suspended' ? auth.userId : null,
    });
    await this.recordAudit({
      workspaceId,
      actorUserId: auth.userId,
      action: input.status === 'suspended' ? 'workspace.suspend' : 'workspace.reactivate',
      targetType: 'workspace',
      targetId: workspaceId,
      metadata: { status: input.status, ...(reason ? { reason } : {}) },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    const view = await this.workspaceView(workspace);
    return { workspace: view, state };
  }

  async adjustWorkspaceCredits(
    auth: AuthContext,
    workspaceId: string,
    input: {
      amountCredits?: number;
      amountMicro?: number;
      reason: string;
      expiresAt?: string | null;
      idempotencyKey?: string;
    },
    meta: AdminClientMeta = {},
  ): Promise<{
    duplicate: boolean;
    credits: ReturnType<BillingService['toCreditsView']>;
    ledger: {
      id: string;
      delta: number;
      deltaDisplay: number;
      balanceAfter: number;
      balanceAfterDisplay: number;
      entryType: string;
    };
    workspaceId: string;
  }> {
    if (!this.billing) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Billing is not enabled.', { status: 503 });
    }
    const platform = this.isPlatformAdmin(auth);
    if (!platform) {
      this.assertWorkspaceAdmin(auth);
      if (workspaceId !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace credit adjustment is not permitted.');
      }
    }
    const workspace = await this.store.getWorkspace(workspaceId);
    if (platform && !workspace) {
      throw new CloudError('NOT_FOUND', 'Workspace not found.', { status: 404 });
    }
    let amountMicro: number;
    if (typeof input.amountCredits === 'number' && Number.isFinite(input.amountCredits)) {
      amountMicro = creditsToMicro(input.amountCredits);
    } else if (typeof input.amountMicro === 'number' && Number.isFinite(input.amountMicro)) {
      amountMicro = Math.round(input.amountMicro);
    } else {
      throw new BillingError('invalid_billing_argument', 'amountCredits or amountMicro is required.');
    }
    if (amountMicro === 0) {
      throw new BillingError('invalid_billing_argument', 'Adjustment amount must be non-zero.');
    }
    const reason = input.reason.trim();
    if (!reason) throw new BillingError('invalid_billing_argument', 'reason is required.');
    let expiresAt: Date | null = null;
    if (input.expiresAt) {
      const parsed = new Date(input.expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new BillingError('invalid_billing_argument', 'expiresAt must be a valid ISO date.');
      }
      expiresAt = parsed;
    }
    const idempotencyKey = input.idempotencyKey?.trim() || `admin-adjust:${randomBytes(16).toString('hex')}`;
    const result = await this.billing.adjustCredits({
      workspaceId,
      amountMicro,
      idempotencyKey,
      refType: 'admin',
      reason,
      expiresAt,
    });
    const credits = this.billing.toCreditsView(result.account);
    const ledger = {
      id: result.ledger.id,
      delta: result.ledger.delta,
      deltaDisplay: result.ledger.delta / 1_000_000,
      balanceAfter: result.ledger.balanceAfter,
      balanceAfterDisplay: result.ledger.balanceAfter / 1_000_000,
      entryType: result.ledger.entryType,
    };
    await this.recordAudit({
      workspaceId,
      actorUserId: auth.userId,
      action: 'billing.credits_adjust',
      targetType: 'billing_account',
      targetId: workspaceId,
      metadata: {
        amountCredits: amountMicro / 1_000_000,
        reason,
        ledgerId: result.ledger.id,
        duplicate: result.duplicate,
      },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    if (this.notifications) {
      try {
        await this.notifications.creditsLow({
          workspaceId,
          availableMicro: credits.availableMicro,
          userId: workspace?.ownerUserId ?? auth.userId,
        });
      } catch {
        // Notification delivery must not fail the ledger adjustment.
      }
    }
    return { duplicate: result.duplicate, credits, ledger, workspaceId };
  }

  async refundWorkspaceOrder(
    auth: AuthContext,
    workspaceId: string,
    orderId: string,
    input: { amountMinor?: number; reason?: string; idempotencyKey?: string },
    meta: AdminClientMeta = {},
  ): Promise<{ refund: PaymentRefundRow; order: PaymentOrderRow }> {
    if (!this.payments) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Payments are not enabled.', { status: 503 });
    }
    const platform = this.isPlatformAdmin(auth);
    if (!platform) {
      this.assertWorkspaceAdmin(auth);
      if (workspaceId !== auth.workspaceId) {
        throw new CloudError('FORBIDDEN', 'Cross-workspace refunds are not permitted.');
      }
    }
    const workspace = await this.store.getWorkspace(workspaceId);
    if (platform && !workspace) {
      throw new CloudError('NOT_FOUND', 'Workspace not found.', { status: 404 });
    }
    const result = await this.payments.requestRefund({
      workspaceId,
      userId: auth.userId,
      orderId,
      ...(input.amountMinor !== undefined ? { amountMinor: input.amountMinor } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
    await this.recordAudit({
      workspaceId,
      actorUserId: auth.userId,
      action: 'billing.refund',
      targetType: 'payment_order',
      targetId: result.order.id,
      metadata: {
        refundId: result.refund.id,
        amountMinor: result.refund.amountMinor,
        status: result.refund.status,
        ...(input.reason ? { reason: input.reason.slice(0, 200) } : {}),
      },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return result;
  }

  // -------------------------------------------------------------------------
  // Workspace members and invitations
  // -------------------------------------------------------------------------

  async listMembers(auth: AuthContext): Promise<ReturnType<typeof serializeMember>[]> {
    const members = await this.store.listMembers(auth.workspaceId);
    return members.map(serializeMember);
  }

  async updateMemberRole(
    auth: AuthContext,
    userId: string,
    role: string,
    meta: AdminClientMeta = {},
  ): Promise<ReturnType<typeof serializeMember>> {
    this.assertWorkspaceAdmin(auth);
    if (!['admin', 'editor', 'viewer'].includes(role)) {
      throw new CloudError('INVALID_ARGUMENT', "role must be 'admin', 'editor' or 'viewer'.");
    }
    const target = await this.store.getMember(auth.workspaceId, userId);
    if (!target) throw new CloudError('NOT_FOUND', 'Workspace member not found.', { status: 404 });
    if (target.role === 'owner') {
      throw new CloudError('FORBIDDEN', 'The workspace owner role cannot be changed here.');
    }
    if (userId === auth.userId && MB_ROLE_RANK[role as WorkspaceRole] < MB_ROLE_RANK[target.role]) {
      throw new CloudError('FORBIDDEN', 'You cannot demote your own workspace role.');
    }
    const updated = await this.store.updateMemberRole(auth.workspaceId, userId, role as WorkspaceRole);
    if (!updated) throw new CloudError('NOT_FOUND', 'Workspace member not found.', { status: 404 });
    await this.recordAudit({
      workspaceId: auth.workspaceId,
      actorUserId: auth.userId,
      action: 'member.role_update',
      targetType: 'workspace_member',
      targetId: userId,
      metadata: { previousRole: target.role, role },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return serializeMember(updated);
  }

  async removeMember(auth: AuthContext, userId: string, meta: AdminClientMeta = {}): Promise<{ removed: true; userId: string }> {
    this.assertWorkspaceAdmin(auth);
    if (userId === auth.userId) {
      throw new CloudError('FORBIDDEN', 'You cannot remove yourself from the workspace.');
    }
    const target = await this.store.getMember(auth.workspaceId, userId);
    if (!target) throw new CloudError('NOT_FOUND', 'Workspace member not found.', { status: 404 });
    if (target.role === 'owner') {
      throw new CloudError('FORBIDDEN', 'The workspace owner cannot be removed.');
    }
    await this.store.removeMember(auth.workspaceId, userId);
    await this.recordAudit({
      workspaceId: auth.workspaceId,
      actorUserId: auth.userId,
      action: 'member.remove',
      targetType: 'workspace_member',
      targetId: userId,
      metadata: { role: target.role },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return { removed: true, userId };
  }

  async listInvitations(auth: AuthContext, page: { limit?: number; offset?: number } = {}): Promise<ReturnType<typeof serializeInvitation>[]> {
    this.assertWorkspaceAdmin(auth);
    const limit = Math.min(Math.max(1, Math.floor(page.limit ?? 50)), 100);
    const offset = Math.max(0, Math.floor(page.offset ?? 0));
    const rows = await this.store.listInvitations(auth.workspaceId, { limit, offset });
    const now = this.now();
    return rows.map(row => serializeInvitation(row, now));
  }

  async createInvitation(
    auth: AuthContext,
    input: { email: string; role: string },
    meta: AdminClientMeta = {},
  ): Promise<{ invitation: ReturnType<typeof serializeInvitation>; emailQueued: boolean; reused: boolean }> {
    this.assertWorkspaceAdmin(auth);
    const email = input.email.trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) {
      throw new CloudError('INVALID_ARGUMENT', 'A valid email address is required.');
    }
    const role = input.role.trim();
    if (!INVITE_ROLES.includes(role as typeof INVITE_ROLES[number])) {
      throw new CloudError('INVALID_ARGUMENT', "role must be 'admin', 'editor' or 'viewer'.");
    }
    const existingUser = await this.store.findUserByEmail(email);
    if (existingUser) {
      const existingMember = await this.store.getMember(auth.workspaceId, existingUser.id);
      if (existingMember) {
        throw new CloudError('INVALID_ARGUMENT', 'User is already a workspace member.');
      }
    }
    const now = this.now();
    const ttlDays = Math.max(1, Math.min(30, this.config.INVITATION_TTL_DAYS ?? 7));
    const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60_000);
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const pending = await this.store.findPendingInvitation(auth.workspaceId, email, now);
    const invitation = pending
      ? await this.store.updateInvitation(pending.id, {
          tokenHash,
          role: role as WorkspaceMemberRow['role'],
          expiresAt,
        })
      : await this.store.insertInvitation({
          workspaceId: auth.workspaceId,
          email,
          role: role as WorkspaceMemberRow['role'],
          tokenHash,
          invitedBy: auth.userId,
          expiresAt,
        });
    const workspace = await this.store.getWorkspace(auth.workspaceId);
    const inviterName = auth.displayName || auth.email || 'Administrator';
    let emailQueued = false;
    if (this.notifications) {
      try {
        const result = await this.notifications.notifyInvitation({
          workspaceId: auth.workspaceId,
          email,
          role,
          inviterName,
          workspaceName: workspace?.name ?? undefined,
          token,
          expiresAt,
        });
        emailQueued = Boolean(result.outbox);
      } catch {
        emailQueued = false;
      }
    }
    await this.recordAudit({
      workspaceId: auth.workspaceId,
      actorUserId: auth.userId,
      action: pending ? 'member.invite_resend' : 'member.invite',
      targetType: 'invitation',
      targetId: invitation.id,
      metadata: { email, role },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return { invitation: serializeInvitation(invitation, now), emailQueued, reused: Boolean(pending) };
  }

  async revokeInvitation(auth: AuthContext, invitationId: string, meta: AdminClientMeta = {}): Promise<{ revoked: true; id: string }> {
    this.assertWorkspaceAdmin(auth);
    const invitation = await this.store.getInvitation(invitationId);
    if (!invitation || invitation.workspaceId !== auth.workspaceId) {
      throw new CloudError('NOT_FOUND', 'Invitation not found.', { status: 404 });
    }
    if (invitation.acceptedAt) {
      throw new CloudError('INVALID_ARGUMENT', 'Accepted invitations cannot be revoked.');
    }
    await this.store.updateInvitation(invitation.id, { expiresAt: new Date(0) });
    await this.recordAudit({
      workspaceId: auth.workspaceId,
      actorUserId: auth.userId,
      action: 'member.invite_revoke',
      targetType: 'invitation',
      targetId: invitation.id,
      metadata: { email: invitation.email },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return { revoked: true, id: invitation.id };
  }

  async acceptInvitation(auth: AuthContext, token: string, meta: AdminClientMeta = {}): Promise<{
    workspaceId: string;
    role: WorkspaceRole;
    invitation: ReturnType<typeof serializeInvitation>;
  }> {
    const trimmed = token.trim();
    if (!trimmed) throw new CloudError('INVALID_ARGUMENT', 'Invitation token is required.');
    const now = this.now();
    const invitation = await this.store.getInvitationByTokenHash(sha256Hex(trimmed));
    if (!invitation) throw new CloudError('NOT_FOUND', 'Invitation not found.', { status: 404 });
    if (invitation.acceptedAt) {
      throw new CloudError('INVALID_ARGUMENT', 'Invitation has already been accepted.');
    }
    if (invitation.expiresAt.getTime() <= now.getTime()) {
      throw new CloudError('INVALID_ARGUMENT', 'Invitation has expired.');
    }
    const user = await this.store.findUserById(auth.userId);
    const userEmail = (user?.email ?? auth.email ?? '').trim().toLowerCase();
    if (!userEmail || userEmail !== invitation.email.trim().toLowerCase()) {
      throw new CloudError('FORBIDDEN', 'Invitation email does not match the signed-in account.');
    }
    const role = invitation.role as WorkspaceRole;
    await this.store.upsertMember(invitation.workspaceId, auth.userId, role);
    const updated = await this.store.updateInvitation(invitation.id, {
      acceptedAt: now,
      acceptedBy: auth.userId,
    });
    await this.recordAudit({
      workspaceId: invitation.workspaceId,
      actorUserId: auth.userId,
      action: 'member.accept',
      targetType: 'invitation',
      targetId: invitation.id,
      metadata: { role, email: invitation.email },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return {
      workspaceId: invitation.workspaceId,
      role,
      invitation: serializeInvitation(updated, now),
    };
  }
}

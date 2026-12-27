import { randomUUID } from 'node:crypto';
import type { WorkspaceRole } from '../contracts/auth.ts';
import type { auditLogs, invitations, workspaceStates } from '../db/schema/saas/ops.ts';

export type AuditLogRow = typeof auditLogs.$inferSelect;
export type NewAuditLog = Partial<AuditLogRow> & Pick<AuditLogRow, 'action'>;
export type WorkspaceStateRow = typeof workspaceStates.$inferSelect;
export type WorkspaceStatus = 'active' | 'suspended';
export type InvitationRow = typeof invitations.$inferSelect;
export type NewInvitation = Partial<InvitationRow> & Pick<InvitationRow,
  'workspaceId' | 'email' | 'role' | 'tokenHash' | 'invitedBy' | 'expiresAt'>;

export interface WorkspaceDirectoryRow {
  id: string;
  slug: string;
  name: string;
  ownerUserId: string;
  ownerEmail: string | null;
  ownerName: string | null;
  createdAt: Date;
}

export interface WorkspaceMemberRow {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  email: string | null;
  displayName: string | null;
  createdAt: Date;
}

export interface UserDirectoryRow {
  id: string;
  email: string | null;
  displayName: string;
  createdAt: Date;
}

export interface AuditListFilter {
  workspaceId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  from?: Date;
  to?: Date;
  limit: number;
  offset: number;
}

export interface AdminStore {
  readonly kind: 'memory' | 'postgres';
  insertAudit(values: NewAuditLog): Promise<AuditLogRow>;
  listAudit(filter: AuditListFilter): Promise<{ items: AuditLogRow[]; total: number }>;
  pruneAudit(before: Date): Promise<number>;

  getWorkspaceState(workspaceId: string): Promise<WorkspaceStateRow | null>;
  setWorkspaceState(input: {
    workspaceId: string;
    status: WorkspaceStatus;
    reason?: string | null;
    suspendedBy?: string | null;
  }): Promise<WorkspaceStateRow>;

  listWorkspaces(options: { query?: string; limit: number; offset: number }): Promise<{ items: WorkspaceDirectoryRow[]; total: number }>;
  getWorkspace(id: string): Promise<WorkspaceDirectoryRow | null>;

  listMembers(workspaceId: string): Promise<WorkspaceMemberRow[]>;
  getMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null>;
  upsertMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMemberRow>;
  updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMemberRow | null>;
  removeMember(workspaceId: string, userId: string): Promise<boolean>;

  findUserById(id: string): Promise<UserDirectoryRow | null>;
  findUserByEmail(email: string): Promise<UserDirectoryRow | null>;

  insertInvitation(values: NewInvitation): Promise<InvitationRow>;
  getInvitation(id: string): Promise<InvitationRow | null>;
  getInvitationByTokenHash(tokenHash: string): Promise<InvitationRow | null>;
  findPendingInvitation(workspaceId: string, email: string, now: Date): Promise<InvitationRow | null>;
  updateInvitation(id: string, patch: Partial<Pick<InvitationRow,
    'role' | 'tokenHash' | 'expiresAt' | 'acceptedAt' | 'acceptedBy'>>): Promise<InvitationRow>;
  listInvitations(workspaceId: string, options: { limit: number; offset: number }): Promise<InvitationRow[]>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export interface MemoryAdminSeed {
  workspaces?: WorkspaceDirectoryRow[];
  members?: WorkspaceMemberRow[];
  users?: UserDirectoryRow[];
  states?: WorkspaceStateRow[];
}

export class MemoryAdminStore implements AdminStore {
  readonly kind = 'memory' as const;
  private readonly audit: AuditLogRow[] = [];
  private readonly states = new Map<string, WorkspaceStateRow>();
  private readonly workspaces: WorkspaceDirectoryRow[];
  private readonly members: WorkspaceMemberRow[];
  private readonly users: UserDirectoryRow[];
  private readonly invitations: InvitationRow[] = [];
  private auditId = 1;

  constructor(seed: MemoryAdminSeed = {}) {
    this.workspaces = clone(seed.workspaces ?? []);
    this.members = clone(seed.members ?? []);
    this.users = clone(seed.users ?? []);
    for (const state of seed.states ?? []) this.states.set(state.workspaceId, clone(state));
  }

  async insertAudit(values: NewAuditLog): Promise<AuditLogRow> {
    const row: AuditLogRow = {
      id: values.id ?? this.auditId++,
      workspaceId: values.workspaceId ?? null,
      actorUserId: values.actorUserId ?? null,
      action: values.action,
      targetType: values.targetType ?? null,
      targetId: values.targetId ?? null,
      ip: values.ip ?? null,
      userAgent: values.userAgent ?? null,
      metadata: (values.metadata ?? {}) as Record<string, unknown>,
      createdAt: values.createdAt ?? new Date(),
    };
    this.audit.push(row);
    return clone(row);
  }

  async listAudit(filter: AuditListFilter): Promise<{ items: AuditLogRow[]; total: number }> {
    const matched = this.audit
      .filter(row => (filter.workspaceId ? row.workspaceId === filter.workspaceId : true))
      .filter(row => (filter.action ? row.action === filter.action : true))
      .filter(row => (filter.targetType ? row.targetType === filter.targetType : true))
      .filter(row => (filter.targetId ? row.targetId === filter.targetId : true))
      .filter(row => (filter.from ? row.createdAt.getTime() >= filter.from.getTime() : true))
      .filter(row => (filter.to ? row.createdAt.getTime() <= filter.to.getTime() : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);
    return {
      items: clone(matched.slice(filter.offset, filter.offset + filter.limit)),
      total: matched.length,
    };
  }

  async pruneAudit(before: Date): Promise<number> {
    const keep: AuditLogRow[] = [];
    let removed = 0;
    for (const row of this.audit) {
      if (row.createdAt.getTime() < before.getTime()) removed += 1;
      else keep.push(row);
    }
    this.audit.length = 0;
    this.audit.push(...keep);
    return removed;
  }

  async getWorkspaceState(workspaceId: string): Promise<WorkspaceStateRow | null> {
    const row = this.states.get(workspaceId);
    return row ? clone(row) : null;
  }

  async setWorkspaceState(input: {
    workspaceId: string;
    status: WorkspaceStatus;
    reason?: string | null;
    suspendedBy?: string | null;
  }): Promise<WorkspaceStateRow> {
    const now = new Date();
    const existing = this.states.get(input.workspaceId);
    const row: WorkspaceStateRow = {
      workspaceId: input.workspaceId,
      status: input.status,
      reason: input.reason ?? null,
      suspendedBy: input.status === 'suspended' ? input.suspendedBy ?? null : null,
      suspendedAt: input.status === 'suspended' ? now : null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.states.set(input.workspaceId, row);
    return clone(row);
  }

  async listWorkspaces(options: { query?: string; limit: number; offset: number }): Promise<{ items: WorkspaceDirectoryRow[]; total: number }> {
    const query = options.query?.trim().toLowerCase();
    const matched = this.workspaces
      .filter(row => {
        if (!query) return true;
        return row.id.toLowerCase() === query
          || row.slug.toLowerCase().includes(query)
          || row.name.toLowerCase().includes(query)
          || (row.ownerEmail ?? '').toLowerCase().includes(query);
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return {
      items: clone(matched.slice(options.offset, options.offset + options.limit)),
      total: matched.length,
    };
  }

  async getWorkspace(id: string): Promise<WorkspaceDirectoryRow | null> {
    const row = this.workspaces.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async listMembers(workspaceId: string): Promise<WorkspaceMemberRow[]> {
    return clone(this.members
      .filter(row => row.workspaceId === workspaceId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()));
  }

  async getMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null> {
    const row = this.members.find(item => item.workspaceId === workspaceId && item.userId === userId);
    return row ? clone(row) : null;
  }

  async upsertMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMemberRow> {
    const existing = this.members.find(item => item.workspaceId === workspaceId && item.userId === userId);
    const user = this.users.find(item => item.id === userId);
    if (existing) {
      existing.role = role;
      if (user) {
        existing.email = user.email;
        existing.displayName = user.displayName;
      }
      return clone(existing);
    }
    const row: WorkspaceMemberRow = {
      workspaceId,
      userId,
      role,
      email: user?.email ?? null,
      displayName: user?.displayName ?? null,
      createdAt: new Date(),
    };
    this.members.push(row);
    return clone(row);
  }

  async updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMemberRow | null> {
    const existing = this.members.find(item => item.workspaceId === workspaceId && item.userId === userId);
    if (!existing) return null;
    existing.role = role;
    return clone(existing);
  }

  async removeMember(workspaceId: string, userId: string): Promise<boolean> {
    const index = this.members.findIndex(item => item.workspaceId === workspaceId && item.userId === userId);
    if (index < 0) return false;
    this.members.splice(index, 1);
    return true;
  }

  async findUserById(id: string): Promise<UserDirectoryRow | null> {
    const row = this.users.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async findUserByEmail(email: string): Promise<UserDirectoryRow | null> {
    const normalized = email.trim().toLowerCase();
    const row = this.users.find(item => (item.email ?? '').toLowerCase() === normalized);
    return row ? clone(row) : null;
  }

  async insertInvitation(values: NewInvitation): Promise<InvitationRow> {
    const row: InvitationRow = {
      id: values.id ?? randomUUID(),
      workspaceId: values.workspaceId,
      email: values.email.trim().toLowerCase(),
      role: values.role,
      tokenHash: values.tokenHash,
      invitedBy: values.invitedBy,
      expiresAt: values.expiresAt,
      acceptedAt: values.acceptedAt ?? null,
      acceptedBy: values.acceptedBy ?? null,
      createdAt: values.createdAt ?? new Date(),
    };
    this.invitations.push(row);
    return clone(row);
  }

  async getInvitation(id: string): Promise<InvitationRow | null> {
    const row = this.invitations.find(item => item.id === id);
    return row ? clone(row) : null;
  }

  async getInvitationByTokenHash(tokenHash: string): Promise<InvitationRow | null> {
    const row = this.invitations.find(item => item.tokenHash === tokenHash);
    return row ? clone(row) : null;
  }

  async findPendingInvitation(workspaceId: string, email: string, now: Date): Promise<InvitationRow | null> {
    const normalized = email.trim().toLowerCase();
    const row = this.invitations.find(item =>
      item.workspaceId === workspaceId
      && item.email === normalized
      && item.acceptedAt === null
      && item.expiresAt.getTime() > now.getTime());
    return row ? clone(row) : null;
  }

  async updateInvitation(id: string, patch: Partial<Pick<InvitationRow,
    'role' | 'tokenHash' | 'expiresAt' | 'acceptedAt' | 'acceptedBy'>>): Promise<InvitationRow> {
    const row = this.invitations.find(item => item.id === id);
    if (!row) throw new Error(`Invitation not found: ${id}`);
    Object.assign(row, patch);
    return clone(row);
  }

  async listInvitations(workspaceId: string, options: { limit: number; offset: number }): Promise<InvitationRow[]> {
    return clone(this.invitations
      .filter(item => item.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(options.offset, options.offset + options.limit));
  }
}

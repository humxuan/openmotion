import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, asc, desc, eq, gt, ilike, isNull, lt, or, sql } from 'drizzle-orm';
import type { WorkspaceRole } from '../contracts/auth.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import * as saasSchema from '../db/schema/saas/index.ts';
import { users, workspaceMembers, workspaces } from '../db/schema/auth.ts';
import { auditLogs, invitations, workspaceStates } from '../db/schema/saas/ops.ts';
import type {
  AdminStore, AuditListFilter, AuditLogRow, InvitationRow, NewAuditLog, NewInvitation,
  UserDirectoryRow, WorkspaceDirectoryRow, WorkspaceMemberRow, WorkspaceStateRow, WorkspaceStatus,
} from './store.ts';

type SaasDb = NodePgDatabase<typeof saasSchema>;

function asSaas(db: Database): SaasDb {
  return db as unknown as SaasDb;
}

function mapMember(row: {
  workspaceId: string;
  userId: string;
  role: string;
  email: string | null;
  displayName: string | null;
  createdAt: Date;
}): WorkspaceMemberRow {
  return {
    workspaceId: row.workspaceId,
    userId: row.userId,
    role: row.role as WorkspaceRole,
    email: row.email,
    displayName: row.displayName,
    createdAt: row.createdAt,
  };
}

export function createPostgresAdminStore(db: Database): AdminStore {
  const sdb = asSaas(db);

  const memberQuery = () => db
    .select({
      workspaceId: workspaceMembers.workspaceId,
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      email: users.email,
      displayName: users.displayName,
      createdAt: workspaceMembers.createdAt,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(workspaceMembers.userId, users.id));

  const fetchMember = async (workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null> => {
    const rows = await memberQuery()
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
      .limit(1);
    return rows[0] ? mapMember(rows[0]) : null;
  };

  return {
    kind: 'postgres',

    async insertAudit(values: NewAuditLog): Promise<AuditLogRow> {
      const [row] = await sdb
        .insert(auditLogs)
        .values(asInsert(auditLogs, values))
        .returning();
      if (!row) throw new Error('Failed to insert audit log');
      return row;
    },

    async listAudit(filter: AuditListFilter): Promise<{ items: AuditLogRow[]; total: number }> {
      const conditions = [];
      if (filter.workspaceId) conditions.push(eq(auditLogs.workspaceId, filter.workspaceId));
      if (filter.action) conditions.push(eq(auditLogs.action, filter.action));
      if (filter.targetType) conditions.push(eq(auditLogs.targetType, filter.targetType));
      if (filter.targetId) conditions.push(eq(auditLogs.targetId, filter.targetId));
      if (filter.from) conditions.push(sql`${auditLogs.createdAt} >= ${filter.from}`);
      if (filter.to) conditions.push(sql`${auditLogs.createdAt} <= ${filter.to}`);
      const where = conditions.length > 0 ? and(...conditions) : sql`true`;
      const [countRow] = await sdb
        .select({ count: sql<string>`count(*)` })
        .from(auditLogs)
        .where(where);
      const items = await sdb
        .select()
        .from(auditLogs)
        .where(where)
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(filter.limit)
        .offset(filter.offset);
      return { items, total: Number(countRow?.count ?? 0) };
    },

    async pruneAudit(before: Date): Promise<number> {
      const rows = await sdb
        .delete(auditLogs)
        .where(lt(auditLogs.createdAt, before))
        .returning({ id: auditLogs.id });
      return rows.length;
    },

    async getWorkspaceState(workspaceId: string): Promise<WorkspaceStateRow | null> {
      const rows = await sdb.select().from(workspaceStates)
        .where(eq(workspaceStates.workspaceId, workspaceId)).limit(1);
      return rows[0] ?? null;
    },

    async setWorkspaceState(input: {
      workspaceId: string;
      status: WorkspaceStatus;
      reason?: string | null;
      suspendedBy?: string | null;
    }): Promise<WorkspaceStateRow> {
      const now = new Date();
      const suspended = input.status === 'suspended';
      const values = {
        workspaceId: input.workspaceId,
        status: input.status,
        reason: input.reason ?? null,
        suspendedBy: suspended ? input.suspendedBy ?? null : null,
        suspendedAt: suspended ? now : null,
        createdAt: now,
        updatedAt: now,
      };
      const [row] = await sdb
        .insert(workspaceStates)
        .values(asInsert(workspaceStates, values))
        .onConflictDoUpdate({
          target: workspaceStates.workspaceId,
          set: asUpdate(workspaceStates, {
            status: values.status,
            reason: values.reason,
            suspendedBy: values.suspendedBy,
            suspendedAt: values.suspendedAt,
            updatedAt: now,
          }),
        })
        .returning();
      if (!row) throw new Error('Failed to update workspace state');
      return row;
    },

    async listWorkspaces(options: { query?: string; limit: number; offset: number }): Promise<{ items: WorkspaceDirectoryRow[]; total: number }> {
      const query = options.query?.trim();
      const where = query
        ? or(
            ilike(workspaces.name, `%${query}%`),
            ilike(workspaces.slug, `%${query}%`),
            ilike(users.email, `%${query}%`),
            sql`${workspaces.id}::text = ${query}`,
          )
        : sql`true`;
      const [countRow] = await db
        .select({ count: sql<string>`count(*)` })
        .from(workspaces)
        .leftJoin(users, eq(workspaces.ownerUserId, users.id))
        .where(where);
      const rows = await db
        .select({
          id: workspaces.id,
          slug: workspaces.slug,
          name: workspaces.name,
          ownerUserId: workspaces.ownerUserId,
          ownerEmail: users.email,
          ownerName: users.displayName,
          createdAt: workspaces.createdAt,
        })
        .from(workspaces)
        .leftJoin(users, eq(workspaces.ownerUserId, users.id))
        .where(where)
        .orderBy(desc(workspaces.createdAt))
        .limit(options.limit)
        .offset(options.offset);
      return {
        items: rows.map(row => ({
          id: row.id,
          slug: row.slug,
          name: row.name,
          ownerUserId: row.ownerUserId,
          ownerEmail: row.ownerEmail ?? null,
          ownerName: row.ownerName ?? null,
          createdAt: row.createdAt,
        })),
        total: Number(countRow?.count ?? 0),
      };
    },

    async getWorkspace(id: string): Promise<WorkspaceDirectoryRow | null> {
      const rows = await db
        .select({
          id: workspaces.id,
          slug: workspaces.slug,
          name: workspaces.name,
          ownerUserId: workspaces.ownerUserId,
          ownerEmail: users.email,
          ownerName: users.displayName,
          createdAt: workspaces.createdAt,
        })
        .from(workspaces)
        .leftJoin(users, eq(workspaces.ownerUserId, users.id))
        .where(eq(workspaces.id, id))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        ownerUserId: row.ownerUserId,
        ownerEmail: row.ownerEmail ?? null,
        ownerName: row.ownerName ?? null,
        createdAt: row.createdAt,
      };
    },

    async listMembers(workspaceId: string): Promise<WorkspaceMemberRow[]> {
      const rows = await memberQuery()
        .where(eq(workspaceMembers.workspaceId, workspaceId))
        .orderBy(asc(workspaceMembers.createdAt));
      return rows.map(mapMember);
    },

    async getMember(workspaceId: string, userId: string): Promise<WorkspaceMemberRow | null> {
      return fetchMember(workspaceId, userId);
    },

    async upsertMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMemberRow> {
      await db
        .insert(workspaceMembers)
        .values(asInsert(workspaceMembers, { workspaceId, userId, role, createdAt: new Date() }))
        .onConflictDoUpdate({
          target: [workspaceMembers.workspaceId, workspaceMembers.userId],
          set: asUpdate(workspaceMembers, { role }),
        });
      const member = await fetchMember(workspaceId, userId);
      if (!member) throw new Error('Failed to upsert workspace member');
      return member;
    },

    async updateMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<WorkspaceMemberRow | null> {
      const rows = await db
        .update(workspaceMembers)
        .set(asUpdate(workspaceMembers, { role }))
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
        .returning({ userId: workspaceMembers.userId });
      if (rows.length === 0) return null;
      return fetchMember(workspaceId, userId);
    },

    async removeMember(workspaceId: string, userId: string): Promise<boolean> {
      const rows = await db
        .delete(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
        .returning({ userId: workspaceMembers.userId });
      return rows.length > 0;
    },

    async findUserById(id: string): Promise<UserDirectoryRow | null> {
      const rows = await db
        .select({ id: users.id, email: users.email, displayName: users.displayName, createdAt: users.createdAt })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      return rows[0] ?? null;
    },

    async findUserByEmail(email: string): Promise<UserDirectoryRow | null> {
      const normalized = email.trim().toLowerCase();
      const rows = await db
        .select({ id: users.id, email: users.email, displayName: users.displayName, createdAt: users.createdAt })
        .from(users)
        .where(sql`lower(${users.email}) = ${normalized}`)
        .limit(1);
      return rows[0] ?? null;
    },

    async insertInvitation(values: NewInvitation): Promise<InvitationRow> {
      const [row] = await sdb
        .insert(invitations)
        .values(asInsert(invitations, {
          ...values,
          email: values.email.trim().toLowerCase(),
          createdAt: values.createdAt ?? new Date(),
        }))
        .returning();
      if (!row) throw new Error('Failed to insert invitation');
      return row;
    },

    async getInvitation(id: string): Promise<InvitationRow | null> {
      const rows = await sdb.select().from(invitations).where(eq(invitations.id, id)).limit(1);
      return rows[0] ?? null;
    },

    async getInvitationByTokenHash(tokenHash: string): Promise<InvitationRow | null> {
      const rows = await sdb.select().from(invitations).where(eq(invitations.tokenHash, tokenHash)).limit(1);
      return rows[0] ?? null;
    },

    async findPendingInvitation(workspaceId: string, email: string, now: Date): Promise<InvitationRow | null> {
      const normalized = email.trim().toLowerCase();
      const rows = await sdb.select().from(invitations)
        .where(and(
          eq(invitations.workspaceId, workspaceId),
          sql`lower(${invitations.email}) = ${normalized}`,
          isNull(invitations.acceptedAt),
          gt(invitations.expiresAt, now),
        ))
        .orderBy(desc(invitations.createdAt))
        .limit(1);
      return rows[0] ?? null;
    },

    async updateInvitation(id: string, patch: Partial<Pick<InvitationRow,
      'role' | 'tokenHash' | 'expiresAt' | 'acceptedAt' | 'acceptedBy'>>): Promise<InvitationRow> {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) clean[key] = value;
      }
      const [row] = await sdb
        .update(invitations)
        .set(asUpdate(invitations, clean))
        .where(eq(invitations.id, id))
        .returning();
      if (!row) throw new Error(`Invitation not found: ${id}`);
      return row;
    },

    async listInvitations(workspaceId: string, options: { limit: number; offset: number }): Promise<InvitationRow[]> {
      return sdb.select().from(invitations)
        .where(eq(invitations.workspaceId, workspaceId))
        .orderBy(desc(invitations.createdAt))
        .limit(options.limit)
        .offset(options.offset);
    },
  };
}

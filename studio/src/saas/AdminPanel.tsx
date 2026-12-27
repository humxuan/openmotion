import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';

interface WorkspaceCredits {
  balanceCredits: number;
  availableCredits: number;
  heldCredits: number;
}

interface WorkspaceView {
  id: string;
  slug: string;
  name: string;
  ownerEmail: string | null;
  ownerName: string | null;
  status: 'active' | 'suspended';
  state?: { status: string; reason: string | null; suspendedAt: string | null };
  planCode: string | null;
  planName: string | null;
  credits: WorkspaceCredits | null;
  subscription: {
    status: string;
    billingCycle: string;
    seats: number;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
  } | null;
}

interface MemberView {
  userId: string;
  role: string;
  email: string | null;
  displayName: string | null;
}

interface OrderView {
  id: string;
  outTradeNo: string;
  purpose: string;
  provider: string;
  amountMinor: number;
  currency: string;
  status: string;
  createdAt: string;
}

interface AuditView {
  id: number;
  workspaceId: string | null;
  actorUserId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

interface InvitationView {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
}

interface WorkspaceDetail {
  workspace: WorkspaceView;
  members: MemberView[];
  recentOrders: OrderView[];
  recentAudit: AuditView[];
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function errorMessage(body: Record<string, unknown>, status: number): string {
  if (typeof body.error === 'string') return body.error;
  if (typeof body.message === 'string') return body.message;
  if (typeof body.code === 'string') return body.code;
  return `HTTP ${status}`;
}

function formatCredits(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * Self-hosted admin console mounted inside the SaaS adapter page.
 * Platform admins can list all tenants, suspend/reactivate, adjust credits,
 * refund orders and inspect audit logs; workspace admins get the single-tenant
 * view plus member invitations. Every mutation goes through audited API routes.
 */
export function AdminPanel() {
  const { t } = useI18n();
  const [platformMode, setPlatformMode] = useState(false);
  const [ownWorkspaceId, setOwnWorkspaceId] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [audit, setAudit] = useState<AuditView[]>([]);
  const [invitations, setInvitations] = useState<InvitationView[]>([]);
  const [search, setSearch] = useState('');
  const [statusReason, setStatusReason] = useState('');
  const [creditAmount, setCreditAmount] = useState('');
  const [creditReason, setCreditReason] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('editor');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadWorkspace = useCallback(async (workspaceId: string, platform: boolean) => {
    const [detailRes, auditRes] = await Promise.all([
      fetch(`/motion-api/admin/workspaces/${encodeURIComponent(workspaceId)}`, { credentials: 'same-origin' }),
      fetch(`/motion-api/admin/audit-logs?limit=20&workspaceId=${encodeURIComponent(workspaceId)}`, { credentials: 'same-origin' }),
    ]);
    const detailBody = await readResponse(detailRes);
    if (!detailRes.ok) {
      setError(t('Request failed: {error}', { error: errorMessage(detailBody, detailRes.status) }));
      return;
    }
    setDetail(detailBody as unknown as WorkspaceDetail);
    const auditBody = await readResponse(auditRes);
    if (auditRes.ok && Array.isArray(auditBody.logs)) {
      setAudit(auditBody.logs as AuditView[]);
    } else {
      setAudit((detailBody as unknown as WorkspaceDetail).recentAudit ?? []);
    }
    void platform;
  }, [t]);

  const loadInvitations = useCallback(async (workspaceId: string, canManage: boolean) => {
    if (!canManage) {
      setInvitations([]);
      return;
    }
    const response = await fetch('/motion-api/workspace/invitations?limit=50', { credentials: 'same-origin' });
    const body = await readResponse(response);
    if (response.ok && Array.isArray(body.invitations)) {
      setInvitations(body.invitations as InvitationView[]);
    } else {
      setInvitations([]);
    }
    void workspaceId;
  }, []);

  const load = useCallback(async (query?: string) => {
    setBusy(true);
    setError(null);
    try {
      const summaryRes = await fetch('/motion-api/account/summary', { credentials: 'same-origin' });
      const summary = await readResponse(summaryRes);
      const active = summary.activeWorkspace as { id?: string; role?: string } | undefined;
      const ownId = typeof active?.id === 'string' ? active.id : null;
      setOwnWorkspaceId(ownId);
      const ownRole = typeof active?.role === 'string' ? active.role : '';
      const ownCanManage = ownRole === 'owner' || ownRole === 'admin';

      const listRes = await fetch(`/motion-api/admin/workspaces?limit=50${query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''}`, { credentials: 'same-origin' });
      const listBody = await readResponse(listRes);
      if (listRes.ok && Array.isArray(listBody.workspaces)) {
        const rows = listBody.workspaces as WorkspaceView[];
        setPlatformMode(true);
        setWorkspaces(rows);
        const keep = rows.find(row => row.id === (selectedId ?? ownId)) ?? rows[0] ?? null;
        if (keep) {
          setSelectedId(keep.id);
          await loadWorkspace(keep.id, true);
          await loadInvitations(keep.id, keep.id === ownId && ownCanManage);
        } else {
          setDetail(null);
          setAudit([]);
          setInvitations([]);
        }
        return;
      }

      setPlatformMode(false);
      if (!ownId) {
        setError(errorMessage(listBody, listRes.status));
        return;
      }
      setSelectedId(ownId);
      await loadWorkspace(ownId, false);
      await loadInvitations(ownId, ownCanManage);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'network_error');
    } finally {
      setBusy(false);
    }
  }, [loadInvitations, loadWorkspace, selectedId, t]);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectWorkspace = async (workspaceId: string) => {
    setSelectedId(workspaceId);
    setNotice(null);
    setError(null);
    await loadWorkspace(workspaceId, platformMode);
    await loadInvitations(workspaceId, workspaceId === ownWorkspaceId);
  };

  const runAction = async (action: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const message = await action();
      setNotice(message);
      if (selectedId) {
        await loadWorkspace(selectedId, platformMode);
        if (selectedId === ownWorkspaceId) {
          await loadInvitations(selectedId, true);
        }
      }
      if (platformMode) {
        const listRes = await fetch(`/motion-api/admin/workspaces?limit=50${search.trim() ? `&q=${encodeURIComponent(search.trim())}` : ''}`, { credentials: 'same-origin' });
        const listBody = await readResponse(listRes);
        if (listRes.ok && Array.isArray(listBody.workspaces)) setWorkspaces(listBody.workspaces as WorkspaceView[]);
      }
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'request_failed');
    } finally {
      setBusy(false);
    }
  };

  const parseMutation = async (response: Response, fallbackError: string): Promise<Record<string, unknown>> => {
    const body = await readResponse(response);
    if (!response.ok) {
      throw new Error(t('Request failed: {error}', { error: errorMessage(body, response.status) }));
    }
    void fallbackError;
    return body;
  };

  const changeStatus = async (status: 'active' | 'suspended') => {
    if (!selectedId) return;
    await runAction(async () => {
      const response = await fetch(`/motion-api/admin/workspaces/${encodeURIComponent(selectedId)}/status`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, ...(statusReason.trim() ? { reason: statusReason.trim() } : {}) }),
      });
      await parseMutation(response, 'status_update_failed');
      setStatusReason('');
      return status === 'suspended' ? t('Workspace suspended') : t('Workspace reactivated');
    });
  };

  const adjustCredits = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedId) return;
    const amount = Number(creditAmount);
    if (!Number.isFinite(amount) || amount === 0 || !creditReason.trim()) {
      setError(t('Request failed: {error}', { error: 'amountCredits and reason are required' }));
      return;
    }
    await runAction(async () => {
      const idempotencyKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `credits-${Date.now()}`;
      const response = await fetch(`/motion-api/admin/workspaces/${encodeURIComponent(selectedId)}/credits`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ amountCredits: amount, reason: creditReason.trim() }),
      });
      await parseMutation(response, 'credits_adjust_failed');
      setCreditAmount('');
      setCreditReason('');
      return t('Credits adjustment applied');
    });
  };

  const refundOrder = async (orderId: string) => {
    if (!selectedId) return;
    await runAction(async () => {
      const response = await fetch(
        `/motion-api/admin/workspaces/${encodeURIComponent(selectedId)}/orders/${encodeURIComponent(orderId)}/refund`,
        { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      await parseMutation(response, 'refund_failed');
      return t('Order refunded');
    });
  };

  const createInvitation = async (event: FormEvent) => {
    event.preventDefault();
    const email = inviteEmail.trim();
    if (!email) return;
    await runAction(async () => {
      const response = await fetch('/motion-api/workspace/invitations', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, role: inviteRole }),
      });
      await parseMutation(response, 'invitation_failed');
      setInviteEmail('');
      return t('Invitation created');
    });
  };

  const revokeInvitation = async (invitationId: string) => {
    await runAction(async () => {
      const response = await fetch(`/motion-api/workspace/invitations/${encodeURIComponent(invitationId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      await parseMutation(response, 'revoke_failed');
      return t('Invitation revoked');
    });
  };

  const selected = detail?.workspace ?? (platformMode ? workspaces.find(row => row.id === selectedId) ?? null : null);
  const canManageOwn = Boolean(ownWorkspaceId && selectedId === ownWorkspaceId);

  return (
    <section className="om-card om-card-stack" data-saas-admin="" aria-labelledby="om-saas-admin-title">
      <div className="om-settings-row">
        <h2 id="om-saas-admin-title" className="om-subtitle">{t('Administration')}</h2>
        <Button variant="ghost" className="om-button h-auto" type="button" disabled={busy} onClick={() => void load(search)}>
          {t('Refresh panel')}
        </Button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p className="om-muted" role="status">{notice}</p> : null}

      {platformMode ? (
        <form
          className="om-settings-row"
          onSubmit={(event) => {
            event.preventDefault();
            void load(search);
          }}
        >
          <label className="om-field">
            {t('Search workspaces')}
            <input
              type="search"
              value={search}
              disabled={busy}
              onChange={event => setSearch(event.target.value)}
              aria-label={t('Search workspaces')}
            />
          </label>
          <Button variant="ghost" className="om-button h-auto" type="submit" disabled={busy}>
            {t('Apply search')}
          </Button>
        </form>
      ) : null}

      {platformMode ? (
        <div className="om-card-stack">
          <h3 className="om-label">{t('Managed workspaces')}</h3>
          {workspaces.length === 0 ? (
            <p className="om-muted">{t('No workspaces found.')}</p>
          ) : (
            <ul className="om-card-stack">
              {workspaces.map(workspace => (
                <li key={workspace.id}>
                  <Button
                    variant="ghost"
                    className="om-button h-auto"
                    type="button"
                    aria-current={workspace.id === selectedId ? 'true' : undefined}
                    disabled={busy}
                    onClick={() => void selectWorkspace(workspace.id)}
                  >
                    {workspace.name}
                    {' · '}
                    {workspace.status === 'suspended' ? t('Workspace is suspended') : t('Workspace is active')}
                    {' · '}
                    {workspace.planName ?? workspace.planCode ?? '-'}
                    {workspace.credits ? ` · ${formatCredits(workspace.credits.availableCredits)} ${t('Available credits')}` : ''}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {selected ? (
        <div className="om-card om-card-stack">
          <h3 className="om-label">{t('Workspace details')}</h3>
          <p>
            <strong>{selected.name}</strong>
            <span className="om-muted"> ({selected.slug})</span>
          </p>
          <p className="om-muted">
            {t('Status: {status}', { status: selected.status === 'suspended' ? t('Workspace is suspended') : t('Workspace is active') })}
            {selected.ownerEmail ? ` · ${selected.ownerEmail}` : ''}
          </p>
          {selected.state?.reason ? <p className="om-muted">{t('Suspension reason')}: {selected.state.reason}</p> : null}
          <p className="om-muted">
            {t('Plan')}: {selected.planName ?? selected.planCode ?? '-'}
            {selected.credits
              ? ` · ${t('Credits')}: ${formatCredits(selected.credits.balanceCredits)} (${t('Available credits')} ${formatCredits(selected.credits.availableCredits)})`
              : ''}
          </p>

          {platformMode ? (
            <div className="om-card-stack">
              <label className="om-field">
                {t('Suspension reason')}
                <input
                  type="text"
                  value={statusReason}
                  disabled={busy}
                  maxLength={500}
                  onChange={event => setStatusReason(event.target.value)}
                  aria-label={t('Suspension reason')}
                />
              </label>
              <div className="om-settings-row">
                {selected.status === 'suspended' ? (
                  <Button variant="ghost" className="om-button h-auto" type="button" disabled={busy} onClick={() => void changeStatus('active')}>
                    {t('Reactivate workspace')}
                  </Button>
                ) : (
                  <Button variant="ghost" className="om-button h-auto" type="button" disabled={busy} onClick={() => void changeStatus('suspended')}>
                    {t('Suspend workspace')}
                  </Button>
                )}
              </div>
            </div>
          ) : null}

          <form className="om-card-stack" onSubmit={(event) => void adjustCredits(event)}>
            <h4 className="om-label">{t('Adjust credits')}</h4>
            <label className="om-field">
              {t('Amount (credits)')}
              <input
                type="number"
                step="any"
                value={creditAmount}
                disabled={busy}
                onChange={event => setCreditAmount(event.target.value)}
                aria-label={t('Amount (credits)')}
              />
            </label>
            <label className="om-field">
              {t('Adjustment reason')}
              <input
                type="text"
                value={creditReason}
                disabled={busy}
                maxLength={300}
                onChange={event => setCreditReason(event.target.value)}
                aria-label={t('Adjustment reason')}
              />
            </label>
            <div className="om-settings-row">
              <Button variant="ghost" className="om-button h-auto" type="submit" disabled={busy || !creditAmount || !creditReason.trim()}>
                {t('Apply adjustment')}
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      {detail ? (
        <>
          <div className="om-card om-card-stack">
            <h3 className="om-label">{t('Recent orders')}</h3>
            {detail.recentOrders.length === 0 ? (
              <p className="om-muted">{t('No recent orders.')}</p>
            ) : (
              <ul className="om-card-stack">
                {detail.recentOrders.map(order => (
                  <li key={order.id} className="om-settings-row">
                    <span>
                      {order.outTradeNo}
                      {' · '}
                      {order.purpose}
                      {' · '}
                      {(order.amountMinor / 100).toFixed(2)} {order.currency}
                      {' · '}
                      {order.status}
                      {' · '}
                      {formatDate(order.createdAt)}
                    </span>
                    {['paid', 'fulfilled', 'partial_refunded'].includes(order.status) ? (
                      <Button
                        variant="ghost"
                        className="om-button h-auto"
                        type="button"
                        disabled={busy}
                        onClick={() => void refundOrder(order.id)}
                      >
                        {t('Refund order')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="om-card om-card-stack">
            <h3 className="om-label">{t('Workspace members')}</h3>
            {detail.members.length === 0 ? (
              <p className="om-muted">-</p>
            ) : (
              <ul className="om-card-stack">
                {detail.members.map(member => (
                  <li key={member.userId}>
                    {member.displayName ?? member.email ?? member.userId}
                    {' · '}
                    {member.role}
                    {member.email ? ` · ${member.email}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {canManageOwn ? (
            <div className="om-card om-card-stack">
              <h3 className="om-label">{t('Invitations')}</h3>
              <form className="om-card-stack" onSubmit={(event) => void createInvitation(event)}>
                <label className="om-field">
                  {t('Invite email')}
                  <input
                    type="email"
                    value={inviteEmail}
                    disabled={busy}
                    onChange={event => setInviteEmail(event.target.value)}
                    aria-label={t('Invite email')}
                  />
                </label>
                <label className="om-field">
                  {t('Invitation role')}
                  <select
                    value={inviteRole}
                    disabled={busy}
                    onChange={event => setInviteRole(event.target.value)}
                    aria-label={t('Invitation role')}
                  >
                    <option value="editor">{t('Editor role')}</option>
                    <option value="viewer">{t('Viewer role')}</option>
                    <option value="admin">{t('Admin role')}</option>
                  </select>
                </label>
                <div className="om-settings-row">
                  <Button variant="ghost" className="om-button h-auto" type="submit" disabled={busy || !inviteEmail.trim()}>
                    {t('Invite member')}
                  </Button>
                </div>
              </form>
              {invitations.length === 0 ? (
                <p className="om-muted">{t('No pending invitations.')}</p>
              ) : (
                <ul className="om-card-stack">
                  {invitations.map(invitation => (
                    <li key={invitation.id} className="om-settings-row">
                      <span>
                        {invitation.email}
                        {' · '}
                        {invitation.role}
                        {' · '}
                        {invitation.status}
                      </span>
                      {invitation.status === 'pending' ? (
                        <Button
                          variant="ghost"
                          className="om-button h-auto"
                          type="button"
                          disabled={busy}
                          onClick={() => void revokeInvitation(invitation.id)}
                        >
                          {t('Revoke invitation')}
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          <div className="om-card om-card-stack">
            <h3 className="om-label">{t('Audit log')}</h3>
            {audit.length === 0 ? (
              <p className="om-muted">{t('No audit entries.')}</p>
            ) : (
              <ul className="om-card-stack">
                {audit.map(entry => (
                  <li key={entry.id}>
                    <strong>{entry.action}</strong>
                    {' · '}
                    {formatDate(entry.createdAt)}
                    {entry.targetType ? ` · ${entry.targetType}` : ''}
                    {entry.targetId ? `:${entry.targetId}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

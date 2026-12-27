import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../db/client.ts';

export interface ObservabilitySnapshot {
  queueBacklog: number;
  queueBacklogByKind: Record<string, number>;
  renderJobsWindow: number;
  renderFailedWindow: number;
  renderFailureRate: number;
  providerJobsWindow: number;
  providerFailedWindow: number;
  providerErrorRate: number;
  paymentAnomalies: number;
  reconcileDiffs: number;
  staleHolds: number;
  outboxFailed: number;
  moderationFlags: number;
  spendNearCap: number;
  collectedAt: string;
}

export interface ObservabilitySources {
  snapshot(windowMinutes?: number): Promise<ObservabilitySnapshot>;
}

export function emptyObservabilitySnapshot(): ObservabilitySnapshot {
  return {
    queueBacklog: 0,
    queueBacklogByKind: {},
    renderJobsWindow: 0,
    renderFailedWindow: 0,
    renderFailureRate: 0,
    providerJobsWindow: 0,
    providerFailedWindow: 0,
    providerErrorRate: 0,
    paymentAnomalies: 0,
    reconcileDiffs: 0,
    staleHolds: 0,
    outboxFailed: 0,
    moderationFlags: 0,
    spendNearCap: 0,
    collectedAt: new Date().toISOString(),
  };
}

function toNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function runQuery(db: Database, query: SQL): Promise<Array<Record<string, unknown>>> {
  const result = await db.execute(query);
  const rows = (result as unknown as { rows?: Array<Record<string, unknown>> }).rows;
  if (Array.isArray(rows)) return rows;
  return Array.isArray(result) ? result as Array<Record<string, unknown>> : [];
}

/** PostgreSQL-backed operational metrics used by /metrics gauges and alert evaluation. */
export function createPostgresObservabilitySources(
  db: Database,
  options: { windowMinutes?: number; sampleNow?: () => Date } = {},
): ObservabilitySources {
  const windowMinutes = Math.max(1, Math.floor(options.windowMinutes ?? 60));
  const sampleNow = options.sampleNow ?? (() => new Date());

  return {
    async snapshot(minutes = windowMinutes): Promise<ObservabilitySnapshot> {
      const now = sampleNow();
      const windowCutoff = new Date(now.getTime() - minutes * 60_000);
      const dayCutoff = new Date(now.getTime() - 24 * 60 * 60_000);
      const [
        queueRows,
        renderRows,
        providerRows,
        paymentRows,
        reconcileRows,
        holdRows,
        outboxRows,
        moderationRows,
        spendRows,
      ] = await Promise.all([
        runQuery(db, sql`select kind, count(*)::int as count from jobs where state in ('queued','running','cancelling') and deleted_at is null group by kind`),
        runQuery(db, sql`select count(*)::int as total, count(*) filter (where state = 'failed')::int as failed from jobs where kind = 'export_render' and created_at >= ${windowCutoff}`),
        runQuery(db, sql`select count(*)::int as total, count(*) filter (where state = 'failed')::int as failed from jobs where kind = 'media_generate' and created_at >= ${windowCutoff}`),
        runQuery(db, sql`select count(*)::int as count from payment_orders where risk_flag = true`),
        runQuery(db, sql`select count(*)::int as count from reconcile_diffs where resolved = false`),
        runQuery(db, sql`select count(*)::int as count from usage_holds where status = 'active' and expires_at < now()`),
        runQuery(db, sql`select count(*)::int as count from mail_outbox where status = 'failed' and created_at >= ${dayCutoff}`),
        runQuery(db, sql`select count(*)::int as count from moderation_flags where status = 'flagged'`),
        runQuery(db, sql`select count(*)::int as count from billing_accounts where spend_cap_minor is not null and spend_cap_minor > 0 and spend_used_minor >= ceil(spend_cap_minor * 0.9)`),
      ]);
      const queueBacklogByKind: Record<string, number> = {};
      let queueBacklog = 0;
      for (const row of queueRows) {
        const kind = typeof row.kind === 'string' ? row.kind : 'unknown';
        const count = toNumber(row.count);
        queueBacklogByKind[kind] = count;
        queueBacklog += count;
      }
      const renderTotal = toNumber(renderRows[0]?.total);
      const renderFailed = toNumber(renderRows[0]?.failed);
      const providerTotal = toNumber(providerRows[0]?.total);
      const providerFailed = toNumber(providerRows[0]?.failed);
      return {
        queueBacklog,
        queueBacklogByKind,
        renderJobsWindow: renderTotal,
        renderFailedWindow: renderFailed,
        renderFailureRate: renderTotal > 0 ? renderFailed / renderTotal : 0,
        providerJobsWindow: providerTotal,
        providerFailedWindow: providerFailed,
        providerErrorRate: providerTotal > 0 ? providerFailed / providerTotal : 0,
        paymentAnomalies: toNumber(paymentRows[0]?.count),
        reconcileDiffs: toNumber(reconcileRows[0]?.count),
        staleHolds: toNumber(holdRows[0]?.count),
        outboxFailed: toNumber(outboxRows[0]?.count),
        moderationFlags: toNumber(moderationRows[0]?.count),
        spendNearCap: toNumber(spendRows[0]?.count),
        collectedAt: now.toISOString(),
      };
    },
  };
}

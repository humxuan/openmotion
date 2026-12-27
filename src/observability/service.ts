import type { AppConfig } from '../infra/config.ts';
import type { AdminService } from '../admin/service.ts';
import { MetricsRegistry } from './metrics.ts';
import { SentryReporter, type SentryContext } from './sentry.ts';
import type { ObservabilitySnapshot, ObservabilitySources } from './sources.ts';

export type ObservabilityConfig = Partial<Pick<AppConfig,
  | 'NODE_ENV' | 'OBSERVABILITY_METRICS_ENABLED' | 'OBSERVABILITY_METRICS_TOKEN' | 'OBSERVABILITY_ALERT_WEBHOOK_URL'
  | 'OBSERVABILITY_ALERT_INTERVAL_MS' | 'OBS_ALERT_QUEUE_BACKLOG' | 'OBS_ALERT_RENDER_FAILURE_RATE'
  | 'OBS_ALERT_PROVIDER_ERROR_RATE' | 'OBS_ALERT_PAYMENT_ANOMALIES' | 'OBS_ALERT_RECONCILE_DIFFS'
  | 'OBS_ALERT_STALE_HOLDS' | 'OBS_ALERT_OUTBOX_FAILED' | 'OBS_ALERT_MODERATION_FLAGS'
  | 'OBS_ALERT_SPEND_NEAR_CAP' | 'SENTRY_DSN' | 'SENTRY_ENVIRONMENT' | 'SENTRY_RELEASE'
>>;

export interface ObservabilityThresholds {
  queueBacklog: number;
  renderFailureRate: number;
  renderMinJobs: number;
  providerErrorRate: number;
  providerMinJobs: number;
  paymentAnomalies: number;
  reconcileDiffs: number;
  staleHolds: number;
  outboxFailed: number;
  moderationFlags: number;
  spendNearCap: number;
}

export const DEFAULT_OBSERVABILITY_THRESHOLDS: ObservabilityThresholds = {
  queueBacklog: 100,
  renderFailureRate: 0.3,
  renderMinJobs: 5,
  providerErrorRate: 0.3,
  providerMinJobs: 5,
  paymentAnomalies: 1,
  reconcileDiffs: 1,
  staleHolds: 1,
  outboxFailed: 1,
  moderationFlags: 10,
  spendNearCap: 1,
};

export function thresholdsFromConfig(config: ObservabilityConfig): ObservabilityThresholds {
  return {
    queueBacklog: config.OBS_ALERT_QUEUE_BACKLOG ?? DEFAULT_OBSERVABILITY_THRESHOLDS.queueBacklog,
    renderFailureRate: config.OBS_ALERT_RENDER_FAILURE_RATE ?? DEFAULT_OBSERVABILITY_THRESHOLDS.renderFailureRate,
    renderMinJobs: DEFAULT_OBSERVABILITY_THRESHOLDS.renderMinJobs,
    providerErrorRate: config.OBS_ALERT_PROVIDER_ERROR_RATE ?? DEFAULT_OBSERVABILITY_THRESHOLDS.providerErrorRate,
    providerMinJobs: DEFAULT_OBSERVABILITY_THRESHOLDS.providerMinJobs,
    paymentAnomalies: config.OBS_ALERT_PAYMENT_ANOMALIES ?? DEFAULT_OBSERVABILITY_THRESHOLDS.paymentAnomalies,
    reconcileDiffs: config.OBS_ALERT_RECONCILE_DIFFS ?? DEFAULT_OBSERVABILITY_THRESHOLDS.reconcileDiffs,
    staleHolds: config.OBS_ALERT_STALE_HOLDS ?? DEFAULT_OBSERVABILITY_THRESHOLDS.staleHolds,
    outboxFailed: config.OBS_ALERT_OUTBOX_FAILED ?? DEFAULT_OBSERVABILITY_THRESHOLDS.outboxFailed,
    moderationFlags: config.OBS_ALERT_MODERATION_FLAGS ?? DEFAULT_OBSERVABILITY_THRESHOLDS.moderationFlags,
    spendNearCap: config.OBS_ALERT_SPEND_NEAR_CAP ?? DEFAULT_OBSERVABILITY_THRESHOLDS.spendNearCap,
  };
}

export interface ObservabilityAlert {
  rule: string;
  severity: 'warning' | 'critical';
  value: number;
  threshold: number;
  message: string;
}

export interface AlertEvaluation {
  evaluatedAt: string;
  alerts: ObservabilityAlert[];
  newAlerts: ObservabilityAlert[];
  resolvedRules: string[];
  snapshot: ObservabilitySnapshot | null;
  webhookDelivered: boolean;
}

export interface ObservabilityServiceOptions {
  metrics?: MetricsRegistry;
  sources?: ObservabilitySources;
  admin?: AdminService;
  config?: ObservabilityConfig;
  thresholds?: Partial<ObservabilityThresholds>;
  webhookUrl?: string;
  fetchImpl?: typeof fetch;
  sentry?: SentryReporter;
  now?: () => Date;
  windowMinutes?: number;
}

export class ObservabilityService {
  readonly metrics: MetricsRegistry;
  private readonly sources?: ObservabilitySources;
  private readonly admin?: AdminService;
  private readonly thresholds: ObservabilityThresholds;
  private readonly webhookUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sentry: SentryReporter;
  private readonly nowFn: () => Date;
  private readonly windowMinutes: number;
  private activeRules = new Set<string>();
  private lastEvaluation: AlertEvaluation | null = null;
  private lastSnapshot: ObservabilitySnapshot | null = null;

  constructor(options: ObservabilityServiceOptions = {}) {
    this.metrics = options.metrics ?? new MetricsRegistry();
    this.sources = options.sources;
    this.admin = options.admin;
    this.thresholds = { ...DEFAULT_OBSERVABILITY_THRESHOLDS, ...thresholdsFromConfig(options.config ?? {}), ...options.thresholds };
    this.webhookUrl = options.webhookUrl ?? options.config?.OBSERVABILITY_ALERT_WEBHOOK_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowFn = options.now ?? (() => new Date());
    this.windowMinutes = Math.max(1, Math.floor(options.windowMinutes ?? 60));
    this.sentry = options.sentry ?? new SentryReporter({
      dsn: options.config?.SENTRY_DSN,
      environment: options.config?.SENTRY_ENVIRONMENT ?? options.config?.NODE_ENV,
      release: options.config?.SENTRY_RELEASE,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  }

  get sentryReporter(): SentryReporter {
    return this.sentry;
  }

  get webhookConfigured(): boolean {
    return Boolean(this.webhookUrl);
  }

  async refreshMetrics(): Promise<ObservabilitySnapshot | null> {
    this.metrics.setGauge('openmotion_up', 1, {}, 'OpenMotion API process is up');
    if (!this.sources) return null;
    const snapshot = await this.sources.snapshot(this.windowMinutes);
    this.lastSnapshot = snapshot;
    const g = (name: string, value: number, labels: Record<string, string> = {}, help = '') =>
      this.metrics.setGauge(name, value, labels, help);
    g('openmotion_queue_backlog', snapshot.queueBacklog, {}, 'Queued/running job backlog');
    for (const [kind, count] of Object.entries(snapshot.queueBacklogByKind)) {
      g('openmotion_queue_backlog_by_kind', count, { kind }, 'Queued/running job backlog by job kind');
    }
    g('openmotion_render_jobs_window', snapshot.renderJobsWindow, {}, 'Render jobs created in the alert window');
    g('openmotion_render_failed_window', snapshot.renderFailedWindow, {}, 'Failed render jobs in the alert window');
    g('openmotion_render_failure_rate', snapshot.renderFailureRate, {}, 'Render failure rate in the alert window');
    g('openmotion_provider_jobs_window', snapshot.providerJobsWindow, {}, 'Media generation jobs created in the alert window');
    g('openmotion_provider_failed_window', snapshot.providerFailedWindow, {}, 'Failed media generation jobs in the alert window');
    g('openmotion_provider_error_rate', snapshot.providerErrorRate, {}, 'Provider job error rate in the alert window');
    g('openmotion_payment_anomalies', snapshot.paymentAnomalies, {}, 'Risk-flagged payment orders');
    g('openmotion_reconcile_unresolved_diffs', snapshot.reconcileDiffs, {}, 'Unresolved payment reconciliation diffs');
    g('openmotion_stale_usage_holds', snapshot.staleHolds, {}, 'Expired active usage holds');
    g('openmotion_outbox_failed', snapshot.outboxFailed, {}, 'Failed notification emails in the last 24h');
    g('openmotion_moderation_flagged_total', snapshot.moderationFlags, {}, 'Active moderation flags');
    g('openmotion_billing_spend_near_cap', snapshot.spendNearCap, {}, 'Workspaces with provider spend at or above 90% cap');
    return snapshot;
  }

  async evaluateAlerts(): Promise<AlertEvaluation> {
    const now = this.nowFn();
    const snapshot = await this.refreshMetrics();
    const alerts: ObservabilityAlert[] = [];
    const thresholds = this.thresholds;
    if (snapshot) {
      if (snapshot.queueBacklog > thresholds.queueBacklog) {
        alerts.push({
          rule: 'queue_backlog',
          severity: 'warning',
          value: snapshot.queueBacklog,
          threshold: thresholds.queueBacklog,
          message: `Job queue backlog ${snapshot.queueBacklog} exceeds ${thresholds.queueBacklog}.`,
        });
      }
      if (snapshot.renderJobsWindow >= thresholds.renderMinJobs && snapshot.renderFailureRate > thresholds.renderFailureRate) {
        alerts.push({
          rule: 'render_failure_rate',
          severity: 'critical',
          value: snapshot.renderFailureRate,
          threshold: thresholds.renderFailureRate,
          message: `Render failure rate ${(snapshot.renderFailureRate * 100).toFixed(1)}% (${snapshot.renderFailedWindow}/${snapshot.renderJobsWindow}) exceeds ${(thresholds.renderFailureRate * 100).toFixed(0)}%.`,
        });
      }
      if (snapshot.providerJobsWindow >= thresholds.providerMinJobs && snapshot.providerErrorRate > thresholds.providerErrorRate) {
        alerts.push({
          rule: 'provider_error_rate',
          severity: 'warning',
          value: snapshot.providerErrorRate,
          threshold: thresholds.providerErrorRate,
          message: `Provider job error rate ${(snapshot.providerErrorRate * 100).toFixed(1)}% (${snapshot.providerFailedWindow}/${snapshot.providerJobsWindow}) exceeds ${(thresholds.providerErrorRate * 100).toFixed(0)}%.`,
        });
      }
      if (snapshot.paymentAnomalies >= thresholds.paymentAnomalies) {
        alerts.push({
          rule: 'payment_anomaly',
          severity: 'critical',
          value: snapshot.paymentAnomalies,
          threshold: thresholds.paymentAnomalies,
          message: `${snapshot.paymentAnomalies} risk-flagged payment order(s) require review.`,
        });
      }
      if (snapshot.reconcileDiffs >= thresholds.reconcileDiffs) {
        alerts.push({
          rule: 'reconcile_diff',
          severity: 'warning',
          value: snapshot.reconcileDiffs,
          threshold: thresholds.reconcileDiffs,
          message: `${snapshot.reconcileDiffs} unresolved payment reconciliation diff(s).`,
        });
      }
      if (snapshot.staleHolds >= thresholds.staleHolds) {
        alerts.push({
          rule: 'stale_hold',
          severity: 'warning',
          value: snapshot.staleHolds,
          threshold: thresholds.staleHolds,
          message: `${snapshot.staleHolds} expired usage hold(s) still active.`,
        });
      }
      if (snapshot.outboxFailed >= thresholds.outboxFailed) {
        alerts.push({
          rule: 'outbox_failed',
          severity: 'warning',
          value: snapshot.outboxFailed,
          threshold: thresholds.outboxFailed,
          message: `${snapshot.outboxFailed} failed notification email(s) in the last 24h.`,
        });
      }
      if (snapshot.moderationFlags >= thresholds.moderationFlags) {
        alerts.push({
          rule: 'moderation_backlog',
          severity: 'warning',
          value: snapshot.moderationFlags,
          threshold: thresholds.moderationFlags,
          message: `${snapshot.moderationFlags} content moderation flag(s) are active.`,
        });
      }
      if (snapshot.spendNearCap >= thresholds.spendNearCap) {
        alerts.push({
          rule: 'spend_near_cap',
          severity: 'warning',
          value: snapshot.spendNearCap,
          threshold: thresholds.spendNearCap,
          message: `${snapshot.spendNearCap} workspace(s) reached 90% of their provider spend cap.`,
        });
      }
    }
    const activeNow = new Set(alerts.map(alert => alert.rule));
    const newAlerts = alerts.filter(alert => !this.activeRules.has(alert.rule));
    const resolvedRules = [...this.activeRules].filter(rule => !activeNow.has(rule));
    this.activeRules = activeNow;

    if (this.admin) {
      for (const alert of newAlerts) {
        try {
          await this.admin.recordAudit({
            workspaceId: null,
            actorUserId: null,
            action: `alert.${alert.rule}`,
            targetType: 'ops_alert',
            targetId: alert.rule,
            metadata: { severity: alert.severity, value: alert.value, threshold: alert.threshold, message: alert.message },
          });
        } catch {
          // Alert delivery must never fail the observability loop.
        }
      }
      for (const rule of resolvedRules) {
        try {
          await this.admin.recordAudit({
            workspaceId: null,
            actorUserId: null,
            action: `alert.${rule}.resolved`,
            targetType: 'ops_alert',
            targetId: rule,
            metadata: {},
          });
        } catch {
          // best effort
        }
      }
    }

    let webhookDelivered = false;
    if (this.webhookUrl && newAlerts.length > 0) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await this.fetchImpl(this.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            source: 'openmotion',
            event: 'observability.alerts',
            generatedAt: now.toISOString(),
            alerts: newAlerts,
          }),
          signal: controller.signal,
        });
        webhookDelivered = response.ok;
      } catch {
        webhookDelivered = false;
      } finally {
        clearTimeout(timer);
      }
    }

    const evaluation: AlertEvaluation = {
      evaluatedAt: now.toISOString(),
      alerts,
      newAlerts,
      resolvedRules,
      snapshot,
      webhookDelivered,
    };
    this.lastEvaluation = evaluation;
    return evaluation;
  }

  getLastEvaluation(): AlertEvaluation | null {
    return this.lastEvaluation;
  }

  getLastSnapshot(): ObservabilitySnapshot | null {
    return this.lastSnapshot;
  }

  async captureException(error: unknown, context: SentryContext & { source?: string } = {}): Promise<boolean> {
    this.metrics.inc('openmotion_errors_total', { source: context.source ?? 'api' }, 1, 'Captured unhandled errors');
    if (!this.sentry.enabled) return false;
    return this.sentry.captureException(error, context);
  }
}

export function createObservabilityService(options: ObservabilityServiceOptions): ObservabilityService {
  return new ObservabilityService(options);
}

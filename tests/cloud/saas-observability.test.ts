import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { buildDevAuthContext } from '../../src/auth/dev-auth.ts';
import { MemoryAdminStore } from '../../src/admin/store.ts';
import { AdminService } from '../../src/admin/service.ts';
import { MetricsRegistry, createMetricsMiddleware, normalizeMetricsPath } from '../../src/observability/metrics.ts';
import { SentryReporter, parseBackendSentryDsn } from '../../src/observability/sentry.ts';
import { ObservabilityService } from '../../src/observability/service.ts';
import type { ObservabilitySnapshot, ObservabilitySources } from '../../src/observability/sources.ts';
import { createMetricsRoutes, createObservabilityAdminRoutes } from '../../src/observability/routes.ts';

function makeSnapshot(overrides: Partial<ObservabilitySnapshot> = {}): ObservabilitySnapshot {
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
    collectedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

test('metrics registry renders Prometheus exposition and middleware records low-cardinality labels', async () => {
  const metrics = new MetricsRegistry();
  metrics.inc('test_counter_total', { status: 'ok' }, 2, 'Test counter');
  metrics.observe('test_duration_ms', 42, { route: '/x' }, [10, 50], 'Test histogram');
  metrics.setGauge('test_gauge', 7, { kind: 'a' }, 'Test gauge');
  const text = metrics.render();
  assert.ok(text.includes('# HELP test_counter_total Test counter'));
  assert.ok(text.includes('# TYPE test_counter_total counter'));
  assert.ok(text.includes('test_counter_total{status="ok"} 2'));
  assert.ok(text.includes('test_duration_ms_bucket{le="10",route="/x"} 0'));
  assert.ok(text.includes('test_duration_ms_bucket{le="50",route="/x"} 1'));
  assert.ok(text.includes('test_duration_ms_bucket{le="+Inf",route="/x"} 1'));
  assert.ok(text.includes('test_duration_ms_sum{route="/x"} 42'));
  assert.ok(text.includes('test_duration_ms_count{route="/x"} 1'));
  assert.ok(text.includes('test_gauge{kind="a"} 7'));

  assert.equal(
    normalizeMetricsPath('/motion-api/projects/123e4567-e89b-12d3-a456-426614174000/exports'),
    '/motion-api/projects/:id/exports',
  );
  assert.equal(normalizeMetricsPath('/billing/orders/42'), '/billing/orders/:n');
  assert.equal(normalizeMetricsPath('/raw', '/motion-api/:id'), '/motion-api/:id');

  const app = new Hono<AuthEnv>();
  app.onError(() => new Response(JSON.stringify({ code: 'INTERNAL_ERROR' }), { status: 500 }));
  app.use('*', createMetricsMiddleware(metrics));
  app.get('/motion-api/projects/:id/exports', (c) => c.json({ ok: true }));
  app.get('/motion-api/boom', () => { throw new Error('boom'); });

  const ok = await app.request('/motion-api/projects/123e4567-e89b-12d3-a456-426614174000/exports');
  assert.equal(ok.status, 200);
  await app.request('/motion-api/boom');
  const rendered = metrics.render();
  assert.ok(rendered.includes('openmotion_http_requests_total'));
  assert.ok(rendered.includes('status="200"'));
  assert.ok(rendered.includes('status="500"'));
  assert.ok(rendered.includes('/motion-api/projects/:id/exports'));
  assert.ok(rendered.includes('openmotion_http_request_duration_ms_count'));
});

test('observability alerts evaluate thresholds once, write audit logs, call webhook and resolve', async () => {
  let snapshot = makeSnapshot({
    queueBacklog: 25,
    queueBacklogByKind: { export_render: 20, media_generate: 5 },
    renderJobsWindow: 10,
    renderFailedWindow: 4,
    renderFailureRate: 0.4,
    providerJobsWindow: 10,
    providerFailedWindow: 5,
    providerErrorRate: 0.5,
    paymentAnomalies: 2,
    reconcileDiffs: 1,
    staleHolds: 3,
    outboxFailed: 1,
    moderationFlags: 12,
    spendNearCap: 1,
  });
  const sources: ObservabilitySources = { async snapshot() { return { ...snapshot }; } };
  const adminStore = new MemoryAdminStore();
  const admin = new AdminService({
    store: adminStore,
    config: { AUTH_MODE: 'dev', DEV_USER_ID: 'platform' },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });
  const webhookCalls: Array<{ url: string; body: Record<string, any> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    webhookCalls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response('ok', { status: 200 });
  };
  const service = new ObservabilityService({
    sources,
    admin,
    fetchImpl,
    config: {
      OBS_ALERT_QUEUE_BACKLOG: 10,
      OBS_ALERT_RENDER_FAILURE_RATE: 0.2,
      OBS_ALERT_PROVIDER_ERROR_RATE: 0.2,
      OBS_ALERT_PAYMENT_ANOMALIES: 1,
      OBS_ALERT_RECONCILE_DIFFS: 1,
      OBS_ALERT_STALE_HOLDS: 1,
      OBS_ALERT_OUTBOX_FAILED: 1,
      OBS_ALERT_MODERATION_FLAGS: 5,
      OBS_ALERT_SPEND_NEAR_CAP: 1,
      OBSERVABILITY_ALERT_WEBHOOK_URL: 'https://alerts.example/hook',
    },
    now: () => new Date('2026-12-01T00:00:00.000Z'),
  });

  const first = await service.evaluateAlerts();
  const rules = first.alerts.map(alert => alert.rule).sort();
  assert.deepEqual(rules, [
    'moderation_backlog',
    'outbox_failed',
    'payment_anomaly',
    'provider_error_rate',
    'queue_backlog',
    'reconcile_diff',
    'render_failure_rate',
    'spend_near_cap',
    'stale_hold',
  ]);
  assert.equal(first.newAlerts.length, rules.length);
  assert.equal(first.webhookDelivered, true);
  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0].url, 'https://alerts.example/hook');
  assert.equal(webhookCalls[0].body.event, 'observability.alerts');
  assert.equal(webhookCalls[0].body.alerts.length, rules.length);
  const metricsText = service.metrics.render();
  assert.ok(metricsText.includes('openmotion_queue_backlog 25'));
  assert.ok(metricsText.includes('openmotion_queue_backlog_by_kind{kind="export_render"} 20'));
  assert.ok(metricsText.includes('openmotion_render_failure_rate 0.4'));
  assert.ok(metricsText.includes('openmotion_payment_anomalies 2'));

  // Repeated evaluation does not duplicate audits/webhooks until the alert resolves.
  const second = await service.evaluateAlerts();
  assert.equal(second.newAlerts.length, 0);
  assert.equal(webhookCalls.length, 1);
  const auditAfterFirst = await adminStore.listAudit({ limit: 100, offset: 0 });
  assert.equal(auditAfterFirst.items.filter(entry => entry.action.startsWith('alert.') && !entry.action.endsWith('.resolved')).length, rules.length);

  snapshot = makeSnapshot();
  const third = await service.evaluateAlerts();
  assert.equal(third.alerts.length, 0);
  assert.deepEqual(third.resolvedRules.sort(), rules);
  const auditAfterResolve = await adminStore.listAudit({ limit: 200, offset: 0 });
  assert.equal(auditAfterResolve.items.filter(entry => entry.action.endsWith('.resolved')).length, rules.length);
  assert.equal(service.getLastEvaluation()?.alerts.length, 0);
});

test('Sentry reporter sends envelope and metrics/admin routes enforce tokens and platform role', async () => {
  assert.equal(parseBackendSentryDsn('not-a-dsn'), null);
  const parsed = parseBackendSentryDsn('https://pub123@errors.example/42');
  assert.equal(parsed?.endpoint, 'https://errors.example/api/42/envelope/');
  assert.equal(parsed?.publicKey, 'pub123');

  const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const reporter = new SentryReporter({
    dsn: 'https://pub123@errors.example/42',
    environment: 'test',
    release: 'openmotion@test',
    fetchImpl: async (url, init) => {
      sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(reporter.enabled, true);
  const captured = await reporter.captureException(new Error('boom'), { tags: { route: '/x' }, extra: { detail: 1 } });
  assert.equal(captured, true);
  assert.equal(sent[0].url, 'https://errors.example/api/42/envelope/');
  assert.ok(sent[0].headers['x-sentry-auth'].includes('sentry_key=pub123'));
  const lines = sent[0].body.trim().split('\n');
  const header = JSON.parse(lines[0]) as { event_id: string; dsn: string };
  const item = JSON.parse(lines[1]) as { type: string };
  const event = JSON.parse(lines[2]) as { exception: { values: Array<{ value: string }> }; tags: Record<string, string>; environment: string };
  assert.ok(header.event_id.length > 0);
  assert.equal(item.type, 'event');
  assert.equal(event.exception.values[0].value, 'boom');
  assert.equal(event.tags.route, '/x');
  assert.equal(event.environment, 'test');
  assert.equal(await new SentryReporter({}).captureException(new Error('x')), false);

  const sources: ObservabilitySources = { async snapshot() { return makeSnapshot({ queueBacklog: 3 }); } };
  const observability = new ObservabilityService({ sources, now: () => new Date('2026-12-01T00:00:00.000Z') });
  const metricsApp = new Hono<AuthEnv>();
  metricsApp.route('/', createMetricsRoutes({ observability, token: 'scrape-token' }));
  assert.equal((await metricsApp.request('/metrics')).status, 401);
  assert.equal((await metricsApp.request('/metrics', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const ok = await metricsApp.request('/metrics', { headers: { authorization: 'Bearer scrape-token' } });
  assert.equal(ok.status, 200);
  assert.ok((ok.headers.get('content-type') ?? '').includes('text/plain'));
  const body = await ok.text();
  assert.ok(body.includes('openmotion_queue_backlog 3'));
  assert.ok(body.includes('openmotion_up 1'));

  const adminStore = new MemoryAdminStore();
  const admin = new AdminService({
    store: adminStore,
    config: { AUTH_MODE: 'dev', DEV_USER_ID: 'platform', PLATFORM_ADMIN_USER_IDS: 'platform' },
  });
  const adminApp = new Hono<AuthEnv>();
  const authState = { current: buildDevAuthContext({ DEV_WORKSPACE_ID: 'ws', DEV_USER_ID: 'platform' }) as AuthContext };
  adminApp.use('/motion-api/*', async (c, next) => {
    c.set('auth', authState.current);
    await next();
  });
  adminApp.route('/motion-api', createObservabilityAdminRoutes({ observability, admin }));
  const denied = await adminApp.request('/motion-api/admin/observability/metrics');
  assert.equal(denied.status, 200);
  authState.current = buildDevAuthContext({ DEV_WORKSPACE_ID: 'ws', DEV_USER_ID: 'member' });
  assert.equal((await adminApp.request('/motion-api/admin/observability/metrics')).status, 403);
  assert.equal((await adminApp.request('/motion-api/admin/observability/evaluate', { method: 'POST' })).status, 403);
  authState.current = buildDevAuthContext({ DEV_WORKSPACE_ID: 'ws', DEV_USER_ID: 'platform' });
  const evaluated = await adminApp.request('/motion-api/admin/observability/evaluate', { method: 'POST' });
  assert.equal(evaluated.status, 200);
  const evalBody = await evaluated.json() as { alerts: unknown[]; snapshot: { queueBacklog: number } };
  assert.equal(evalBody.snapshot.queueBacklog, 3);
  const alertsRes = await adminApp.request('/motion-api/admin/observability/alerts');
  assert.equal(alertsRes.status, 200);
  assert.equal(observability.sentryReporter.enabled, false);
});

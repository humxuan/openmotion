# OpenMotion 自托管可观测性（S6）

本目录提供 Prometheus / Grafana / Loki / Promtail 的最小可用配置，配合 `docs/saas/COMPLIANCE.md` 使用。

## 启用 API 指标与告警

```dotenv
OBSERVABILITY_METRICS_ENABLED=true
# 建议为 /metrics 配置 Bearer token，写入 /etc/prometheus/openmotion-metrics-token
OBSERVABILITY_METRICS_TOKEN=replace-with-long-random-token
# 首次告警触发时 POST JSON（可接飞书/钉钉/Slack webhook 网关）
OBSERVABILITY_ALERT_WEBHOOK_URL=https://alerts.example/webhook
OBSERVABILITY_ALERT_INTERVAL_MS=60000
# 阈值（可选，默认见下）
OBS_ALERT_QUEUE_BACKLOG=100
OBS_ALERT_RENDER_FAILURE_RATE=0.3
OBS_ALERT_PROVIDER_ERROR_RATE=0.3
OBS_ALERT_PAYMENT_ANOMALIES=1
OBS_ALERT_RECONCILE_DIFFS=1
OBS_ALERT_STALE_HOLDS=1
OBS_ALERT_OUTBOX_FAILED=1
OBS_ALERT_MODERATION_FLAGS=10
OBS_ALERT_SPEND_NEAR_CAP=1
# 后端 Sentry（可选）
SENTRY_DSN=https://<public-key>@sentry.example/1
```

`GET /metrics` 暴露标准 Prometheus 文本格式，包含：

- `openmotion_http_requests_total{method,status,route}`、`openmotion_http_request_duration_ms_{bucket,sum,count}`
- `openmotion_queue_backlog`、`openmotion_queue_backlog_by_kind{kind}`
- `openmotion_render_failure_rate`、`openmotion_render_jobs_window`、`openmotion_render_failed_window`
- `openmotion_provider_error_rate`、`openmotion_provider_jobs_window`
- `openmotion_payment_anomalies`、`openmotion_reconcile_unresolved_diffs`、`openmotion_stale_usage_holds`
- `openmotion_outbox_failed`、`openmotion_moderation_flagged_total`、`openmotion_billing_spend_near_cap`
- `openmotion_up`

## 文件

- `prometheus.yml`：抓取 `api:4173/metrics`（Bearer token 来自文件）。
- `alerts.yml`：渲染失败率、渠道错误率、队列积压、支付异常、对账差异、过期冻结、邮件失败、5xx 比例告警规则。
- `grafana-dashboard.json`：可直接导入 Grafana 的运维面板。
- `promtail.yml`：Docker 容器 JSON 日志采集到 Loki；API/worker 日志为 JSON 行，建议 Loki 保留 ≥180 天（日志留存合规）。

## 管理员接口

平台管理员可通过 `/motion-api/admin/observability/evaluate`（POST）立即评估告警、`/alerts`（GET）查看最近一次评估、`/metrics`（GET）查看指标快照 JSON。每次新告警会写入 `audit_logs`（`alert.<rule>`），恢复写入 `alert.<rule>.resolved`。

## 日志与追踪建议

- 日志：JSON stdout → Promtail/Vector → Loki，保留 ≥6 个月；避免记录密钥、支付回调原文中的敏感字段。
- 追踪：现有日志携带 request/workspace/用户字段；可在网关/API 层增加 `trace_id` 并在 Sentry/日志中关联。
- Sentry：仅配置 `SENTRY_DSN` 即可上报未捕获的 API 异常（Envelope v1），失败静默不影响业务响应。

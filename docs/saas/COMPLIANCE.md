# 合规与安全基线清单（S6）

本清单对应《SAAS-BLUEPRINT》§11 与 S6 P4 的合规交付项。标注「已落地」的条目已包含代码/脚本/测试；标注「运营待办」的条目需要在上线前由运营/法务在部署环境完成并留存记录。

## 1. AI 生成内容标识（已落地）

- **显式标识**：图片/导出（PNG/JPEG/WebP）由 `sharp` 合成右下角可见水印（`AI生成 · <站点名>`，文字可由 `AI_LABEL_TEXT` 配置）；视频（MP4/MOV）在 `ffmpeg` 可用时通过 `drawtext` 叠加可见水印，同时写入 MP4 `udta`/`©cmt`/`©too` 元数据；GIF 写入 comment，WebM 仅支持 ffmpeg 可用时的可见水印（无则记录告警）。
- **隐式元数据**：按《人工智能生成合成内容标识办法》结构写入 `AIGC` JSON（`Label="1"`、`ContentProducer`、`ProduceID`、`ReservedCode1`、`ContentPropagator`、`PropagateID`、`ReservedCode2`）：
  - PNG：`iTXt` 块（`AIGC` 与 `XML:com.adobe.xmp`，XMP 同时含 IPTC `trainedAlgorithmicMedia`）。
  - JPEG：APP1 XMP + COM 段。
  - WebP：RIFF `XMP ` 块。
  - MP4/MOV：`moov/udta` 下的 `©cmt`（`AIGC:<json>`）与 `©too`。
  - GIF：comment extension。
- **覆盖链路**：
  - 生成：`worker-media` 保存生成结果前调用 `AiLabelingService.labelBuffer`，并将标签记录写入 `ai_content_labels` 与资产 `BlobMetadata`；生成后调用内容审核（见下）。
  - 导出：`worker-render` 在校验完成后、上传前调用 `labelExportFile`，导出 `resultJson.aiLabel` 与 `ai_content_labels` 记录；最终 `sha256` 按打标后的文件重新计算。
  - 下载/分享：下载的是已打标的导出/资产文件；`GET /motion-api/compliance/ai-label` 与 `/ai-labels` 可按租户查询打标记录。
- **开关**：`AI_CONTENT_LABELING_ENABLED`（默认 `true`）、`AI_LABEL_TEXT`（默认 `AI生成`）、`AI_LABEL_PRODUCER`（默认站点名/`OpenMotion`）、`AI_LABEL_VIDEO_WATERMARK`（默认 `true`，无 ffmpeg 时自动降级为元数据标识）。
- **验收**：`tests/cloud/saas-compliance.test.ts` 验证 PNG 可见水印像素变化 + `iTXt` AIGC/XMP、JPEG EXIF/XMP、MP4 `udta`、GIF comment 与落盘文件 sha256。

## 2. 内容安全审核与举报（已落地）

- **文本审核**：`MODERATION_ENABLED=true` 时，生成提交（`OwnModelGateway.submitTask`）和托管 Agent 提交（`POST /agent/runs`）在扣费冻结之前执行审核；命中返回 `403 CONTENT_BLOCKED`（网关映射 `content_policy_rejected`），并写入 `moderation_flags`。
- **图片/视频审核**：`worker-media` 生成资产提交后调用 `ModerationService.reviewMedia`（HTTP 审核网关按 base64 上传，超限由 `MODERATION_MAX_HTTP_BYTES` 控制）；违规或审核不可用（`MODERATION_FAIL_CLOSED=true` 默认）会写入 `moderation_flags` 标记该资产。
- **违规禁止导出/分享/下载**：
  - 项目被标记（`target_type=project` 且 `status=flagged`）或工作区被标记（`target_type=workspace`）时：`ExportService.startExport`、导出下载/预览元数据、预览令牌签发与 `/api/projects/:id/preview` 返回 `403 CONTENT_BLOCKED`。
  - 资产被标记时：资产版本元数据与下载/内联签名被拒绝。
- **举报入口**：`POST /motion-api/moderation/reports`（`targetType`、`targetId`、`reason`、可选 `description`）；`GET /motion-api/moderation/status?targetType=&targetId=` 查询拦截状态。
- **管理审核**：`GET/POST /motion-api/admin/moderation/flags`、`POST /motion-api/admin/moderation/flags/:id/clear`、`GET /motion-api/admin/moderation/reports`、`POST /motion-api/admin/moderation/reports/:id/review`（`reviewing | flag | dismiss`），均写审计 `moderation.*`。
- **配置**：`MODERATION_ENABLED`（默认 `false`）、`MODERATION_PROVIDER=rules|http`、`MODERATION_BLOCKED_TERMS`（逗号/换行分隔词表）、`MODERATION_HTTP_URL`/`MODERATION_HTTP_TOKEN`/`MODERATION_HTTP_TIMEOUT_MS`/`MODERATION_MAX_HTTP_BYTES`、`MODERATION_FAIL_CLOSED`（默认 `true`）。
- 运营需按期更新词表并接入持证内容安全服务（HTTP 网关需返回 `{ "flagged": boolean, "categories": string[] }`）。

## 3. 图形验证码与下单风控（已落地）

- `CAPTCHA_PROVIDER=turnstile|geetest`（空关闭）、`CAPTCHA_SITE_KEY`、`CAPTCHA_SECRET`、`CAPTCHA_VERIFY_URL`（可选，用于代理/测试）。
- 购买积分、订阅下单/变更与 Agent 任务创建会校验 `X-Captcha-Token` 请求头或 body `captchaToken`；失败返回 `400 CAPTCHA_REQUIRED`。验证码与现有 API 限流（`RateLimiter`）/渠道配额叠加。
- 风控审计：支付异常订单、未履约订单与对账差异由可观测告警与审计日志暴露（见第 5 节）。

## 4. 个人信息保护与数据导出/删除（流程 + 请求入口已落地）

- **数据导出/删除请求**：`POST /motion-api/privacy/requests`（`{ type: "export" | "delete", note? }`）与 `GET /motion-api/privacy/requests`；管理端 `GET /motion-api/admin/privacy/requests` 与 `POST /motion-api/admin/privacy/requests/:id/process`（`pending|processing|completed|rejected`）更新处理状态并写入审计 `privacy.request`/`privacy.process`。
- **执行 SOP（运营待办）**：收到 `export` 后由运维按工作区/用户导出项目、资产清单、账单/订单记录与审计记录（不含他人数据与密钥），并在 `resolutionNote` 记录交付方式；收到 `delete` 后按法律保留义务处理：业务数据按流程删除/匿名化，财务凭证按法定年限单独留存，注销 Keycloak/Authentik 账号，记录完成时间。
- **数据地图/PIPIA（运营待办）**：处理目的：账号登录（自建 IdP）、项目与素材存储（PG/S3）、模型渠道（渠道提供方）、支付（微信/支付宝）、通知邮件（SMTP）；共享对象限上述受托方；存储位置默认境内；保存期限：业务数据至删除请求/合同终止后 30 天，日志 6 个月以上，财务凭证按法定年限。
- **未成年人保护（运营待办）**：上线前明确年龄门槛与监护人同意流程；不面向未成年人主动营销；举报入口同上。

## 5. 可观测性与告警（已落地）

- **Prometheus 指标**：启用 `OBSERVABILITY_METRICS_ENABLED=true` 后暴露 `GET /metrics`（可配 `OBSERVABILITY_METRICS_TOKEN`，以 `Authorization: Bearer <token>` 抓取）；指标包括 HTTP 请求量/耗时直方图、队列积压、渲染失败率、渠道任务错误率、支付风险单、未解决对账差异、过期冻结、邮件 outbox 失败、审核标记数、接近成本上限的工作区数等（见 `deploy/observability/README.md`）。
- **Grafana/Loki**：`deploy/observability/` 提供 Prometheus 抓取配置、告警规则、Grafana 面板 JSON 与 Promtail/Loki 标签建议；API/worker 的 JSON 日志（`LOG_LEVEL`）可直接由 Promtail 采集。
- **告警**：`ObservabilityService.evaluateAlerts` 按阈值（`OBS_ALERT_*`）生成告警，写入 `audit_logs`（`alert.*` / `alert.*.resolved`），首次触发时 POST 到 `OBSERVABILITY_ALERT_WEBHOOK_URL`（可接飞书/钉钉/Slack 网关）；启动后台定时评估（`OBSERVABILITY_ALERT_INTERVAL_MS` 默认 60s）。
- **Sentry**：`SENTRY_DSN` 配置后，API 未捕获异常通过 Sentry Envelope 上报（依赖-free，失败静默）；`SENTRY_ENVIRONMENT`/`SENTRY_RELEASE` 复用既有配置。
- **验收命令**：`node --experimental-strip-types --test tests/cloud/saas-observability.test.ts`；远端 PG 上 `createPostgresObservabilitySources` 快照查询已通过。

## 6. 备份与灾难恢复（脚本与 SOP 已落地，演练运营待办）

- 脚本：`scripts/ops/pg-backup.sh`（`pg_dump -Fc` + SHA-256 + 可选上传 S3 + 本地保留天数清理）与 `scripts/ops/restore-drill.sh`（恢复到独立库并校验账本/订单/工作区计数，输出耗时）。
- 目标：**RPO ≤ 24h**（每日全量；启用 WAL/PITR 可降至 ≤15min），**RTO ≤ 4h**；对象存储开启版本化/跨区复制。
- **季度恢复演练（运营待办）**：每季度在隔离环境执行 `restore-drill.sh`，保存输出 JSON、耗时与账本不变量校验结果；演练记录至少保留 3 年。演练步骤与验收见 `docs/saas/OPS-RUNBOOK.md` 第 5 节。

## 7. 等保定级、日志留存与数据出境（运营待办 + 代码配合）

- **日志留存 ≥ 6 个月**：审计日志 `audit_logs` 裁剪下限强制 180 天（`AUDIT_LOG_RETENTION_DAYS` 不得低于 180）；应用/访问日志（`LOG_LEVEL` JSON stdout）需在 Loki/ELK 配置至少 180 天保留与防篡改存储；财务凭证按会计档案保存。
- **等保 2.0**：按业务规模与属地完成定级备案与测评（建议二级/三级按实际定级）；整改项留存记录。
- **数据出境**：默认仅启用境内渠道（火山引擎/阿里云/DeepSeek 等）；如接入境外渠道/CDN，需先完成数据出境安全评估或标准合同备案，并在渠道配置中标注可用区域。当前代码仅做技术访问控制，不代替法律结论。
- **安全基线**：密钥仅存服务端密文/环境变量；API/日志/MCP 投影不返回密钥；`auth/middleware` 做角色与 scope 校验；支付回调验签；SSRF 校验；CSP/预览隔离沿用上游实现。

## 8. 上线手工验收补充（S6 部分）

- [ ] 配置 SMTP 并完成 SPF/DKIM/DMARC 记录验证，收到邀请/支付/退款/续费/到期邮件。
- [ ] 配置 `MODERATION_ENABLED=true` 与审核词表或 HTTP 审核网关，触发违规文本并在 `audit_logs`/`moderation_flags` 看到标记，导出/预览被 `CONTENT_BLOCKED` 拒绝。
- [ ] 导出 PNG/MP4 文件，确认右下角可见 `AI生成` 水印且元数据（PNG `iTXt`/JPEG XMP/MP4 `udta`）含 `AIGC` 与 `ProduceID`，`/motion-api/compliance/ai-label` 可查。
- [ ] 配置 `CAPTCHA_PROVIDER` 后，未带验证码的下单被 `400 CAPTCHA_REQUIRED` 拒绝，带有效 token 成功。
- [ ] `/metrics` 使用 Bearer token 抓取成功，Grafana 面板有数据，触发一次告警规则可在审计日志与 webhook 看到记录。
- [ ] 执行一次 `restore-drill.sh` 并记录耗时（≤4h）与账本一致性校验结果。

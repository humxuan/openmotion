# OpenMotion 自托管 SaaS 运营手册（S6 部分）

本手册覆盖 S6 中已落地的**管理后台**与**通知邮件**两部分，以及其部署、验证与安全边界。内容安全/AI 标识、可观测性栈、备份演练与合规材料清单仍属 S6 后续批次，见文末。

## 1. 管理后台

### 1.1 启用与权限

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `SAAS_ADMIN_ENABLED` | `false` | 挂载管理后台路由与封禁门禁；Studio `/saas` 页显示管理面板 |
| `PLATFORM_ADMIN_USER_IDS` | 空 | 逗号分隔的平台管理员用户 ID（`users.id`）；配置后仅这些用户拥有跨租户权限 |
| `AUDIT_LOG_RETENTION_DAYS` | `180` | 审计日志保留天数；代码强制下限 180 天（≥6 个月） |
| `INVITATION_TTL_DAYS` | `7` | 邀请链接有效期（1–30 天） |

- 平台管理员：可列出/搜索全部租户、查看任意租户详情、封禁/解封、跨租户加减积分与订单退款、查看全量审计日志、脱敏查看与触发 outbox 投递。
- 工作区管理员（`role >= admin` 且具备 `workspace:admin` scope）：仅可操作本租户的积分调整、退款、成员/邀请与审计日志；无法跨租户。
- `AUTH_MODE=dev` 且未配置 `PLATFORM_ADMIN_USER_IDS` 时，`DEV_USER_ID` 自动视为平台管理员，便于本地验收；生产必须显式配置用户 ID 列表。

### 1.2 路由（均挂载于 `/motion-api`，需登录会话或 PAT）

| 方法与路径 | 权限 | 说明 |
|---|---|---|
| `GET /admin/workspaces?q=&limit=&offset=` | 平台管理员 | 租户列表（状态、套餐、积分、所有者） |
| `GET /admin/workspaces/:id` | 平台管理员 / 本租户管理员 | 租户详情（成员、近 10 条订单与审计） |
| `POST /admin/workspaces/:id/status` | 平台管理员 | `{ status: 'active' \| 'suspended', reason? }` 封禁/解封 |
| `POST /admin/workspaces/:id/credits` | 平台管理员 / 本租户管理员 | `{ amountCredits \| amountMicro, reason, expiresAt? }`，支持 `Idempotency-Key` |
| `POST /admin/workspaces/:id/orders/:orderId/refund` | 平台管理员 / 本租户管理员 | `{ amountMinor?, reason? }`，支持 `Idempotency-Key` |
| `GET /admin/audit-logs?workspaceId=&action=&targetType=&targetId=&from=&to=&limit=&offset=` | 平台管理员（全量）/ 本租户管理员（仅本租户） | 审计日志查询 |
| `POST /admin/audit-logs/prune` | 平台管理员 | 立即按保留期裁剪（下限 180 天），并记审计 `audit.prune` |
| `GET /admin/outbox?workspaceId=&status=&limit=&offset=` | 平台管理员 / 本租户管理员 | 脱敏查看（收件人掩码、无正文/HTML/token） |
| `POST /admin/outbox/dispatch` | 平台管理员 | 手动触发一次 outbox 投递（`{ limit? }`） |
| `GET /admin/billing/*`、`POST /admin/billing/*` | 本租户管理员 | S5 既有订单/退款/发票/对账/维护端点；S6 已补审计记录 |
| `GET /workspace/members`、`PATCH/DELETE /workspace/members/:userId` | 登录成员 / 管理员 | 成员列表、改角色（不可改所有者）、移除（不可移除所有者/自己） |
| `GET/POST /workspace/invitations`、`DELETE /workspace/invitations/:id` | 管理员 | 邀请列表、创建/重发（轮换 token）、撤销（置过期） |
| `POST /invitations/accept` | 已登录且邮箱匹配 | `{ token }` 接受邀请；一次性、过期失效 |

### 1.3 封禁（租户停用）

- 状态存储在 SaaS 表 `workspace_states`（不修改上游 `workspaces`），默认 `active`。
- 封禁后，`createWorkspaceStatusGate` 在鉴权之后拦截该租户的写操作与生成/导出入口，返回 `403`：
  `{ code: 'WORKSPACE_SUSPENDED', error, details: { status: 'suspended', reason } }`。
- 仅保留只读可见性：`GET /account/*`、`GET /billing/plans|credit-packs|subscription|credits/ledger|usage|orders`、以及 `/notifications*`（站内通知与偏好）。
- 解封恢复全部入口；切换即时生效（每次请求查询，失败保守放行以避免数据库不可用时全站误伤，生产应保证 DB 可用）。

### 1.4 审计

- 写入动作：`workspace.suspend`、`workspace.reactivate`、`billing.credits_adjust`、`billing.refund`、`billing.order_confirm`、`billing.invoice_update`、`billing.maintenance`、`billing.reconcile`、`member.invite`、`member.invite_resend`、`member.invite_revoke`、`member.accept`、`member.role_update`、`member.remove`、`notifications.outbox_dispatch`、`audit.prune`。
- 审计元数据不写 token、密钥、幂等键原文或完整签名；IP 取 `x-forwarded-for` 首段/`x-real-ip`（限字符集与长度），UA 截断 300 字符。
- 每日定时裁剪，保留期取 `max(180, AUDIT_LOG_RETENTION_DAYS)`。

## 2. 通知与邮件

### 2.1 启用与配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `SAAS_NOTIFICATIONS_ENABLED` | `false` | 启用通知服务、路由、outbox 轮询及支付/计费事件通知 |
| `MAIL_PROVIDER` | `smtp` | `smtp` 或 `noop`（开发/测试不连网）；未配置 `SMTP_HOST` 时投递会以 `smtp_not_configured` 失败并记录到 outbox |
| `SMTP_HOST` / `SMTP_PORT` | 空 / `465`（`secure=true` 时）或 `587` | SMTP 服务器 |
| `SMTP_SECURE` | `true` | `true` 使用隐式 TLS（SMTPS，常见 465）；`false` 时优先 STARTTLS |
| `SMTP_REQUIRE_TLS` | `true` | `true` 时：无 STARTTLS 的明文服务器直接拒绝，且绝不在明文连接发送 AUTH 凭据 |
| `SMTP_USER` / `SMTP_PASS` | 空 | 认证账号；支持 AUTH PLAIN（优先）与 AUTH LOGIN |
| `SMTP_FROM` | `no-reply@<host>` | 发件人，可写 `Name <addr>` |
| `SMTP_TIMEOUT_MS` | `15000` | 连接/命令超时 |
| `NOTIFICATION_OUTBOX_POLL_MS` | `15000` | outbox 轮询间隔 |
| `NOTIFICATION_OUTBOX_BATCH_SIZE` | `20` | 单次投递批量 |
| `NOTIFICATION_OUTBOX_MAX_ATTEMPTS` | `5` | 单封邮件最大尝试次数 |
| `NOTIFICATION_LOW_CREDITS_THRESHOLD_CREDITS` | `10` | 低积分提醒阈值（积分） |
| `RENEWAL_REMIND_DAYS` | `3` | 订阅到期前提醒窗口（天） |
| `SITE_NAME` / `SITE_ORIGIN` / `SITE_SUPPORT_EMAIL` | 空 / 空 / 空 | 邮件品牌名、链接前缀（缺省回退 `APP_PUBLIC_ORIGIN`）、客服邮箱 |

### 2.2 模板与触发点

| 模板 | 事务性 | 触发点 | 频道 |
|---|---|---|---|
| `invitation` | 是 | `POST /workspace/invitations` 创建/重发 | 仅邮件（一次性链接 `SITE_ORIGIN/invitations/accept?token=...`） |
| `payment_succeeded` | 是 | 支付回调履约成功（`PaymentsService.fulfillOrder`，只通知一次） | 站内 + 邮件 |
| `refund_succeeded` | 是 | 退款成功（`PaymentsService.finalizeRefund`，只通知一次） | 站内 + 邮件 |
| `renewal_reminder` | 否 | 计费维护扫描到 3 天内到期且未取消的 active 订阅 | 站内 + 邮件（受偏好控制） |
| `credits_low` | 否 | 管理端扣减积分后可用余额 ≤ 阈值（每工作区每日去重） | 站内 + 邮件（受偏好控制） |
| `credit_expiry` | 否 | 计费维护扫描到 7/3/1 天内到期积分批次（每批次去重） | 站内 + 邮件（受偏好控制） |

- 邮件为中英双语（按 `locale`，默认 `zh-CN`），所有变量 HTML 转义；主题使用 RFC 2047 编码；正文为 `multipart/alternative`（text + HTML，base64）。
- 通知偏好仅允许关闭/开启非事务类三类（`renewal_reminder`、`credits_low`、`credit_expiry`）的站内/邮件频道；事务类不可退订。
- 站内通知与 outbox 均支持去重键：支付/退款按订单/退款 ID，续费按订阅+周期结束时间，积分到期按批次+到期时间，低额度按工作区+自然日。
- `mail_outbox` 记录状态 `pending → sending → sent | failed`；失败按尝试次数指数退避（1 分钟起，封顶 1 小时），达到 `max_attempts` 进入终态 `failed` 并保留 `last_error`（不含任何 SMTP 凭据）；卡在 `sending` 超过 10 分钟的记录会在下一轮回收。

### 2.3 发件域 DNS（上线前必配）

以 `mail.example.com` 为发信域、`no-reply@mail.example.com` 为例（具体值以邮件服务商/自建 MTA 输出为准）：

- **SPF**（TXT）：`v=spf1 ip4:<出口IP> include:<服务商SPF> -all`（仅列实际发信源，避免超过 10 次 DNS 查询）。
- **DKIM**：在邮件网关/MTA 生成 selector（如 `s1`）2048 位密钥，发布 TXT：
  `s1._domainkey.mail.example.com IN TXT "v=DKIM1; k=rsa; p=<公钥>"`；在 SMTP 网关配置对 `From` 域签名。
- **DMARC**：先监控后收紧：
  `_dmarc.mail.example.com IN TXT "v=DMARC1; p=none; rua=mailto:dmarc@example.com; adkim=s; aspf=s"`，
  观察报告无误后改为 `p=quarantine` / `p=reject`。
- **PTR / 反向解析**：自建出口 IP 需配置与 HELO 一致的 PTR。
- 若经第三方 SMTP 中转发信，由服务商负责 DKIM/SPF 对齐；仍建议自有 `mail.` 子域做 DMARC 对齐与退信监控。
- 投递失败排障：先看 `mail_outbox.last_error`（管理端 `GET /admin/outbox` 仅返回脱敏信息），再核对 DNS、465/587 端口与防火墙、账号密码（仅通过 Secret 注入，勿写入仓库）。

### 2.4 本地/测试

- 设置 `MAIL_PROVIDER=noop` 可离线验证流程（`NoopMailer` 不连网）。
- 单元测试用进程内假 SMTP 服务器验证 EHLO/AUTH PLAIN/AUTH LOGIN/MAIL/RCPT/DATA/QUIT 与 TLS 强制策略，无需外网。

## 3. 验收清单（S6 管理后台与通知）

- [x] 管理员在 Studio `/saas` 管理面板查看租户、封禁/解封、调整积分、退款、查看审计与邀请成员。
- [x] 封禁租户后生成/导出等写操作返回 `403 WORKSPACE_SUSPENDED`，只读账户与通知仍可用；解封恢复。
- [x] 跨租户访问被拒绝（租户管理员无法列出租户、改他租户积分/退款/读审计/读详情）。
- [x] 所有管理动作写入 `audit_logs` 且可通过 `/admin/audit-logs` 查询；裁剪保留期不低于 180 天。
- [x] 邀请邮件包含一次性链接，库里仅存 SHA-256 哈希；接受需登录邮箱匹配；重发轮换旧 token；撤销/已接受不可复用。
- [x] 支付成功/退款成功/续费提醒/积分到期/低额度按模板入站内与 outbox；重复事件不重复发送；失败退避重试，超过次数终态失败。
- [x] `MAIL_PROVIDER=smtp` 且 `SMTP_REQUIRE_TLS=true` 时不会向无 TLS 服务器发送凭据。
- [x] 远端 PostgreSQL 迁移 `0004_saas_ops` 已应用，PG 存储读写验证通过（临时数据已清理）。

验证命令：

```bash
npm run check
npm run typecheck:backend
npm run typecheck:studio
node --experimental-strip-types --test tests/cloud/saas-notifications.test.ts tests/cloud/saas-admin.test.ts
node --env-file=.env.local --experimental-strip-types src/db/migrate.ts
```

## 4. 内容安全、AI 标识、验证码与隐私请求

详见 `docs/saas/COMPLIANCE.md`，此处仅列关键操作：

- 内容安全：`MODERATION_ENABLED=true`，配置 `MODERATION_BLOCKED_TERMS`（规则模式）或 `MODERATION_PROVIDER=http` + `MODERATION_HTTP_URL/TOKEN`（HTTP 网关返回 `{flagged,categories}`）。命中生成/Agent 提示词在扣费前拒绝（`CONTENT_BLOCKED` / `content_policy_rejected`）；生成媒体在入库后标记；被标记项目禁止导出、下载与预览令牌签发，被标记资产禁止下载；举报入口 `POST /motion-api/moderation/reports`；管理审核在 `/admin/moderation/flags|reports`。
- AI 标识：默认开启（`AI_CONTENT_LABELING_ENABLED=true`）；图片/导出加右下角可见 `AI生成` 水印并写入 PNG iTXt / JPEG XMP+COM / WebP XMP / MP4 udta 的 `AIGC` 元数据；视频可见水印在 ffmpeg 可用时由 drawtext 叠加，否则至少写入 MP4 元数据。查询：`GET /motion-api/compliance/ai-label?targetType=export&targetId=<jobId>`。
- 验证码：`CAPTCHA_PROVIDER=turnstile|geetest` 后，积分/订阅下单、订阅变更与 Agent 创建需携带 `X-Captcha-Token`（或 body `captchaToken`），失败返回 `400 CAPTCHA_REQUIRED`。
- 隐私请求：用户 `POST /motion-api/privacy/requests`（`export`/`delete`）；管理员 `/motion-api/admin/privacy/requests` 更新处理状态并记录 `resolutionNote`；实际导出/删除执行按 `COMPLIANCE.md` SOP 操作并留存记录。

## 5. 可观测性与告警

见 `deploy/observability/README.md`：

- `OBSERVABILITY_METRICS_ENABLED=true` + `OBSERVABILITY_METRICS_TOKEN=<token>` 后，Prometheus 以 Bearer 抓取 `GET /metrics`（无需登录，独立于业务鉴权）。
- 告警评估每 `OBSERVABILITY_ALERT_INTERVAL_MS`（默认 60s）执行，阈值见 `OBS_ALERT_*`；首次触发写入 `audit_logs`（`alert.<rule>`）并 POST 到 `OBSERVABILITY_ALERT_WEBHOOK_URL`；恢复写入 `alert.<rule>.resolved`。平台管理员可 `POST /motion-api/admin/observability/evaluate` 立即评估。
- 日志：JSON stdout 交给 Promtail/Loki（`deploy/observability/promtail.yml`），保留 ≥180 天；建议在 Loki 配置禁止删除/篡改策略。
- Sentry：配置 `SENTRY_DSN` 后 API 未捕获异常以 Envelope 上报；`SENTRY_ENVIRONMENT`/`SENTRY_RELEASE` 沿用既有变量。

## 6. 备份与恢复演练

- 每日备份：`DATABASE_URL=... BACKUP_DIR=/var/backups/openmotion BACKUP_S3_URI=s3://bucket/om-backups scripts/ops/pg-backup.sh`（cron 每日执行；建议同时开启 PostgreSQL WAL 归档/PITR 将 RPO 降到 ≤15 分钟）。对象存储开启版本化/跨区复制。
- 季度恢复演练：准备隔离数据库后执行
  `BACKUP_FILE=/var/backups/openmotion/openmotion-*.dump TARGET_DATABASE_URL=postgres://... scripts/ops/restore-drill.sh`
  脚本校验 SHA-256、执行 `pg_restore`、验证账本余额==流水汇总（`billing_accounts.balance == sum(credit_ledger.delta)`）并输出耗时与工作区/订单/审计行数；要求 RTO ≤ 4h，输出 JSON 归档至少 3 年。
- 恢复后抽查：登录 dev/测试租户验证项目文件、导出产物、订阅/积分余额与订单状态；对账差异与支付回调事件可重放。

## 7. 尚未包含 / 运营待办

S6 代码与配置项已落地（管理后台、通知邮件、内容安全、AI 标识、可观测性、备份脚本、数据请求入口）。仍需运营/法务在部署环境完成：真实内容安全服务/词表配置；真实 SMTP 与 SPF/DKIM/DMARC 联调；Grafana/Loki/Prometheus/Sentry 实例部署与告警接收人；等保 2.0 定级备案与测评；PIPIA/数据出境结论；未成年人保护流程；季度恢复演练执行与记录留存；图形验证码/渠道风控账号配置。


## 8. 托管 Agent 参考视频 ingest 与 worker-agent

- `worker-agent`（`WORKER_ROLE=agent` 或 `npm run worker:agent` / Compose `worker-agent` / K8s `openmotion-worker-agent`）消费 `agent-run` 队列。镜像/进程需要 `ffmpeg`/`ffprobe` 以支持参考视频探测、音频抽取和关键帧抽取；缺少 ffmpeg 时 ingest 自动降级为仅下载并输出告警（`audio_extract_*`/`keyframe_*`），不会阻断运行。
- 参考视频链接在创建 run 时与 worker 内两次做 SSRF 校验；`ReferenceIngestor` 下载到临时目录（默认最大 500 MB、3 次重定向、5 分钟总超时），用 `ffprobe` 探测，抽取 16 kHz 单声道 WAV 经网关 `transcribeAudio` 做 ASR（默认路由 `self-hosted:faster-whisper-large-v3`，可用 `AGENT_ASR_MODEL` 指定，如 mock 环境 `mock:whisper`），转写文本经内容审核后注入首轮 prompt；视频均匀抽取最多 `AGENT_REFERENCE_KEYFRAMES`（默认 6，最大 12）帧写入 `workspaces/{workspaceId}/agent-runs/{runId}/reference/frame-N.jpg`。
- 关键环境变量：`AGENT_REFERENCE_INGEST_ENABLED`（默认 true）、`AGENT_REFERENCE_MAX_BYTES`、`AGENT_REFERENCE_KEYFRAMES`、`AGENT_REFERENCE_TIMEOUT_MS`、`AGENT_ASR_MODEL`、`AGENT_REFERENCE_LANGUAGE`；模型与 ASR 渠道凭据可用平台密钥或租户 BYOK；`SERVICE_TOKEN_SECRET` 必须在 api 与 worker-agent 间一致（≥16 字符）。
- 结果：`GET /motion-api/agent/runs/:id` 的 `run.result.reference` 与 `run.options.referenceIngest` 包含媒体元数据、转写摘要、关键帧 S3 key/哈希与告警；`steps` 中会出现 `stepType=ingest`；SSE 会收到 `job.update`（`stage=reference_ingest`, `status=running|completed|failed`）。失败原因映射：辱骂/违规内容 → `content_blocked`，非法 URL → `agent_invalid_argument`，下载/媒体处理失败 → `agent_ingest_failed` 并释放冻结。
- 运维检查：K8s `openmotion-worker-agent` 已加入零信任出站策略（DNS/PG/Redis/S3/API 4173/公网 443）；Compose 中 `worker-agent` 依赖 `api` 启动并透传 OpenAI 兼容/渠道变量（如需真实渠道，请在 `deploy/.env` 补充对应渠道 Key 或让租户使用 BYOK）。本地/临时联调可用 `PROVIDER_MOCK_ENABLED=true`、`AGENT_ASR_MODEL=mock:whisper`。

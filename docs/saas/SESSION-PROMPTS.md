# SaaS 实现：分会话提示词

> 用途：把 `SAAS-BLUEPRINT.md` 的落地拆成多个独立会话，每个会话一个交付边界、可单独验收。
> 用法：每个会话新建一个对话，粘贴「公共前言 + 对应会话正文」。会话之间通过 `saas` 分支交接。
> 依据：`docs/saas/SAAS-BLUEPRINT.md`（规格）、`docs/saas/UPSTREAM_SYNC.md`（同步规则）、`docs/saas/PATCH_LEDGER.md`（补丁台账）。

## 会话编排

| 会话 | 范围 | 依赖 | 可并行 |
|---|---|---|---|
| S0 | 基础脚手架（迁移解耦/配置/开关/适配层/e2e） | 无 | — |
| S1 | P0 去云化与本地闭环 | S0 | — |
| S2 | P1 渠道网关（火山等） | S1 | 与 S4 并行 |
| S3 | P2 托管 Agent | S2、S4 | — |
| S4 | P3a 计费账本与额度 | S0（计量接 S2） | 与 S2 并行 |
| S5 | P3b 支付与对账 | S4 | — |
| S6 | P4 运营/合规/可观测 | S1（其余陆续） | 可穿插 |

顺序建议：`S0 → S1 → (S2 ∥ S4) → S3 → S5 → S6`。每个会话从最新 `saas` 切 `feat/<scope>`，验收后合回 `saas` 并推送；**任何会话都不许直接改 `main`**。

---

## 公共前言（每个会话开头都粘贴这段）

```text
你在 D:\php\openmotion（OpenMotion 的 fork）里实现自托管 SaaS。上游是 https://github.com/nexu-io/openmotion。

【分支纪律】
- main = 纯上游镜像，禁止提交；本任务从最新 saas 切 feat/<scope>，完成后合回 saas。
- 开始前：git fetch origin && git checkout saas && git pull --ff-only origin saas && git checkout -b feat/<scope>
- 结束前：通过验证后 git checkout saas && git merge feat/<scope> && git push origin saas（push 用系统 Git：E:\Git\cmd\git.exe，SSH 用 E:\Git\usr\bin\ssh.exe）。

【必读】
- docs/saas/SAAS-BLUEPRINT.md（本任务对应章节）
- docs/saas/UPSTREAM_SYNC.md、docs/saas/PATCH_LEDGER.md
- AGENTS.md（设计系统、MCP、路由、i18n、布局约束）

【硬约束：让 fork 能持续同步上游】
1. 新增优先于修改：新能力尽量进新目录（src/billing、src/providers、src/agent、src/notifications、studio/src/saas 等）。
2. 禁用优先于删除：上游文件用开关/配置禁用，不删文件。
3. 扩展点优先于改签名：不改上游核心类型/接口签名，用注册表/包装/新文件实现。
4. 新增 env 放 src/infra/config.saas.ts 合并，不改上游 env schema 主体。
5. SaaS 迁移只放 src/db/migrations-saas/（独立 _journal），绝不进 src/db/migrations/。
6. 任何对上游文件的修改，登记到 docs/saas/PATCH_LEDGER.md。
7. 遵守仓库规则：design-system、i18n 10 语言、Studio 路由 lazyPages、MCP 手册同步、核心能力可经 MCP 调用。
8. 不实现蓝图「非目标」：自动续费/二清/多区域/电子发票自动化。

【交付要求】
- 给出改动文件清单、新增的 PATCH_LEDGER 条目、运行的测试命令与结果、剩余风险/未完成项。
```

---

## S0 基础脚手架

```text
（先粘贴「公共前言」，scope=scaffold）

目标：建立让后续所有会话"低冲突、可并行"的地基，不实现任何业务功能。

交付：
1. 独立迁移序列：新建 src/db/migrations-saas/meta/_journal.json（version=7, dialect=postgresql, entries=[]）、README；新增 drizzle.saas.config.ts（schema 指向 src/db/schema/saas.ts，out 指向 src/db/migrations-saas）。
2. 修改 src/db/migrate.ts：主迁移后再跑一次 SaaS 迁移，迁移表名用 __drizzle_migrations_saas（利用现有 migrate 的 migrationsTable 选项）；仅当 migrations-saas/meta/_journal.json 存在时执行。登记 PATCH_LEDGER。
3. src/infra/config.saas.ts：SaaS 环境变量 zod schema，并在 config 装配处合并（只加一行 import + merge）。
4. src/saas/flags.ts：功能开关（AMR_ENABLED、OPENDESIGN_LEGACY_ENABLED 等，默认关），从 env 读取。
5. studio/src/saas/：适配层目录 + 一个示例入口，并按 AGENTS 路由规则注册（shared/spa-routes.ts、createAppRouter、routeRegistry、lazyPages 同改）。
6. 一个 golden smoke 脚本 scripts/saas-smoke.mjs（占位：健康检查 + /models/status），供后续会话扩展。

非目标：任何计费/渠道/agent 业务逻辑。

验收：
- npm run check、npm run typecheck:backend、npm run typecheck:studio、npm test 通过。
- 迁移双序列可执行（migrations-saas 为空时 no-op）。
- 开关默认关闭，不改变现有行为。
```

## S1 P0 去云化与本地闭环

```text
（先粘贴「公共前言」，scope=decloud）

目标：断外网也能跑通 登录 → 选模板 → 生成(mock) → 预览 → 导出 MP4，且不再依赖 open-design.ai。

参考：SAAS-BLUEPRINT §0/§3/§4.1/§4.2.6/§4.7、§9 P0。

交付：
1. 身份：验证 AUTH_MODE=oidc 流程；用 AMR_ENABLED=false 禁用 amr-identity/desktop-handoff 分支（不删文件）。
2. src/routes/account.ts 的 /summary 改本地数据（订阅暂用占位，后续接 S4）。
3. src/services/own-model-gateway.ts：实现 PlatformModelGateway，MODEL_GATEWAY_MODE=own|mock；先接 MockProvider（复用 mock-model-adapter）。
4. src/routes/models.ts：去掉"云模式只能 opendesign"分支；provider reference 从自有注册表；/models/status 返回本地状态。
5. 内容去耦：catalog-sync 从本地 template-library 导入自有 S3；shared/opendesign-urls.ts、hosted-template-catalog、repository-media、scripts 相关默认改为自有域名/env。
6. 品牌/遥测：SITE_* 配置、cloud-tracking 与 entitlement-hooks 默认不外发。
7. Studio 促销/一键登录组件用开关关闭渲染（不删）。

非目标：真实渠道调用、计费、支付、agent。

验收：
- docker compose 断外网：登录 → 选模板 → mock 生成 → 预览 → 导出 mp4 成功。
- rg "open-design.ai|releases.open-design|r.open-design" src shared gateway studio scripts 仅剩允许项。
- 更新 PATCH_LEDGER；check/typecheck/test/build:studio 通过。
```

## S2 P1 渠道网关（火山引擎等）

```text
（先粘贴「公共前言」，scope=providers）

目标：自建模型渠道网关，Studio 与 MCP 两个入口都能用平台渠道与 BYOK 生成图片/视频/语音。

参考：SAAS-BLUEPRINT §4.2、附录 A、附录 D、§9 P1。

交付：
1. src/providers/：types、registry、http（SSRF/超时/脱敏）、volcengine-ark（LLM 流式+工具+视觉、Seedream 图像、Seedance 视频异步）、deepseek、aliyun-bailian、minimax、kling、openai-compatible、self-hosted、mock。
2. 密钥库：provider_credentials 表（migrations-saas）+ AES-256-GCM（PROVIDER_ENCRYPTION_KEY、secret_key_version，掩码返回尾号）；平台配置与租户 BYOK 两套；不落日志、不暴露明文。
3. OwnModelGateway 完整：model_catalog 路由、jobs 幂等复用、限流、计费钩子（先接 no-op 接口，S4 落地实现）、错误码分类。
4. model_catalog / pricing_catalog 表 + 种子（按附录 D）; /models/status、/models/providers、/workspaces/current/providers/:provider。
5. Studio ModelSettings/ModelHub 改本地 provider/BYOK；TTS/ASR 替换原云端 ASR（火山语音或自建）。

非目标：计费扣费实现（只留钩子）、Agent。

验收：
- 图片/视频/语音经平台渠道与 BYOK 均可生成；失败/取消/超时语义正确；密钥不出服务端、日志无泄漏；出站仅渠道白名单。
- 更新 PATCH_LEDGER；check/typecheck/test 通过；MCP 手册页同步（新增能力）。
```

## S3 P2 托管 Agent

```text
（先粘贴「公共前言」，scope=agent）

目标：浏览器内不装 CLI，粘贴参考视频链接 → Agent 拆解/生成/写工程/导出 mp4。

参考：SAAS-BLUEPRINT §4.3、§9 P2。

交付：
1. migrations-saas：agent_runs、agent_run_steps。
2. src/agent/：runner、llm（走 OwnModelGateway LLM）、tools（把现有 MCP 工具适配为 function-calling，服务身份 + 限定 workspace/project）、skills（服务端加载 skills/*）、stream（Redis Stream）、routes。
3. src/workers/agent-runner.ts + src/entrypoints/agent-worker.ts（WORKER_ROLE=agent）。
4. 路由：POST/GET /agent/runs、/:id/stream（SSE 事件）、/:id/cancel。
5. 服务间身份：SERVICE_TOKEN + requireService 中间件（登记 PATCH_LEDGER 若改上游）。
6. 参考视频 ingest（worker-media：下载/转码/ASR/抽帧，SSRF 防护）+ 内容审核钩子。
7. 计费钩子：run 开始 hold、结束 settle（S4 接口；未就绪用 mock）。
8. Studio 内嵌对话面板（studio/src/saas overlay），展示事件/产物/进度。

非目标：重写工具实现（复用 ToolDispatcher）。

验收：
- 粘贴链接 → Agent 完成拆解→生成→写工程→导出；取消立即停并退款；超步数(AGENT_MAX_STEPS)/超时(AGENT_MAX_WALL_MS)有明确错误。
- 更新 PATCH_LEDGER；check/typecheck/test/build:studio 通过；MCP 手册同步。
```

## S4 P3a 计费账本与额度

```text
（先粘贴「公共前言」，scope=billing）

目标：双账本（积分）+ 订阅 + 冻结/结算 + 权益 + 成本熔断；服务端唯一扣费入口。

参考：SAAS-BLUEPRINT §4.4、§5（billing 表）、§9 P3 的 BILL 项。

交付：
1. migrations-saas：plans、credit_packs、subscriptions、payment_orders/order_items/events/refunds（S5 用，可先建表）、credit_lots、credit_ledger、billing_accounts、usage_events、usage_holds、pricing_catalog。
2. src/billing/：service、prices、ledger（grant/hold/settle/release/expire/refund/adjust，幂等 + 行锁 + 不变量）、metering、entitlements。
3. 计量接入：LLM usage、媒体提交/结算、渲染完成、ASR/TTS；失败释放。
4. 权益：模型白名单、并发、导出规格；insufficient_credits / plan_limit_exceeded；Studio 弹窗改本地。
5. 试用/席位/proration、积分到期提醒与回收、成本上限与急停开关。
6. 单元测试覆盖账本不变量。

非目标：支付渠道（S5）、Agent（S3）。

验收：
- 账本不变量测试通过；余额 == 流水汇总；任务失败/取消 <1 分钟释放冻结；余额 0 时所有生成/导出被服务端拒绝。
- 更新 PATCH_LEDGER；check/typecheck/test 通过。
```

## S5 P3b 支付与对账

```text
（先粘贴「公共前言」，scope=payments）

目标：微信支付 APIv3 + 支付宝，订单/回调/履约/退款/对账全链路。

参考：SAAS-BLUEPRINT §4.5、§5（payment/refund/reconcile 表）、§6.1–6.2、附录 A.3/A.4、§9 P3 的 PAY 项。

交付：
1. src/billing/payments/：types、registry、wechat-pay、alipay、signature、wechat-notify、alipay-notify。
2. 路由：/billing/plans、credit-packs、subscription(/checkout|cancel|change)、credits/checkout、orders/:id(+close)、credits/ledger、usage；回调 /payments/wechat/notify、/payments/alipay/notify、/payments/:provider/return。
3. 订单状态机 + 两重确认（回调 + 轮询兜底）+ 幂等 fulfill + 金额校验 + 超时关单。
4. 退款 + 发票申请（人工回填）+ 管理后台订单/退款/加额度。
5. reconcile.ts 日切对账 + reconcile_diffs + 告警。
6. 下单 Idempotency-Key + CSRF/Origin 校验。

非目标：自动续费/周期扣款（二期）、二清。

验收：
- 沙箱/小额真钱：注册→买套餐→积分到账→生成扣费→余额流水一致→退款→积分回收；回调重复投递只履约一次；伪造签名/金额篡改/非本商户被拒；账单日对账一致。
- 更新 PATCH_LEDGER；check/typecheck/test 通过。
```

## S6 P4 运营/合规/可观测

```text
（先粘贴「公共前言」，scope=ops）

目标：运营后台、通知邮件、内容安全与 AI 标识、可观测、合规与灾备。

参考：SAAS-BLUEPRINT §4.8/§4.9/§10/§11、§9 P4。

交付：
1. 管理后台（租户/订阅/订单/退款/积分/渠道/审计/封禁）+ 审计日志。
2. 通知：src/notifications/mailer + outbox + 模板（邀请/支付/续费/额度/退款/积分到期）+ SMTP + SPF/DKIM；站内通知中心 + 偏好。
3. 内容安全：文本/图片/视频审核接入、违规标记禁止导出分享；**AI 生成内容标识**（显式水印 + 隐式元数据，覆盖生成/下载/导出/分享）。
4. 可观测：Prometheus/Grafana/Loki/Sentry + 告警；备份 RPO≤24h/RTO≤4h + 季度恢复演练。
5. 合规清单：等保 2.0 定级、日志留存 ≥6 个月、PIPIA、数据出境结论、未成年人保护、数据导出/删除。
6. 测试补充与手工验收清单（§10.2）。

非目标：新增业务功能。

验收：§10.2 手工清单逐项通过；AI 标识在某导出文件可见水印+元数据可查；日志留存 ≥6 个月；成本熔断急停有效。
```

## 会话交接约定

- 每个会话结束都必须：合回 `saas` 并推送、更新 `PATCH_LEDGER.md`、跑对应验证命令、汇报"改动清单 / 台账新增 / 测试结果 / 剩余风险"。
- 下一个会话开始前先 `git pull --ff-only origin saas`，基于最新 `saas` 切分支，避免互相覆盖。
- 若某会话需要改上游文件，先在该会话里评估能否改为"新文件 + 开关"；确需改再登记并保持最小 diff。

# Patch Ledger（上游补丁台账）

维护规则（见 `docs/saas/UPSTREAM_SYNC.md`）：

1. 只登记“修改/删除上游文件”的改动；新增到新目录的文件不登记。
2. 每次 `git fetch upstream && git merge upstream/main` 后，逐条核对本表。
3. 被上游吸收或不再需要的补丁，删除对应行。
4. 一个补丁只打一次；若上游改了同一文件/函数，优先把我们的逻辑迁到“覆盖层/新文件”，而不是扩大补丁面。

## 目标

把需要人工解的冲突面压到最小。每行都代表一次未来的 rebase/merge 成本。

## 台账

| # | 文件 | 改动摘要 | 理由 | 上游 base | 最近冲突版本 | 备注 / 收敛计划 |
|---|------|---------|------|-----------|-------------|----------------|
| 1 | `src/infra/config.ts` | 增加 `MODEL_GATEWAY_MODE=own` 与 SaaS env 合并点 | 配置扩展 | `f73f80b6` | - | S0 已加 1 行 import + 类型交集 + `parseSaasConfig(env)` spread；后续保持只加 merge |
| 2 | `src/services/model-gateway.ts` | `providerId` 加 `own`；`createPlatformModelGateway` 加 `own` 分支 | 自建渠道网关 | `f73f80b6` | - | 尽量用 Registry 扩展 + 包装，缩小对 union 的改动 |
| 3 | `src/entrypoints/api.ts` | 装配 OwnModelGateway / billing / agent / 支付回调；去 AMR 调用 | 入口装配 | `f73f80b6` | - | 装配逻辑集中在单函数，冲突只在这一处 |
| 4 | `src/entrypoints/worker.ts` | media worker 装配 OwnModelGateway；agent worker 分支 | 入口装配 | `f73f80b6` | - | 同上 |
| 5 | `src/routes/models.ts` | 去 opendesign 限制；provider reference 走自有注册表 | 渠道路由 | `f73f80b6` | - | 尽量新增 `routes/models.own.ts` 并挂载，不改原文件 |
| 6 | `src/routes/account.ts` | `/summary` 改本地 billing | 账号摘要 | `f73f80b6` | - | 可考虑新增本地实现并代理 |
| 7 | `src/auth/routes.ts` | 移除 one-tap/upgrade-handoff；邀请衔接 | 身份去云化 | `f73f80b6` | - | 优先用开关禁用，不删代码 |
| 8 | `shared/provider-registry.ts` | 加渠道定义、opendesign 标记弃用 | 渠道注册 | `f73f80b6` | - | 用“新文件 + index 汇总” |
| 9 | `shared/opendesign-urls.ts` | 改 siteUrls 配置读取 | 品牌去耦 | `f73f80b6` | - | 只改读取函数 |
| 10 | `shared/hosted-template-catalog.ts` / `shared/repository-media.ts` | origin 改 env | 内容去耦 | `f73f80b6` | - | 只改 URL 来源 |
| 11 | Studio：account/entitlement 相关组件 | 改本地订阅/额度、去促销 | UI 去云化 | `f73f80b6` | - | 收敛到 `studio/src/saas/` 适配层 |
| 12 | Studio：ModelSettings/ModelHub 等 | 本地 provider/BYOK | UI 渠道 | `f73f80b6` | - | 只改数据源入口 |
| 13 | `src/db/migrate.ts` | 主迁移后追加第二遍 SaaS 迁移（`__drizzle_migrations_saas`，空 journal 跳过） | 独立 SaaS 迁移序列 | `f73f80b6` | - | S0；新增常量、`resolveSaasMigrationOptions` 与一次 `migrate()` 调用 |
| 14 | `shared/spa-routes.ts` | `SPA_ROUTE_PREFIXES` 增加 `/saas`；`spaPathnameToSearch` 增加 `saas` 映射 | `/saas` 示例入口 | `f73f80b6` | - | S0 |
| 15 | `shared/workspace-url.ts` | `isWorkspaceSettingsPage` 识别 `saas` 页 | 独立页面判定 | `f73f80b6` | - | S0 |
| 16 | `studio/src/router/createAppRouter.tsx` | 新增 `saas` leaf | 路由注册 | `f73f80b6` | - | S0 |
| 17 | `studio/src/router/routeRegistry.ts` | 新增 `saas` 路由定义并计入 `isWorkspacePageOpen` | 路由元数据 | `f73f80b6` | - | S0 |
| 18 | `studio/src/router/lazyPages.ts` | 注册 `saas/SaasScaffoldPage.tsx` 懒加载 | 适配层入口 | `f73f80b6` | - | S0 |
| 19 | `studio/src/router/RouteViewport.tsx` | 渲染 `LazySaasScaffoldPage` | 适配层入口 | `f73f80b6` | - | S0 |
| 20 | `studio/src/motion/workspacePageRouting.ts` | `WorkspacePage.saas` 字段、`/saas` URL 往返 | 路由状态 | `f73f80b6` | - | S0 |
| 21 | `studio/src/i18n/manifest.ts` | 注册 `studio/src/i18n/saas-ui.json` | 新 i18n 模块 | `f73f80b6` | - | S0；JSON 为新增文件 |
| 22 | `package.json` | 新增 `saas:smoke` 脚本 | 冒烟入口 | `f73f80b6` | - | S0；前序 `start:local` 同属 fork 改动 |
| 23 | `tests/spa-routes.test.ts` / `studio/src/router/appRouter.test.tsx` / `studio/src/shellBoundary.test.ts` | 覆盖 `/saas` 路由断言 | 路由测试 | `f73f80b6` | - | S0 |
| 24 | `src/infra/config.ts` | S1：`MODEL_GATEWAY_MODE` 增加 `own` 且默认 `own`；移除 `OPENDESIGN_API_URL/LINK_URL` 的 open-design 默认值；legacy 校验文案 | 自有网关默认 + 去云默认值 | `f73f80b6` | - | 仅改 schema 默认值/枚举与校验文案 |
| 25 | `src/services/model-gateway.ts` | `providerId`/`mode` 联合增加 `own`；工厂 `own` 分支、legacy 需 `OPENDESIGN_LEGACY_ENABLED`；错误文案中性化；`buildGatewayStatus` 支持自定义 provider 描述 | S1 GW-1 / 去 OpenDesign 文案 | `f73f80b6` | - | 默认行为仍兼容 mock 与 legacy |
| 26 | `src/entrypoints/api.ts` | AMR 客户端仅 `AMR_ENABLED=true` 自动装配；移除 `r.open-design.ai` preconnect；注入 `openmotion-saas-ui` / media / cms / site-name meta；models 路由传 `siteName` | S1 AUTH-2 / BRAND-1 / Studio 开关 | `f73f80b6` | - | 装配点集中在单函数 |
| 27 | `src/routes/models.ts` | 移除 OpenDesign 预览模型注入与「仅 opendesign provider」分支；`/providers/:provider/reference` 走自有注册表；`/status` 返回本地状态（自有 provider 描述 + 本地订阅占位） | S1 GW-1/GW-2 | `f73f80b6` | - | 模型 provider 命名空间 S1 仍复用 `opendesign` 以兼容 Studio 现有筛选/门控 |
| 28 | `src/routes/account.ts` | `/summary` 改为本地占位订阅，不再调用上游账单/模型目录 | S1 AUTH-2 | `f73f80b6` | - | S4 接 `subscriptions` 后替换占位 |
| 29 | `src/auth/routes.ts` | `AMR_ENABLED` 控制 one-tap / upgrade-handoff / desktop-handoff 挂载（不删文件） | S1 AUTH-2 | `f73f80b6` | - | 关闭时这些路径 404 |
| 30 | `src/auth/oauth21.ts` | 已验证重定向主机列表移除 `*.open-design.ai` | 去云白名单 | `f73f80b6` | - | 仍接受任意公网 HTTPS 主机作为 DCR redirect |
| 31 | `src/workers/media-generate.ts` | 网关 `providerId` 联合扩展 `own` | S1 GW-1 | `f73f80b6` | - | 类型同步 |
| 32 | `src/services/prism-motion-catalog.ts` | 自托管目录允许回环 HTTP origin（保留 HTTPS 校验） | 本地内容源 | `f73f80b6` | - | 与配置层 loopback 规则一致 |
| 33 | `shared/opendesign-urls.ts` | 改为自有 origin 推导（`<origin>/settings/subscription` 与中性本地回退）；移除 open-design.ai 域名映射 | S1 CONT-1 | `f73f80b6` | - | 导出函数名保留避免大范围改调用方 |
| 34 | `shared/repository-media.ts` | `mediaOrigin`/`publicCmsOrigin` 改 `MEDIA_PUBLIC_ORIGIN`/`CMS_PUBLIC_ORIGIN`；保留历史 CDN 只读兼容（`LEGACY_MEDIA_ORIGINS`/`LEGACY_CMS_ORIGINS`） | S1 CONT-1 | `f73f80b6` | - | 库内 684 个历史模板内容 URL 迁移完成前需要兼容读取 |
| 35 | `shared/hosted-template-catalog.ts` | `hostedCatalogUrl` 改读 `TEMPLATE_CATALOG_URL` / `SITE_ORIGIN` / `APP_PUBLIC_ORIGIN`，回退本地地址 | 模板目录去外网 | `f73f80b6` | - | - |
| 36 | `shared/integration.ts` | 移除 `releases.open-design.ai` 安装指南外链；文案去 OpenDesign Cloud | BRAND-1 | `f73f80b6` | - | - |
| 37 | `shared/mcp-template-recommendations.ts` | CMS 媒体 origin 改 `CMS_PUBLIC_ORIGIN`（正则与 CSP resourceDomains） | 内容去耦 | `f73f80b6` | - | - |
| 38 | `shared/provider-registry.ts` | 清空 opendesign/account 外部官网地址并调整 legacy 标签 | 内容去耦 | `f73f80b6` | - | 保留 provider id |
| 39 | `scripts/sync-catalog-cas.ts` / `scripts/template-library.ts` / `scripts/build-onboarding-previews.mjs` | 远端白名单、资源/封面 URL 改用自有 media/CMS origin（`CATALOG_SYNC_ALLOWED_HOSTS` 可扩展），默认仍本地导入 | S1 CONT-1 | `f73f80b6` | - | `CATALOG_SYNC_FETCH_REMOTE` 默认已关 |
| 40 | Studio：`WorkspaceFrame.tsx`、`ApplicationChrome.tsx`、`ExploreStudios.tsx`、`accountOffer.ts`、`campaignAttribution.ts`、`googleOneTap.tsx`、`magi2LaunchModalConfig.ts`、`mcpShowcaseData.ts`、`SuperAgentPromptPage.tsx`、`useCutoverStatus.ts`、`webAttribution.ts`、`blackFridayCorridorArtworks.ts` | 促销/一键登录/升级提示由 `openmotion-saas-ui` 开关关闭渲染（默认关）；外链、cookie 域、展示媒体改自有 meta/空值；不删组件 | S1 Studio 去云化 | `f73f80b6` | - | 新增 `studio/src/saas/flags.ts` 读 meta；S6 替换为完整品牌/合规文案 |
| 41 | `tests/cloud/*`（auth-amr-grants、auth-oidc-dev、auth-trusted-hosts、catalog-cas、catalog-filmstrip-autobake、desktop-handoff、game-catalog-and-mcp、model-gateway、mounted-auth、one-tap-routes、opendesign-urls、prism-motion-catalog、saas-scaffold） | 契约随去云化更新：AMR 测试显式开启 `AMR_ENABLED`；URL/状态/摘要/目录断言改为自有默认值 | 测试与实现同步 | `f73f80b6` | - | 无新增失败（与基线失败集完全一致） |

| 42 | `src/db/schema/saas/providers.ts`、`src/db/schema/saas/index.ts`、`src/db/schema/saas.ts`、`src/db/migrations-saas/0000_brainy_night_nurse.sql`、`shared/saas-model-presets.json`、`src/providers/catalog.ts` | 新增 `provider_credentials` / `model_catalog` / `pricing_catalog` 表与首个 SaaS 迁移；模型/定价种子从 `docs/saas/model-presets.example.json` 固化到 `shared/` 并幂等写入 | S2 GW-3/GW-8 | 待合并（feat/providers） | - | 迁移只存在 `migrations-saas/`；已验证远端 PG 第二次迁移与种子幂等 |
| 43 | `src/infra/config.saas.ts` | 新增 S2 渠道 env（`PROVIDER_*`、Volcengine/DeepSeek/Aliyun/MiniMax/Kling/OpenAI-compatible/Self-hosted）并全部默认关闭/可选 | S2 配置 | 待合并（feat/providers） | - | 上游 `config.ts` 仅保留 S0 的 1 行 merge，不再扩大 |
| 44 | `src/billing/hooks.ts`（新增） | `BillingHooks` 接口 + `NoopBillingHooks`，网关提交前 `assertAndHold`、失败 `release` | S2 计费钩子 | 待合并（feat/providers） | - | S4 替换实现（冻结/结算） |
| 45 | `src/providers/*`（新增：`types`、`http`、`crypto`、`env`、`credentials`、`registry`、`routes`、`sync-results`、`mock`、`openai-compatible`、`volcengine-ark`、`deepseek`、`aliyun-bailian`、`minimax`、`kling`、`self-hosted`） | 渠道抽象、SSRF/超时/脱敏 HTTP、AES-256-GCM 密钥库与轮换、BYOK/平台凭据解析、平台路由与各渠道适配器 | S2 GW-3/4/5/6/7/9 | 待合并（feat/providers） | - | MiniMax/Aliyun 媒体端点与 Kling 端点为待实测适配；volcengine TTS 走独立 speech 接口 |
| 46 | `src/services/model-gateway.ts` | `listProviders` / `cancelTask` 可选接口；新增 provider 错误码与文案；`buildGatewayStatus` 支持多渠道状态；own 工厂注入 config/凭据 | S2 网关契约 | 待合并（feat/providers） | - | 保持旧 `MockModelGateway`/legacy 行为 |
| 47 | `src/services/own-model-gateway.ts` | 完整实现模型路由（`<provider>:<modelId>`）、BYOK/平台/env 解析、真实适配器提交/轮询/取消/下载/转写、计费 no-op 钩子、mock 兼容、kill switch | S2 GW-1/4/8 | 待合并（feat/providers） | - | mock 仅在 `PROVIDER_MOCK_ENABLED=true` 或未传 config 的测试默认开启 |
| 48 | `src/routes/models.ts` | `/models`、`/models/catalog` 返回自有渠道列表（无密钥）；`/models/status` 使用多渠道状态；`/providers/:provider/reference` 支持已注册渠道 | S2 API | 待合并（feat/providers） | - | `provider.reason` 可被 Studio 翻译 |
| 49 | `src/entrypoints/api.ts` | 装配 `ProviderCredentialService`、注入 gateway、挂载 `/motion-api` 渠道路由与鉴权中间件； job 序列化支持多渠道前缀 | S2 装配 | 待合并（feat/providers） | - | 修过 `/workspaces/current/providers` 未走鉴权的问题 |
| 50 | `src/entrypoints/worker.ts` | own 网关 worker 注入 `lazyDb`，凭据服务按需连接 DB 读取 BYOK | S2 装配 | 待合并（feat/providers） | - | - |
| 51 | `src/workers/media-generate.ts` | 资产版本模型标识保留 provider 前缀；本地取消时尽力调用 `cancelTask` | S2 取消语义 | 待合并（feat/providers） | - | - |
| 52 | `src/mcp/tool-dispatcher.ts` | `inspect` 透传多渠道状态；`models` 返回 gateway providerId；`reference` 支持自有已注册渠道 | S2 MCP | 待合并（feat/providers） | - | MCP 仍不暴露任何密钥端点 |
| 53 | `shared/provider-directory.ts` | `ProviderConnection` 增加可选 `keyHint`/`byokConfigured`（仅安全元数据） | S2 Studio 渠道列表 | 待合并（feat/providers） | - | 公共投影保持密钥不外泄 |
| 54 | Studio：`ModelSettings.tsx`、`useProviderDirectory.ts`、`gatewayClient.ts`、`AccountSettings.tsx`、`ProviderSetupNotice.tsx`、`studio/src/i18n/saas-ui.json` | 自有渠道列表/切换、BYOK 保存与删除、掩码提示；模式类型扩 `own`；新增 20 个文案键 ×10 语言 | S2 Studio 渠道与 BYOK | 待合并（feat/providers） | - | 旧单渠道响应仍兼容展示 |
| 55 | `docs/mcp-phase1-tools.md` | 手册补充自有渠道、BYOK、reference 能力说明 | S2 MCP 手册同步 | 待合并（feat/providers） | - | - |
| 56 | `tests/cloud/saas-providers.test.ts`（新增）、`saas-gateway.test.ts`、`saas-scaffold.test.ts`、`studio/src/motion/ModelSettings.test.tsx` | 覆盖加密/轮换/掩码、SSRF 与错误分类、SSE 流式、图像/视频/TTS、Kling JWT、OwnModelGateway 路由与 mock 兼容、BYOK 路由权限；更新旧断言 | S2 测试 | 待合并（feat/providers） | - | 云端测试无新增失败；Studio 组件测试 7 用例通过 |
| 57 | `src/db/schema/saas/index.ts`、`src/db/migrations-saas/meta/_journal.json`（另新增 `src/db/schema/saas/billing.ts`、`src/db/migrations-saas/0001_saas_billing.sql`） | S4 新增 plans/credit_packs/subscriptions/payment_orders(+items/events/refunds)/credit_lots/credit_ledger/billing_accounts/usage_events/usage_holds 表与第二个 SaaS 迁移 | S4 计费账本 | 待合并（feat/billing） | - | 迁移只存在 `migrations-saas/`；远端 PG 已执行并校验幂等种子 |
| 58 | `src/infra/config.saas.ts` | 新增 S4 计费 env（`SAAS_BILLING_ENABLED` 默认 false、币种/宽限/默认套餐/微积分换算/时区/proration/到期提醒/结转/日成本上限/急停），全部可选且有默认值 | S4 配置 | 待合并（feat/billing） | - | 不扩大上游 `config.ts` 补丁面 |
| 59 | `src/services/model-gateway.ts` | `GatewayBillingSummary` 增 `planCode`/`credits` 展示投影；`PlatformModelGateway` 增可选 `settleBillingJob`/`releaseBillingJob` | S4 网关计费契约 | 待合并（feat/billing） | - | 可选方法保持旧网关兼容 |
| 60 | `src/services/own-model-gateway.ts` | 提交/转写前 `assertAndHold`/`authorizeAsrAndHold`（含 mock 路由），失败 release、成功 settle；`getBillingSummary` 输出本地余额/套餐投影；BillingError 映射 402/403 GatewayError；worker `lazyDb` 网关在 `SAAS_BILLING_ENABLED` 时惰性构造 BillingService 结算终态 | S4 服务端唯一扣费入口 | 待合并（feat/billing） | - | 余额/权益不足在提交前拒绝 |
| 61 | `src/workers/media-generate.ts` | 本地接口补 `settleBillingJob`/`releaseBillingJob`；任务完成/取消/失败终态结算或释放冻结 | S4 worker 结算 | 待合并（feat/billing） | - | 释放失败仅记录告警 |
| 62 | `src/workers/render-export.ts` | `RenderExportDeps` 增可选 `billing`；成功计量渲染完成，取消/失败释放 hold | S4 渲染结算 | 待合并（feat/billing） | - | 可选依赖保持旧调用兼容 |
| 63 | `src/workers/worker.ts` | `StartWorkerRuntimeOptions`/`MediaWorkerDeps`/`RenderWorkerDeps` 增可选 `billing`；render worker 在 `SAAS_BILLING_ENABLED` 时用 DB 构造 BillingService | S4 worker 装配 | 待合并（feat/billing） | - | media worker 使用网关注入的 billing hooks |
| 64 | `src/entrypoints/api.ts` | 装配 BillingService/LedgerBillingHooks 注入 OwnModelGateway；挂载 `/motion-api/billing/*` 路由；导出与渲染 POST 前权益门禁（402/403）；启动时幂等 seed | S4 API 装配 | 待合并（feat/billing） | - | 未开启 billing 时保留 S1 占位行为 |
| 65 | `src/routes/account.ts` | `/summary` 读取本地 subscriptions/credits/套餐名，返回 plan/credits/subscription/spend，替换 S1 占位；无 billing 时回退占位 | S4 账号摘要 | 待合并（feat/billing） | - | 不暴露内部主键或密钥 |
| 66 | `src/mcp/tool-dispatcher.ts` | `openmotion_media_use(action=inspect)` 增加 `planCode` 与 `credits.availableCredits` 安全投影（不返回原始余额/密钥） | S4 MCP 手册同步 | 待合并（feat/billing） | - | - |
| 67 | `docs/mcp-phase1-tools.md` | 补充 S4 本地套餐/额度 inspect 投影、错误码与计费读取端点说明 | S4 MCP 手册同步 | 待合并（feat/billing） | - | - |
| 68 | Studio：`AccountSettings.tsx`、`jobErrors.ts`、`AssetCreationVisuals.tsx`、`AssetGenerationPlaceholder.tsx`、`SoundStudioWorkspace.tsx`、`studio/src/i18n/saas-ui.json` | 本地套餐/额度展示与分辨率上限、余额 0/计划限制/成本上限错误文案（新增 7 键 ×10 语言） | S4 Studio 额度 UI | 待合并（feat/billing） | - | 文案位于 `saas-ui.json`，`npm run check` 通过 |
| 69 | `tests/cloud/saas-scaffold.test.ts`（另新增 `src/billing/*`、`tests/cloud/saas-billing.test.ts`） | 断言新增 env 默认值；新增账本不变量/幂等/并发冻结/到期回收/余额 0 拒绝/成本上限急停/订阅/权益/路由测试 | S4 测试 | 待合并（feat/billing） | - | 8 个账本与网关测试通过 |
| 70 | `src/entrypoints/api.ts` | 装配 `PaymentsService`/支付渠道注册表；挂载 `/motion-api/payments/*` 公开回调（验签）与 `/motion-api/admin/billing/*`（鉴权中间件）；启动时注册 60s 维护轮询与 24h 日切对账定时器（仅在 `SAAS_PAYMENTS_ENABLED` 时） | S5 支付装配 | 待合并（feat/payments） | - | 定时器 `unref()` 并注册到 shutdown |
| 71 | `src/infra/config.saas.ts`、`src/db/schema/saas/billing.ts`、`src/db/schema/saas/index.ts`、`src/db/migrations-saas/meta/_journal.json`（另新增 `src/db/schema/saas/payments.ts`、`0002_saas_payments.sql`、`0002_snapshot.json`） | 新增微信/支付宝 env（全部可选，默认关闭）；`payment_orders` 增幂等键/已退款额/风险标记，`payment_order_items` 增履约时间与结果，`payment_refunds` 增完成时间/失败原因/元数据，新增 `reconcile_diffs` 与 `invoice_requests` 表 | S5 支付 schema 与配置 | 待合并（feat/payments） | - | 远端 PG 已应用 0002 并验证 |
| 72 | `src/billing/payments/*`（新增：`types`、`signature`、`wechat-pay`、`alipay`、`wechat-notify`、`alipay-notify`、`bill-parser`、`registry`、`service`、`routes`、`index`）、`src/billing/reconcile.ts`（新增）、`src/billing/{errors,store,memory-store,pg-store,ledger,routes,index}.ts`（S2/S4 新增目录内扩展）、`src/admin/billing.ts`（新增） | 统一支付抽象、RSA2/APIv3 签名与验签解密、订单状态机与幂等履约、两重确认/超时关单/退款回收/发票申请的 `PaymentsService`、微信/支付宝渠道与账单解析、日切对账与差异告警、管理端订单/退款/加额度/发票端点 | S5 PAY-1~7 | 待合并（feat/payments） | - | 均为 fork 新增目录/文件，不扩大上游补丁面 |
| 73 | `tests/cloud/saas-payments.test.ts`（新增） | 覆盖下单幂等/服务端金额、订阅续期/席位/试用、回调重复与金额篡改拒绝、关单/轮询兜底/履约重试、退款与积分回收、对账差异、微信 APIv3 与支付宝 RSA2 请求/回调验签及账单解析、管理端权限/加额度/发票 | S5 测试 | 待合并（feat/payments） | - | 9 个用例通过 |
| 74 | `src/infra/config.ts`、`src/services/model-gateway.ts`、`src/entrypoints/api.ts`、`package.json`（另修改 fork 的 `src/infra/config.saas.ts`、`src/billing/{service,runtime}.ts`、`src/services/own-model-gateway.ts`） | `WORKER_ROLE` 增加 `agent`；网关可选 `chatCompletion` 并由 OwnModelGateway 路由 LLM 流；API 装配 agent 存储/事件/队列与 `/motion-api/agent/*`、`/motion-api/internal/agent/*` 路由，注入 `openmotion-saas-ui` 的 `agent` 开关并注册队列关闭；`worker:agent` 脚本；config.saas 新增 AGENT_*/SERVICE_TOKEN_* env；账单新增 agent hold/settle/release | S3 托管 Agent 装配 | 待合并（feat/agent） | - | 上游 config 仅 1 行枚举、model-gateway 仅 1 个可选方法 |
| 75 | `src/db/schema/saas/agent.ts`（新增）、`src/db/schema/saas/index.ts`、`src/db/migrations-saas/0003_saas_agent.sql` + snapshot/journal | 新增 `agent_runs`（状态/模型/prompt/options/step_count/credits_held/settled/cancel_requested/result）与 `agent_run_steps`（步骤/工具/参数与结果摘要/tokens/耗时/错误）表与迁移 | S3 数据模型 | 待合并（feat/agent） | - | 远端 PG 已应用并验证 PgAgentStore 读写 |
| 76 | `src/agent/*`（新增：`errors`、`service-auth`、`skills`、`stream`、`store`、`llm`、`tools`、`queue`、`runner`、`routes`、`index`）、`src/workers/agent-runner.ts`（新增）、`src/entrypoints/agent-worker.ts`（新增） | 托管 Agent 运行时：HS256 服务令牌与 `requireService`；服务端加载 `skills/*/SKILL.md`；Redis Stream/内存事件流；AgentRun 持久化（内存/PG）；流式 LLM 轮次与 usage 聚合；工具白名单与 `RemoteAgentToolRuntime` 经 API 内部端点执行；BullMQ `agent-run` 队列与 worker；步数/墙钟/单步超时/取消/工具次数限制、取消中止上游流并释放 hold、成功按实际 token 结算；`/agent/runs` 创建/查询/列表/SSE/取消与内部工具端点 | S3 AG-1~AG-6 | 待合并（feat/agent） | - | 内容审核与独立参考视频 ASR/抽帧 ingest 仍留待后续/S6；URL 已做 SSRF 校验 |
| 77 | Studio：`studio/src/saas/AgentChatPanel.tsx`（新增）、`SaasScaffoldPage.tsx`、`flags.ts`、`studio/src/i18n/saas-ui.json` | `/saas` 适配层内嵌托管对话面板（创建 run、SSE 文本/工具/终态事件流、取消、错误提示），新增 `agent` 运行时开关与 12 个文案键 ×10 语言 | S3 Studio 面板 | 待合并（feat/agent） | - | `typecheck:studio`、`check` 通过 |
| 78 | `tests/cloud/saas-agent.test.ts`（新增） | 覆盖工具循环与项目 ID 识别、账单 hold/settle、路由/SSE/SSRF/参数校验、余额 0 402、取消中止流并退款、步数/墙钟/工具白名单、真实 mock LLM 与技能安全加载、服务令牌与内部工具端点、RemoteAgentToolRuntime | S3 测试 | 待合并（feat/agent） | - | 7 个用例通过 |
| 79 | `src/db/schema/saas/ops.ts`（新增）、`src/db/schema/saas/index.ts`、`src/db/migrations-saas/0004_saas_ops.sql` + `0004_snapshot.json` + `meta/_journal.json` | 新增 `audit_logs`、`workspace_states`（租户封禁状态，避免改上游 workspaces 表）、`invitations`（仅存 token 哈希）、`notifications`、`notification_preferences`、`mail_outbox` 表与索引/约束；迁移 0004 | S6 运营/通知 schema | 待合并（feat/ops） | - | 远端 PG 已应用 0004（`__drizzle_migrations_saas`=5）并验证 PG store 读写 |
| 80 | `src/notifications/*`（新增：`types`、`templates`、`smtp`、`mailer`、`store`、`pg-store`、`service`、`runtime`、`routes`、`index`）、`src/billing/notifier.ts`（新增） | 通知服务：6 类邮件模板（邀请/支付成功/续费提醒/额度不足/退款/积分到期，中英双语+HTML 转义）、无依赖 SMTP 客户端（隐式 TLS/STARTTLS、AUTH PLAIN/LOGIN、RFC2047 主题、multipart base64、禁止明文凭据）、outbox 持久化+指数退避重试/终态失败/粘滞回收、站内通知中心/偏好（仅非事务类可退订）、`/motion-api/notifications*` 路由、`createNotificationServiceForDb` 用户/工作区解析 | S6 OPS-2/OPS-5 通知 | 待合并（feat/ops） | - | SMTP 以本地假服务器测试；未新增依赖 |
| 81 | `src/admin/*`（新增：`store`、`pg-store`、`service`、`http`、`routes`、`members`、`status-gate`、`index`） | 管理后台服务与路由：平台管理员判定（`PLATFORM_ADMIN_USER_IDS`，dev 模式回退 DEV_USER_ID）；租户列表/详情、封禁/解封（写审计）、跨租户加减积分（幂等+审计+低额度通知）、跨租户订单退款（委托 PaymentsService+审计）、审计日志查询（平台全量/工作区隔离，保留期下限 180 天）与裁剪、outbox 脱敏查看/触发投递；工作区成员列表/角色修改/移除、邀请创建（库内仅存 token 哈希、重发轮换、邮件入 outbox）/撤销/接受（登录邮箱匹配、一次性）；`createWorkspaceStatusGate` 拦截封禁租户的写操作与生成/导出入口（`WORKSPACE_SUSPENDED` 403） | S6 OPS-1/OPS-2 | 待合并（feat/ops） | - | 未改上游 workspaces 表，使用 `workspace_states` SaaS 表 |
| 82 | `src/contracts/errors.ts` | 新增错误码 `WORKSPACE_SUSPENDED`（默认 403） | S6 封禁拦截 | 待合并（feat/ops） | - | 上游仅 2 行增补 |
| 83 | `src/entrypoints/api.ts`、`src/infra/config.saas.ts`、`src/saas/flags.ts` | API 装配通知服务/管理服务/PG stores，挂载 `/motion-api/notifications*`、`/motion-api/admin/*`（工作区/审计/outbox/退款/积分/封禁）、`/workspace/members`、`/workspace/invitations`、`/invitations/accept`，鉴权后挂载封禁状态中间件；`openmotion-saas-ui` 注入 `admin`/`notifications` 开关；启动时注册 outbox 轮询、计费维护（5 分钟）与审计日志日裁剪定时器（均 `unref` + shutdown）；新增 S6 env（`SAAS_ADMIN_ENABLED`、`SAAS_NOTIFICATIONS_ENABLED`、`PLATFORM_ADMIN_USER_IDS`、`SMTP_*`、`MAIL_PROVIDER`、`NOTIFICATION_*`、`INVITATION_TTL_DAYS`、`AUDIT_LOG_RETENTION_DAYS`、`RENEWAL_REMIND_DAYS`） | S6 装配 | 待合并（feat/ops） | - | 默认全部开关关闭，保持上游行为 |
| 84 | `src/billing/{service,store,memory-store,pg-store,runtime}.ts`、`src/billing/payments/service.ts` | 账本维护新增续费提醒扫描（`listRenewingSubscriptions`）与可注入 `BillingLifecycleNotifier`（到期/续费/低额度通知）；`PaymentsService` 履约成功与退款成功经 `PaymentNotificationPort` 触发通知（幂等去重），失败仅告警不影响支付主流程；`createBillingServiceForDb` 支持注入 notifier/now | S6 计费事件通知 | 待合并（feat/ops） | - | 均为 fork 文件内最小扩展，不改变 S4/S5 既有语义 |
| 85 | Studio：`studio/src/saas/AdminPanel.tsx`（新增）、`NotificationCenter.tsx`（新增）、`SaasScaffoldPage.tsx`、`studio/src/saas/flags.ts`、`studio/src/i18n/saas-ui.json` | `/saas` 适配页新增站内通知中心（未读数/已读/偏好开关）与管理后台（租户列表/搜索/详情/封禁解封/积分调整/订单退款/成员与邀请/审计日志；无平台权限时回退为当前工作区视图）；`openmotion-saas-ui` 增加 `admin`/`notifications` 开关；新增 54 条文案 ×10 语言 | S6 Studio 运营界面 | 待合并（feat/ops） | - | `check`、`typecheck:studio` 通过 |
| 86 | `docs/saas/OPS-RUNBOOK.md`（新增）、`docs/saas/PATCH_LEDGER.md`、`tests/cloud/saas-admin.test.ts`（新增）、`tests/cloud/saas-notifications.test.ts`（新增）、`tests/cloud/saas-scaffold.test.ts` | 运营手册（管理后台、通知 outbox、SMTP/SPF/DKIM/DMARC、验收与安全边界）；测试覆盖模板与转义、SMTP 假服务器（PLAIN/LOGIN/TLS 拒绝）、通知去重/偏好/退避重试/终态失败/邀请 token 脱敏、维护提醒幂等、支付/退款通知、管理员判定、租户隔离、封禁门禁、审计与 180 天保留下限、邀请/成员流程、outbox 脱敏；更新 SaaS 默认开关断言 | S6 测试与文档 | 待合并（feat/ops） | - | 新增 15 个用例通过（8 通知 + 7 管理） |
| 87 | `src/db/schema/saas/compliance.ts`（新增）、`src/db/schema/saas/index.ts`、`src/db/migrations-saas/0005_saas_compliance.sql` + `0005_snapshot.json` + `meta/_journal.json` | 新增 `moderation_flags`（违规标记/类别/来源/清除信息）、`content_reports`（举报审核队列）、`ai_content_labels`（AI 标识记录，按 workspace+target 唯一）、`privacy_requests`（数据导出/删除请求工作流）表与索引/约束；迁移 0005 | S6 合规数据模型 | 待合并（feat/compliance） | - | 远端 PG 已应用 0005（`__drizzle_migrations_saas`=6）并验证 PG store |
| 88 | `src/moderation/*`（新增：`store`、`pg-store`、`provider`、`service`、`routes`、`index`） | 内容安全：规则词表/HTTP 网关审核提供者；提示词在扣费前审核（`CONTENT_BLOCKED`），媒体生成后审核并标记；`moderation_flags` 支持项目/资产/工作区级拦截（`assertProjectAllowed`/`assertAssetAllowed`）；举报入口 `POST /moderation/reports`、状态查询 `GET /moderation/status`；管理端 flags/reports 查询、标记/解除、举报复核（`reviewing/flag/dismiss`）并写审计；`MODERATION_FAIL_CLOSED` 默认 fail-closed | S6 OPS-3 内容安全 | 待合并（feat/compliance） | - | 与上游 `content_policy_rejected` 错误语义一致 |
| 89 | `src/compliance/*`（新增：`ai-label`、`store`、`pg-store`、`service`、`routes`、`index`） | AI 生成内容标识：可见水印 SVG（sharp 合成图片；ffmpeg drawtext 视频，缺 ffmpeg 自动降级元数据）；隐式元数据 `AIGC`（PNG iTXt AIGC+XMP、JPEG APP1 XMP+COM、WebP XMP、MP4/MOV udta ©cmt/©too、GIF comment）；`AiLabelingService` 打标与 `ai_content_labels` 记录；`PrivacyService` 与 `/privacy/requests`、`/admin/privacy/requests` 数据导出/删除请求流程（写审计） | S6 COMP-2/COMP-3 与 OPS-6 | 待合并（feat/compliance） | - | 未新增依赖（复用 sharp/ffmpeg） |
| 90 | `src/security/captcha.ts`（新增） | 图形验证码校验：Cloudflare Turnstile siteverify、GeeTest v4 validate（HMAC sign_token），支持超时/自定义校验地址；`requireCaptcha` 读取 `X-Captcha-Token`/body token，缺失或失败抛 `CAPTCHA_REQUIRED`(400)；provider 为空时保持关闭 | S6 OPS-6 验证码风控 | 待合并（feat/compliance） | - | 无新增依赖 |
| 91 | `src/observability/*`（新增：`metrics`、`sentry`、`sources`、`service`、`routes`、`index`） | 可观测性：无依赖 Prometheus 指标注册表与 HTTP 中间件（规范化路由标签/耗时直方图）；PG 运维快照（队列积压、渲染/渠道失败率、支付异常、对账差异、过期冻结、outbox 失败、审核标记、成本接近上限）；阈值告警评估（去重/恢复、写 `audit_logs`、首次 webhook 通知）；`GET /metrics`（Bearer token）；平台管理员 `/admin/observability/*`；Sentry Envelope 上报（`SENTRY_DSN`） | S6 OPS-4/OPS-0 | 待合并（feat/compliance） | - | 远端 PG 快照查询通过 |
| 92 | `src/contracts/errors.ts`、`src/contracts/storage.ts`、`src/services/own-model-gateway.ts`、`src/services/export-service.ts`、`src/services/asset-library-service.ts`、`src/billing/routes.ts`、`src/agent/routes.ts`、`src/workers/media-generate.ts`、`src/workers/render-export.ts`、`src/workers/worker.ts`、`src/entrypoints/api.ts`、`src/infra/config.saas.ts`、`src/admin/status-gate.ts` | 上游/流程挂点：新增错误码 `CONTENT_BLOCKED`(403)/`CAPTCHA_REQUIRED`(400)/`MODERATION_UNAVAILABLE`(503)；`BlobMetadata` 增 `aiGenerated/aiLabel`；网关提交前审核提示词（映射 `content_policy_rejected`）；导出创建/下载与资产下载接入审核拦截；预览令牌与预览页签发前校验项目标记；结算/下单/变更/Agent 创建接入验证码；media worker 生成后打标+审核并落库记录；render worker 校验后打标、重算 sha256 并记录导出标签；worker/API 装配与 `/metrics`、告警定时器、Sentry 上报；新 env：`AI_*`、`MODERATION_*`、`CAPTCHA_*`、`OBSERVABILITY_*`/`OBS_*`、`SENTRY_DSN`；封禁门禁允许隐私请求 | S6 装配与最小补丁面 | 待合并（feat/compliance） | - | 所有新开关默认关闭/默认安全，既有测试无需配置即兼容 |
| 93 | `deploy/observability/*`（新增：`README.md`、`prometheus.yml`、`alerts.yml`、`promtail.yml`、`grafana-dashboard.json`）、`scripts/ops/pg-backup.sh`、`scripts/ops/restore-drill.sh`、`docs/saas/COMPLIANCE.md`（新增）、`docs/saas/OPS-RUNBOOK.md` | 运维交付：Prometheus 抓取/告警规则、Grafana 面板、Promtail/Loki 采集；每日 PG 备份（校验和/S3/保留策略）与季度恢复演练脚本（校验和、pg_restore、账本不变量校验、耗时 JSON）；合规清单（等保/日志留存/PIPIA/数据出境/未成年人/数据导出删除/备份演练）与操作手册 | S6 运维/合规交付 | 待合并（feat/compliance） | - | 脚本 bash 语法与 dashboard JSON 校验通过 |
| 94 | `tests/cloud/saas-compliance.test.ts`（新增）、`tests/cloud/saas-observability.test.ts`（新增）、`tests/cloud/saas-scaffold.test.ts` | 测试覆盖 AI 标识（PNG 水印+iTXt/XMP、JPEG XMP/COM、WebP XMP、MP4 udta、GIF comment、文件打标与落库/禁用幂等）、审核（规则/HTTP 提供者、失败模式、提示词拦截、媒体标记、项目/资产/工作区拦截、举报复核）、验证码（Turnstile/GeeTest、下单门禁）、隐私请求与审核路由权限/审计；指标渲染/中间件、告警评估去重与恢复/webhook/审计、Sentry Envelope、`/metrics` 与 `/admin/observability/*` 权限；更新 SaaS 新默认配置断言 | S6 测试 | 待合并（feat/compliance） | - | 新增 10 个用例通过（7 合规 + 3 可观测），全量云测无新增失败 |
| 95 | `src/agent/reference-ingest.ts`（新增）、`src/agent/runner.ts`、`src/entrypoints/agent-worker.ts`、`src/infra/config.saas.ts`、`src/contracts/errors.ts` | AG-4 参考视频 ingest：复用 SSRF 防护的 `safePublicHttpsFetchToFile` 下载（大小/超时/重定向/内网与元数据地址拦截）、ffprobe/ffmpeg 探测与音频 WAV 抽取、经 `OwnModelGateway.transcribeAudio` 做 ASR（可注入/可选，降级告警）、转写文本审核（命中则 `CONTENT_BLOCKED` 终止）、均匀抽帧并以租户前缀写入 S3（`workspaces/{ws}/agent-runs/{runId}/reference/frame-*.jpg`）、把带“不可信内容”标记的媒体摘要注入首轮 prompt、记录 `ingest` 步骤与 `job.update` 事件、结果写回 `result.reference`/`options.referenceIngest`；新增错误码 `REFERENCE_INGEST_FAILED`(422)；新 env `AGENT_REFERENCE_INGEST_ENABLED/MAX_BYTES/KEYFRAMES/TIMEOUT_MS`、`AGENT_ASR_MODEL`、`AGENT_REFERENCE_LANGUAGE`；失败时释放账单冻结并返回 `agent_ingest_failed` | S3 AG-4 补齐 | 待合并（feat/ingest） | - | 新增 `tests/cloud/saas-reference-ingest.test.ts` 4 用例通过（下载/探测/ASR/审核/抽帧、SSRF/图片/审核拦截、Runner 集成、失败退款） |
| 96 | `deploy/Dockerfile`、`deploy/docker-compose.yml`、`deploy/.env.example`、`deploy/README.md`、`deploy/k8s/{worker-agent-deployment.yaml,worker-agent-hpa.yaml,api-deployment.yaml,worker-media-deployment.yaml,worker-render-deployment.yaml,configmap.yaml,secret.example.yaml,kustomization.yaml,networkpolicy.yaml}` | 部署补齐：Dockerfile 新增 `worker-agent` 目标（复用 worker-media 的 ffmpeg/ffprobe）；Compose 新增 `worker-agent` 服务并把 S2–S6 开关/密钥/支付/邮件/合规 env 透传到 api、worker-media、worker-render、worker-agent；K8s 新增 worker-agent Deployment/HPA（1–4 副本）与受限出站 NetworkPolicy（DNS/PG/Redis/S3/API 4173/公网 443，禁止 ingress），api/media/render Deployment 补齐 SaaS env 映射，ConfigMap/Secret 示例/Kustomization 同步；文档补充部署说明 | DEP-1 / 4.6 部署 | 待合并（feat/ingest） | - | 开关默认 false 保持上游行为；Compose 经结构检查、无 tab/CRLF |
| 97 | `src/providers/routes.ts`、`src/entrypoints/api.ts`、`tests/cloud/saas-scaffold.test.ts` | 平台级渠道密钥管理收敛：启用 `SAAS_ADMIN_ENABLED` 时 `PUT/DELETE /motion-api/models/providers/:provider` 必须为平台管理员（`AdminService.isPlatformAdmin`），未启用时保留上游 owner 校验以兼容旧行为；新增平台渠道 `DELETE` 路由；补充 scaffold 新默认 env 断言 | S6 OPS-1/渠道安全 | 待合并（feat/ingest） | - | 防止任意租户 owner 改写平台渠道密钥 |
| 98 | `src/billing/ledger.ts`、`tests/cloud/saas-reference-ingest.test.ts` | 修复真实 PG 结算 bug：`provider_cost_minor` 为按 token 折算的小数现金（如 mock LLM 8+6 tokens 成本 0.013 minor），原先直接累加到 bigint 列 `billing_accounts.spend_used_minor` 导致 `invalid input syntax for type bigint`、结算事务回滚并遗留冻结；改为 `Math.ceil` 保守取整后累计并保持整数不变量，测试增加 `spendUsedMinor` 整数断言 | S6 运行时缺陷修复 | 待合并（feat/ingest） | - | 真实远端 PG 上 Agent 运行结算成功：冻结释放、余额 999.974 积分、spend=1 minor |
| 99 | `studio/src/saas/SaasScaffoldPage.tsx`、`studio/src/saas/saasConsole.css`（新增）、`studio/src/i18n/saas-ui.json` | 重做 `/saas` 自托管 SaaS 控制台页面：移除遗留适配层占位文案与窄列 `.om-empty` 布局，改为全宽响应式控制台（工作区/套餐/可用积分概览 + 返回 Studio 链接）、托管智能体与通知双栏 + 管理后台通栏；统一表单字段为标签/输入垂直布局，新增 5 条文案 ×10 语言 | SaaS 控制台 UI 修复 | 待合并（feat/ingest） | - | Headless Chrome 截图验证新布局；check/typecheck:studio/build:studio 通过 |

## S1 grep 允许项（`open-design.ai|releases.open-design|r.open-design`，范围 `src shared gateway studio scripts`）

除测试文件（`*.test.*`、`tests/**`）与 i18n 文案 JSON 外，仅剩以下允许项：

- `src/services/opendesign-adapter.ts`：legacy 适配器，仅 `MODEL_GATEWAY_MODE=opendesign` + `OPENDESIGN_LEGACY_ENABLED=true` 时加载。
- `shared/desktop-builtin-rules.ts`：桌面壳安全边界（本期 SaaS 非目标），保持上游桌面规则。
- `shared/repository-media.ts`（环境变量默认值）：历史 CDN 只读兼容，`LEGACY_MEDIA_ORIGINS` / `LEGACY_CMS_ORIGINS` 可覆盖；模板内容全量迁移到自有 S3 后删除。
- 内容数据：`shared/black-friday-references.json`、`studio/src/motion/game/gamePreviewUrls.json`（促销开关关闭/游戏目录内容数据）。

新增、删除行时保持表格结构；`上游 base` 填该补丁最初基于的上游 commit，便于 `git range-diff` 追踪补丁是否失效。

## 禁用而不是删除（优先策略）

以下项优先用开关/配置禁用，不要直接删上游文件：

- `src/auth/amr-identity.ts`、`desktop-handoff.ts` → `AMR_ENABLED=false` 时不装配。
- `src/services/opendesign-adapter.ts` → `MODEL_GATEWAY_MODE` 不含 `opendesign` 时不加载。
- Studio `black-friday*`、`Magi2LaunchModal*`、`googleOneTap*` → feature flag 关闭渲染，不删组件。

## 迁移编号策略

- 上游迁移：`src/db/migrations/`（编号 0000…）。
- SaaS 迁移：`src/db/migrations-saas/`（独立 `meta/_journal.json`），由 `runMigrations({ migrationsFolder })` 第二遍执行。
- 严禁把 SaaS 迁移塞进上游迁移目录，避免编号/快照冲突。

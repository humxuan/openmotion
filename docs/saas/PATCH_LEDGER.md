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

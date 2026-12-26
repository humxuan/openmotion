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

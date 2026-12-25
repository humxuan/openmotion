# OpenMotion 自托管 SaaS 改造蓝图

> 去 OpenDesign 云依赖 · 自建渠道网关（火山引擎等）· 微信/支付宝支付 · 托管 Agent · 国内 SaaS 合规
>
> 适用仓库：`D:\php\openmotion`（origin: `humxuan/openmotion`，基线 `f73f80b6`，2026-12-24）
> 文档日期：2026-12-25
> 修订：2026-12-25 补齐数据模型/契约、账号通知、成本熔断、国内合规与运维落地缺口（见各节标注）
> 读者：后端 / 前端 / 运维 / 产品
> 用法：第 9 节是施工顺序，第 8 节是文件级改动清单，第 5–7 节是契约，直接照此拆任务。

---

## 目录

0. 决策摘要
1. 目标、范围与约束
2. 目标架构
3. 外部依赖 → 自建替换映射
4. 详细设计
   - 4.1 身份、租户与权限
   - 4.2 模型渠道网关（火山引擎等）
   - 4.3 托管 Agent 运行时
   - 4.4 计费、额度与权益
   - 4.5 支付：微信支付 + 支付宝
   - 4.6 存储、渲染、队列与部署
   - 4.7 品牌、内容、外链与遥测
   - 4.8 账号、邀请与邮件通知
   - 4.9 成本控制、配额与熔断
5. 数据模型（新增表）
6. API 设计
7. 配置项
8. 代码改动清单（新增 / 修改 / 删除）
9. 分阶段施工计划
10. 测试与验收
11. 安全、合规与运营准备
12. 风险与待决策项
13. 上游同步与 fork 演进策略
附录 A 渠道接口速查（火山引擎为主）
附录 B 状态机与错误码
附录 C 现有代码索引
附录 D 默认模型预设
附录 E Drizzle schema 骨架（0006~0008）

---

## 0. 决策摘要

1. **底座**：保留 OpenMotion 现有容器架构（api / worker-media / worker-render / catalog-sync）、PostgreSQL、Redis/BullMQ、S3 兼容存储；新增 **agent worker**（托管 Agent）与 **billing 模块**。
2. **鉴权**：只保留自建/自托管 OIDC（`AUTH_MODE=oidc`），删除 `amr-identity`、`desktop-handoff` 的 AMR 分支与所有 `OPENDESIGN_*` 依赖。
3. **模型渠道**：新增 `src/providers/` 与 `OwnModelGateway`（实现现有 `PlatformModelGateway` 接口），首批接入 **火山引擎方舟 Ark**（LLM / 图像 / 视频）、DeepSeek、阿里云百炼、MiniMax、Kling、OpenAI 兼容自定义、自托管（vLLM/Ollama/Whisper）；模型由服务端统一路由，租户可 BYOK 也可用平台额度。
4. **计费**：自建双账本 —— **积分/额度账本（credit_ledger + credit_lots）** 与 **现金订单（payment_orders）**；所有计量在网关/worker 服务端完成；先冻结后结算，失败必退。
5. **支付**：自建支付抽象层，首期接 **微信支付 APIv3**（Native/JSAPI/H5）与 **支付宝**（电脑网站/手机网站/扫码）；回调必须验签、幂等、金额校验；**自动续费（委托代扣/周期扣款）放二期**，MVP 采用到期提醒 + 手动续费。
6. **托管 Agent**：不复用 OpenMotion 的“外部 Agent + MCP”作为 SaaS 主线；新增 `agent` worker 走“自己的 LLM 网关 + 现有 MCP 工具集 + 现有 Skills”，对外暴露 `POST /motion-api/agent/runs`（SSE 流式）。
7. **内容去耦**：模板目录、素材 CDN、图片/字体、官网外链、升级检查全部改为自有域名或环境变量；移除 `releases.open-design.ai`、`r.open-design.ai`、`open-design.ai` 的代码引用。
8. **升级策略**：自研代码进新目录（`src/billing`、`src/providers`、`src/agent` 等），只允许极少数上游文件做“锚点补丁”（见第 8 节 Patch Ledger），每个补丁保持最小 diff，便于跟上游 rebase。
9. **先决条件**：企业主体 + 营业执照 + 对公账户；微信支付商户号、支付宝商户号；ICP 备案/域名/HTTPS；支付与内容合规（生成式内容审核、日志留存）见第 11 节。
10. **默认币种与最小单位**：金额用整数分（`amount_minor`，CNY cents），积分用整数点，**禁止浮点记账**。

---

## 1. 目标、范围与约束

### 1.1 目标

- 用户无需安装任何本地 CLI，即可在浏览器完成“参考视频 → 分镜/素材 → 可编辑工程 → Studio 微调 → MP4 导出”的完整复刻。
- 所有对外服务（模型、模板、素材、账号、账单）都指向自有域名/自建服务，断网可达（内网部署），启动不依赖 `open-design.ai`。
- 支持多租户（workspace）、团队角色、订阅套餐、积分/额度、支付、退款、对账、审计。
- 后续可平滑同步上游 OpenMotion 版本。

### 1.2 非目标（本期不做）

- 自研视频理解/图像生成模型训练；接入自托管或三方模型即可。
- 多区域部署与数据驻留（预留架构位，不实现）。
- 桌面端分发与自动更新（SaaS 仅保留容器部署；桌面端如坚持，按原机制接自有更新源）。
- 电子发票自动开具（先做“申请—人工/第三方开票—回填发票号”的流程）。
- 支付机构/二清能力（不得做资金分账归集，见 4.5.8）。

### 1.3 约束

- 代码 Apache-2.0，可商用改造，但 **OpenDesign / OpenMotion 商标、Logo 与内容素材许可不随代码授权**，需替换与逐项审计。
- 上游保持活跃（本仓库 `package.json` 版本 0.0.1，基线 commit `f73f80b6`）；任何对上游文件的修改要小。
- 节点/后端为 TypeScript，运行时 Node ≥ 22.18（生产镜像锁 26.11.1）。

---

## 2. 目标架构

```
                    浏览器（Studio / 官网 / 用户中心）
                               │ HTTPS
                       ┌───────▼────────┐
                       │  Ingress / WAF  │  ── 限流、防刷、TLS
                       └───────┬────────┘
                               │
        ┌──────────────────────▼───────────────────────┐
        │                OpenMotion API（无状态）        │
        │  auth(OIDC) / workspace / projects / models   │
        │  billing / payments(notify) / agent runs      │
        └───┬──────────┬───────────┬───────────┬───────┘
            │          │           │           │
   ┌────────▼──┐ ┌─────▼─────┐ ┌───▼──────┐ ┌──▼──────────────┐
   │ PostgreSQL│ │  Redis    │ │  S3/MinIO │ │ 自建 OIDC IdP   │
   │ +账本/订单 │ │ +BullMQ   │ │ +CDN      │ │ (Keycloak)      │
   └───────────┘ └─────┬─────┘ └───────────┘ └─────────────────┘
                       │
     ┌─────────────────┼──────────────────┬─────────────────┐
     │                 │                  │                 │
┌────▼────┐      ┌─────▼─────┐     ┌──────▼──────┐   ┌──────▼──────┐
│ worker- │      │ worker-   │     │ agent       │   │ catalog-sync│
│ media   │      │ render    │     │ worker(新)  │   │ (自有模板)   │
│ 媒体生成 │      │ Chromium  │     │ LLM+工具循环 │   └─────────────┘
└────┬────┘      │ +FFmpeg   │     └──────┬──────┘
     │           └───────────┘            │
     └──────────────┬────────────────────┘
                    │ 统一出站（仅允许白名单域名）
        ┌───────────▼────────────────────────────────────┐
        │ src/providers（渠道适配层）                      │
        │ Volcengine Ark / DeepSeek / Aliyun Bailian /     │
        │ MiniMax / Kling / OpenAI-compatible / Self-hosted│
        └──────────────────────────────────────────────────┘
                    │
        模型渠道（火山引擎、阿里云等） / 自托管推理（可选）

支付出站：微信支付 APIv3、支付宝 OpenAPI（仅 payments 模块调用）
```

分层原则：

- **渠道层 `src/providers/`**：只负责“讲各供应商的协议”，不含业务与计费。
- **网关层 `OwnModelGateway`**：路由、模型目录、幂等、任务状态、限流、计费钩子。
- **业务层**：agent / projects / exports，不直接认识任何模型供应商。
- **计费层 `src/billing/`**：唯一的扣费入口；任何生成/渲染必须先拿到 `hold`。

---

## 3. 外部依赖 → 自建替换映射

| 现状外部依赖 | 现有落点 | 替换目标 |
|---|---|---|
| OpenDesign 平台模型/媒体/ASR/账单 | `src/services/opendesign-adapter.ts`、`src/services/model-gateway.ts` `createPlatformModelGateway`、`src/entrypoints/api.ts`、`src/entrypoints/worker.ts` | `src/providers/*` + `src/services/own-model-gateway.ts`（`MODEL_GATEWAY_MODE=own`） |
| 云模式只允许 `opendesign` 供应商 | `src/routes/models.ts` 的 `/providers/:provider/reference` 分支与 `src/entrypoints/api.ts` 固定 provider | 自有 provider 白名单，从 DB + 配置读取 |
| AMR/OpenDesign 身份、One-Tap、桌面交接套餐 | `src/auth/amr-identity.ts`、`src/auth/desktop-handoff.ts`、`src/auth/routes.ts`（one-tap/upgrade-handoff）、`src/routes/account.ts` | 自建 OIDC；套餐来自本地 `subscriptions`；删除 AMR 分支 |
| 云账单/控制台/定价外链 | `src/services/opendesign-adapter.ts` 的 billing snapshot/summary、`shared/opendesign-urls.ts`、`shared/integration.ts`、Studio account/upgrade 组件 | 本地 `/motion-api/billing/*` 与自有用户中心 |
| 模板目录/素材 CDN | `shared/hosted-template-catalog.ts`、`shared/repository-media.ts`、`scripts/sync-catalog-cas.ts`、`scripts/template-library.ts` | 自有对象存储 + CDN；`CATALOG_*`、`MEDIA_PUBLIC_ORIGIN` 配置 |
| 云归因/遥测/PostHog | `src/cloud-tracking.ts`、`OPENMOTION_TRACERT_*`、`OPENMOTION_POSTHOG_*` | 关闭或指向自建采集；`trackingEnabled` 默认 false |
| 源更新检查 | `scripts/check-source-update.mjs`（`predev` 调 GitHub API） | 删除/替换为内部版本检查 |
| 三方媒体供应商直连（本地 BYOK） | `shared/provider-registry.ts`（atlascloud/fal/wavespeed）、`gateway/*`、Studio `ModelSettings.tsx`/`ModelHub.tsx` | 保留为渠道选项，但密钥统一存服务端 DB 加密字段，或仅保留平台渠道 |
| 本机 Codex 生图 / 本地 Agent | `gateway/agents.ts`、`shared/cloud-features.ts` (`localAgents:false`) | SaaS 模式关闭；保留 `MODEL_GATEWAY_MODE=mock` 供本地开发 |

---

## 4. 详细设计

### 4.1 身份、租户与权限

**复用现有**：`users / workspaces / workspace_members / auth_sessions / personal_access_tokens / oauth_clients / oauth_tokens`（`src/db/schema/auth.ts`）、`AUTH_MODE=oidc` 流程（`src/auth/oidc.ts`、`src/auth/routes.ts`）、角色 `owner / admin / editor / viewer`（`src/contracts/auth.ts`）、PAT scope 与 `/mcp` OAuth 2.1。

**改造点**：

- 部署自建 IdP（推荐 Keycloak / Authentik）。首次登录自动建 `users` 与个人 `workspaces`（`owner`）；`workspaces.externalWorkspaceId` 只用于历史数据，不再依赖。
- 新增数据库表：`invitations`、`audit_logs`；新增路由：
  - `GET/POST /motion-api/workspace/members`、`PATCH/DELETE /motion-api/workspace/members/:userId`、`POST /motion-api/workspace/invitations`、`POST /motion-api/invitations/accept`。
- 所有写路由继续走 `requireAuth(scope, minRole)` 的既有模式（参考 `src/routes/sessions.ts`）；新增 `requireAdmin` 中间件。
- 删除 `src/auth/amr-identity.ts` 与 `desktop-handoff.ts` 的 `AMR_*` 读取；`account.ts` 的 `authorize`/`consoleUrl` 改为自有。
- 桌面端（若保留）不再带 `planTier` 交接，套餐以 db `subscriptions` 为准。

**租户边界要求**：所有业务表已带 `workspace_id`（`projects / jobs / assets / project_versions / sessions ...`），新增表也必须带；查询必须强制带 `workspaceId`，禁止仅按 `id` 查。

### 4.2 模型渠道网关（火山引擎等）

#### 4.2.1 两层接口

保留媒体侧现有接口（`src/services/model-gateway.ts` 的 `PlatformModelGateway`：`listMediaModels / uploadReference / submitTask / pollTask / downloadOutput / transcribeAudio / getBillingSummary`），新增 LLM 侧接口：

```ts
// src/providers/types.ts
export type ProviderId = 'volcengine' | 'deepseek' | 'aliyun' | 'minimax' | 'kling'
  | 'openai-compatible' | 'self-hosted';

export interface ProviderConfig {
  id: ProviderId;
  label: string;
  baseUrl: string;             // 可配置，默认官方地址
  apiKey: string;              // 平台密钥（env 或加密存储）；租户 BYOK 各自独立
  extra?: Record<string, unknown>;
}

export interface LlmProvider {
  chat(input: {
    model: string;
    messages: ChatMessage[];   // system/user/assistant/tool
    tools?: ToolSpec[];        // OpenAI function calling 形状
    toolChoice?: 'auto' | 'none' | { name: string };
    temperature?: number;
    maxTokens?: number;
    stream?: boolean;
    signal?: AbortSignal;
  }): AsyncIterable<LlmChunk>; // text-delta / reasoning-delta / tool-call-delta / usage / finish
  embed?(input: { model: string; texts: string[] }): Promise<number[][]>;
}

export interface MediaProviderAdapter {
  id: ProviderId;
  capabilities: { image?: boolean; video?: boolean; speech?: boolean; asr?: boolean };
  listModels?(): Promise<Model[]>;          // 归一化为 shared/gateway.ts 的 Model
  submit(input: GatewaySubmitInput, ctx: ProviderRuntimeCtx): Promise<{ remoteTaskId: string }>;
  poll(input: { modality: Modality; remoteTaskId: string }, ctx: ProviderRuntimeCtx): Promise<GatewayTaskPollResult>;
  cancel?(input: { modality: Modality; remoteTaskId: string }, ctx: ProviderRuntimeCtx): Promise<void>;
  download?(output: GatewayTaskOutput, ctx: ProviderRuntimeCtx): Promise<ReadableStream<Uint8Array>>;
  transcribe?(audio: Buffer | string, opts: { model?: string; language?: string }): Promise<TranscriptSegment[]>;
  synthesize?(input: { text: string; voice?: string; model?: string; format?: string }): Promise<{ bytes: Buffer; mimeType: string; durationMs?: number }>;
}
```

`OwnModelGateway`（`src/services/own-model-gateway.ts`）实现 `PlatformModelGateway`，内部：

- 从 `provider_credentials`（加密）与 `process.env` 组装 provider 实例；
- 用 `model_routes`（DB）或 `pricing_catalog` 决定某模型由哪个渠道执行；
- 每次 `submit` 前调用 `billing.assertAndHold()`，任务终态调用 `settle/release`；
- 将任务持久化到现有 `jobs` 表（复用 `jobs` 的 `idempotencyKey / requestHash / remoteId / remoteTerminal / state`），不新建媒体任务表。

#### 4.2.2 首批渠道与能力

| 渠道 | LLM(文本/视觉) | 图像 | 视频 | 语音/TTS | ASR | 备注 |
|---|---|---|---|---|---|---|
| 火山引擎方舟 Ark | ✅ `doubao-*`、`doubao-vision-*`（OpenAI 兼容 `/chat/completions`） | ✅ Seedream（`/images/generations`） | ✅ Seedance（`/contents/generations/tasks` 异步任务） | 视官方音频接口（可另走火山语音或自建） | 火山语音 / 自建 Whisper | 首选默认渠道 |
| 阿里云百炼 DashScope | ✅ 通义千问（OpenAI 兼容） | ✅ 通义万相 | ✅ Wan 系列 | ✅ CosyVoice 等 | ✅ Paraformer | 第二默认渠道/降级 |
| DeepSeek | ✅ OpenAI 兼容 | — | — | — | — | 文本主力备选 |
| MiniMax | ✅ OpenAI 兼容 | 可选 | ✅ 海螺 | ✅ TTS | — | 语音/视频补充 |
| Kling（可灵） | — | — | ✅ | — | — | 视频补充（JWT 鉴权） |
| OpenAI 兼容自定义 | ✅ | 视网关 | 视网关 | 视网关 | — | 兼容自建网关/中转 |
| 自托管（vLLM/Ollama） | ✅ | ComfyUI | — | CosyVoice | faster-whisper/FunASR | 完全内部化选项 |
| Mock | ✅ | ✅ | ✅ | ✅ | ✅ | 开发/离线测试 |

> 具体 HTTP 端点与参数见附录 A；所有 baseUrl、路径、模型 ID 做配置化，不写死。

#### 4.2.3 模型目录与路由

- 新增 `model_catalog` 表（或内存缓存 + DB 缓存）字段：`provider_id`, `model_id`, `display_name`, `modalities[]`, `capabilities`（视觉/编辑/首帧/参考图上限/时长/分辨率/工具调用），`enabled`, `is_default`, `input_price`, `output_price`, `unit`。
- 路由顺序：请求显式模型 → workspace 默认模型 → 平台默认 → 首个可用；**已配置的模型失败不自动换付费渠道**（沿用 OpenMotion 的“无自动切换”）以保成本可控；可配“降级白名单”用于平台兜底。
- 模型发现优先静态种子（可靠、可审计），供应商目录接口只作补充刷新。
- 所有 provider 出站统一走 `publicProviderFetch` 类 SSRF 防护（若渠道为内网自托管地址，用白名单 `PROVIDER_ALLOWED_HOSTS` 放行）。

#### 4.2.4 密钥管理

- 平台密钥：环境变量或 `provider_credentials` 表（`workspace_id IS NULL` 表示平台配置，加密存储）。
- 租户 BYOK：`provider_credentials` 表按 `workspace_id` 隔离；密文用 AES-256-GCM（`PROVIDER_ENCRYPTION_KEY`，32 字节 base64，支持轮换版本号）；接口只返回尾号（如 `sk-...a1b2`）与状态，不返回明文。
- 禁止把 key 写入日志、错误消息、MCP 工具返回（沿现有脱敏思路）；MCP 工具不暴露任何密钥端点。

#### 4.2.5 幂等、任务与错误

- `submitTask` 必须带 `workspaceId + idempotencyKey + requestHash`；重复请求返回同一 job，不重复调用渠道。
- 上游返回“结果未知”（超时/断线）→ 记 `outcomeUnknown`，不自动重提；保留人工/定时 `poll` 直到终态。
- 错误码沿用现有 `GATEWAY_ERROR_MESSAGES` 结构但去掉 OpenDesign 文案；补充：`provider_unauthorized`、`provider_rate_limited`、`provider_quota_exhausted`、`content_policy_rejected`、`provider_timeout`、`insufficient_credits`。
- 限流：按 `workspace + provider + modality` 令牌桶；并发上限按套餐 `entitlements`。

#### 4.2.6 落地替换点

- `src/services/model-gateway.ts`：`PlatformModelGateway.providerId` 类型扩展为 `'own' | 'opendesign' | 'mock'`；`createPlatformModelGateway` 新增 `own` 分支；`buildGatewayStatus` 移除 OpenDesign 的套餐文案。
- `src/entrypoints/api.ts` 与 `src/entrypoints/worker.ts`：装配 `OwnModelGateway`。
- `src/routes/models.ts`：删除“云模式只能 opendesign”的分支；`/providers/:provider/reference` 从自有注册表生成。
- `shared/provider-registry.ts`：新增 `volcengine` / `aliyun` / `minimax` / `kling` / `deepseek` 等 media/LLM 定义（统一 `integration` 分类）。
- Studio：`ModelSettings.tsx` / `ModelHub.tsx` / `ModelCatalog.tsx` 从“OpenDesign 账号模型”切到自有渠道与 BYOK 配置。

### 4.3 托管 Agent 运行时

#### 4.3.1 定位

OpenMotion 不自带对话 Agent（现有 `/motion-api/sessions` 只管会话与工程数据，推理在外部 MCP 客户端）。SaaS 需要自带推理入口。

#### 4.3.2 组成

- `src/entrypoints/agent-worker.ts` + `src/workers/agent-runner.ts`：BullMQ 队列 `agent-run`；`WORKER_ROLE=agent`。
- `src/agent/`：
  - `runner.ts`：一次 run 的状态机（取单 → 组装上下文 → LLM 调用 → 工具执行 → 循环 → 结束）。
  - `llm.ts`：调 `OwnModelGateway` 的 LLM 接口，流式消费、累计 usage。
  - `tools.ts`：把现有 MCP 工具（`shared/phase1-tools.ts`、`src/mcp/tool-dispatcher.ts`）适配为 LLM 的 function-calling tools；内部用“服务身份”调用 `ToolDispatcher`，并把 scope 限定到当前 `workspaceId + projectId`。
  - `skills.ts`：按场景装配系统提示，加载 `skills/openmotion-recreate/SKILL.md`、`openmotion-production`、`openmotion-media` 等（服务端读仓库内的 skill 文件，不使用外部下载）。
  - `stream.ts`：把 run 事件写到 Redis Stream，供 SSE 订阅。
  - `routes.ts`：`POST /motion-api/agent/runs`、`GET /motion-api/agent/runs/:id`、`GET /motion-api/agent/runs/:id/stream`、`POST /motion-api/agent/runs/:id/cancel`。
- 表：`agent_runs`（id, workspace_id, project_id, user_id, status, model, prompt, error, step_count, credits_held, credits_settled, created_at, started_at, finished_at）、`agent_run_steps`（可省略，事件存 Redis/对象存储 7 天）。

#### 4.3.3 Run 流程（复刻场景）

1. 校验权限与额度 → `billing.hold(workspaceId, 预估上限)`。
2. 建/选 project；加载会话历史（现有 `sessions / session_messages`）。
3. 读取原始视频：用户上传到 S3 或粘贴链接（链接下载走自建 ingest 服务，不在 Worker 直连用户 URL，防 SSRF/版权风险）。
4. ASR（自建/渠道）转字幕与时间码；抽帧（渲染 worker 或独立媒体 worker）。
5. LLM（视觉模型）拆镜头，生成 `Motion.md` 结构说明。
6. 调工程工具创建/写入工程文件（HTML/GSAP/JSON 时间轴），缺素材时调媒体工具（Seedream/Seedance/TTS）。
7. 提交导出（现有 `render-export` 队列）并等待；不合适则循环修正（受 `AGENT_MAX_STEPS` 限制）。
8. 结算积分（按实际 usage），结束；事件流通知前端。

#### 4.3.4 约束与防滥用

- 每次 run：`AGENT_MAX_STEPS`（默认 30）、`AGENT_MAX_WALL_MS`（默认 15 分钟）、单步 `AGENT_STEP_TIMEOUT_MS`、输出 token 上限。
- 工具执行超时与次数上限；写工程文件必须带 `revision` 预检（复用工程工具现有乐观并发）。
- 用户输入与参考内容视为不可信数据，工具参数不得把用户文本当系统指令；对模型输出做工具白名单校验。
- 取消：用户取消先中止 LLM 流，再释放 hold、置 run `cancelled`，保留已生成文件。
- 生成内容审核：文本走渠道内容安全或本地敏感词/审核接口；图片/视频可在下载后调用审核服务（异步审核，命中则标记并禁止导出/分享）。

#### 4.3.5 服务间身份与事件留存

- agent worker / worker-media 调用 api 内部能力时使用 `SERVICE_TOKEN`（JWT，含 `role=service`、`workspaceId`、`exp`），api 侧 `requireService` 中间件校验；令牌不暴露给浏览器，按服务轮换。
- `ToolDispatcher` 以“服务身份 + 受限 `workspaceId/projectId`”执行，工具内部再二次校验租户边界；Agent 输出不得越权到其他 workspace。
- `agent_run_steps` 建议保留关键步骤（step_index、类型、tool、入参摘要、结果摘要、tokens、耗时），供回看与审计；原始流事件按内容体量存对象存储、保留 7 天，`agent_runs` 汇总永久保留。

### 4.4 计费、额度与权益

#### 4.4.1 概念模型

- **套餐（plan）**：月付/年付，定义包含席位数、每周期赠送积分、功能开关（如导出分辨率上限、并发上限、可用模型集合）。
- **订阅（subscription）**：workspace 当前套餐与周期；支持 `trialing / active / past_due / canceled / expired`。
- **积分（credits）**：平台内唯一消耗单位；现金购买、套餐赠送、活动赠送都是积分批次（lot），可设置过期时间。用户也可以选择 **BYOK**（自带渠道 key）不消耗平台积分，仅消耗平台基础功能（可选收席位费）。
- **现金订单（payment_order）**：支付一笔钱，对应“订阅订单 / 积分包订单 / 席位补差订单”。支付成功 → 履约（开订阅/发积分）**恰好一次**。
- **用量事件（usage_event）**：每次模型/媒体/渲染调用产生一条或多条，带数量与单价。
- **冻结（hold）**：调用前按上限冻结，结束后按实际结算并释放差额。

#### 4.4.2 定价与计量规则

- `pricing_catalog` 表：`item_type`（`llm_input_token / llm_output_token / image / video_second / audio_second / tts_char / asr_second / render_second / render_export`）、`provider_id`、`model_id`、`unit`、`credits_per_unit`（整数微点或“每千 token 积分”统一换算）、`cost_cny_micros_per_unit`（成本，用于毛利报表）、`enabled`。
- 统一换算：内部以 **微积分**（1 积分 = 1,000,000 微积分）或直接用整数积分并按最小单位定价；建议 DB 存 `BIGINT` 微积分，展示时换算。
- **先用后结 + 预估冻结**：冻结额 = 预估上限（如 `max_tokens` 按最贵费率 + 媒体单次预估）；结算额 ≤ 冻结额，差额释放；若实际 > 冻结，且账户有余额则补扣，否则记欠费并不允许继续调用（不追缴已发生成本之外的）。
- LLM 计量：流式最后一帧 usage（若无 usage，按本地 tokenizer 估算并记录 `estimated=true`）。
- 媒体计量：提交前预估（数量 × 单次），成功后按实际（视频秒数/图片张数/TTS 字符）结算。
- 渲染计量：按 `render_second` 与固定导出次数计费；渲染失败不计费（释放）。
- 步骤：`hold → submit → poll → settle | release`；所有写账均带 `idempotency_key`，重复回调不重复扣。
- 套餐月度赠送积分：`subscriptions` 周期开始发放 `credit_lot(source='plan_grant', expires_at=周期结束或滚存 1 期)`；到期未用按策略过期（`expire` 类型流水）。

#### 4.4.3 账本不变量

1. 任一 `workspace` 的 `credit_ledger` 合计（含 `credit_lots.remaining`）不得为负（例外：`allow_negative` 的欠费标记，仅展示用）。
2. 每笔流水有唯一 `idempotency_key`；`balance_after` 按账户串行更新（事务内 `SELECT ... FOR UPDATE` 或对 `billing_accounts` 行加锁）。
3. 已支付订单的履约与积分发放、订阅激活在**同一事务**完成；回调只触发一次 `fulfill(orderId)`。
4. 退款按剩余未使用部分/人工审批策略；退款成功后生成负向流水（或回收对应批次），订阅退款同步降级/取消。

#### 4.4.4 权益（entitlements）校验点

- 模型可用集合：`plans.features.allowed_models`（套餐）或 `model_catalog.min_plan`（模型侧门槛）。
- 并发/频率：网关/队列入口 `assertEntitlement`。
- 上限：视频时长、导出分辨率（Studio 已有分辨率 gate 逻辑，改造为本地权益接口而非云端文案）。
- 用尽提示：后端返回 `insufficient_credits` / `plan_limit_exceeded`，Studio 弹窗走本地（改造 `EntitlementModalHost`、`entitlementModalBus`、`accountOffer.ts` 数据来源）。
- 服务端**必须**校验，Studio 仅做展示。

#### 4.4.5 欠费与回收

- 支付失败/续费过期：宽限期（默认 7 天，可配）保留只读与下载，禁止新生成与导出；宽限结束降级 Free。
- 负余额或异常用量：管理员可冻结 workspace（`workspaces.status` 新增字段），所有生成入口拒绝并提示。

#### 4.4.6 试用、席位与按比例折算（proration）

- **试用**：`plans.trial_days > 0` 时首次订阅可进入 `trialing` 并发放 `trial_credits`；试用期不计订阅费，到期转 `active`（需支付续费订单）或降级 Free。
- **席位**：以 `plans.seat_price_cny_minor` 计价，`subscriptions.seats ≥ plans.included_seats`；增减席位生成 `payment_orders(purpose='seats')` 补差/退差订单，明细落 `payment_order_items`。
- **升级（同周期）立即生效**：补差 = `round(剩余天数 / 周期天数 × (新周期价 − 旧周期价))`，按分向下取整。
- **降级**默认期末生效（`cancel_at_period_end=true`），当期不退款；立即降级需人工审批并按 4.5.5 退款策略处理。
- **续费**：新周期 `payment_order(subscription)` 支付成功 → 延长 `current_period_end` + 发放周期赠分（幂等）。
- 周期时区统一 `Asia/Shanghai`；账单日、渠道对账单日期均按北京时间计算。

### 4.5 支付：微信支付 + 支付宝

#### 4.5.1 统一支付抽象

```ts
// src/billing/payments/types.ts
export interface PaymentProvider {
  id: 'wechat' | 'alipay';
  createPayment(input: {
    orderId: string;           // 内部订单号，同时作 out_trade_no
    amountMinor: number;       // 分
    subject: string;           // 商品描述（微信限制长度）
    scene: 'native' | 'jsapi' | 'h5' | 'page' | 'wap';
    clientMeta?: { openId?: string; buyerId?: string; clientIp?: string; returnUrl?: string };
    expiresAt: Date;
  }): Promise<{ mode: 'qr' | 'redirect' | 'jsapi_params'; qrCode?: string; redirectUrl?: string; jsapiParams?: Record<string, string> }>;
  query(outTradeNo: string): Promise<{ status: 'pending' | 'paid' | 'closed' | 'refunded'; providerTradeNo?: string; paidAmountMinor?: number; paidAt?: Date }>;
  close(outTradeNo: string): Promise<void>;
  refund(input: { outTradeNo: string; outRefundNo: string; amountMinor: number; totalMinor: number; reason: string }): Promise<{ status: 'processing' | 'success' | 'failed'; providerRefundId?: string }>;
  verifyNotify(raw: { headers: Record<string, string>; body: string }): Promise<PaymentNotifyEvent>;
  ackNotify(ok: boolean): { status: number; body: string; contentType: string };
}

export type PaymentNotifyEvent =
  | { type: 'payment.succeeded'; provider: 'wechat' | 'alipay'; outTradeNo: string; providerTradeNo: string; amountMinor: number; paidAt: Date; raw: unknown }
  | { type: 'payment.closed' | 'refund.succeeded' | 'refund.failed' | 'unknown'; provider: 'wechat' | 'alipay'; outTradeNo?: string; outRefundNo?: string; raw: unknown };
```

- `out_trade_no` 统一格式：`OM` + `yyyyMMddHHmmss` + 8 位随机 → 截断 ≤ 32 位（微信限制 32 字符、支付宝 64 字符，取 32 兼容两者）。
- 金额一律从 DB 取 `payment_orders.amount_minor`，**不信任前端金额**。

#### 4.5.2 微信支付 APIv3（直连商户，首期方案）

配置：
`WECHAT_PAY_APP_ID`、`WECHAT_PAY_MCH_ID`、`WECHAT_PAY_MCH_SERIAL_NO`、`WECHAT_PAY_PRIVATE_KEY`（商户 API 私钥 PEM）、`WECHAT_PAY_API_V3_KEY`（回调/敏感字段 AES-256-GCM 密钥）、`WECHAT_PAY_PLATFORM_PUBLIC_KEY`（或平台证书，用于验签）、`WECHAT_PAY_NOTIFY_URL`（必须 HTTPS 公网可达，不能带查询参数）。

接口（v3）：
- JSAPI 下单：`POST /v3/pay/transactions/jsapi` → `prepay_id` → 返回 `appId/timeStamp/nonceStr/package/signType=RSA/paySign` 给前端调起。
- Native 扫码：`POST /v3/pay/transactions/native` → `code_url`，前端生成二维码。
- H5：`POST /v3/pay/transactions/h5`（需 `scene_info`）。
- 查单：`GET /v3/pay/transactions/out-trade-no/{out_trade_no}?mchid=`。
- 关单：`POST /v3/pay/transactions/out-trade-no/{out_trade_no}/close`。
- 退款：`POST /v3/refund/domestic/refunds`；退款结果回调事件 `REFUND.SUCCESS / REFUND.FAIL`；查询 `GET /v3/refund/domestic/refunds/{out_refund_no}`。
- 账单：`GET /v3/bill/tradebill?bill_date=YYYY-MM-DD&bill_type=ALL`（申请后下载 `download_url`，校验摘要）；`GET /v3/bill/fundflowbill`。
- 回调验签：`Wechatpay-Signature / Wechatpay-Timestamp / Wechatpay-Nonce / Wechatpay-Serial` → 用平台公钥/平台证书验签（`timestamp` 与服务器时间偏差 ≤ 5 分钟，防重放）；`event.resource` 用 APIv3 key 做 AES-256-GCM 解密；按 `event.id` 幂等落 `payment_events`；成功返回 HTTP 200 `{"code":"SUCCESS","message":"成功"}`；失败返回 4xx/5xx 让微信重试。
- 证书与密钥轮换：支持双 key/双证书过渡；平台公钥/证书定期拉取或手工配置。

#### 4.5.3 支付宝（公钥/公钥证书模式，推荐证书模式）

配置：
`ALIPAY_APP_ID`、`ALIPAY_GATEWAY_URL`（生产 `https://openapi.alipay.com/gateway.do`）、`ALIPAY_PRIVATE_KEY`（应用私钥）、`ALIPAY_PUBLIC_KEY`（支付宝公钥，或证书模式 `ALIPAY_APP_CERT_* / ALIPAY_ROOT_CERT_*`）、`ALIPAY_NOTIFY_URL`、`ALIPAY_RETURN_URL`。

接口：
- 电脑网站支付 `alipay.trade.page.pay`（返回表单/跳转 URL，`product_code=FAST_INSTANT_TRADE_PAY`）。
- 手机网站支付 `alipay.trade.wap.pay`（`product_code=QUICK_WAP_WAY`）。
- 扫码支付 `alipay.trade.precreate`（返回 `qr_code`）。
- 支付宝内 JSAPI `alipay.trade.create`（需 `buyer_id` 或 `buyer_open_id`）。
- 查单 `alipay.trade.query`；关单 `alipay.trade.close`；退款 `alipay.trade.refund`（部分退款带 `out_request_no`）。
- 对账单：`alipay.data.dataservice.bill.downloadurl.query`（`bill_type=trade`，`bill_date`）→ 下载 ZIP CSV 解析。
- 回调：表单 `POST` 到 `notify_url`；用支付宝公钥/证书按 **RSA2** 验签；校验 `app_id`、`out_trade_no`、`total_amount` 与本地订单一致、`trade_status ∈ {TRADE_SUCCESS, TRADE_FINISHED}`；幂等（按 `notify_id` + 订单状态）；必须返回纯文本 `success`，否则支付宝会重发。拒绝不验签/金额不符/非本应用请求。

#### 4.5.4 订单状态机

```
created ──▶ pending_pay ──支付成功回调/主动查单──▶ paid ──履约成功──▶ fulfilled
                │                                  │
                ├─ 超时/用户取消 ─▶ closed          └─ 履约失败(人工/重试) ─▶ fulfill_failed
                └─ 主动查单发现已支付 ─▶ paid（补履约）
fulfilled ──发起退款──▶ refunding ──▶ refunded(全额/部分)
```

- 创建订单与“待支付”分离：先建 `payment_orders`（`created`），调用渠道下单成功后置 `pending_pay` 并存支付参数（QR/支付串，**不存敏感密钥**）。
- 两重确认：**回调优先 + 定时轮询兜底**（`pending_pay` 超过 30 秒到 2 分钟轮询查单；`paid` 但未履约触发补偿任务）。
- `fulfill(orderId)` 必须幂等：入口先 `SELECT ... FOR UPDATE` 或唯一约束 `payment_events(order_id, event_type)`；履约内容：订阅激活/续期/升降级补差、发放积分批次、写 `credit_ledger`、`audit_logs`。
- 金额一致性：回调 `amount` 与订单 `amount_minor` 不一致 → 记录异常、不履约、告警。
- 超时关单：创建后 15 分钟未支付 → 调渠道关单 → `closed`；已支付但晚到回调到达时仍按状态机接受（若已 closed 则转 paid 并履约，或按业务规则退款——推荐**以渠道实收为准补履约**）。

#### 4.5.5 退款

- 全额/部分退款必须走 `refunds` 表 + 渠道 `refund` 接口；`out_refund_no` 唯一；状态由同步响应 + 异步通知/轮询更新。
- 退款策略（默认）：订阅生效 7 天内且未产生用量可全额；已用积分按消耗扣除；积分包未使用可退。具体规则配置在 `plans.refund_policy`，不写死在代码。
- 退款对账：成功后退回积分或作废对应批次（优先回收“未用购买批次”），并记 `credit_ledger` 负向流水；订阅退款取消/降级订阅。

#### 4.5.6 对账

- 每日定时任务（`src/billing/reconcile.ts`）：
  - 下载前一日微信交易账单、退款账单与支付宝对账单；
  - 与 `payment_orders`（成功/退款）逐笔比对：金额、商户号、订单号、状态、时间；
  - 差异写入 `reconcile_diffs`（新增表）并告警（内部通知/管理后台）；
  - 平台侧无记录但渠道已收款 → 告警并支持人工补单履约；平台有记录但渠道无 → 标记风险订单，禁止履约/结算。
- 幂等回放：对历史 `payment_events` 可重放校验（仅校验，不重复履约）。

#### 4.5.7 订阅与续费

- MVP：到期前 7/3/1 天站内+邮件提醒；到期后进入 `past_due` 宽限（可配置），宽限结束降级。**不做自动扣费**。
- 二期：微信「委托代扣」、支付宝「周期扣款/免密支付」均需单独申请商户资质与签约模板；接入后同一 `PaymentProvider` 增加 `signAgreement` / `chargeRecurring` / `cancelAgreement` 方法，避免现在把架构写死成仅一次性支付。

#### 4.5.8 财税与合规边界（必须遵守）

- 平台是**自营服务收款方**（向用户卖自己的 SaaS 订阅/积分），不是替创作者代收并向其分账；**不做平台资金归集/二清**。若未来做创作者分成，需改走持牌支付机构/银行存管的分账产品，不可用普通商户号自建分账。
- 企业资质：营业执照、对公账户、微信支付商户号与支付宝商户号；App/网站备案、隐私政策、用户协议、自动续费协议（如启用）。
- 所得税/增值税与发票：按主体财务要求处理；MVP 提供“申请开票”流程（用户填抬头税号 → 人工/第三方开票 → 回填发票号与下载地址），电子发票自动化放二期。
- 币种仅 CNY；跨境用户与币种暂不支持。

### 4.6 存储、渲染、队列与部署

- 自托管 PostgreSQL 17、Redis 7、S3（MinIO/RustFS 或云对象存储）；生产推荐 RDS/PG 托管 + Redis 托管 + 对象存储 + CDN，架构不变。
- 继续使用 `deploy/Dockerfile` 多目标（api / worker-media / worker-render / catalog-sync），**新增 `worker-agent` 镜像或复用同镜像切换 `WORKER_ROLE=agent`**。
- K8s：`deploy/k8s` 增加 `worker-agent-deployment.yaml` 与 HPA；渲染 worker 单独节点池（Chromium 吃内存）。
- 对象存储桶与 CDN 使用自有域名；现有 `S3_PUBLIC_ENDPOINT` 与 `PREVIEW_PUBLIC_ORIGIN` 配置保留。
- 备份：PostgreSQL 每日全量 + WAL/PITR（至少 7 天），对象存储跨区/版本化；账本与订单表纳入核心备份。
- 备份目标（建议）：RPO ≤ 24h（核心账本靠 WAL/PITR 可到 ≤ 15min），RTO ≤ 4h；每季度恢复演练并留记录。
- 可观测性：指标（Prometheus）、日志（Loki/ELK）、分布式追踪、错误上报（Sentry）与告警通道（邮件/IM）；关键业务指标面板见第 11 节。
- 升级与停机：滚动发布 + 数据库迁移 expand/contract（先兼容后清理）；agent/render 长任务收到 SIGTERM 时停止拉新任务、等待运行中任务收尾（drain），超时后落 `outcomeUnknown` 并可重提。
- 渲染出站与媒体生成出站分开网络策略：worker-render 禁止访问模型渠道，仅允许 S3 与内部；API 只允许 OIDC/支付/渠道域名白名单。

### 4.7 品牌、内容、外链与遥测

- 全局品牌配置化：站点名、Logo、域名、客服邮箱、ICP 号放到 `SITE_*` 环境变量或 `site_settings` 表；替换 `shared/opendesign-urls.ts`、`shared/integration.ts` 与 Studio 内的硬编码文案/外链。
- `scripts/check-source-update.mjs` 删除或改为自建版本检查；`package.json` 的 `predev` 不再请求 GitHub。
- 模板与素材：`catalog-sync` 从本地 `template-library/` 导入自有 S3；删除 `releases.open-design.ai` / `r.open-design.ai` 的 host 白名单与默认 catalog URL。
- Studio 中所有 OpenDesign 营销/升级/促销组件（`accountOffer.ts`、`EntitlementPromoModal`、`CutoverNotice`、`googleOneTap`、`DesktopUpdatePrompt`、`blackFriday*`、`Magi2LaunchModal`、`webAttribution` 等）：删除或改为自有计费中心入口。
- 遥测：`OPENMOTION_TRACERT_*`、`OPENMOTION_POSTHOG_*` 默认关闭；如需保留分析，接自建 PostHog 或自有采集，保留用户同意开关。

### 4.8 账号、邀请与邮件通知

- **注册/登录闭环由自建 IdP 承担**：邮箱验证、找回密码、账号注销在 Keycloak/Authentik 内完成；应用侧仅在首次登录建档并绑定 `users.subject ↔ IdP sub`，不重复实现密码体系。
- **邀请**：`invitations` 落库后发邮件（链接带一次性 token，`token_hash` 入库，`expires_at` 默认 7 天）；接受邀请须已登录且邮箱匹配，重复使用失效。
- **邮件通道**：统一 `src/notifications/mailer.ts`，模板化主题（邀请、支付成功、续费提醒、额度不足、退款、积分到期），走可配置 SMTP/邮件服务商（`SMTP_*`）；发送走 outbox 表 + 重试队列，与业务事务解耦（不在事务内直接发信）；发件域需配置 SPF/DKIM/DMARC。
- **站内通知中心**：`notifications` 表（workspace_id/user_id/type/payload/read_at），前端铃铛入口；邮件与站内信受 `notification_preferences` 控制（用户可退订非事务性通知）。
- **验证码/机器人防护**：注册、支付下单、敏感高频操作接图形验证码（provider 可配），与限流叠加。

### 4.9 成本控制、配额与熔断

- **供应商成本硬上限**：`billing_accounts.spend_cap_minor`（每 workspace 每周期）+ 平台全局日/月上限（`PROVIDER_DAILY_SPEND_CAP_MINOR` 等）；用量累计到阈值即拒绝新提交并告警，未超不拦。
- **急停开关**：`PROVIDER_KILL_SWITCH=1` 或按 provider / job 类型关闭，立即停止向渠道提交新任务（已提交任务仍收尾），用于账单异常或渠道故障。
- **配额分层**：渠道配额与内部并发上限分离；`model_catalog` + `plans.features.max_concurrency` 双层校验；渠道配额申请/提升列入 P4 运维清单。
- **告警**：成本接近上限、单 run 成本异常、渠道错误率突增 → 邮件/IM 通知，并写 `audit_logs`。

---

## 5. 数据模型（新增表，Drizzle 风格）

> 约定：所有表含 `created_at/updated_at timestamptz`；所有业务表带 `workspace_id uuid references workspaces(id)`；金额用 `bigint` 分/微单位；积分用 `bigint` 微积分或整数积分（全文统一用“积分整数”，DB `bigint`）。

```sql
-- 套餐
CREATE TABLE plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL,               -- free / starter / pro / team
  name text NOT NULL,
  description text,
  price_cny_minor int NOT NULL,            -- 一个计费周期(period)的价格（分）；period=month 时为月价
  yearly_price_cny_minor int,              -- 年付总价（可选覆盖；为空则按折扣策略计算）
  currency text NOT NULL DEFAULT 'CNY',
  period text NOT NULL CHECK (period IN ('month','year')),
  included_seats int NOT NULL DEFAULT 1,
  seat_price_cny_minor int NOT NULL DEFAULT 0,   -- 超出 included_seats 的每席位/周期单价（分），席位补差订单据此计价
  monthly_credits bigint NOT NULL DEFAULT 0,
  trial_days int NOT NULL DEFAULT 0,             -- 试用时长；0=无试用
  trial_credits bigint NOT NULL DEFAULT 0,       -- 试用一次性赠送积分（微积分）
  features jsonb NOT NULL DEFAULT '{}',          -- allowed_models, max_resolution, max_concurrency, export_formats, allowed_tools
  refund_policy jsonb NOT NULL DEFAULT '{}',    -- 结构化退款规则（见 4.5.5），不写死代码
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0
);

-- 积分包（一次性购买；区别于套餐）
CREATE TABLE credit_packs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL,              -- pack_1k / pack_5k ...
  name text NOT NULL,
  credits bigint NOT NULL CHECK (credits > 0),   -- 到账积分（微积分）
  bonus_credits bigint NOT NULL DEFAULT 0,       -- 赠送积分（微积分）
  price_cny_minor int NOT NULL CHECK (price_cny_minor > 0),
  currency text NOT NULL DEFAULT 'CNY',
  valid_days int,                         -- 购买后有效期天数；NULL=永不过期
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 订阅
CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  plan_id uuid NOT NULL REFERENCES plans(id),
  status text NOT NULL CHECK (status IN ('trialing','active','past_due','canceled','expired')),
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('month','year')),
  seats int NOT NULL DEFAULT 1,
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  grace_until timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_subscriptions_active ON subscriptions(workspace_id) WHERE status IN ('trialing','active','past_due');

-- 支付订单
CREATE TABLE payment_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  user_id uuid NOT NULL REFERENCES users(id),
  purpose text NOT NULL CHECK (purpose IN ('subscription','credits','seats','other')),
  provider text NOT NULL CHECK (provider IN ('wechat','alipay')),
  out_trade_no text UNIQUE NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL DEFAULT 'CNY',
  subject text NOT NULL,
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','pending_pay','paid','fulfilled','fulfill_failed','closed','refunding','refunded','partial_refunded')),
  provider_trade_no text,
  pay_scene text,                          -- native/jsapi/h5/page/wap
  pay_payload jsonb,                       -- 二维码/跳转 URL/JSAPI 参数，敏感字段不入库
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  fulfill_ref text,                        -- 摘要引用；权威履约对象见 payment_order_items
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_payment_orders_ws ON payment_orders(workspace_id, created_at DESC);

-- 订单明细（一单可含多履约对象：订阅 + 赠分批次 / 多个积分包 / 席位补差）
CREATE TABLE payment_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES payment_orders(id) ON DELETE CASCADE,
  item_type text NOT NULL CHECK (item_type IN ('subscription','credits','seats')),
  plan_id uuid REFERENCES plans(id),
  pack_id uuid REFERENCES credit_packs(id),
  seats int,
  quantity int NOT NULL DEFAULT 1,
  amount_minor int NOT NULL CHECK (amount_minor >= 0),  -- 该明细金额（分）；各明细合计应等于订单 amount_minor
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_payment_order_items_order ON payment_order_items(order_id);

-- 支付回调/事件去重
CREATE TABLE payment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_event_id text NOT NULL,         -- 微信 event.id / 支付宝 notify_id
  order_id uuid REFERENCES payment_orders(id),
  event_type text NOT NULL,
  payload jsonb NOT NULL,                  -- 脱敏后内容
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_event_id)
);

-- 退款
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES payment_orders(id),
  workspace_id uuid NOT NULL,
  out_refund_no text UNIQUE NOT NULL,
  amount_minor int NOT NULL CHECK (amount_minor > 0),
  reason text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','succeeded','failed')),
  provider_refund_id text,
  initiated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 积分批次（来源、余额、过期）
CREATE TABLE credit_lots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('plan_grant','purchase','bonus','refund_restore','admin_adjust')),
  amount bigint NOT NULL CHECK (amount > 0),      -- 微积分（1 积分=1e6）
  remaining bigint NOT NULL CHECK (remaining >= 0),
  expires_at timestamptz,
  expiry_notified_at timestamptz,                 -- 到期前提醒已发送时间（防重复提醒）
  order_id uuid REFERENCES payment_orders(id),
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_credit_lots_ws_remaining ON credit_lots(workspace_id, remaining, expires_at);
CREATE INDEX idx_credit_lots_expiry ON credit_lots(expires_at) WHERE remaining > 0;

-- 积分流水（credit_ledger）— 唯一真相来源
CREATE TABLE credit_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  lot_id uuid REFERENCES credit_lots(id),
  delta bigint NOT NULL,                  -- 正为入账，负为消耗/过期/回收（微积分）
  balance_after bigint NOT NULL,
  entry_type text NOT NULL CHECK (entry_type IN ('grant','consume','refund','expire','adjust','hold','release','settle')),
  ref_type text,                          -- usage_event / payment_order / refund / subscription / admin
  ref_id uuid,
  idempotency_key text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_credit_ledger_ws_time ON credit_ledger(workspace_id, created_at DESC);

-- 账户余额缓存（行锁锚点）
CREATE TABLE billing_accounts (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),
  balance bigint NOT NULL DEFAULT 0,       -- 可用余额（微积分）
  held bigint NOT NULL DEFAULT 0,          -- 冻结中
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','grace','restricted','closed')),
  spend_cap_minor bigint,                  -- 每周期供应商成本硬上限（分）；NULL=用平台默认
  spend_used_minor bigint NOT NULL DEFAULT 0,  -- 本周期累计成本（分），用于熔断
  spend_period_start timestamptz,          -- 成本周期起点（对账/重置用）
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 用量事件（每个供应商调用/渲染一条或按计量单位聚合）
CREATE TABLE usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  user_id uuid,
  agent_run_id uuid,
  job_id uuid,
  provider text NOT NULL,
  model text,
  modality text NOT NULL,                 -- llm / image / video / audio / asr / tts / render
  metric text NOT NULL,                   -- input_token/output_token/image/video_second/...
  quantity numeric(20,6) NOT NULL,
  unit text NOT NULL,
  unit_price_credits numeric(20,6) NOT NULL DEFAULT 0,  -- 每单位微积分
  amount_credits bigint NOT NULL,         -- 实收微积分
  provider_cost_minor numeric(20,6),      -- 成本（人民币分）
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','settled','released')),
  idempotency_key text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_usage_events_ws_time ON usage_events(workspace_id, created_at DESC);

-- 冻结单（hold）
CREATE TABLE usage_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  ref_type text NOT NULL,                 -- job / agent_run / render
  ref_id uuid NOT NULL,
  amount_credits bigint NOT NULL,
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held','settled','released','expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 模型目录（路由与展示的唯一权威；静态种子可刷新，DB 为准）
CREATE TABLE model_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,                 -- volcengine / aliyun / deepseek / minimax / kling / openai-compatible / self-hosted
  model_id text NOT NULL,                 -- 渠道原生模型 ID 或推理接入点 ep-...
  display_name text NOT NULL,
  modalities text[] NOT NULL DEFAULT '{}',-- llm/image/video/audio/asr/tts
  capabilities jsonb NOT NULL DEFAULT '{}',-- vision/edit/first_frame/max_ref_images/max_duration/resolution/tool_call
  enabled boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  min_plan text,                          -- 最低可用套餐 code；空=全部
  input_price_credits numeric(20,6) NOT NULL DEFAULT 0,   -- 每单位微积分（冗余展示，权威在 pricing_catalog）
  output_price_credits numeric(20,6) NOT NULL DEFAULT 0,
  unit text,
  source text NOT NULL DEFAULT 'seed' CHECK (source IN ('seed','discovered','manual')),
  verified boolean NOT NULL DEFAULT false, -- 是否已在自有账号实测可用
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model_id)
);
CREATE INDEX idx_model_catalog_enabled ON model_catalog(enabled, provider);

-- 渠道定价/定价目录
CREATE TABLE pricing_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  model text NOT NULL,
  metric text NOT NULL,
  unit text NOT NULL,
  unit_price_credits numeric(20,6) NOT NULL, -- 每单位微积分
  provider_cost_minor numeric(20,6),
  enabled boolean NOT NULL DEFAULT true,
  effective_from timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model, metric, effective_from)
);

-- 渠道密钥/配置（服务端加密）
CREATE TABLE provider_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid REFERENCES workspaces(id),   -- NULL = 平台配置
  provider text NOT NULL,
  label text,
  base_url text,
  secret_ciphertext text NOT NULL,               -- AES-256-GCM
  secret_key_version int NOT NULL DEFAULT 1,
  key_hint text,                                 -- 尾号，仅展示
  extra jsonb NOT NULL DEFAULT '{}',             -- 区域、接入点、账号等非敏感信息
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_provider_creds_ws_provider ON provider_credentials(workspace_id, provider);

-- 邀请
CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  email text NOT NULL,
  role text NOT NULL DEFAULT 'editor' CHECK (role IN ('admin','editor','viewer')),
  token_hash text UNIQUE NOT NULL,
  invited_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 审计日志
CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  workspace_id uuid,
  actor_user_id uuid,
  action text NOT NULL,                   -- billing.refund / member.invite / provider.update_key ...
  target_type text,
  target_id text,
  ip inet,
  user_agent text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_logs_ws_time ON audit_logs(workspace_id, created_at DESC);

-- 托管 Agent
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  project_id uuid REFERENCES projects(id),
  user_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  model text,
  prompt text NOT NULL,
  error_code text,
  error_message text,
  step_count int NOT NULL DEFAULT 0,
  credits_held bigint NOT NULL DEFAULT 0,
  credits_settled bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX idx_agent_runs_ws_time ON agent_runs(workspace_id, created_at DESC);

-- 对账差异
CREATE TABLE reconcile_diffs (
  id bigserial PRIMARY KEY,
  bill_date date NOT NULL,
  provider text NOT NULL,
  diff_type text NOT NULL,               -- missing_local / missing_remote / amount_mismatch / status_mismatch
  out_trade_no text,
  provider_trade_no text,
  local_amount_minor int,
  provider_amount_minor int,
  resolved boolean NOT NULL DEFAULT false,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- workspaces 增补列
ALTER TABLE workspaces ADD COLUMN status text NOT NULL DEFAULT 'active'; -- active / suspended
```

> 迁移约定：放到 `src/db/migrations/`，保持现有 `src/db/migrate.ts` 的顺序执行；不要修改现有迁移文件。按阶段拆成多个迁移（如 `0006_saas_billing.sql`、`0007_saas_agent.sql`、`0008_saas_notifications.sql`），每个迁移都需满足滚动升级的 expand/contract 兼容（先加列/表，后删旧列），避免与上游 rebase 冲突。

---

## 6. API 设计

所有接口挂在 `/motion-api`，鉴权使用现有 session cookie 或 PAT；支付回调与健康检查除外。

### 6.1 计费与订阅

> 所有写接口（checkout / cancel / change / close）必须支持 `Idempotency-Key` 请求头，重复请求返回同一订单；前端传的金额一律忽略，以服务端 `payment_orders.amount_minor` 为准。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/billing/plans` | 套餐列表（含价格、积分、功能、席位单价、试用配置） |
| GET | `/billing/credit-packs` | 积分包列表（积分数、赠分、价格、有效期） |
| GET | `/billing/subscription` | 当前订阅、周期、席位、余额、冻结中、本周期成本/上限 |
| POST | `/billing/subscription/checkout` | 入参 `{ planCode, cycle, seats, provider:'wechat'|'alipay', scene, trial? }` → 创建订单（或试用）、调渠道下单 → 返回 `{ orderId, pay }` |
| POST | `/billing/credits/checkout` | 入参 `{ packCode, provider, scene }` → 充值积分订单 |
| GET | `/billing/orders/:id` | 订单状态与支付参数（用于前端轮询兜底） |
| POST | `/billing/orders/:id/close` | 用户取消未支付订单 |
| GET | `/billing/credits/ledger` | 积分流水/批次（分页） |
| GET | `/billing/usage` | 用量明细（按时间/模型/类型过滤） |
| POST | `/billing/subscription/cancel` | 取消（期末生效或立即，按策略） |
| POST | `/billing/subscription/change` | 升/降级与席位变更（生成补差订单或期末生效） |

### 6.2 支付回调（公开、验签）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/payments/wechat/notify` | 微信支付结果/退款通知；验签解密后返回 `{"code":"SUCCESS"}` |
| POST | `/payments/alipay/notify` | 支付宝异步通知；验签后返回纯文本 `success` |
| POST | `/payments/:provider/return` | 支付宝同步回跳（仅展示，不改变订单状态——状态以 notify/查单为准） |

### 6.3 渠道与模型

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/models` | 可用模型（按套餐+渠道可用性过滤），保留现路径语义 |
| GET | `/models/status` | 渠道状态、默认路由、余额/额度是否充足（替换 OpenDesign billing summary） |
| PUT | `/models/providers/:provider` | 管理员配置平台渠道（baseUrl、密钥、启用、模型白名单） |
| PUT | `/workspaces/current/providers/:provider` | 租户 BYOK：保存/更新/删除密钥（返回仅尾号） |
| GET | `/models/providers` | 渠道列表与连接状态（只返回元数据） |
| POST | `/models/generate` | 现有接口；走 `OwnModelGateway`，带 `Idempotency-Key` |
| GET | `/models/jobs/:id` / `POST /cancel` | 现有接口保留 |
| POST | `/agent/runs` | `{ projectId?, prompt, referenceUrl?/assetId?, options? }` → `{ runId }` |
| GET | `/agent/runs/:id` | 状态、步数、用量、结果 |
| GET | `/agent/runs/:id/stream` | SSE：`run.started / text.delta / tool.call / tool.result / job.update / run.succeeded / run.failed / run.canceled` |
| POST | `/agent/runs/:id/cancel` | 取消 |

### 6.4 租户与管理员

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/workspace/members` | 成员与角色 |
| POST | `/workspace/invitations` | 邀请（邮件/链接），管理员 |
| POST | `/invitations/accept` | 接受邀请 |
| PATCH/DELETE | `/workspace/members/:userId` | 改角色/移除 |
| GET | `/admin/workspaces` | 管理后台：租户、订阅、余额、状态 |
| POST | `/admin/workspaces/:id/credits` | 手动加/减积分（写审计） |
| POST | `/admin/orders/:id/refund` | 发起退款（写审计） |
| POST | `/admin/workspaces/:id/status` | 冻结/解冻 |
| GET | `/admin/audit-logs` | 审计查询 |

错误响应统一格式沿用现有 `CloudError` 体系：`{ error: { code, message, ... } }`；新增错误码 `insufficient_credits`、`plan_limit_exceeded`、`provider_not_configured`、`provider_unauthorized`、`payment_provider_error`。

---

## 7. 配置项

### 7.1 新增

```dotenv
# 模型网关
MODEL_GATEWAY_MODE=own                 # own | mock（不再使用 opendesign）
PROVIDER_ENCRYPTION_KEY=<base64 32B>   # 渠道密钥加密主密钥，支持 KEY_VERSION 轮换
PROVIDER_ENCRYPTION_KEY_VERSION=1      # 当前主密钥版本号，配合 secret_key_version 轮换
PROVIDER_ALLOWED_HOSTS=                # 自托管渠道内网地址白名单（逗号分隔）
PROVIDER_DAILY_SPEND_CAP_MINOR=        # 平台全局每 workspace 每日供应商成本上限（分），空=不限
PROVIDER_KILL_SWITCH=0                 # 1=全局急停，停止向渠道提交新任务
MODEL_ROUTES_JSON=                     # 可选：默认路由覆盖（DB model_catalog.is_default 优先）
VOLCENGINE_ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
VOLCENGINE_ARK_API_KEY=
VOLCENGINE_SPEECH_APP_ID=              # 如需火山语音 TTS/ASR
VOLCENGINE_SPEECH_ACCESS_TOKEN=
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_API_KEY=
ALIYUN_BAILIAN_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
ALIYUN_BAILIAN_API_KEY=
MINIMAX_BASE_URL=https://api.minimaxi.com/v1
MINIMAX_API_KEY=
KLING_BASE_URL=https://api.klingai.com
KLING_ACCESS_KEY=
KLING_SECRET_KEY=

# 计费
BILLING_CURRENCY=CNY
BILLING_GRACE_DAYS=7
BILLING_DEFAULT_PLAN=free
CREDIT_MICRO_PER_CREDIT=1000000
BILLING_TIMEZONE=Asia/Shanghai         # 计费周期与对账日期时区
BILLING_PRORATION_MODE=daily           # 升级/降级按天折算
CREDIT_EXPIRY_REMIND_DAYS=7,3,1        # 积分到期前提醒天数
# 可选：套餐赠送积分发放与过期策略
CREDIT_PLAN_GRANT_ROLLOVER=false

# 微信支付 APIv3
WECHAT_PAY_APP_ID=
WECHAT_PAY_MCH_ID=
WECHAT_PAY_MCH_SERIAL_NO=
WECHAT_PAY_PRIVATE_KEY_PATH=/run/secrets/wechat_apiclient_key.pem
WECHAT_PAY_API_V3_KEY=
WECHAT_PAY_PLATFORM_PUBLIC_KEY_PATH=/run/secrets/wechatpay_pub.pem   # 或平台证书目录
WECHAT_PAY_NOTIFY_URL=https://api.example.com/motion-api/payments/wechat/notify

# 支付宝（证书/公钥模式二选一）
ALIPAY_APP_ID=
ALIPAY_GATEWAY_URL=https://openapi.alipay.com/gateway.do
ALIPAY_PRIVATE_KEY_PATH=/run/secrets/alipay_app_private.pem
ALIPAY_PUBLIC_KEY_PATH=/run/secrets/alipay_public.pem
ALIPAY_APP_CERT_PATH=
ALIPAY_ROOT_CERT_PATH=
ALIPAY_NOTIFY_URL=https://api.example.com/motion-api/payments/alipay/notify
ALIPAY_RETURN_URL=https://www.example.com/billing/return

# 托管 Agent
AGENT_WORKER_CONCURRENCY=4
AGENT_MAX_STEPS=30
AGENT_MAX_WALL_MS=900000
AGENT_STEP_TIMEOUT_MS=120000
AGENT_MAX_OUTPUT_TOKENS=8192
AGENT_DEFAULT_MODEL=volcengine:doubao-seed-1-6   # 示例，按实际模型 ID
AGENT_VISION_MODEL=volcengine:doubao-seed-1-6    # 视觉理解模型（可同主模型）
AGENT_FALLBACK_CHAIN=deepseek:deepseek-v4-flash  # 降级链（逗号分隔）
SERVICE_TOKEN=                         # worker 访问 api 的内部服务令牌（JWT 签名密钥或预签发 token）

# 邮件 / 通知
MAIL_PROVIDER=smtp                     # smtp | 第三方
SMTP_HOST=
SMTP_PORT=465
SMTP_USER=
SMTP_PASS=
SMTP_SECURE=true
SMTP_FROM=no-reply@example.com
# 验证码
CAPTCHA_PROVIDER=                      # 空=关闭；可选 turnstile / geetest / ...
CAPTCHA_SITE_KEY=
CAPTCHA_SECRET=

# 内容与品牌
SITE_NAME=YourMotion
SITE_ORIGIN=https://www.example.com
SITE_SUPPORT_EMAIL=support@example.com
SITE_SUPPORT_PHONE=
SITE_STATUS_URL=
ICP_FILING_NUMBER=
POLICE_FILING_NUMBER=
MEDIA_PUBLIC_ORIGIN=https://cdn.example.com
TEMPLATE_CATALOG_URL=https://cdn.example.com/openmotion/templates/catalog.json
```

### 7.2 移除 / 默认关闭

- `OPENDESIGN_API_URL`、`OPENDESIGN_LINK_URL`、`OPENDESIGN_CONSOLE_URL`、`OPENDESIGN_PRICING_URL`、`OPENDESIGN_ONE_TAP_INTERNAL_URL`、`OPENDESIGN_ONE_TAP_INTERNAL_TOKEN`、`OPENDESIGN_INTERNAL_API_TOKEN`、`OPENDESIGN_S2S_API_KEY`、`OPENDESIGN_ASR_URL`、`OPENDESIGN_BILLING_SYNC_ENABLED`、`OPENDESIGN_MARK_SVG`。
- `AMR_*`（身份/交接相关）；`OPENMOTION_TRACERT_*`、`OPENMOTION_POSTHOG_*` 默认关闭/可配空。
- `CATALOG_SYNC_FETCH_REMOTE`：生产改为本地导入或指自有 CDN。

---

## 8. 代码改动清单（新增 / 修改 / 删除）

> 原则：新增代码进新目录；修改上游文件只做“锚点小补丁”，逐条登记在 8.3。

### 8.1 新增文件（建议）

```
src/providers/
  types.ts                     渠道契约（ProviderConfig/LlmProvider/MediaProviderAdapter）
  registry.ts                  渠道注册、按 DB/env 组装
  volcengine-ark.ts            方舟 LLM / Seedream 图像 / Seedance 视频
  volcengine-speech.ts         火山语音 TTS/ASR（按官方文档）
  aliyun-bailian.ts            百炼（OpenAI 兼容 + 万相/Wan）
  deepseek.ts                  DeepSeek（OpenAI 兼容）
  minimax.ts                   MiniMax（文本/视频/TTS）
  kling.ts                     可灵视频（JWT）
  openai-compatible.ts         自定义 OpenAI 兼容网关/中转
  self-hosted.ts               vLLM/Ollama/whisper 等
  http.ts                      统一出站 fetch（超时、重试、脱敏、SSRF 策略）
src/services/
  own-model-gateway.ts         OwnModelGateway implements PlatformModelGateway
src/agent/
  runner.ts  llm.ts  tools.ts  skills.ts  stream.ts  routes.ts  prompt.ts
src/workers/agent-runner.ts    BullMQ 消费 agent-run
src/entrypoints/agent-worker.ts
src/billing/
  service.ts  prices.ts  ledger.ts  metering.ts  entitlements.ts
  reconcile.ts  routes.ts  admin-routes.ts
  payments/types.ts  payments/wechat-pay.ts  payments/alipay.ts  payments/registry.ts
  payments/signature.ts  payments/wechat-notify.ts  payments/alipay-notify.ts
src/routes/
  billing.ts  payments.ts  workspace-members.ts  admin.ts  agent.ts（或并入对应目录）
src/db/schema/
  billing.ts  providers.ts  model-catalog.ts  credit-packs.ts  payment-order-items.ts
  invitations.ts  audit.ts  agent.ts  notifications.ts
src/notifications/
  mailer.ts  templates/  outbox.ts
src/db/migrations/
  0006_saas_billing.sql  0007_saas_agent.sql  0008_saas_notifications.sql
scripts/
  sync-catalog-local.ts        从本地 template-library 导入自有 S3
  expire-credits.ts            积分到期回收与到期前提醒扫表
  renew-subscriptions.ts       续费提醒与宽限降级扫表
  export-events-cleanup.ts     （可选）Agent 事件与账单归档
deploy/k8s/
  worker-agent-deployment.yaml
```

### 8.2 修改文件（锚点补丁，尽量小）

| 文件 | 改动 |
|---|---|
| `src/infra/config.ts` | 新增 env schema（第 7 节）；`MODEL_GATEWAY_MODE` 增加 `own`；移除 `OPENDESIGN_*` 默认逻辑 |
| `src/services/model-gateway.ts` | `providerId` 联合类型加 `own`；`createPlatformModelGateway` 加 `own` 分支；`buildGatewayStatus` 去 OpenDesign 文案；`GatewayCallContext` 去 AMR 字段（可保留兼容） |
| `src/entrypoints/api.ts` | 装配 `OwnModelGateway`、billing 路由、agent 路由、支付回调；去掉 AMR identity 调用 |
| `src/entrypoints/worker.ts` | media worker 装配 `OwnModelGateway`；新增 agent worker 启动分支 |
| `src/routes/models.ts` | 删除云模式 `opendesign` 限制；provider reference 从自有注册表；`/status` 返回本地额度摘要 |
| `src/routes/account.ts` | `/summary` 改本地 billing/subscription；移除 console/upgrade 外链与 AMR 字段 |
| `src/auth/routes.ts` / `src/auth/index.ts` | 移除 one-tap/upgrade-handoff/AMR 分支；新增邀请登录衔接（可选） |
| `src/auth/amr-identity.ts` / `desktop-handoff.ts` | 删除或保留但不再 import；彻底移除需同步改 `api.ts` 引用 |
| `shared/provider-registry.ts` | 加渠道；`opendesign` 标记弃用；兼容预设保留但改由服务端密钥库管理 |
| `shared/opendesign-urls.ts` | 改为 `siteUrls` 配置读取；默认值改成自有域名占位 |
| `shared/hosted-template-catalog.ts` / `shared/repository-media.ts` | origin 改 env（默认空/自有 CDN） |
| `src/cloud-tracking.ts` / `shared/entitlement-hooks.ts` | 默认禁用外发；hook 列表改成本地 billing 事件（可简化保留） |
| Studio：`studio/src/motion/AccountSettings.tsx`、`accountOffer.ts`、`EntitlementModalHost.tsx`、`entitlementModalBus.ts`、`EntitlementPromoModal.tsx`、`EntitlementTouchpointCards.tsx`、`CutoverNotice.tsx`、`googleOneTap.tsx`、`DesktopUpdatePrompt.tsx`、`webAttribution.ts`、`blackFridayCorridorArtworks.ts`、`Magi2LaunchModal*` | 换自有品牌/文案；改为本地订阅与额度数据；删除一键登录/促销/云升级跳转；新增计费与套餐页 |
| Studio：`ModelSettings.tsx`、`ModelHub.tsx`、`ModelEditor.tsx`、`ModelCatalog.tsx`、`GenerationModelPickers.tsx`、`MediaModelChoices.tsx` | 渠道配置改为本地 provider/BYOK；管理员平台渠道配置入口 |
| `scripts/sync-catalog-cas.ts`、`scripts/template-library.ts` | 移除 `releases.open-design.ai` / `r.open-design.ai` host 白名单与默认 URL |
| `scripts/check-source-update.mjs`、`package.json` | 删除外部更新检查（`predev` 不再请求 GitHub） |
| `deploy/docker-compose.yml`、`deploy/.env.example`、`deploy/k8s/*` | 新 env、agent worker、自有域名示例 |
| `deploy/Dockerfile` | 新增 agent 运行目标或在同镜像用 `WORKER_ROLE=agent` 启动 `src/entrypoints/agent-worker.ts` |
| `studio/src/motion/MediaGatewayContext.tsx`、`gatewayClient.ts` | 接自有网关状态与错误码 |
| `src/auth/middleware.ts` | 新增 `requireAdmin`、`requireService`；Cookie 写接口补 CSRF/Origin 校验 |
| `src/auth/routes.ts` | 邀请登录衔接；`/summary` 之外的账号字段改本地 |
| `src/mcp/tool-dispatcher.ts` | 支持服务身份调用、限定 `workspaceId/projectId`；MCP 工具调用归属计费/权益上下文 |
| `src/db/schema/auth.ts` | `workspaces` 增 `status`（active/suspended）；`users.planTier` 保留兼容、以 `subscriptions` 为准 |
| `src/db/schema/index.ts` | 注册 `billing/providers/agent/notifications/invitations/audit` 新 schema |
| `shared/cloud-features.ts` | SaaS 模式关闭 `localAgents`/云特性，接本地 billing 开关 |
| Studio：新增 `studio/src/saas/` 适配层（Billing 页、套餐/积分购买、订单轮询、用量/流水、邀请成员、渠道 BYOK 表单） | 归并替换散落的 account/entitlement 组件入口，避免逐组件散改 |

### 8.3 删除 / 停用

- `OPENDESIGN_*` 适配路径：`src/services/opendesign-adapter.ts`（保留 1 个版本作对照参考后可删；先改为仅 `MODEL_GATEWAY_MODE=opendesign-legacy` 不默认）。
- `scripts/check-source-update.mjs`（或清空逻辑）。
- Studio 促销资源与 campagin 配置（`black-friday-*`、`magi2LaunchModalConfig.ts`、`campaignAttribution` 等）——删除前 grep 引用。
- 遥测外发默认关闭（保留代码，env 缺省不发）。

### 8.4 Patch Ledger（升级时重点检查的文件）

维护一个 `docs/saas/PATCH_LEDGER.md`，记录：文件、改动摘要、理由、对应上游提交区间。建议只把以下文件视为“补丁面”：

1. `src/infra/config.ts`
2. `src/services/model-gateway.ts`
3. `src/entrypoints/api.ts`
4. `src/entrypoints/worker.ts`
5. `src/routes/models.ts`
6. `src/routes/account.ts`
7. `src/auth/routes.ts`（如改）
8. Studio account/entitlement 与外链相关组件（可合并为一个 `studio/src/saas/` 适配层，尽量只改入口而非散落改多个组件）
9. `shared/provider-registry.ts`
10. `shared/opendesign-urls.ts` / `shared/hosted-template-catalog.ts` / `shared/repository-media.ts`

---

## 9. 分阶段施工计划

> 规模为粗估（单人当量，UI/测试/文档另计），仅用于排优先级，不作为承诺。

### P0 去云化与本地闭环（约 1–2 周）

- [ ] **AUTH-1** 部署 Keycloak；配置 `AUTH_MODE=oidc`；验证登录/登出/会话/`/auth/me`。
- [ ] **AUTH-2** 去除 AMR 身份、one-tap、upgrade-handoff 分支；`account.ts` `/summary` 返回本地数据。
- [ ] **GW-1** `MODEL_GATEWAY_MODE=own` 骨架 + `MockProvider`（复用/改造 `mock-model-adapter.ts`），`OwnModelGateway` 实现 `PlatformModelGateway`。
- [ ] **GW-2** 打通 Studio → `/models/status`、`/models/generate`、`/models/jobs/:id` 全流程（mock）。
- [ ] **CONT-1** `catalog-sync` 从本地模板库导入自有 S3；Studio 模板/素材不再请求 `*.open-design.ai`。
- [ ] **BRAND-1** 替换品牌、外链、更新检查、遥测默认关闭。
- [ ] **验收**：内网/断外网下 `docker compose up` → 登录 → 选模板 → 生成(mock) → 预览 → 导出 mp4；`rg "open-design.ai|releases.open-design" src shared gateway scripts` 无代码级命中（内容/测试数据除外）。

### P1 渠道网关（约 3–4 周）

- [ ] **GW-3** 渠道抽象与密钥库（AES-GCM 加密、掩码返回、轮换）；平台 + BYOK 两套配置。
- [ ] **GW-4** 火山引擎方舟：LLM（流式 + 工具调用 + 视觉）→ Seedream 图像 → Seedance 视频（提交/轮询/取消/下载）；接入现有 `jobs` 幂等与错误分类。
- [ ] **GW-5** DeepSeek（LLM）与 OpenAI 兼容自定义网关。
- [ ] **GW-6** 阿里云百炼（LLM + 万相/Wan）作为第二渠道与降级；MiniMax（TTS/视频）、Kling（视频）可选。
- [ ] **GW-7** 自托管通道（vLLM/Ollama；ASR faster-whisper）用于彻底内部化；`PROVIDER_ALLOWED_HOSTS` 放行内网。
- [ ] **GW-8** 模型目录/默认路由/`/models/status` 改造；Studio `ModelSettings`、`ModelHub` 接自有配置；错误文案去 OpenDesign。
- [ ] **GW-9** TTS/ASR 替换 `OPENDESIGN_ASR_URL`（火山语音或自建）；转写/字幕回归。
- [ ] **验收**：Studio 与 MCP 两个入口都能用平台渠道与 BYOK 生成图片/视频/语音；失败/取消/超时语义正确；密钥不出服务端、日志无泄漏；出站域名仅渠道白名单。

### P2 托管 Agent（约 3–4 周）

- [ ] **AG-1** `agent_runs` 表 + `/agent/runs` 创建/查询/取消 + SSE 事件流。
- [ ] **AG-2** `agent-worker`：LLM 流式消费、工具循环、步数/超时/取消；调用现有 `ToolDispatcher`（`src/mcp/tool-dispatcher.ts`、`shared/phase1-tools.ts`）。
- [ ] **AG-3** Skills 注入：服务端加载 `skills/openmotion-recreate/SKILL.md` 等；实现“参考视频→分镜→工程→渲染”主链路。
- [ ] **AG-4** 引用视频 ingest（自建下载/转码/ASR/抽帧，放 worker-media 或独立服务）；内容审核钩子。
- [ ] **AG-5** Studio 内嵌对话面板 + 事件展示（生成/工具调用/进度/产物），与现有工程、预览、导出联动。
- [ ] **AG-6** 挂计费 hold/settle（可与 P3 并行，预留钩子）。
- [ ] **验收**：浏览器内不安装任何 CLI，粘贴参考视频链接 → Agent 完成拆解、生成、写入工程、导出 mp4；取消能立即停并退款；超步数/超时有明确错误。

### P3 计费、订阅与支付（约 4–6 周，可与 P1/P2 并行）

- [ ] **BILL-1** 表与迁移（第 5 节）；种子套餐（free/starter/pro/team）与 `pricing_catalog` 初始价格。
- [ ] **BILL-2** 账本服务：`grant / hold / settle / release / expire / refund / adjust`，幂等、行锁、余额同步；单元测试覆盖不变量。
- [ ] **BILL-3** 计量接入：LLM（网关 usage）、媒体（`OwnModelGateway` 提交/结算）、渲染（worker-render 完成回调）、ASR/TTS；任务失败释放。
- [ ] **BILL-4** 权益校验：模型白名单、并发、导出规格、额度不足错误；Studio 弹窗本地化。
- [ ] **BILL-5** 试用/席位/按比例折算与积分到期回收提醒（4.4.6）；`credit_packs` 种子与购买链路。
- [ ] **BILL-6** 成本熔断：`billing_accounts.spend_cap_minor` + `PROVIDER_*_SPEND_CAP` + 急停开关（4.9）。
- [ ] **PAY-1** 支付抽象层 + 订单/事件/退款表与状态机；`out_trade_no` 生成；定时查单与补偿任务。
- [ ] **PAY-2** 微信支付 APIv3：Native/JSAPI/H5 下单、回调验签解密、查单/关单/退款/回调、账单下载与对账。
- [ ] **PAY-3** 支付宝：page/wap/precreate 下单、异步通知验签、查单/关单/退款、对账单下载与对账。
- [ ] **PAY-4** 履约：订阅开通/续期/升降级（按剩余期折算）、积分包发放、席位变更；全部幂等。
- [ ] **PAY-5** 退款与发票申请流程；管理后台（订单、退款、手动补额度、对账差异）。
- [ ] **PAY-6** 对账脚本 + 告警（差异表/通知）、日切任务。
- [ ] **PAY-7** 下单幂等（`Idempotency-Key`）与 CSRF/Origin 校验；订单明细 `payment_order_items` 与履约按明细执行。
- [ ] **验收**：沙箱/小额真钱完成：注册 → 买套餐 → 获得积分 → 生成扣费 → 余额与流水一致 → 退款 → 积分回收；回调重放/金额篡改/伪造签名均被拒绝；渠道账单与本地订单日对账一致。

### P4 运营、合规与升级机制（持续）

- [ ] **OPS-1** 管理后台（租户/订阅/订单/退款/积分/渠道/审计/封禁）。
- [ ] **OPS-2** 通知（邮件：邀请、支付成功、续费提醒、额度不足、退款）；模板与发送队列。
- [ ] **OPS-3** 内容安全：文本/图片/视频审核接入；违规内容标记、禁止导出与分享；举报入口。
- [ ] **OPS-4** 监控告警：接口 5xx、队列积压、渲染失败率、渠道错误率/耗时、支付异常、对账差异、余额冻结超时。
- [ ] **OPS-5** 邮件基础设施：SMTP/服务商、模板、SPF/DKIM/DMARC、outbox 重试队列；站内通知中心与用户偏好。
- [ ] **OPS-6** 账号支线：邮箱验证/找回/注销（IdP）、图形验证码、注册与支付下单风控。
- [ ] **OPS-0** 可观测性栈落地：指标(Prometheus)+日志(Loki)+追踪+错误上报(Sentry) 与告警通道（对应第 11 节）。
- [ ] **COMP-1** 用户协议、隐私政策、自动续费协议（如启用）、ICP 备案/公安备案、生成式 AI 合规评估与算法备案咨询。
- [ ] **COMP-2** 数据导出与删除（注销）、日志留存期限、备份恢复演练、租户隔离测试。
- [ ] **COMP-3** AI 生成内容标识：显式水印 + 隐式元数据，覆盖生成/下载/导出/分享（见第 11 节）。
- [ ] **COMP-4** 等保 2.0 定级备案与测评、日志留存 ≥6 个月、个人信息保护影响评估(PIPIA)、数据出境结论（如适用）。
- [ ] **UP-1** 上游同步演练：`git remote add upstream https://github.com/nexu-io/openmotion.git`；把补丁逐条 rebase；跑全套检查。
- [ ] **DEP-1** 滚动升级与 DB 迁移 expand/contract、长任务（agent/render）优雅停机 drain、备份 RPO/RTO 与恢复演练排期、可观测性栈上线。
- [ ] **验收**：一次完整的“合并上游新 tag → 跑回归 → 上线”演练成功；安全与合规检查清单通过。

---

## 10. 测试与验收

### 10.1 自动化测试

- 单元：渠道适配器（用录制响应/本地 mock HTTP 服务器）、定价计算与四舍五入、账本不变量、权益判断、支付签名/验签（微信/支付宝官方示例向量）、订单状态机、Agent 步数/超时/取消、工具白名单。
- 集成：`docker compose` 全栈（Postgres+Redis+S3+api+workers）；`AUTH_MODE=dev`/测试 OIDC；渠道用 mock 或测试 Key。
- 端到端：新用户注册 → 购买积分/套餐 → Agent 复刻一条 10s 参考视频 → 导出 MP4 → 扣费流水核对 → 退款 → 降级。
- 支付：回调重复投递 10 次仅履约一次；伪造签名、金额不符、非本商户订单全部拒绝；超时未支付关单；已关单后到账补履约策略。
- 对账：构造缺失/金额不符/状态不符三类差异各 1 条，脚本能发现并落表。
- 计费边界：下单 `Idempotency-Key` 重复提交仅生成一单；试用/席位/升级 proration 用固定向量验证；积分到期提醒与回收；`spend_cap_minor` 触发后拒绝新提交并告警；邮件 outbox 失败重试；AI 内容标识元数据写入导出文件。

### 10.2 手工验收清单（上线前必过）

- [ ] 断外网（只留自有域名与渠道、支付白名单）全链路可用。
- [ ] 租户 A 无法读取/写入租户 B 的任何项目、文件、账单、渠道密钥、Agent run。
- [ ] 渠道密钥只出现在服务端密文表；接口与日志均只显示尾号。
- [ ] 余额为 0 时所有生成/导出入口被服务端拒绝；充值后立即恢复。
- [ ] 任务失败/取消后冻结金额在 1 分钟内释放；重复回调不重复入账。
- [ ] 渲染 worker 无模型渠道出网权限；API 无整库外泄面（管理接口需管理员角色 + 审计）。
- [ ] 所有外链与品牌为自有；站点无 OpenDesign 升级/促销痕迹。
- [ ] 备份恢复演练：PG 恢复 + 对象存储抽样恢复后，账本与订单一致。
- [ ] 跨站写请求被 CSRF/Origin 校验拦截；图形验证码在注册/下单生效。
- [ ] 导出的图片/视频带可见水印且元数据含 AI 生成标识；日志留存满足 ≥6 个月。
- [ ] 供应商成本达上限后生成入口被拒绝且无新渠道扣费；急停开关生效。

### 10.3 升级回归命令（沿用仓库脚本）

```bash
npm run check
npm run typecheck:backend && npm run typecheck:cloud && npm run typecheck:studio
npm test
npm run test:studio
npm run verify:export
npm run openapi:check
```

---

## 11. 安全、合规与运营准备

**账号与资质（开工前准备）**

- 企业营业执照、对公账户、法人信息；微信支付商户号（直连或服务商）与 APIv3 密钥/证书；支付宝开放平台应用与密钥（或公钥证书）；域名 + ICP 备案 + HTTPS 证书。
- 若面向公众提供生成式 AI 服务：评估并按属地要求完成生成式人工智能服务备案/算法备案（按模型来源与部署方式判定）；提供内容审核、投诉举报、未成年人保护与日志留存机制。

**国内合规（上线前必过）**

- **AI 生成内容标识**：按《人工智能生成合成内容标识办法》对生成内容加**显式标识**（可见水印/文字提示）与**隐式标识**（文件元数据）；覆盖生成、下载、导出、分享全链路，并在用户协议中告知。
- **网络安全等级保护（等保 2.0）**：按业务规模与属地完成定级备案与测评，整改留存。
- **日志留存**：网络日志留存不少于 6 个月（《网络安全法》），范围含登录、操作、支付、模型调用；财务凭证按会计档案法定年限单独保存。
- **个人信息保护**：完成个人信息保护影响评估（PIPIA），列明处理目的/范围/共享对象（OIDC、渠道、支付机构），落实单独同意场景（声纹/人脸等生物识别如启用）。
- **数据出境**：默认国产渠道不涉及；若接 OpenAI / 境外 CDN / 境外自托管，需完成数据出境安全评估或订立标准合同后再上线，并在渠道配置中标注可用区域。
- **未成年人保护**：明确年龄门槛、监护人同意与青少年模式（面向公众时）。

**安全**

- 支付回调：验签、时间窗、事件幂等、金额校验、来源 IP 非必需但可辅助；回调接口不返回敏感信息。
- 密钥：KMS/密文存储、最小权限、轮换、访问审计；OIDC client secret 与渠道 key 进 Secret Manager，不入库明文/不入镜像/不进日志。
- SSRF：参考视频链接与参考图 URL 必须经自建安全抓取（校验协议、解析后 IP 黑名单、大小上限、超时）；渠道自定义 baseUrl 仅管理员可配并走域名白名单。
- 注入：Agent 的网页/视频内容视为不可信输入；工具参数白名单与路径规范化；不把用户输入拼进 SQL/命令；工具执行器沿用现有 sandbox/路径校验。
- 多租户：所有查询强制 `workspace_id`；对象存储 key 带 `workspace_id` 前缀并签名访问；导出/预览 token 限时、限对象、限 workspace。
- 限流与反滥用：注册/登录/生成/支付下单/IP 维度限流；风控（同设备多账号刷赠送积分、拒付/退款率监控）。

**隐私与数据**

- 采集最小化；隐私政策列明用途与第三方共享（渠道模型、支付机构、OIDC）。
- 用户可导出与删除自己的项目/资产/账户；删除请求在保留期后硬删或匿名化；财务凭证按法定年限保留（与个人数据分开合法基础）。

**运营**

- 客服与工单邮箱/入口；退款审批 SOP；发票申请 SOP；故障公告与状态页（可选）。
- 监控面板：注册转化、付费转化、ARPU、渠道成本毛利率、生成成功率、退款率、队列耗时。

---

## 12. 风险与待决策项

| 项 | 说明 | 建议 |
|---|---|---|
| 模型渠道合规 | 火山/阿里/等对生成内容、人像、版权有各自条款，转售/二次分发条款需确认 | 选“企业实名 + 允许 API 商用”的计费项；保留内容审核 |
| 支付资质与周期 | 微信/支付宝商户申请、签约、证书配置需要 1–2 周；部分类目需额外资质 | 尽早在主体下申请商户号与证书；先用测试/沙箱并行开发 |
| 自动续费 | 微信委托代扣、支付宝周期扣款需单独签约与模板 | MVP 手动续费 + 到期提醒；二期再申请 |
| 生成式 AI 备案 | 是否适用取决于服务形态与模型来源 | 立项时咨询属地网信办/法务，保留备案时间窗 |
| 内容素材许可 | `template-library/`、`library/`、品牌图/字体可能含第三方作品 | 上线前逐项审计，不能商用的删除或替换；字体确认可商用 |
| 火山引擎接口稳定性/配额 | 账号配额、并发、模型下线与改版；地域端点差异 | 抽象层隔离 + 配置化 model/baseUrl + 备用渠道（阿里/DeepSeek） |
| GPU/成本 | 自托管模型 vs 三方 API 的成本拐点 | 先三方渠道验证需求，量起来后对高耗模型再评估自托管 |
| 上游同步冲突 | 上游改动频繁；Studio 账号/模型设置组件改动大 | 严格 Patch Ledger；UI 侧尽量只改入口与数据源；每次同步跑回归 |
| 发票自动化 | 电子发票平台接口需要资质与配置 | 先人工开票回填，量起来后接第三方开票服务 |
| 版权与侵权投诉 | 用户上传参考视频可能侵权 | 用户协议、投诉下架通道、可追溯审计日志 |
| AI 内容标识合规 | 《人工智能生成合成内容标识办法》对显式/隐式标识有强制要求 | 立项即设计水印+元数据链路，纳入导出门禁与测试 |
| 等保与数据合规 | 等保 2.0、日志留存、PIPIA、数据出境可能被要求 | 上线前完成定级备案；境外渠道默认不启用 |

---

## 13. 上游同步与 fork 演进策略

> 上游 `nexu-io/openmotion`（`main`）迭代活跃，fork 需持续同步。完整操作见 [`docs/saas/UPSTREAM_SYNC.md`](UPSTREAM_SYNC.md)，补丁台账见 [`docs/saas/PATCH_LEDGER.md`](PATCH_LEDGER.md)。

- **分支模型**：`main` = 上游镜像（不放产品改动）；`saas` = 产品集成分支；feature 从 `saas` 切出、PR 回 `saas`；发布 tag 从 `saas` 打。
- **同步方式**：每版 `git fetch upstream --tags && git merge upstream/main`（merge 共享分支，勿 rebase 已推送历史），冲突只在 `saas` 解一次；开启 `git config rerere.enabled true` 记忆解法。
- **首次必做**：本仓库当前是**浅克隆**（`git rev-parse --is-shallow-repository` = true），先 `git fetch --unshallow` 补全历史，否则缺 merge base 会产生假冲突；且**务必先把 `saas` 建在当前 fork 提交上、再重置 `main`**，否则会丢 main 上的产品提交（详见 `UPSTREAM_SYNC.md` §2）。
- **降低冲突面（硬约束）**：新增优先于修改、禁用优先于删除、扩展点优先于改签名、配置分文件（`config.saas.ts`）、迁移独立（`src/db/migrations-saas/`）、Studio 收敛到 `studio/src/saas/` 适配层；所有对上游文件的改动登记 `PATCH_LEDGER.md`。
- **迁移解耦**：`runMigrations` 已支持 `migrationsFolder`，SaaS 迁移与上游 `src/db/migrations` 各走独立目录/`_journal.json`，永不撞号。
- **演进目标**：补丁面收敛后为“可控升级”；长期可向 SaaS 独立服务（BFF）方向演进，把升级降为“换上游版本”。
- **诚实边界**：按本蓝图当前补丁面（8.2 改 20+ 文件、8.3 删一批）原样落地**做不到自动升级**；执行本节收紧规则后才可达“可控升级”。

---

## 附录 A 渠道接口速查（以官方文档为准，开发时逐个核对）

> 以下为当前公开接口的速查，正式实现前务必对照供应商最新文档确认路径、参数、签名与额度规则。所有 endpoint 放进配置，不写死。

### A.1 火山引擎方舟（Ark）

- 基础地址：`https://ark.cn-beijing.volces.com/api/v3`（地域/接入点可配）
- 鉴权：`Authorization: Bearer $ARK_API_KEY`
- 模型标识：支持模型 ID 或推理接入点 `ep-...`；`model` 字段按官方当前命名。
- **LLM 对话**：`POST /chat/completions`（OpenAI 兼容：`messages`、`stream`、`tools`、`tool_choice`、`temperature`、`max_tokens`；视觉用 `content: [{type:'image_url',image_url:{url}}]`，图片可为公网 URL 或 base64 data URL；返回 `choices[].delta/tool_calls` 与 `usage`）。流式为 SSE `data: {...}`，结束 `data: [DONE]`。
- **图像生成（Seedream）**：`POST /images/generations`，常用入参：`model`、`prompt`、`size`（如 `2K`/具体宽高，按模型支持）、`response_format`、`seed`、`watermark`（关水印）、`guidance_scale`，部分支持图片输入/编辑与多图参考（按模型）。返回 `data[].url` 或 `b64_json`。下载后转存自有 S3，不把渠道 URL 暴露给前端。
- **视频生成（Seedance）**：创建 `POST /contents/generations/tasks`，入参：`model`、`content`（文本 + 首帧/参考图 URL 等，具体形状按官方）、比例/时长/帧率/水印等参数；返回任务 `id`。查询 `GET /contents/generations/tasks/{id}`，状态 `queued/running/succeeded/failed/cancelled`，成功后从结果取视频 URL（若为临时签名 URL，立即下载转存）。取消 `DELETE /contents/generations/tasks/{id}`（如支持）。
- **语音/ASR**：火山语音（豆包语音）有独立服务与鉴权（AppID / Access Token，部分接口为 WebSocket）；方舟也可能提供音频模型接口。**实现前核对**：优先选用官方控制台当前提供的 REST 接口；若鉴权体系不同，做成独立 `volcengine-speech` 适配器与独立凭据，不与 Ark Key 混用。
- **错误与重试**：401/403 凭据或权限；429 限流/配额；5xx 可重试（提交类需用幂等键或先查任务）；内容审核拒绝按明文码分类，不自动重试。

### A.2 其他渠道

| 渠道 | LLM | 图像 | 视频 | 语音 | 备注 |
|---|---|---|---|---|---|
| 阿里云百炼 DashScope | OpenAI 兼容 `https://dashscope.aliyuncs.com/compatible-mode/v1` | 万相 `services/aigc/text2image/image-synthesis`（异步 `tasks`） | Wan 视频任务 | CosyVoice 等 | 第二渠道/降级 |
| DeepSeek | `https://api.deepseek.com` OpenAI 兼容 `/chat/completions` | — | — | — | 文本 |
| MiniMax | `https://api.minimaxi.com/v1`（OpenAI 兼容） | 按官方 | 海螺视频 | TTS `/v1/t2a_v2` 等 | 语音/视频 |
| Kling | — | — | `https://api.klingai.com`，JWT（AccessKey/SecretKey） | — | 视频补充 |
| OpenAI 兼容自定义 | `{baseUrl}/chat/completions` | `{baseUrl}/images/generations`（可选） | 视网关 | 视网关 | 企业自建中转 |
| 自托管 | vLLM/Ollama `/v1/chat/completions` | ComfyUI `/prompt` + `/history` | 视部署 | Whisper/FunASR/CosyVoice | 完全内部化 |

### A.3 微信支付 APIv3 速查

- 基础地址 `https://api.mch.weixin.qq.com`；鉴权头 `Authorization: WECHATPAY2-SHA256-RSA2048 mchid="",nonce_str="",signature="",timestamp="",serial_no=""`。
- 统一下单：`/v3/pay/transactions/{jsapi|native|h5}`；查单 `GET /v3/pay/transactions/out-trade-no/{out_trade_no}?mchid=`；关单 `POST .../close`。
- 退款：`POST /v3/refund/domestic/refunds`；查退款 `GET /v3/refund/domestic/refunds/{out_refund_no}`。
- 账单：`GET /v3/bill/tradebill?bill_date=&bill_type=ALL`、`GET /v3/bill/fundflowbill`；下载后校验 `hash_type/hash_value`。
- 回调解密：`AES-256-GCM`，key = APIv3 密钥，`nonce`、`associated_data`、`ciphertext` 来自 `resource`；响应必须成功 200。
- 注意：平台证书/公钥两种验签方式，按商户当前模式实现并支持轮换；`out_trade_no` ≤32 位；金额整数分。

### A.4 支付宝速查

- 网关 `https://openapi.alipay.com/gateway.do`；公共参数 `app_id / method / format=JSON / charset=utf-8 / sign_type=RSA2 / timestamp / version=1.0 / biz_content`。
- 下单：`alipay.trade.page.pay`、`alipay.trade.wap.pay`、`alipay.trade.precreate`、`alipay.trade.create`。
- 查单/关单/退款：`alipay.trade.query`、`alipay.trade.close`、`alipay.trade.refund`（部分退款 `out_request_no`）。
- 账单：`alipay.data.dataservice.bill.downloadurl.query`（`bill_type=trade`、`bill_date`）。
- 异步通知：`notify_url` 表单 POST，RSA2 验签（支付宝公钥或证书），返回 `success`；关键字段 `out_trade_no / trade_no / total_amount / trade_status / app_id / notify_id`。
- 注意：同步回跳（`return_url`）不可作为支付成功依据；金额单位为元字符串（保留两位小数），与本地分做精确换算。

---

## 附录 B 状态机与错误码

### B.1 支付订单

`created → pending_pay → paid → fulfilled`；异常分支：`closed`（超时/取消）、`fulfill_failed`（重试/人工）、`refunding → refunded/partial_refunded`。`paid` 之前一律不发放任何权益；`fulfilled` 是权益已生效的唯一标志（幂等）。

### B.2 订阅

`trialing → active → past_due → expired/canceled`；`active` 内升级立即生效并补差，降级默认期末生效；取消设置 `cancel_at_period_end`。续费：新周期 `payment_order(subscription)` 支付成功 → 延长 `current_period_end` + 发放周期赠送积分。

### B.3 用量

`reserved → settled | released`；`usage_holds: held → settled | released | expired`（超时未收尾自动释放，需扫表任务）。

### B.4 错误码（新增）

| 码 | HTTP | 含义 |
|---|---|---|
| `insufficient_credits` | 402 | 余额不足（含冻结占用） |
| `plan_limit_exceeded` | 403 | 超出套餐能力（模型/并发/规格） |
| `provider_not_configured` | 503 | 渠道未配置或未启用 |
| `provider_unauthorized` | 502 | 渠道凭据无效/权限不足 |
| `provider_rate_limited` | 429 | 渠道限流 |
| `provider_quota_exhausted` | 502 | 渠道配额用尽 |
| `content_policy_rejected` | 422 | 渠道/本地内容审核拒绝 |
| `payment_provider_error` | 502 | 支付渠道下单/查单失败 |
| `payment_amount_mismatch` | 409 | 回调金额与订单不一致 |

---

## 附录 C 现有代码索引（基线 f73f80b6）

| 关注点 | 文件 |
|---|---|
| 媒体网关契约/工厂/错误码 | `src/services/model-gateway.ts`（`PlatformModelGateway`、`createPlatformModelGateway`、`buildGatewayStatus`、`GATEWAY_ERROR_MESSAGES`） |
| 被替换的云适配器 | `src/services/opendesign-adapter.ts`（模型、上传、图像/视频/音频提交与轮询、billing summary） |
| Mock 网关 | `src/services/mock-model-adapter.ts` |
| 公共 DTO | `shared/gateway.ts`（`Model`、`ProviderState`、`GatewayStatus`、`GenerationJob`、`GenerateInput`） |
| 渠道注册 | `shared/provider-registry.ts`、`shared/provider-presets.json` |
| 模型路由/接口 | `src/routes/models.ts` |
| 账号/工作区摘要 | `src/routes/account.ts` |
| 鉴权与 OIDC/OAuth/PAT | `src/auth/*`（`routes.ts`、`oidc.ts`、`store.ts`、`amr-identity.ts`、`desktop-handoff.ts`、`oauth21.ts`、`pat.ts`、`session.ts`、`middleware.ts`） |
| 数据库 schema | `src/db/schema/auth.ts`、`projects.ts`、`jobs.ts`、`blobs-assets.ts`、`project-files.ts`；迁移 `src/db/migrations/` |
| 入口装配 | `src/entrypoints/api.ts`、`src/entrypoints/worker.ts`、`src/entrypoints/render-scheduler.ts` |
| 配置校验 | `src/infra/config.ts` |
| MCP 工具与调度 | `src/mcp/tool-dispatcher.ts`、`src/mcp/http-transport.ts`、`shared/phase1-tools.ts` |
| 工作流 Skills | `skills/openmotion-recreate/SKILL.md`、`openmotion-production`、`openmotion-media`、`openmotion-director`、`openmotion-template-to-video`、`openmotion-video-to-template` |
| 模板与素材外链 | `shared/hosted-template-catalog.ts`、`shared/repository-media.ts`、`scripts/sync-catalog-cas.ts`、`scripts/template-library.ts` |
| 外链/品牌 | `shared/opendesign-urls.ts`、`shared/integration.ts` |
| Studio 账号/额度/促销 | `studio/src/motion/AccountSettings.tsx`、`accountOffer.ts`、`EntitlementModalHost.tsx`、`entitlementModalBus.ts`、`EntitlementPromoModal.tsx`、`EntitlementTouchpointCards.tsx`、`CutoverNotice.tsx`、`googleOneTap.tsx`、`DesktopUpdatePrompt.tsx`、`webAttribution.ts` |
| Studio 模型设置 | `studio/src/motion/ModelSettings.tsx`、`ModelHub.tsx`、`ModelEditor.tsx`、`ModelCatalog.tsx`、`GenerationModelPickers.tsx`、`MediaModelChoices.tsx`、`MediaGatewayContext.tsx`、`gatewayClient.ts` |
| 部署 | `deploy/Dockerfile`、`deploy/docker-compose.yml`、`deploy/.env.example`、`deploy/k8s/*` |
| 检查脚本 | `scripts/check-source-update.mjs`（外部更新检查） |
| 云功能开关 | `shared/cloud-features.ts`（`localAgents:false` 等） |

---

*本蓝图可直接作为开发排期与验收依据；建议开工前先确认第 12 节“待决策项”中的渠道商务条款与支付资质时间窗。*

---

## 附录 D 默认模型预设（按现有用法取值，均可后续修改）

> 配套文件：`docs/saas/model-presets.example.json`（机器可读，可直接作为 `src/providers` 的种子配置；后续接入 `provider_credentials / model_catalog / pricing_catalog` 时以 DB 为准覆盖）。
>
> 取值原则：**优先沿用仓库里已经在用 / 已经出现过的模型标识，不臆造新 ID**。三类状态：
> - `status=ok`：可直接作为默认值使用（其中 `verified=true` 表示该原生 ID 当前出现在 OpenDesign 的 `volcengine` 模型表或 OpenMotion 云端在用列表中，仍需在你方账号实测可用性/配额）。
> - `status=pending_id`：该模型当前在云端在用（如 `seedream-5.5`、`seedream-5.0-flash`、`wan-2.7`、`byteplus-tts-2`），但正式渠道模型名/接入点需在控制台确认后填入，**未核对前不启用**。
> - 所有值都只是**种子默认**，可被环境变量或数据库配置整体覆盖。

### D.1 文本 / Agent / 视觉（LLM）

| 路由 | 预设值 | 渠道 | 依据 |
|---|---|---|---|
| Agent 主对话 | `volcengine:doubao-seed-1-6` | 火山方舟 | OpenDesign `KNOWN_PROVIDERS` → Volcengine Ark `preferredModels[0]`；`baseUrl=https://ark.cn-beijing.volces.com/api/v3` 与 OpenMotion `shared/provider-presets.json#doubao` 一致 |
| 复杂任务/推理 | `volcengine:doubao-seed-1-6-thinking` | 火山方舟 | 同上 `preferredModels` |
| 备用文本/降级 | `deepseek:deepseek-v4-flash`，次选 `deepseek:deepseek-v4-pro` | DeepSeek | OpenDesign `KNOWN_PROVIDERS`（DeepSeek — OpenAI）；baseUrl 取自 OpenMotion `shared/provider-presets.json#deepseek` |
| 视觉理解 | `volcengine:doubao-seed-1-6`（同模型多模态输入） | 火山方舟 | 复用同一多模态模型，减少渠道配置；若账号下视觉模型另名，在 `model_catalog` 改 |
| 方舟托管 DeepSeek | `volcengine:deepseek-v3`（可选） | 火山方舟 | OpenDesign Volcengine Ark `preferredModels` |

可选渠道（先禁用、后续按需启用）：`aliyun:qwen-plus / qwen-max / qwen3-coder-plus`、`minimax:MiniMax-M2.7-highspeed / MiniMax-M2.7`（均来自 OpenDesign `KNOWN_PROVIDERS` 已有预设）。

### D.2 图像 / 视频 / 语音 / 转写

| 模态 | 路由 | 预设值 | 依据 / 备注 |
|---|---|---|---|
| 图像默认 | `image.default` | `volcengine:doubao-seedream-3-0-t2i-250415` | OpenDesign `apps/daemon/src/media/models.ts` 的 `volcengine` 原生条目（`verified=true`） |
| 图像编辑 | `image.edit` | `volcengine:doubao-seededit-3-0-i2i-250628` | 同上（`i2i`） |
| 图像升级候选 | `image.pendingUpgrade` | `volcengine:seedream-5.5`、`volcengine:seedream-5.0-flash` | 当前 OpenMotion 云端在用（`shared/opendesign-models.ts`）；`seedream-5.5` 被 `shared/image-features.ts` 选为 relight 推荐；**正式 ID 待控制台确认**（`seedream-5.0-flash` 支持 1K/1.5K/2K 尺寸） |
| 视频默认 | `video.default` | `volcengine:doubao-seedance-2-5-260628` | OpenMotion 云端在用同名 ID（`shared/opendesign-models.ts`） |
| 视频快速 | `video.fast` | `volcengine:doubao-seedance-2-5-flash-261115` | 同上 |
| 视频备选/降级 | `video.fallback` | `volcengine:doubao-seedance-2-0-260128`、`doubao-seedance-2-0-fast-260128` | OpenDesign `media/models.ts` 的默认视频模型及其 fast 版 |
| 视频老版本 | 可选 | `doubao-seedance-1-0-pro-250528`、`doubao-seedance-1-0-lite-i2v-250428`、`doubao-seedance-1-0-lite-t2v-250428` | OpenDesign `media/models.ts` |
| TTS 默认 | `tts.default` | `volcengine:doubao-tts` | OpenDesign `AUDIO_MODELS` 的 `doubao-tts`（逻辑 ID；实际接口/音色需按火山语音或方舟音频接口确认） |
| TTS 备用候选 | — | `volcengine:byteplus-tts-2`（`pending_id`） | 当前 OpenMotion 云端在用；另可选 `minimax:minimax-tts` |
| ASR 默认 | `asr.default` | `self-hosted:faster-whisper-large-v3` | 仓库当前只接云端 ASR（已去掉）；自托管 Whisper 无外部依赖，最稳妥 |
| 音乐生成 | — | 暂不启用（`null`） | 当前云端用 `elevenlabs-music-v2`、README 提到 Suno；暂留位，后续按需接渠道 |

### D.3 与现有代码的对应关系（迁移时照此改）

| 现有云模型/用法（OpenMotion） | 目标渠道预设 | 迁移说明 |
|---|---|---|
| `seedream-5.5`（relight 推荐） | `volcengine:seedream-5.5`（`pending_id`，先暂用 `doubao-seedream-3-0-t2i-250415` 或 `seededit` 兜底） | 能力位照 `shared/generation-options.ts`：`size` 1K/2K |
| `seedream-5.0-flash` | `volcengine:seedream-5.0-flash`（`pending_id`） | 尺寸 1K/1.5K/2K |
| `gpt-image-2.6-sunburst` / `gpt-image-2.6-flare` | 可选 `openai-compatible` 渠道或先不迁移 | 若你的中转支持同名模型，走自定义 OpenAI 兼容渠道；OpenMotion 里删背景/重打光功能依赖其 edit + 透明背景能力 |
| `doubao-seedance-2-5-260628` / `-flash-261115` | 同名方舟模型 | 直接沿用 |
| `wan-2.7` | `aliyun:wan-2.7`（`pending_id`） | 需确认百炼原生视频模型名与异步任务接口 |
| `elevenlabs-v3` / `byteplus-tts-2` | `volcengine:doubao-tts` / `byteplus-tts-2`（`pending_id`）或 `minimax:minimax-tts` | 先替换默认 TTS；音色/接口另配 |
| `elevenlabs-music-v2` / Suno | 暂不启用 | 音乐生成延后 |
| 云端 `opendesign` 文本/Agent | `volcengine:doubao-seed-1-6` + `deepseek-v4-flash` 兜底 | OpenMotion 当前无内置对话模型，这是新增路由 |
| 图片/视频可用的 `atlas/fal/wavespeed` | 保留为可选渠道（禁用默认） | 需要时可启用，不进入默认路由 |

### D.4 如何在后续改配置（无须改代码）

优先级从高到低：**请求指定模型 → workspace 默认模型（现有 `workspaces.defaultModels`）→ 平台默认路由（`routes`）→ 首个可用**。

- 默认模型/路由：`model_catalog.is_default` 或 `MODEL_ROUTES_JSON`（可把附录 JSON 的 `routes` 原样落库/落 env）。
- 模型清单/单价：`model_catalog`、`pricing_catalog`（`unit_price_credits` 以“每单位微积分”计；先给 0/占位，上线前按成本填写）。
- 渠道密钥与 baseUrl：`provider_credentials`（平台 `workspace_id IS NULL`）或环境变量；模型 ID 的 `pending_id` 条目填入后把 `status` 改 `ok` 即可启用。
- `AGENT_DEFAULT_MODEL` 默认取 `volcengine:doubao-seed-1-6`；`AGENT_VISION_MODEL` 取其同值；`AGENT_FALLBACK_CHAIN` 默认 `deepseek:deepseek-v4-flash`。

> 验证清单：拿到方舟测试 Key 后，逐个跑通「`doubao-seed-1-6` 流式 + 工具调用 + 图片输入」「`doubao-seedream-3-0-t2i-250415` 出图」「`doubao-seedance-2-5-260628` 提交/轮询/下载」；把实测结果回填到 `model-presets.example.json` 的 `verified` 与 `status`，并同步进 `pricing_catalog`。

---

## 附录 E Drizzle schema 骨架（落地到 `src/db/schema/`，由 drizzle-kit 生成 0006~0008）

> 仓库使用 Drizzle ORM + drizzle-kit：`src/db/schema/*.ts` 是唯一真相，`npm run db:generate`（`drizzle-kit generate`）据此生成 `src/db/migrations/0006~0008_*.sql` 与 `meta/_journal.json`，再由 `npm run db:migrate` 应用。**不要手写 SQL 迁移**。
>
> 迁移编号映射（按阶段拆分，符合第 5 节末尾约定）：
> - `0006_saas_billing.sql` ← `billing.ts` + `providers.ts`
> - `0007_saas_agent.sql` ← `agent.ts`
> - `0008_saas_notifications.sql` ← `notifications.ts` + `invitations.ts` + `audit.ts`
>
> 以下为**骨架**：字段与第 5 节 SQL 对齐、省略逐列注释；积分/金额用 `bigint({ mode:'number' })`（微积分总量 < 2^53 安全，若突破改用 `bigint` string 模式）。落地时按实际业务补全索引与检查约束。

### E.1 `src/db/schema/billing.ts`

```ts
import { sql } from 'drizzle-orm';
import {
  bigint, bigserial, boolean, check, date, index, integer, jsonb, numeric,
  pgTable, text, timestamp, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from './auth.ts';

const at = (n: string) => timestamp(n, { withTimezone: true });
const money = (n: string) => bigint(n, { mode: 'number' });

export const plans = pgTable('plans', {
  id: uuid('id').defaultRandom().primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  priceCnyMinor: integer('price_cny_minor').notNull(),
  yearlyPriceCnyMinor: integer('yearly_price_cny_minor'),
  currency: text('currency').notNull().default('CNY'),
  period: varchar('period', { length: 8 }).$type<'month' | 'year'>().notNull(),
  includedSeats: integer('included_seats').notNull().default(1),
  seatPriceCnyMinor: integer('seat_price_cny_minor').notNull().default(0),
  monthlyCredits: money('monthly_credits').notNull().default(0),
  trialDays: integer('trial_days').notNull().default(0),
  trialCredits: money('trial_credits').notNull().default(0),
  features: jsonb('features').$type<Record<string, unknown>>().notNull().default({}),
  refundPolicy: jsonb('refund_policy').$type<Record<string, unknown>>().notNull().default({}),
  active: boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
}, (t) => [check('chk_plans_period', sql`${t.period} IN ('month','year')`)]);

export const creditPacks = pgTable('credit_packs', {
  id: uuid('id').defaultRandom().primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  credits: money('credits').notNull(),
  bonusCredits: money('bonus_credits').notNull().default(0),
  priceCnyMinor: integer('price_cny_minor').notNull(),
  currency: text('currency').notNull().default('CNY'),
  validDays: integer('valid_days'),
  active: boolean('active').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [
  check('chk_credit_packs_credits', sql`${t.credits} > 0`),
  check('chk_credit_packs_price', sql`${t.priceCnyMinor} > 0`),
]);

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  planId: uuid('plan_id').notNull().references(() => plans.id),
  status: varchar('status', { length: 16 })
    .$type<'trialing' | 'active' | 'past_due' | 'canceled' | 'expired'>().notNull(),
  billingCycle: varchar('billing_cycle', { length: 8 }).$type<'month' | 'year'>().notNull(),
  seats: integer('seats').notNull().default(1),
  currentPeriodStart: at('current_period_start').notNull(),
  currentPeriodEnd: at('current_period_end').notNull(),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  graceUntil: at('grace_until'),
  cancelReason: text('cancel_reason'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('uq_subscriptions_active').on(t.workspaceId)
    .where(sql`${t.status} IN ('trialing','active','past_due')`),
  check('chk_subscriptions_status', sql`${t.status} IN ('trialing','active','past_due','canceled','expired')`),
]);

export const paymentOrders = pgTable('payment_orders', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  purpose: varchar('purpose', { length: 16 })
    .$type<'subscription' | 'credits' | 'seats' | 'other'>().notNull(),
  provider: varchar('provider', { length: 16 }).$type<'wechat' | 'alipay'>().notNull(),
  outTradeNo: text('out_trade_no').notNull().unique(),
  amountMinor: integer('amount_minor').notNull(),
  currency: text('currency').notNull().default('CNY'),
  subject: text('subject').notNull(),
  status: varchar('status', { length: 20 })
    .$type<'created' | 'pending_pay' | 'paid' | 'fulfilled' | 'fulfill_failed' | 'closed' | 'refunding' | 'refunded' | 'partial_refunded'>()
    .notNull().default('created'),
  providerTradeNo: text('provider_trade_no'),
  payScene: varchar('pay_scene', { length: 16 }),
  payPayload: jsonb('pay_payload').$type<Record<string, unknown>>(),
  expiresAt: at('expires_at').notNull(),
  paidAt: at('paid_at'),
  fulfillRef: text('fulfill_ref'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (t) => [
  index('idx_payment_orders_ws').on(t.workspaceId, t.createdAt.desc()),
  check('chk_payment_orders_amount', sql`${t.amountMinor} > 0`),
  check('chk_payment_orders_provider', sql`${t.provider} IN ('wechat','alipay')`),
  check('chk_payment_orders_purpose', sql`${t.purpose} IN ('subscription','credits','seats','other')`),
]);

export const paymentOrderItems = pgTable('payment_order_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  orderId: uuid('order_id').notNull().references(() => paymentOrders.id, { onDelete: 'cascade' }),
  itemType: varchar('item_type', { length: 16 }).$type<'subscription' | 'credits' | 'seats'>().notNull(),
  planId: uuid('plan_id').references(() => plans.id),
  packId: uuid('pack_id').references(() => creditPacks.id),
  seats: integer('seats'),
  quantity: integer('quantity').notNull().default(1),
  amountMinor: integer('amount_minor').notNull().default(0),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_payment_order_items_order').on(t.orderId)]);

export const paymentEvents = pgTable('payment_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  provider: text('provider').notNull(),
  providerEventId: text('provider_event_id').notNull(),
  orderId: uuid('order_id').references(() => paymentOrders.id),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  processedAt: at('processed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [uniqueIndex('uq_payment_events_provider_event').on(t.provider, t.providerEventId)]);

export const refunds = pgTable('refunds', {
  id: uuid('id').defaultRandom().primaryKey(),
  orderId: uuid('order_id').notNull().references(() => paymentOrders.id),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  outRefundNo: text('out_refund_no').notNull().unique(),
  amountMinor: integer('amount_minor').notNull(),
  reason: text('reason'),
  status: varchar('status', { length: 16 })
    .$type<'pending' | 'processing' | 'succeeded' | 'failed'>().notNull().default('pending'),
  providerRefundId: text('provider_refund_id'),
  initiatedBy: uuid('initiated_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (t) => [check('chk_refunds_amount', sql`${t.amountMinor} > 0`)]);

export const creditLots = pgTable('credit_lots', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  source: varchar('source', { length: 20 })
    .$type<'plan_grant' | 'purchase' | 'bonus' | 'refund_restore' | 'admin_adjust'>().notNull(),
  amount: money('amount').notNull(),
  remaining: money('remaining').notNull(),
  expiresAt: at('expires_at'),
  expiryNotifiedAt: at('expiry_notified_at'),
  orderId: uuid('order_id').references(() => paymentOrders.id),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [
  index('idx_credit_lots_ws_remaining').on(t.workspaceId, t.remaining, t.expiresAt),
  index('idx_credit_lots_expiry').on(t.expiresAt).where(sql`${t.remaining} > 0`),
  check('chk_credit_lots_amount', sql`${t.amount} > 0`),
  check('chk_credit_lots_remaining', sql`${t.remaining} >= 0`),
]);

export const creditLedger = pgTable('credit_ledger', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  lotId: uuid('lot_id').references(() => creditLots.id),
  delta: money('delta').notNull(),
  balanceAfter: money('balance_after').notNull(),
  entryType: varchar('entry_type', { length: 12 })
    .$type<'grant' | 'consume' | 'refund' | 'expire' | 'adjust' | 'hold' | 'release' | 'settle'>().notNull(),
  refType: text('ref_type'),
  refId: uuid('ref_id'),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_credit_ledger_ws_time').on(t.workspaceId, t.createdAt.desc())]);

export const billingAccounts = pgTable('billing_accounts', {
  workspaceId: uuid('workspace_id').primaryKey().references(() => workspaces.id),
  balance: money('balance').notNull().default(0),
  held: money('held').notNull().default(0),
  status: varchar('status', { length: 12 })
    .$type<'active' | 'grace' | 'restricted' | 'closed'>().notNull().default('active'),
  spendCapMinor: money('spend_cap_minor'),
  spendUsedMinor: money('spend_used_minor').notNull().default(0),
  spendPeriodStart: at('spend_period_start'),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

export const usageEvents = pgTable('usage_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  userId: uuid('user_id').references(() => users.id),
  agentRunId: uuid('agent_run_id'),
  jobId: uuid('job_id'),
  provider: text('provider').notNull(),
  model: text('model'),
  modality: text('modality').notNull(),
  metric: text('metric').notNull(),
  quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
  unit: text('unit').notNull(),
  unitPriceCredits: numeric('unit_price_credits', { precision: 20, scale: 6 }).notNull().default('0'),
  amountCredits: money('amount_credits').notNull(),
  providerCostMinor: numeric('provider_cost_minor', { precision: 20, scale: 6 }),
  status: varchar('status', { length: 12 })
    .$type<'reserved' | 'settled' | 'released'>().notNull().default('reserved'),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_usage_events_ws_time').on(t.workspaceId, t.createdAt.desc())]);

export const usageHolds = pgTable('usage_holds', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  refType: text('ref_type').notNull(),
  refId: uuid('ref_id').notNull(),
  amountCredits: money('amount_credits').notNull(),
  status: varchar('status', { length: 12 })
    .$type<'held' | 'settled' | 'released' | 'expired'>().notNull().default('held'),
  expiresAt: at('expires_at').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const reconcileDiffs = pgTable('reconcile_diffs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  billDate: date('bill_date').notNull(),
  provider: text('provider').notNull(),
  diffType: text('diff_type').notNull(),
  outTradeNo: text('out_trade_no'),
  providerTradeNo: text('provider_trade_no'),
  localAmountMinor: integer('local_amount_minor'),
  providerAmountMinor: integer('provider_amount_minor'),
  resolved: boolean('resolved').notNull().default(false),
  note: text('note'),
  createdAt: at('created_at').notNull().defaultNow(),
});
```

### E.2 `src/db/schema/providers.ts`

```ts
import { sql } from 'drizzle-orm';
import {
  boolean, check, index, integer, jsonb, numeric, pgTable, text,
  timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import { users, workspaces } from './auth.ts';

const at = (n: string) => timestamp(n, { withTimezone: true });

export const providerCredentials = pgTable('provider_credentials', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').references(() => workspaces.id), // NULL = 平台配置
  provider: text('provider').notNull(),
  label: text('label'),
  baseUrl: text('base_url'),
  secretCiphertext: text('secret_ciphertext').notNull(),
  secretKeyVersion: integer('secret_key_version').notNull().default(1),
  keyHint: text('key_hint'),
  extra: jsonb('extra').$type<Record<string, unknown>>().notNull().default({}),
  enabled: boolean('enabled').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (t) => [uniqueIndex('uq_provider_creds_ws_provider').on(t.workspaceId, t.provider)]);

export const modelCatalog = pgTable('model_catalog', {
  id: uuid('id').defaultRandom().primaryKey(),
  provider: text('provider').notNull(),
  modelId: text('model_id').notNull(),
  displayName: text('display_name').notNull(),
  modalities: text('modalities').array().$type<string[]>().notNull().default(sql`'{}'::text[]`),
  capabilities: jsonb('capabilities').$type<Record<string, unknown>>().notNull().default({}),
  enabled: boolean('enabled').notNull().default(true),
  isDefault: boolean('is_default').notNull().default(false),
  minPlan: text('min_plan'),
  inputPriceCredits: numeric('input_price_credits', { precision: 20, scale: 6 }).notNull().default('0'),
  outputPriceCredits: numeric('output_price_credits', { precision: 20, scale: 6 }).notNull().default('0'),
  unit: text('unit'),
  source: text('source').notNull().default('seed'),
  verified: boolean('verified').notNull().default(false),
  updatedAt: at('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('uq_model_catalog_provider_model').on(t.provider, t.modelId),
  index('idx_model_catalog_enabled').on(t.enabled, t.provider),
  check('chk_model_catalog_source', sql`${t.source} IN ('seed','discovered','manual')`),
]);

export const pricingCatalog = pgTable('pricing_catalog', {
  id: uuid('id').defaultRandom().primaryKey(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  metric: text('metric').notNull(),
  unit: text('unit').notNull(),
  unitPriceCredits: numeric('unit_price_credits', { precision: 20, scale: 6 }).notNull(),
  providerCostMinor: numeric('provider_cost_minor', { precision: 20, scale: 6 }),
  enabled: boolean('enabled').notNull().default(true),
  effectiveFrom: at('effective_from').notNull().defaultNow(),
}, (t) => [uniqueIndex('uq_pricing_catalog_key').on(t.provider, t.model, t.metric, t.effectiveFrom)]);
```

### E.3 `src/db/schema/agent.ts`

```ts
import { bigint, index, integer, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users, workspaces } from './auth.ts';
import { projects } from './projects.ts';

const at = (n: string) => timestamp(n, { withTimezone: true });
const money = (n: string) => bigint(n, { mode: 'number' });

export const agentRuns = pgTable('agent_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  projectId: uuid('project_id').references(() => projects.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  status: varchar('status', { length: 12 })
    .$type<'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'>().notNull().default('queued'),
  model: text('model'),
  prompt: text('prompt').notNull(),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  stepCount: integer('step_count').notNull().default(0),
  creditsHeld: money('credits_held').notNull().default(0),
  creditsSettled: money('credits_settled').notNull().default(0),
  createdAt: at('created_at').notNull().defaultNow(),
  startedAt: at('started_at'),
  finishedAt: at('finished_at'),
}, (t) => [index('idx_agent_runs_ws_time').on(t.workspaceId, t.createdAt.desc())]);

export const agentRunSteps = pgTable('agent_run_steps', {
  id: uuid('id').defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  stepIndex: integer('step_index').notNull(),
  kind: varchar('kind', { length: 24 }).notNull(), // llm / tool / usage
  tool: text('tool'),
  inputSummary: text('input_summary'),
  outputSummary: text('output_summary'),
  tokens: integer('tokens'),
  durationMs: integer('duration_ms'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_agent_run_steps_run').on(t.runId, t.stepIndex)]);
```

### E.4 `src/db/schema/notifications.ts`

```ts
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users, workspaces } from './auth.ts';

const at = (n: string) => timestamp(n, { withTimezone: true });

export const notifications = pgTable('notifications', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  type: varchar('type', { length: 40 }).notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  readAt: at('read_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_notifications_user_time').on(t.userId, t.createdAt.desc())]);

export const notificationPreferences = pgTable('notification_preferences', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  emailTransactional: boolean('email_transactional').notNull().default(true),
  emailMarketing: boolean('email_marketing').notNull().default(false),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

export const mailOutbox = pgTable('mail_outbox', {
  id: uuid('id').defaultRandom().primaryKey(),
  toEmail: text('to_email').notNull(),
  subject: text('subject').notNull(),
  template: varchar('template', { length: 60 }).notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  status: varchar('status', { length: 12 })
    .$type<'pending' | 'sending' | 'sent' | 'failed'>().notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  sendAfter: at('send_after').notNull().defaultNow(),
  sentAt: at('sent_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_mail_outbox_pending').on(t.status, t.sendAfter)]);
```

### E.5 `src/db/schema/invitations.ts`

```ts
import { index, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users, workspaces } from './auth.ts';

const at = (n: string) => timestamp(n, { withTimezone: true });

export const invitations = pgTable('invitations', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id),
  email: text('email').notNull(),
  role: varchar('role', { length: 16 }).$type<'admin' | 'editor' | 'viewer'>().notNull().default('editor'),
  tokenHash: text('token_hash').notNull().unique(),
  invitedBy: uuid('invited_by').notNull().references(() => users.id),
  expiresAt: at('expires_at').notNull(),
  acceptedAt: at('accepted_at'),
  acceptedBy: uuid('accepted_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_invitations_ws').on(t.workspaceId)]);
```

### E.6 `src/db/schema/audit.ts`

```ts
import { bigserial, index, inet, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const at = (n: string) => timestamp(n, { withTimezone: true });

export const auditLogs = pgTable('audit_logs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  workspaceId: uuid('workspace_id'),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  ip: inet('ip'),
  userAgent: text('user_agent'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
}, (t) => [index('idx_audit_logs_ws_time').on(t.workspaceId, t.createdAt.desc())]);
```

### E.7 现有表补丁

```ts
// src/db/schema/auth.ts → workspaces 增加 status 列
status: varchar('status', { length: 12 }).$type<'active' | 'suspended'>().notNull().default('active'),
```

### E.8 `src/db/schema/index.ts` 注册

```ts
export * from './billing.ts';
export * from './providers.ts';
export * from './agent.ts';
export * from './notifications.ts';
export * from './invitations.ts';
export * from './audit.ts';
```

### E.9 生成与校验

```bash
npm run db:generate     # 依据 schema 生成 src/db/migrations/0006~0008_*.sql 与 meta/_journal.json
npm run db:migrate      # 应用迁移（或由容器启动时 runMigrations 自动执行）
npm run typecheck:backend
```

> 说明：`bigserial`/`inet` 需 drizzle-orm ≥ 0.41（仓库已有 0.41）。`text().array()` 的数组默认值会生成 `text[]` 列；如遇 drizzle-kit 对数组默认值的告警，改用 `.$defaultFn(() => [])` 或在迁移里保留裸 SQL。

# 上游同步与升级手册（fork 版）

> 上游：https://github.com/nexu-io/openmotion （`main` 分支，Apache-2.0，迭代活跃）
> 本仓库：fork = `humxuan/openmotion`，产品线分支持续跟上游同步。
> 目标：上游每个版本同步过来时，**只在一处解一次冲突**，可重复、可预期。

## 0. 当前仓库状态（先读）

- `origin` = `git@github.com:humxuan/openmotion.git`（你的 fork）；`upstream` = `git@github.com:nexu-io/openmotion.git`。
- **分支模型已就位（2026-12-25）**：
  - `main` = **纯上游镜像**：`main == upstream/main == origin/main == ce1962a7`（05-11 建库，上游 12-24 最新）。
  - `saas` = **产品集成分支**：`ff0e45ca`（含上游全部提交 + 产品提交 + 文档），已推送 `origin/saas`。
- ⚠️ 仓库仍是**浅克隆**（`git rev-parse --is-shallow-repository` = `true`）。对 push / 日常 merge 无碍（共同祖先已足够）；只有当需要完整历史做很久以前的考古/rebase 时才需 `git fetch --unshallow`。
- 上游迭代活跃（基本每天有 PR 合入）。日常只需按第 3 节同步即可。

## 1. 分支模型（关键，决定能否"正常升级"）

```
upstream/main ──▶ main（fork 镜像，只跟上游，不放产品改动）
                      └─▶ saas（产品集成分支，所有 SaaS 改动汇聚于此）
                              ├─▶ feat/xxx（功能分支，PR 回 saas）
                              └─▶ fix/xxx
发布 tag 从 saas 打；main 永远保持与 upstream/main 一致。
```

- **`main` = 上游镜像**：无产品提交，便于随时 `reset --hard upstream/main`。
- **`saas` = 产品线**：蓝图（`docs/saas/SAAS-BLUEPRINT.md`）的落地都进这里。
- **feature 分支**：每个 PR 从 `saas` 切出，合回 `saas`。

> 如果你坚持把产品改动放在 `main` 上，就必须每次 `rebase upstream/main` 且永不 force-push 共享分支之外的人——单人项目可以，团队会出事。**推荐上面这套 main/saas 分离。**

## 2. 首次配置（已完成，保留作重装参考）

> 状态：**已完成**。`main` 已是纯上游镜像，`saas` 为产品分支。下列命令仅用于重装/换机时复现，不要在日常重复执行。

> ⚠️ 顺序很重要：本仓库的 `main` 上带着 fork 的产品提交（`.env.local`、`package.json`、Studio 改动等）。**必须先把 `saas` 建在当前 fork 提交上，再把 `main` 重置为上游镜像**；否则 `saas` 会变成纯上游、丢掉产品代码。

```bash
# 2.0 安全备份（当前分支在 fork 提交上；出问题可回退）
git branch backup/pre-sync 2>/dev/null || true

# 2.1 加/确认 upstream 远程（已加过可跳过）
git remote add upstream https://github.com/nexu-io/openmotion.git 2>/dev/null || true

# 2.2 补全浅克隆历史（仓库约 1GB，耐心等待）
git fetch --unshallow origin      # 若 origin 不可用：git fetch --unshallow upstream
git fetch upstream --tags

# 2.2b 若 unshallow 太慢/中断：用增量深度方式也能合并（共同祖先通常只差几个提交）
#   git fetch --depth=100 upstream main:refs/remotes/upstream/main
#   git merge-base HEAD upstream/main   # 确认存在共同祖先再 merge

# 2.3 先把产品分支建在当前 fork 提交上（关键：务必在重置 main 之前）
git checkout -b saas              # 若已存在则：git checkout saas

# 2.4 现在把 main 重置为上游镜像并推送（saas 已保住产品提交，不会丢）
git checkout main
git reset --hard upstream/main
git push origin main --force-with-lease

# 2.5 把最新上游合进产品分支（首次同步；冲突在这一步解一次）
git checkout saas
git merge upstream/main
git push -u origin saas

# 2.6 记住冲突解法，下次同类冲突自动套用
git config rerere.enabled true
git config rerere.autoupdate true
```

## 3. 每次同步上游（常规动作）

```bash
git fetch upstream --tags
git log --oneline saas..upstream/main        # 先看上游这版改了什么
git checkout saas
git merge upstream/main                      # merge，不 rebase，保持团队共享历史
# 解决冲突 → 记入 docs/saas/PATCH_LEDGER.md
npm ci
npm run check && npm run typecheck:backend && npm run typecheck:studio
npm test && npm run build:studio
# 跑黄金 e2e：/models/generate、billing 下单/回调、agent run、export
git push origin saas
git tag vX.Y.Z-saas && git push origin vX.Y.Z-saas
```

- **merge 而非 rebase**：`saas` 是共享集成分支，rebase 会改写历史、导致他人分支失联。merge 每版只产生一个合并提交、冲突集中在一处解。
- 若确实想要线性历史且**只有你一个人**：可用 `git rebase upstream/main`，但禁止对已推送的 `saas` 之后的公共分支做。

## 4. 冲突治理规则（把"正常升级"变成现实的核心）

1. **补丁面越小越好**：优先"新增目录/新文件"，尽量不改上游文件；必须改的登记 `PATCH_LEDGER.md`。
2. **不删上游文件，改为禁用**：`AMR_ENABLED=false` 之类开关让它不生效，比直接删文件冲突少得多。
3. **不改核心签名，用扩展点/包装**：例如 `providerId` 用外部注册表 + `PlatformModelGateway` 包装实现，避免改上游 union。
4. **配置分文件**：SaaS env 放 `src/infra/config.saas.ts`，`config.ts` 只加一行合并。
5. **迁移解耦（必须）**：SaaS 的表/迁移放独立目录 `src/db/migrations-saas/`（自带 `meta/_journal.json`），启动时 `runMigrations({ migrationsFolder })` 跑两套，**与上游 `src/db/migrations` 的编号序列彻底分开**，永不撞号。
6. **Studio 走 overlay**：少改上游组件内部，用 `studio/src/saas/` 适配层 + feature flag，冲突收敛到少数入口。
7. **被上游重命名的补丁文件**：更新补丁到新路径（记入 Ledger），而不是每次重新发明。

## 5. 同步后自检清单

- [ ] 若需完整历史：`git rev-parse --is-shallow-repository` = `false`（当前合并场景允许保持 `true`）
- [ ] `git log --oneline saas..upstream/main` 已审阅
- [ ] `docs/saas/PATCH_LEDGER.md` 每条补丁已复核（被上游吸收的删登记）
- [ ] `npm run check` / `typecheck:backend` / `typecheck:studio` / `test` / `build:studio` 全绿
- [ ] 黄金 e2e：生成 / 计费下单+回调 / agent run / 导出 MP4 各跑通
- [ ] 品牌/外链扫描：`rg "open-design.ai|releases.open-design" src shared gateway studio scripts` 仅剩允许项
- [ ] 新 tag 已打并推送

## 6. 诚实结论

- **按现在这份蓝图原样落（8.2 改 20+ 文件、8.3 删一批），不能"自动升级"**：每次同步都要人工解冲突，且随上游迭代变难。
- **先按第 4 节把补丁面收紧、迁移解耦后，可以做到"可控升级"**：每版冲突收敛到少数装配点，几十分钟到半天。
- 想进一步逼近"零冲突"，走蓝图第 13 节的 SaaS 独立服务（BFF）方向。

## 7. 自动跟踪（可选，防止错过上游）

- 用 GitHub fork 的 "Sync fork" 按钮或定时任务 `git fetch upstream` 检查落后提交数；
- 建议在 CI 加一个只读 job：定时 `git fetch upstream --tags && git rev-list --count main..upstream/main`，超过阈值就提醒。

## 8. 常见问题（FAQ）

### Q1 推送报 `Connection to github.com closed by remote host`，很久推不上去

**先排除"是不是仓库太大"。** 大部分情况要推的只有几 KB~几百 KB：

```bash
git rev-list --objects origin/main..saas \
  | git cat-file --batch-check='%(objectsize)' | awk '{s+=$1} END{print s" bytes"}' 2>/dev/null || true
```

若 `ssh -T git@github.com` 能返回 `Hi <user>! You've successfully authenticated`，说明**认证没问题，问题在客户端 SSH 传包阶段**。

- 常见根因：**SourceTree 内置 git/ssh**（`%LOCALAPPDATA%\Atlassian\SourceTree\git_local`）不稳定，传包时被远端关闭；该 ssh 在部分机器上会直接崩（`NtCreateDirectoryObject ... 0xC0000022`）。你那条带 `--no-optional-locks`、`-c diff.mnemonicprefix=false` 的命令就是 SourceTree GUI 生成的，走的就是它。
- 解决一：SourceTree → `工具 → 选项 → Git` 改用**系统 Git**（`E:\Git\cmd\git.exe`，SSH 指向 `E:\Git\usr\bin\ssh.exe`）。
- 解决二：直接用系统 Git 命令行推（本仓库实测秒推成功）：

  ```powershell
  $env:GIT_SSH_COMMAND='E:/Git/usr/bin/ssh.exe'
  E:\Git\cmd\git.exe push --set-upstream origin saas:saas
  ```

- 若 22 端口被限速/断连，改走 443：

  ```text
  # ~/.ssh/config
  Host github.com
    HostName ssh.github.com
    Port 443
    User git
  ```

  验证：`ssh -T -p 443 git@ssh.github.com` → `Hi <user>! ...`

### Q2 HTTPS 报 `Recv failure: Connection was reset`

- 优先用 SSH（22 或 443）；公司网关/代理下 HTTPS 常被重置。
- 必须用 HTTPS 时：配好代理，或 `git config --global http.postBuffer 524288000`（仅 HTTPS 生效）。

### Q3 推送前必须先 `unshallow` 吗？

- 不需要。推送不要求完整历史，**浅克隆也能推**（本仓库 3 个提交、压缩 ~20KB 就推成功）。
- 但**合并上游**要求 fetch 到与上游的共同祖先，见 §2。

### Q4 `--tags` 很慢或失败

- 先确认有没有 tag：`git tag`。没有 tag 时 `--tags` 是空操作。
- 若 tag 多且大，先只推分支：`git push origin saas:saas`，tag 之后单独 `git push origin <tag>`。

# GitBoard Issue 修复工作流

从 Issue 到合并的全流程规范。配套自动化：`scripts/issue-flow.sh`（依赖 `git` + `gh`）。

```
Issue ──► 分支 issue-N-slug ──► 逐个提交(Refs #N) ──► 测试全绿 ──► PR(Closes #N) ──► squash 合并
            gh issue develop      git commit            typecheck+test   gh pr create     GitHub 自动关闭 Issue
```

## 1. 分支

| 规则 | 说明 |
|---|---|
| 命名 | `issue-<N>-<slug>`，如 `issue-1-long-path-open-folder` |
| 来源 | 一律从 `main` 切出，通过 `gh issue develop` 创建（远端同步创建 + Issue 挂关联分支） |
| 一个 Issue 一个分支 | 分支与 Issue 一一对应；slug 用 Issue 标题的英文关键词，全中文标题可省略（仅 `issue-N`） |

## 2. Commit

每次提交的 message 末尾**必须**带 footer 记录归属 Issue：

```
<type>: <中文描述>

Refs #<N>
```

- `<type>` ∈ fix / feat / refactor / test / docs / chore
- **用 `Refs` 而非 `Fixes`/`Closes`**：commit 只负责记录归属，不触发关闭（closing keyword 写进 commit 会因 cherry-pick、变基等产生误关闭）；关闭 Issue 统一由 PR body 负责（见下）
- 一次提交涉及多个 Issue 时写多行：`Refs #1`、`Refs #2`
- 提交前本地测试通过是硬性门槛（`npm run typecheck && npm run test`）

## 3. Pull Request

- **标题**：单 Issue → `fix: #<N> <Issue标题>`；多 Issue → `fix: #<N1> #<N2> ...`
- **Body 必须列出全部修复的 Issue**（每行一条 closing keyword，合并进 `main` 时 GitHub 自动关闭）：

```markdown
## 关联 Issue

Closes #1 长路径下，打开文件夹不可用
Closes #2 快速笔记：右键在资源管理器中打开无效

## 验证

- [x] npm run typecheck
- [x] npm run test（118 个用例全绿）
```

- 一个 PR 包含多个 Issue 的做法：**用第一个 Issue 的分支作为 PR 分支**，后续 Issue 的修复提交直接堆在该分支上（commit footer 各自 `Refs` 对应 Issue）。Issue 页面的"关联分支"只挂主 Issue，其余 Issue 由 PR body 的 `Closes` 关闭，效果一致
- 测试通过后才允许建 PR（脚本默认强制执行）

## 4. 合并

- 一律 **squash merge**：`main` 上每个 PR 只留一个干净提交，PR 标题作为 commit 标题
- 合并后删除分支、切回 `main` 并拉取
- Issue 的关闭由 GitHub 在合并瞬间自动完成，无需手动 `gh issue close`

## 5. 命令速查

```bash
# 开始修复 Issue 3（创建分支+挂关联+切换）
scripts/issue-flow.sh start 3 quick-note-open-in-explorer

# 提交（Refs #3 自动附加；多 Issue 单 PR 时显式指定号）
scripts/issue-flow.sh commit "fix: 修复右键菜单定位"          # → Refs #3（取自分支名）
scripts/issue-flow.sh commit "fix: 统一路径处理逻辑" 3 4     # → Refs #3、Refs #4

# 测试通过后建 PR（自动跑 typecheck+test，自动扫描 Refs 生成 Closes 列表）
scripts/issue-flow.sh pr                       # 标题自动生成
scripts/issue-flow.sh pr "fix: 路径与资源管理器打开" --skip-test

# 合并（squash + 删分支 + 回 main；合并结果以 GitHub API 为准，本地同步失败自动改走 SSH 443）
scripts/issue-flow.sh merge

# 无人值守开工自检（网络、登录、门禁模式、市场查询、工作区状态）：全部通过退出码为 0
scripts/issue-flow.sh preflight
```

> 注：`git commit` 若被 Mimosa 安全门禁拦截，按其提示处理高危项后重试，`--no-verify` 无效。
>
> **推送不在脚本里，也不应放进去**：Mimosa 的 Git 门禁按 Bash 命令文本识别 `git push` 才触发扫描，把推送封装进脚本等于绕过安全扫描。推送一律直接执行 `git push`，配方见 §6。
>
> 脚本里会拉起本地 git 的 `gh` 调用（`start` 的 `gh issue develop`、`merge` 的 `gh pr merge`）一律经 `gh_git`，带时长上限与低速中断（#140）：本机到 github.com 的 HTTPS 典型故障是低速挂住而不是立刻失败，不设上限的话「失败才回退 SSH 443」永远等不到，无人值守会卡死在这两步。

## 6. 完整交付：从 Issue 到市场发布

「完整工作流 / 完整开发交付 / 打包发布」指从需求一路做到插件市场上架。每段结束时把当前状态（分支、PR、提交号、下一步）写进项目记忆，会话中断后才能从断点续跑。

| 段 | 做什么 | 完成标志 |
|---|---|---|
| 0 开工 | `scripts/issue-flow.sh preflight`；`git fetch` 后看有无与本次改动重叠的开放 PR | 自检退出码 0 |
| 1 需求与方案 | 需求整理成 Issue（对话里提出的需求也要建），验收标准可判定 | Issue 存在 |
| 2 开发与评审 | `issue-flow.sh start` → 实现 → 单测 / harness / 实机 → **独立评审代理审查，发现逐条复核** | typecheck 与 test 的退出码为 0 |
| 3 PR 与合并 | `issue-flow.sh commit` → `git push`（见下）→ `issue-flow.sh pr` → `issue-flow.sh merge` → 比较合并后的 `origin/main^{tree}` 与测过的分支顶端的树，不同才复测 | `gh pr view` 显示 MERGED |
| 4 归档 | 每个 Issue 回写根因 / 方案 / 逐条测试结果；跟进项新开标题以【ZCODE】开头的 Issue | 评论链接 |
| 5 发版 | 见下「发版步骤」 | 市场显示新版本 |

**推送配方**（HTTPS 不通时改走 SSH 443，不改 remote 配置）：

```bash
branch=$(git branch --show-current)
git push -u origin "$branch" \
  || GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=20" \
     git push ssh://git@ssh.github.com:443/Emon9426/VSCodeGitGUI.git "HEAD:refs/heads/$branch"
```

经 SSH 推送后远端跟踪引用不会自动更新，需要时手动同步一次（`issue-flow.sh merge` 的同步已内置这一回退）：

```bash
git fetch ssh://git@ssh.github.com:443/Emon9426/VSCodeGitGUI.git "+refs/heads/main:refs/remotes/origin/main"
```

**发版步骤**（分支名 `chore-bump-X-Y-Z`；仓库没有 CHANGELOG，不要新建）：

1. 合并后的 `main` 上 `npm run typecheck && npm run test` 为绿。
2. `git switch -c chore-bump-X-Y-Z`，`npm version X.Y.Z --no-git-tag-version`（同时更新 `package.json` 与 `package-lock.json`；功能升 minor、修复升 patch，必须高于市场最新版本）。
3. `npm run build && npm run package`，然后做**打包审计**——列出 vsix 条目：
   - 不得出现 `extension/src/`、`test/`、`node_modules/`、`.vscode/`、`docs/`、`scripts/`、`prototype/`、`.zcode/`、`.mimosa/`、`.github/`、`AGENTS.md`；
   - 必须有 `extension.vsixmanifest`、`extension/package.json`、`extension/out/extension.js`、`extension/readme.md`、`extension/license*`；
   - 条目名不得含非 ASCII 字符；不得套 vsix。
4. `git add package.json package-lock.json && git add -f gitboard-X.Y.Z.vsix`，`issue-flow.sh commit "chore: 版本号 A → B（PR #… 的打包版本，附 gitboard-B.vsix）" <Issue 号…>`，推送，`issue-flow.sh pr`，`issue-flow.sh merge`。
5. `gh release create vX.Y.Z --target <main 顶端提交> --title "GitBoard vX.Y.Z" --notes-file <发版说明> gitboard-X.Y.Z.vsix`——**不能是草稿**（发布工作流只有只读权限，下载不到草稿附件）。
6. `gh workflow run publish.yml --ref main -f tag=vX.Y.Z`，用 `gh run list --workflow publish.yml --event workflow_dispatch --limit 1` 找到新的运行并 `gh run watch <id> --exit-status`。
7. `npx vsce show EmonZhang3438.gitboard --json` 核对市场最新版本。**发布后约 7 分钟内市场仍显示旧版本是索引延迟**：每次间隔 60 秒，至少查 10 次再下结论。

## 7. 无人值守

用户要求「完整工作流 / 无人值守 / 打包发布」时，由会话代理直接执行 §6 的六段，**不在需求、方案、合并、发版处停下来等确认**，只在下面的停止条件处停下并汇报。

**开工前必须满足**（`issue-flow.sh preflight` 检查）：

- 工作区干净，存量改动都已提交并推送；
- GitHub API 可达，HTTPS 与 SSH 443 至少一条通（HTTPS 只低速挂住时，`start` / `merge` 会在各自的时间上限内自动改走 SSH 443）；
- Mimosa Git 门禁为只报告模式（`MIMOSA_GIT_GATE_MODE=warn`；未设置时执行 `setx MIMOSA_GIT_GATE_MODE warn` 后重启 ZCode）；
- 市场最新版本可读；
- 没有与本次改动重叠的开放 PR（提醒项，合并前判断）。

**过程中的固定动作**：

- 测试是否通过只看命令退出码。接了 `| tail`、`| head` 之类管道时取 `PIPESTATUS[0]`，且管道之后不能先插入别的命令再取。
- 每段结束把进度写进项目记忆。
- 被安全门禁拦截时按提示改写代码；改不了的误报用 Mimosa 文档里的开关解决，不用脚本中转、换执行通道等办法绕过。
- 不可逆动作之前（合并、发布），先核对对象正是自己验证过的那个提交。

**停止条件**（出现即停下并汇报，不自行决定）：

1. 测试不绿，且在本次改动范围内修不好；
2. 本次改动引入了真实的高危安全问题（不是已知误报）；
3. 需要改变对外行为才能继续的决策（例如删配置项、改接口），而用户没有交代过；
4. 需要用户提供凭据、重启宿主，或两条网络通道都不通；
5. 与用户自己的开放 PR 冲突，或合并结果无法经 API 确认。

# 合并上游新版本（FJLEGEND fork 操作手册）

本 fork 基于 [`fan56/dsh-orchestrator`](https://github.com/fan56/dsh-orchestrator)（npm 原包 `@aiwayds/dsh-orchestrator`），保留三项本地补丁与独立包名 `@fjlegend/dsh-orchestrator`。上游发新版时按本手册执行，尽量小步合并，不要攒多个版本。

## 0. 原则

- **小步跟版**：每次上游发版就合一次；冲突量随跨度增长，攒多了容易撞上上游重构你的挂载点。
- **数据契约不变**：loader row id `dsh-orchestrator`、路由 `/api/dsh-orchestrator/*`、会话记录类型 `plugin:dsh-orchestrator/*`、配置快照文件名不要改。
- **补丁只留在少数文件**：`client/index.js`、`src/projection.ts` / `src/types.ts`、`src/upgrade-rpc.ts` 及身份文件。改动文件头部保留 `Modified by FJLEGEND ... See NOTICE` 注释。
- **只打 `fjlegend-*` tag**：本 fork 的发布工作流默认关闭（需显式设置仓库变量 `FJLEGEND_PUBLISH_NPM=true` 才会发布 npm），但仍不要推 `v*` tag，以免误触发。

## 1. 准备

```powershell
git status --short            # 工作区必须干净
git remote -v                 # origin = FJLEGEND/dsh-orchestrator, upstream = fan56/dsh-orchestrator
$node = 'D:\RuanJian\dsh\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$pnpm = 'D:\RuanJian\dsh\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
```

先看上游最新 tag 和变更摘要：

```powershell
git ls-remote --tags upstream 'refs/tags/v*'
# 或用 GitHub API（github.com 直连不通时）
Invoke-RestMethod 'https://api.github.com/repos/fan56/dsh-orchestrator/tags?per_page=10' | Select-Object name
Invoke-WebRequest 'https://raw.githubusercontent.com/fan56/dsh-orchestrator/vX.Y.Z/CHANGELOG.md'
```

## 2. 拉取上游提交

### 2.1 首选：直连 git fetch

```powershell
git fetch upstream tag vX.Y.Z
git merge --no-commit --no-ff vX.Y.Z
```

若 github.com 超时或连接被重置，而浏览器 / GitHub API 可访问，通常是本机代理（WinINET）未被 git/curl 使用；可临时带上系统代理：

```powershell
git -c http.proxy=http://127.0.0.1:10808 fetch upstream tag vX.Y.Z
git -c http.proxy=http://127.0.0.1:10808 push origin main
```

### 2.2 备用：github.com 被重置时用 GitHub API 重建上游树

`api.github.com` 通常仍可访问。下载 vX.Y.Z 的 tarball，在**上一次合并的上游基线提交**（例如 `305fe59` = v1.15.0）之上构造一个树内容等同上游发布的提交，再合并。这样 git 能做正确的三方合并，且 merge-base 仍是真实上游基线。

```powershell
$repo = 'D:\临时对话\dsh-orchestrator-patched'
$base = '305fe59'   # 上一次合并的上游基线提交 SHA
$tmp  = 'D:\临时对话\_upstream-XXXX'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
Invoke-WebRequest "https://api.github.com/repos/fan56/dsh-orchestrator/tarball/refs/tags/vX.Y.Z" -OutFile "$tmp\upstream.tar.gz"
tar -xzf "$tmp\upstream.tar.gz" -C $tmp
$up = (Get-ChildItem -Directory $tmp | Select-Object -First 1).FullName

$env:GIT_DIR = "$repo\.git"
$env:GIT_WORK_TREE = $up
$env:GIT_INDEX_FILE = "$tmp\index"
git read-tree --empty
git add -A
$tree = git write-tree
$commit = git commit-tree $tree -p $base -m 'upstream vX.Y.Z'
Remove-Item Env:GIT_DIR, Env:GIT_WORK_TREE, Env:GIT_INDEX_FILE
git -C $repo merge --no-commit --no-ff $commit
```

注意：这样产生的父提交是合成的（SHA 与上游真实提交不同），但树完全一致；后续直连 `git fetch upstream` 后依然能正确找出 merge-base。在 commit message 里说明即可。

## 3. 冲突解决顺序

1. **`package.json`**：几乎必冲突。保留 fork 身份 `name: "@fjlegend/dsh-orchestrator"`、fork 的 `description`、仓库地址；`version` 升到上游新版本号；上游新增的 `dependencies` / `devDependencies` / `files` 要并进来。
2. **`client/index.js`**：逐 hunk 核对，不要整段选 ours/theirs。三个 fork 补丁点必须并存：
   - `mutePhaseReplies()` / `DOCK_CSS`：保留原生 reasoning 行可见；
   - `upstreamChipOf()` / `upstreamLatest` 等字典：原包更新徽标；
   - `reworkRateOf()` / `data-metric="rework"` / `data-role="rework-rate"`：返工率。
3. **`src/index.ts`、`src/projection.ts`、`src/types.ts`、`src/upgrade-rpc.ts`**：
   - 用 `git diff <上次基线>..HEAD -- <file>` 区分「fork 补丁」与「上游改动」；
   - `ORCHESTRATOR_PLUGIN_ID` / `definitionId` / 错误提示里的包名必须保持 `@fjlegend/dsh-orchestrator`；
   - 投影 `stateVersion` 必须 >= 17（返工计数器）。
4. 其余文件一般直接接受上游；检查是否出现 `@aiwayds/dsh-orchestrator` 身份泄漏（留作原包检查常量的除外）。

## 4. 基线升级清单（每次必做）

| 位置 | 改动 |
|---|---|
| `src/upgrade-rpc.ts` | `UPSTREAM_BASELINE_VERSION` 升到新上游版本 |
| `package.json` | `version` 升到新版本 |
| `LOCAL-PATCH.md` | 开头基线版本、原包检查段里的基线、回滚命令里的 `@aiwayds/dsh-orchestrator@<版本>`、验证结果 |
| `NOTICE` | `Original project ... vX.Y.Z` 与 `Modifications made ... relative to upstream vX.Y.Z` |
| `README.md` / `README.zh-CN.md` | Fork notice 里的基线版本与自动检查说明 |
| `detail/DETAIL.md` / `detail/DETAIL.zh-CN.md` | 基线版本 |
| `CHANGELOG.md` | 在上游条目下补 `### Fork` 说明 |

同时检查上游是否已经原生实现了某项 fork 补丁；若已实现，删除对应补丁并更新文档，减少维护面。

## 5. 验证

```powershell
& $node $pnpm install --frozen-lockfile --ignore-scripts
& $node $pnpm run build
& $node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
& $node --test "lib/test/*.test.js"
```

当前基线：**828 通过 / 4 失败 / 3 跳过**。4 项失败是上游在 Windows 下的已知环境失败，与补丁无关：

- `git-inspect.test.js` ×2：假定 macOS git 路径（`/opt/homebrew/bin` 等）；
- `opentui-tierb.test.js` ×1：Windows 盘符 ESM URL 处理；
- `planner-store.test.js` ×1：符号链接 EPERM。

任何超出这 4 项的失败都视为合并回归。重点看 `client.test.js`（310）、`projection.test.js`（46）、`upgrade-rpc.test.js`（29）三套 fork 补丁守卫测试。

## 6. 提交、打标与部署

```powershell
git add -A
git commit -m "Merge upstream vX.Y.Z into @fjlegend/dsh-orchestrator"
git tag fjlegend-X.Y.Z
git push origin main
git push origin fjlegend-X.Y.Z      # 不要加 --follow-tags / --tags
```

本地 DSH 是 `link:D:\临时对话\dsh-orchestrator-patched`，Host 端新代码需刷新或重启 DSH 才加载；`client/index.js` 改动可由客户端 HMR 重新加载。

# @fjlegend/dsh-orchestrator

这是基于 [`fan56/dsh-orchestrator`](https://github.com/fan56/dsh-orchestrator) `v1.15.0` 的独立 fork（Apache-2.0）。本仓库使用独立包名 **`@fjlegend/dsh-orchestrator`**，由 FJLEGEND 维护。

合规声明：许可证全文见 [LICENSE](LICENSE)；版权归属与修改摘要见 [NOTICE](NOTICE)。对上游文件的修改均带有修改声明，源码文件顶部注释指向 NOTICE。

## 本 fork 改了什么

除包身份外，本 fork 有两项功能改动：

1. **Orchestrator 阶段保留 DSH 原生 Think / 思考行**（让完整思考与 DSH 内置翻译可用）。
2. **自动检查原包更新**：插件设置页打开时会自动请求 npm 上原包 `@aiwayds/dsh-orchestrator` 的 `latest`，与 fork 基线 `UPSTREAM_BASELINE_VERSION`（当前 `1.15.0`）比较，在设置页头部显示「原包 v1.15.0 · 已是最新」或「原包 v1.15.0 → vX.Y.Z」徽标。它和本包自己的更新检查共用 `upgrade-rpc` 的一次 `check` 请求（`upstream` 字段），只读查询 npm registry，不会自动安装或修改任何东西。

### 原生思考显示的实现位置

- `client/index.js` `mutePhaseReplies()`：
  - 不再标记 `data-chat-group-part="reasoning"` 的 `assistant-step` 行；
  - 回复行（`response`）和 `tool-call` 行仍按原逻辑静音，避免和阶段卡片重复；
  - `[data-step-process]` 分组只有在**不包含 reasoning 行**时才隐藏；含 reasoning 行的分组保持可见，否则会连带把原生 Think 行藏掉。
- `client/index.js` `DOCK_CSS`：隐藏规则去掉 `[data-orchestrator-muted][data-chat-group-part="reasoning"]`，保留 response、tool-call、step-process 三项。
- `src/test/client.test.ts`：更新静音相关断言，新增「含 reasoning 的混合分组保持可见、仅含工具的分组仍隐藏」等用例。
- `src/upgrade-rpc.ts` / `client/index.js`：`check` 增加 `upstream: { name, baseline, latest, updateAvailable }`（`UPSTREAM_PACKAGE_NAME = '@aiwayds/dsh-orchestrator'`、`UPSTREAM_BASELINE_VERSION = '1.15.0'`）；原包查询与本包查询互相独立，本包未发布 npm 时仍能显示原包状态，原包查询失败时只是隐藏原包徽标、不影响本包检查。`src/test/upgrade-rpc.test.ts` 与 `src/test/client.test.ts` 已补相应用例。
- 包身份改为 `@fjlegend/dsh-orchestrator`：`package.json`、`cordis.patch.yml`、客户端 bundle id / `ROW_KEY`、OpenTUI `PLUGIN_ID`、Host 的 `ORCHESTRATOR_PLUGIN_ID` / `definitionId`、自更新包名、脚本与文档。

### 为兼容已有会话/配置而保留的内部标识

- Loader row id 仍是 `dsh-orchestrator`（`cordis.patch.yml`）。因此旧 profile 的 `- id: dsh-orchestrator` 配置覆盖可以直接沿用。
- 路由 `/api/dsh-orchestrator/*`、会话记录类型 `plugin:dsh-orchestrator/*`、设置命名空间与 `dsh-orchestrator.config.json` 快照文件名保持不变。这些是已有会话与 profile 的数据契约，改了会让旧记录和配置失效。
- 运行时依赖 `@aiwayds/dsh-jev-core` 保留原名（它属于上游作者的另一个包）。

## 已验证

- `node --check client/index.js` 通过。
- `tsc --noEmit -p tsconfig.json` 通过。
- `node --test lib/test/client.test.js`：306/306 通过（含原包更新徽标用例）。
- `node --test lib/test/upgrade-rpc.test.js`：29/29 通过（含原包更新与独立失败隔离用例）。
- 全量 `node --test "lib/test/*.test.js"`：819 项中 812 通过，4 项为上游在 Windows 下的已知环境失败（`git-inspect` 假定 macOS git 路径、`opentui` ESM URL 处理、`planner-store` 符号链接 EPERM），与改动无关。

## 构建与测试

DSH 桌面版自带 Node 24.22.3 和 pnpm 11.28.5；本机可直接用：

```powershell
$node = 'D:\RuanJian\dsh\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$pnpm = 'D:\RuanJian\dsh\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
# 在仓库根目录
& $node $pnpm run build
& $node --test lib/test/client.test.js
```

一般环境：

```bash
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

安装到 DSH（本机 desktop profile 已配置）：

```powershell
D:\RuanJian\dsh\resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add 'link:D:/临时对话/dsh-orchestrator-patched'
```

安装/更新后需要刷新或重启 DSH 让客户端 bundle 重新加载。

## 从旧的本地包迁移

之前本地安装的是同名上游 `@aiwayds/dsh-orchestrator` link。迁移到本仓库时：

1. 从 profile dependencies / `dsh.profile.bundles` 中移除 `@aiwayds/dsh-orchestrator`，加入 `@fjlegend/dsh-orchestrator`（指向本仓库的 link）。
2. 将 profile `cordis.patch.yml` 中 `- id: dsh-orchestrator` 那一行的 `name` 改为 `"@fjlegend/dsh-orchestrator"`；`config` 原样保留。
3. 重启 DSH。

## 回滚

```powershell
# 回到 npm 上的上游版本（包名仍是 @aiwayds/dsh-orchestrator）
D:\RuanJian\dsh\resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add '@aiwayds/dsh-orchestrator@1.15.0'
```

升级前 profile 备份在 `D:\临时对话\dsh-orchestrator-backup-20261225\`；旧 1.14.0 原始 client 在 `D:\临时对话\dsh-orchestrator-1.14.0-client-index.js.bak`。

## 注意

- Executor 设为 `low` 时命令网关返回的 reasoning 文本是 `" "`，这是模型/网关输出，与本补丁无关；如需 Executor 可读思考，请调高其 reasoning effort 或换模型。
- 合并上游新版本时在 fork 内 rebase/merge，并重新验证本补丁与包名引用。
- 合并上游新版本后，把 `src/upgrade-rpc.ts` 里的 `UPSTREAM_BASELINE_VERSION` 改成新基线，设置页才能正确显示「已是最新」。

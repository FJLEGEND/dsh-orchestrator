<div align="center">
  <img src="icon.svg" width="72" height="72" alt="Orchestrator 图标">
  <h1 align="center">@fjlegend/dsh-orchestrator</h1>
  <p><strong>强模型想，便宜模型写。</strong><br>给 DeepSeek Harness 的 planner → executor → review 循环。</p>
  <p>
    <a href="https://github.com/FJLEGEND/dsh-orchestrator/blob/main/package.json"><img src="https://img.shields.io/badge/license-Apache--2.0-2f6f4f" alt="License: Apache-2.0"></a>
  </p>
  <p><a href="README.md">English</a> | 简体中文</p>
</div>

> **Fork 说明**：本项目是基于 [fan56/dsh-orchestrator](https://github.com/fan56/dsh-orchestrator) `v1.15.0` 的独立维护分支，包名为 `@fjlegend/dsh-orchestrator`，遵循原项目的 Apache-2.0 许可。原项目及其内容归原作者所有。许可证全文见 [LICENSE](LICENSE)，归属与修改声明见 [NOTICE](NOTICE)。
>
> 与上游相比，本分支在 Orchestrator 阶段保留 DSH 原生的 Think / 思考行，因此可以展开查看完整思考并使用 DSH 内置的「思考过程翻译」；回复与工具调用行仍由阶段卡片承载。其余功能与上游一致。

## 功能亮点

- **保留原生完整思考与内置翻译。** Orchestrator 阶段不再隐藏 DSH 原生 Think 行；回复和工具调用仍折叠到阶段卡片，不重复展示。
- **自动检查原包更新。** 打开插件设置页时会额外查询 npm 上原包 `@aiwayds/dsh-orchestrator` 的 `latest`，与当前 fork 基线（1.15.0）比较；有新版本时显示「原包 v1.15.0 → v新版本」，不用手动去 npm 查。
- **返工率一眼可见。** 底部 Orchestrator 状态条会显示「返工 3/4 · 75%」，打开「详情 → Activity」可看到「返工率 75%（返工 3 次 / 交接 4 次）」。口径：当前激活内每次 Planner→Executor 交接算一轮，首轮不算返工，之后 `reviewRound > 0` 的再交接算返工。
- **贵模型只动脑，执行交给便宜模型。** Planner 不跑命令、不写文件（可写长期记忆），只负责阅读、提问、写计划并评审；文件、命令、测试由 Executor 执行。
- **每份计划都过评审。** 干完由 Planner 对照计划验收，不合格自动打回重做——默认最多 10 次，硬上限 20 次。
- **动手前先把需求问清。** 访谈类技能（grilling、domain modeling、wayfinder）让 Planner 先问明白「到底要什么」，再写计划。
- **「完成」要拿证据说话。** 计划要求证据时，Executor 必须留下证据文件，并在报告里引用。
- **多套模型组合，一条命令切换。** 存好 planner/executor 搭配，用 `/orchestrator on <名>` 切换，不用来回改设置。
- **额度一眼可见。** 可选的 dock 芯片显示各用量窗口的剩余额度，按最差的一档着色。
- **每个工作区一套配置。** 按工作区覆盖模型路由与循环上限，改完即存，没有「保存」按钮。
- **可选的决策层，默认全关。** 需要时让一个快速的决策模型帮你分类、预筛、判断目标；全关时零决策调用，循环行为与之前完全一致。

## 演示

<video src="https://github.com/user-attachments/assets/704f211c-4f4d-440b-8011-40a039b63808" controls muted loop playsinline></video>

[观看完整演示视频](https://github.com/user-attachments/assets/704f211c-4f4d-440b-8011-40a039b63808)

<a href="docs/screenshots/orchestrator-3.png"><img src="docs/screenshots/orchestrator-3.png" width="640" alt="Planner 先向用户提问，再制定计划"></a>

Planner 先提问，再出计划。

<a href="docs/screenshots/orchestrator-2.png"><img src="docs/screenshots/orchestrator-2.png" width="640" alt="Executor 按计划执行任务并汇报进度"></a>

Executor 按计划执行，进度可见。

## 安装

本仓库目前通过 GitHub 分发，尚未发布到 npm。克隆后本地安装：

```bash
git clone https://github.com/FJLEGEND/dsh-orchestrator.git
cd dsh-orchestrator
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile desktop add "link:$(pwd)"
```

Windows 用户把 `link:$(pwd)` 换成仓库绝对路径（例如 `link:D:/path/to/dsh-orchestrator`）；Web 配置将 `--profile desktop` 改为 `--profile web`。也可以直接在 DSH 的插件页添加本地目录。

装完重启应用即可。

## 开启

三种方式任选其一：

| 方式 | 怎么做 |
|---|---|
| 模型选择器 | 选 **Orchestrator** |
| 命令 | 输入 `/orchestrator on`（可带组合名：`/orchestrator on <名>`） |
| 会话模型菜单 | 勾选 **Enable Orchestrator**；取消勾选即回到之前的模型 |

<p align="center"><kbd>你提需求</kbd> → <kbd>Planner 出计划</kbd> → <kbd>Executor 执行</kbd> → <kbd>Planner 评审</kbd> → <kbd>交付</kbd></p>

需求不清楚时，Planner 会先向你提问；评审不通过，就带着意见打回重做。

## 更多细节

- [配置与命令](docs/configuration.zh-CN.md) — 全部配置项、YAML 写法、决策层与埋点、注意事项与开发。
- [技术细节](docs/internals.md) — 内置技能与注入、自动保存、快照恢复、组合命名、决策层、goal 轮次。
- [变更记录](docs/changelog-notes.md) — 最近几个版本改了什么。
- [CI 与发布](docs/ci-release.md) — 构建与发布流水线怎么跑。

---

<div align="center">
  <p><sub>Apache-2.0 License · <a href="https://github.com/FJLEGEND/dsh-orchestrator">FJLEGEND/dsh-orchestrator</a> · 基于 <a href="https://github.com/fan56/dsh-orchestrator">fan56/dsh-orchestrator</a></sub></p>
</div>

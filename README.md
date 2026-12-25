<div align="center">
  <img src="icon.svg" width="72" height="72" alt="Orchestrator icon">
  <h1 align="center">@fjlegend/dsh-orchestrator</h1>
  <p><strong>A strong model thinks, a cheap model types.</strong><br>A planner → executor → review loop for DeepSeek Harness.</p>
  <p>
    <a href="https://github.com/FJLEGEND/dsh-orchestrator/blob/main/package.json"><img src="https://img.shields.io/badge/license-Apache--2.0-2f6f4f" alt="License: Apache-2.0"></a>
  </p>
  <p>English | <a href="README.zh-CN.md">简体中文</a></p>
</div>

> **Fork notice**: This is an independently maintained fork of [fan56/dsh-orchestrator](https://github.com/fan56/dsh-orchestrator) at `v1.15.0`, published under the package name `@fjlegend/dsh-orchestrator` and the original Apache-2.0 license. The upstream project and its content remain the property of its original author. See [LICENSE](LICENSE) for the full license text and [NOTICE](NOTICE) for attribution and modification notices.
>
> Compared with upstream, this fork keeps DSH's native Think / reasoning rows visible inside Orchestrator phases, so the complete reasoning and DSH's built-in reasoning translation stay available. Reply and tool-call rows are still collapsed into the phase cards. Everything else matches upstream.

## Highlights

- **Native reasoning and built-in translation preserved.** Orchestrator phases no longer hide DSH's native Think rows; replies and tool calls remain folded into the phase cards, with no duplication.
- **Automatic upstream update check.** Opening the plugin settings page also queries npm's `latest` for the original package `@aiwayds/dsh-orchestrator` and compares it with this fork's baseline (1.15.0). When newer, it shows `upstream v1.15.0 → vX.Y.Z` — no manual npm lookup needed.
- **Rework rate at a glance.** The bottom Orchestrator dock shows `rework 3/4 · 75%`, and Details → Activity shows `Rework rate 75% (3 rework / 4 handoffs)`. Counted per Planner→Executor handoff in the current activation: the first round is not rework; later handoffs with `reviewRound > 0` are.
- **Strong model plans, cheap model works.** The planner does not run commands or write files (it can write long-term memory): it reads, asks, writes the plan and reviews. Files, commands and tests are carried out by the executor.
- **Every plan is reviewed.** The planner checks the result against the plan and sends it back when it is not good enough — up to 10 send-backs by default, 20 at most.
- **Requirements first.** Interview-style skills (grilling, domain modeling, wayfinder) make the planner pin down what is actually wanted before any code moves.
- **"Done" needs evidence.** When a plan asks for proof, the executor must leave evidence files and cite them in its report.
- **Several model combinations.** Keep a set of planner/executor pairs and switch with `/orchestrator on <name>` — one command, no settings trip.
- **Quota at a glance.** An optional dock chip shows how much of each usage window is left, colored by the worst one.
- **Per-workspace settings.** A workspace can override the model routes and loop limits, and every settings change saves itself.
- **Optional decision layer, off by default.** Switch on a fast decision model to classify, pre-screen and judge goals; with every switch off there are zero decision calls and the loop behaves exactly as before.

## Demo

<video src="https://github.com/user-attachments/assets/704f211c-4f4d-440b-8011-40a039b63808" controls muted loop playsinline></video>

[Watch the demo video](https://github.com/user-attachments/assets/704f211c-4f4d-440b-8011-40a039b63808)

<a href="docs/screenshots/orchestrator-3.png"><img src="docs/screenshots/orchestrator-3.png" width="640" alt="The planner asks the user questions before writing a plan"></a>

The planner asks first, then plans.

<a href="docs/screenshots/orchestrator-2.png"><img src="docs/screenshots/orchestrator-2.png" width="640" alt="The executor carries out the plan and reports progress"></a>

The executor works through the plan.

## Install

This repository is distributed via GitHub and is not yet published to npm. Clone it and install from the local checkout:

```bash
git clone https://github.com/FJLEGEND/dsh-orchestrator.git
cd dsh-orchestrator
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile desktop add "link:$(pwd)"
```

On Windows, replace `link:$(pwd)` with the absolute path (for example `link:D:/path/to/dsh-orchestrator`); for the Web profile use `--profile web` instead of `desktop`. You can also add the local directory from DSH's Plugins page.

Restart the app after installing.

## Turn it on

Any one of three ways:

| Where | What to do |
|---|---|
| Model picker | Pick **Orchestrator** |
| Command | Run `/orchestrator on` (or `/orchestrator on <name>` for a named combination) |
| Session model menu | Tick **Enable Orchestrator**; unticking it returns to the model you had before |

<p align="center"><kbd>You describe the task</kbd> → <kbd>Planner writes a plan</kbd> → <kbd>Executor carries it out</kbd> → <kbd>Planner reviews</kbd> → <kbd>Delivered</kbd></p>

If the requirement is unclear, the planner asks you questions first; if the review fails, the work goes back for another round.

## More details

- [Configuration and commands](docs/configuration.md) — every setting, the YAML form, the decision layer and telemetry, notes and development.
- [Internals](docs/internals.md) — bundled skills and injection, autosave, snapshots, combinations, the decision layer, goal rounds.
- [Changelog notes](docs/changelog-notes.md) — what changed in recent releases.
- [CI and release](docs/ci-release.md) — how the build and publish pipelines work.

---

<div align="center">
  <p><sub>Apache-2.0 License · <a href="https://github.com/FJLEGEND/dsh-orchestrator">FJLEGEND/dsh-orchestrator</a> · based on <a href="https://github.com/fan56/dsh-orchestrator">fan56/dsh-orchestrator</a></sub></p>
</div>

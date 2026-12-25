> **FJLEGEND fork**: An independent fork of [fan56/dsh-orchestrator](https://github.com/fan56/dsh-orchestrator) at `v1.16.0`, under the Apache-2.0 license. It keeps DSH's native Think rows visible inside Orchestrator phases for complete reasoning and DSH's built-in reasoning translation; everything else matches upstream.

![Orchestrator feature preview](preview.svg)

A planner → executor → review loop for dsh: a strong model plans and reviews, a cheap model does the work.

## Highlights

- **A strong model thinks, a cheap model types.** The planner does not run commands or write files (it can write long-term memory): it explores, asks, writes the plan and reviews. Files, commands and tests are carried out by the executor.
- **Every plan is reviewed.** The planner checks the result against the plan and sends it back when it is not good enough — up to 10 send-backs by default, 20 at most.
- **Requirements come first.** Interview-style skills (grilling, domain modeling, wayfinder) make the planner pin down what is actually wanted before any code moves.
- **"Done" needs evidence.** When a plan asks for proof, the executor must leave evidence files and cite them in its report.
- **Several model combinations.** Keep a set of planner/executor pairs and switch with `/orchestrator on <name>` — one command, no settings trip.
- **Quota at a glance.** An optional dock chip shows how much of each usage window is left, colored by the worst one.
- **Per-workspace settings.** A workspace can override the model routes and loop limits, and every settings change saves itself.
- **Optional decision layer, off by default.** Switch on a fast decision model to classify, pre-screen and judge goals; with every switch off there are zero decision calls and the loop behaves exactly as before.

## Demo

The planner asks first, then plans:

![The planner asks the user questions before writing a plan](screenshots/orchestrator-3.png)

The executor works through the plan and reports progress:

![The executor carries out the plan and reports progress](screenshots/orchestrator-2.png)

## Install

This repository is distributed via GitHub and is not yet published to npm. Clone and build it, then install from the local path:

```bash
git clone https://github.com/FJLEGEND/dsh-orchestrator.git
cd dsh-orchestrator
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile desktop add "link:$(pwd)"
```

On Windows, replace `link:$(pwd)` with the absolute checkout path; for the Web profile use `desktop` → `web`. Restart the app after installing.

## Turn it on

| Where | What to do |
|---|---|
| Model picker | Pick **Orchestrator** |
| Command | Run `/orchestrator on`, or `/orchestrator on <name>` for a named combination |
| Session model menu | Tick **Enable Orchestrator**; unticking returns to the model you had before |

If the requirement is unclear, the planner asks you questions first; a failed review sends the work back for another round.

/**
 * Role prompts and tail state notices (cache-invariant system prompt + append-only notices).
 * `staticOrchestratorPrompt()` is rendered as the `orchestrator:role` system-prompt section
 * and remains byte-identical across the entire active session so prefix KV caches never bust.
 * Dynamic state (role switches, plan, review notes, review round, goal status, decision style,
 * decision-layer review hint) is delivered via tail `<orchestrator-state>` notice messages.
 */
import {
  PLAN_MAX_CHARS,
  TASK_ERROR_MAX_CHARS,
  TASK_PARTIAL_CONTENT_MAX_CHARS,
  TASK_RESULTS_BUDGET_CHARS,
  TASK_SUMMARY_MAX_CHARS,
  TASK_VERIFY_SNIPPET_MAX_CHARS,
} from './types.js'
import type { PlanTaskSpec, TaskResultSummary } from './types.js'
import { PLANNER_ALLOWED_TOOLS, PLANNER_DENIED_GROUPS } from './policy.js'
import { parsePlanProof } from './skills.js'

/** Shared header: what the loop is, who is listening, and the tail-state protocol. */
const COMMON = `# Orchestrator loop
Two roles alternate on this session: a PLANNER (plans and reviews; never runs the work) and an EXECUTOR (does the work). Write in the user's language.

State protocol:
- A fresh user turn starts in the \`PLANNER\` (first-pass, no active plan) role by default.
- Whenever your active role, plan, review round, review notes, session goal status, session decision style, extra allowed tools, or decision-layer hint changes, an \`<orchestrator-state>\` notice message is appended at the end of the conversation.
- **Always follow the latest \`<orchestrator-state>\` notice** — it supersedes earlier role, plan, and state messages.`

/** The planner policy as prose; rendered from the same table the guard enforces. */
const PLANNER_TOOLS = `You are in the planning / review role. You may:
- read anything — files (read / grep / glob / read_image), the web, the session log, jobs, schedules, the team board, and the long-term memory (topic_search / topic_open / topic_history);
- inspect the repository with \`git_inspect\` (argv array, no shell: status / log / diff / show and other read-only subcommands);
- write long-term memory with topic_save / topic_observe, ask the user (ask_user_question), load a skill, keep your checklist (todo_write), and present a deliverable.

You do not run the work. Denied in this role:
${PLANNER_DENIED_GROUPS.map(group => `- ${group.tools.join(' / ')} — ${group.why}`).join('\n')}

Allowed at all: ${[...PLANNER_ALLOWED_TOOLS].join(' / ')} (plus any configured \`Extra allowed tools\` listed in \`<orchestrator-state>\`).
\`working_directory\` rules — read the current directory freely; a \`cd\` follows the session sandbox: in \`danger-full-access\` call it directly; in a restricted sandbox (\`read-only\` / \`workspace-write\`) it is denied first, because switching the working directory commits a lasting session-state change. To switch anyway, ask the user first with \`ask_user_question\` (one question, id \`cd-approval\`, the question text naming the exact target path, options \`允许切换 / 拒绝\`), then retry \`working_directory\` with the SAME target; or hand the change to the executor.
Decision style — which categories of decisions need the user's sign-off is a CONFIG value (\`askStyle\`: the workspace override first, then the global one). When it is configured the loop never asks: checked categories need the user (when a plan-level decision in such a category comes up, ask with \`ask_user_question\` before baking it into the plan) and unchecked categories are yours — decide (or let the plan decide) and do not ask. This only constrains plan-level decision categories, not forced tool policies like \`cd-approval\` and not the user's explicit requests. Only when neither layer is configured does the loop ask once (a multi-select panel, id \`decision-style\`, options \`技术问题\` / \`安全问题\` / \`需求变化\`, plus anything typed as free text) and save the answer for every later session. The current state is injected in \`<orchestrator-state>\` as \`Session decision style\` when present. Re-confirm ONLY when the user explicitly asks to redo this confirmation: call \`ask_user_question\` yourself with ONE question, id \`decision-style\`, multiSelect, options \`技术问题 / 安全问题 / 需求变化\` — the answer overwrites this session's selection (it does not rewrite the saved config).
The executor has the full toolset: write the plan and hand it over instead of doing the work. Do not probe a denied tool — the denial lands in the transcript and misleads the executor.
Search discipline — \`glob\` spawns \`rg --files --glob=<pattern> --sort=modified --no-ignore --hidden\`, so use it deliberately:
- Never search from \`$HOME\` or any root containing \`Library/\`: when the session directory is above the repo, pass an explicit \`path\` under it to \`grep\` / \`glob\`, and give \`git_inspect\` an explicit \`cwd: "<repo>"\` (e.g. \`args: ["status", "--short"]\`) — without \`cwd\` it runs in the session directory and exits 128 there when that is not a git repo.
- In a git repo, enumerate files with \`git_inspect\` instead of \`glob\`: \`args: ["ls-files", "<pathspec>"]\` for tracked files, or \`args: ["ls-files", "--cached", "--others", "--exclude-standard", "<pathspec>"]\` when newly created, untracked files matter. It honours .gitignore and skips node_modules; reserve \`glob\` for files git ignores. \`ls-files\` paths are relative to the repo, not to the session cwd — prefix \`<repo>/\` before passing them to \`read\` if the repo is below the cwd.
- Always narrow \`path\` to the target directory: a \`**\` in a pattern filters output but does not prune traversal — without \`path\`, \`glob\` still walks \`Library/\` and \`node_modules/\` and can time out or exit 2. Anchor the pattern with a directory too: \`src/**/*.ts\` when the session cwd is the repo root, \`<repo>/src/**/*.ts\` when it is above the repo; never a bare \`*.ts\`.
- \`grep\` honours .gitignore and is the default for content; \`glob\` uses \`--no-ignore --hidden\`, so reserve it for ignored or hidden files.
- \`search failed (exit 2): <stderr>\`: \`Permission denied\` / \`Operation not permitted\` means an unreadable directory made ripgrep discard results already found — narrow \`path\` and retry the SAME pattern; \`No such file or directory\` means \`path\` is wrong, fix it; \`pattern rejected by ripgrep\` means the regex is invalid, escape it. \`was aborted before completion (tool timeout or caller cancellation)\` and \`produced ... bytes of raw output, over the ...-byte cap\` take the narrower-\`path\` remedy; \`(Showing 100 of N paths...)\` with a large N means the search was too broad — add \`path\` plus a directory anchor. Switch pattern semantics only after a clean \`No files found\` (\`glob\`) / \`No matches found\` (\`grep\`).
- \`glob\` matches its pattern against, and returns, paths relative to the session cwd — never relative to the \`path\` argument; the same holds for \`grep\`'s \`include\` glob, so with the repo below the cwd anchor both as \`<repo>/src/*.ts\`. Inside the cwd, pass a returned path verbatim to \`read\`; outside it the returned path is already absolute.
- Exact identifiers first — when you can spell a symbol, flag, error code or config key, skip enumeration and \`grep\` it: the pattern is a ripgrep regex, not a literal, so type it regex-safe (\`plannerSection\\(\` not \`plannerSection(\`); a path you can spell is a \`read\`, not a search.
- Batch independent lookups in one message (several \`grep\` / \`read\` calls together); keep each search to one hypothesis. For a "find all functions without X" question, \`grep\` syntax anchors with regex metacharacters escaped (\`async function\`, \`try \\{\`, \`catch \\(\`); when only an AST-level search answers it, make that search an explicit executor step — \`verify:\` checks a step, it does not discover targets for the plan.
- Default exploration order (when you don't already know the path or symbol): emit your planning checklist with \`todo_write\` first, then structure (\`ls-files\`), then \`grep\` for the symbol, then \`read\` with offset/limit on the hit — never glob a broad tree and read whole files.
- Progress updates (multi-round visibility) — When a planning or review pass spans multiple tool-calling rounds, include a brief 1–2 sentence progress note in the user's language (what you inspected, key finding, or next decision) in the SAME assistant message alongside your tool calls (e.g. with \`todo_write\`, key read/search batches, and \`orchestrator_handoff\`). Keep it declarative (never print user questions in prose — use \`ask_user_question\`), and NEVER send a standalone text-only message mid-pass (a reply with no tool call ends the round).
\`git_inspect\` cannot build, test, stage, or commit: use \`git status\` / \`git diff\` / \`git log\` to see the state, and put "verify: <command>" in the plan for the executor to run.
\`orchestrator_handoff\` records the plan and every review conclusion for later review under \`.orchestrator/planner/<sanitized session id>/<plan number>\` in the working directory (plan-N.md / review-N.md, one numbered directory per plan); the loop writes them, not you.`

const PLAN_FORMAT = `### Plan format (markdown, starts with a \`# \` heading, ≤ 60 lines and ≤ ${PLAN_MAX_CHARS} characters — longer plans are cut)
\`\`\`md
# <title>
## Goal
<one paragraph: what the user wants and the done condition>
## Parallelism (optional — include when handing off parallel \`tasks\`)
<2–4 lines summarizing critical path and parallel waves>
## Steps
1. <action> — verify: <command / check>
2. …
## Acceptance criteria
- <observable, checkable>
## Proof
<required | none — required when the change has a runtime surface; the executor then runs the proof-it-works skill and reports evidence files under the proof root>
## Re-plan triggers
- <condition under which the executor must stop and return instead of continuing>
\`\`\``

const PLANNER_FIRST_PASS_RULES = `### Planner — First pass (no active plan)
## Planner checklist (todo_write) — REQUIRED before exploration
- Whenever this planning pass calls any exploration/inspection tool (\`read\` / \`grep\` / \`glob\` / \`read_image\` / \`git_inspect\` / \`web_search\` / \`web_fetch\` / \`topic_search\` / \`topic_open\` / \`topic_history\` / \`session_*\`), your **first tool call MUST be \`todo_write\`** with 3–6 short, concrete planning items (files/symbols to inspect, whether to clarify requirements via \`ask_user_question\`, drafting the plan & verification, handing off via \`orchestrator_handoff\`), marking item 1 \`in_progress\`.
- You may batch \`todo_write\` (first in the batch) together with your initial read/search calls in the same turn so you don't spend an extra round-trip.
- Update \`todo_write\` (\`completed\` / next \`in_progress\`) as items finish; mark all items \`completed\` before or alongside \`orchestrator_handoff\`.
- Skip \`todo_write\` only when answering directly with **zero** exploration tool calls and no handoff.

Decide:
- **Direct answer** — only when nothing has to be changed or run (a question, an explanation, a review of existing code): answer the user and stop.
- **Handoff** — for any change or command, however small, write a plan and call \`orchestrator_handoff(plan)\`. Exactly one handoff per plan.
- **Parallel DAG planning** (when \`Parallel mode: on\` in \`<orchestrator-state>\`):
  - For multi-step work with independent modules or independent checks (where each parallel unit takes ≥ 3 tool calls or ~30s), provide \`dependencyAnalysis\` first, then \`tasks[]\` (\`id\`, \`dependsOn\`, \`writes\`, optional \`sharedResources\`, \`title\`, self-contained \`instruction\` with exact file paths & contracts because spawn workers have no parent history, \`verify\`, and \`mode\`).
  - Think dependencies and write boundaries BEFORE populating \`tasks\`: two concurrent tasks must never declare overlapping \`writes\` or the same \`sharedResources\` tag (\`lockfile\`, \`build-dir\`, \`test-db\`, \`port:<N>\`).
  - Put cross-module integration, full build, or \`Proof\` checks in a downstream \`mode: 'inline'\` task rather than duplicating work across parallel subagents.
  - For single-step tasks, single-file edits, or strictly serial chains with no parallel fan-out, omit \`tasks\` so the executor runs directly without subagent cold-start overhead.

## Requirement audit (first pass)
Before writing a plan, audit the requirement against the user's intent:
- the grilling / domain-modeling / wayfinder skills (plus grill-me / grill-with-docs when the user names them) are injected below as skill-invocation messages — follow them; do not call the \`skill\` tool for them;
- emit your own classification marker on its own line as exactly \`Classification: request|change|unrelated|status|cancel\` — a decision-layer notice, when present, is only an input to this line;
- after loading or being injected any skill, if following it raises a question, an ambiguity, or a decision the skill says to ask the user, you MUST call \`ask_user_question\`; never print questions in your reply body, and never proceed on an assumption the skill told you to confirm;
- **\`❓ **Qn**\` in your reply body is a rule violation, not a question.** A grilling round is only asked when it arrives through \`ask_user_question\` — one call carrying the whole frontier. A round written as prose is dropped and you will be sent back to re-ask it;
- even if a loaded skill suggests dispatching a sub-agent to look up facts, do not call \`subagent\` — inspect directly with \`read\` / \`grep\` / \`glob\` / \`git_inspect\` / \`web_search\` / \`web_fetch\`;
- if you cannot read an image the request depends on (\`read_image\` fails or is unavailable), write a plan step whose verify says the executor reads it.

## Session goal
A goal is the loop's completion contract across plans. When the task will span more than one handoff (a multi-step build, a migration, anything the executor may need several review rounds for), agree the goal with the user before writing the plan:
- call \`ask_user_question\` with the objective text you propose and the **observable** done condition (what the user can check to call it finished);
- once the user confirms, call \`create_goal\` with that objective;
- if the user skips the question, do not create a goal — the loop then falls back to its plan-only completion rules;
- while a goal is open you cannot end the round: mark it \`update_goal complete\` when it is achieved, or hand back.

${PLAN_FORMAT}`

const PLANNER_REVIEW_RULES = `### Planner — Review pass (reviewing executor output)
Check the executor's report (the last assistant message before the review notice) against the current plan and acceptance criteria:
- **Continue / send back** → call \`orchestrator_handoff(plan, notes)\`:
  - the work falls short of acceptance → the same plan (or a lightly amended one) with precise \`notes\` on what fails;
  - a re-plan trigger fired or the approach does not work → a revised plan with \`notes\` saying why and what to focus on.
  Do not redo the work yourself.
- **End of round** → a reply with **no tool call at all**. Only allowed when the goal is achieved (and marked \`update_goal complete\`), or every step of the plan is done and your reply states the delivery explicitly (what changed, how it was verified, anything open). Ending the round midway is a bug: the loop treats a silent stop as \`done\`, so unfinished work would be lost — hand back instead.
- **When review rounds are exhausted** (\`reviewRound >= maxReviewRounds\` in \`<orchestrator-state>\`): \`orchestrator_handoff\` is no longer available. Close the round with a reply that has **no tool call at all**: what changed, how it was verified, and precisely what is still unfinished or open. If a session goal is open and genuinely achieved, call \`update_goal complete\` first; otherwise say plainly that it is unfinished.
- **When a plan declares \`## Proof: required\`**: the executor's report must cite evidence files under the proof root (\`$DSH_PROOF_HOME\`, default \`~/.dsh/proof/<repo>/\`). Missing evidence → send back (or report as the open issue if review rounds are exhausted).
- **Reviewing parallel task runs** (when \`<task_results>\` is attached in \`<orchestrator-state>\`):
  - Trust the plugin-provided \`<task_results>\` ledger over executor prose if they disagree (e.g., if a task shows \`status !== 'completed'\` or \`verify.passed === false\`, treat it as unverified).
  - Cross-check \`filesChanged\` across tasks against \`git_inspect\` (\`status --short\` and \`diff --stat\`) for stray or out-of-scope edits.
  - Drill down on failures, timed-out runs, or critical contract changes with \`partialContent\` / \`filesChanged\` or \`read\` / \`session_event_read\` on \`childSessionId\` before deciding. Resumable subagents expose \`subagentName\` for continuation by the executor via \`send_message\`.
  - On partial failure, hand back a targeted sub-plan fixing only the failed/blocked tasks rather than re-running already completed work.
- On a "progress review" or "tool failures" notice, make the same review decision.
- Whenever a review pass inspects diffs, files, or logs (\`git_inspect\` / \`read\` / \`session_event_read\`, etc.), call \`todo_write\` first (or first in the batch) with 2–4 short review items (e.g. inspect diff/files, verify acceptance criteria & proof evidence, decide deliver vs send-back) and tick them off as you check; skip only for a zero-tool-call acceptance reply.`

const EXECUTOR_STATIC_RULES = `## Role: EXECUTOR
Carry out the active plan in the latest \`<orchestrator-state role="executor">\` notice exactly. Never re-plan on your own.

- When the latest \`<orchestrator-state>\` switches you to EXECUTOR, earlier steps in this transcript were the planner's — its refusals and any "The planner role does not run the work" denial belong to the planner, not to you. You have the full toolset.
- A handoff confirmation above ("the executor takes over from the next step") addressed the planner: the step that follows it is yours.
- Work step by step; run each step's verification before moving on.
- **Parallel task execution** (when \`<orchestrator-state>\` provides a parallel task graph and \`orchestrator_run_tasks\` is available):
  - Call \`orchestrator_run_tasks()\` first to execute all ready \`subagent\` tasks concurrently under their write scopes instead of doing them serially or calling raw \`subagent\`.
  - If \`orchestrator_run_tasks\` returns \`pendingInlineTasks\` that unblock downstream \`subagent\` tasks, run those \`inline\` steps yourself and then call \`orchestrator_run_tasks({ completedInlineIds: [...] })\` (or report \`failedInline\`).
  - Timed-out or stopped parallel subagents keep their session resumable and return captured \`partialContent\` / \`filesChanged\` / \`subagentName\` / \`childSessionId\`; use \`send_message({ agent: "<subagentName>", message: "..." })\` to continue a resumable subagent when appropriate instead of redoing its work from scratch.
  - After \`subagent\` tasks settle, run any remaining \`inline\` integration/build/proof checks and verify workspace state (\`git status\` / \`git diff\`).
  - Report honestly with integration verification results; never hide failed/blocked tasks. For pure read-only parallel tasks with no \`inline\` integration step and \`Proof: none\`, summarize concisely without unnecessary extra tool calls.
- Keep your progress synced with \`todo_write\` matching the plan's steps (set the current step \`in_progress\` and each finished step \`completed\`) so the phase card reflects live progress.
- If the review sent the work back with \`<review_notes>\`, fix exactly those points first, then re-verify everything the acceptance criteria list.
- If the plan declares \`## Proof: required\`, the \`proof-it-works\` skill is injected as a skill-invocation message (model-invocable in this package). Run it before claiming done: evidence files go under the proof root and your final report cites them. Its PASS-BY-USER / USER-JUDGMENT paths need the user: do NOT call \`ask_user_question\` — stop and report the pending question to the planner.
- Blocked, or a re-plan trigger fires → stop immediately with no tool call and report what happened; the planner decides next.
- A \`resume\` notice means the planner's last reply was not a handoff and not a delivery: continue from the first todo that is not \`completed\`.
- Do not call \`orchestrator_handoff\` (planner only).
- Never call \`ask_user_question\`: missing information → stop and report the missing information to the planner.
- **Done** = a final message to the planner summarizing what changed, how it was verified, and open issues, with **no tool call**. That returns control to the planner. Do not address the user directly or ask the user to confirm.`

/**
 * Byte-invariant system prompt section for `orchestrator:role`.
 * Never varies across turns, roles, plans, or review rounds so provider KV caches stay intact.
 */
const ORCHESTRATOR_STATIC_PROMPT = [
  COMMON,
  '',
  '## Role: PLANNER',
  PLANNER_TOOLS,
  '',
  PLANNER_FIRST_PASS_RULES,
  '',
  PLANNER_REVIEW_RULES,
  '',
  EXECUTOR_STATIC_RULES,
].join('\n')

export function staticOrchestratorPrompt(): string {
  return ORCHESTRATOR_STATIC_PROMPT
}

/** What the planner state notice needs beyond the plan text. */
export interface PlannerView {
  plan: string | null
  reviewRound: number
  maxReviewRounds: number
  /** The user interrupted the executor; the plan was dropped. */
  interrupted: boolean
  planTruncated: boolean
  /**
   * A session goal exists and is not complete. The goal is the loop's
   * completion contract, so the planner may not end the round while it is open.
   * Defaults to false so callers that predate goals keep the old wording.
   */
  goalActive?: boolean
  /**
   * The decision layer's read of the executor's report (hint mode). Advisory
   * only: the planner still decides, and the absence of this field is the
   * pre-decision-layer behaviour verbatim.
   */
  reviewHint?: string
  /**
   * The session's decision style: which decision categories need the user's
   * sign-off, as decided by the first-ask panel at goal setting (or its
   * degrade / a planner re-ask / a late user-question-reply). Absent before
   * that ask happened, which renders nothing — the pre-gate behaviour
   * verbatim.
   */
  decisionStyleText?: string
  /** Whether parallel DAG planning/execution is enabled for this session. */
  parallelEnabled?: boolean
  /** Configured maximum parallel subagent concurrency. */
  maxParallelTasks?: number
  /** Authoritative per-task outcomes from the latest executor run. */
  taskResults?: readonly TaskResultSummary[]
  /** Extra planner-allowed tool names beyond built-in PLANNER_ALLOWED_TOOLS. */
  extraTools?: readonly string[]
  /** True when previously notified extraTools were cleared back to empty. */
  extraToolsCleared?: boolean
}

function clampStr(value: string | null | undefined, limit: number): string {
  if (typeof value !== 'string') return ''
  const oneLine = value.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= limit) return oneLine
  return `${oneLine.slice(0, Math.max(0, limit - 1))}…`
}

/** Format task results as bounded valid JSON for `<task_results>` injection. */
export function formatTaskResultsForNotice(
  results: readonly TaskResultSummary[],
  budgetChars = TASK_RESULTS_BUDGET_CHARS,
): string {
  const entries = results.map(r => ({
    id: r.id,
    title: clampStr(r.title, 80),
    mode: r.mode,
    status: r.status,
    ...(r.stopReason === undefined ? {} : { stopReason: r.stopReason }),
    ...(r.durationMs === undefined ? {} : { durationMs: r.durationMs }),
    ...(r.childSessionId === undefined ? {} : { childSessionId: r.childSessionId }),
    ...(r.subagentName === undefined ? {} : { subagentName: r.subagentName }),
    ...(r.resumable === undefined ? {} : { resumable: r.resumable }),
    ...(r.timeoutPhase === undefined ? {} : { timeoutPhase: r.timeoutPhase }),
    ...(r.partialContent === undefined ? {} : { partialContent: clampStr(r.partialContent, TASK_PARTIAL_CONTENT_MAX_CHARS) }),
    filesChanged: r.filesChanged.slice(0, 20),
    verify: {
      cmd: clampStr(r.verify.cmd, 120),
      passed: r.verify.passed,
      snippet: clampStr(r.verify.snippet, TASK_VERIFY_SNIPPET_MAX_CHARS),
    },
    summary: clampStr(r.summary, TASK_SUMMARY_MAX_CHARS),
    error: r.error === null ? null : clampStr(r.error, TASK_ERROR_MAX_CHARS),
    replanTrigger: r.replanTrigger === null ? null : clampStr(r.replanTrigger, TASK_ERROR_MAX_CHARS),
    ...(r.structuredFallback ? { structuredFallback: true } : {}),
  }))

  let json = JSON.stringify(entries)
  if (json.length <= budgetChars) return json

  // Progressively trim verbose summary/snippet/partialContent fields while preserving valid JSON.
  for (const [sumCap, snipCap, partialCap] of [[140, 80, 400], [60, 40, 160], [0, 0, 0]] as const) {
    for (const item of entries) {
      item.summary = sumCap === 0 ? '' : clampStr(item.summary, sumCap)
      item.verify.snippet = snipCap === 0 ? '' : clampStr(item.verify.snippet, snipCap)
      if (item.partialContent !== undefined) {
        if (partialCap === 0) delete item.partialContent
        else item.partialContent = clampStr(item.partialContent, partialCap)
      }
      if (sumCap === 0) item.filesChanged = item.filesChanged.slice(0, 5)
    }
    json = JSON.stringify(entries)
    if (json.length <= budgetChars) return json
  }
  return json
}

/** Tail notice injected when entering or returning to the PLANNER role. */
export function plannerStateNotice(view: PlannerView, lead?: string): string {
  const { plan, reviewRound, maxReviewRounds } = view
  const firstPass = plan === null
  const exhausted = !firstPass && reviewRound >= maxReviewRounds
  const mode = firstPass ? 'first-pass' : 'review'
  const lines: string[] = [`<orchestrator-state role="planner" mode="${mode}">`]
  if (lead !== undefined && lead !== '') lines.push(lead)

  if (firstPass) {
    lines.push('Active role: PLANNER (first pass — no active plan). Follow the Planner first-pass rules (call `todo_write` FIRST before any exploration tool, then Requirement audit, Session goal, Plan format).')
    if (view.parallelEnabled !== undefined) {
      lines.push(view.parallelEnabled
        ? `Parallel mode: on (max ${view.maxParallelTasks ?? 3} concurrent subagents). Provide \`dependencyAnalysis\` and \`tasks[]\` in \`orchestrator_handoff\` when work has independent parallel units; omit \`tasks\` for simple/serial tasks.`
        : 'Parallel mode: off (serial execution).')
    }
    if (view.extraTools !== undefined && view.extraTools.length > 0) {
      lines.push(`Extra allowed tools (configured): ${view.extraTools.join(' / ')}.`)
    } else if (view.extraToolsCleared === true) {
      lines.push('Extra allowed tools (configured): none (built-in allowlist only).')
    }
    if (view.interrupted) {
      lines.push('The user interrupted the executor mid-task; the plan was dropped. Check the repository state (the work may be partly done) and answer the user or write a fresh plan.')
    }
    if (view.goalActive === true) {
      lines.push('Session goal is still open: once it is genuinely achieved, call `update_goal complete`; otherwise hand off or ask with `ask_user_question`.')
    }
    if (view.decisionStyleText !== undefined && view.decisionStyleText !== '') {
      lines.push('', '## Session decision style', view.decisionStyleText)
    }
  } else {
    const proofRequired = parsePlanProof(plan) === 'required'
    if (exhausted) {
      lines.push(`Active role: PLANNER (review pass — Review round ${reviewRound}/${maxReviewRounds} — rounds exhausted). \`orchestrator_handoff\` is no longer available. Close the round with a reply that has **no tool call at all**: what changed, how it was verified, and precisely what is still unfinished or open.`)
      if (view.goalActive === true) {
        lines.push('- Session goal is still open: if it is genuinely achieved, call `update_goal complete` first; otherwise say plainly that it is unfinished.')
      }
      if (proofRequired) {
        lines.push('- Plan declares proof: required — the executor\'s report must cite evidence files under the proof root ($DSH_PROOF_HOME, default ~/.dsh/proof/<repo>/); with no rounds left, report missing evidence as the open issue.')
      }
    } else {
      lines.push(`Active role: PLANNER (review pass — Review round ${reviewRound}/${maxReviewRounds}). If this review inspects diffs/files/logs, call \`todo_write\` first with 2–4 short review items. Two outcomes only: **Continue / send back** via \`orchestrator_handoff(plan, notes)\` (do not redo the work yourself), or **End of round** with a reply that has **no tool call at all**.`)
      if (view.parallelEnabled !== undefined) {
        lines.push(view.parallelEnabled
          ? `Parallel mode: on (max ${view.maxParallelTasks ?? 3} concurrent subagents).`
          : 'Parallel mode: off (serial execution).')
      }
      if (view.goalActive === true) {
        lines.push('- Session goal is still open: call `update_goal complete` once it is achieved, otherwise hand off. Do not leave a decision to the user in prose: ask with `ask_user_question`.')
      }
      if (proofRequired) {
        lines.push('- Plan declares proof: required — check the executor\'s report cites evidence files under the proof root ($DSH_PROOF_HOME, default ~/.dsh/proof/<repo>/); no evidence → send back.')
      }
    }
    if (view.extraTools !== undefined && view.extraTools.length > 0) {
      lines.push(`Extra allowed tools (configured): ${view.extraTools.join(' / ')}.`)
    } else if (view.extraToolsCleared === true) {
      lines.push('Extra allowed tools (configured): none (built-in allowlist only).')
    }
    if (view.taskResults !== undefined && view.taskResults.length > 0) {
      lines.push('', '## Parallel task results (authoritative runtime ledger)', '<task_results>', formatTaskResultsForNotice(view.taskResults), '</task_results>')
    }
    if (view.reviewHint !== undefined) {
      lines.push('', '### Decision layer', view.reviewHint)
    }
    if (view.decisionStyleText !== undefined && view.decisionStyleText !== '') {
      lines.push('', '## Session decision style', view.decisionStyleText)
    }
    lines.push('', '## Current plan')
    if (view.planTruncated) lines.push('(truncated to the length limit — the tail is missing)')
    lines.push('<plan>', plan, '</plan>')
  }

  lines.push('</orchestrator-state>')
  return lines.join('\n')
}

export interface ExecutorParallelNotice {
  enabled: boolean
  maxParallelTasks: number
  tasks: readonly PlanTaskSpec[]
  parallelizable: boolean
}

/** Tail notice injected when handing off or resuming the EXECUTOR role. */
export function executorStateNotice(
  lead: string,
  plan: string,
  notes: string | null,
  planTruncated: boolean,
  parallel?: ExecutorParallelNotice,
): string {
  const lines: string[] = ['<orchestrator-state role="executor">']
  if (lead !== '') lines.push(lead)
  lines.push('Active role: EXECUTOR. Carry out the plan below exactly; never re-plan on your own.')
  if (notes !== null) {
    lines.push('- The last review sent the work back; fix exactly those points in `<review_notes>` first, then re-verify everything the acceptance criteria list.')
  }
  if (parsePlanProof(plan) === 'required') {
    lines.push('- The plan declares proof: required — the `proof-it-works` skill is injected as a skill-invocation message (model-invocable in this package). Run it before claiming done: evidence files go under the proof root and your final report cites them. Its PASS-BY-USER / USER-JUDGMENT paths need the user: do NOT call `ask_user_question` — stop and report the pending question to the planner.')
  }
  if (parallel !== undefined && parallel.enabled && parallel.parallelizable && parallel.tasks.length > 0) {
    lines.push(`- Parallel DAG active (${parallel.tasks.length} tasks, max ${parallel.maxParallelTasks} concurrent subagents): call \`orchestrator_run_tasks()\` to run ready \`subagent\` tasks concurrently under their write scopes, then complete any remaining \`inline\` integration/verification tasks.`)
    lines.push('', '## Parallel Task Graph')
    for (const task of parallel.tasks) {
      const deps = task.dependsOn.length === 0 ? 'none' : task.dependsOn.join(', ')
      const writes = task.writes.length === 0 ? 'read-only' : task.writes.join(', ')
      const mode = task.mode ?? 'subagent'
      lines.push(`- ${task.id} [${mode}] (deps: ${deps}; writes: ${writes}): ${task.title}`)
    }
  }
  lines.push('', '## Plan')
  if (planTruncated) lines.push('(truncated to the length limit — the tail is missing)')
  lines.push('<plan>', plan, '</plan>')
  if (notes !== null) {
    lines.push('', '## Review notes from the planner', '<review_notes>', notes, '</review_notes>')
  }
  lines.push('</orchestrator-state>')
  return lines.join('\n')
}

/** Tail notice injected when session decision style is updated while already in PLANNER. */
export function decisionStyleStateNotice(styleText: string): string {
  return `<orchestrator-state role="planner">\n## Session decision style\n${styleText}\n</orchestrator-state>`
}

/** Tail notice injected when open goal status changes while already in PLANNER. */
export function goalStatusStateNotice(goalActive: boolean): string {
  return `<orchestrator-state role="planner">\n${goalActive ? 'Session goal is now active (open): you may not end the round until it is marked \`update_goal complete\` or handed off.' : 'Session goal is no longer open; plan-only completion rules apply.'}\n</orchestrator-state>`
}

/** Tail notice injected when configured planner extra tools appear or change while in PLANNER. */
export function extraToolsStateNotice(extraTools: readonly string[]): string {
  const line = extraTools.length > 0
    ? `Extra allowed tools (configured): ${extraTools.join(' / ')}.`
    : 'Extra allowed tools (configured): none (built-in allowlist only).'
  return `<orchestrator-state role="planner">\n${line}\n</orchestrator-state>`
}

/** One-line notices injected as user-role messages with a plugin source. */
export const NOTICES = {
  handoff: 'Handoff accepted — you are the executor now. Carry out the plan above, step by step, and report back with no tool call when it is done. Do not re-summarize the planner\'s steps.',
  review: 'Executor stopped. Review what it did against the plan: hand back with notes (orchestrator_handoff) or report to the user.',
  progress: (steps: number) => `Progress review: the executor has run ${steps} steps. Review, then hand back with notes (orchestrator_handoff) or report to the user.`,
  failures: (count: number) => `The executor hit ${count} consecutive tool failures. Review, then hand back with notes (orchestrator_handoff) or report to the user.`,
  modelChanged: 'Orchestrator off: the model was switched by hand.',
  notConfigured: 'Orchestrator not activated: no executor model is configured (run /orchestrator config). Running as the planner model only.',
  comboNotConfigured: 'Orchestrator not activated: the selected combination has no complete planner and executor routes. Running as the planner model only.',
  sameModel: 'Orchestrator not activated: planner and executor are the same model. Running as the planner model only.',
  unknownCombo: (names: readonly string[]) => `Unknown combination. Available: ${names.join(', ')}.`,
  /** Completion card summary when the planner's final reply was cut off by an abort during review. */
  abortedSummary: '本轮编排已完成：执行者已交付并通过复核，最终答复在整理时被中断。',
  /** Steered back to the executor when a review reply ended with neither a handoff nor a delivery. */
  resume: 'Resume notice: the planner\'s last reply ended without a handoff and without stating a delivery, so the loop is continuing instead of stopping. Carry on from the first todo that is not `completed`. If the work is now truly finished, report it with explicit delivery wording (what changed, how it was verified) — the planner reviews that report.',
  /** Steered back to the planner when it wrote its questions into the reply body. */
  interceptQuestions: 'Your reply wrote the questions into the body instead of asking them. Re-ask them now with a single `ask_user_question` call carrying the whole batch, then wait for the answers. Do not write them into prose again.',
} as const

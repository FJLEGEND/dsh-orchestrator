import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ParallelFailurePolicy } from './config.js'
import { pathsOverlap } from './plan-validator.js'
import { planTaskItemsOf, summarizeToolCall } from './projection.js'
import type { WriteScope } from './write-scope-guard.js'
import {
  TASK_ERROR_MAX_CHARS,
  TASK_SUMMARY_MAX_CHARS,
  TASK_TOOL_SUMMARY_MAX_CHARS,
  TASK_VERIFY_SNIPPET_MAX_CHARS,
} from './types.js'
import type {
  PhaseTaskItem,
  PlanTaskSpec,
  TaskRecordPayload,
  TaskResultSummary,
  TaskStatus,
} from './types.js'

/** Narrow structural interface for DSH `ctx.subagents` (optional host service). */
export interface SubagentResultLike {
  readonly output: readonly ContentBlock[]
  readonly structured?: unknown
  readonly diagnostic?: string
  readonly stopReason: string
}

export interface SubagentActivationLike {
  readonly childId: SessionId | string
  readonly name: string
  readonly result: Promise<SubagentResultLike>
  dispose(): Promise<void>
}

export interface SubagentActivationSpecLike {
  readonly provider: string
  readonly delivery: 'parent' | 'caller'
  readonly label: string
  readonly name?: string
  readonly prompt: ContentBlock[]
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly agentOptions?: AgentOptions
  readonly outputSchema?: ObjectJsonSchema
}

export interface SubagentRuntimeLike {
  readonly maxActiveSubagents?: number
  startActivation(spec: SubagentActivationSpecLike): Promise<SubagentActivationLike>
  capacityOf(caller: Agent): { readonly running: number, readonly limit: number }
}

export const WORKER_OUTPUT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'failed', 'blocked'] },
    summary: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    verify: {
      type: 'object',
      properties: {
        cmd: { type: 'string' },
        passed: { type: 'boolean' },
        snippet: { type: 'string' },
      },
      required: ['cmd', 'passed', 'snippet'],
      additionalProperties: false,
    },
    error: { type: 'string' },
    replanTrigger: { type: 'string' },
  },
  required: ['status', 'summary', 'filesChanged', 'verify'],
  additionalProperties: false,
}

function capText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= max) return oneLine
  return `${oneLine.slice(0, Math.max(0, max - 1))}…`
}

/** Sanitize a task id into a DSH subagent name (`/^[a-z][a-z0-9-]{0,31}$/`, not `'lead'`). */
export function sanitizeSubagentName(taskId: string): string {
  let cleaned = taskId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').replace(/-+$/, '')
  if (cleaned === '' || !/^[a-z]/.test(cleaned)) {
    cleaned = `t-${cleaned}`
  }
  if (cleaned === 'lead') cleaned = 'task-lead'
  return cleaned.slice(0, 32)
}

/** Build a self-contained prompt for an isolated `spawn` subagent worker. */
export function buildWorkerPrompt(task: PlanTaskSpec, planGoal: string, cwd: string): string {
  const writesLine = task.writes.length === 0
    ? 'READ-ONLY (writes: [] — do NOT create, edit, or delete any files)'
    : task.writes.join(', ')
  const lines = [
    `You are executing subtask "${task.id}": ${task.title}`,
    `Working directory: ${cwd}`,
    `Allowed write scope: ${writesLine}`,
  ]
  if (planGoal.trim() !== '') {
    lines.push('', 'Plan goal context:', planGoal.trim())
  }
  lines.push(
    '',
    'Instruction (self-contained):',
    task.instruction,
    '',
    'Required verification before finishing:',
    task.verify,
    '',
    'Rules:',
    '- Stay strictly within your allowed write scope; modifying files outside it will be denied.',
    '- Do not spawn subagents or ask the user questions.',
    '- Run the verification command/check above and report the real result honestly.',
    '- Finish with the structured result schema (`status`, `summary`, `filesChanged`, `verify`, optional `error` / `replanTrigger`).',
  )
  return lines.join('\n')
}

export interface RunParallelTasksOptions {
  subagents: SubagentRuntimeLike
  parentAgent: Agent
  parentSession: Session
  tasks: readonly PlanTaskSpec[]
  existingStates?: ReadonlyMap<string, PhaseTaskItem>
  existingResults?: ReadonlyMap<string, TaskResultSummary>
  completedInlineIds?: readonly string[]
  failedInline?: readonly { id: string, error: string }[]
  planGoal: string
  cwd: string
  executorOptions?: AgentOptions
  maxParallelTasks: number
  taskTimeoutMs: number
  failurePolicy: ParallelFailurePolicy
  signal: AbortSignal
  staggerMs?: number
  progressThrottleMs?: number
  registerChild?: (childSessionId: string, scope: WriteScope) => void
  unregisterChild?: (childSessionId: string) => void
  subscribeChildEvents?: (childSessionId: string, handler: (event: SessionEvent) => void) => () => void
  emitTaskRecord: (payload: TaskRecordPayload) => void
}

export interface RunParallelTasksOutcome {
  results: TaskResultSummary[]
  taskItems: PhaseTaskItem[]
  pendingInlineTasks: Array<{ id: string, title: string, instruction: string, verify: string, dependsOn: string[] }>
  counts: Record<TaskStatus, number>
  replanTriggered: boolean
  cancelled: boolean
}

function outputText(output: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of output) {
    if (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim())
    }
  }
  return parts.join('\n')
}

function buildResultFromWorker(
  task: PlanTaskSpec,
  state: PhaseTaskItem,
  res: SubagentResultLike,
  timedOut: boolean,
  aborted: boolean,
): { item: PhaseTaskItem, summary: TaskResultSummary } {
  const durationMs = state.startedAt !== undefined && state.finishedAt !== undefined
    ? Math.max(0, state.finishedAt - state.startedAt)
    : state.durationMs

  if (timedOut || aborted || res.stopReason === 'aborted') {
    const err = timedOut ? `timeout after ${durationMs ?? 0}ms` : 'cancelled'
    const status: TaskStatus = timedOut ? 'failed' : 'cancelled'
    const item: PhaseTaskItem = { ...state, status, error: err, verifyPassed: false }
    return {
      item,
      summary: {
        id: task.id,
        title: task.title,
        mode: task.mode ?? 'subagent',
        status,
        stopReason: res.stopReason,
        durationMs,
        ...(state.childSessionId === undefined ? {} : { childSessionId: state.childSessionId }),
        filesChanged: [],
        verify: { cmd: task.verify, passed: false, snippet: err },
        summary: capText(outputText(res.output), TASK_SUMMARY_MAX_CHARS) || err,
        error: err,
        replanTrigger: null,
      },
    }
  }

  const structured = (typeof res.structured === 'object' && res.structured !== null && !Array.isArray(res.structured))
    ? res.structured as Record<string, unknown>
    : undefined

  const stopCompleted = res.stopReason === 'completed'
  const rawStatus = structured?.status
  const rawVerify = (typeof structured?.verify === 'object' && structured.verify !== null)
    ? structured.verify as Record<string, unknown>
    : undefined
  const verifyPassed = rawVerify !== undefined && typeof rawVerify.passed === 'boolean'
    ? rawVerify.passed
    : stopCompleted
  const verifyCmd = typeof rawVerify?.cmd === 'string' && rawVerify.cmd.trim() !== '' ? rawVerify.cmd.trim() : task.verify
  const verifySnippet = capText(rawVerify?.snippet, TASK_VERIFY_SNIPPET_MAX_CHARS)
  const filesChanged = Array.isArray(structured?.filesChanged)
    ? structured.filesChanged.filter((f): f is string => typeof f === 'string' && f.trim() !== '').slice(0, 20)
    : []
  const replanTrigger = typeof structured?.replanTrigger === 'string' && structured.replanTrigger.trim() !== ''
    ? capText(structured.replanTrigger, TASK_ERROR_MAX_CHARS)
    : null
  const rawErr = typeof structured?.error === 'string' && structured.error.trim() !== ''
    ? capText(structured.error, TASK_ERROR_MAX_CHARS)
    : (typeof res.diagnostic === 'string' && res.diagnostic.trim() !== '' ? capText(res.diagnostic, TASK_ERROR_MAX_CHARS) : null)

  let status: TaskStatus
  if (!stopCompleted) {
    status = 'failed'
  } else if (rawStatus === 'failed' || rawStatus === 'blocked') {
    status = rawStatus
  } else if (!verifyPassed) {
    status = 'failed'
  } else {
    status = 'completed'
  }

  const fallbackText = capText(outputText(res.output), TASK_SUMMARY_MAX_CHARS)
  const summaryText = structured !== undefined && typeof structured.summary === 'string' && structured.summary.trim() !== ''
    ? capText(structured.summary, TASK_SUMMARY_MAX_CHARS)
    : (fallbackText || (status === 'completed' ? 'completed' : `ended with stopReason=${res.stopReason}`))

  const finalError = status === 'completed'
    ? null
    : (rawErr ?? (!stopCompleted ? `subagent stopReason=${res.stopReason}` : 'verification failed'))

  const item: PhaseTaskItem = {
    ...state,
    status,
    verifyPassed: status === 'completed' && verifyPassed,
    ...(finalError === null ? {} : { error: finalError }),
  }
  const summary: TaskResultSummary = {
    id: task.id,
    title: task.title,
    mode: task.mode ?? 'subagent',
    status,
    stopReason: res.stopReason,
    durationMs,
    ...(state.childSessionId === undefined ? {} : { childSessionId: state.childSessionId }),
    filesChanged,
    verify: {
      cmd: verifyCmd,
      passed: status === 'completed' && verifyPassed,
      snippet: verifySnippet || (status === 'completed' ? 'ok' : (finalError ?? 'failed')),
    },
    summary: summaryText,
    error: finalError,
    replanTrigger,
    ...(structured === undefined && stopCompleted ? { structuredFallback: true } : {}),
  }
  return { item, summary }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function safeCapacityOf(subagents: SubagentRuntimeLike, parentAgent: Agent): { running: number, limit: number } {
  try {
    return subagents.capacityOf(parentAgent)
  } catch {
    return { running: 0, limit: subagents.maxActiveSubagents ?? 8 }
  }
}

/** Deterministic Ready-Queue parallel runner for structured DAG tasks. */
export async function runParallelTasks(options: RunParallelTasksOptions): Promise<RunParallelTasksOutcome> {
  const {
    subagents,
    parentAgent,
    tasks,
    planGoal,
    cwd,
    executorOptions,
    maxParallelTasks,
    taskTimeoutMs,
    failurePolicy,
    signal,
    staggerMs = 200,
    progressThrottleMs = 2000,
    registerChild,
    unregisterChild,
    subscribeChildEvents,
    emitTaskRecord,
  } = options

  const taskById = new Map<string, PlanTaskSpec>()
  const dependentsByDep = new Map<string, string[]>()
  for (const t of tasks) {
    taskById.set(t.id, t)
    dependentsByDep.set(t.id, [])
  }
  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      dependentsByDep.get(dep)?.push(t.id)
    }
  }

  const states = new Map<string, PhaseTaskItem>()
  const initialItems = planTaskItemsOf(tasks)
  for (const initItem of initialItems) {
    const existing = options.existingStates?.get(initItem.id)
    // A previously aborted/failed/running item when re-invoked stays resumable only if pending/completed/blocked;
    // keep completed items completed and reset running to pending if resuming.
    if (existing !== undefined) {
      states.set(initItem.id, existing.status === 'running' ? { ...existing, status: 'pending' } : { ...existing })
    } else {
      states.set(initItem.id, initItem)
    }
  }
  if (options.existingStates === undefined || options.existingStates.size === 0) {
    emitTaskRecord({ op: 'init', tasks: tasks.map(t => states.get(t.id)!) })
  }

  const results = new Map<string, TaskResultSummary>(options.existingResults ?? [])

  const cascadeBlock = (rootFailedId: string) => {
    const queue = [...(dependentsByDep.get(rootFailedId) ?? [])]
    const visited = new Set<string>()
    while (queue.length > 0) {
      const depId = queue.shift()!
      if (visited.has(depId)) continue
      visited.add(depId)
      const cur = states.get(depId)
      if (cur === undefined) continue
      if (cur.status === 'pending') {
        const blocked: PhaseTaskItem = { ...cur, status: 'blocked', blockedBy: rootFailedId }
        states.set(depId, blocked)
        emitTaskRecord({ op: 'update', task: { id: depId, status: 'blocked', blockedBy: rootFailedId } })
        const spec = taskById.get(depId)!
        results.set(depId, {
          id: depId,
          title: spec.title,
          mode: spec.mode ?? 'subagent',
          status: 'blocked',
          filesChanged: [],
          verify: { cmd: spec.verify, passed: false, snippet: `blocked by ${rootFailedId}` },
          summary: `Blocked by upstream failure in "${rootFailedId}"`,
          error: `blocked by ${rootFailedId}`,
          replanTrigger: null,
        })
      }
      for (const childDep of dependentsByDep.get(depId) ?? []) {
        queue.push(childDep)
      }
    }
  }

  // Apply completed/failed inline tasks supplied by Executor.
  for (const inlineId of options.completedInlineIds ?? []) {
    const spec = taskById.get(inlineId)
    const cur = states.get(inlineId)
    if (spec === undefined || cur === undefined || (spec.mode ?? 'subagent') !== 'inline') continue
    if (cur.status !== 'completed') {
      const now = Date.now()
      const updated: PhaseTaskItem = { ...cur, status: 'completed', finishedAt: now, verifyPassed: true }
      states.set(inlineId, updated)
      emitTaskRecord({ op: 'update', task: { id: inlineId, status: 'completed', finishedAt: now, verifyPassed: true } })
      results.set(inlineId, {
        id: inlineId,
        title: spec.title,
        mode: 'inline',
        status: 'completed',
        filesChanged: [...spec.writes],
        verify: { cmd: spec.verify, passed: true, snippet: 'completed inline by executor' },
        summary: 'Completed inline by executor',
        error: null,
        replanTrigger: null,
      })
    }
  }
  for (const failed of options.failedInline ?? []) {
    const spec = taskById.get(failed.id)
    const cur = states.get(failed.id)
    if (spec === undefined || cur === undefined) continue
    const err = capText(failed.error, TASK_ERROR_MAX_CHARS) || 'inline step failed'
    const now = Date.now()
    states.set(failed.id, { ...cur, status: 'failed', finishedAt: now, error: err, verifyPassed: false })
    emitTaskRecord({ op: 'update', task: { id: failed.id, status: 'failed', finishedAt: now, error: err, verifyPassed: false } })
    results.set(failed.id, {
      id: failed.id,
      title: spec.title,
      mode: spec.mode ?? 'subagent',
      status: 'failed',
      filesChanged: [],
      verify: { cmd: spec.verify, passed: false, snippet: err },
      summary: err,
      error: err,
      replanTrigger: null,
    })
    cascadeBlock(failed.id)
  }

  interface ActiveRun {
    task: PlanTaskSpec
    activation: SubagentActivationLike
    childSessionId: string
    startController: AbortController
    timedOut: boolean
    abortedByPolicyOrParent: boolean
    timeoutTimer?: ReturnType<typeof setTimeout>
    unsubscribe?: () => void
    lastProgressEmit: number
    dirtyProgress: boolean
    bashCallIds: string[]
  }

  const activeRuns = new Map<string, ActiveRun>()
  interface Settlement { taskId: string, result?: SubagentResultLike, error?: unknown }
  const settledQueue: Settlement[] = []
  let wakeWaiter: (() => void) | undefined
  const wake = () => {
    const fn = wakeWaiter
    wakeWaiter = undefined
    fn?.()
  }

  let stopDispatching = signal.aborted
  let replanTriggered = false
  let cancelled = signal.aborted
  let disposedOnAbort = false

  const onParentAbort = () => {
    stopDispatching = true
    cancelled = true
    wake()
  }
  signal.addEventListener('abort', onParentAbort, { once: true })

  const hasConflictWithRunning = (candidate: PlanTaskSpec): boolean => {
    for (const run of activeRuns.values()) {
      for (const cw of candidate.writes) {
        for (const rw of run.task.writes) {
          if (pathsOverlap(cw, rw)) return true
        }
      }
      const runRes = new Set((run.task.sharedResources ?? []).map(r => r.trim()).filter(Boolean))
      for (const res of candidate.sharedResources ?? []) {
        if (runRes.has(res.trim())) return true
      }
    }
    return false
  }

  const nextReadySubagent = (): PlanTaskSpec | undefined => {
    for (const task of tasks) {
      if ((task.mode ?? 'subagent') === 'inline') continue
      const st = states.get(task.id)!
      if (st.status !== 'pending') continue
      const depsDone = task.dependsOn.every(dep => states.get(dep)?.status === 'completed')
      if (!depsDone) continue
      if (hasConflictWithRunning(task)) continue
      return task
    }
    return undefined
  }

  const disposeAllActive = async (markPolicyOrParent: boolean): Promise<void> => {
    const runs = [...activeRuns.values()]
    for (const run of runs) {
      if (markPolicyOrParent) run.abortedByPolicyOrParent = true
      run.startController.abort()
    }
    await Promise.allSettled(runs.map(r => r.activation.dispose().catch(() => {})))
  }

  try {
    const cappedMax = Math.max(1, Math.min(8, Math.trunc(maxParallelTasks)))

    while (true) {
      if (signal.aborted && !disposedOnAbort) {
        stopDispatching = true
        cancelled = true
        disposedOnAbort = true
        await disposeAllActive(true)
      }

      // Dispatch ready subagent tasks up to effectiveConcurrency.
      let burstDispatches = 0
      while (!stopDispatching && !signal.aborted) {
        const cap = safeCapacityOf(subagents, parentAgent)
        const externalRunning = Math.max(0, cap.running - activeRuns.size)
        const effectiveConcurrency = Math.min(cappedMax, Math.max(1, cap.limit - externalRunning))
        if (activeRuns.size >= effectiveConcurrency) break

        const candidate = nextReadySubagent()
        if (candidate === undefined) break

        if (burstDispatches > 0 && staggerMs > 0) {
          await abortableDelay(staggerMs, signal)
          if (stopDispatching || signal.aborted) break
        }
        burstDispatches += 1

        const startedAt = Date.now()
        const cur = states.get(candidate.id)!
        states.set(candidate.id, { ...cur, status: 'running', startedAt })
        emitTaskRecord({ op: 'update', task: { id: candidate.id, status: 'running', startedAt } })

        const startController = new AbortController()
        const onAbortStart = () => startController.abort()
        signal.addEventListener('abort', onAbortStart, { once: true })

        let activation: SubagentActivationLike
        try {
          activation = await subagents.startActivation({
            provider: 'spawn',
            delivery: 'caller',
            label: `${candidate.id}: ${candidate.title}`,
            name: sanitizeSubagentName(candidate.id),
            prompt: [{ type: 'text', text: buildWorkerPrompt(candidate, planGoal, cwd) }],
            parent: parentAgent,
            signal: startController.signal,
            ...(executorOptions === undefined ? {} : { agentOptions: executorOptions }),
            outputSchema: WORKER_OUTPUT_SCHEMA,
          })
        } catch (err: unknown) {
          signal.removeEventListener('abort', onAbortStart)
          const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
          if (code === 'ACTIVATION_LIMIT_REACHED' && activeRuns.size > 0) {
            states.set(candidate.id, { ...cur, status: 'pending', startedAt: undefined })
            emitTaskRecord({ op: 'update', task: { id: candidate.id, status: 'pending' } })
            break
          }
          const finishedAt = Date.now()
          const msg = capText(err instanceof Error ? err.message : String(err), TASK_ERROR_MAX_CHARS) || 'startActivation failed'
          const failedStatus: TaskStatus = signal.aborted ? 'cancelled' : 'failed'
          states.set(candidate.id, { ...cur, status: failedStatus, startedAt, finishedAt, durationMs: finishedAt - startedAt, error: msg, verifyPassed: false })
          emitTaskRecord({
            op: 'update',
            task: { id: candidate.id, status: failedStatus, startedAt, finishedAt, durationMs: finishedAt - startedAt, error: msg, verifyPassed: false },
          })
          results.set(candidate.id, {
            id: candidate.id,
            title: candidate.title,
            mode: candidate.mode ?? 'subagent',
            status: failedStatus,
            durationMs: finishedAt - startedAt,
            filesChanged: [],
            verify: { cmd: candidate.verify, passed: false, snippet: msg },
            summary: msg,
            error: msg,
            replanTrigger: null,
          })
          if (failedStatus === 'failed') {
            cascadeBlock(candidate.id)
            if (failurePolicy === 'fail-fast') {
              stopDispatching = true
              await disposeAllActive(true)
            }
          }
          continue
        }
        signal.removeEventListener('abort', onAbortStart)

        const childSessionId = String(activation.childId)
        const afterStart = states.get(candidate.id)!
        states.set(candidate.id, { ...afterStart, childSessionId })
        emitTaskRecord({ op: 'update', task: { id: candidate.id, childSessionId } })

        registerChild?.(childSessionId, { taskId: candidate.id, cwd, writes: candidate.writes })

        const run: ActiveRun = {
          task: candidate,
          activation,
          childSessionId,
          startController,
          timedOut: false,
          abortedByPolicyOrParent: false,
          lastProgressEmit: Date.now(),
          dirtyProgress: false,
          bashCallIds: [],
        }

        if (subscribeChildEvents !== undefined) {
          run.unsubscribe = subscribeChildEvents(childSessionId, (event) => {
            const st = states.get(candidate.id)
            if (st === undefined || st.status !== 'running') return
            let changed = false
            let next = st
            if (event.type === 'tool/call') {
              const data = event.data as { name?: string, callId?: string, arguments?: string }
              const toolName = data.name ?? 'tool'
              if (toolName === 'bash' && typeof data.callId === 'string') {
                run.bashCallIds.push(data.callId)
              }
              const summary = capText(`${toolName} ${summarizeToolCall(toolName, data.arguments ?? '')}`, TASK_TOOL_SUMMARY_MAX_CHARS)
              next = { ...next, toolCalls: next.toolCalls + 1, latestTool: summary }
              changed = true
            } else if (event.type === 'tool/result') {
              const data = event.data as { message?: { isError?: boolean, source?: { callId?: string }, content?: unknown } }
              const isErr = data?.message?.isError === true
              if (isErr) {
                next = { ...next, toolFailures: next.toolFailures + 1 }
                changed = true
              }
            } else if (event.type === 'assistant/message') {
              const content = (event.data as { message?: { content?: unknown } } | undefined)?.message?.content
              if (Array.isArray(content)) {
                let blocks = 0
                for (const b of content) {
                  if (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'reasoning') blocks += 1
                }
                if (blocks > 0) {
                  next = { ...next, reasoningBlocks: next.reasoningBlocks + blocks }
                  changed = true
                }
              }
            }
            if (!changed) return
            states.set(candidate.id, next)
            run.dirtyProgress = true
            const now = Date.now()
            if (now - run.lastProgressEmit >= progressThrottleMs) {
              run.lastProgressEmit = now
              run.dirtyProgress = false
              emitTaskRecord({
                op: 'update',
                task: {
                  id: candidate.id,
                  latestTool: next.latestTool,
                  toolCalls: next.toolCalls,
                  toolFailures: next.toolFailures,
                  reasoningBlocks: next.reasoningBlocks,
                },
              })
            }
          })
        }

        if (taskTimeoutMs > 0) {
          run.timeoutTimer = setTimeout(() => {
            run.timedOut = true
            void activation.dispose().catch(() => {})
          }, taskTimeoutMs)
        }

        activeRuns.set(candidate.id, run)

        activation.result.then(
          (result) => {
            settledQueue.push({ taskId: candidate.id, result })
            wake()
          },
          (error) => {
            settledQueue.push({ taskId: candidate.id, error })
            wake()
          },
        )
      }

      if (activeRuns.size === 0 && settledQueue.length === 0) {
        break
      }

      if (settledQueue.length === 0) {
        await new Promise<void>((resolve) => {
          wakeWaiter = resolve
          if (settledQueue.length > 0 || (signal.aborted && !disposedOnAbort)) {
            wakeWaiter = undefined
            resolve()
          }
        })
      }

      while (settledQueue.length > 0) {
        const settled = settledQueue.shift()!
        const run = activeRuns.get(settled.taskId)
        if (run === undefined) continue
        activeRuns.delete(settled.taskId)
        if (run.timeoutTimer !== undefined) clearTimeout(run.timeoutTimer)
        run.unsubscribe?.()
        unregisterChild?.(run.childSessionId)

        const finishedAt = Date.now()
        const curState = states.get(settled.taskId)!
        const baseState: PhaseTaskItem = {
          ...curState,
          finishedAt,
          durationMs: curState.startedAt !== undefined ? Math.max(0, finishedAt - curState.startedAt) : undefined,
        }

        let nextItem: PhaseTaskItem
        let summary: TaskResultSummary
        if (settled.result !== undefined) {
          const built = buildResultFromWorker(
            run.task,
            baseState,
            settled.result,
            run.timedOut,
            run.abortedByPolicyOrParent || signal.aborted,
          )
          nextItem = built.item
          summary = built.summary
        } else {
          const msg = run.timedOut
            ? `timeout after ${baseState.durationMs ?? taskTimeoutMs}ms`
            : (run.abortedByPolicyOrParent || signal.aborted)
              ? 'cancelled'
              : capText(settled.error instanceof Error ? settled.error.message : String(settled.error), TASK_ERROR_MAX_CHARS) || 'worker failed'
          const st: TaskStatus = (run.abortedByPolicyOrParent || signal.aborted) && !run.timedOut ? 'cancelled' : 'failed'
          nextItem = { ...baseState, status: st, error: msg, verifyPassed: false }
          summary = {
            id: run.task.id,
            title: run.task.title,
            mode: run.task.mode ?? 'subagent',
            status: st,
            durationMs: baseState.durationMs,
            childSessionId: run.childSessionId,
            filesChanged: [],
            verify: { cmd: run.task.verify, passed: false, snippet: msg },
            summary: msg,
            error: msg,
            replanTrigger: null,
          }
        }

        states.set(settled.taskId, nextItem)
        results.set(settled.taskId, summary)
        emitTaskRecord({
          op: 'update',
          task: {
            id: settled.taskId,
            status: nextItem.status,
            finishedAt: nextItem.finishedAt,
            durationMs: nextItem.durationMs,
            latestTool: nextItem.latestTool,
            toolCalls: nextItem.toolCalls,
            toolFailures: nextItem.toolFailures,
            reasoningBlocks: nextItem.reasoningBlocks,
            error: nextItem.error,
            verifyPassed: nextItem.verifyPassed,
          },
        })

        if (summary.replanTrigger !== null) {
          replanTriggered = true
          stopDispatching = true
          if (failurePolicy === 'fail-fast') {
            await disposeAllActive(true)
          }
        }
        if (nextItem.status === 'failed' || nextItem.status === 'blocked') {
          cascadeBlock(settled.taskId)
          if (failurePolicy === 'fail-fast') {
            stopDispatching = true
            await disposeAllActive(true)
          }
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', onParentAbort)
  }

  const taskItems = tasks.map(t => states.get(t.id)!)
  const orderedResults: TaskResultSummary[] = []
  for (const t of tasks) {
    const r = results.get(t.id)
    if (r !== undefined) orderedResults.push(r)
  }
  const pendingInlineTasks = tasks
    .filter(t => (t.mode ?? 'subagent') === 'inline' && states.get(t.id)?.status === 'pending')
    .map(t => ({
      id: t.id,
      title: t.title,
      instruction: t.instruction,
      verify: t.verify,
      dependsOn: [...t.dependsOn],
    }))

  const counts: Record<TaskStatus, number> = {
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    blocked: 0,
    cancelled: 0,
  }
  for (const item of taskItems) {
    counts[item.status] += 1
  }

  return {
    results: orderedResults,
    taskItems,
    pendingInlineTasks,
    counts,
    replanTriggered,
    cancelled,
  }
}

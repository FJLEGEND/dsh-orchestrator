import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { runParallelTasks } from '../parallel-runner.js'
import type { SubagentActivationSpecLike, SubagentResultLike, SubagentRuntimeLike } from '../parallel-runner.js'
import { roleProjectionDefinition } from '../projection.js'
import type { PlanTaskSpec, RoleUnitState, TaskRecordPayload } from '../types.js'

function task(over: Partial<PlanTaskSpec> & { id: string }): PlanTaskSpec {
  return {
    dependsOn: [],
    writes: [],
    title: `Task ${over.id}`,
    instruction: `Run ${over.id}`,
    verify: 'echo ok',
    ...over,
  }
}

function makeSubagentHarness(
  behavior: (spec: SubagentActivationSpecLike, ctx: { signal: AbortSignal, emitEvent: (ev: SessionEvent) => void }) => Promise<SubagentResultLike>,
  limit = 8,
) {
  let active = 0
  let maxObserved = 0
  let seq = 0
  const disposed: string[] = []
  const startedOrder: string[] = []
  const eventListeners = new Map<string, Set<(ev: SessionEvent) => void>>()

  const subagents: SubagentRuntimeLike = {
    maxActiveSubagents: limit,
    capacityOf: () => ({ running: active, limit }),
    startActivation: async (spec) => {
      if (active >= limit) {
        const err = new Error('capacity reached') as Error & { code?: string }
        err.code = 'ACTIVATION_LIMIT_REACHED'
        throw err
      }
      active += 1
      maxObserved = Math.max(maxObserved, active)
      seq += 1
      const childId = `child-${spec.name ?? seq}`
      startedOrder.push(spec.name ?? childId)
      const ctrl = new AbortController()
      const onParentAbort = () => ctrl.abort()
      spec.signal.addEventListener('abort', onParentAbort, { once: true })

      const emitEvent = (ev: SessionEvent) => {
        for (const fn of eventListeners.get(childId) ?? []) fn(ev)
      }

      const result = behavior(spec, { signal: ctrl.signal, emitEvent }).finally(() => {
        active = Math.max(0, active - 1)
        spec.signal.removeEventListener('abort', onParentAbort)
      })

      return {
        childId,
        name: spec.name ?? childId,
        result,
        dispose: async () => {
          disposed.push(childId)
          ctrl.abort()
        },
      }
    },
  }

  return {
    subagents,
    getMaxObserved: () => maxObserved,
    getDisposed: () => disposed,
    getStartedOrder: () => startedOrder,
    subscribeChildEvents: (childId: string, handler: (ev: SessionEvent) => void) => {
      let set = eventListeners.get(childId)
      if (!set) {
        set = new Set()
        eventListeners.set(childId, set)
      }
      set.add(handler)
      return () => { set!.delete(handler) }
    },
  }
}

function recordProjector() {
  let state: RoleUnitState = roleProjectionDefinition.apply(
    roleProjectionDefinition.init({} as never, 0 as never),
    {
      type: 'plugin:dsh-orchestrator/role',
      ignorable: true,
      seq: 1,
      time: 100,
      data: { role: 'executor', reason: 'handoff', plan: '# P\n## Goal\nTest', notes: null, reviewRound: 0, prev: 'planner', selection: { provider: 'e', model: 'm' } },
    } as unknown as SessionEvent,
  )
  let seq = 2
  const records: TaskRecordPayload[] = []
  const emitTaskRecord = (payload: TaskRecordPayload) => {
    records.push(payload)
    seq += 1
    state = roleProjectionDefinition.apply(state, {
      type: 'plugin:dsh-orchestrator/task',
      ignorable: true,
      seq,
      time: Date.now(),
      data: payload,
    } as unknown as SessionEvent)
  }
  return { emitTaskRecord, getState: () => state, records }
}

test('runParallelTasks schedules diamond DAG respecting maxParallelTasks, ready-queue without barrier, and inline resumption', async () => {
  const { subagents, getMaxObserved, subscribeChildEvents } = makeSubagentHarness(async (spec, { emitEvent }) => {
    const id = spec.name!
    await new Promise(r => setTimeout(r, id === 't2' ? 5 : 25))
    emitEvent({ type: 'tool/call', data: { callId: 'c1', name: 'edit', arguments: JSON.stringify({ path: `src/${id}.ts` }) } } as unknown as SessionEvent)
    return {
      output: [{ type: 'text', text: `${id} done` }],
      stopReason: 'completed',
      structured: {
        status: 'completed',
        summary: `Finished ${id}`,
        filesChanged: [`src/${id}.ts`],
        verify: { cmd: 'pnpm test', passed: true, snippet: 'ok' },
      },
    }
  })

  const tasks: PlanTaskSpec[] = [
    task({ id: 't1', writes: ['src/t1.ts'] }),
    task({ id: 't2', dependsOn: ['t1'], writes: ['src/t2.ts'] }),
    task({ id: 't3', dependsOn: ['t1'], writes: ['src/t3.ts'] }),
    task({ id: 't4', dependsOn: ['t1'], writes: ['src/t4.ts'] }),
    task({ id: 't5', dependsOn: ['t2'], writes: ['src/t5.ts'] }), // depends only on fast t2
    task({ id: 't6', dependsOn: ['t3', 't4', 't5'], writes: ['src/all.ts'], mode: 'inline' }),
  ]

  const proj = recordProjector()
  const out1 = await runParallelTasks({
    subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks,
    planGoal: 'Build feature',
    cwd: '/repo',
    maxParallelTasks: 2,
    taskTimeoutMs: 5000,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    progressThrottleMs: 0,
    subscribeChildEvents,
    emitTaskRecord: proj.emitTaskRecord,
  })

  assert.equal(getMaxObserved(), 2, 'strictly respects maxParallelTasks=2')
  assert.equal(out1.counts.completed, 5)
  assert.equal(out1.counts.pending, 1)
  assert.deepEqual(out1.pendingInlineTasks.map(t => t.id), ['t6'])
  assert.equal(proj.getState().phase.toolCalls, 5, 'subagent tool calls folded into phase activity')

  // Resume with inline t6 completed.
  const out2 = await runParallelTasks({
    subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks,
    existingStates: new Map(out1.taskItems.map(i => [i.id, i])),
    existingResults: new Map(out1.results.map(r => [r.id, r])),
    completedInlineIds: ['t6'],
    planGoal: 'Build feature',
    cwd: '/repo',
    maxParallelTasks: 2,
    taskTimeoutMs: 5000,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    emitTaskRecord: proj.emitTaskRecord,
  })
  assert.equal(out2.counts.completed, 6)
  assert.equal(out2.pendingInlineTasks.length, 0)
})

test('runParallelTasks cascades blocked on failure, supports continue vs fail-fast, and handles timeout/abort', async () => {
  // 1. continue mode: t2 fails -> t4 blocked, t3 completes
  const hContinue = makeSubagentHarness(async (spec) => {
    if (spec.name === 't2') {
      return { output: [{ type: 'text', text: 'boom' }], stopReason: 'error', diagnostic: 'compile error' }
    }
    await new Promise(r => setTimeout(r, 20))
    return { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' } // no structured -> fallback test too!
  })
  const proj1 = recordProjector()
  const tasks: PlanTaskSpec[] = [
    task({ id: 't2', writes: ['a.ts'] }),
    task({ id: 't3', writes: ['b.ts'] }),
    task({ id: 't4', dependsOn: ['t2'], writes: ['c.ts'] }),
  ]
  const resContinue = await runParallelTasks({
    subagents: hContinue.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks,
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 3,
    taskTimeoutMs: 5000,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    emitTaskRecord: proj1.emitTaskRecord,
  })
  assert.equal(resContinue.counts.failed, 1)
  assert.equal(resContinue.counts.blocked, 1)
  assert.equal(resContinue.counts.completed, 1)
  const r3 = resContinue.results.find(r => r.id === 't3')!
  assert.equal(r3.structuredFallback, true)
  const t4 = resContinue.taskItems.find(i => i.id === 't4')!
  assert.equal(t4.blockedBy, 't2')

  // 2. fail-fast mode: t2 fails -> t3 is disposed & cancelled
  const hFast = makeSubagentHarness(async (spec, { signal }) => {
    if (spec.name === 't2') {
      return { output: [], stopReason: 'completed', structured: { status: 'completed', summary: 'x', filesChanged: [], verify: { cmd: 'test', passed: false, snippet: '1 failed' } } }
    }
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  const resFast = await runParallelTasks({
    subagents: hFast.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks,
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 3,
    taskTimeoutMs: 5000,
    failurePolicy: 'fail-fast',
    signal: new AbortController().signal,
    staggerMs: 0,
    emitTaskRecord: () => {},
  })
  assert.equal(resFast.counts.failed, 1)
  assert.equal(resFast.counts.cancelled, 1)
  assert.equal(resFast.counts.blocked, 1)
  assert.equal(hFast.getDisposed().length, 1)

  // 3. Per-task timeout disposes slow worker and marks failed
  const hTimeout = makeSubagentHarness(async (_spec, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  const resTimeout = await runParallelTasks({
    subagents: hTimeout.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [task({ id: 'slow', writes: ['s.ts'] })],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 1,
    taskTimeoutMs: 25,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    emitTaskRecord: () => {},
  })
  assert.equal(resTimeout.counts.failed, 1)
  assert.match(resTimeout.results[0]!.error!, /timeout/)

  // 4. Parent signal abort disposes running tasks and leaves unstarted dependent pending
  const parentCtrl = new AbortController()
  const hAbort = makeSubagentHarness(async (_spec, { signal }) => {
    setTimeout(() => parentCtrl.abort(), 15)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  const resAbort = await runParallelTasks({
    subagents: hAbort.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [
      task({ id: 'a1', writes: ['a.ts'] }),
      task({ id: 'a2', dependsOn: ['a1'], writes: ['b.ts'] }),
    ],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 2,
    taskTimeoutMs: 5000,
    failurePolicy: 'continue',
    signal: parentCtrl.signal,
    staggerMs: 0,
    emitTaskRecord: () => {},
  })
  assert.equal(resAbort.cancelled, true)
  assert.equal(resAbort.counts.cancelled, 1)
  assert.equal(resAbort.counts.pending, 1)
})

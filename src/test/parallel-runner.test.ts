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

test('runParallelTasks graceful timeout sends stop message and preserves structured wrap-up without force-dispose', async () => {
  const sentMessages: Array<{ targetId: string, text: string }> = []
  const h = makeSubagentHarness(async (spec, { signal, emitEvent }) => {
    emitEvent({ type: 'tool/call', data: { callId: 'c1', name: 'edit', arguments: JSON.stringify({ path: 'src/part.ts' }) } } as unknown as SessionEvent)
    return await new Promise<SubagentResultLike>((resolve) => {
      const onAbort = () => resolve({ output: [], stopReason: 'aborted' })
      signal.addEventListener('abort', onAbort, { once: true })
      const timer = setInterval(() => {
        if (sentMessages.length > 0) {
          clearInterval(timer)
          signal.removeEventListener('abort', onAbort)
          resolve({
            output: [{ type: 'text', text: 'Wrapped up cleanly after timeout notice.' }],
            stopReason: 'completed',
            structured: {
              status: 'blocked',
              summary: 'Completed parser changes; tests remain.',
              filesChanged: ['src/part.ts'],
              verify: { cmd: 'pnpm test', passed: false, snippet: 'paused before full test run' },
              error: 'stopped at soft timeout',
            },
          })
        }
      }, 5)
    })
  })
  h.subagents.sendMessage = async (_sender, targetId, content) => {
    const text = content
      .filter((b): b is { type: 'text', text: string } => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    sentMessages.push({ targetId: String(targetId), text })
    return 'msg-1'
  }

  const updates: TaskRecordPayload[] = []
  const out = await runParallelTasks({
    subagents: h.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [task({ id: 'graceful-task', title: 'Parser work', writes: ['src/part.ts'] })],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 1,
    taskTimeoutMs: 25,
    taskGraceTimeoutMs: 500,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    progressThrottleMs: 0,
    subscribeChildEvents: h.subscribeChildEvents,
    emitTaskRecord: (payload) => { updates.push(payload) },
  })

  assert.equal(sentMessages.length, 1, 'smooth-stop message sent once at taskTimeoutMs')
  assert.match(sentMessages[0]!.text, /TIMEOUT NOTICE/)
  assert.equal(h.getDisposed().length, 0, 'must not force-dispose when subagent wraps up within grace window')
  const r = out.results[0]!
  assert.equal(r.status, 'blocked')
  assert.equal(r.timeoutPhase, 'graceful')
  assert.equal(r.resumable, true)
  assert.equal(r.subagentName, 'graceful-task')
  assert.equal(r.childSessionId, 'child-graceful-task')
  assert.deepEqual(r.filesChanged, ['src/part.ts'])
  assert.equal(r.summary, 'Completed parser changes; tests remain.')
  assert.match(r.partialContent ?? '', /Wrapped up cleanly/)
  assert.ok(updates.some(u => u.op === 'update' && u.task.latestTool?.includes('graceful stop requested')))
})

test('runParallelTasks force-stops after grace expires and captures partial content & files from live events and snapshot', async () => {
  // Case A: live events capture assistant text + edited file before force-dispose
  const sentMessages: string[] = []
  const hLive = makeSubagentHarness(async (_spec, { signal, emitEvent }) => {
    await new Promise<void>(resolve => setImmediate(resolve))
    emitEvent({ type: 'tool/call', data: { callId: 'e1', name: 'edit', arguments: JSON.stringify({ path: 'src/alpha.ts' }) } } as unknown as SessionEvent)
    emitEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Found root cause in alpha parser; refactoring helper now.' }] } },
    } as unknown as SessionEvent)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  hLive.subagents.sendMessage = async (_sender, _targetId, content) => {
    sentMessages.push(JSON.stringify(content))
    return 'msg-live'
  }

  const outLive = await runParallelTasks({
    subagents: hLive.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [task({ id: 'force-live', writes: ['src/alpha.ts'] })],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 1,
    taskTimeoutMs: 20,
    taskGraceTimeoutMs: 40,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    progressThrottleMs: 0,
    subscribeChildEvents: hLive.subscribeChildEvents,
    emitTaskRecord: () => {},
  })

  assert.equal(sentMessages.length, 1)
  assert.equal(hLive.getDisposed().length, 1, 'force-disposed after grace window expired')
  const rLive = outLive.results[0]!
  assert.equal(rLive.status, 'failed')
  assert.equal(rLive.timeoutPhase, 'forced')
  assert.equal(rLive.resumable, true)
  assert.equal(rLive.subagentName, 'force-live')
  assert.match(rLive.error ?? '', /timeout.*forced/)
  assert.deepEqual(rLive.filesChanged, ['src/alpha.ts'])
  assert.match(rLive.partialContent ?? '', /Found root cause in alpha parser/)
  assert.match(rLive.summary, /Found root cause in alpha parser/)

  // Case B: snapshot fallback when no live subscriber received events and activation.result rejects
  const hSnap = makeSubagentHarness(async (_spec, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    throw new Error('forced teardown error')
  })
  hSnap.subagents.sendMessage = async () => 'msg-snap'
  const outSnap = await runParallelTasks({
    subagents: hSnap.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [task({ id: 'force-snap', writes: ['src/beta.ts'] })],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 1,
    taskTimeoutMs: 20,
    taskGraceTimeoutMs: 30,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    readChildSnapshot: () => [
      { type: 'tool/call', data: { callId: 'w1', name: 'write', arguments: JSON.stringify({ file_path: 'src/beta.ts' }) } } as unknown as SessionEvent,
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'Snapshot progress: beta.ts written, pending lint.' }] } },
      } as unknown as SessionEvent,
    ],
    emitTaskRecord: () => {},
  })

  const rSnap = outSnap.results[0]!
  assert.equal(rSnap.status, 'failed')
  assert.equal(rSnap.timeoutPhase, 'forced')
  assert.equal(rSnap.resumable, true)
  assert.equal(rSnap.subagentName, 'force-snap')
  assert.deepEqual(rSnap.filesChanged, ['src/beta.ts'])
  assert.match(rSnap.partialContent ?? '', /Snapshot progress: beta\.ts written/)
  assert.match(rSnap.summary, /Snapshot progress: beta\.ts written/)
})

test('runParallelTasks falls back to force-stop when sendMessage rejects and cancels immediately on parent abort during grace', async () => {
  // 1. sendMessage rejects -> falls back to immediate force-dispose without waiting for long grace window
  const hReject = makeSubagentHarness(async (_spec, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  hReject.subagents.sendMessage = async () => { throw new Error('child unreachable') }
  const startReject = Date.now()
  const outReject = await runParallelTasks({
    subagents: hReject.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [task({ id: 'reject-msg' })],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 1,
    taskTimeoutMs: 20,
    taskGraceTimeoutMs: 5000,
    failurePolicy: 'continue',
    signal: new AbortController().signal,
    staggerMs: 0,
    emitTaskRecord: () => {},
  })
  assert.ok(Date.now() - startReject < 1000, 'should not wait for 5s grace window when sendMessage fails')
  assert.equal(hReject.getDisposed().length, 1)
  assert.equal(outReject.results[0]!.timeoutPhase, 'forced')

  // 2. Parent abort during grace window cancels immediately without waiting for 5s grace window
  const parentCtrl = new AbortController()
  const hParent = makeSubagentHarness(async (_spec, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  hParent.subagents.sendMessage = async () => {
    setTimeout(() => parentCtrl.abort(), 15)
    return 'msg-grace'
  }
  const startAbort = Date.now()
  const outAbort = await runParallelTasks({
    subagents: hParent.subagents,
    parentAgent: {} as never,
    parentSession: {} as never,
    tasks: [task({ id: 'abort-grace' })],
    planGoal: '',
    cwd: '/repo',
    maxParallelTasks: 1,
    taskTimeoutMs: 20,
    taskGraceTimeoutMs: 5000,
    failurePolicy: 'continue',
    signal: parentCtrl.signal,
    staggerMs: 0,
    emitTaskRecord: () => {},
  })
  assert.ok(Date.now() - startAbort < 1000, 'parent abort must interrupt grace period immediately')
  assert.equal(outAbort.cancelled, true)
  assert.equal(outAbort.results[0]!.status, 'cancelled')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ROUTE } from '../index.js'
import { createSession, makeFakeAgent, mountRealSessionOrchestrator } from './harness.js'

test('subagent safety: child session routes via parent executor route and enforces EXECUTOR_DENIED', async () => {
  let activeChildren = 0
  const env = await mountRealSessionOrchestrator({
    workspaceScoped: true,
    workspaces: {
      '/work/custom': {
        executor: { provider: 'ws-exec', model: 'ws-cheap', effort: 'low' },
      },
    },
  }, {
    subagents: {
      maxActiveSubagents: 8,
      startActivation: async () => { throw new Error('unused') },
      capacityOf: () => ({ running: activeChildren, limit: 8 }),
    },
  })

  try {
    const data = await env.ctx.sessionData.create(SessionId('root-safe-1'), { cwd: '/work/custom' })
    const rootSession = env.ctx.sessions.prepare(data, { mode: 'create' })
    env.ctx.sessions.enter(rootSession)
    env.ctx.sessions.announce(rootSession)

    const rootAgent = makeFakeAgent(rootSession, { provider: ROUTE, model: 'orchestrator' })
    env.agents.set(rootSession.header.id, rootAgent)

    // Enter planner, then handoff to executor.
    const preStep = env.listeners.get('agent/pre-step')?.[0]!
    await preStep({ agent: rootAgent, messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] }], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    rootSession.append([['user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] }, { surfaceOp: 'append' }]] as never)
    await new Promise(resolve => setImmediate(resolve))

    const handoff = env.tools.get('orchestrator_handoff')!
    await handoff.execute({ plan: '# Plan\n## Steps\n1. Run — verify: ok' }, { agent: rootAgent, signal: new AbortController().signal })

    // Create a depth-1 child session linked to rootSession.
    const childData = await env.ctx.sessionData.create(SessionId('child-safe-1'), {
      parentSession: rootSession.header.id,
      delegationDepth: 1,
      origin: 'subagent',
    } as never)
    const childSession = env.ctx.sessions.prepare(childData, { mode: 'create' })
    env.ctx.sessions.enter(childSession)
    env.ctx.sessions.announce(childSession)
    const childAgent = makeFakeAgent(childSession, { provider: ROUTE, model: 'orchestrator' })
    env.agents.set(childSession.header.id, childAgent)

    for (const h of env.listeners.get('agent/created') ?? []) {
      await h({ agent: childAgent })
    }

    // 1. Adapter routeFor routes child conversation requests to workspace-resolved executor route (NOT global planner!).
    const adapter = (env.orchestrator as unknown as {
      adapter: { routeFor: (opts: { sessionId?: unknown, purpose?: string, model?: string }) => { provider: string, model: string } | undefined }
    }).adapter
    const childRoute = adapter.routeFor({ sessionId: childSession.header.id, model: 'orchestrator' })
    assert.deepEqual(childRoute, { provider: 'ws-exec', model: 'ws-cheap', reasoningEffort: 'low' })
    const auxRoute = adapter.routeFor({ sessionId: childSession.header.id, purpose: 'session-title', model: 'orchestrator' })
    assert.equal(auxRoute?.model, 'glm-5.4')

    // 2. roleDenial blocks ask_user_question / create_goal / orchestrator_handoff / orchestrator_run_tasks on orchestrated child.
    const preExec = env.listeners.get('tools/pre-execute')?.[0]!
    for (const tool of ['ask_user_question', 'create_goal', 'update_goal', 'orchestrator_handoff', 'orchestrator_run_tasks']) {
      const res = await preExec({ agent: childAgent, name: tool, arguments: {}, signal: new AbortController().signal }, async () => ({ kind: 'allow' })) as { kind: string }
      assert.equal(res.kind, 'deny', `${tool} must be denied on orchestrated child`)
    }
    const allowedRead = await preExec({ agent: childAgent, name: 'read', arguments: { path: 'a.ts' }, signal: new AbortController().signal }, async () => ({ kind: 'allow' })) as { kind: string }
    assert.equal(allowedRead.kind, 'allow')

    // 3. turn-stopping does NOT switch back to planner while activeChildren > 0.
    activeChildren = 1
    const turnStop = env.listeners.get('agent/turn-stopping')?.[0]!
    await turnStop({ agent: rootAgent, signal: new AbortController().signal })
    assert.equal((env.orchestrator as unknown as { state: (s: unknown) => { role: string } }).state(rootSession).role, 'executor')
    assert.equal(rootAgent.steered.length, 1, 'no review steer while subagent is still running')

    // Once activeChildren drops to 0, turn-stopping hands back to planner normally.
    activeChildren = 0
    await turnStop({ agent: rootAgent, signal: new AbortController().signal })
    assert.equal((env.orchestrator as unknown as { state: (s: unknown) => { role: string } }).state(rootSession).role, 'planner')
  } finally {
    await env.dispose()
  }
})

test('subagent safety: non-orchestrated child subagents are unaffected by roleDenial', async () => {
  const env = await mountRealSessionOrchestrator()
  try {
    const plainParent = await createSession(env, 'plain-parent')
    const childData = await env.ctx.sessionData.create(SessionId('plain-child'), {
      parentSession: plainParent.header.id,
      delegationDepth: 1,
      origin: 'subagent',
    } as never)
    const childSession = env.ctx.sessions.prepare(childData, { mode: 'create' })
    env.ctx.sessions.enter(childSession)
    env.ctx.sessions.announce(childSession)
    const childAgent = makeFakeAgent(childSession, { provider: 'zai', model: 'glm-5.4' })

    const preExec = env.listeners.get('tools/pre-execute')?.[0]!
    const res = await preExec({ agent: childAgent, name: 'ask_user_question', arguments: {}, signal: new AbortController().signal }, async () => ({ kind: 'allow' })) as { kind: string }
    assert.equal(res.kind, 'allow')
  } finally {
    await env.dispose()
  }
})

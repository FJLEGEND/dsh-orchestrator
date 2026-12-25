// Modified by FJLEGEND for the @fjlegend/dsh-orchestrator fork (package identity assertions updated). See NOTICE.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

test('package.json#dsh.opentui declares a valid Tier-B manifest and existing entry', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
    files?: string[]
    dsh?: {
      opentui?: {
        apiVersion?: number
        entry?: string
        slots?: string[]
        eventPrefixes?: string[]
      }
    }
  }
  assert.ok(pkg.files?.includes('opentui'), 'files must ship opentui/')
  const manifest = pkg.dsh?.opentui
  assert.ok(manifest, 'dsh.opentui must exist')
  assert.equal(manifest.apiVersion, 1)
  assert.equal(manifest.entry, './opentui/index.mjs')
  assert.equal(existsSync(join(REPO_ROOT, manifest.entry!)), true, 'declared entry must exist on disk')
  assert.deepEqual(manifest.slots, ['session.dock', 'session.transcript.card', 'session.panel'])
  assert.deepEqual(manifest.eventPrefixes, ['plugin:dsh-orchestrator/'])
})

test('opentui/index.mjs exports createOpenTuiPlugin with working dock/card/panel slots and pure summaries', async () => {
  const mod = await import(join(REPO_ROOT, 'opentui', 'index.mjs')) as {
    PLUGIN_ID: string
    buildDockSummary: (state: unknown) => { active: boolean, role: string, text: string, badges: string[] }
    buildCardSummary: (type: string, data: unknown) => { isFinal: boolean, header: string, metrics: string, body: string }
    buildInspectorTabs: (state: unknown) => Array<{ id: string, title: string, lines: string[] }>
    createOpenTuiPlugin: (ctx: unknown) => Promise<{
      id: string
      slots: Record<string, (ctx: unknown, props: Record<string, unknown>) => unknown>
    }>
  }

  assert.equal(mod.PLUGIN_ID, '@fjlegend/dsh-orchestrator')

  // Pure summary helpers
  assert.equal(mod.buildDockSummary({ role: null }).active, false)
  const dockSum = mod.buildDockSummary({
    role: 'executor',
    reviewRound: 1,
    maxReviewRounds: 5,
    selection: { provider: 'zai', model: 'glm-5.3-flash' },
    taskItems: [{ status: 'completed' }, { status: 'running' }],
  })
  assert.equal(dockSum.active, true)
  assert.match(dockSum.text, /EXECUTOR/)
  assert.match(dockSum.text, /R1\/5/)
  assert.match(dockSum.text, /DAG 1\/2/)

  const cardSum = mod.buildCardSummary('orchestrator-final', {
    role: 'planner',
    reason: 'done',
    summary: 'All tests passed.',
    phaseSteps: 3,
    phase: { toolCalls: 5, toolFailures: 1 },
  })
  assert.equal(cardSum.isFinal, true)
  assert.match(cardSum.header, /Done/)
  assert.match(cardSum.metrics, /3 steps · 5 tools · 1 fail/)
  assert.equal(cardSum.body, 'All tests passed.')

  const tabs = mod.buildInspectorTabs({
    role: 'planner',
    reviewRound: 2,
    plan: '# Plan\n1. Step A',
    taskItems: [{ id: 't1', status: 'completed', title: 'Task 1' }],
    phaseLog: [{ role: 'executor', openReason: 'handoff', closedReason: 'review', reviewRound: 1 }],
  })
  assert.equal(tabs.length, 3)
  assert.deepEqual(tabs.map(t => t.id), ['overview', 'tasks', 'phases'])

  // Slot execution with stubbed @opentui/solid reconciler primitives
  const runtime = {
    createElement: (tag: string) => ({ tag, props: {} as Record<string, unknown>, children: [] as unknown[] }),
    setProp: (node: { props: Record<string, unknown> }, k: string, v: unknown) => { node.props[k] = v },
    insert: (node: { children: unknown[] }, child: unknown) => { node.children.push(child) },
  }
  const plugin = await mod.createOpenTuiPlugin({ runtime })
  assert.equal(plugin.id, '@fjlegend/dsh-orchestrator')
  assert.equal(typeof plugin.slots['session.dock'], 'function')
  assert.equal(typeof plugin.slots['session.transcript.card'], 'function')
  assert.equal(typeof plugin.slots['session.panel'], 'function')

  assert.equal(plugin.slots['session.dock']!({}, { state: () => ({ role: null }) }), null)
  const dockNode = plugin.slots['session.dock']!({}, { state: () => ({ role: 'planner', reviewRound: 0 }) }) as { tag: string }
  assert.equal(dockNode.tag, 'box')
  const cardNode = plugin.slots['session.transcript.card']!({}, {
    recordType: 'orchestrator-phase',
    recordData: { role: 'executor', reason: 'handoff', plan: '# Do work' },
  }) as { tag: string }
  assert.equal(cardNode.tag, 'box')
  const panelNode = plugin.slots['session.panel']!({}, {
    state: () => ({ role: 'planner', plan: '# P', taskItems: [], phaseLog: [] }),
  }) as { tag: string }
  assert.equal(panelNode.tag, 'box')
})

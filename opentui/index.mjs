/**
 * Tier-B OpenTUI Slot plugin entry for `@fjlegend/dsh-orchestrator` (ADR-0015).
 *
 * Modified by FJLEGEND for the @fjlegend/dsh-orchestrator fork (package identity renamed). See NOTICE.
 *
 * Pure zero-build ESM using `@opentui/solid`'s runtime reconciler primitives
 * (`createElement`, `setProp`, `insert`) injected as host singletons by
 * `@opentui/core/runtime-plugin`. No JSX transpilation or Solid build step is
 * required; Node tests can also invoke `createOpenTuiPlugin()` with a custom
 * `runtime` stub or inspect pure view-model helpers directly.
 */

export const PLUGIN_ID = '@fjlegend/dsh-orchestrator'
export const API_VERSION = 1

/** Build a compact single-line summary for the `session.dock` slot. */
export function buildDockSummary(state) {
  if (!state || typeof state !== 'object') {
    return { active: false, role: 'idle', text: '', badges: [] }
  }
  const role = state.role ?? null
  if (role === null) {
    return { active: false, role: 'idle', text: '', badges: [] }
  }
  const round = typeof state.reviewRound === 'number' ? state.reviewRound : 0
  const maxRound = typeof state.maxReviewRounds === 'number' ? state.maxReviewRounds : undefined
  const roundText = maxRound !== undefined ? `R${round}/${maxRound}` : `R${round}`
  const model = state.selection && state.selection.provider && state.selection.model
    ? `${state.selection.provider}/${state.selection.model}`
    : ''
  const tasks = Array.isArray(state.taskItems) ? state.taskItems : []
  const taskDone = tasks.filter(t => t && t.status === 'completed').length
  const todos = Array.isArray(state.sessionTodos)
    ? state.sessionTodos
    : (Array.isArray(state.activeCard?.todos) ? state.activeCard.todos : [])
  const todoDone = todos.filter(t => t && t.status === 'completed').length
  const progress = tasks.length > 0
    ? `DAG ${taskDone}/${tasks.length}`
    : (todos.length > 0 ? `Todo ${todoDone}/${todos.length}` : '')
  const badges = [
    String(role).toUpperCase(),
    roundText,
    ...(progress ? [progress] : []),
    ...(model ? [model] : []),
  ]
  return {
    active: true,
    role: String(role),
    badges,
    text: badges.join(' · '),
  }
}

/** Build a structured summary for `session.transcript.card` entries. */
export function buildCardSummary(recordType, recordData) {
  const data = recordData && typeof recordData === 'object' ? recordData : {}
  const role = typeof data.role === 'string' ? data.role : 'orchestrator'
  const reason = typeof data.reason === 'string' ? data.reason : ''
  const model = data.selection && data.selection.provider && data.selection.model
    ? `${data.selection.provider}/${data.selection.model}`
    : ''
  const phase = data.phase && typeof data.phase === 'object' ? data.phase : {}
  const toolCalls = typeof phase.toolCalls === 'number' ? phase.toolCalls : 0
  const toolFailures = typeof phase.toolFailures === 'number' ? phase.toolFailures : 0
  const steps = typeof data.phaseSteps === 'number' ? data.phaseSteps : 0
  const isFinal = recordType === 'orchestrator-final' || data.reason === 'done'
  const header = [
    isFinal ? 'Orchestrator · Done' : `Orchestrator · ${role.toUpperCase()}`,
    ...(reason && !isFinal ? [reason] : []),
    ...(model ? [model] : []),
  ].join(' · ')
  const metrics = `${steps} step${steps === 1 ? '' : 's'} · ${toolCalls} tool${toolCalls === 1 ? '' : 's'}${toolFailures > 0 ? ` · ${toolFailures} fail` : ''}`
  const body = typeof data.summary === 'string' && data.summary.trim() !== ''
    ? data.summary.trim()
    : (typeof data.notes === 'string' && data.notes.trim() !== ''
        ? data.notes.trim()
        : (typeof data.plan === 'string' ? data.plan.trim().slice(0, 600) : ''))
  return { isFinal, header, metrics, body }
}

/** Build the 3-tab Inspector structure for the `session.panel` slot. */
export function buildInspectorTabs(state) {
  const s = state && typeof state === 'object' ? state : {}
  const tasks = Array.isArray(s.taskItems) ? s.taskItems : []
  const phases = Array.isArray(s.phaseLog) ? s.phaseLog : []
  const plan = typeof s.plan === 'string' ? s.plan : ''
  return [
    {
      id: 'overview',
      title: 'Overview & Plan',
      lines: [
        `Role: ${s.role ?? 'off'}`,
        `Reason: ${s.reason ?? '—'}`,
        `Review round: ${s.reviewRound ?? 0}`,
        `Steps: ${s.executorSteps ?? 0}`,
        ...(plan ? ['', ...plan.split('\n').slice(0, 40)] : ['(no active plan)']),
      ],
    },
    {
      id: 'tasks',
      title: 'Tasks & DAG',
      lines: tasks.length > 0
        ? tasks.map(t => `[${t.status ?? 'pending'}] ${t.id ?? '?'}: ${t.title ?? ''}${t.error ? ` — ${t.error}` : ''}`)
        : ['(no parallel tasks)'],
    },
    {
      id: 'phases',
      title: 'Phases & Activity',
      lines: phases.length > 0
        ? phases.slice(-20).map(p => `${p.role ?? '?'} (${p.openReason ?? '?'} → ${p.closedReason ?? '?'}) R${p.reviewRound ?? 0}`)
        : ['(no completed phases yet)'],
    },
  ]
}

/** Render helper over `@opentui/solid` reconciler primitives. */
function makeElementHelper(ui) {
  return function el(tag, props, children) {
    const node = ui.createElement(tag)
    if (props && typeof props === 'object') {
      for (const [k, v] of Object.entries(props)) {
        if (v !== undefined) ui.setProp(node, k, v)
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children]
      for (const child of list) {
        if (child !== undefined && child !== null && child !== false) {
          ui.insert(node, child)
        }
      }
    }
    return node
  }
}

async function resolveUiPrimitives(hostCtx) {
  if (hostCtx && hostCtx.runtime && typeof hostCtx.runtime.createElement === 'function') {
    return hostCtx.runtime
  }
  const solid = await import('@opentui/solid')
  return {
    createElement: solid.createElement,
    setProp: solid.setProp,
    insert: solid.insert,
  }
}

function readStateFromRecord(record) {
  if (!record || typeof record !== 'object') return undefined
  return record.data && typeof record.data === 'object' ? record.data : undefined
}

/**
 * Factory invoked by `dsh-opentui`'s Tier-B `loadTierBPlugins`.
 * Registers `session.dock`, `session.transcript.card`, and `session.panel`.
 */
export async function createOpenTuiPlugin(hostCtx) {
  const ui = await resolveUiPrimitives(hostCtx)
  const el = makeElementHelper(ui)
  const readVal = (maybeAccessor) => (typeof maybeAccessor === 'function' ? maybeAccessor() : maybeAccessor)

  return {
    id: PLUGIN_ID,
    slots: {
      'session.dock': (_ctx, props) => {
        const state = props && props.state ? readVal(props.state) : undefined
        const summary = buildDockSummary(state)
        if (!summary.active) return null
        return el(
          'box',
          {
            flexDirection: 'row',
            height: 1,
            width: '100%',
            paddingLeft: 1,
            paddingRight: 1,
          },
          el('text', { fg: '#7aa2f7', wrapMode: 'none' }, `${summary.text}  [Alt+O]`),
        )
      },

      'session.transcript.card': (_ctx, props) => {
        const summary = buildCardSummary(props?.recordType, props?.recordData)
        return el(
          'box',
          {
            flexDirection: 'column',
            border: ['left'],
            borderColor: summary.isFinal ? '#9ece6a' : '#7aa2f7',
            paddingLeft: 1,
            paddingRight: 1,
            width: '100%',
          },
          [
            el('text', { fg: summary.isFinal ? '#9ece6a' : '#7aa2f7', wrapMode: 'none' }, `${summary.header}  (${summary.metrics})`),
            ...(summary.body ? [el('text', { fg: '#c0caf5', wrapMode: 'word' }, summary.body)] : []),
          ],
        )
      },

      'session.panel': (_ctx, props) => {
        const state = readStateFromRecord(props?.state ? { data: readVal(props.state) } : undefined)
        const tabs = buildInspectorTabs(state)
        const sections = tabs.flatMap(tab => [
          el('text', { fg: '#7aa2f7', wrapMode: 'none' }, `── ${tab.title} ──`),
          ...tab.lines.map(line => el('text', { fg: '#c0caf5', wrapMode: 'word' }, line)),
        ])
        return el(
          'box',
          {
            flexDirection: 'column',
            width: '100%',
            paddingLeft: 1,
            paddingRight: 1,
          },
          [
            el('text', { fg: '#bb9af7', wrapMode: 'none' }, 'Orchestrator Inspector (Esc to close)'),
            ...sections,
          ],
        )
      },
    },
  }
}

export default {
  id: PLUGIN_ID,
  apiVersion: API_VERSION,
  createOpenTuiPlugin,
}

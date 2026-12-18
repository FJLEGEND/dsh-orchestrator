/**
 * Host-side exact `/api` route serving the settings page's tool catalog for
 * `plannerExtraTools` suggestions. Mirrors decision-stats-rpc's envelope
 * handling and always answers a structured envelope, never a thrown exception.
 *
 * No cache and no `tools/change` subscription: the client pulls once when the
 * Loop tab opens (and on refocus after 60 s), and a `tools/change` listener
 * that throws makes the host roll back the registration with an AggregateError.
 *
 * @module tool-catalog-rpc
 */
import type {} from '@deepseek-ai/dsh-client-connection'
import type { Context } from '@deepseek-ai/cordis'
import { parseClientRequest } from './quota-rpc.js'
import { PLANNER_ALLOWED_TOOLS, PLANNER_DENIED_GROUPS, PLANNER_EXTRA_TOOL_RE } from './policy.js'

/** Exact path of the tool catalog endpoint. */
export const TOOL_CATALOG_API_PATH = '/api/dsh-orchestrator/tool-catalog'
const METHOD = TOOL_CATALOG_API_PATH.slice('/api/'.length)

/** Description truncation cap, in Unicode code points. */
export const TOOL_DESCRIPTION_MAX = 160

/**
 * Tool names never listed as extra-tool candidates. `orchestrator_run_tasks`
 * is executor-only (never in the planner's tool set); index.ts adds RUN_TASKS
 * to the same set when wiring the route so the name has one source of truth.
 */
export const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(['orchestrator_run_tasks'])

export type ToolCatalogSourceKind = 'live' | 'static' | 'ptc-degraded'
export type ToolCatalogReason = 'unavailable' | 'composition' | 'empty' | 'ptc'

/** One candidate row. Only name + truncated description cross the wire. */
export interface ToolCatalogEntry {
  name: string
  description: string
  builtin: boolean
  denied: boolean
  used: number
}

export interface ToolsCatalogReply {
  source: ToolCatalogSourceKind
  /** Present only when `source !== 'live'`. */
  reason?: ToolCatalogReason
  tools: ToolCatalogEntry[]
  /** Live sessions whose projection fold was read successfully (diagnostic). */
  sessions: number
}

/** Per-request usage overlay: tool call counts and the number of sessions read. */
export interface ToolCatalogUsage {
  counts: Record<string, number>
  sessions: number
}

/** What the route needs from the host: a lazy live list and the used overlay. */
export interface ToolCatalogSource {
  /** May throw; the handler classifies the failure into the degradation chain. */
  listTools(): readonly { name: string; description?: string }[]
  /**
   * Contract: does not throw; the handler still guards the call. One call
   * returns both the used counts and the session count so the host walks its
   * live sessions once per request.
   */
  usage(): ToolCatalogUsage
  /** Overrides the hidden set; index.ts passes one containing RUN_TASKS. */
  hiddenNames?: ReadonlySet<string>
}

/** Failure kinds the source/handler can hand to `toolCatalogOf`. */
export type ToolCatalogFailure = 'unavailable' | 'composition'

interface ConnectionFetchRegistrar {
  fetch: {
    register(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch(request: Request): Promise<Response>
    }): void
  }
}

const DENIED_NAMES: ReadonlySet<string> = new Set(PLANNER_DENIED_GROUPS.flatMap(group => group.tools))

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a)
  const right = Array.from(b)
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const ac = left[index]!.codePointAt(0)!
    const bc = right[index]!.codePointAt(0)!
    if (ac !== bc) return ac - bc
  }
  return left.length - right.length
}

/** Combine whitespace, drop control characters, and truncate to 160 code points. */
function cleanDescription(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  let withoutControls = ''
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!
    if (cp === 0x09 || cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d) {
      withoutControls += ' '
    } else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      continue
    } else {
      withoutControls += ch
    }
  }
  const collapsed = withoutControls.replace(/\s+/g, ' ').trim()
  const points = Array.from(collapsed)
  if (points.length > TOOL_DESCRIPTION_MAX) {
    return `${points.slice(0, TOOL_DESCRIPTION_MAX).join('')}…`
  }
  return collapsed
}

function usedOf(used: Record<string, number>, name: string): number {
  const count = used[name]
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? count : 0
}

function entryOf(name: string, description: string, used: Record<string, number>): ToolCatalogEntry {
  const builtin = PLANNER_ALLOWED_TOOLS.has(name)
  return {
    name,
    description,
    builtin,
    denied: !builtin && DENIED_NAMES.has(name),
    used: usedOf(used, name),
  }
}

/** Static fallback: built-in allowlist plus denied groups, directly from policy.ts. */
function staticCatalog(used: Record<string, number>): ToolCatalogEntry[] {
  const names = new Set<string>()
  for (const name of PLANNER_ALLOWED_TOOLS) names.add(name)
  for (const name of DENIED_NAMES) names.add(name)
  return [...names].sort(compareCodePoints).map(name => entryOf(name, '', used))
}

/**
 * Pure catalog assembly and degradation chain:
 * live -> ptc-degraded -> static (empty / unavailable / composition).
 * Degraded replies remain `ok:true` at the RPC layer.
 */
export function toolCatalogOf(
  list: readonly { name: string; description?: string }[] | undefined,
  failure: ToolCatalogFailure | undefined,
  used: Record<string, number>,
  sessions: number,
  hidden: ReadonlySet<string> = HIDDEN_TOOL_NAMES,
): ToolsCatalogReply {
  const safeUsed = isRecord(used) ? used as Record<string, number> : {}
  if (failure !== undefined) {
    return { source: 'static', reason: failure, tools: staticCatalog(safeUsed), sessions }
  }
  if (!Array.isArray(list)) {
    return { source: 'static', reason: 'unavailable', tools: staticCatalog(safeUsed), sessions }
  }
  if (list.length === 0) {
    return { source: 'static', reason: 'empty', tools: staticCatalog(safeUsed), sessions }
  }
  // Filter invalid and hidden entries first so the PTC shape is decided on
  // the list the user would actually see: a hidden/invalid companion cannot
  // mask a lone `run_code`, and duplicates do not hide it either.
  const candidates: Array<{ name: string; description?: string }> = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const name = item.name
    if (typeof name !== 'string' || !PLANNER_EXTRA_TOOL_RE.test(name)) continue
    if (hidden.has(name)) continue
    candidates.push(item as { name: string; description?: string })
  }
  if (candidates.length === 0) {
    return { source: 'static', reason: 'empty', tools: staticCatalog(safeUsed), sessions }
  }
  const visibleNames = new Set(candidates.map(item => item.name))
  if (visibleNames.size === 1 && visibleNames.has('run_code')) {
    return { source: 'ptc-degraded', reason: 'ptc', tools: staticCatalog(safeUsed), sessions }
  }
  const seen = new Set<string>()
  const entries: ToolCatalogEntry[] = []
  for (const item of candidates) {
    if (seen.has(item.name)) continue
    seen.add(item.name)
    entries.push(entryOf(item.name, cleanDescription(item.description), safeUsed))
  }
  entries.sort((a, b) => compareCodePoints(a.name, b.name))
  return { source: 'live', tools: entries, sessions }
}

/** Map an exception from `listTools()` into the degradation reason. */
export function classifyToolFailure(error: unknown): ToolCatalogFailure {
  if (error !== null && typeof error === 'object') {
    const candidate = error as { code?: unknown; name?: unknown }
    if (candidate.code === 'TOOL_REGISTRY_UNAVAILABLE' || candidate.name === 'ToolRegistryUnavailableError') {
      return 'unavailable'
    }
  }
  return 'composition'
}

/** Register the catalog route. A seam-less context skips registration. */
export function registerToolCatalogRpc(ctx: Context, source: ToolCatalogSource): void {
  const connection = (ctx as unknown as { connection?: ConnectionFetchRegistrar }).connection
  if (connection?.fetch?.register === undefined) return
  connection.fetch.register({
    path: TOOL_CATALOG_API_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        return Response.json({ error: 'unsupported_media_type' }, { status: 415 })
      }
      let raw: unknown
      try {
        raw = await request.json()
      } catch {
        return Response.json({ error: 'invalid_json' }, { status: 400 })
      }
      let rpcId = isRecord(raw) && typeof raw.rpcId === 'string' ? raw.rpcId : undefined
      try {
        const envelope = await parseClientRequest(raw, METHOD)
        if (!envelope.success || envelope.data.method !== METHOD) {
          return Response.json({ error: 'invalid_rpc_envelope' }, { status: 400 })
        }
        rpcId = envelope.data.rpcId
        request.signal.throwIfAborted()
        if (!isRecord(envelope.data.payload) || Object.keys(envelope.data.payload).length > 0) {
          return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'invalid_input', message: 'payload must be {}', details: {} } } })
        }
        let list: readonly { name: string; description?: string }[] | undefined
        let failure: ToolCatalogFailure | undefined
        try {
          list = source.listTools()
        } catch (error) {
          failure = classifyToolFailure(error)
        }
        let used: Record<string, number> = {}
        let sessions = 0
        try {
          const snapshot = source.usage()
          if (isRecord(snapshot)) {
            if (isRecord(snapshot.counts)) used = snapshot.counts as Record<string, number>
            const count = snapshot.sessions
            if (typeof count === 'number' && Number.isFinite(count) && count > 0) sessions = count
          }
        } catch {
          used = {}
          sessions = 0
        }
        const value = toolCatalogOf(list, failure, used, sessions, source.hiddenNames ?? HIDDEN_TOOL_NAMES)
        return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
      } catch (error) {
        return Response.json({
          type: 'server-response',
          rpcId,
          result: { ok: false, error: { code: 'io_error', message: error instanceof Error ? error.message : String(error), details: {} } },
        })
      }
    },
  })
}

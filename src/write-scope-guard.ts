import { isAbsolute, resolve, relative, sep } from 'node:path'
import { normalizeScopePath } from './plan-validator.js'

export interface WriteScope {
  taskId: string
  cwd: string
  writes: readonly string[]
}

/** Tools whose invocations mutate workspace files via path arguments or patch headers. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'multi_edit',
  'delete_file',
  'rm',
  'notebook_edit',
])

const PATCH_PATH_RE = /^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(.+)$/gm

function addStringTarget(out: string[], value: unknown): void {
  if (typeof value === 'string' && value.trim() !== '') {
    out.push(value.trim())
  }
}

/** Extract target file paths from a mutating tool's arguments. */
export function extractWriteTargets(toolName: string, args: unknown): string[] {
  if (typeof args !== 'object' || args === null) return []
  const record = args as Record<string, unknown>
  const targets: string[] = []

  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'filename', 'file', 'destination', 'to']) {
    addStringTarget(targets, record[key])
  }
  for (const key of ['paths', 'files', 'targets']) {
    const list = record[key]
    if (Array.isArray(list)) {
      for (const item of list) addStringTarget(targets, item)
    }
  }
  if (toolName === 'apply_patch') {
    for (const key of ['patch', 'input', 'diff', 'content']) {
      const raw = record[key]
      if (typeof raw !== 'string') continue
      for (const match of raw.matchAll(PATCH_PATH_RE)) {
        addStringTarget(targets, match[1])
      }
    }
  }
  return [...new Set(targets)]
}

function globToRegex(pattern: string): RegExp {
  let regex = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') {
      regex += '[^/]'
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  regex += '$'
  return new RegExp(regex)
}

function matchesEntry(relPosix: string, absResolved: string, rawEntry: string): boolean {
  const trimmed = rawEntry.trim()
  if (trimmed === '') return false
  if (isAbsolute(trimmed)) {
    const normAbs = normalizeScopePath(resolve(trimmed).split(sep).join('/'))
    const normTarget = normalizeScopePath(absResolved.split(sep).join('/'))
    if (/[*?[\]]/.test(normAbs)) return globToRegex(normAbs).test(normTarget)
    return normTarget === normAbs || normTarget.startsWith(`${normAbs}/`)
  }
  const entry = normalizeScopePath(trimmed)
  if (entry === '' || entry === '.') return true
  if (/[*?[\]]/.test(entry)) {
    return globToRegex(entry).test(relPosix)
  }
  return relPosix === entry || relPosix.startsWith(`${entry}/`)
}

/** True when `target` resolves within `scope.cwd` and matches at least one `scope.writes` entry. */
export function isPathWithinScope(target: string, scope: WriteScope): boolean {
  if (scope.writes.length === 0) return false
  const root = resolve(scope.cwd)
  const resolved = resolve(root, target)
  const rel = relative(root, resolved)
  const relPosix = rel === '' ? '.' : rel.split(sep).join('/')
  const escaped = relPosix === '..' || relPosix.startsWith('../') || isAbsolute(rel)
  if (escaped) {
    return scope.writes.some(entry => isAbsolute(entry.trim()) && matchesEntry(relPosix, resolved, entry))
  }
  return scope.writes.some(entry => matchesEntry(relPosix, resolved, entry))
}

/** Pure write-scope check for managed worker subagents. */
export function writeScopeDenial(toolName: string, args: unknown, scope: WriteScope): string | undefined {
  if (!WRITE_TOOLS.has(toolName)) return undefined
  if (scope.writes.length === 0) {
    return `task "${scope.taskId}" is read-only (writes: []); tool "${toolName}" is denied`
  }
  const targets = extractWriteTargets(toolName, args)
  if (targets.length === 0) return undefined
  for (const target of targets) {
    if (!isPathWithinScope(target, scope)) {
      return `task "${scope.taskId}" attempted "${toolName}" on "${target}" outside allowed write scope [${scope.writes.join(', ')}]`
    }
  }
  return undefined
}

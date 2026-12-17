import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractWriteTargets, isPathWithinScope, writeScopeDenial } from '../write-scope-guard.js'

const CWD = '/repo/project'

test('writeScopeDenial ignores non-write tools', () => {
  assert.equal(writeScopeDenial('read', { path: 'secret.txt' }, { taskId: 't1', cwd: CWD, writes: [] }), undefined)
  assert.equal(writeScopeDenial('grep', { path: 'src' }, { taskId: 't1', cwd: CWD, writes: [] }), undefined)
})

test('read-only scope denies all mutating write tools', () => {
  const scope = { taskId: 'r1', cwd: CWD, writes: [] }
  assert.match(writeScopeDenial('write', { file_path: 'src/a.ts' }, scope)!, /read-only/)
  assert.match(writeScopeDenial('edit', { path: 'src/a.ts' }, scope)!, /read-only/)
  assert.match(writeScopeDenial('apply_patch', { patch: '*** Add File: a.ts' }, scope)!, /read-only/)
})

test('isPathWithinScope handles files, dir prefixes, globs, and parent escapes', () => {
  const scope = { taskId: 't1', cwd: CWD, writes: ['src/mod-a.ts', 'src/features', 'test/*.test.ts'] }
  assert.equal(isPathWithinScope('src/mod-a.ts', scope), true)
  assert.equal(isPathWithinScope('/repo/project/src/mod-a.ts', scope), true)
  assert.equal(isPathWithinScope('src/features/sub/file.ts', scope), true)
  assert.equal(isPathWithinScope('test/foo.test.ts', scope), true)

  assert.equal(isPathWithinScope('src/mod-b.ts', scope), false)
  assert.equal(isPathWithinScope('../other/file.ts', scope), false)
  assert.equal(isPathWithinScope('/etc/passwd', scope), false)
})

test('extractWriteTargets parses apply_patch headers and writeScopeDenial catches out-of-scope patches', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '@@',
    '-x',
    '+y',
    '*** Add File: src/b.ts',
    '+hello',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(extractWriteTargets('apply_patch', { patch }), ['src/a.ts', 'src/b.ts'])

  assert.equal(
    writeScopeDenial('apply_patch', { patch }, { taskId: 't1', cwd: CWD, writes: ['src/a.ts', 'src/b.ts'] }),
    undefined,
  )
  const denied = writeScopeDenial('apply_patch', { patch }, { taskId: 't1', cwd: CWD, writes: ['src/a.ts'] })
  assert.match(denied!, /src\/b\.ts.*outside allowed write scope/)
})

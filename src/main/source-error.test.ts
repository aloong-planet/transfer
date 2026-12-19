// What keeps a waiting file's original from being sent: the code the conversation turns into its failure
// reason (classifySendError: ENOENT → file-missing, EACCES → no-permission).
import { test, expect, afterEach } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sourceError } from './source-error'

let dir: string
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('a readable file has nothing against it; a missing one is ENOENT; one without read permission is EACCES', async () => {
  dir = mkdtempSync(join(tmpdir(), 'source-error-'))
  const readable = join(dir, 'a.bin')
  const locked = join(dir, 'b.bin')
  writeFileSync(readable, 'a')
  writeFileSync(locked, 'b')
  chmodSync(locked, 0o200) // write only: there, but not readable

  expect(await sourceError(readable)).toBeNull()
  expect(await sourceError(join(dir, 'gone.bin'))).toBe('ENOENT')
  expect(await sourceError(locked)).toBe('EACCES')
})

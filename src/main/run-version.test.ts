// The record of the version that last ran, and the answer it gives at launch (app-update::REQ-004/AC-04; app-update,
// Failure modes and boundaries, Installing).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { recordRunVersion } from './run-version'

describe('recordRunVersion', () => {
  let dir: string
  const file = (): string => join(dir, 'last-run-version.json')
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-run-version-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it.each([
    ['a later formal release', '1.3.0', '1.3.1', true],
    ['a later beta, compared by number and not as text', '1.3.0-beta.2', '1.3.0-beta.10', true],
    ['the formal release after its beta', '1.3.0-beta.2', '1.3.0', true],
    ['the same version', '1.3.0', '1.3.0', false],
    ['an older version installed over a newer one', '1.3.0', '1.2.3', false],
    ['a beta of the version that last ran', '1.3.0', '1.3.0-beta.1', false]
  ])('a run of %s', (_what, previous, running, wentUp) => {
    recordRunVersion(dir, previous)
    expect(recordRunVersion(dir, running)).toBe(wentUp)
  })

  it('answers for the first run after the version went up only', () => {
    recordRunVersion(dir, '1.3.0')
    expect(recordRunVersion(dir, '1.4.0')).toBe(true)
    expect(recordRunVersion(dir, '1.4.0')).toBe(false)
  })

  it('a first run has nothing to compare with', () => {
    expect(recordRunVersion(dir, '1.3.0')).toBe(false)
  })

  it.each(['', 'not json', 'null', '"1.2.0"', '{}', '{"version":7}', '{"version":"1.2"}'])(
    'a record that does not hold a semantic version counts as none, and the next run has one again: %j',
    (content) => {
      writeFileSync(file(), content)
      expect(recordRunVersion(dir, '1.3.0')).toBe(false)
      expect(recordRunVersion(dir, '1.4.0')).toBe(true)
    }
  )

  it('a record that cannot be written does not stop the launch', () => {
    // A directory in the file's place: neither readable as a record nor writable
    mkdirSync(file())
    expect(recordRunVersion(dir, '1.3.0')).toBe(false)
  })
})

// The release workflow's tag check (scripts/release-tag.mjs): what it accepts and refuses. Where it sits in the
// workflow, before both packagings, is asserted by scripts/release-workflow.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkReleaseTag } from './release-tag.mjs'

const SCRIPT = fileURLToPath(new URL('./release-tag.mjs', import.meta.url))

test('a clean tag is a formal release; -alpha and -beta, bare or with a dot and a number, are prereleases (mac-distribution::REQ-008/AC-01)', () => {
  const accepted = [
    ['v1.3.0', '1.3.0', false],
    ['v10.0.12', '10.0.12', false],
    ['v1.3.0-alpha', '1.3.0-alpha', true],
    ['v1.3.0-beta', '1.3.0-beta', true],
    ['v1.3.0-beta.2', '1.3.0-beta.2', true],
    ['v1.3.0-alpha.10', '1.3.0-alpha.10', true]
  ]
  for (const [tag, version, prerelease] of accepted) assert.deepEqual(checkReleaseTag(tag, version), { version, prerelease }, tag)
})

// Each with the package version it would match, so that only its shape can refuse it
test('any other v* tag is refused, though package.json carries the same version (mac-distribution::REQ-008/AC-02)', () => {
  const refused = [
    '1.3.0-rc', '1.3.0-dev', '1.3.0-rc.1', '1.3.0-beta2', '1.3.0-beta.', '1.3.0-beta.02', '1.3.0-beta.1.2', '1.3.0-Beta',
    '1.3.0-beta-1', '1.3.0-', '1.3.0+5', '1.3.0-beta+5', '1.3', '1.3.0.1', '01.3.0', '1.3.0 ', '1.3.0\n'
  ]
  for (const version of refused) assert.throws(() => checkReleaseTag(`v${version}`, version), /releases nothing/, JSON.stringify(version))
})

test('a tag of another version than the one in package.json is refused, naming the tag that version needs (mac-distribution::REQ-008/AC-02)', () => {
  assert.throws(() => checkReleaseTag('v1.3.1', '1.3.0'), /the tag v1\.3\.1 does not match the version in package\.json, 1\.3\.0 \(its tag is v1\.3\.0\)/)
  // A prerelease tag on the formal version, and the other way round: the version number alone agrees
  assert.throws(() => checkReleaseTag('v1.3.0-beta.1', '1.3.0'), /its tag is v1\.3\.0\)/)
  assert.throws(() => checkReleaseTag('v1.3.0', '1.3.0-beta.1'), /its tag is v1\.3\.0-beta\.1\)/)
})

// The command the workflow runs: the tag from GITHUB_REF_NAME, the version from package.json in the working directory
test('the command passes a matching tag, and fails on a mismatch and with no tag', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-tag-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.3.0-beta.1' }))
  const run = (ref) => {
    const env = { ...process.env }
    delete env.GITHUB_REF_NAME
    if (ref !== undefined) env.GITHUB_REF_NAME = ref
    return spawnSync(process.execPath, [SCRIPT], { cwd: dir, env, encoding: 'utf8' })
  }
  const pass = run('v1.3.0-beta.1')
  assert.equal(pass.status, 0, pass.stderr)
  const mismatch = run('v1.3.0-beta.2')
  assert.equal(mismatch.status, 1)
  assert.match(mismatch.stderr, /does not match the version in package\.json/)
  const none = run(undefined)
  assert.equal(none.status, 1)
  assert.match(none.stderr, /GITHUB_REF_NAME is not set/)
})

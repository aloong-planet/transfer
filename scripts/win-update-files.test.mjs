// What `pnpm dist:win` leaves for installed Windows copies to update from (scripts/win-update-files.mjs,
// mac-distribution::REQ-007/AC-03, mac-distribution::REQ-007/AC-04). The digests below were computed with openssl.
//
// Gap: that electron-builder leaves the three files this step starts from, under these names, shows only in a real
// Windows packaging; the step fails when one is missing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const SCRIPT = fileURLToPath(new URL('./win-update-files.mjs', import.meta.url))
// The parser electron-updater reads latest.yml with (js-yaml), reached the way the packaging script reaches it
const { yamlParser } = createRequire(import.meta.url)('../build/mac-packaging.cjs')
const SETUP_SHA512 = 'OIG+CzliywQm/IAxSTaaaCUdf64AFgZwPZt5gKQk84KKS+Zgc6qIm/g+jIVu5uHq1P08Fu7q524YzciEtYGsew=='
const PORTABLE_SHA512 = 'rSfUjUSLL7Loh/Ddp9rJvUNAACujiNx8y0EQu4nE008dFfa9d7v4VN5AFYWOLFqnhgHoWuT0ngNpfYpKfhxDDw=='

/** A project whose Windows packaging has just finished: electron-builder's files, latest.yml for the installer alone */
function packaged(t, without) {
  const root = mkdtempSync(join(tmpdir(), 'win-update-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'transfer', version: '1.3.0-beta.1' }))
  const dir = join(root, 'release', '1.3.0-beta.1')
  mkdirSync(dir, { recursive: true })
  const files = {
    'Transfer-1.3.0-beta.1-win-setup.exe': 'setup installer bytes',
    'Transfer-1.3.0-beta.1-win-setup.exe.blockmap': 'blockmap bytes',
    'Transfer-1.3.0-beta.1-win-portable.exe': 'portable bytes',
    'latest.yml': 'version: 1.3.0-beta.1\nfiles:\n  - url: Transfer-1.3.0-beta.1-win-setup.exe\n'
  }
  for (const [name, contents] of Object.entries(files)) if (name !== without) writeFileSync(join(dir, name), contents)
  return { root, dir }
}
const run = (root) => spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: 'utf8' })

test('each package gets an update copy, the blockmap goes with the installer copy, and latest.yml lists the two copies, the installer first', (t) => {
  const { root, dir } = packaged(t)
  const result = run(root)
  assert.equal(result.status, 0, result.stderr)

  const read = (name) => readFileSync(join(dir, name), 'utf8')
  assert.equal(read('Transfer-1.3.0-beta.1-win-setup.exe'), 'setup installer bytes')
  assert.equal(read('Transfer-1.3.0-beta.1-win-setup-update.exe'), 'setup installer bytes')
  assert.equal(read('Transfer-1.3.0-beta.1-win-portable.exe'), 'portable bytes')
  assert.equal(read('Transfer-1.3.0-beta.1-win-portable-update.exe'), 'portable bytes')
  assert.equal(read('Transfer-1.3.0-beta.1-win-setup-update.exe.blockmap'), 'blockmap bytes')
  assert.equal(existsSync(join(dir, 'Transfer-1.3.0-beta.1-win-setup.exe.blockmap')), false)

  const { releaseDate, ...info } = yamlParser().load(read('latest.yml'))
  assert.deepEqual(info, {
    version: '1.3.0-beta.1',
    files: [
      { url: 'Transfer-1.3.0-beta.1-win-setup-update.exe', sha512: SETUP_SHA512, size: 21 },
      { url: 'Transfer-1.3.0-beta.1-win-portable-update.exe', sha512: PORTABLE_SHA512, size: 14 }
    ],
    path: 'Transfer-1.3.0-beta.1-win-setup-update.exe',
    sha512: SETUP_SHA512
  })
  // Text, as electron-builder writes it, not a date the parser made of it
  assert.match(releaseDate, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
})

test('a packaging that left no installer, no portable file or no blockmap fails the command', (t) => {
  for (const missing of ['win-setup.exe', 'win-portable.exe', 'win-setup.exe.blockmap']) {
    const { root } = packaged(t, `Transfer-1.3.0-beta.1-${missing}`)
    const result = run(root)
    assert.equal(result.status, 1, missing)
    assert.ok(result.stderr.includes(`Transfer-1.3.0-beta.1-${missing}`), result.stderr)
  }
})

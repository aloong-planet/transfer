// The set of files a release carries (scripts/lib/release-files.mjs, mac-distribution::REQ-007), checked
// over sets that differ from a complete one in one way each. The names a release has are written out in
// scripts/fixtures/release-set.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { published, releaseSet } from '../fixtures/release-set.mjs'
import { releaseFiles } from './release-files.mjs'

const V = '1.3.0'
function set(t) {
  const made = releaseSet(V)
  t.after(() => rmSync(made.root, { recursive: true, force: true }))
  const fileOf = (name) => join(name.includes('-mac') ? made.mac : made.win, name)
  return { ...made, fileOf, edit: (name, change) => writeFileSync(fileOf(name), change(readFileSync(fileOf(name), 'utf8'))) }
}

test("a complete set gives every file of the release, and leaves Apple's logs out", (t) => {
  const { root } = set(t)
  assert.deepEqual(releaseFiles(root, V).map((file) => basename(file)).sort(), published(V))
})

test('a set without any one of the files is refused, naming it', (t) => {
  for (const name of published(V)) {
    const { root, fileOf } = set(t)
    rmSync(fileOf(name))
    assert.throws(() => releaseFiles(root, V), (error) => error.message === `a release of ${V} also carries ${name}`, name)
  }
})

test('a file a release does not carry, one of another version, and a second copy of one are refused', (t) => {
  for (const [name, message] of [
    ['Transfer-1.3.0-win-setup.exe.blockmap', /Transfer-1\.3\.0-win-setup\.exe\.blockmap is not a file a release of 1\.3\.0 carries/],
    ['Transfer-1.2.3-mac-arm64.zip', /Transfer-1\.2\.3-mac-arm64\.zip is not a file/],
    ['beta-mac.yml', /beta-mac\.yml is not a file/]
  ]) {
    const { root, mac } = set(t)
    writeFileSync(join(mac, name), 'x')
    assert.throws(() => releaseFiles(root, V), message)
  }
  const { root, mac } = set(t)
  writeFileSync(join(dirname(mac), 'Transfer-1.3.0-mac-arm64.dmg'), 'x')
  assert.throws(() => releaseFiles(root, V), /Transfer-1\.3\.0-mac-arm64\.dmg is there twice/)
})

test('a package that is not the one its update information describes is refused', (t) => {
  for (const [name, info] of [['Transfer-1.3.0-mac-universal.zip', 'latest-mac.yml'], ['Transfer-1.3.0-win-portable', 'latest.yml']]) {
    const files = info === 'latest.yml' ? [`${name}.exe`, `${name}-update.exe`] : [name]
    const described = files.at(-1)
    // Same length: only the hash can tell
    const altered = set(t)
    for (const file of files) altered.edit(file, (text) => text.replace('bytes', 'BYTES'))
    assert.throws(() => releaseFiles(altered.root, V), (error) => error.message === `${info} records another sha512 for ${described} than the file has`)
    // The hash agrees and the recorded size does not: an updater shows progress and plans the download by it
    const resized = set(t)
    resized.edit(info, (text) => text.replace(new RegExp(`(url: ${described}\\n.*\\n    size: )\\d+`), '$17'))
    assert.throws(() => releaseFiles(resized.root, V), (error) => error.message.startsWith(`${info} records size 7 for ${described}`))
  }
})

test('an update copy that differs from the package a person downloads is refused', (t) => {
  for (const edition of ['setup', 'portable']) {
    const { root, edit } = set(t)
    edit(`Transfer-1.3.0-win-${edition}.exe`, (text) => text.replace('bytes', 'BYTES'))
    assert.throws(() => releaseFiles(root, V), (error) => error.message === `Transfer-1.3.0-win-${edition}-update.exe is not the same file as Transfer-1.3.0-win-${edition}.exe`)
  }
})

test('update information of another version, or that lists another set of files, is refused', (t) => {
  const line = (name) => new RegExp(`  - url: ${name}\\n.*\\n.*\\n`)
  const cases = [
    ['latest-mac.yml', 'another version', (text) => text.replace('version: 1.3.0', 'version: 1.3.0-beta.1'), /latest-mac\.yml is for version 1\.3\.0-beta\.1, not 1\.3\.0/],
    ['latest.yml', 'another version', (text) => text.replace('version: 1.3.0', 'version: 1.2.3'), /latest\.yml is for version 1\.2\.3, not 1\.3\.0/],
    ['latest-mac.yml', 'an architecture missing', (text) => text.replace(line('Transfer-1.3.0-mac-arm64.zip'), ''), /latest-mac\.yml lists .*, not exactly /],
    ['latest-mac.yml', 'a DMG listed', (text) => text.replace('files:\n', 'files:\n  - url: Transfer-1.3.0-mac-arm64.dmg\n    sha512: x\n    size: 1\n'), /latest-mac\.yml lists .*mac-arm64\.dmg.*, not exactly /],
    ['latest.yml', 'the installer a person downloads', (text) => text.replaceAll('win-setup-update.exe', 'win-setup.exe'), /latest\.yml lists .*win-setup\.exe.*, not exactly /],
    ['latest-mac.yml', 'path and sha512 of another file', (text) => text.replace('path: Transfer-1.3.0-mac-x64.zip', 'path: Transfer-1.3.0-mac-arm64.zip'), /latest-mac\.yml: path and sha512 do not repeat its first file/]
  ]
  for (const [name, what, change, message] of cases) {
    const { root, edit } = set(t)
    edit(name, change)
    assert.throws(() => releaseFiles(root, V), message, `${name}: ${what}`)
  }
})

// Installed copies that read only the first entry must find the installer there
test('latest.yml with the portable file first is refused', (t) => {
  const { root, edit } = set(t)
  edit('latest.yml', (text) => {
    const [, head, setup, portable, tail] = /^([^]*files:\n)((?:.*\n){3})((?:.*\n){3})([^]*)$/.exec(text)
    return head + portable + setup + tail
  })
  assert.throws(() => releaseFiles(root, V), /latest\.yml lists .*, not exactly .* in that order/)
})

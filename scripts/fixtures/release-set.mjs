// The files both packaging jobs hand to the publish step, as actions/download-artifact lays them out: one directory per
// artifact, in it the version's directory (upload-artifact roots an artifact at `release/`, the part of its paths before
// the first wildcard). Contents are made up; the names are written out here, not taken from the script under test, and
// latest-mac.yml has the form electron-builder wrote it in for a published release (agentshed v0.1.0-beta.9), with the
// three architectures in the order electron-builder 26.17.0 sorts them.
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const updateInfo = (dir, version, names) => {
  const entries = names.map((name) => ({
    name,
    sha512: createHash('sha512').update(readFileSync(join(dir, name))).digest('base64'),
    size: statSync(join(dir, name)).size
  }))
  return [
    `version: ${version}`,
    'files:',
    ...entries.flatMap(({ name, sha512, size }) => [`  - url: ${name}`, `    sha512: ${sha512}`, `    size: ${size}`]),
    `path: ${entries[0].name}`,
    `sha512: ${entries[0].sha512}`,
    "releaseDate: '2026-11-20T09:12:50.717Z'",
    ''
  ].join('\n')
}

/** Every file of a release of `version`, published or not, by the directory it is in */
export function releaseSet(version) {
  const root = mkdtempSync(join(tmpdir(), 'release-set-'))
  const win = join(root, 'win', version)
  const mac = join(root, 'mac', version)
  for (const dir of [win, mac]) mkdirSync(dir, { recursive: true })
  const write = (dir, name) => writeFileSync(join(dir, name), `bytes of ${name}`)

  const base = `Transfer-${version}`
  for (const arch of ['universal', 'arm64', 'x64']) {
    for (const suffix of ['dmg', 'zip', 'zip.blockmap', 'dmg.notary-log.json', 'app.notary-log.json']) write(mac, `${base}-mac-${arch}.${suffix}`)
  }
  writeFileSync(join(mac, 'latest-mac.yml'), updateInfo(mac, version, ['x64', 'arm64', 'universal'].map((arch) => `${base}-mac-${arch}.zip`)))

  for (const edition of ['setup', 'portable']) {
    write(win, `${base}-win-${edition}.exe`)
    copyFileSync(join(win, `${base}-win-${edition}.exe`), join(win, `${base}-win-${edition}-update.exe`))
  }
  write(win, `${base}-win-setup-update.exe.blockmap`)
  writeFileSync(join(win, 'latest.yml'), updateInfo(win, version, ['setup', 'portable'].map((edition) => `${base}-win-${edition}-update.exe`)))
  return { root, win, mac }
}

/** The files a release of `version` carries (mac-distribution::REQ-007), sorted */
export const published = (version) => [
  `Transfer-${version}-mac-arm64.dmg`, `Transfer-${version}-mac-universal.dmg`, `Transfer-${version}-mac-x64.dmg`,
  `Transfer-${version}-win-portable.exe`, `Transfer-${version}-win-setup.exe`,
  `Transfer-${version}-mac-arm64.zip`, `Transfer-${version}-mac-arm64.zip.blockmap`,
  `Transfer-${version}-mac-universal.zip`, `Transfer-${version}-mac-universal.zip.blockmap`,
  `Transfer-${version}-mac-x64.zip`, `Transfer-${version}-mac-x64.zip.blockmap`,
  `Transfer-${version}-win-setup-update.exe`, `Transfer-${version}-win-setup-update.exe.blockmap`, `Transfer-${version}-win-portable-update.exe`,
  'latest-mac.yml', 'latest.yml'
].sort()

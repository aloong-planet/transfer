// What a release carries (mac-distribution::REQ-007): the names, and the check that a set of packaged files is exactly
// that, with update information that matches it. Used by the publish step (scripts/publish-release.mjs) and by the
// Windows packaging (scripts/win-update-files.mjs).
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import YAML from 'yaml'

const MAC_ARCHES = ['universal', 'arm64', 'x64']

/** Every file a release of `version` carries, by what it is for */
export function releaseNames(version) {
  const mac = (arch) => `Transfer-${version}-mac-${arch}`
  const win = (edition) => `Transfer-${version}-win-${edition}.exe`
  const macZips = MAC_ARCHES.map((arch) => `${mac(arch)}.zip`)
  // An update downloads its own copy of each Windows package, so that the download count of the original stays the
  // number of people who downloaded it (mac-distribution::REQ-007/AC-05)
  const winUpdates = [win('setup-update'), win('portable-update')]
  return {
    installers: [...MAC_ARCHES.map((arch) => `${mac(arch)}.dmg`), win('setup'), win('portable')],
    macZips,
    winUpdates,
    winOriginals: [win('setup'), win('portable')],
    blockmaps: [...macZips, winUpdates[0]].map((name) => `${name}.blockmap`)
  }
}

export const MAC_UPDATE_INFO = 'latest-mac.yml'
export const WIN_UPDATE_INFO = 'latest.yml'

/** A file's digest, read in pieces: a package is hundreds of megabytes */
export function fileDigest(file, algorithm, encoding) {
  const hash = createHash(algorithm)
  const fd = openSync(file, 'r')
  try {
    const chunk = Buffer.alloc(1024 * 1024)
    let read
    while ((read = readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, read))
  } finally {
    closeSync(fd)
  }
  return hash.digest(encoding)
}

/** One entry of the update information's `files`: the name, and the size and SHA-512 the file has */
export function updateEntry(file) {
  return { url: basename(file), sha512: fileDigest(file, 'sha512', 'base64'), size: statSync(file).size }
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? filesUnder(path) : [path]
  })
}

/** The update information must be this version's and describe exactly `files`, in that order when `ordered` */
function checkUpdateInfo(infoFile, files, version, ordered) {
  const name = basename(infoFile)
  const info = YAML.parse(readFileSync(infoFile, 'utf8'))
  if (info?.version !== version) throw new Error(`${name} is for version ${info?.version ?? 'none'}, not ${version}`)
  const listed = Array.isArray(info.files) ? info.files : []
  const names = listed.map((entry) => entry?.url)
  const expected = files.map((file) => basename(file))
  const compared = (list) => (ordered ? list : [...list].sort()).join(', ')
  if (compared(names) !== compared(expected)) {
    throw new Error(`${name} lists ${names.join(', ') || 'nothing'}, not exactly ${expected.join(', ')}${ordered ? ' in that order' : ''}`)
  }
  for (const file of files) {
    const entry = listed.find(({ url }) => url === basename(file))
    const actual = updateEntry(file)
    if (entry.size !== actual.size) throw new Error(`${name} records size ${entry.size} for ${entry.url}, the file has ${actual.size} bytes`)
    if (entry.sha512 !== actual.sha512) throw new Error(`${name} records another sha512 for ${entry.url} than the file has`)
  }
  // The fields older updaters read instead of `files`
  if (info.path !== listed[0].url || info.sha512 !== listed[0].sha512) throw new Error(`${name}: path and sha512 do not repeat its first file`)
}

/**
 * The paths of the files a release of `version` carries, from the packaging jobs' artifacts downloaded anywhere under
 * `dir`; an error when one is missing, one is there that a release does not carry, or two that must agree do not.
 * Apple's notarization logs are kept with the packages and are not published.
 */
export function releaseFiles(dir, version) {
  const names = releaseNames(version)
  const expected = [...names.installers, ...names.macZips, ...names.winUpdates, ...names.blockmaps, MAC_UPDATE_INFO, WIN_UPDATE_INFO]
  const found = new Map()
  for (const file of filesUnder(dir)) {
    const name = basename(file)
    if (name.endsWith('.notary-log.json')) continue
    if (!expected.includes(name)) throw new Error(`${name} is not a file a release of ${version} carries`)
    if (found.has(name)) throw new Error(`${name} is there twice: ${found.get(name)} and ${file}`)
    found.set(name, file)
  }
  const missing = expected.filter((name) => !found.has(name))
  if (missing.length > 0) throw new Error(`a release of ${version} also carries ${missing.join(', ')}`)

  const paths = (list) => list.map((name) => found.get(name))
  names.winUpdates.forEach((copy, i) => {
    const original = names.winOriginals[i]
    if (fileDigest(found.get(copy), 'sha512', 'hex') !== fileDigest(found.get(original), 'sha512', 'hex')) {
      throw new Error(`${copy} is not the same file as ${original}`)
    }
  })
  checkUpdateInfo(found.get(MAC_UPDATE_INFO), paths(names.macZips), version, false)
  checkUpdateInfo(found.get(WIN_UPDATE_INFO), paths(names.winUpdates), version, true)
  return paths(expected)
}

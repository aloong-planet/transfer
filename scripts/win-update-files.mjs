#!/usr/bin/env node
// The last step of `pnpm dist:win`: what an installed Windows copy updates from (mac-distribution::REQ-007/AC-03, mac-distribution::REQ-007/AC-04).
//
//   node scripts/win-update-files.mjs     run from the project root, after electron-builder
//
// electron-builder writes latest.yml for the installer alone, under the name a person downloads. Updates get files of
// their own instead: a byte-for-byte copy of the installer and of the portable file, each named `-update`, and a
// latest.yml that lists these two, the installer first. The installer's blockmap moves to the copy's name, because an
// updater looks for it at the address of the file it downloads.
import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { WIN_UPDATE_INFO, releaseNames, updateEntry } from './lib/release-files.mjs'

export function writeWinUpdateFiles(dir, version, releaseDate = new Date().toISOString()) {
  const { winOriginals, winUpdates } = releaseNames(version)
  winOriginals.forEach((original, i) => copyFileSync(join(dir, original), join(dir, winUpdates[i])))
  renameSync(join(dir, `${winOriginals[0]}.blockmap`), join(dir, `${winUpdates[0]}.blockmap`))
  const files = winUpdates.map((name) => updateEntry(join(dir, name)))
  const info = { version, files, path: files[0].url, sha512: files[0].sha512, releaseDate }
  // Quoted: the updater's YAML parser reads a bare date as a date and a bare 1.10 as a number
  writeFileSync(join(dir, WIN_UPDATE_INFO), YAML.stringify(info, { defaultStringType: 'QUOTE_SINGLE', defaultKeyType: 'PLAIN', lineWidth: 0 }))
  return winUpdates
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
    console.log(`[win] ${WIN_UPDATE_INFO} lists ${writeWinUpdateFiles(join('release', version), version).join(', ')}`)
  } catch (error) {
    console.error(`[win] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

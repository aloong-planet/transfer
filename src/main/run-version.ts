// The version that last ran (docs/specs/app-update.md, Implementation Decisions): the first run after the app's version
// went up shows that it is up to date (app-update::REQ-004/AC-04). Kept beside settings.json, not in it: the user does
// not choose it. A run from source shares the data directory with the installed app and must not call this, or it would
// overwrite the installed copy's record.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gt, valid } from 'semver'

const FILE = 'last-run-version.json'

/**
 * Records the running version and answers whether it is higher than the one that last ran. No record, or one that does not
 * hold a semantic version, answers false.
 */
export function recordRunVersion(dir: string, running: string): boolean {
  const previous = readRecord(dir)
  // A record that cannot be written must not stop the launch: the next run then compares with the older one
  try {
    writeFileSync(join(dir, FILE), JSON.stringify({ version: running }))
  } catch (error) {
    console.error('[update] could not record the running version:', error)
  }
  return previous !== null && valid(running) !== null && gt(running, previous)
}

function readRecord(dir: string): string | null {
  try {
    const record: unknown = JSON.parse(readFileSync(join(dir, FILE), 'utf8'))
    const version = typeof record === 'object' && record !== null && 'version' in record ? record.version : null
    return typeof version === 'string' && valid(version) !== null ? version : null
  } catch {
    return null
  }
}

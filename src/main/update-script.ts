// The scripted update source: a test seam (TRANSFER_UPDATE_SCRIPT, chosen in update-source.ts) that lets e2e drive the whole
// lifecycle in a run from source. It installs nothing and makes no request.
import { appendFileSync, readFileSync } from 'node:fs'
import type { FoundUpdate, UpdateSource } from './update-controller'

/** The file the variable names, read at every request, so that a test can change what comes next */
export interface UpdateScript {
  /** What a check answers. Default: it fails */
  check?: 'upToDate' | 'fail' | 'found'
  version?: string
  /** The progress a download reports, in order. Default: 0, 100 */
  steps?: number[]
  /** The download fails after its steps instead of completing */
  downloadFails?: boolean
  installFails?: boolean
  /** The check stays open for as long as the script says so */
  holdCheck?: boolean
  /** The download stays at its first step for as long as the script says so */
  holdDownload?: boolean
}

/** Every request is one line of `<script>.log`, `check` or `install`, so that a test can count them */
export function scriptedUpdateSource(file: string): UpdateSource {
  const read = (): UpdateScript => JSON.parse(readFileSync(file, 'utf8')) as UpdateScript
  const record = (request: 'check' | 'install'): void => appendFileSync(`${file}.log`, `${request}\n`)
  const released = async (hold: 'holdCheck' | 'holdDownload'): Promise<void> => {
    for (;;) {
      try {
        if (read()[hold] !== true) return
      } catch {
        // A test is rewriting the script: the next read sees it whole
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  return {
    async check(onProgress): Promise<FoundUpdate | null> {
      record('check')
      await released('holdCheck')
      const script = read()
      if (script.check === 'upToDate') return null
      if (script.check !== 'found') throw new Error('the script says this check fails')
      const download = async (): Promise<void> => {
        for (const step of script.steps ?? [0, 100]) {
          // Not before the controller has the found version
          await new Promise((resolve) => setTimeout(resolve, 0))
          onProgress(step)
          await released('holdDownload')
        }
        if (script.downloadFails) throw new Error('the script says this download fails')
      }
      return { version: script.version ?? '', downloaded: download() }
    },
    async install(): Promise<void> {
      record('install')
      if (read().installFails) throw new Error('the script says this install fails')
      return new Promise(() => {})
    }
  }
}

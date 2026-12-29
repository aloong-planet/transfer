// HEIC pictures on macOS, turned into a format Electron decodes by the system's `sips` (transfer-chat::REQ-019/AC-02).
// Neither nativeImage nor Chromium reads HEIC, and other systems ship no such tool: there the picture is not shown.
//
// The file is another device's: its path is one argument of the tool, never part of a command line, and it is absolute,
// so it cannot be read as an option. The tool runs outside the app's process and is ended when it takes too long.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { limit } from './limit'

const SIPS = '/usr/bin/sips'
const TIMEOUT_MS = 10_000
/** Quality of the JPEG an opaque picture becomes at full size; as a PNG a phone photo takes seconds and tens of megabytes */
const JPEG_QUALITY = '95'

type Run = (file: string, args: string[]) => Promise<{ stdout: string }>
const runTool: Run = (file, args) => promisify(execFile)(file, args, { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' })

/** A chat full of HEIC photos asks for all of them at once */
const inTurn = limit(2)

export interface ConvertedPicture {
  bytes: Buffer
  mime: 'image/png' | 'image/jpeg'
}

/**
 * The picture as a PNG or a JPEG, its pixels and its orientation tag as they were stored; null when it cannot be read, or
 * not on this system. With `maxSide` it is scaled to that length on its longer side. Transparency is kept.
 */
export function convertHeif(
  path: string,
  { maxSide, platform = process.platform as string, run = runTool }: { maxSide?: number; platform?: string; run?: Run } = {}
): Promise<ConvertedPicture | null> {
  if (platform !== 'darwin') return Promise.resolve(null)
  return inTurn(async () => {
    let folder: string | undefined
    try {
      folder = await mkdtemp(join(tmpdir(), 'transfer-picture-'))
      const target = join(folder, 'picture')
      const png = maxSide !== undefined || (await hasTransparency(path, run))
      const format = png ? ['-s', 'format', 'png'] : ['-s', 'format', 'jpeg', '-s', 'formatOptions', JPEG_QUALITY]
      const scale = maxSide === undefined ? [] : ['-Z', String(maxSide)]
      await run(SIPS, [...format, ...scale, path, '--out', target])
      // sips also ends without an error when it found no picture; then there is no file here to read
      return { bytes: await readFile(target), mime: png ? 'image/png' : 'image/jpeg' }
    } catch {
      return null
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
    }
  })
}

async function hasTransparency(path: string, run: Run): Promise<boolean> {
  return /hasAlpha: yes/.test((await run(SIPS, ['-g', 'hasAlpha', path])).stdout)
}

// HEIC pictures on macOS, turned into a format Electron decodes by the system's `sips` (transfer-chat::REQ-019/AC-02).
// Neither nativeImage nor Chromium reads HEIC, and other systems ship no such tool: there the picture is not shown.
//
// The file is another device's: its path is one argument of the tool, never part of a command line, and it is absolute,
// so it cannot be read as an option. The tool runs outside the app's process and is ended when it takes too much time or
// memory: it unpacks the whole picture, 8 bytes a pixel, and a plain picture of 100 megapixels is a file of 50 KB. The Mac
// App Store build may not start `ps`, which tells the memory, so what the file says of its size is looked at as well.
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeQueue, DecoderStopped, MEMORY_LIMIT_BYTES, TIME_LIMIT_MS, WATCH_MS, type PictureSize } from './decode-queue'
import { THUMB } from './image-orientation'

const SIPS = '/usr/bin/sips'
/** The largest photo a phone takes, 16320 by 12240. The picture made of a larger one is not worth what it costs */
const MAX_PIXELS = 200_000_000
/** Quality of the JPEG an opaque picture becomes at full size; as a PNG a phone photo takes seconds and tens of megabytes */
const JPEG_QUALITY = '95'

interface Limits {
  timeMs: number
  memoryBytes: number
}
/** Runs the tool and gives what it prints; throws DecoderStopped when it went over a limit */
type Run = (file: string, args: string[], limits: Limits) => Promise<string>

/** The folders conversions are writing to */
const folders = new Set<string>()
const quitting = new AbortController()

/** For when the app quits: ends the tools at work, removes what they have written and lets no other start */
export function stopConversions(): void {
  quitting.abort()
  for (const folder of folders) rmSync(folder, { recursive: true, force: true })
}

export const runTool: Run = (file, args, { timeMs, memoryBytes }) =>
  new Promise((resolve, reject) => {
    const options = { timeout: timeMs, killSignal: 'SIGKILL', signal: quitting.signal } as const
    const tool = execFile(file, args, options, (error, stdout) => {
      clearInterval(watch)
      if (error) reject(error.killed ? new DecoderStopped() : error)
      else resolve(stdout)
    })
    const watch = setInterval(() => {
      execFile('/bin/ps', ['-o', 'rss=', '-p', String(tool.pid)], (_error, kilobytes) => {
        if (Number(kilobytes) * 1024 > memoryBytes) tool.kill('SIGKILL')
      })
    }, WATCH_MS)
  })

const inTurn = decodeQueue(2)

export interface ConvertedPicture {
  bytes: Buffer
  mime: 'image/png' | 'image/jpeg'
}

/**
 * The picture as a PNG or a JPEG, its pixels and its orientation tag as they were stored; null when it cannot be read, or
 * not on this system. For a thumbnail it is scaled down first. Transparency is kept.
 */
export async function convertHeif(
  path: string,
  size: PictureSize,
  { platform = process.platform as string, run = runTool }: { platform?: string; run?: Run } = {}
): Promise<ConvertedPicture | null> {
  if (platform !== 'darwin') return null
  return inTurn(path, size, async () => {
    if (quitting.signal.aborted) return null
    const folder = await mkdtemp(join(tmpdir(), 'transfer-picture-'))
    folders.add(folder)
    try {
      const end = performance.now() + TIME_LIMIT_MS[size]
      // What is left for the next run; at least 1, because 0 would be no limit
      const limits = (): Limits => ({
        timeMs: Math.max(1, Math.ceil(end - performance.now())),
        memoryBytes: MEMORY_LIMIT_BYTES[size]
      })
      const target = join(folder, 'picture')
      const about = await run(SIPS, ['-g', 'hasAlpha', '-g', 'pixelWidth', '-g', 'pixelHeight', path], limits())
      // The tool prints the file's name first, which another device chose: only the last line for each counts
      const told = (name: string): string | undefined => [...about.matchAll(new RegExp(`^ *${name}: (.*)$`, 'gm'))].at(-1)?.[1]
      const pixels = Number(told('pixelWidth')) * Number(told('pixelHeight'))
      if (Number.isNaN(pixels)) return null // no picture
      if (pixels > MAX_PIXELS) throw new DecoderStopped()
      const png = size === 'thumbnail' || told('hasAlpha') === 'yes'
      const format = png ? ['-s', 'format', 'png'] : ['-s', 'format', 'jpeg', '-s', 'formatOptions', JPEG_QUALITY]
      const scale = size === 'thumbnail' ? ['-Z', String(THUMB.height)] : []
      await run(SIPS, [...format, ...scale, path, '--out', target], limits())
      // sips also ends without an error when it found no picture; then there is no file here to read
      return { bytes: await readFile(target), mime: png ? 'image/png' : 'image/jpeg' }
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {})
      folders.delete(folder)
    }
  })
}

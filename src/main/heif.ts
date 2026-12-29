// HEIC pictures on macOS, turned into a format Electron decodes by the system's `sips` (transfer-chat::REQ-019/AC-02).
// Neither nativeImage nor Chromium reads HEIC, and other systems ship no such tool: there the picture is not shown.
//
// The file is another device's: its path is one argument of the tool, never part of a command line, and it is absolute,
// so it cannot be read as an option. The tool runs outside the app's process and is ended when it takes too much time or
// memory: it unpacks the whole picture, 8 bytes a pixel, and a plain picture of 100 megapixels is a file of 50 KB. What the
// file says of its size is looked at before; the Mac App Store build, which may not start `ps` to learn the memory, has
// nothing else to go by.
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COPY_PIXELS, DecoderStopped, MAX_PIXELS, REST_BYTES, THUMB, VIEW_PIXELS, WATCH_MS, type PictureSize } from './decode-queue'

const SIPS = '/usr/bin/sips'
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

export interface ConvertedPicture {
  bytes: Buffer<ArrayBuffer>
  mime: 'image/png' | 'image/jpeg'
}

/**
 * The picture as a PNG or a JPEG, its orientation tag as it was stored; null when it is none, has too many pixels, or cannot
 * be read on this system. Throws what the tool failed with, or DecoderStopped when it went over a limit. It is scaled down
 * for a thumbnail, and when it has more pixels than the view is given or a copy can have. Transparency is kept. `end` is
 * when its time is up, by performance.now().
 */
export async function convertHeif(
  path: string,
  size: PictureSize,
  end: number,
  { platform = process.platform as string, run = runTool }: { platform?: string; run?: Run } = {}
): Promise<ConvertedPicture | null> {
  if (platform !== 'darwin' || quitting.signal.aborted) return null
  const folder = await mkdtemp(join(tmpdir(), 'transfer-picture-'))
  folders.add(folder)
  try {
    // What is left for the next run; at least 1, because 0 would be no limit
    const limits = (): Limits => ({
      timeMs: Math.max(1, Math.ceil(end - performance.now())),
      memoryBytes: REST_BYTES
    })
    const target = join(folder, 'picture')
    const about = await run(SIPS, ['-g', 'hasAlpha', '-g', 'pixelWidth', '-g', 'pixelHeight', path], limits())
    // The tool prints the file's name first, which another device chose: only the last line for each counts
    const told = (name: string): string | undefined => [...about.matchAll(new RegExp(`^ *${name}: (.*)$`, 'gm'))].at(-1)?.[1]
    const [width, height] = [Number(told('pixelWidth')), Number(told('pixelHeight'))]
    const pixels = width * height
    if (!(pixels <= MAX_PIXELS)) return null // too large, or not a number: no picture
    const png = size === 'thumbnail' || told('hasAlpha') === 'yes'
    const format = png ? ['-s', 'format', 'png'] : ['-s', 'format', 'jpeg', '-s', 'formatOptions', JPEG_QUALITY]
    const most = Math.sqrt((size === 'view' ? VIEW_PIXELS : COPY_PIXELS) / pixels)
    const longest = size === 'thumbnail' ? THUMB.height : Math.floor(Math.max(width, height) * most)
    const scale = size === 'thumbnail' || most < 1 ? ['-Z', String(longest)] : []
    await run(SIPS, [...format, ...scale, path, '--out', target], limits())
    // sips also ends without an error when it found no picture; then there is no file here to read
    return { bytes: await readFile(target), mime: png ? 'image/png' : 'image/jpeg' }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {})
    folders.delete(folder)
  }
}

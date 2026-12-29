// Decoding the pictures another device sent: which one next, and what it may use (transfer-chat::REQ-019,
// electron-security::CON-007). All of it goes through one queue, one picture at a time, whoever decodes: a page
// (picture-page.ts), macOS (heif.ts) or, for a copy, Transfer's own process (chat-image.ts). So what one picture may take is
// what they take in all. The first two are processes of their own, which are ended when they go over a limit. The app's own
// cannot be, so there the size of the picture decides beforehand.
import { stat } from 'node:fs/promises'
import { totalmem } from 'node:os'

/** A thumbnail is made without being asked for; `view` is the full-size view, `full` the picture at its own size, to copy */
export type PictureSize = 'thumbnail' | 'view' | 'full'

const TIME_LIMIT_MS: Record<PictureSize, number> = { thumbnail: 10_000, view: 30_000, full: 30_000 }

/**
 * What decoding may take of the computer's memory in all: 1 GB. Without a limit a file of a few kilobytes can take
 * everything there is within the time it is given. The page may hold this much while it draws.
 */
export const MEMORY_BYTES = Math.min(1024 ** 3, totalmem() / 4)

/** What the page may keep while it waits for its next picture. What decodes meanwhile has the rest */
export const KEPT_BYTES = MEMORY_BYTES / 8
export const REST_BYTES = MEMORY_BYTES - KEPT_BYTES

/**
 * Pictures of more pixels are not decoded; with the whole gigabyte, 111 million. `sips` holds a HEIC at 8 bytes a pixel; the
 * page holds a picture at 4, and what it draws of it at 4 more. The rest is for the process itself.
 */
export const MAX_PIXELS = Math.floor(REST_BYTES / 8.4)

/**
 * The most pixels a picture is copied with, by whichever process; with the whole gigabyte, 55 million on macOS and 50.5
 * million on Windows, enough for the photos of a phone's 48 and 50 megapixel cameras. It is set by what a copy takes in
 * Transfer's own process: Electron holds a picture twice while it writes it to the clipboard, and makes a PNG of it and, on
 * Windows, a bitmap besides. Of noise, whose PNG is as large as one gets, that was at most 15.6 bytes a pixel on macOS, 14.9
 * on Linux and 18.5 on Windows (30 to 55 megapixels, 2026-12-30).
 */
export const COPY_PIXELS = Math.floor(REST_BYTES / (process.platform === 'win32' ? 18.6 : 17))

/**
 * The size of a thumbnail: every one is this wide, clear enough on a dense screen and still a small file. One more than six
 * times as high as wide is narrower: the chat shows it 240 px high at most, and at the full width a picture one pixel wide
 * would take gigabytes.
 */
export const THUMB = { width: 180, height: 1080 }

/**
 * The most pixels a picture has that the window is given for the full-size view: the window cannot be ended when one takes
 * too much. The view fits a picture into the window, and this is more than a 6K screen shows of a photo.
 */
export const VIEW_PIXELS = 25_000_000

/** Files larger than this are not read: a decoder is given the whole file, which counts too */
export const MAX_FILE_BYTES = MEMORY_BYTES / 8
/** How often Transfer's own process may hold the file while the page draws it: as read, and as Chromium's Blob */
export const FILE_COPIES = 2

export const WATCH_MS = 100

/** Thrown when the decoder of a picture was stopped for going over a limit, or died */
export class DecoderStopped extends Error {}

/** Names a file as it is now, so that another one at the same path has another name; null when it is too large to read */
export async function fileKey(path: string): Promise<string | null> {
  const { size, mtimeMs } = await stat(path)
  return size > MAX_FILE_BYTES ? null : JSON.stringify([path, size, mtimeMs])
}

/**
 * Returns a function that decodes one picture at a time and gives null for one that fails; `decode` is told when its time
 * is up, by performance.now(). The one asked for last goes first: a chat asks for its pictures from the oldest to the
 * newest and opens at the newest, and what the user opens or clicks next goes before what is left of the chat they came
 * from. A picture whose decoder was stopped is not decoded again at that size, unless its file changes.
 */
export function decodeQueue(): <T>(path: string, size: PictureSize, decode: (end: number) => Promise<T | null>) => Promise<T | null> {
  let busy = false
  const waiting: Array<() => void> = []
  const stopped = new Set<string>()
  return async (path, size, decode) => {
    // One that ends hands its place to the next, so `busy` changes only when nobody waits
    if (busy) await new Promise<void>((start) => waiting.push(start))
    else busy = true
    try {
      const file = await fileKey(path)
      const key = `${size} ${file}`
      if (!file || stopped.has(key)) return null
      return await decode(performance.now() + TIME_LIMIT_MS[size]).catch((error) => {
        if (error instanceof DecoderStopped) stopped.add(key)
        return null
      })
    } catch {
      return null // no such file
    } finally {
      const next = waiting.pop()
      if (next) next()
      else busy = false
    }
  }
}

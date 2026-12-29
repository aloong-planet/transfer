// Decoding the pictures another device sent: how many at once, in which order, and what one of them may use
// (transfer-chat::REQ-019, electron-security::CON-007). heif.ts and picture-page.ts decode outside the app's own processes,
// so a decoder can be stopped; both do it through a queue of their own.
import { stat } from 'node:fs/promises'

/** A thumbnail is made without being asked for. The full size is what the user clicked, and a large photo needs more */
export type PictureSize = 'thumbnail' | 'full'

export const TIME_LIMIT_MS: Record<PictureSize, number> = { thumbnail: 10_000, full: 30_000 }

/**
 * What a decoder may hold: without a limit, a file of a few kilobytes can take all of the computer's memory within the time
 * it is given. Measured on macOS: the thumbnail of a HEIC of 100 megapixels takes 0.8 GB and that of a WebP 0.6 GB, and the
 * full size of that WebP 2 GB.
 */
export const MEMORY_LIMIT_BYTES: Record<PictureSize, number> = { thumbnail: 2 * 1024 ** 3, full: 3 * 1024 ** 3 }
export const WATCH_MS = 100

/** Thrown when the decoder of a picture was stopped for going over a limit, or died */
export class DecoderStopped extends Error {}

/**
 * Returns a function that decodes at most `max` pictures at a time and gives null for one that fails. The one asked for last
 * goes first: a chat asks for its pictures from the oldest to the newest and opens at the newest, and what the user opens or
 * clicks next goes before what is left of the chat they came from. A picture whose decoder was stopped is not decoded again
 * at that size, unless its file changes.
 */
export function decodeQueue(
  max: number
): <T>(path: string, size: PictureSize, decode: () => Promise<T | null>) => Promise<T | null> {
  let running = 0
  const waiting: Array<() => void> = []
  const stopped = new Set<string>()
  return async (path, size, decode) => {
    // One that ends hands its place to the next, so `running` changes only when nobody waits
    if (running >= max) await new Promise<void>((start) => waiting.push(start))
    else running++
    try {
      const file = await stat(path)
      const key = JSON.stringify([path, file.size, file.mtimeMs, size])
      if (stopped.has(key)) return null
      return await decode().catch((error) => {
        if (error instanceof DecoderStopped) stopped.add(key)
        return null
      })
    } catch {
      return null // no such file
    } finally {
      const next = waiting.pop()
      if (next) next()
      else running--
    }
  }
}

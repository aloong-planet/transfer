// Reads what another device sends as JSON: the body of its request, or of its answer (discovery::REQ-005). All of it is in
// memory before anything in it can be looked at, and for a request before anyone is asked, so what it may take is limited
// here: in size, in time and, for requests, in how much is being read at once. An uploaded file never comes through here.
import type { IncomingMessage } from 'node:http'

/** For everything but a list of files; what a device tells of itself is less than 1 KB, and is kept for hours */
export const SMALL_BODY_BYTES = 64 * 1024
/** For a list of files and the answer to it: ten thousand files with long names are 5 MB */
export const FILE_LIST_BYTES = 8 * 1024 * 1024
/** What the larger requests that are being read may hold together. The small ones are always read */
const TOGETHER_BYTES = 4 * FILE_LIST_BYTES
const REQUEST_MS = 30_000

/** `statusCode` is what a request is answered with */
class BodyRefused extends Error {
  constructor(readonly statusCode: 408 | 413 | 503, message: string) {
    super(message)
  }
}

interface ReadOptions {
  /** Told before more memory is taken; may throw */
  grows?: (bytes: number) => void
  signal?: AbortSignal
}

/** The whole body, as one piece of memory: kept as they come, chunks of one byte would take a hundred each */
export function readBody(from: IncomingMessage, most: number, { grows, signal }: ReadOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    let held = Buffer.alloc(0)
    let length = 0
    const settle = (error?: Error): void => {
      from.off('data', take).off('end', settle).off('error', settle).off('close', closed)
      signal?.removeEventListener('abort', stopped)
      if (error) reject(error)
      else resolve(held.toString('utf8', 0, length))
    }
    const closed = (): void => settle(new Error('The connection was closed'))
    const stopped = (): void => settle(signal!.reason as Error)
    const take = (chunk: Buffer): void => {
      const needed = length + chunk.length
      try {
        if (needed > most) throw new BodyRefused(413, 'The body is too large')
        if (needed > held.length) {
          // No more than a small body may have, until it is larger: the small ones are always read
          const room = needed > SMALL_BODY_BYTES ? most : Math.min(most, SMALL_BODY_BYTES)
          const size = Math.min(room, Math.max(needed, 2 * held.length, 4096))
          grows?.(size - held.length)
          const larger = Buffer.allocUnsafeSlow(size)
          held.copy(larger, 0, 0, length)
          held = larger
        }
        chunk.copy(held, length)
        length = needed
      } catch (error) {
        settle(error as Error)
      }
    }
    if (Number(from.headers['content-length']) > most) return reject(new BodyRefused(413, 'The body is too large'))
    from.on('data', take).on('end', settle).on('error', settle).on('close', closed)
    signal?.addEventListener('abort', stopped)
  })
}

/** Reads the bodies of a server's requests, and refuses a larger one when others hold what all of them may */
export function requestBodies(timeMs = REQUEST_MS): (request: IncomingMessage, most: number) => Promise<string> {
  let together = 0
  return async (request, most) => {
    let own = 0
    const late = new AbortController()
    const timer = setTimeout(() => late.abort(new BodyRefused(408, 'The body took too long')), timeMs)
    const grows = (bytes: number): void => {
      if (own + bytes > SMALL_BODY_BYTES && together + bytes > TOGETHER_BYTES) {
        throw new BodyRefused(503, 'Too many large requests')
      }
      own += bytes
      together += bytes
    }
    try {
      return await readBody(request, most, { grows, signal: late.signal })
    } finally {
      clearTimeout(timer)
      together -= own
    }
  }
}

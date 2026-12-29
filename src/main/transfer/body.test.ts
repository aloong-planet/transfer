// discovery::REQ-005: what a body may take while it is read. The refusals as a peer sees them, and that a file of any type
// is stored and not read, are in transfer.integration.test.ts.
import type { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { FILE_LIST_BYTES, readBody, requestBodies, SMALL_BODY_BYTES } from './body'

/** A message whose body is written by the test */
function message(headers: Record<string, string> = {}): PassThrough & IncomingMessage {
  return Object.assign(new PassThrough({ highWaterMark: 2 * FILE_LIST_BYTES }), { headers }) as unknown as PassThrough & IncomingMessage
}
const chunksTaken = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('readBody', () => {
  it('reads a body in chunks of one byte into one piece of memory, characters cut in two included', async () => {
    const text = '{"alias":"图片"}'.repeat(500)
    const from = message()
    let taken = 0
    const read = readBody(from, SMALL_BODY_BYTES, { grows: (bytes) => (taken += bytes) })
    for (const byte of Buffer.from(text)) from.write(Buffer.from([byte]))
    from.end()
    expect(await read).toBe(text)
    expect(taken).toBeLessThan(2 * Buffer.byteLength(text))
  })

  it('takes a body of exactly the limit, and refuses a longer one as soon as that is known', async () => {
    const exact = message()
    const read = readBody(exact, 10)
    exact.end('0123456789')
    expect(await read).toBe('0123456789')
    await expect(readBody(message({ 'content-length': '11' }), 10)).rejects.toMatchObject({ statusCode: 413 })
    const longer = message()
    const refused = readBody(longer, 10)
    longer.write('0123456789a')
    await expect(refused).rejects.toMatchObject({ statusCode: 413 })
  })

  it('ends with an error when the connection goes before the body has ended', async () => {
    const from = message()
    const read = readBody(from, 10)
    from.write('0123')
    from.destroy()
    await expect(read).rejects.toThrow()
  })
})

describe('requestBodies', () => {
  it('refuses a large body while others hold what all may, still reads small ones, and takes large ones again after', async () => {
    const read = requestBodies()
    const large = Array.from({ length: 4 }, () => message())
    const reading = large.map((from) => read(from, FILE_LIST_BYTES))
    for (const from of large) from.write(Buffer.alloc(FILE_LIST_BYTES, 0x20))
    await chunksTaken()

    const fifth = message()
    const refused = read(fifth, FILE_LIST_BYTES)
    fifth.write(Buffer.alloc(SMALL_BODY_BYTES + 1, 0x20))
    await expect(refused).rejects.toMatchObject({ statusCode: 503 })
    const small = message()
    const taken = read(small, FILE_LIST_BYTES)
    // In pieces of which twice what has come is more than a small body, before all of it has come
    for (let left = SMALL_BODY_BYTES; left > 0; left -= 14_500) small.write(Buffer.alloc(Math.min(left, 14_500), 0x20))
    small.end()
    expect(await taken).toHaveLength(SMALL_BODY_BYTES)

    large[0]!.end()
    await reading[0]
    const next = message()
    const last = read(next, FILE_LIST_BYTES)
    next.end(Buffer.alloc(FILE_LIST_BYTES, 0x20))
    expect(await last).toHaveLength(FILE_LIST_BYTES)
    for (const from of large.slice(1)) from.end()
    await Promise.all(reading)
  })

  it('gives a body up that does not end in time, and what it held with it', async () => {
    const read = requestBodies(50)
    const slow = Array.from({ length: 4 }, () => message())
    const reading = slow.map((from) => read(from, FILE_LIST_BYTES))
    for (const from of slow) from.write(Buffer.alloc(FILE_LIST_BYTES, 0x20))
    for (const late of reading) await expect(late).rejects.toMatchObject({ statusCode: 408 })
    expect(slow.map((from) => from.listenerCount('data'))).toEqual([0, 0, 0, 0])
    const next = message()
    const taken = read(next, FILE_LIST_BYTES)
    next.end(Buffer.alloc(FILE_LIST_BYTES, 0x20))
    expect(await taken).toHaveLength(FILE_LIST_BYTES)
  })
})

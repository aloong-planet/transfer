import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  COPY_PIXELS, decodeQueue, DecoderStopped, KEPT_BYTES, MAX_FILE_BYTES, MAX_PIXELS, MEMORY_BYTES, REST_BYTES, type PictureSize
} from './decode-queue'

let folder: string
const file = (name: string): string => join(folder, name)
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'transfer-queue-'))
  for (const name of 'abcdefg') writeFileSync(file(name), name)
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))

describe('decodeQueue', () => {
  // electron-security::CON-007/AC-03; transfer-chat, Failure modes and boundaries, group I
  it('decodes one at a time, whatever it is for, the one asked for last first, also after one failed', async () => {
    const inTurn = decodeQueue()
    const started: string[] = []
    const ends = new Map<string, { resolve: (picture: string) => void; reject: (e: Error) => void }>()
    const ask = (name: string, size: PictureSize): Promise<string | null> =>
      inTurn(file(name), size, () => {
        started.push(name)
        return new Promise<string>((resolve, reject) => ends.set(name, { resolve, reject }))
      })
    const reached = (names: string): Promise<void> => expect.poll(() => started.join('')).toBe(names)

    const results = [ask('a', 'thumbnail'), ask('b', 'view'), ask('c', 'full'), ask('d', 'thumbnail')]
    await reached('a')
    ends.get('a')!.reject(new Error('one that fails'))
    await reached('ad')
    results.push(ask('e', 'full'))
    ends.get('d')!.resolve('picture d')
    await reached('ade')
    ends.get('e')!.resolve('picture e')
    await reached('adec')
    ends.get('c')!.resolve('picture c')
    await reached('adecb')
    ends.get('b')!.resolve('picture b')
    expect(await Promise.all(results)).toEqual([null, 'picture b', 'picture c', 'picture d', 'picture e'])
  })

  // electron-security::CON-007/AC-03
  it('tells the decoder when its time is up, counted from its turn', async () => {
    const inTurn = decodeQueue()
    const given = async (size: PictureSize): Promise<number> =>
      (await inTurn(file('a'), size, async (end) => end - performance.now()))!
    const wait = inTurn(file('b'), 'full', () => new Promise<string>((done) => setTimeout(() => done('picture'), 300)))
    const thumbnail = given('thumbnail')
    await wait
    expect(await thumbnail).toBeGreaterThan(9_900)
    expect(await thumbnail).toBeLessThanOrEqual(10_000)
    for (const size of ['view', 'full'] as const) expect(await given(size), size).toBeGreaterThan(29_900)
  })

  // electron-security::CON-007/AC-07. A file with no data on the disk
  it('does not read a file of more than 128 MB', async () => {
    const inTurn = decodeQueue()
    writeFileSync(file('f'), '')
    for (const [bytes, picture] of [[MAX_FILE_BYTES, 'picture'], [MAX_FILE_BYTES + 1, null]] as const) {
      truncateSync(file('f'), bytes)
      expect(await inTurn(file('f'), 'thumbnail', async () => 'picture'), String(bytes)).toBe(picture)
    }
  })

  // transfer-chat::REQ-019/AC-04
  it('does not decode a picture again at the size its decoder was stopped at, until the file changes', async () => {
    const inTurn = decodeQueue()
    const stop = (): Promise<string> => Promise.reject(new DecoderStopped())
    const draw = async (): Promise<string> => 'picture'
    expect(await inTurn(file('g'), 'full', stop)).toBeNull()
    expect(await inTurn(file('g'), 'full', draw)).toBeNull()
    expect(await inTurn(file('g'), 'thumbnail', draw)).toBe('picture')
    writeFileSync(file('g'), 'another picture')
    expect(await inTurn(file('g'), 'full', draw)).toBe('picture')
    // One that failed within its limits may work the next time
    expect(await inTurn(file('a'), 'full', () => Promise.reject(new Error('unreadable')))).toBeNull()
    expect(await inTurn(file('a'), 'full', draw)).toBe('picture')
  })

  // electron-security::CON-007/AC-03, electron-security::CON-007/AC-06, electron-security::CON-007/AC-07. The figures are for a computer with 4 GB of memory or more
  it('has limits that keep one picture within 1 GB, and let a photo of 50 megapixels be copied', () => {
    const memory = Math.min(1024 ** 3, totalmem() / 4)
    expect(MEMORY_BYTES).toBe(memory)
    expect(REST_BYTES + KEPT_BYTES).toBe(memory)
    expect(MAX_FILE_BYTES).toBe(memory / 8)
    if (memory < 1024 ** 3) return
    expect(MAX_PIXELS).toBeGreaterThan(108_600_000)
    expect(MAX_PIXELS).toBeLessThan(112_000_000)
    expect(COPY_PIXELS).toBeGreaterThan(8192 * 6144)
  })

  it('gives null for a file that is gone, without decoding', async () => {
    const inTurn = decodeQueue()
    expect(await inTurn(file('gone'), 'thumbnail', async () => 'picture')).toBeNull()
    expect(await inTurn(file('a'), 'thumbnail', async () => 'picture')).toBe('picture')
  })
})

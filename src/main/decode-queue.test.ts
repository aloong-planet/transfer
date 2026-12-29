import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decodeQueue, DecoderStopped } from './decode-queue'

let folder: string
const file = (name: string): string => join(folder, name)
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'transfer-queue-'))
  for (const name of 'abcdefg') writeFileSync(file(name), name)
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))

describe('decodeQueue', () => {
  // transfer-chat, Failure modes and boundaries, group I
  it('decodes at most that many at a time, the one asked for last first, also after one failed', async () => {
    const inTurn = decodeQueue(2)
    const started: string[] = []
    const ends = new Map<string, { resolve: (picture: string) => void; reject: (e: Error) => void }>()
    const ask = (name: string): Promise<string | null> =>
      inTurn(file(name), 'thumbnail', () => {
        started.push(name)
        return new Promise<string>((resolve, reject) => ends.set(name, { resolve, reject }))
      })
    const reached = (names: string): Promise<void> => expect.poll(() => started.join('')).toBe(names)

    const results = [...'abcde'].map(ask)
    await reached('ab')
    ends.get('a')!.reject(new Error('one that fails'))
    await reached('abe')
    results.push(ask('f'))
    ends.get('b')!.resolve('picture b')
    await reached('abef')
    ends.get('e')!.resolve('picture e')
    ends.get('f')!.resolve('picture f')
    await expect.poll(() => [...started].sort().join('')).toBe('abcdef')
    ends.get('c')!.resolve('picture c')
    ends.get('d')!.resolve('picture d')
    expect(await Promise.all(results)).toEqual([null, 'picture b', 'picture c', 'picture d', 'picture e', 'picture f'])
  })

  // transfer-chat::REQ-019/AC-04
  it('does not decode a picture again at the size its decoder was stopped at, until the file changes', async () => {
    const inTurn = decodeQueue(1)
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

  it('gives null for a file that is gone, without decoding', async () => {
    const inTurn = decodeQueue(1)
    expect(await inTurn(file('gone'), 'thumbnail', async () => 'picture')).toBeNull()
    expect(await inTurn(file('a'), 'thumbnail', async () => 'picture')).toBe('picture')
  })
})

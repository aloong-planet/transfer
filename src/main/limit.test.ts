import { describe, expect, it } from 'vitest'
import { limit } from './limit'

describe('limit', () => {
  it('runs at most that many at a time, in order, also after one failed', async () => {
    const inTurn = limit(2)
    const started: number[] = []
    const ends: Array<{ resolve: () => void; reject: (e: Error) => void }> = []
    const results = [0, 1, 2, 3, 4].map((n) =>
      inTurn(() => {
        started.push(n)
        return new Promise<void>((resolve, reject) => (ends[n] = { resolve, reject }))
      }).then(() => 'done', () => 'failed')
    )
    const settle = (): Promise<void> => new Promise((r) => setImmediate(r))
    await settle()
    expect(started).toEqual([0, 1])
    ends[0]!.reject(new Error('one that fails'))
    await settle()
    expect(started).toEqual([0, 1, 2])
    ends[1]!.resolve()
    ends[2]!.resolve()
    await settle()
    expect(started).toEqual([0, 1, 2, 3, 4])
    ends[3]!.resolve()
    ends[4]!.resolve()
    expect(await Promise.all(results)).toEqual(['failed', 'done', 'done', 'done', 'done'])
    // Everything has ended: two may run again at once
    void inTurn(async () => void started.push(5))
    void inTurn(async () => void started.push(6))
    await settle()
    expect(started.slice(5)).toEqual([5, 6])
  })
})

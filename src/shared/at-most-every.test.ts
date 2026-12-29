import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { atMostEvery } from './at-most-every'

let ran: number[]
let started: number
const work = (): void => void ran.push(Date.now() - started)

beforeEach(() => {
  vi.useFakeTimers()
  ran = []
  started = Date.now()
})
afterEach(() => vi.useRealTimers())

test('the first call runs at once, those that follow run together once the time is over', () => {
  const limited = atMostEvery(100, work)
  limited.run()
  expect(ran).toEqual([0])
  limited.run()
  vi.advanceTimersByTime(50)
  limited.run()
  expect(ran).toEqual([0])
  vi.advanceTimersByTime(50)
  expect(ran).toEqual([0, 100])
  vi.advanceTimersByTime(1000)
  expect(ran).toEqual([0, 100])
  limited.run()
  expect(ran).toEqual([0, 100, 1100])
})

test('calls without end run it no more often', () => {
  const limited = atMostEvery(100, work)
  for (let i = 0; i < 1000; i++) {
    limited.run()
    vi.advanceTimersByTime(1)
  }
  expect(ran).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000])
})

test('once stopped, what was due does not run, and a later call does', () => {
  const limited = atMostEvery(100, work)
  limited.run()
  limited.run()
  limited.stop()
  vi.advanceTimersByTime(1000)
  expect(ran).toEqual([0])
  limited.run()
  expect(ran).toEqual([0, 1000])
})

test('work that asks for itself again runs again later', () => {
  let left = 2
  const limited = atMostEvery(100, () => {
    work()
    if (left-- > 0) limited.run()
  })
  limited.run()
  expect(ran).toEqual([0])
  vi.advanceTimersByTime(1000)
  expect(ran).toEqual([0, 100, 200])
})

import { describe, expect, test } from 'vitest'
import type { MessageStatus } from '@shared/message'
import type { UiMessage } from '@shared/ipc'
import { DRAWN_AT_ONCE, earlierDrawn, firstDrawn, MessageList, MOST_DRAWN, MOST_FINISHED } from './message-list'

function message(id: string, createdAt: number, status: MessageStatus = 'done', peerFp = 'P'): UiMessage {
  return {
    id, type: 'file', direction: 'recv', peerFp, peerAlias: 'Peer', content: null, fileName: id, fileSize: 1, filePath: null,
    status, errorReason: null, transferId: null, createdAt, durationMs: null
  }
}
const ids = (list: UiMessage[]): string[] => list.map((m) => m.id)

describe('the messages the window holds (transfer-chat::REQ-020)', () => {
  test('a conversation has its own messages, the oldest first, those of one moment as they came', () => {
    const list = new MessageList()
    for (const m of [message('b', 2), message('other', 1, 'done', 'Q'), message('a', 1), message('b2', 2)]) list.put(m)
    expect(ids(list.of('P'))).toEqual(['a', 'b', 'b2'])
    expect(ids(list.of('Q'))).toEqual(['other'])
    expect(list.of('nobody')).toEqual([])
  })

  test('a message is new once; its later states replace it in its place', () => {
    const list = new MessageList()
    expect(list.put(message('a', 1, 'pending')).isNew).toBe(true)
    expect(list.put(message('b', 2)).isNew).toBe(true)
    expect(ids(list.of('P'))).toEqual(['a', 'b'])
    expect(list.put(message('a', 1, 'done')).isNew).toBe(false)
    expect(list.of('P').map((m) => [m.id, m.status])).toEqual([['a', 'done'], ['b', 'done']])
    list.remove('a')
    list.remove('unknown')
    expect(ids(list.of('P'))).toEqual(['b'])
  })

  test('the stored messages come beside those that arrived before them, and change none', () => {
    const list = new MessageList()
    list.put(message('b', 2, 'done'))
    list.addStored([message('a', 1), message('b', 2, 'pending')])
    expect(list.of('P').map((m) => [m.id, m.status])).toEqual([['a', 'done'], ['b', 'done']])
    expect(list.put(message('a', 1)).isNew).toBe(false)
  })

  test('the oldest finished messages of a conversation are dropped; an unfinished one never is', () => {
    const list = new MessageList()
    const unfinished: MessageStatus[] = ['pending', 'accepted', 'waiting']
    unfinished.forEach((status, i) => list.put(message(status, i, status)))
    const finished: MessageStatus[] = ['done', 'sent', 'failed', 'rejected', 'expired', 'unknown' as MessageStatus]
    const dropped: string[] = []
    let most = 0
    for (let i = 0; i < 3 * MOST_FINISHED; i++) {
      dropped.push(...list.put(message(`m${i}`, 10 + i, finished[i % finished.length])).dropped)
      most = Math.max(most, list.of('P').length)
    }
    expect(most).toBeLessThan(MOST_FINISHED + 200 + unfinished.length)
    const kept = list.of('P')
    expect(kept.length).toBeGreaterThanOrEqual(MOST_FINISHED + unfinished.length)
    expect(ids(kept)).toEqual(expect.arrayContaining(unfinished))
    // The oldest went first, and each is told of once
    expect(dropped).toEqual(Array.from({ length: dropped.length }, (_, i) => `m${i}`))
    expect(dropped.length + kept.length).toBe(3 * MOST_FINISHED + unfinished.length)
  })

  test('a conversation that fills up leaves the others be; when all are long, each has the same', () => {
    const list = new MessageList()
    let at = 0
    const add = (peer: string, count: number): void => {
      for (let i = 0; i < count; i++) list.put(message(`${peer}${i}`, at++, 'done', peer))
    }
    const lengths = (...peers: string[]): number[] => peers.map((p) => list.of(p).length)
    add('A', 300)
    add('B', 5000)
    expect(lengths('A')).toEqual([300])
    expect(lengths('B')[0]).toBeGreaterThanOrEqual(MOST_FINISHED - 300)
    expect(lengths('B')[0]).toBeLessThan(MOST_FINISHED - 100)
    expect(list.of('B').at(-1)?.id).toBe('B4999')
    add('C', 5000)
    expect(lengths('A')).toEqual([300])
    const [b, c] = lengths('B', 'C')
    expect(b).toBe((MOST_FINISHED - 300) / 2)
    expect(c - b).toBeLessThan(200)
  })

  test('messages from ever more devices are no more in all', () => {
    const list = new MessageList()
    const gone = new Set<string>()
    for (let i = 0; i < 10_000; i++) for (const id of list.put(message(`m${i}`, i, 'done', `P${i}`)).dropped) gone.add(id)
    expect(10_000 - gone.size).toBeGreaterThanOrEqual(MOST_FINISHED)
    expect(10_000 - gone.size).toBeLessThan(MOST_FINISHED + 200)
    expect(list.of('P9999')).toHaveLength(1)
    expect(list.of('P0')).toEqual([])
  })

  test('files that end count as finished from then on, and removed ones no more', () => {
    const list = new MessageList()
    for (let i = 0; i < 5000; i++) expect(list.put(message(`m${i}`, i, 'pending')).dropped).toEqual([])
    expect(list.of('P')).toHaveLength(5000)
    for (let i = 0; i < 1000; i++) list.remove(`m${i}`)
    for (let i = 1000; i < 5000; i++) list.put(message(`m${i}`, i, 'rejected'))
    expect(list.of('P').length).toBeGreaterThanOrEqual(MOST_FINISHED)
    expect(list.of('P').length).toBeLessThan(MOST_FINISHED + 200)
    expect(list.of('P').at(-1)?.id).toBe('m4999')
  })

  test('30,000 files asked about and declined are taken in at once', () => {
    const list = new MessageList()
    const started = performance.now()
    for (const status of ['pending', 'rejected'] as const) {
      for (let i = 0; i < 30_000; i++) list.put(message(`m${i}`, i, status))
    }
    expect(performance.now() - started).toBeLessThan(5000)
  })
})

describe('which messages of a conversation are drawn (transfer-chat::REQ-020)', () => {
  const messages = (count: number, from = 0): UiMessage[] => Array.from({ length: count }, (_, i) => message(`m${from + i}`, from + i))
  const texts = (count: number, length: number): UiMessage[] =>
    messages(count).map((m) => ({ ...m, type: 'text', fileName: null, content: 'x'.repeat(length) }))

  test.each([
    ['none', 0, 0],
    ['a few', 3, 0],
    ['as many as are drawn', DRAWN_AT_ONCE.messages, 0],
    ['one more', DRAWN_AT_ONCE.messages + 1, 1],
    ['many', 30_000, 30_000 - DRAWN_AT_ONCE.messages]
  ])('at the bottom the newest are: %s', (_, count, first) => {
    expect(firstDrawn(messages(count), null)).toBe(first)
  })

  test('while the user is scrolled up, the first one stays the first when others arrive', () => {
    expect(firstDrawn(messages(1000), 'm500')).toBe(500)
    expect(firstDrawn(messages(1400), 'm500')).toBe(500)
  })

  test('so many can arrive that it does not', () => {
    expect(firstDrawn(messages(30_000), 'm500')).toBe(30_000 - MOST_DRAWN.messages)
  })

  test('never fewer than at the bottom', () => {
    expect(firstDrawn(messages(1000), 'm999')).toBe(1000 - DRAWN_AT_ONCE.messages)
  })

  test('scrolling up adds as many again, up to the first', () => {
    expect(earlierDrawn(messages(1000), 800)).toBe(600)
    expect(earlierDrawn(messages(1000), 100)).toBe(0)
    expect(earlierDrawn(messages(1000), 0)).toBe(0)
  })

  test('of long texts only so many characters are drawn, and at least one text', () => {
    const long = texts(200, 50_000)
    expect(firstDrawn(long, null)).toBe(200 - 4)
    expect(earlierDrawn(long, 196)).toBe(192)
    expect(firstDrawn(long, 'm0')).toBe(200 - 40)
    expect(firstDrawn(texts(3, 3_000_000), null)).toBe(2)
    expect(firstDrawn(texts(3, 3_000_000), 'm0')).toBe(2)
    expect(earlierDrawn(texts(3, 3_000_000), 2)).toBe(1)
  })

  test('the name of a file counts as its text does', () => {
    const named = messages(500).map((m) => ({ ...m, fileName: 'x'.repeat(4000) }))
    expect(firstDrawn(named, null)).toBe(500 - 50)
  })

  test('when the first one left the conversation, the oldest left are drawn', () => {
    expect(firstDrawn(messages(1000, 700), 'm500')).toBe(0)
  })
})

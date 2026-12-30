// What ten at a time does on real connections is in transfer.integration.test.ts and resume.integration.test.ts
import { expect, test } from 'vitest'
import { tenAtATime } from './ten-at-a-time'

// transfer-chat::REQ-018/AC-05
test('ten in a row that find the device gone end it; fewer, with one that arrives in between, do not', async () => {
  const files = Array.from({ length: 100 }, (_, i) => i)
  const started: number[] = []
  const left = await tenAtATime(files, async (i) => {
    started.push(i)
    return i < 60 && i % 10 === 9
  })
  // 60 to 69 are the ten in a row; as each of the first nine of them ended, one more had started
  expect(started).toEqual(files.slice(0, 79))
  expect(left).toEqual(files.slice(79))
})

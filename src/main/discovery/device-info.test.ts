import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { test, expect } from 'vitest'
import { readDeviceInfo } from './device-info'

const FP = 'A'.repeat(64)

// discovery::REQ-006/AC-01
test('only the known fields are kept, and texts are cut to 128 characters', () => {
  const long = 'x'.repeat(60_000)
  const info = readDeviceInfo({
    alias: long, version: long, deviceModel: long, deviceType: long, fingerprint: FP, port: 1234, protocol: 'http',
    download: true, textsAlongsideFiles: true, announce: true, padding: long, defaultAlias: long, hasCustomAlias: true
  })
  expect(info).toEqual({
    alias: 'x'.repeat(128), version: 'x'.repeat(128), deviceModel: 'x'.repeat(128), deviceType: null, fingerprint: FP,
    port: 1234, protocol: 'http', download: true, textsAlongsideFiles: true
  })
})

test('a text of exactly 128 characters is kept whole, and a cut does not leave half a character', () => {
  const at = (alias: string): string => readDeviceInfo({ alias, fingerprint: FP })!.alias
  expect(at('名'.repeat(128))).toBe('名'.repeat(128))
  expect(at('a' + '😀'.repeat(64))).toBe('a' + '😀'.repeat(63))
})

test('what is missing or of another kind reads as not told', () => {
  const bare = { alias: '', version: '', deviceModel: null, deviceType: null, fingerprint: FP, textsAlongsideFiles: false }
  expect(readDeviceInfo({ fingerprint: FP })).toEqual(bare)
  expect(readDeviceInfo({
    alias: 5, version: {}, deviceModel: [], deviceType: 'toString', fingerprint: FP, port: '80', protocol: 'ftp', download: 1,
    textsAlongsideFiles: 'true'
  })).toEqual(bare)
  for (const port of [0, 65_536, 1.5, -1, NaN]) expect(readDeviceInfo({ fingerprint: FP, port })!.port).toBeUndefined()
  for (const port of [1, 65_535]) expect(readDeviceInfo({ fingerprint: FP, port })!.port).toBe(port)
})

// discovery::REQ-004/AC-01
test('without an accepted fingerprint there is no device', () => {
  for (const value of [null, undefined, 'x', 5, {}, { fingerprint: '' }, { fingerprint: 5 }, { fingerprint: 'x'.repeat(129) }]) {
    expect(readDeviceInfo(value)).toBeNull()
  }
})

// A cut string can keep the whole one it was cut from in memory
test('what was cut off is not held', () => {
  setFlagsFromString('--expose_gc')
  const gc = runInNewContext('gc') as () => void
  const used = (): number => {
    gc()
    return process.memoryUsage().heapUsed / 1024 ** 2
  }
  const before = used()
  const held = Array.from({ length: 50 }, (_, i) =>
    readDeviceInfo(JSON.parse(`{"alias":"${i}${'y'.repeat(1024 ** 2)}","fingerprint":"${FP}"}`))
  )
  expect(used() - before).toBeLessThan(10)
  expect(held).toHaveLength(50)
})

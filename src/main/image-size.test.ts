// electron-security::CON-007/AC-05 and electron-security::CON-007/AC-07: what a file says of its size is read from where the
// decoder reads it. What Chromium answers for such files is in e2e/picture-limits.spec.ts.
import { describe, expect, it } from 'vitest'
import { phoneMetadata } from './image-orientation.fixture'
import { storedPixels } from './image-size'

const SOI = [0xff, 0xd8]
const SCAN = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0, 0x56, 0xff, 0xd9]
const u16 = (n: number): number[] => [n >> 8, n & 0xff]
const frame = (width: number, height: number, marker = 0xc0): number[] => [0xff, marker, 0, 11, 8, ...u16(height), ...u16(width), 1, 1, 0x11, 0]
const app2 = (text: string): number[] => [0xff, 0xe2, ...u16(2 + text.length), ...Buffer.from(text, 'latin1')]
const jpeg = (...segments: number[][]): Buffer => Buffer.from([...SOI, ...segments.flat(), ...SCAN])
const own = (bytes: Buffer): number => storedPixels(bytes, 'jpeg').own

describe('storedPixels', () => {
  it('reads a PNG from its first chunk', () => {
    const png = Buffer.from([0x89, ...Buffer.from('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...Buffer.from('IHDR'), 0, 0, 0x4e, 0x20, 0, 0, 0x27, 0x10, 8, 2])
    expect(storedPixels(png, 'png')).toEqual({ own: 200_000_000, all: 200_000_000 })
    expect(storedPixels(png.subarray(0, 20), 'png').own).toBe(Infinity)
    expect(storedPixels(Buffer.alloc(40), 'png').own).toBe(Infinity)
  })

  it.each([
    ['baseline', 0xc0], ['extended', 0xc1], ['progressive', 0xc2], ['arithmetic', 0xc9]
  ])('reads a %s JPEG from its frame header, behind the metadata of a phone photo', (_name, marker) => {
    expect(storedPixels(jpeg(phoneMetadata(6), frame(4000, 3000, marker)), 'jpeg')).toEqual({ own: 12_000_000, all: 12_000_000 })
  })

  it('finds the frame header where libjpeg does', () => {
    const real = frame(4000, 3000)
    const small = frame(10, 10)
    // Between two segments other bytes, fill bytes and markers without a segment are passed over
    expect(own(jpeg([1, 2, 3], real, small))).toBe(12_000_000)
    expect(own(jpeg([0xff, 0xff, 0xff], real, small))).toBe(12_000_000)
    expect(own(jpeg([0xff, 0x00, 0xff, 0x01, 0xff, 0xd3], real, small))).toBe(12_000_000)
    // A segment that gives its length as less than the two bytes that hold it ends behind them
    expect(own(jpeg([0xff, 0xe5, 0, 0], real, small))).toBe(12_000_000)
    // One inside a segment is none, and tables and the arithmetic conditions share its range of markers
    expect(own(jpeg([0xff, 0xe5, ...u16(2 + small.length), ...small], real))).toBe(12_000_000)
    for (const table of [0xc4, 0xc8, 0xcc]) expect(own(jpeg([0xff, table, 0, 7, 9, 0, 1, 0, 1], real))).toBe(12_000_000)
  })

  it('takes a file without a size as too large, and is done with a made-up one at once', () => {
    expect(own(jpeg())).toBe(Infinity)
    expect(own(jpeg(frame(4000, 0)))).toBe(Infinity)
    expect(own(Buffer.from([...SOI, ...frame(4000, 3000).slice(0, 7)]))).toBe(Infinity)
    const at = performance.now()
    expect(own(Buffer.concat([Buffer.from(SOI), Buffer.alloc(20_000_000, 0xff)]))).toBe(Infinity)
    const starts = Buffer.concat([jpeg(app2('MPF\0'), frame(10, 10)), Buffer.alloc(20_000_000, Buffer.from(SOI))])
    expect(storedPixels(starts, 'jpeg')).toEqual({ own: 100, all: Infinity })
    expect(performance.now() - at).toBeLessThan(1_000)
  })

  it('counts the other pictures of a file for an HDR screen, and only of such a file', () => {
    const gainMap = jpeg(frame(8000, 6000))
    const photo = jpeg(app2('MPF\0'), frame(4000, 3000))
    expect(storedPixels(Buffer.concat([photo, gainMap]), 'jpeg')).toEqual({ own: 12_000_000, all: 60_000_000 })
    expect(storedPixels(Buffer.concat([jpeg(frame(4000, 3000)), gainMap]), 'jpeg').all).toBe(12_000_000)
    // One whose size is too far in to be looked for may be of any size
    const far = Buffer.concat([Buffer.from(SOI), Buffer.alloc(40_004, Buffer.from([0xff, 0xe5, 0, 2])), jpeg(frame(8000, 6000)).subarray(2)])
    expect(storedPixels(Buffer.concat([photo, far]), 'jpeg')).toEqual({ own: 12_000_000, all: Infinity })
  })

  it('takes nothing else behind a photo for a picture, such as the film of a motion photo', () => {
    const photo = Buffer.concat([jpeg(app2('MPF\0'), frame(4000, 3000)), jpeg(frame(1000, 750))])
    // What looks like the start of a JPEG without being one, and like a frame header that has not the length of one
    const film = [[0xff, 0xd8, 0x12], frame(60_000, 60_000), SOI, [0xff, 0xc0, 0x12, 0x34, 8, 0xea, 0x60, 0xea, 0x60, 3, 1, 0x22, 0], [0xff, 0xd9]]
    expect(storedPixels(Buffer.concat([photo, Buffer.from(film.flat())]), 'jpeg').all).toBe(12_750_000)
  })
})

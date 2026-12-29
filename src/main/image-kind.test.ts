import { describe, expect, it } from 'vitest'
import { imageKind } from './image-kind'

const bytes = (...parts: Array<string | number[]>): Uint8Array =>
  Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))))

describe('imageKind', () => {
  it.each([
    ['png', bytes([0x89], 'PNG\r\n\x1a\n')],
    ['jpeg', bytes([0xff, 0xd8, 0xff, 0xe1])],
    ['gif', bytes('GIF89a')],
    ['gif', bytes('GIF87a')],
    ['webp', bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 ')],
    ['bmp', bytes('BM', [0, 0])],
    ['heif', bytes([0, 0, 0, 24], 'ftypheic')],
    ['heif', bytes([0, 0, 0, 24], 'ftypmif1')]
  ])('reads %s from the first bytes, whatever the name says', (kind, content) => {
    expect(imageKind(content, 'picture.txt')).toBe(kind)
    expect(imageKind(content, 'picture.svg')).toBe(kind)
  })

  it('takes the name for SVG alone, which has no signature', () => {
    expect(imageKind(bytes('<svg xmlns='), '/a/drawing.SVG')).toBe('svg')
    expect(imageKind(bytes('<svg xmlns='), '/a/drawing.png')).toBeNull()
  })

  it('knows nothing else: another video or audio in the same container, text, a cut or an empty file', () => {
    expect(imageKind(bytes([0, 0, 0, 24], 'ftypisom'), 'movie.heic')).toBeNull()
    expect(imageKind(bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt '), 'sound.webp')).toBeNull()
    expect(imageKind(bytes('not an image'), 'broken.png')).toBeNull()
    expect(imageKind(bytes([0x89], 'P'), 'cut.png')).toBeNull()
    expect(imageKind(new Uint8Array(), 'empty.gif')).toBeNull()
  })
})

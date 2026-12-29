// How many pixels a PNG or a JPEG has, read from the file itself (electron-security::CON-007/AC-07).
//
// For these two Chromium's own answer, the natural size of an <img>, is not the number of pixels it will decode: an EXIF
// density that fits the EXIF size divides it (ExtractDensityCorrectedSize in Blink's image_decoder.cc, Chromium 134). And a
// JPEG can hold a second picture, the gain map for an HDR screen, which an <img> decodes too, without a word about its size.

export interface StoredPixels {
  /** Of the picture itself */
  own: number
  /** Together with every other picture in the file that an <img> may decode */
  all: number
}

/** Infinity stands for a header without a size, which no decoder reads either, and for one that is no ordinary header */
export function storedPixels(bytes: Buffer, kind: 'png' | 'jpeg'): StoredPixels {
  if (kind === 'png') {
    // The first chunk is always IHDR, which begins with the two sides
    const own = bytes.length < 24 ? Infinity : bytes.readUInt32BE(16) * bytes.readUInt32BE(20) || Infinity
    return { own, all: own }
  }
  const own = jpegPixels(bytes, 0)
  // Chromium looks for a gain map only in a file with a Multi-Picture segment
  if (!bytes.includes('MPF\0')) return { own, all: own }
  let all = own
  let pictures = 1
  for (let at = bytes.indexOf(START, 2); at !== -1; at = bytes.indexOf(START, at + 2)) {
    if (++pictures > MOST_PICTURES) return { own, all: Infinity }
    const pixels = jpegPixels(bytes, at)
    if (pixels !== Infinity) all += pixels
  }
  return { own, all }
}

/** Every JPEG begins with these bytes, and they cannot occur in its compressed data */
const START = Buffer.from([0xff, 0xd8])
/** A camera's file has its picture, a few previews of it and the gain map */
const MOST_PICTURES = 16
/** Of a file of 128 MB each byte could be a marker, and all of them would be read here, in Transfer's own process */
const MOST_MARKERS = 10_000

/** The size in the first frame header (SOF) of the JPEG that begins at `start`; markers are found the way libjpeg finds them */
function jpegPixels(bytes: Buffer, start: number): number {
  let p = start + 2
  for (let i = 0; i < MOST_MARKERS; i++) {
    p = bytes.indexOf(0xff, p) // libjpeg passes over anything else between two segments
    if (p === -1 || p + 9 > bytes.length) return Infinity
    const marker = bytes[++p]!
    if (marker === 0xff) continue // a fill byte
    p++
    if (marker === 0 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue // has no segment
    if (marker >= 0xd8 && marker <= 0xda) return Infinity // a start, an end or the picture's data before any frame header
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) return bytes.readUInt16BE(p + 3) * bytes.readUInt16BE(p + 5) || Infinity
    p += Math.max(2, bytes.readUInt16BE(p))
  }
  return Infinity
}

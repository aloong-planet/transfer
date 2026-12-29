// EXIF orientation for images copied from the chat and for their thumbnails (transfer-chat::US-001/AC-05,
// transfer-chat::REQ-001), a HEIC's as heif.ts hands it on (transfer-chat::REQ-019/AC-06).
//
// Electron's nativeImage decodes JPEG pixels as stored and ignores the EXIF orientation tag, while the
// renderer's <img> (the full-size view) applies it — measured 2026-10-22 on Electron 35: a 200x100 JPEG
// tagged 6 decodes as 200x100 but displays as 100x200. So the main process reads the tag itself and
// turns the decoded bitmap. The thumbnail of a JPEG is drawn by a page (picture-page.ts), which turns it as <img> does.
// No Electron import, so the functions are unit-tested directly.

import { THUMB } from './decode-queue'

/** EXIF orientation (tag 0x0112): 1 is "as stored"; 2–8 mirror and/or rotate, see orientBitmap */
export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8

/**
 * The orientation recorded in a JPEG's Exif APP1 segment, or 1 for anything else: no Exif, no tag,
 * a value outside 1–8, malformed or truncated data, or bytes that are not a JPEG. Never throws.
 * Only Exif is read — an orientation stated only in XMP is ignored (spec boundary group I).
 */
export function readJpegOrientation(bytes: Uint8Array): Orientation {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1
  let p = 2
  while (p + 4 <= bytes.length) {
    if (bytes[p] !== 0xff) return 1
    const marker = bytes[p + 1]
    if (marker === 0xff) {
      p++ // fill byte before a marker
      continue
    }
    // Metadata segments all come before the image data: stop at start of scan or end of image
    if (marker === 0xda || marker === 0xd9) return 1
    const len = (bytes[p + 2] << 8) | bytes[p + 3]
    if (len < 2) return 1
    const start = p + 4
    const end = Math.min(p + 2 + len, bytes.length)
    if (marker === 0xe1 && isExifHeader(bytes, start, end)) return readTiffOrientation(bytes, start + 6, end)
    p += 2 + len
  }
  return 1
}

/**
 * The orientation in a PNG's `eXIf` chunk, or 1. Read only from the PNGs that heif.ts gets from the system, which leaves a
 * picture's turn to this tag; a PNG in the chat is shown as stored (spec boundary group I).
 */
export function readPngOrientation(bytes: Uint8Array): Orientation {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return 1
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let p = 8; p + 8 <= bytes.length; ) {
    const length = view.getUint32(p)
    const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8))
    if (type === 'IDAT') return 1 // sips writes the tag before the picture data
    if (type === 'eXIf') return readTiffOrientation(bytes, p + 8, Math.min(p + 8 + length, bytes.length))
    p += 12 + length
  }
  return 1
}

function isExifHeader(b: Uint8Array, start: number, end: number): boolean {
  if (end - start < 6) return false
  // "Exif\0\0"
  return (
    b[start] === 0x45 && b[start + 1] === 0x78 && b[start + 2] === 0x69 && b[start + 3] === 0x66 &&
    b[start + 4] === 0 && b[start + 5] === 0
  )
}

/** Rows of a bitmap that are read at a time */
const STRIP = 256

/**
 * The bitmap as it should be displayed for the given orientation. `read` gives whole rows of the stored one, `count` from
 * row `top` on: a picture of a phone takes hundreds of megabytes, so it is turned without a copy of it beside the result.
 * Both are 4 bytes per pixel, rows top to bottom (nativeImage's toBitmap layout; the channel order does not matter, pixels
 * move whole). Orientations 5–8 swap width and height.
 *
 *   1 as stored          2 mirrored left-right    3 rotated 180°          4 mirrored top-bottom
 *   5 transposed         6 rotated 90° clockwise  7 transversed           8 rotated 90° counter-clockwise
 */
export function orientBitmap(
  read: (top: number, count: number) => Uint8Array,
  width: number,
  height: number,
  orientation: Orientation
): { data: Buffer; width: number; height: number } {
  const [right, bottom] = [width - 1, height - 1]
  // Where the stored pixel (0, 0) goes in the result, and how far one step to the right and one down move it
  const places: Record<Orientation, [start: number, across: number, down: number]> = {
    1: [0, 1, width],
    2: [right, -1, width],
    3: [bottom * width + right, -1, -width],
    4: [bottom * width, 1, -width],
    5: [0, height, 1],
    6: [bottom, height, -1],
    7: [right * height + bottom, -height, -1],
    8: [right * height, -height, 1]
  }
  const [start, across, down] = places[orientation]
  const data = Buffer.from(new ArrayBuffer(width * height * 4))
  const out = new Uint32Array(data.buffer)
  for (let top = 0; top < height; top += STRIP) {
    const count = Math.min(STRIP, height - top)
    const strip = read(top, count)
    const pixels = new Uint32Array(strip.buffer, strip.byteOffset, width * count)
    for (let x = 0; x < width; x++) {
      let to = start + x * across + top * down
      for (let from = x; from < pixels.length; from += width, to += down) out[to] = pixels[from]!
    }
  }
  return orientation >= 5 ? { data, width: height, height: width } : { data, width, height }
}

/**
 * The size to scale a stored image to, so that it has the size of a thumbnail once turned upright. Orientations 5–8 turn it
 * a quarter, so its stored height becomes the displayed width.
 */
export function thumbnailFit(orientation: Orientation, stored: { width: number; height: number }): { width: number; height: number } {
  const [across, down] = orientation >= 5 ? [stored.height, stored.width] : [stored.width, stored.height]
  const scale = Math.min(THUMB.width / across, THUMB.height / down)
  const side = (length: number): number => Math.max(1, Math.round(length * scale))
  return { width: side(stored.width), height: side(stored.height) }
}

/** Orientation from the TIFF block that starts at `tiff` and must end before `end` */
function readTiffOrientation(b: Uint8Array, tiff: number, end: number): Orientation {
  if (end - tiff < 8) return 1
  let little: boolean
  if (b[tiff] === 0x49 && b[tiff + 1] === 0x49) little = true // "II"
  else if (b[tiff] === 0x4d && b[tiff + 1] === 0x4d) little = false // "MM"
  else return 1
  const u16 = (o: number): number => (little ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1])
  const u32 = (o: number): number =>
    little
      ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
      : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0
  if (u16(tiff + 2) !== 42) return 1
  const ifd = tiff + u32(tiff + 4)
  if (ifd + 2 > end) return 1
  const count = u16(ifd)
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12
    if (e + 12 > end) return 1
    if (u16(e) !== 0x0112) continue
    // SHORT, at least one value: the number sits in the first two bytes of the value field
    if (u16(e + 2) !== 3 || u32(e + 4) < 1) return 1
    const v = u16(e + 8)
    return v >= 1 && v <= 8 ? (v as Orientation) : 1
  }
  return 1
}

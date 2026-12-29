// What a picture is, read from its first bytes and not from its name, which another device chose. Only the kinds named
// here are ever handed to a decoder (transfer-chat::REQ-019). SVG alone goes by the name: it is text, with no signature.

export type ImageKind = 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'svg' | 'heif'

export const IMAGE_MIME: Record<ImageKind, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  heif: 'image/heif'
}

/** The major brands of a HEIF file that holds HEVC pictures: HEIC itself, and the generic brand some Android phones write */
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'])

export function imageKind(bytes: Uint8Array, fileName: string): ImageKind | null {
  const ascii = (from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to))
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (ascii(0, 4) === 'GIF8') return 'gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  if (ascii(4, 8) === 'ftyp' && HEIF_BRANDS.has(ascii(8, 12))) return 'heif'
  if (ascii(0, 2) === 'BM') return 'bmp'
  if (/\.svg$/i.test(fileName)) return 'svg'
  return null
}

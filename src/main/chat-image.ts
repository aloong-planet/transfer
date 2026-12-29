// The pictures of the chat as the window and the clipboard get them (transfer-chat::REQ-019): PNG and JPEG are decoded by
// nativeImage, HEIC by macOS (heif.ts), the other kinds in a page of their own (picture-page.ts).
//
// Every path that shows or copies one turns the decoded bitmap by its EXIF orientation, which nativeImage ignores
// (image-orientation.ts, docs/postmortems/exif-orientation-ignored.md). What the page draws is drawn as the full-size view
// shows it: Chromium turns no WebP by its EXIF data (Electron 35), and the other kinds it draws carry none.
import { nativeImage, type NativeImage } from 'electron'
import { readFile } from 'node:fs/promises'
import { convertHeif } from './heif'
import { IMAGE_MIME, imageKind } from './image-kind'
import { orientBitmap, readJpegOrientation, readPngOrientation, thumbnailFit, type Orientation } from './image-orientation'
import { drawInPage } from './picture-page'

/** Clear enough on a dense screen, and still a small file */
const THUMB_WIDTH = 180
/** The longer side a HEIC is scaled to before it is fitted to THUMB_WIDTH: enough for a picture six times as high as wide */
const HEIF_THUMB_SIDE = 1080

/** The picture 180 px wide as a PNG data URL, an animation as its first frame; null when it cannot be read or decoded */
export async function thumbnailDataUrl(path: string): Promise<string | null> {
  return (await decodeUpright(path, THUMB_WIDTH))?.toDataURL() ?? null
}

/** The picture at full size, decoded and upright; null when it cannot be read or decoded */
export function fullSizeImage(path: string): Promise<NativeImage | null> {
  return decodeUpright(path)
}

/**
 * The picture for the full-size view, as a data URL. An animation goes as it is, so that it plays. An SVG goes as the
 * picture drawn from it: the file itself never reaches the window (electron-security::CON-007).
 */
export async function fullSizeDataUrl(path: string): Promise<string | null> {
  const bytes = await readFile(path).catch(() => null)
  const kind = bytes && imageKind(bytes, path)
  if (!bytes || !kind) return null
  if (kind === 'svg') return dataUrl('image/png', await drawInPage(bytes, kind))
  if (kind === 'heif') {
    const converted = await convertHeif(path)
    return converted && dataUrl(converted.mime, converted.bytes)
  }
  return dataUrl(IMAGE_MIME[kind], bytes)
}

function dataUrl(mime: string, bytes: Buffer | null): string | null {
  return bytes && `data:${mime};base64,${bytes.toString('base64')}`
}

async function decodeUpright(path: string, fitWidth?: number): Promise<NativeImage | null> {
  const bytes = await readFile(path).catch(() => null)
  const kind = bytes && imageKind(bytes, path)
  if (!bytes || !kind) return null
  switch (kind) {
    case 'png':
    case 'jpeg':
      return upright(bytes, readJpegOrientation(bytes), fitWidth)
    case 'heif': {
      const converted = await convertHeif(path, { maxSide: fitWidth && HEIF_THUMB_SIDE })
      if (!converted) return null
      const read = converted.mime === 'image/png' ? readPngOrientation : readJpegOrientation
      return upright(converted.bytes, read(converted.bytes), fitWidth)
    }
    default: {
      const png = await drawInPage(bytes, kind, fitWidth)
      return png && upright(png, 1)
    }
  }
}

/** Decodes a PNG or a JPEG. With `fitWidth` it is scaled to that width, before it is turned, which keeps turning cheap */
function upright(bytes: Buffer, orientation: Orientation, fitWidth?: number): NativeImage | null {
  let img = nativeImage.createFromBuffer(bytes)
  if (img.isEmpty()) return null
  if (fitWidth) img = img.resize(thumbnailFit(orientation, fitWidth))
  if (orientation === 1) return img
  const { width, height } = img.getSize()
  const out = orientBitmap(img.toBitmap(), width, height, orientation)
  return nativeImage.createFromBitmap(out.data, { width: out.width, height: out.height })
}

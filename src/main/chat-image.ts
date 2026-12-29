// The pictures of the chat as the window and the clipboard get them (transfer-chat::REQ-019): PNG and JPEG are decoded by
// nativeImage, HEIC by macOS (heif.ts), the other kinds in a page of their own (picture-page.ts).
//
// A JPEG, and the PNG or JPEG that heif.ts makes of a HEIC, is turned here by the EXIF orientation in it, which nativeImage
// ignores (image-orientation.ts, docs/postmortems/exif-orientation-ignored.md); a picture that is itself a PNG stays as
// stored. The full-size view gets a JPEG as it is and a HEIC as heif.ts made it, each with its tag, and turns it itself.
// What the page draws is drawn as the full-size view shows it: Chromium turns no WebP by its EXIF data (Electron 35), and
// the other kinds it draws carry none.
import { nativeImage, type NativeImage } from 'electron'
import { open, readFile } from 'node:fs/promises'
import type { PictureSize } from './decode-queue'
import { convertHeif } from './heif'
import { IMAGE_MIME, imageKind, type ImageKind } from './image-kind'
import { orientBitmap, readJpegOrientation, readPngOrientation, thumbnailFit, type Orientation } from './image-orientation'
import { drawInPage } from './picture-page'

/** The picture's thumbnail as a PNG data URL, an animation as its first frame; null when it cannot be read or decoded */
export async function thumbnailDataUrl(path: string): Promise<string | null> {
  return (await decodeUpright(path, 'thumbnail'))?.toDataURL() ?? null
}

/** The picture at full size, decoded and upright; null when it cannot be read or decoded */
export function fullSizeImage(path: string): Promise<NativeImage | null> {
  return decodeUpright(path, 'full')
}

/**
 * The picture for the full-size view, as a data URL. An animation goes as it is, so that it plays. An SVG goes as the
 * picture drawn from it: the file itself never reaches the window (electron-security::CON-007).
 */
export async function fullSizeDataUrl(path: string): Promise<string | null> {
  const kind = await kindOf(path)
  if (!kind) return null
  if (kind === 'svg') return dataUrl('image/png', await drawInPage(path, kind, 'full'))
  if (kind === 'heif') {
    const converted = await convertHeif(path, 'full')
    return converted && dataUrl(converted.mime, converted.bytes)
  }
  return dataUrl(IMAGE_MIME[kind], await readFile(path).catch(() => null))
}

function dataUrl(mime: string, bytes: Buffer | null): string | null {
  return bytes && `data:${mime};base64,${bytes.toString('base64')}`
}

/** Reads no more than it needs: a chat asks for all of its pictures at once, and most of them wait for their turn */
async function kindOf(path: string): Promise<ImageKind | null> {
  const file = await open(path).catch(() => null)
  if (!file) return null
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(12), 0, 12, 0)
    return imageKind(buffer.subarray(0, bytesRead), path)
  } catch {
    return null
  } finally {
    await file.close()
  }
}

async function decodeUpright(path: string, size: PictureSize): Promise<NativeImage | null> {
  const kind = await kindOf(path)
  switch (kind) {
    case null:
      return null
    case 'png':
    case 'jpeg': {
      const bytes = await readFile(path).catch(() => null)
      return bytes && upright(bytes, readJpegOrientation(bytes), size)
    }
    case 'heif': {
      const converted = await convertHeif(path, size)
      if (!converted) return null
      const read = converted.mime === 'image/png' ? readPngOrientation : readJpegOrientation
      return upright(converted.bytes, read(converted.bytes), size)
    }
    default: {
      const png = await drawInPage(path, kind, size)
      return png && upright(png, 1, 'full') // drawn at the size asked for
    }
  }
}

/** Decodes a PNG or a JPEG. A thumbnail is scaled before it is turned, which keeps turning cheap */
function upright(bytes: Buffer, orientation: Orientation, size: PictureSize): NativeImage | null {
  let img = nativeImage.createFromBuffer(bytes)
  if (img.isEmpty()) return null
  if (size === 'thumbnail') img = img.resize(thumbnailFit(orientation, img.getSize()))
  if (orientation === 1) return img
  const { width, height } = img.getSize()
  const out = orientBitmap(img.toBitmap(), width, height, orientation)
  return nativeImage.createFromBitmap(out.data, { width: out.width, height: out.height })
}

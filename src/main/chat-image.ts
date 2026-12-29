// The pictures of the chat as the window and the clipboard get them (transfer-chat::REQ-019), decoded one at a time
// (decode-queue.ts). A chat shows them without being asked, so for that Transfer's own process decodes no file of another
// device: a page of its own draws them (picture-page.ts), and macOS converts a HEIC (heif.ts). A PNG or a JPEG that the user
// copies is decoded here, by nativeImage: that takes half the time, and its thumbnail has told how large it is.
//
// The page turns a JPEG by its EXIF orientation, as the full-size view does. nativeImage does not, so what it decodes is
// turned here (image-orientation.ts, docs/postmortems/exif-orientation-ignored.md): a JPEG, and the PNG or JPEG that
// heif.ts makes of a HEIC. A picture that is itself a PNG stays as stored.
import { clipboard, nativeImage, type NativeImage, type Size } from 'electron'
import { readFile } from 'node:fs/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { FullSizeImage } from '@shared/ipc'
import { COPY_PIXELS, decodeQueue, fileKey, VIEW_PIXELS } from './decode-queue'
import { convertHeif, type ConvertedPicture } from './heif'
import { IMAGE_MIME, imageKind, type ImageKind } from './image-kind'
import { orientBitmap, readJpegOrientation, readPngOrientation, thumbnailFit, type Orientation } from './image-orientation'
import { drawInPage } from './picture-page'

const inTurn = decodeQueue()

/** How many pixels each picture has, by its file: learnt when its thumbnail was made */
const pixelsOf = new Map<string, number>()

/** The picture's thumbnail as a PNG data URL, an animation as its first frame; null when it cannot be read or decoded */
export function thumbnailDataUrl(path: string): Promise<string | null> {
  return inTurn(path, 'thumbnail', async (end) => {
    const file = await readPicture(path)
    if (!file) return null
    if (file.kind === 'heif') {
      const converted = await convertHeif(path, 'thumbnail', end)
      return converted && (upright(converted.bytes, tagOf(converted), 'thumbnail')?.toDataURL() ?? null)
    }
    const drawn = await drawInPage(file, 'thumbnail', end)
    if (drawn && file.kind !== 'svg') pixelsOf.set(file.key, drawn.pixels)
    return drawn && dataUrl(drawn)
  })
}

/**
 * The picture for the full-size view; null when it cannot be read or decoded. It is the file itself, so that an animation
 * plays, or a smaller picture when that is too large for the window. Of an SVG it is the picture drawn from it, never the
 * file itself (electron-security::CON-007).
 */
export async function fullSizePicture(path: string): Promise<FullSizeImage | null> {
  const key = await fileKey(path).catch(() => null)
  if (key && (pixelsOf.get(key) ?? Infinity) <= VIEW_PIXELS) return forWindow(await readPicture(path))
  return inTurn(path, 'view', async (end) => {
    const file = await readPicture(path)
    if (file?.kind === 'heif') return forWindow(await convertHeif(path, 'view', end))
    return forWindow(file && (await drawInPage(file, 'view', end)))
  })
}

const forWindow = (picture: FullSizeImage | null): FullSizeImage | null =>
  picture && { mime: picture.mime, bytes: picture.bytes }

/** Puts the picture on the clipboard, upright. One that cannot be read or decoded leaves the clipboard as it was */
export async function copyPicture(path: string): Promise<void> {
  await inTurn(path, 'full', async (end) => {
    const written = await copy(path, end)
    if (written) freeDecoded(written)
    return null
  })
}

/** Gives the size of the picture that was decoded here for it */
async function copy(path: string, end: number): Promise<Size | null> {
  const file = await readPicture(path)
  if (!file) return null
  if (file.kind === 'heif') {
    const converted = await convertHeif(path, 'full', end)
    return converted && write(upright(converted.bytes, tagOf(converted), 'full'))
  }
  if ((file.kind === 'png' || file.kind === 'jpeg') && (pixelsOf.get(file.key) ?? Infinity) <= COPY_PIXELS) {
    return write(upright(file.bytes, readJpegOrientation(file.bytes), 'full'))
  }
  const drawn = await drawInPage(file, 'full', end)
  if (!drawn) return null
  if (process.platform !== 'darwin') return write(nativeImage.createFromBuffer(drawn.bytes))
  clipboard.writeBuffer('public.png', drawn.bytes) // writeImage would make a PNG of the picture there, and this is one
  return null
}

function write(image: NativeImage | null): Size | null {
  if (!image) return null
  const size = image.getSize()
  freeDecoded(size) // what it was turned from
  clipboard.writeImage(image)
  return size
}

interface PictureFile {
  key: string
  kind: ImageKind
  mime: string
  bytes: Buffer<ArrayBuffer>
}

/** The file with what kind of picture it is; null when it is none that is shown, or cannot be read */
async function readPicture(path: string): Promise<PictureFile | null> {
  try {
    const key = await fileKey(path)
    if (!key) return null
    const bytes = await readFile(path)
    const kind = imageKind(bytes, path)
    return kind && { key, kind, mime: IMAGE_MIME[kind], bytes }
  } catch {
    return null
  }
}

function dataUrl({ mime, bytes }: { mime: string; bytes: Buffer }): string {
  return `data:${mime};base64,${bytes.toString('base64')}`
}

const tagOf = ({ mime, bytes }: ConvertedPicture): Orientation =>
  mime === 'image/png' ? readPngOrientation(bytes) : readJpegOrientation(bytes)

/** Decodes a PNG or a JPEG and turns it by the given orientation; null when it cannot be decoded */
function upright(bytes: Buffer, orientation: Orientation, size: 'thumbnail' | 'full'): NativeImage | null {
  if (orientation === 1) return decodeStored(bytes, orientation, size)
  const turned = turn(bytes, orientation, size)
  if (!turned) return null
  freeDecoded(turned)
  return nativeImage.createFromBitmap(turned.data, turned)
}

/** A function of its own, so that nothing holds the stored picture once it is turned */
function turn(bytes: Buffer, orientation: Orientation, size: 'thumbnail' | 'full'): ReturnType<typeof orientBitmap> | null {
  const image = decodeStored(bytes, orientation, size)
  if (!image) return null
  const { width, height } = image.getSize()
  let left = 0
  const read = (top: number, count: number): Buffer => {
    // The rows read before are garbage by now. V8 may keep all of them till the end, which is the picture once more
    if (left > GARBAGE_PIXELS) {
      freeDecoded({ width, height })
      left = 0
    }
    left += width * count
    return image.crop({ x: 0, y: top, width, height: count }).toBitmap()
  }
  return orientBitmap(read, width, height, orientation)
}

/** A thumbnail is scaled before it is turned, which keeps turning cheap */
function decodeStored(bytes: Buffer, orientation: Orientation, size: 'thumbnail' | 'full'): NativeImage | null {
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return null
  return size === 'thumbnail' ? image.resize(thumbnailFit(orientation, image.getSize())) : image
}

/** A picture of fewer pixels takes less than 64 MB, and can wait until V8 collects its garbage */
const LARGE_PIXELS = 16_000_000
/** What may be left of a large one while it is turned: 32 MB */
const GARBAGE_PIXELS = 8_000_000
let collectGarbage: (() => void) | undefined

/**
 * Frees a large picture of this size that nothing refers to any more, now: one of 48 megapixels takes 0.2 GB, copying one
 * that has to be turned makes four of it, and V8 frees them some time later. It can be asked by this flag only, which is
 * set for this process alone and when it is first needed.
 */
function freeDecoded({ width, height }: Size): void {
  if (width * height < LARGE_PIXELS) return
  if (!collectGarbage) {
    setFlagsFromString('--expose-gc')
    collectGarbage = runInNewContext('gc') as () => void
  }
  collectGarbage()
}

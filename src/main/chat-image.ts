// The pictures of the chat as the window and the clipboard get them (transfer-chat::REQ-019), decoded one at a time
// (decode-queue.ts). A chat shows them without being asked, so for that Transfer's own process decodes no file of another
// device: a page of its own draws them (picture-page.ts), and macOS converts a HEIC (heif.ts). A PNG or a JPEG that the user
// copies is decoded here, by nativeImage: that takes half the time, and its thumbnail has told how large it is.
//
// The page turns a JPEG by its EXIF orientation, as the full-size view does. nativeImage does not, so what it decodes is
// turned here (image-orientation.ts, docs/postmortems/exif-orientation-ignored.md): a JPEG, and the PNG or JPEG that
// heif.ts makes of a HEIC. A picture that is itself a PNG stays as stored.
import { clipboard, nativeImage, type NativeImage, type Size } from 'electron'
import { open, readFile } from 'node:fs/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { FullSizeImage } from '@shared/ipc'
import { COPY_PIXELS, decodeQueue, FILE_COPIES, fileKey, VIEW_PIXELS } from './decode-queue'
import { convertHeif, type ConvertedPicture } from './heif'
import { IMAGE_MIME, imageKind, type ImageKind } from './image-kind'
import { storedPixels, type StoredPixels } from './image-size'
import { orientBitmap, readJpegOrientation, readPngOrientation, thumbnailFit, type Orientation } from './image-orientation'
import { drawInPage } from './picture-page'

const inTurn = decodeQueue()

/** How many pixels each picture has, by its file: learnt when its thumbnail was made */
const pixelsOf = new Map<string, StoredPixels>()

/** The picture's thumbnail as a PNG data URL, an animation as its first frame; null when it cannot be read or decoded */
export function thumbnailDataUrl(path: string): Promise<string | null> {
  return inTurn(path, 'thumbnail', async (end) => {
    collect()
    const file = await readPicture(path)
    if (!file) return null
    if (file.kind === 'heif') {
      const converted = await convertHeif(path, 'thumbnail', end)
      return converted && (upright(converted.bytes, tagOf(converted), 'thumbnail')?.toDataURL() ?? null)
    }
    const drawn = await drawInPage(file, 'thumbnail', end)
    if (drawn && file.kind !== 'svg') pixelsOf.set(file.key, { own: drawn.pixels, all: file.pixels?.all ?? drawn.pixels })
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
  if (key && (pixelsOf.get(key)?.all ?? Infinity) <= VIEW_PIXELS) {
    const file = await readPicture(path)
    return file?.kind === 'heif' ? null : forWindow(file)
  }
  return inTurn(path, 'view', async (end) => {
    collect()
    const file = await readPicture(path)
    if (file?.kind !== 'heif') return forWindow(file && (await drawInPage(file, 'view', end)))
    const converted = await convertHeif(path, 'view', end)
    if (converted?.mime !== 'image/jpeg') return forWindow(converted)
    const pixels = storedPixels(converted.bytes, 'jpeg')
    return forWindow(pixels.all <= VIEW_PIXELS ? converted : await drawInPage({ ...converted, pixels }, 'view', end))
  })
}

const forWindow = (picture: FullSizeImage | null): FullSizeImage | null =>
  picture && { mime: picture.mime, bytes: picture.bytes }

/** Puts the picture on the clipboard, upright. One that cannot be read or decoded leaves the clipboard as it was */
export async function copyPicture(path: string): Promise<void> {
  await inTurn(path, 'full', async (end) => {
    collect()
    await copy(path, end)
    collect()
    return null
  })
}

async function copy(path: string, end: number): Promise<void> {
  const image = await decodeToCopy(path, end)
  if (!image) return
  collect() // the file, and what the picture was turned from
  clipboard.writeImage(image)
  leaves(sizeInMemory(image.getSize()))
}

/** The picture to put on the clipboard; null when there is none, or when it is there already */
async function decodeToCopy(path: string, end: number): Promise<NativeImage | null> {
  const file = await readPicture(path)
  if (!file) return null
  if (file.kind === 'heif') {
    const converted = await convertHeif(path, 'full', end)
    return converted && upright(converted.bytes, tagOf(converted), 'full')
  }
  if ((file.kind === 'png' || file.kind === 'jpeg') && (pixelsOf.get(file.key)?.own ?? Infinity) <= COPY_PIXELS) {
    const image = upright(file.bytes, readJpegOrientation(file.bytes), 'full')
    if (image) return image // there may be none of a file that is cut short, of which the page draws what is there
  }
  const drawn = await drawInPage(file, 'full', end)
  if (!drawn) return null
  leaves(drawn.bytes.length)
  if (process.platform !== 'darwin') return nativeImage.createFromBuffer(drawn.bytes)
  clipboard.writeBuffer('public.png', drawn.bytes) // writeImage would make a PNG of the picture there, and this is one
  return null
}

interface PictureFile {
  key: string
  kind: Exclude<ImageKind, 'heif'>
  mime: string
  bytes: Buffer<ArrayBuffer>
  pixels?: StoredPixels
}

/** The file with what kind of picture it is; null when it is none that is shown, or cannot be read. A HEIC is left to macOS */
async function readPicture(path: string): Promise<PictureFile | { kind: 'heif' } | null> {
  try {
    const key = await fileKey(path)
    if (!key) return null
    if (imageKind(await readStart(path), path) === 'heif') return { kind: 'heif' }
    const bytes = await readFile(path)
    leaves(FILE_COPIES * bytes.length)
    const kind = imageKind(bytes, path)
    if (!kind || kind === 'heif') return null
    const pixels = kind === 'png' || kind === 'jpeg' ? storedPixels(bytes, kind) : undefined
    return { key, kind, mime: IMAGE_MIME[kind], bytes, pixels }
  } catch {
    return null
  }
}

/** As much of the file as tells what kind it is */
async function readStart(path: string): Promise<Buffer> {
  const file = await open(path)
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(16), 0, 16, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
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
  leaves(turned.data.length) // the stored one
  collect()
  leaves(turned.data.length)
  return nativeImage.createFromBitmap(turned.data, turned)
}

/** A function of its own, so that nothing holds the stored picture once it is turned */
function turn(bytes: Buffer, orientation: Orientation, size: 'thumbnail' | 'full'): ReturnType<typeof orientBitmap> | null {
  const image = decodeStored(bytes, orientation, size)
  if (!image) return null
  const { width, height } = image.getSize()
  const read = (top: number, count: number): Buffer => {
    const rows = image.crop({ x: 0, y: top, width, height: count }).toBitmap()
    leaves(rows.length)
    return rows
  }
  return orientBitmap(read, width, height, orientation)
}

/** A thumbnail is scaled before it is turned, which keeps turning cheap */
function decodeStored(bytes: Buffer, orientation: Orientation, size: 'thumbnail' | 'full'): NativeImage | null {
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) return null
  if (size === 'full') return image
  leaves(sizeInMemory(image.getSize()))
  return image.resize(thumbnailFit(orientation, image.getSize()))
}

const sizeInMemory = ({ width, height }: Size): number => width * height * 4

let garbage = 0
let collectGarbage: (() => void) | undefined

/** Counts what nothing needs any more, or not after this picture */
function leaves(bytes: number): void {
  garbage += bytes
}

/**
 * Frees what pictures have left behind, once that is 64 MB, and nothing refers to any more: V8 would do it some time later,
 * and a photo of 48 megapixels that has to be turned leaves 0.8 GB. V8 can be asked by this flag only, which is set for this
 * process alone and when it is first needed. The caller holds nothing of it: what a function that still runs has in a
 * variable is not freed.
 */
function collect(): void {
  if (garbage < 64 * 1024 ** 2) return
  garbage = 0
  if (!collectGarbage) {
    setFlagsFromString('--expose-gc')
    collectGarbage = runInNewContext('gc') as () => void
  }
  collectGarbage()
}

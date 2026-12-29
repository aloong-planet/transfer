// The pictures of a conversation, decoded by Chromium in a page of their own (electron-security::CON-007).
//
// The files are another device's, and a chat decodes them as soon as it is opened: an SVG of a few kilobytes keeps a page
// busy for good, and any format can hold a picture that takes all of the computer's memory. So they are drawn in a page
// that shows nothing and holds nothing: no window, no preload, a session of its own that grants no permission, and a policy
// that loads the picture and nothing else. It has a process of its own, which is ended when a picture takes too much time
// or memory.
//
// Everything a picture costs has to be spent in that process. A canvas is drawn by the GPU process by default, which every
// window shares: work queued there goes on after the page has been ended, and no window can paint meanwhile.
// `willReadFrequently` keeps the canvas in the page.
import { app, session, WebContentsView, type Session, type WebContents } from 'electron'
import { readFileSync } from 'node:fs'
import { COPY_PIXELS, DecoderStopped, FILE_COPIES, KEPT_BYTES, MAX_PIXELS, MEMORY_BYTES, THUMB, VIEW_PIXELS, WATCH_MS, type PictureSize } from './decode-queue'
import type { StoredPixels } from './image-size'

interface PictureFile {
  bytes: Buffer<ArrayBuffer>
  mime: string
  /** Of a PNG and a JPEG, for which Chromium's answer is not to be relied on */
  pixels?: StoredPixels
}

const PAGE = 'app://picture/'
const PICTURE = `${PAGE}file`
/** The most pixels a picture is drawn with */
const MOST_PIXELS: Record<PictureSize, number> = {
  thumbnail: THUMB.width * THUMB.height,
  view: VIEW_PIXELS,
  full: COPY_PIXELS
}
/** How long the page is kept for the next picture */
const IDLE_MS = 30_000
/** The longest side a canvas can have */
const CANVAS_SIDE = 65_535
/** The longest side an SVG is drawn at: it may name any size, and has no pixels to lose */
const SVG_SIDE = 8192

/**
 * Draws the picture and gives it encoded, and how many pixels it has itself; null when it is none. It is scaled to fit the
 * given size and number of pixels, a thumbnail also up. An animation is drawn as the still picture its format names, its
 * first frame. A canvas over Chromium's limits throws.
 *
 * What a picture costs is known before its pixels are decoded: given as `stored`, or from the size the image element has
 * read by then. It is drawn from a bitmap, which can be closed: Chromium keeps what it decoded for an element, picture after
 * picture. A bitmap made from the file is turned by a JPEG's EXIF orientation and not by a PNG's or a WebP's (Electron 35).
 * Of a file that is cut short no bitmap can be made, and the element is drawn, at the size that is stored: it has what is
 * there, or nothing.
 *
 * `toBlob` waits until the page has nothing else to do, which in a page nobody sees may not be noticed, and then starts after
 * a second all the same. A data URL is made at once, but takes more memory: 0.25 GB more for a copy of the largest pictures,
 * which then goes over the limit. Such a copy takes seconds as it is.
 *
 * An SVG that holds HTML, as diagrams do for their labels, may be read back from a canvas only when it was loaded from a
 * data URL. One whose root element names no size, which is what tools write for a web page, is 300 by 150 pixels at most
 * to Chromium, too few to read a diagram: it gets the size of its `viewBox` when that is larger.
 */
const DRAW = `async ({ url, isSvg, type, stored, maxPixels, fileUpTo, maxWidth, maxHeight, maxDrawn, atOnceUpTo, enlarge }) => {
  try {
    const file = await (await fetch(url)).blob()
    const root = isSvg && new DOMParser().parseFromString(await file.text(), 'image/svg+xml').documentElement
    const image = new Image()
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = reject
      if (!isSvg) return (image.src = URL.createObjectURL(file))
      const reader = new FileReader()
      reader.onload = () => (image.src = reader.result)
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
    if (!isSvg) URL.revokeObjectURL(image.src)
    let { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height) return null
    let pixels = stored ?? width * height
    if (!isSvg && pixels > maxPixels) return null
    if (!isSvg && pixels <= fileUpTo) return { pixels }
    const box = root && root.viewBox?.baseVal
    // A width or height that is missing reads as 100 %
    const namesNone = (length) => length.baseVal.unitType === SVGLength.SVG_LENGTHTYPE_PERCENTAGE
    if (box?.width * box?.height > width * height && namesNone(root.width) && namesNone(root.height)) {
      width = box.width
      height = box.height
    }
    const bitmap = isSvg ? null : await createImageBitmap(file).catch(() => null)
    const isCut = !isSvg && !bitmap
    if (bitmap) {
      ;({ width, height } = bitmap)
      pixels = width * height
    }
    if (isCut) {
      const denser = Math.sqrt(pixels / (width * height))
      width = Math.round(width * denser)
      height = Math.round(height * denser)
    }
    const fit = Math.min(maxWidth / width, maxHeight / height, Math.sqrt(maxDrawn / (width * height)))
    const scale = enlarge ? fit : Math.min(fit, 1)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.imageSmoothingQuality = 'medium'
    context.drawImage(bitmap ?? image, 0, 0, canvas.width, canvas.height)
    bitmap?.close()
    if (isCut) {
      let isEmpty = true
      for (let y = 0; isEmpty && y < canvas.height; y += 100) {
        const rows = context.getImageData(0, y, canvas.width, Math.min(100, canvas.height - y))
        isEmpty = !new Uint32Array(rows.data.buffer).some(Boolean)
      }
      if (isEmpty) return null
    }
    const encoded = canvas.width * canvas.height <= atOnceUpTo
      ? await (await fetch(canvas.toDataURL(type, 0.95))).blob()
      : await new Promise((resolve) => canvas.toBlob(resolve, type, 0.95))
    canvas.width = 0
    return { pixels, bytes: new Uint8Array(await encoded.arrayBuffer()) }
  } catch {
    return null
  }
}`

interface Page {
  view: WebContentsView
  /** Rejects when the page's process has ended by itself: a script it was running never answers then */
  gone: Promise<never>
  /** What its process held before the first picture of what is mapped from files: on Linux, the program itself */
  program: number
}

let page: Page | null = null
let idle: NodeJS.Timeout | undefined
/** The one picture the page can ask for */
let served: PictureFile | null = null
let counter = 0

/** The bytes as a stream that is read as fast as the page takes them: a Response copies what it is given whole */
function inPieces(bytes: Buffer<ArrayBuffer>): ReadableStream<Uint8Array> {
  let at = 0
  return new ReadableStream({
    pull(controller) {
      if (at === bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(at, (at = Math.min(at + 1024 ** 2, bytes.length))))
    }
  })
}

let own: Session | null = null
function pictureSession(): Session {
  if (own) return own
  own = session.fromPartition('picture') // in memory: no `persist:`
  own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  own.setPermissionCheckHandler(() => false)
  // This session's app://, which holds the empty page and the picture; Transfer's own pages are in the default session's
  own.protocol.handle('app', (request) => {
    if (request.url === PAGE) {
      const policy = "default-src 'none'; img-src blob: data:; connect-src 'self' data:"
      return new Response('<!doctype html>', {
        headers: { 'content-type': 'text/html', 'content-security-policy': policy }
      })
    }
    if (request.url.startsWith(PICTURE) && served) {
      return new Response(inPieces(served.bytes), { headers: { 'content-type': served.mime, 'cache-control': 'no-store' } })
    }
    return new Response(null, { status: 404 })
  })
  return own
}

async function openPage(): Promise<Page> {
  if (page) return page
  const view = new WebContentsView({
    webPreferences: { session: pictureSession(), sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  const gone = new Promise<never>((_resolve, reject) =>
    view.webContents.once('render-process-gone', () => {
      if (page?.view === view) endPage()
      reject(new DecoderStopped())
    })
  )
  gone.catch(() => {}) // nobody waits for it while the page is idle
  const opened = { view, gone, program: 0 }
  page = opened
  await view.webContents.loadURL(PAGE)
  if (process.platform === 'linux') opened.program = residentOnLinux(view.webContents.getOSProcessId(), 'RssFile')
  return opened
}

/** Ends the page and its process. A busy one is killed: closing alone would wait for it */
function endPage(busy = false): void {
  clearTimeout(idle)
  const contents = page?.view.webContents
  page = null
  if (!contents || contents.isDestroyed()) return
  if (busy) kill(contents)
  contents.close()
}

function kill(contents: WebContents): void {
  if (process.platform !== 'linux') return contents.forcefullyCrashRenderer()
  // There it is a real crash: the system may write the process's memory to the disk, and the process lasts until then
  const pid = contents.getOSProcessId()
  if (pid) process.kill(pid, 'SIGKILL') // 0, when it has just ended, would be Transfer itself
}

function residentOnLinux(pid: number, what: 'VmRSS' | 'RssFile'): number {
  try {
    const [, kB] = new RegExp(`^${what}:\\s+(\\d+) kB`, 'm').exec(readFileSync(`/proc/${pid}/status`, 'utf8')) ?? []
    return Number(kB ?? 0) * 1024
  } catch {
    return 0 // it has just ended
  }
}

/** What the page's process holds. Electron tells it on macOS and Windows; from source Transfer also runs on Linux */
function memoryInUse(): number {
  const pid = page?.view.webContents.getOSProcessId()
  if (!page || !pid) return 0
  // The program itself is over 100 MB there, shared with the other processes. What is mapped from files later on counts:
  // Chromium may keep its shared memory, and so a decoded picture, in one
  if (process.platform === 'linux') return residentOnLinux(pid, 'VmRSS') - page.program
  const memory = app.getAppMetrics().find((metric) => metric.pid === pid)?.memory
  // On Windows the working set shrinks when memory runs short; the private bytes do not
  return Math.max(memory?.workingSetSize ?? 0, memory?.privateBytes ?? 0) * 1024
}

/** The picture as the page made it, and how many pixels it has itself */
export interface DrawnPicture {
  pixels: number
  mime: string
  bytes: Buffer<ArrayBuffer>
}

async function draw(picture: PictureFile, size: PictureSize): Promise<DrawnPicture | null> {
  const { view, gone } = await openPage()
  const isSvg = picture.mime === 'image/svg+xml'
  const side = isSvg ? SVG_SIDE : CANVAS_SIDE
  // A photo as a PNG takes seconds to make and tens of megabytes
  const mime = size === 'view' && picture.mime === 'image/jpeg' ? picture.mime : 'image/png'
  const asked = {
    url: `${PICTURE}/${++counter}`, // a new address each time, so that no picture is answered from an earlier one
    isSvg,
    type: mime,
    stored: picture.pixels?.own,
    maxPixels: MAX_PIXELS,
    fileUpTo: size === 'view' && (picture.pixels?.all ?? 0) <= VIEW_PIXELS ? VIEW_PIXELS : 0,
    maxWidth: size === 'thumbnail' ? THUMB.width : side,
    maxHeight: size === 'thumbnail' ? THUMB.height : side,
    maxDrawn: MOST_PIXELS[size],
    atOnceUpTo: 1.01 * VIEW_PIXELS, // the sides are rounded
    enlarge: size === 'thumbnail'
  }
  const drawing = view.webContents.executeJavaScript(`(${DRAW})(${JSON.stringify(asked)})`)
  const made: { pixels: number; bytes?: Uint8Array<ArrayBuffer> } | null = await Promise.race([drawing, gone])
  if (!made) return null
  const { pixels, bytes } = made
  if (!bytes) return { ...picture, pixels }
  return { pixels, mime, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length) }
}

/**
 * Draws one picture; for the view, one that is small enough is given back as it is. Null when Chromium cannot decode it or
 * it has too many pixels. Throws DecoderStopped when it goes over a limit; `end` is when its time is up, by
 * performance.now(). One picture at a time: the caller has them wait.
 */
export async function drawInPage(picture: PictureFile, size: PictureSize, end: number): Promise<DrawnPicture | null> {
  if (picture.pixels && picture.pixels.own > MAX_PIXELS) return null
  clearTimeout(idle)
  const limit = MEMORY_BYTES - FILE_COPIES * picture.bytes.length
  let watch: NodeJS.Timeout | undefined
  try {
    served = picture
    const overLimit = new Promise<never>((_resolve, reject) => {
      watch = setInterval(() => {
        if (performance.now() > end || memoryInUse() > limit) reject(new DecoderStopped())
      }, WATCH_MS)
    })
    const drawing = draw(picture, size)
    drawing.catch(() => {}) // it fails when its page is ended under it
    const drawn = await Promise.race([drawing, overLimit])
    // Chromium keeps the file too until the page lets go of it, in Transfer's own process
    if (memoryInUse() + picture.bytes.length > KEPT_BYTES) endPage()
    return drawn
  } catch (error) {
    endPage(true)
    throw error
  } finally {
    clearInterval(watch)
    served = null
    if (page) idle = setTimeout(endPage, IDLE_MS).unref()
  }
}

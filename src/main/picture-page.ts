// GIF, WebP, BMP and SVG pictures, decoded by Chromium in a page of their own (electron-security::CON-007).
//
// nativeImage reads none of them. The chat's own window could, but the files are another device's, and a chat decodes them
// as soon as it is opened: an SVG of a few kilobytes keeps a page busy for good, or takes all of the computer's memory. So
// they are drawn in a page that shows nothing and holds nothing: no window, no preload, a session of its own that grants no
// permission, and a policy that loads the picture and nothing else. It has a process of its own, which is ended when a
// picture takes too much time or memory.
//
// Everything a picture costs has to be spent in that process. A canvas is drawn by the GPU process by default, which every
// window shares: work queued there goes on after the page has been ended, and no window can paint meanwhile.
// `willReadFrequently` keeps the canvas in the page.
import { app, session, WebContentsView, type Session, type WebContents } from 'electron'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { decodeQueue, DecoderStopped, MEMORY_LIMIT_BYTES, TIME_LIMIT_MS, WATCH_MS, type PictureSize } from './decode-queue'
import { IMAGE_MIME, type ImageKind } from './image-kind'
import { THUMB } from './image-orientation'

export type PagePicture = Extract<ImageKind, 'gif' | 'webp' | 'bmp' | 'svg'>

const PAGE = 'app://picture/'
const PICTURE = `${PAGE}file`
const PNG_URL = 'data:image/png;base64,'
/** How long the page is kept for the next picture */
const IDLE_MS = 30_000
/** A page that holds more than this when a picture is done is not kept: what a large one leaves would count for the next */
const KEEP_BYTES = 512 * 1024 ** 2
/** The longest side a canvas can have */
const CANVAS_SIDE = 65_535
/** The longest side an SVG is drawn at: it may name any size, and has no pixels to lose */
const SVG_SIDE = 8192

/**
 * Draws the picture and gives it as a PNG data URL; null when it is none. It is scaled to fit the given size, a thumbnail
 * also up. An animation is drawn as the still picture its format names, its first frame. A canvas over Chromium's limits
 * gives `data:,`.
 *
 * An SVG that holds HTML, as diagrams do for their labels, may be read back from a canvas only when it was loaded from a
 * data URL. One whose root element names no size, which is what tools write for a web page, is 300 by 150 pixels at most
 * to Chromium, too few to read a diagram: it gets the size of its `viewBox` when that is larger.
 */
const DRAW = `async ({ url, isSvg, maxWidth, maxHeight, enlarge }) => {
  try {
    let root
    if (isSvg) {
      const file = await (await fetch(url)).blob()
      root = new DOMParser().parseFromString(await file.text(), 'image/svg+xml').documentElement
      url = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
    }
    const image = new Image()
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = reject
      image.src = url
    })
    let { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height) return null
    const box = root?.viewBox?.baseVal
    // A width or height that is missing reads as 100 %
    const namesNone = (length) => length.baseVal.unitType === SVGLength.SVG_LENGTHTYPE_PERCENTAGE
    if (box?.width * box?.height > width * height && namesNone(root.width) && namesNone(root.height)) {
      width = box.width
      height = box.height
    }
    const fit = Math.min(maxWidth / width, maxHeight / height)
    const scale = enlarge ? fit : Math.min(fit, 1)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    canvas.getContext('2d', { willReadFrequently: true }).drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}`

interface Page {
  view: WebContentsView
  /** Rejects when the page's process has ended by itself: a script it was running never answers then */
  gone: Promise<never>
}

let page: Page | null = null
let idle: NodeJS.Timeout | undefined
/** The one picture the page can ask for */
let served: { bytes: Buffer<ArrayBuffer>; mime: string } | null = null
let counter = 0

let own: Session | null = null
function pictureSession(): Session {
  if (own) return own
  own = session.fromPartition('picture') // in memory: no `persist:`
  own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  own.setPermissionCheckHandler(() => false)
  // This session's app://, which holds the empty page and the picture; Transfer's own pages are in the default session's
  own.protocol.handle('app', (request) => {
    if (request.url === PAGE) {
      const policy = "default-src 'none'; img-src 'self' data:; connect-src 'self'"
      return new Response('<!doctype html>', {
        headers: { 'content-type': 'text/html', 'content-security-policy': policy }
      })
    }
    if (request.url.startsWith(PICTURE) && served) {
      return new Response(served.bytes, { headers: { 'content-type': served.mime, 'cache-control': 'no-store' } })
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
  const opened = { view, gone }
  page = opened
  await view.webContents.loadURL(PAGE)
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

/** What the page's process holds. Electron tells it on macOS and Windows; from source Transfer also runs on Linux */
function memoryInUse(): number {
  const pid = page?.view.webContents.getOSProcessId()
  if (!pid) return 0
  if (process.platform === 'linux') {
    try {
      return Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024
    } catch {
      return 0 // it has just ended
    }
  }
  const memory = app.getAppMetrics().find((metric) => metric.pid === pid)?.memory
  // On Windows the working set shrinks when memory runs short; the private bytes do not
  return Math.max(memory?.workingSetSize ?? 0, memory?.privateBytes ?? 0) * 1024
}

async function draw(kind: PagePicture, size: PictureSize): Promise<string | null> {
  const { view, gone } = await openPage()
  const side = kind === 'svg' ? SVG_SIDE : CANVAS_SIDE
  const picture = {
    url: `${PICTURE}/${++counter}`, // a new address each time, so that no picture is answered from an earlier one
    isSvg: kind === 'svg',
    maxWidth: size === 'thumbnail' ? THUMB.width : side,
    maxHeight: size === 'thumbnail' ? THUMB.height : side,
    enlarge: size === 'thumbnail'
  }
  return Promise.race([view.webContents.executeJavaScript(`(${DRAW})(${JSON.stringify(picture)})`), gone])
}

const inTurn = decodeQueue(1)

/** The picture as a PNG, as a thumbnail or at its own size; null when Chromium cannot decode it within the limits */
export function drawInPage(path: string, kind: PagePicture, size: PictureSize): Promise<Buffer | null> {
  return inTurn(path, size, async () => {
    clearTimeout(idle)
    let watch: NodeJS.Timeout | undefined
    try {
      served = { bytes: await readFile(path), mime: IMAGE_MIME[kind] }
      const started = performance.now()
      const overLimit = new Promise<never>((_resolve, reject) => {
        watch = setInterval(() => {
          const late = performance.now() - started > TIME_LIMIT_MS[size]
          if (late || memoryInUse() > MEMORY_LIMIT_BYTES[size]) reject(new DecoderStopped())
        }, WATCH_MS)
      })
      const drawing = draw(kind, size)
      drawing.catch(() => {}) // it fails when its page is ended under it
      const url = await Promise.race([drawing, overLimit])
      if (memoryInUse() > KEEP_BYTES) endPage()
      return url?.startsWith(PNG_URL) ? Buffer.from(url.slice(PNG_URL.length), 'base64') : null
    } catch (error) {
      endPage(true)
      throw error
    } finally {
      clearInterval(watch)
      served = null
      if (page) idle = setTimeout(endPage, IDLE_MS).unref()
    }
  })
}

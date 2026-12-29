// GIF, WebP, BMP and SVG pictures, decoded by Chromium in a page of their own (electron-security::CON-007).
//
// nativeImage reads none of them. The chat's own window could, but the files are another device's, and a chat decodes them
// as soon as it is opened: an SVG of a few kilobytes whose elements repeat each other keeps a page busy for good, and the
// window would hang each time the chat is opened. So they are drawn in a page that shows nothing and holds nothing: no
// window, no preload, a session of its own that grants no permission, and a policy that loads the picture and nothing
// else. It has a process of its own, which is ended when a picture takes too long.
import { session, WebContentsView, type Session } from 'electron'
import { createHash } from 'node:crypto'
import { IMAGE_MIME, type ImageKind } from './image-kind'
import { limit } from './limit'

export type PagePicture = Extract<ImageKind, 'gif' | 'webp' | 'bmp' | 'svg'>

const PAGE = 'app://picture/'
const PICTURE = `${PAGE}file`
const PNG_URL = 'data:image/png;base64,'
const TIMEOUT_MS = 10_000
/** How long the page is kept for the next picture */
const IDLE_MS = 30_000

/**
 * Draws the picture and returns it as a PNG data URL; null when it is none. An animation is drawn as the still picture its
 * format names, its first frame. A canvas over Chromium's size limit gives `data:,`.
 */
const DRAW = `(url, fitWidth) => new Promise((resolve) => {
  const image = new Image()
  image.onerror = () => resolve(null)
  image.onload = () => {
    const { naturalWidth, naturalHeight } = image
    if (!naturalWidth || !naturalHeight) return resolve(null)
    const canvas = document.createElement('canvas')
    canvas.width = fitWidth || naturalWidth
    canvas.height = Math.max(1, Math.round((naturalHeight * canvas.width) / naturalWidth))
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
    resolve(canvas.toDataURL('image/png'))
  }
  image.src = url
})`

interface Page {
  view: WebContentsView
  /** Settles when the page's process has ended by itself: a script it was running never answers then */
  gone: Promise<typeof GONE>
}
const GONE = Symbol('gone')
const LATE = Symbol('late')

let page: Page | null = null
let idle: NodeJS.Timeout | undefined
/** The one picture the page can ask for */
let served: { bytes: Uint8Array<ArrayBuffer>; mime: string } | null = null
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
      return new Response('<!doctype html>', {
        headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; img-src 'self'" }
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
  const view = new WebContentsView({ webPreferences: { session: pictureSession(), sandbox: true } })
  const gone = new Promise<typeof GONE>((resolve) => view.webContents.once('render-process-gone', () => resolve(GONE)))
  page = { view, gone }
  await view.webContents.loadURL(PAGE)
  return page
}

/** Ends the page and its process. A busy one is killed: closing alone would wait for it */
function endPage(busy = false): void {
  clearTimeout(idle)
  const contents = page?.view.webContents
  page = null
  if (!contents || contents.isDestroyed()) return
  if (busy) contents.forcefullyCrashRenderer()
  contents.close()
}

/** The pictures that took too long, by their content: a chat asks again each time it is opened, and would wait each time */
const gaveUp = new Set<string>()
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

const inTurn = limit(1)

/**
 * The picture as a PNG, `fitWidth` wide or at its own size; null when Chromium cannot decode it, or not in time.
 */
export function drawInPage(
  bytes: Uint8Array,
  kind: PagePicture,
  fitWidth?: number,
  timeoutMs = TIMEOUT_MS
): Promise<Buffer | null> {
  return inTurn(async () => {
    if (gaveUp.size > 0 && gaveUp.has(digest(bytes))) return null
    clearTimeout(idle)
    served = { bytes: new Uint8Array(bytes), mime: IMAGE_MIME[kind] }
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<typeof LATE>((resolve) => (timer = setTimeout(() => resolve(LATE), timeoutMs)))
    const drawn = (async (): Promise<string | null | typeof GONE> => {
      const { view, gone } = await openPage()
      // A new address each time, so that no picture is answered from an earlier one
      const drawing = view.webContents.executeJavaScript(`(${DRAW})('${PICTURE}/${++counter}', ${fitWidth ?? 0})`)
      return Promise.race([drawing as Promise<string | null>, gone])
    })()
    try {
      const result = await Promise.race([drawn, late])
      if (result === LATE) gaveUp.add(digest(bytes))
      if (result === LATE || result === GONE) {
        endPage(true)
        return null
      }
      return result?.startsWith(PNG_URL) ? Buffer.from(result.slice(PNG_URL.length), 'base64') : null
    } catch {
      endPage()
      return null
    } finally {
      drawn.catch(() => {}) // it fails when its page is ended under it
      clearTimeout(timer)
      served = null
      idle = setTimeout(endPage, IDLE_MS)
      idle.unref()
    }
  })
}

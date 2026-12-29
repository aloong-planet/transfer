// e2e: what decoding the chat's pictures may take, and what becomes of a picture that asks for more
// (electron-security::CON-007, transfer-chat::REQ-019). The files are made here: tens to hundreds of megapixels of one or two
// plain colours in a few kilobytes, and a photo that is noise, of which the clipboard's PNG is as large as one gets.
//
// Gaps:
// - That a picture made to be slow does not keep the window from painting is looked at on macOS only. On Linux and Windows
//   a screenshot of a hidden window may never be taken, whatever is decoded (tried on GitHub's machines); nor can it fail
//   on a computer without a GPU, where every canvas is drawn in its own page anyway. On one of GitHub's Macs, with the
//   canvas on the GPU, the window took 10 seconds to paint; as it is, 0.1.
// - That a full size over a limit leaves the thumbnail and the clipboard alone is held in two halves: the queue remembers a
//   stopped picture for its size only (decode-queue.test.ts), and a copy that gets no picture writes nothing
//   (image-copy.spec.ts).
// - That a page which keeps too much is replaced is looked at on macOS and Windows only: on Linux it keeps less than it may.
// - That the file counts towards what the page may take (electron-security::CON-007/AC-03) is not held: the pictures here that
//   go over the limit do so with small files.
// - The limit for `sips` is held in heif.test.ts with a stand-in; no HEIC that takes a gigabyte is decoded here.
//
// Run on a developer's machine, this file overwrites the real system clipboard, as image-copy.spec.ts does.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { TransferApi } from '../src/preload'
import { MessageStore } from '../src/main/db/messages'
import { COPY_PIXELS, MAX_PIXELS, REST_BYTES, VIEW_PIXELS } from '../src/main/decode-queue'
import { phoneMetadata } from '../src/main/image-orientation.fixture'
import { readClipboardOf } from './helpers/images'
import { openChatWith } from './helpers/open-chat'
import { launchQuiet } from './helpers/quiet-launch'

const MAC = process.platform === 'darwin'

type Pixel = readonly [r: number, g: number, b: number]
const RED: Pixel = [255, 0, 0]
const BLUE: Pixel = [0, 0, 255]

/** EXIF by which the picture is to be turned, and has so many dots an inch that its size is a hundredth of its pixels */
function denseExif(orientation: number, width: number, height: number): Buffer {
  const u16 = (n: number): number[] => [n >> 8, n & 0xff]
  const u32 = (n: number): number[] => [...u16(n >>> 16), ...u16(n & 0xffff)]
  const short = (tag: number, value: number): number[] => [...u16(tag), ...u16(3), ...u32(1), ...u16(value), 0, 0]
  const long = (tag: number, type: number, value: number): number[] => [...u16(tag), ...u16(type), ...u32(1), ...u32(value)]
  const after = 8 + 2 + 5 * 12 + 4 // two numbers for each direction's density, then the picture's own EXIF
  return Buffer.from([
    ...Buffer.from('MM'), ...u16(42), ...u32(8), ...u16(5),
    ...short(0x0112, orientation), ...long(0x011a, 5, after), ...long(0x011b, 5, after + 8), ...short(0x0128, 2), ...long(0x8769, 4, after + 16),
    ...u32(0), ...u32(7200), ...u32(1), ...u32(7200), ...u32(1),
    ...u16(2), ...long(0xa002, 4, width / 100), ...long(0xa003, 4, height / 100), ...u32(0)
  ])
}

/** A PNG of one bit a pixel, left half red, right half blue, with the EXIF given */
function halvesPng(width: number, height: number, exif?: Buffer): Buffer {
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data])
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(data.length)
    check.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, check])
  }
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 1, 3, 0, 0, 0]) // one bit a pixel, from a palette
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  const row = Buffer.alloc(1 + width / 8)
  row.fill(0xff, 1 + width / 16)
  const rows = Buffer.alloc(row.length * height, row)
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('PLTE', Buffer.from([...RED, ...BLUE])),
    ...(exif ? [chunk('eXIf', exif)] : []),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** Two thousand layers of noise that take little memory and, on a processor, far longer than a picture is given */
function slowSvg(): string {
  const layer = '<rect width="180" height="1080" filter="url(#noise)" opacity=".5"/>'
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="1080"><filter id="noise" x="0" y="0" width="100%" height="100%">' +
    `<feTurbulence baseFrequency="0.05" numOctaves="200"/></filter><g id="ten">${layer.repeat(10)}</g>` +
    `${'<use href="#ten"/>'.repeat(200)}</svg>`
  )
}

/**
 * A square GIF of one colour: with 10000 px a side 70 KB that take 0.9 GB to decode, measured with the limit taken away
 */
function plainGif(side: number): Buffer {
  const bytes: number[] = []
  let held = 0
  let bits = 0
  let width = 3
  const put = (code: number): void => {
    held |= code << bits
    bits += width
    for (; bits >= 8; bits -= 8, held >>= 8) bytes.push(held & 0xff)
  }
  // Each code stands for a run one pixel longer than the one before, until the table is full (4095) and cleared (4)
  let left = side * side
  while (left > 0) {
    put(4)
    width = 3
    put(0)
    left--
    for (let run = 2, next = 6; left > 0 && next < 4095; run++) {
      const pixels = Math.min(run, left)
      put(pixels === 1 ? 0 : pixels + 4)
      left -= pixels
      if (++next === 1 << width && width < 12) width++
    }
  }
  put(5)
  bytes.push(held & 0xff)
  const parts = [Buffer.from('GIF89a'), Buffer.from(new Uint16Array([side, side]).buffer), Buffer.from([0x91, 0, 0, ...RED, ...new Array(9).fill(0)])]
  parts.push(Buffer.from([0x2c, 0, 0, 0, 0]), Buffer.from(new Uint16Array([side, side]).buffer), Buffer.from([0, 2]))
  for (let i = 0; i < bytes.length; i += 255) {
    const block = bytes.slice(i, i + 255)
    parts.push(Buffer.from([block.length, ...block]))
  }
  return Buffer.concat([...parts, Buffer.from([0, 0x3b])])
}

/** An SVG that names 180 by 180 pixels and holds a GIF of 289 million: 0.3 MB that take 2.6 GB, with the limit taken away */
const nestedSvg = (): string =>
  '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><image width="180" height="180" ' +
  `href="data:image/gif;base64,${plainGif(17_000).toString('base64')}"/></svg>`

let app: ElectronApplication
let page: Page
let userData: string
let files: string

const LARGE = { fingerprint: 'e2e-large-peer-fingerprint', alias: 'E2E Large Peer' }
/** Its chat holds pictures made to take all the time or all the memory there is and, after them, an ordinary one */
const HOSTILE = { fingerprint: 'e2e-hostile-peer-fingerprint', alias: 'E2E Hostile Peer' }
/** Of 30, 30, 100, 100, 0.1, 0.1 and 120 megapixels */
const IN_LARGE = ['photo.jpg', 'scan.png', 'big.gif', 'wide.png', 'hdr.jpg', 'cut.jpg', 'over.png']
const IN_HOSTILE = ['slow.svg', 'nested.svg', 'after.png']

const image = (name: string): Locator => page.locator(`img[alt="${name}"]`)
const row = (name: string): Locator => page.getByTestId('image-file-row').filter({ hasText: name })
const id = (name: string): string => `e2e-limit-${name}`
const setSentinel = (text: string): Promise<void> => app.evaluate(({ clipboard }, s) => clipboard.writeText(s), text)
/** Copies as the menu does, and answers when it is done */
const copy = (name: string): Promise<void> =>
  page.evaluate((message) => (window as unknown as { transfer: TransferApi }).transfer.copyImage(message), id(name))

interface Drawn {
  w: number
  h: number
  /** the colour near the top left and near the bottom right */
  colours: string[]
}

/** What Transfer's own process holds, and held at most */
const own = (): Promise<{ now: number; most: number }> =>
  app.evaluate(({ app: electron }) => {
    const { memory } = electron.getAppMetrics().find((metric) => metric.type === 'Browser')!
    return { now: memory.workingSetSize * 1024, most: memory.peakWorkingSetSize * 1024 }
  })
let atRest: number

/** Runs in the page */
function look(img: HTMLImageElement): Drawn {
  const c = document.createElement('canvas')
  c.width = c.height = 40
  const g = c.getContext('2d')!
  g.drawImage(img, 0, 0, 40, 40)
  const at = (x: number, y: number): string => {
    const [r, , b] = g.getImageData(x, y, 1, 1).data
    return r > 180 && b < 80 ? 'red' : b > 180 && r < 80 ? 'blue' : 'other'
  }
  return { w: img.naturalWidth, h: img.naturalHeight, colours: [at(4, 4), at(36, 36), at(36, 4)] }
}

test.describe.serial('picture limits', () => {
  test.beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), 'transfer-limits-e2e-'))
    files = join(userData, 'received')
    mkdirSync(files)
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
    const store = new MessageStore(join(userData, 'messages.db'))
    for (const [peer, names] of [[LARGE, IN_LARGE], [HOSTILE, IN_HOSTILE]] as const) {
      names.forEach((name, i) =>
        store.insert({
          id: id(name),
          type: 'file',
          direction: 'recv',
          peerFp: peer.fingerprint,
          peerAlias: peer.alias,
          content: null,
          fileName: name,
          fileSize: 1,
          filePath: join(files, name),
          status: 'done',
          errorReason: null,
          transferId: null,
          createdAt: 1_760_000_000_000 + i * 1000
        }))
    }
    store.close()
    ;({ app, page } = await launchQuiet(userData))

    // Noise, of which no smaller file can be made, with red corners left and blue ones right as stored
    const noise = (width: number, height: number): Promise<string> =>
      page.evaluate(async ([w, h]) => {
        const c = new OffscreenCanvas(w, h)
        const g = c.getContext('2d')!
        const rows = g.createImageData(w, 100)
        const pixels = new Uint32Array(rows.data.buffer)
        for (let y = 0; y < h; y += 100) {
          for (let i = 0; i < pixels.length; i++) pixels[i] = (Math.random() * 2 ** 32) | 0xff000000
          g.putImageData(rows, 0, y)
        }
        for (const [x, colour] of [[0, '#f00'], [w * 0.8, '#00f']] as const) {
          g.fillStyle = colour
          for (const y of [0, h * 0.8]) g.fillRect(x, y, w / 5, h / 5)
        }
        const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.6 })).arrayBuffer())
        let text = ''
        for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
        return btoa(text)
      }, [width, height] as const)
    const jpeg = async (width: number, height: number, ...segments: Uint8Array[]): Promise<Buffer> => {
      const stored = Buffer.from(await noise(width, height), 'base64')
      return Buffer.concat([stored.subarray(0, 2), ...segments, stored.subarray(2)])
    }
    // Tagged to be turned a quarter clockwise: upright it is 5000 by 6000, red on top
    writeFileSync(join(files, 'photo.jpg'), await jpeg(6000, 5000, Buffer.from(phoneMetadata(6))))
    writeFileSync(join(files, 'scan.png'), halvesPng(6000, 5000, denseExif(6, 6000, 5000)))
    writeFileSync(join(files, 'big.gif'), plainGif(10_000))
    writeFileSync(join(files, 'wide.png'), halvesPng(10_000, 10_000))
    writeFileSync(join(files, 'over.png'), halvesPng(12_000, 10_000, denseExif(1, 12_000, 10_000)))
    // A small photo with a segment that announces a second picture, which has 48 megapixels by its header
    const photo = await jpeg(400, 300, Buffer.from([0xff, 0xe2, 0, 6]), Buffer.from('MPF\0'))
    const second = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, ...[6000, 8000].flatMap((n) => [n >> 8, n & 0xff]), 1, 1, 0x11, 0])
    writeFileSync(join(files, 'hdr.jpg'), Buffer.concat([photo, second, Buffer.alloc(16)]))
    const exif = Buffer.concat([Buffer.from('Exif\0\0'), denseExif(1, 400, 300)])
    const dense = await jpeg(400, 300, Buffer.from([0xff, 0xe1, 0, 2 + exif.length]), exif)
    writeFileSync(join(files, 'cut.jpg'), dense.subarray(0, dense.length * 0.9))
    writeFileSync(join(files, 'slow.svg'), slowSvg())
    writeFileSync(join(files, 'nested.svg'), nestedSvg())
    writeFileSync(join(files, 'after.png'), halvesPng(160, 80))
    atRest = (await own()).now
  })

  test.afterAll(async () => {
    await app?.close()
    rmSync(userData, { recursive: true, force: true })
  })

  // electron-security::CON-007/AC-01, electron-security::CON-007/AC-07, transfer-chat::REQ-019/AC-06
  test('a chat shows its pictures without decoding one in the app\'s own process; one with too many pixels is a file row', async () => {
    await app.evaluate(({ nativeImage }) => {
      const count = globalThis as { decoded?: number }
      count.decoded = 0
      const create = nativeImage.createFromBuffer.bind(nativeImage)
      nativeImage.createFromBuffer = (...given) => (count.decoded!++, create(...given))
    })
    await openChatWith(app, page, LARGE)
    for (const name of IN_LARGE.slice(0, -1)) await expect(image(name), name).toBeVisible({ timeout: 15_000 })
    expect(12_000 * 10_000).toBeGreaterThan(MAX_PIXELS)
    await expect(row('over.png')).toBeVisible({ timeout: 15_000 })
    expect(await app.evaluate(() => (globalThis as { decoded?: number }).decoded)).toBe(0)
    expect(await image('photo.jpg').evaluate(look), 'upright').toEqual({ w: 180, h: 216, colours: ['red', 'blue', 'red'] })
    expect(await image('scan.png').evaluate(look), 'a PNG stays as stored').toEqual({ w: 180, h: 150, colours: ['red', 'blue', 'blue'] })
  })

  // electron-security::CON-007/AC-05
  test('the full-size view gets a smaller picture in place of one that is too large for the window', async () => {
    test.setTimeout(120_000) // each is drawn twice, which takes one of GitHub's Macs up to six seconds
    for (const [name, mime, ratio, colours] of [
      ['photo.jpg', 'image/jpeg', 5 / 6, ['red', 'blue', 'red']],
      ['scan.png', 'image/png', 6 / 5, ['red', 'blue', 'blue']],
      ['big.gif', 'image/png', 1, ['red', 'red', 'red']]
    ] as const) {
      const given = await page.evaluate(async (message) =>
        (await (window as unknown as { transfer: TransferApi }).transfer.getFullSizeImage(message))?.mime, id(name))
      expect(given, name).toBe(mime)
      await image(name).dispatchEvent('click')
      const large = page.getByTestId('image-viewer').locator('img')
      await expect.poll(() => large.evaluate((img: HTMLImageElement) => img.naturalWidth), { message: name, timeout: 30_000 }).toBeGreaterThan(0)
      const shown = await large.evaluate(look)
      expect(shown.colours, name).toEqual(colours)
      expect(shown.w / shown.h, name).toBeCloseTo(ratio, 2)
      expect(shown.w * shown.h, name).toBeGreaterThan(0.99 * VIEW_PIXELS)
      expect(shown.w * shown.h, name).toBeLessThan(1.01 * VIEW_PIXELS)
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('image-viewer')).toHaveCount(0)
    }
    // The window would decode the second picture too, for an HDR screen: it gets the photo alone
    const hdr = await page.evaluate(async (message) => {
      const { mime, bytes } = (await (window as unknown as { transfer: TransferApi }).transfer.getFullSizeImage(message))!
      const { width, height } = await createImageBitmap(new Blob([bytes], { type: mime }))
      return { width, height, whole: new TextDecoder('latin1').decode(bytes).includes('MPF\0') }
    }, id('hdr.jpg'))
    expect(hdr).toEqual({ width: 400, height: 300, whole: false })
  })

  // electron-security::CON-007/AC-06, transfer-chat::US-001/AC-05
  test('a large photo is copied upright at its own size, for no more memory than its pixels are counted at', async () => {
    await copy('photo.jpg')
    const perPixel = ((await own()).most - atRest) / (5000 * 6000)
    test.info().annotations.push({ type: 'bytes a pixel', description: String(perPixel) })
    expect(perPixel).toBeLessThan(REST_BYTES / COPY_PIXELS)
    const c = await readClipboardOf(app, [[100, 100], [4900, 5900], [4900, 100]])
    expect([c.width, c.height, ...c.colours]).toEqual([5000, 6000, 'red', 'blue', 'red'])

    await copy('scan.png')
    const scan = await readClipboardOf(app, [[100, 100], [5900, 4900], [5900, 100]])
    expect([scan.width, scan.height, ...scan.colours], 'a PNG stays as stored').toEqual([6000, 5000, 'red', 'blue', 'blue'])

    await copy('cut.jpg')
    const cut = await readClipboardOf(app, [[20, 20]])
    expect([cut.width, cut.height, ...cut.colours], 'one cut short has its own size too').toEqual([400, 300, 'red'])
  })

  // electron-security::CON-007/AC-06
  test('a picture of more pixels than a copy may have is copied smaller', async () => {
    await setSentinel('before wide.png')
    await copy('wide.png')
    const side = Math.round(Math.sqrt(COPY_PIXELS))
    expect(await app.evaluate(({ clipboard }) => clipboard.readImage().getSize())).toEqual({ width: side, height: side })
  })

  // Chromium can put off encoding a picture until the page is idle, and then starts after a second (picture-page.ts)
  test('small pictures are drawn one after the other without a wait', async () => {
    const took = await page.evaluate(async (message) => {
      const at = performance.now()
      for (let i = 0; i < 5; i++) await (window as unknown as { transfer: TransferApi }).transfer.getThumbnail(message)
      return performance.now() - at
    }, id('after.png'))
    expect(took).toBeLessThan(4_000)
  })

  // electron-security::CON-007/AC-03
  test('the page that held a large picture is replaced', async () => {
    test.skip(process.platform === 'linux', 'there it keeps less of this picture than it may')
    // What it leaves behind would count for the next one
    const processes = (): Promise<number[]> => app.evaluate(({ webContents }) =>
      webContents.getAllWebContents().filter((contents) => contents.getURL() === 'app://picture/').map((contents) => contents.getOSProcessId()))
    await page.evaluate((message) => (window as unknown as { transfer: TransferApi }).transfer.getThumbnail(message), id('after.png'))
    const [before] = await processes()
    expect(before).toBeGreaterThan(0)
    const big = await page.evaluate((message) => (window as unknown as { transfer: TransferApi }).transfer.getThumbnail(message), id('big.gif'))
    expect(big).toMatch(/^data:image\/png/)
    expect(await processes()).not.toContain(before)
  })

  // electron-security::CON-007/AC-03, transfer-chat::REQ-019/AC-04
  test('a picture made to take all the time or the memory there is ends as a file row; the window paints meanwhile, and an ordinary one after it shows', async () => {
    test.setTimeout(90_000)
    await openChatWith(app, page, HOSTILE)
    await expect(page.getByText('slow.svg')).toBeVisible()
    // A copy waits for its turn too, though the app's own process would make it: what one takes is what they take in all
    await setSentinel('before after.png')
    const copied = copy('after.png')
    // Well inside the time the picture is given, the window still paints at once
    for (let i = 0; i < 5 && MAC; i++) {
      const asked = Date.now()
      await page.screenshot()
      expect(Date.now() - asked, 'the window is not held up').toBeLessThan(2_000)
      await page.waitForTimeout(200)
    }
    expect((await readClipboardOf(app)).text).toBe('before after.png')
    await expect(row('slow.svg')).toBeVisible({ timeout: 20_000 })
    await copied
    expect((await readClipboardOf(app)).width).toBe(160)
    await expect(row('nested.svg')).toBeVisible({ timeout: 20_000 })
    await expect(image('after.png')).toBeVisible({ timeout: 20_000 })

    // Opened again, the chat does not wait for them a second time
    await openChatWith(app, page, LARGE)
    await expect(image('photo.jpg')).toBeVisible()
    await openChatWith(app, page, HOSTILE)
    for (const name of ['slow.svg', 'nested.svg']) await expect(row(name), name).toBeVisible({ timeout: 3_000 })
    await expect(image('after.png')).toBeVisible({ timeout: 3_000 })
  })
})

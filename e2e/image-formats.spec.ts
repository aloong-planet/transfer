// e2e: the image formats the chat shows beside PNG and JPEG, and what an image that cannot be decoded offers instead
// (transfer-chat::REQ-019, electron-security::CON-007). How the chat is opened without a peer: helpers/open-chat.ts.
//
// Gaps:
// - A HEIC is decoded on macOS only, so its cases are skipped in CI, which runs on Linux; there and on Windows it shows
//   the file row, which the broken.heic case holds everywhere.
// - That a GIF moves in the full-size view is not watched: the case checks that the view is given the file as it is.
// - That another app gets the file Copy File put on the clipboard is not driven here: on macOS it was checked once with a
//   sandboxed reader, on Windows clipboard-file.test.ts pastes it with the shell.
// - That a picture made to be slow does not keep the window from painting is looked at on macOS only. On Linux and Windows
//   a screenshot of a hidden window may never be taken, whatever is decoded (tried on GitHub's machines); nor can it fail
//   on a computer without a GPU, where every canvas is drawn in its own page anyway. On one of GitHub's Macs, with the
//   canvas on the GPU, the window took 10 seconds to paint; as it is, 0.1.
// - That a full size over a limit leaves the thumbnail and the clipboard alone (group I) is held in two halves: the queue
//   remembers a stopped picture for its size only (decode-queue.test.ts), and a copy that gets no picture writes nothing
//   (image-copy.spec.ts). Showing both at once needs a picture that takes 3 GB.
//
// Run on a developer's machine, this file overwrites the real system clipboard, as image-copy.spec.ts does.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { TransferApi } from '../src/preload'
import { MessageStore } from '../src/main/db/messages'
import { app1Exif, injectMetadata, phoneIfd0, phoneMetadata } from '../src/main/image-orientation.fixture'
import { readClipboardOf, rightClickOn } from './helpers/images'
import { openChatWith } from './helpers/open-chat'
import { launchQuiet } from './helpers/quiet-launch'

const PEER = 'e2e-format-peer-fingerprint'
const ALIAS = 'E2E Format Peer'
const MAC = process.platform === 'darwin'
const W = 120
const H = 80

type Pixel = readonly [r: number, g: number, b: number]
const RED: Pixel = [255, 0, 0]
const GREEN: Pixel = [0, 255, 0]
const BLUE: Pixel = [0, 0, 255]

/** A 24-bit BMP: left half red, right half blue */
function bmp(): Buffer {
  const row = Math.ceil((W * 3) / 4) * 4
  const file = Buffer.alloc(54 + row * H)
  file.write('BM')
  file.writeUInt32LE(file.length, 2)
  file.writeUInt32LE(54, 10)
  file.writeUInt32LE(40, 14)
  file.writeInt32LE(W, 18)
  file.writeInt32LE(H, 22)
  file.writeUInt16LE(1, 26)
  file.writeUInt16LE(24, 28)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = x < W / 2 ? RED : BLUE
      file.set([b, g, r], 54 + y * row + x * 3)
    }
  }
  return file
}

/** An animated GIF that repeats for ever: red and blue halves first, then a frame that is all green */
function gif(): Buffer {
  const word = (n: number): number[] => [n & 0xff, n >> 8]
  const frame = (colour: (x: number) => number): number[] => {
    // Three-bit codes only: the table is cleared (4) before every second pixel, so the codes never grow
    const codes: number[] = []
    for (let i = 0; i < W * H; i++) {
      if (i % 2 === 0) codes.push(4)
      codes.push(colour(i % W))
    }
    codes.push(5)
    const bytes: number[] = []
    let held = 0
    let bits = 0
    for (const code of codes) {
      held |= code << bits
      bits += 3
      while (bits >= 8) {
        bytes.push(held & 0xff)
        held >>= 8
        bits -= 8
      }
    }
    if (bits > 0) bytes.push(held)
    const blocks: number[] = []
    for (let i = 0; i < bytes.length; i += 255) {
      const block = bytes.slice(i, i + 255)
      blocks.push(block.length, ...block)
    }
    const control = [0x21, 0xf9, 4, 0, ...word(50), 0, 0]
    return [...control, 0x2c, ...word(0), ...word(0), ...word(W), ...word(H), 0, 2, ...blocks, 0]
  }
  const loop = [0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0]
  const palette = [...RED, ...BLUE, ...GREEN, 0, 0, 0]
  const halves = frame((x) => (x < W / 2 ? 0 : 1))
  return Buffer.from([
    ...Buffer.from('GIF89a'), ...word(W), ...word(H), 0x91, 0, 0, ...palette, ...loop, ...halves, ...frame(() => 2), 0x3b
  ])
}

const svg = (extra: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="60" height="80" fill="#f00"/>` +
  `<rect x="60" width="60" height="80" fill="#00f"/>${extra}</svg>`

/** What a diagram's label is: HTML inside the SVG. Here a green field at the bottom, in the middle */
const LABEL =
  '<foreignObject x="50" y="60" width="20" height="20">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" style="background:#0f0;height:100%">.</div></foreignObject>'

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
 * A square GIF of one colour. With 23000 px a side it is 360 KB that take over 4 GB to decode, measured with the limit
 * taken away; with 10000 it is 70 KB and takes 0.9 GB.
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

/** The WebP, as Chromium writes it, with an EXIF orientation that asks for a quarter turn */
function webpAskingToBeTurned(webp: Buffer): Buffer {
  const tiff = Buffer.from(app1Exif('MM', phoneIfd0(6))).subarray(10) // without the head of a JPEG segment
  const head = Buffer.from('EXIF0000')
  head.writeUInt32LE(tiff.length, 4)
  const file = Buffer.concat([webp, head, tiff, Buffer.alloc(tiff.length % 2)])
  file.writeUInt32LE(file.length - 8, 4)
  if (file.toString('latin1', 12, 16) !== 'VP8X') throw new Error('not the layout that has room for EXIF data')
  file[20]! |= 0x08 // it has an EXIF chunk
  return file
}

let app: ElectronApplication
let page: Page
let userData: string
let files: string
let elsewhere: Server
let requests = 0

const image = (name: string): Locator => page.locator(`img[alt="${name}"]`)
const bubble = (name: string): Locator => page.getByTestId('file-bubble').filter({ hasText: name })
const row = (name: string): Locator => page.getByTestId('image-file-row').filter({ hasText: name })
const button = (name: string, label: string): Locator => bubble(name).getByRole('button', { name: label, exact: true })
const menu = (): Locator => page.getByTestId('img-menu')
const setSentinel = (text: string): Promise<void> => app.evaluate(({ clipboard }, s) => clipboard.writeText(s), text)

/** The thumbnail's size and its colours at the left, at the right and at the bottom */
function drawn(name: string): Promise<{ w: number; h: number; colours: string[] }> {
  return image(name).evaluate((img: HTMLImageElement) => {
    const c = document.createElement('canvas')
    c.width = img.naturalWidth
    c.height = img.naturalHeight
    const g = c.getContext('2d')!
    g.drawImage(img, 0, 0)
    const at = (x: number, y: number): string => {
      const [r, gr, b, a] = g.getImageData(x, y, 1, 1).data
      if (a < 40) return 'clear'
      if (r > 180 && gr < 80 && b < 80) return 'red'
      if (gr > 180 && r < 80 && b < 80) return 'green'
      if (b > 180 && r < 80 && gr < 80) return 'blue'
      return 'other'
    }
    return { w: c.width, h: c.height, colours: [at(20, 50), at(c.width - 20, 50), at(c.width / 2, c.height - 10)] }
  })
}

async function copyFromMenu(name: string): Promise<void> {
  await image(name).evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  await rightClickOn(image(name), { x: 100, y: 100 })
  await menu().getByText('复制图片', { exact: true }).dispatchEvent('click')
  await expect(menu()).toHaveCount(0)
}

const message = (name: string, i: number, peer = { fingerprint: PEER, alias: ALIAS }): Parameters<MessageStore['insert']>[0] => ({
  id: `e2e-format-${name}`,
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
})

/** Its chat holds pictures made to take all the time or all the memory there is and, after them, an ordinary one */
const HOSTILE = { fingerprint: 'e2e-hostile-peer-fingerprint', alias: 'E2E Hostile Peer' }

const SHOWN = ['anim.gif', 'photo.webp', 'turned.webp', 'paint.bmp', 'drawing.svg', 'labels.svg', 'misnamed.heic']
/** Far from the shape or the size of a thumbnail: five pixels wide, wider than a canvas gets, and of 100 megapixels */
const ODD = ['tall.svg', 'wide.svg', 'big.gif']
/** SVGs whose width and height name no size: what the root says, and the size of the copy */
const SIZELESS = {
  'diagram.svg': { root: 'width="100%" viewBox="0 0 1200 800"', copy: [1200, 800] },
  'glyph.svg': { root: 'viewBox="0 0 24 16"', copy: [225, 150] },
  'half.svg': { root: 'width="600" viewBox="0 0 1200 800"', copy: [600, 400] }
} as const
const SIZELESS_NAMES = Object.keys(SIZELESS) as Array<keyof typeof SIZELESS>
const HEIC = MAC ? ['phone.heic', 'clear.heic'] : []
const UNSHOWN = ['broken.heic', 'cut.gif', 'gone.webp']

test.describe.serial('image formats', () => {
  test.beforeAll(async () => {
    elsewhere = createServer((_request, response) => (requests++, response.end()))
    await new Promise<void>((ready) => elsewhere.listen(0, '127.0.0.1', ready))
    userData = mkdtempSync(join(tmpdir(), 'transfer-imgformat-e2e-'))
    files = join(userData, "received it's [1] 图")
    mkdirSync(files)
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
    const store = new MessageStore(join(userData, 'messages.db'))
    ;[...SHOWN, ...ODD, ...SIZELESS_NAMES, ...HEIC, ...UNSHOWN].forEach((name, i) => store.insert(message(name, i)))
    ;['slow.svg', 'huge.gif', 'after.svg'].forEach((name, i) => store.insert(message(name, i, HOSTILE)))
    store.close()
    ;({ app, page } = await launchQuiet(userData))

    const port = (elsewhere.address() as AddressInfo).port
    writeFileSync(join(files, 'anim.gif'), gif())
    writeFileSync(join(files, 'misnamed.heic'), gif())
    writeFileSync(join(files, 'paint.bmp'), bmp())
    writeFileSync(
      join(files, 'drawing.svg'),
      svg(`<script>fetch("http://127.0.0.1:${port}/script")</script><image href="http://127.0.0.1:${port}/image" width="9" height="9"/>`)
    )
    writeFileSync(join(files, 'labels.svg'), svg(LABEL))
    const [tall, wide] = [[5, 5000], [70_000, 700]].map(([w, h]) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#f00"/></svg>`)
    writeFileSync(join(files, 'tall.svg'), tall!)
    writeFileSync(join(files, 'wide.svg'), wide!)
    for (const name of SIZELESS_NAMES) {
      writeFileSync(join(files, name), `<svg xmlns="http://www.w3.org/2000/svg" ${SIZELESS[name].root}>` +
        '<rect width="50%" height="100%" fill="#f00"/><rect x="50%" width="50%" height="100%" fill="#00f"/></svg>')
    }
    writeFileSync(join(files, 'big.gif'), plainGif(10_000))
    // The pictures left are encoded by the app's own page
    const encode = (type: string, clear: boolean): Promise<string> =>
      page.evaluate(([mime, w, h, hole]) => {
        const c = document.createElement('canvas')
        ;[c.width, c.height] = [w, h]
        const g = c.getContext('2d')!
        g.fillStyle = '#f00'
        g.fillRect(0, 0, w / 2, h)
        g.fillStyle = '#00f'
        g.fillRect(w / 2, 0, w / 2, h)
        if (hole) g.clearRect(0, 0, w / 2, h)
        return c.toDataURL(mime, 1).split(',')[1]
      }, [type, W, H, clear] as const)
    const webp = Buffer.from(await encode('image/webp', false), 'base64')
    writeFileSync(join(files, 'photo.webp'), webp)
    writeFileSync(join(files, 'turned.webp'), webpAskingToBeTurned(webp))
    if (MAC) {
      // Red left, blue right as stored, tagged to be turned a quarter clockwise: red on top, blue at the bottom
      const jpeg = injectMetadata(Buffer.from(await encode('image/jpeg', false), 'base64'), phoneMetadata(6))
      writeFileSync(join(userData, 'phone.jpg'), jpeg)
      writeFileSync(join(userData, 'clear.png'), Buffer.from(await encode('image/png', true), 'base64'))
      for (const [from, to] of [['phone.jpg', 'phone.heic'], ['clear.png', 'clear.heic']]) {
        execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', join(userData, from), '--out', join(files, to)])
      }
    }
    writeFileSync(join(files, 'broken.heic'), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic not a picture')]))
    writeFileSync(join(files, 'cut.gif'), gif().subarray(0, 20))
    // gone.webp is never written

    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    for (const name of [...SHOWN, ...ODD, ...SIZELESS_NAMES, ...HEIC]) await expect(image(name), name).toBeVisible({ timeout: 15_000 })
    for (const name of UNSHOWN) await expect(row(name), name).toBeVisible({ timeout: 15_000 })
  })

  test.afterAll(async () => {
    await app?.close()
    elsewhere?.close()
    rmSync(userData, { recursive: true, force: true })
  })

  // transfer-chat::REQ-019/AC-01, transfer-chat::REQ-019/AC-03, transfer-chat::REQ-019/AC-06
  test('GIF, WebP, BMP and SVG show as pictures, a GIF as its first frame, whatever the file is called', async () => {
    for (const name of SHOWN) {
      expect(await drawn(name), name).toEqual({ w: 180, h: 120, colours: ['red', 'blue', expect.any(String)] })
    }
    expect((await drawn('labels.svg')).colours[2], 'the HTML in an SVG is drawn').toBe('green')
  })

  test('a picture far from the shape of a thumbnail shows too, and an SVG larger than a canvas is copied smaller', async () => {
    expect(await drawn('tall.svg')).toMatchObject({ w: 1, h: 1080 })
    expect(await drawn('wide.svg')).toMatchObject({ w: 180, h: 2 })
    await setSentinel('before wide.svg')
    await copyFromMenu('wide.svg')
    await expect.poll(async () => (await readClipboardOf(app)).width).toBe(8192)
    expect((await readClipboardOf(app)).height).toBe(82)
  })

  test('an SVG that names no size is copied at the size of its viewBox, a small one enlarged', async () => {
    for (const name of SIZELESS_NAMES) {
      const [w, h] = SIZELESS[name].copy
      expect(await drawn(name), name).toMatchObject({ w: 180, h: 120, colours: ['red', 'blue', expect.any(String)] })
      await setSentinel(`before ${name}`)
      await copyFromMenu(name)
      await expect.poll(async () => (await readClipboardOf(app)).width, name).toBeGreaterThan(0)
      const c = await readClipboardOf(app, [[5, 5], [w - 5, h - 5]])
      expect([c.width, c.height, ...c.colours], name).toEqual([w, h, 'red', 'blue'])
    }
  })

  test('each is copied as its pixels, at its own size', async () => {
    for (const name of SHOWN) {
      await setSentinel(`before ${name}`)
      await copyFromMenu(name)
      await expect.poll(async () => (await readClipboardOf(app)).width, name).toBe(W)
      const c = await readClipboardOf(app, [[10, 40], [110, 40]])
      expect([c.width, c.height, ...c.colours], name).toEqual([W, H, 'red', 'blue'])
      expect(c.formats.filter((f) => !f.startsWith('image/')), name).toEqual([])
    }
  })

  // transfer-chat::REQ-019/AC-03, electron-security::CON-007
  test('the full-size view gets a GIF as it is, so that it plays, and an SVG only as the picture drawn from it', async () => {
    const opened = async (name: string): Promise<string> => {
      await image(name).dispatchEvent('click')
      const src = await page.getByTestId('image-viewer').locator('img').getAttribute('src')
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('image-viewer')).toHaveCount(0)
      return src!
    }
    expect(await opened('anim.gif')).toBe(`data:image/gif;base64,${gif().toString('base64')}`)
    for (const name of ['drawing.svg', 'labels.svg']) expect(await opened(name), name).toMatch(/^data:image\/png;base64,/)
    expect(requests, 'nothing the SVG names was fetched, by its script or its image').toBe(0)
  })

  // transfer-chat::REQ-019/AC-06
  test('the full-size view leaves a WebP that asks to be turned as it is, like its thumbnail and its copy', async () => {
    await image('turned.webp').dispatchEvent('click')
    const large = page.getByTestId('image-viewer').locator('img')
    await expect.poll(() => large.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([W, H])
    await page.keyboard.press('Escape')
  })

  // electron-security::CON-007
  test('the page that decodes the pictures reaches nothing but the picture; a new one is opened when it has died or holds too much', async () => {
    const inPicturePage = (script: string): Promise<unknown> =>
      app.evaluate(({ webContents }, code) => {
        const own = webContents.getAllWebContents().find((contents) => contents.getURL() === 'app://picture/')!
        return own.executeJavaScript(code)
      }, script)
    // The page is there only for a while after a picture, so one is drawn first
    await setSentinel('before the page is asked')
    await copyFromMenu('anim.gif')
    await expect.poll(async () => (await readClipboardOf(app)).width).toBe(W)
    const port = (elsewhere.address() as AddressInfo).port
    expect(await inPicturePage(`fetch('http://127.0.0.1:${port}/page').then(() => 'reached', () => 'refused')`)).toBe('refused')
    expect(requests).toBe(0)
    expect(await inPicturePage(`navigator.permissions.query({ name: 'notifications' }).then((p) => p.state)`)).toBe('denied')
    expect(await inPicturePage(`[typeof require, typeof process, typeof window.transfer].join()`)).toBe('undefined,undefined,undefined')
    const persistent = await app.evaluate(({ webContents }) =>
      webContents.getAllWebContents().find((contents) => contents.getURL() === 'app://picture/')!.session.isPersistent())
    expect(persistent, 'nothing of it is kept on the disk').toBe(false)

    await app.evaluate(async ({ webContents }) => {
      const own = webContents.getAllWebContents().find((contents) => contents.getURL() === 'app://picture/')!
      const gone = new Promise((resolve) => own.once('render-process-gone', resolve))
      process.kill(own.getOSProcessId(), 'SIGKILL')
      await gone
    })
    await setSentinel('after the page has died')
    await copyFromMenu('photo.webp')
    await expect.poll(async () => (await readClipboardOf(app)).width).toBe(W)

    // What a large picture leaves behind would count for the next one
    const processes = (): Promise<number[]> => app.evaluate(({ webContents }) =>
      webContents.getAllWebContents().filter((contents) => contents.getURL() === 'app://picture/').map((contents) => contents.getOSProcessId()))
    const [before] = await processes()
    expect(before).toBeGreaterThan(0)
    const big = await page.evaluate((id) => (window as unknown as { transfer: TransferApi }).transfer.getThumbnail(id), 'e2e-format-big.gif')
    expect(big).toMatch(/^data:image\/png/)
    expect(await processes()).not.toContain(before)
  })

  // transfer-chat::REQ-019/AC-02
  test('on a Mac a HEIC shows upright and with its transparency, and is copied that way', async () => {
    test.skip(!MAC, 'no other system the app runs on can decode a HEIC')
    expect(await drawn('phone.heic')).toMatchObject({ w: 180, h: 270, colours: ['red', 'red', 'blue'] })
    expect((await drawn('clear.heic')).colours.slice(0, 2)).toEqual(['clear', 'blue'])
    await setSentinel('before phone.heic')
    await copyFromMenu('phone.heic')
    await expect.poll(async () => (await readClipboardOf(app)).width).toBe(H)
    const c = await readClipboardOf(app, [[40, 20], [40, 100]])
    expect([c.width, c.height, ...c.colours]).toEqual([H, W, 'red', 'blue'])

    await image('phone.heic').dispatchEvent('click')
    const large = page.getByTestId('image-viewer').locator('img')
    await expect
      .poll(() => large.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
      .toEqual([H, W])
    await page.keyboard.press('Escape')
  })

  // transfer-chat::REQ-019/AC-04, transfer-chat::REQ-019/AC-05
  test('an image that cannot be decoded has Copy File, which puts the file itself on the clipboard; the button says so', async () => {
    const reference = (): Promise<string> =>
      app.evaluate(({ clipboard }, mac) => clipboard.readBuffer(mac ? 'public.file-url' : 'text/uri-list').toString(), MAC)
    await setSentinel('before the menu')
    await rightClickOn(row('cut.gif'), { x: 100, y: 100 })
    await menu().getByText('复制文件', { exact: true }).dispatchEvent('click')
    await expect(menu()).toHaveCount(0)
    await expect.poll(async () => (await readClipboardOf(app)).text).not.toBe('before the menu')
    if (process.platform !== 'win32') expect(await reference()).toBe(pathToFileURL(join(files, 'cut.gif')).href)
    expect(await button('cut.gif', '已复制').count(), 'the menu gives no feedback').toBe(0)
    for (const name of ['broken.heic', 'cut.gif']) {
      await setSentinel(`before ${name}`)
      const copy = button(name, '复制文件')
      const width = (await copy.boundingBox())!.width
      await copy.dispatchEvent('click')
      await expect(button(name, '已复制')).toBeVisible()
      expect((await button(name, '已复制').boundingBox())!.width, 'the button keeps its width').toBe(width)
      if (process.platform !== 'win32') expect(await reference()).toBe(pathToFileURL(join(files, name)).href)
      expect((await readClipboardOf(app)).text).not.toBe(`before ${name}`)
      await expect(button(name, '复制文件'), 'the label comes back').toBeVisible()
    }
  })

  test('Copy File for a file that is gone leaves the clipboard as it was and does not say it copied', async () => {
    await setSentinel('before a missing file')
    unlinkSync(join(files, 'cut.gif'))
    for (const name of ['gone.webp', 'cut.gif']) {
      await button(name, '复制文件').dispatchEvent('click')
      // Asked after the button, so the button has its answer when this one comes; the label would show it for 1.5 s
      const copied = await page.evaluate(async (id) => {
        const answer = await (window as unknown as { transfer: TransferApi }).transfer.copyFile(id)
        await new Promise((r) => setTimeout(r, 200))
        return answer
      }, `e2e-format-${name}`)
      expect(copied, name).toBe(false)
      expect(await button(name, '已复制').count(), name).toBe(0)
      expect((await readClipboardOf(app)).text).toBe('before a missing file')
    }
  })

  // electron-security::CON-007, transfer-chat::REQ-019/AC-04
  test('a picture made to take all the time or the memory there is ends as a file row; the window paints meanwhile, and an ordinary one after it shows', async () => {
    test.setTimeout(90_000)
    writeFileSync(join(files, 'slow.svg'), slowSvg())
    writeFileSync(join(files, 'huge.gif'), plainGif(23_000))
    writeFileSync(join(files, 'after.svg'), svg(''))
    await openChatWith(app, page, HOSTILE)
    await expect(page.getByText('slow.svg')).toBeVisible()
    // Well inside the time the picture is given, the window still paints at once
    for (let i = 0; i < 5 && MAC; i++) {
      const asked = Date.now()
      await page.screenshot()
      expect(Date.now() - asked, 'the window is not held up').toBeLessThan(2_000)
      await page.waitForTimeout(200)
    }
    await expect(row('slow.svg')).toBeVisible({ timeout: 20_000 })
    await expect(row('huge.gif')).toBeVisible({ timeout: 20_000 })
    await expect(image('after.svg')).toBeVisible({ timeout: 20_000 })

    // Opened again, the chat does not wait for them a second time
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    await expect(image('anim.gif')).toBeVisible()
    await openChatWith(app, page, HOSTILE)
    for (const name of ['slow.svg', 'huge.gif']) await expect(row(name), name).toBeVisible({ timeout: 3_000 })
    await expect(image('after.svg')).toBeVisible({ timeout: 3_000 })
  })

  // A HEIC goes through a file of its own, which is another person's picture in a format anything opens
  test('quitting while a HEIC is converted leaves nothing of it on the disk', async () => {
    test.skip(!MAC, 'no other system the app runs on can decode a HEIC')
    const mine = mkdtempSync(join(tmpdir(), 'transfer-imgquit-e2e-'))
    const names = Array.from({ length: 20 }, (_, i) => `photo ${i}.heic`)
    writeFileSync(join(mine, 'settings.json'), JSON.stringify({ language: 'zh' }))
    execFileSync('/usr/bin/sips', ['-z', '3000', '4000', '-s', 'format', 'heic', join(userData, 'phone.jpg'), '--out', join(mine, names[0]!)])
    for (const name of names.slice(1)) copyFileSync(join(mine, names[0]!), join(mine, name))
    const store = new MessageStore(join(mine, 'messages.db'))
    names.forEach((name, i) => store.insert({ ...message(name, i), filePath: join(mine, name) }))
    store.close()
    const conversions = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('transfer-picture-'))
    const before = conversions()
    const second = await launchQuiet(mine)
    try {
      await openChatWith(second.app, second.page, { fingerprint: PEER, alias: ALIAS })
      await expect.poll(() => conversions().length, { intervals: [10] }).toBeGreaterThan(before.length)
    } finally {
      await second.app.close()
    }
    expect(conversions()).toEqual(before)
    rmSync(mine, { recursive: true, force: true })
  })
})

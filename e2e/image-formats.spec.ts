// e2e: the image formats the chat shows beside PNG and JPEG, and what an image that cannot be decoded offers instead
// (transfer-chat::REQ-019, electron-security::CON-007). How the chat is opened without a peer: helpers/open-chat.ts.
//
// Gaps:
// - A HEIC is decoded on macOS only, so its cases are skipped in CI, which runs on Linux; there and on Windows it shows
//   the file row, which the broken.heic case holds everywhere.
// - That a GIF moves in the full-size view is not watched: the case checks that the view is given the file as it is.
// - That another app gets the file Copy File put on the clipboard is not driven here: on macOS it was checked once with a
//   sandboxed reader, on Windows clipboard-file.test.ts pastes it with the shell.
//
// Run on a developer's machine, this file overwrites the real system clipboard, as image-copy.spec.ts does.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { TransferApi } from '../src/preload'
import { MessageStore } from '../src/main/db/messages'
import { injectMetadata, phoneMetadata } from '../src/main/image-orientation.fixture'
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

/** Elements that repeat each other, ten times on each of nine levels: a page that draws this never comes back */
function endlessSvg(): string {
  const levels = Array.from({ length: 9 }, (_, i) =>
    `<g id="g${i + 1}">${Array.from({ length: 10 }, (_, k) => `<use href="#g${i}" x="${k}"/>`).join('')}</g>`)
  return svg(`<defs><g id="g0"><rect width="4" height="4"/></g>${levels.join('')}</defs><use href="#g9"/>`)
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

/** Its chat holds the SVG that never finishes and, after it, one that does */
const HOSTILE = { fingerprint: 'e2e-hostile-peer-fingerprint', alias: 'E2E Hostile Peer' }

const SHOWN = ['anim.gif', 'photo.webp', 'paint.bmp', 'drawing.svg', 'misnamed.heic']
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
    ;[...SHOWN, ...HEIC, ...UNSHOWN].forEach((name, i) => store.insert(message(name, i)))
    ;['endless.svg', 'after.svg'].forEach((name, i) => store.insert(message(name, i, HOSTILE)))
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
    // The two pictures left are encoded by the app's own page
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
    writeFileSync(join(files, 'photo.webp'), Buffer.from(await encode('image/webp', false), 'base64'))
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
    for (const name of [...SHOWN, ...HEIC]) await expect(image(name), name).toBeVisible({ timeout: 15_000 })
    for (const name of UNSHOWN) await expect(row(name), name).toBeVisible({ timeout: 15_000 })
  })

  test.afterAll(async () => {
    await app?.close()
    elsewhere?.close()
    rmSync(userData, { recursive: true, force: true })
  })

  // transfer-chat::REQ-019/AC-01, transfer-chat::REQ-019/AC-03
  test('GIF, WebP, BMP and SVG show as pictures, a GIF as its first frame, whatever the file is called', async () => {
    for (const name of SHOWN) {
      expect(await drawn(name), name).toEqual({ w: 180, h: 120, colours: ['red', 'blue', expect.any(String)] })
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
    expect(await opened('drawing.svg')).toMatch(/^data:image\/png;base64,/)
    expect(requests, 'nothing the SVG names was fetched, by its script or its image').toBe(0)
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
  test('an image that cannot be decoded has Copy File, which puts the file itself on the clipboard and says so', async () => {
    const reference = (): Promise<string> =>
      app.evaluate(({ clipboard }, mac) => clipboard.readBuffer(mac ? 'public.file-url' : 'text/uri-list').toString(), MAC)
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
      const copied = page.evaluate(
        (id) => (window as unknown as { transfer: TransferApi }).transfer.copyFile(id),
        `e2e-format-${name}`
      )
      expect(await copied, name).toBe(false)
      expect((await readClipboardOf(app)).text).toBe('before a missing file')
    }
    await button('gone.webp', '复制文件').dispatchEvent('click')
    await expect(button('gone.webp', '已复制')).toHaveCount(0)
  })

  // electron-security::CON-007
  test('an SVG that would never finish drawing ends as a file row; the window stays usable meanwhile, and the next picture still shows', async () => {
    test.setTimeout(90_000)
    writeFileSync(join(files, 'endless.svg'), endlessSvg())
    writeFileSync(join(files, 'after.svg'), svg(''))
    await openChatWith(app, page, HOSTILE)
    // Well inside the time the picture is given, the window still answers at once
    for (let i = 0; i < 5; i++) {
      const asked = Date.now()
      await page.evaluate(() => new Promise((r) => setTimeout(r, 200)))
      expect(Date.now() - asked, 'the window is not held up').toBeLessThan(2_000)
    }
    await expect(row('endless.svg')).toBeVisible({ timeout: 20_000 })
    await expect(image('after.svg')).toBeVisible({ timeout: 20_000 })

    // Opened again, the chat does not wait for it a second time
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    await expect(image('anim.gif')).toBeVisible()
    await openChatWith(app, page, HOSTILE)
    await expect(row('endless.svg')).toBeVisible({ timeout: 3_000 })
    await expect(image('after.svg')).toBeVisible({ timeout: 3_000 })
  })
})

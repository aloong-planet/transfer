// e2e: a conversation with more messages than the window draws at once (transfer-chat::REQ-020).
//
// Which messages are held and which are drawn are unit cases in src/renderer/src/message-list.test.ts. This file holds what
// they cannot show: that scrolling draws earlier ones without moving what the user reads, and that the window goes on
// answering while thousands of messages arrive.
//
// How messages arrive: quiet instances run no discovery, so the device comes from the device-list update that open-chat.ts
// sends, and incoming messages are the message events the main process sends the window.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect as expectSoon, type ElectronApplication, type Page } from '@playwright/test'
import { EVT } from '../src/shared/ipc'
import type { Message } from '../src/shared/message'
import { openChatWith } from './helpers/open-chat'
import { launchQuiet } from './helpers/quiet-launch'

// On CI's Linux machine the hidden window draws about one frame a second, and each batch of earlier messages takes a few
const expect = expectSoon.configure({ timeout: 20_000 })

const PEER = { fingerprint: 'AA:01', alias: 'Many-PC' }

let app: ElectronApplication
let page: Page
let userData: string

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'transfer-many-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'en' }))
  ;({ app, page } = await launchQuiet(userData))
  await openChatWith(app, page, PEER)
})

test.afterEach(async () => {
  await app?.close()
  rmSync(userData, { recursive: true, force: true })
})

/** Messages `from` to `to` arrive, each as its own event, as the main process sends them */
async function arrive(from: number, to: number, change: Partial<Message> = {}): Promise<void> {
  const message: Omit<Message, 'id' | 'createdAt'> = {
    type: 'text', direction: 'recv', peerFp: PEER.fingerprint, peerAlias: PEER.alias, content: null, fileName: null,
    fileSize: null, filePath: null, status: 'done', errorReason: null, transferId: null, durationMs: null, ...change
  }
  await app.evaluate(
    ({ BrowserWindow }, { channel, message, from, to }) => {
      const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!
      for (let i = from; i <= to; i++) {
        const own = message.type === 'text' ? { content: message.content ?? `message ${i}` } : { fileName: `file-${i}.bin`, fileSize: 1 }
        main.webContents.send(channel, { ...message, ...own, id: `m${i}`, createdAt: i })
      }
    },
    { channel: EVT.messageUpserted, message, from, to }
  )
}

/** Texts that arrive within one drawing of the window */
async function arriveTogether(texts: Array<Pick<Message, 'direction' | 'content' | 'createdAt'>>): Promise<void> {
  const own = { peerFp: PEER.fingerprint, peerAlias: PEER.alias }
  await app.evaluate(
    ({ BrowserWindow }, { channel, texts, own }) => {
      const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!
      for (const text of texts) {
        main.webContents.send(channel, {
          id: `m${text.createdAt}`, type: 'text', fileName: null, fileSize: null, filePath: null, status: 'done', errorReason: null,
          transferId: null, durationMs: null, ...own, ...text
        })
      }
    },
    { channel: EVT.messageUpserted, texts, own }
  )
}

const drawn = (): Promise<number> => page.getByTestId('message').count()
const message = (i: number): ReturnType<Page['getByText']> => page.getByText(`message ${i}`, { exact: true })
const top = async (i: number): Promise<number> => (await message(i).boundingBox())!.y

/** Scrolls to the very top of what is drawn, where the browser does not keep the place by itself when more is added above */
async function scrollToTop(): Promise<void> {
  await page.getByTestId('message').first().evaluate((el) => {
    let box = el.parentElement!
    while (getComputedStyle(box).overflowY !== 'auto') box = box.parentElement!
    box.scrollTop = 0
  })
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
}

test('the newest 200 are drawn, and scrolling up draws the earlier ones without moving what is read', async () => {
  await arrive(1, 1000)
  await expect(message(1000)).toBeInViewport()
  expect(await drawn()).toBe(200)

  await scrollToTop()
  await expect.poll(drawn).toBe(400)
  await expect(message(801)).toBeInViewport()
  const read = await top(801)

  // What arrives meanwhile moves nothing, and the first one drawn stays
  await arrive(1001, 1100)
  await expect(message(1100)).toBeAttached()
  expect(await drawn()).toBe(500)
  expect(await top(801)).toBeCloseTo(read, 0)

  for (const count of [700, 900, 1100]) {
    await scrollToTop()
    await expect.poll(drawn).toBe(count)
  }
  await scrollToTop()
  await expect(message(1)).toBeInViewport()

  await page.getByTitle('Jump to latest').click()
  await expect(message(1100)).toBeInViewport()
  await expect.poll(drawn).toBe(200)
})

// transfer-chat::REQ-004/AC-02, AC-03, with transfer-chat::REQ-020/AC-03
test('a message the user sends scrolls to the bottom also when others arrive with it, and those alone do not', async () => {
  await arrive(1, 150)
  await expect(message(150)).toBeInViewport()
  await scrollToTop()
  await expect(message(1)).toBeInViewport()

  // The first is drawn by itself, at once
  await arriveTogether([200, 201, 202].map((createdAt) => ({ direction: 'recv', content: `message ${createdAt}`, createdAt })))
  await expect(message(202)).toBeAttached()
  await expect(message(1)).toBeInViewport()

  await arriveTogether([
    { direction: 'recv', content: 'message 300', createdAt: 300 },
    { direction: 'sent', content: 'message 301', createdAt: 301 },
    { direction: 'recv', content: 'message 302', createdAt: 302 }
  ])
  await expect(message(302)).toBeInViewport()
  await expect(message(301)).toBeInViewport()
})

// Files sent together are often stored in the same millisecond
test('once a sent message left the conversation, a received one does not scroll to the one sent with it', async () => {
  await arrive(1, 150)
  await arriveTogether([{ direction: 'sent', content: 'one', createdAt: 200 }])
  await app.evaluate(({ BrowserWindow }, { upserted, own }) => {
    const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!
    main.webContents.send(upserted, {
      id: 'twin', type: 'text', direction: 'sent', content: 'two', createdAt: 200, fileName: null, fileSize: null, filePath: null,
      status: 'failed', errorReason: 'network', transferId: null, durationMs: null, ...own
    })
  }, { upserted: EVT.messageUpserted, own: { peerFp: PEER.fingerprint, peerAlias: PEER.alias } })
  await expect(page.getByText('two', { exact: true })).toBeInViewport()
  await scrollToTop()
  await expect(message(1)).toBeInViewport()

  // As when it is sent again and the new one still waits for its turn
  await app.evaluate(({ BrowserWindow }, removed) => {
    BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!.webContents.send(removed, 'twin')
  }, EVT.messageRemoved)
  await expect(page.getByText('two', { exact: true })).not.toBeAttached()
  await arriveTogether([{ direction: 'recv', content: 'message 300', createdAt: 300 }])
  await expect(message(300)).toBeAttached()
  await expect(message(1)).toBeInViewport()
  await expect(message(300)).not.toBeInViewport()
})

test('the messages another device sends do not move what is read, though earlier ones leave the window for them', async () => {
  await arrive(1, 1499)
  await arrive(1500, 1500, { direction: 'sent' })
  await expect(message(1500)).toBeInViewport()
  await scrollToTop()
  await expect.poll(drawn).toBe(400)
  const read = await top(1301)

  await arrive(10_001, 13_000, { peerFp: 'BB:02', peerAlias: 'Other-PC' })
  // It comes after them and not at the end, so it shows that they were taken in and scrolls nothing itself
  await arrive(1499, 1499, { content: null, type: 'file' })
  await expect(page.getByText('file-1499.bin', { exact: true })).toBeAttached()
  expect(await top(1301)).toBeCloseTo(read, 0)

  // Earlier ones did leave: scrolling up ends before the first
  await expect.poll(async () => scrollToTop().then(drawn)).toBeGreaterThan(900) // three batches
  for (let i = 0; i < 3; i++) await scrollToTop()
  expect(await drawn()).toBeLessThan(1200)
  await expect(message(1)).not.toBeAttached()
})

test('a request for 30,000 files leaves the window answering, and draws no more than others', async () => {
  const started = Date.now()
  await arrive(1, 30_000, { type: 'file', status: 'pending', transferId: 't' })
  await expect(page.getByText('file-30000.bin', { exact: true })).toBeInViewport()
  await arrive(1, 30_000, { type: 'file', status: 'rejected', transferId: 't' })
  // The last of them, so it shows once all before it were taken in
  await arrive(30_001, 30_001)
  await expect(message(30_001)).toBeInViewport()
  expect(Date.now() - started).toBeLessThan(15_000)
  expect(await drawn()).toBe(200)
})

test('long texts without a space leave the window answering, look as one text and are selected as one', async () => {
  const text = 'x'.repeat(60_000)
  const started = Date.now()
  await arrive(1, 20, { content: text })
  await arrive(21, 21)
  await expect(message(21)).toBeInViewport()
  // Drawn in one piece, each stopped the window for seconds
  expect(Date.now() - started).toBeLessThan(5000)
  expect(await drawn()).toBeLessThan(6)

  const long = page.getByTestId('message').first()
  const lines = await long.evaluate((bubble) => {
    const el = bubble.firstElementChild as HTMLElement
    const height = el.offsetHeight
    getSelection()!.selectAllChildren(el)
    const selected = getSelection()!.toString()
    const whole = el.cloneNode() as HTMLElement
    // A part of it in one piece, as drawing all of it so takes seconds
    whole.textContent = 'x'.repeat(5000)
    el.after(whole)
    const [one, count] = [whole.offsetHeight, el.childNodes.length]
    while (el.childNodes.length > 20) el.lastChild!.remove()
    const parts = el.offsetHeight
    whole.remove()
    return { height, one, parts, length: el.textContent!.length, count, selected }
  })
  expect(lines.count).toBe(240)
  expect(lines.selected === text).toBe(true)
  expect(lines.length).toBe(5000)
  expect(lines.parts).toBe(lines.one)
  expect(lines.height).toBeGreaterThan(10 * lines.parts)
})

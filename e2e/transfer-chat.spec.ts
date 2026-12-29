// e2e: a text over 32 KiB sent as a .txt file (spec transfer-chat, section E, and
// transfer-chat::REQ-006/AC-03), which icon a file name gets (transfer-chat::REQ-011/AC-01), how a waiting
// file shows (transfer-chat::REQ-012/AC-01) and a preparing one (transfer-chat::REQ-017/AC-01). The rest of
// this feature runs without Electron (chat-service, text-file, app-core.e2e); what only the real main process
// and window show is checked here.
//
// Gap: the main process's handler of CMD.cancelFile reaching ChatService.cancelFile (src/main/index.ts) has
// no case. The case for Cancel replaces that handler, and a waiting file the case could cancel for real needs
// a transfer that stopped in this instance's memory; it can be covered once a quiet instance can be made to
// hold one (transfer-chat::REQ-012/AC-06).
//
// Runs without disturbing the user: each case has its own userData, and TRANSFER_E2E_QUIET is set
// (see ui-icons.spec.ts).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { MessageStore } from '../src/main/db/messages'
import { EVT } from '../src/shared/ipc'
import type { Message } from '../src/shared/message'
import { openChatWith } from './helpers/open-chat'
import { sendToWindow } from './helpers/send-to-window'
import { launchQuiet } from './helpers/quiet-launch'

interface SentMessage {
  id: string
  type: string
  direction: string
  fileName: string | null
  filePath: string | null
  status: string
  errorReason: string | null
}

type TransferApi = {
  sendText: (args: { peerFp: string; text: string }) => Promise<void>
  listMessages: () => Promise<SentMessage[]>
  setLanguage: (language: string) => Promise<void>
  canShowUnfinishedTextFile: (messageId: string) => Promise<boolean>
  listReceivedFiles: () => Promise<unknown[]>
}

// The file is written, and named, when the text is sent: no second device is needed. The recipient
// is a fingerprint nobody has, so the send fails as offline; by then the file exists and the sent
// file message points at it, which is all this case looks at.
test('a text over 32 KiB is written to sent-texts, named in the interface language of the moment it is sent', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'transfer-longtext-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const { app, page } = await launchQuiet(userData)
  try {
    const text = '€'.repeat(12000) // 36000 bytes in 12000 characters
    const sendLongText = (): Promise<SentMessage> =>
      page.evaluate(async (t) => {
        const api = (window as unknown as { transfer: TransferApi }).transfer
        const known = new Set((await api.listMessages()).map((m) => m.id))
        await api.sendText({ peerFp: 'NOBODY', text: t })
        return (await api.listMessages()).find((m) => !known.has(m.id))!
      }, text)
    const expectWrittenAs = (sent: SentMessage, prefix: string): void => {
      expect(sent).toMatchObject({ type: 'file', status: 'failed', errorReason: 'offline' })
      expect(sent.fileName).toMatch(new RegExp(`^${prefix}_\\d+_[0-9a-f]{8}\\.txt$`))
      // userData may be reported through a symlink (macOS /var → /private/var), so compare
      // the unique folder name rather than the whole path
      expect(basename(dirname(sent.filePath!))).toBe('sent-texts')
      expect(sent.filePath).toContain(basename(userData))
      expect(readFileSync(sent.filePath!, 'utf8')).toBe(text)
    }

    expectWrittenAs(await sendLongText(), '文本')
    // The prefix follows the language at the moment of sending: switched in the same running app
    await page.evaluate(() => (window as unknown as { transfer: TransferApi }).transfer.setLanguage('en'))
    expectWrittenAs(await sendLongText(), 'text')
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// The chat is opened over seeded messages (see helpers/open-chat.ts). The one delivered text file is
// the control that the button can be found in this setup at all.
test('a text sent as a file that did not arrive can be shown in its folder while its file is there', async () => {
  const PEER = 'e2e-text-peer-fingerprint'
  const ALIAS = 'E2E Text Peer'
  const BUTTON = '打开所在文件夹'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-textfolder-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const sentTexts = join(userData, 'sent-texts')
  const elsewhere = join(userData, 'elsewhere')
  mkdirSync(sentTexts)
  mkdirSync(elsewhere)

  // [file name, folder, status, does the file exist]
  const seed: Array<[string, string, 'done' | 'failed' | 'rejected' | 'expired', boolean]> = [
    ['text_1_00000001.txt', sentTexts, 'done', true],
    ['text_2_00000002.txt', sentTexts, 'failed', true],
    ['text_3_00000003.txt', sentTexts, 'rejected', true],
    ['text_4_00000004.txt', sentTexts, 'expired', true],
    ['text_5_00000005.txt', sentTexts, 'failed', false],
    ['report.txt', elsewhere, 'failed', true]
  ]
  const store = new MessageStore(join(userData, 'messages.db'))
  seed.forEach(([name, dir, status, exists], i) => {
    if (exists) writeFileSync(join(dir, name), 'the text')
    store.insert({
      id: `e2e-text-${name}`,
      type: 'file',
      direction: 'sent',
      peerFp: PEER,
      peerAlias: ALIAS,
      content: null,
      fileName: name,
      fileSize: 8,
      filePath: join(dir, name),
      status,
      errorReason: status === 'failed' ? 'offline' : null,
      transferId: null,
      createdAt: 1_760_000_000_000 + i * 1000
    })
  })
  store.close()

  const { app, page } = await launchQuiet(userData)
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    const bubble = (name: string): ReturnType<Page['getByTestId']> =>
      page.getByTestId('file-bubble').filter({ hasText: name })
    const button = (name: string): ReturnType<Page['getByRole']> => bubble(name).getByRole('button', { name: BUTTON })

    // delivered (the ordinary rule), then the three ways a long text ends without arriving
    for (const name of ['text_1_00000001.txt', 'text_2_00000002.txt', 'text_3_00000003.txt', 'text_4_00000004.txt']) {
      await expect(button(name), name).toBeVisible()
    }
    // main has answered every bubble by now, and the page has had two frames to show the answers
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    for (const name of ['text_5_00000005.txt', 'report.txt']) {
      await expect(bubble(name), name).toBeVisible()
      await expect(button(name), name).toHaveCount(0)
    }
    // and main itself says so for the two without the button
    for (const name of ['text_5_00000005.txt', 'report.txt']) {
      const answer = await page.evaluate(
        (id) => (window as unknown as { transfer: TransferApi }).transfer.canShowUnfinishedTextFile(id),
        `e2e-text-${name}`
      )
      expect(answer, name).toBe(false)
    }
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-018/AC-01: on the desktop every delivered file shows 已送达 / Delivered, not only the last one
// (on the iPhone the words stand under the last one alone, which a desktop showing them so would match).
test('every file the desktop delivered shows 已送达 under it', async () => {
  const PEER = 'e2e-delivered-peer-fingerprint'
  const ALIAS = 'E2E Delivered Peer'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-delivered-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const store = new MessageStore(join(userData, 'messages.db'))
  const names = ['first.bin', 'second.bin']
  names.forEach((name, i) => {
    const path = join(userData, name)
    writeFileSync(path, 'bytes')
    store.insert({
      id: `e2e-delivered-${name}`,
      type: 'file',
      direction: 'sent',
      peerFp: PEER,
      peerAlias: ALIAS,
      content: null,
      fileName: name,
      fileSize: 5,
      filePath: path,
      status: 'done',
      errorReason: null,
      transferId: null,
      createdAt: 1_760_000_000_000 + i * 1000
    })
  })
  store.close()

  const { app, page } = await launchQuiet(userData)
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    for (const name of names) {
      await expect(page.getByTestId('message').filter({ hasText: name }), name).toContainText('已送达')
    }
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-007: what pasting into the message input does. The clipboard is the system's own, holding what
// Finder puts there for copied files: for each file its address and, as text, its name. The peer is nobody, so the
// sends fail as offline; which messages they make is what is looked at.
//
// macOS only: Electron has no call that puts files on the clipboard, and here osascript does it. Windows and Linux
// are not covered. Run on a developer's machine, this overwrites the real clipboard.
test('pasting copied files sends the files; pasted text stays text', async () => {
  test.skip(process.platform !== 'darwin', 'files are put on the clipboard with osascript')
  const PEER = 'e2e-paste-peer-fingerprint'
  const ALIAS = 'E2E Paste Peer'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-paste-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const files = ['报告 1.pdf', 'notes.txt', 'photo.jpg'].map((name) => join(userData, name))
  files.forEach((path) => writeFileSync(path, 'content'))
  const copyFiles = (paths: string[]): void => {
    execFileSync('osascript', ['-l', 'JavaScript', '-e', `
      ObjC.import('AppKit')
      function run(paths) {
        const items = paths.map((path) => {
          const url = $.NSURL.fileURLWithPath(path), item = $.NSPasteboardItem.alloc.init
          item.setStringForType(url.absoluteString, 'public.file-url')
          item.setStringForType(url.lastPathComponent, 'public.utf8-plain-text')
          return item
        })
        const pasteboard = $.NSPasteboard.generalPasteboard
        pasteboard.clearContents
        pasteboard.writeObjects($(items))
        // The items are handed over while the script still runs, as Finder does; one that ends at once leaves only some
        $.NSThread.sleepForTimeInterval(0.5)
      }`, ...paths])
  }

  const { app, page } = await launchQuiet(userData)
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    const input = page.locator('textarea')
    const paste = async (): Promise<void> => {
      await input.focus()
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!.webContents.paste()
      })
    }
    const sent = async (): Promise<SentMessage[]> =>
      (await page.evaluate(() => (window as unknown as { transfer: TransferApi }).transfer.listMessages()))
        .filter((m) => m.direction === 'sent')

    // The control: ordinary text goes into the input
    await app.evaluate(({ clipboard }) => clipboard.writeText('你好'))
    await paste()
    await expect(input).toHaveValue('你好')

    copyFiles(files)
    await paste()
    await expect.poll(async () => (await sent()).length).toBe(files.length)
    // The files themselves, the picture included, under their own names
    expect((await sent()).map((m) => m.filePath).sort()).toEqual([...files].sort())
    await expect(input, 'no file name among the text').toHaveValue('你好')
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-011/AC-01: which icon a file name gets, in a file bubble and on the Received Files page.
//
// What an icon draws is read from the page as the tag names of the SVG's children, in order. The three icons
// below differ in that, and the list reads the same in either theme and language. The expected lists are
// Lucide's own shapes: `file` is two paths, `file-text` is five paths, `file-archive` is five paths and a
// circle. The icon module itself is not imported here: the e2e project has no JSX setting.
//
// The chat is opened over seeded messages (see helpers/open-chat.ts). The names without a dot are `zip`, `PDF`,
// `md` and `csv`, each the whole of an extension in the table, and `README`, which matches no row. The two
// names with an extension are the control that the table still applies. One instance reads both places, so
// the seed is made once; a mismatch in either place is reported without hiding the other.
test('a file name with no extension gets the plain file icon, in a file bubble and on the Received Files page', async () => {
  const PEER = 'e2e-icon-peer-fingerprint'
  const ALIAS = 'E2E Icon Peer'
  const PLAIN = 'path,path'
  const ARCHIVE = 'path,path,path,path,path,circle'
  const DOCUMENT = 'path,path,path,path,path'
  const seed: Array<[string, string]> = [
    ['zip', PLAIN],
    ['PDF', PLAIN],
    ['md', PLAIN],
    ['csv', PLAIN],
    ['README', PLAIN],
    ['archive.zip', ARCHIVE],
    ['Report.PDF', DOCUMENT]
  ]
  const userData = mkdtempSync(join(tmpdir(), 'transfer-fileicon-e2e-'))
  // zh, so the Received Files entry below is found by its Chinese label
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const store = new MessageStore(join(userData, 'messages.db'))
  seed.forEach(([name], i) => {
    store.insert({
      id: `e2e-icon-${i}`,
      type: 'file',
      direction: 'recv',
      peerFp: PEER,
      peerAlias: ALIAS,
      content: null,
      fileName: name,
      fileSize: 1,
      filePath: join(userData, 'received', name),
      status: 'done',
      errorReason: null,
      transferId: null,
      createdAt: 1_760_000_000_000 + i * 1000
    })
  })
  store.close()

  const { app, page } = await launchQuiet(userData)
  try {
    // The whole name must match: `zip` is also part of `archive.zip`, `PDF` of `Report.PDF`
    const bubbleOf = (name: string): Locator =>
      page.getByTestId('file-bubble').filter({ has: page.getByText(name, { exact: true }) })
    const rowOf = (name: string): Locator =>
      page.locator('.tf-row').filter({ has: page.getByText(name, { exact: true }) })
    const drawnBy = (place: Locator): Promise<string> =>
      place.locator('svg').first().evaluate((svg) => Array.from(svg.children, (c) => c.localName).join(','))

    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    for (const [name, icon] of seed) {
      await expect(bubbleOf(name), name).toBeVisible()
      expect.soft(await drawnBy(bubbleOf(name)), `${name} in a file bubble`).toBe(icon)
    }

    // The main process answers an empty list until it has started, and the page asks once when it opens, so
    // the page is opened only after the main process has answered with every seeded file
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as unknown as { transfer: TransferApi }).transfer.listReceivedFiles().then((l) => l.length)
        )
      )
      .toBe(seed.length)
    await page.locator('.tf-row').filter({ hasText: '已接收文件' }).dispatchEvent('click')
    for (const [name, icon] of seed) {
      await expect(rowOf(name), name).toBeVisible()
      expect.soft(await drawnBy(rowOf(name)), `${name} on the Received Files page`).toBe(icon)
    }
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-012/AC-01: a file whose transfer has stopped keeps its bar where it stopped and says it
// waits in place of the speed. Which files go waiting is decided in chat-service (chat-service.resume.test.ts);
// this case holds the window's part: the message events the main process sends reach the bubble, and a waiting
// file is not treated as finished, so the progress it had is kept.
test('a sent file that goes waiting keeps its bar where it stopped and says it waits in place of the speed', async () => {
  const PEER = 'e2e-waiting-peer-fingerprint'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-waiting-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const { app, page } = await launchQuiet(userData)
  const message = (status: Message['status']): Message => ({
    id: 'e2e-waiting-1',
    type: 'file',
    direction: 'sent',
    peerFp: PEER,
    peerAlias: 'E2E Waiting Peer',
    content: null,
    fileName: 'video.mp4',
    fileSize: 1000,
    filePath: '/nowhere/video.mp4',
    status,
    errorReason: null,
    transferId: null,
    createdAt: Date.now(),
    durationMs: null
  })
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: 'E2E Waiting Peer' })
    const bubble = page.getByTestId('file-bubble').filter({ hasText: 'video.mp4' })

    await sendToWindow(app, EVT.messageUpserted, message('accepted'))
    await sendToWindow(app, EVT.progress, { messageId: 'e2e-waiting-1', sent: 400, total: 1000, direction: 'send', elapsedMs: 1000 })
    await expect(bubble.getByText('40%', { exact: true })).toBeVisible()
    await expect(bubble.getByTestId('file-waiting')).toHaveCount(0)

    await sendToWindow(app, EVT.messageUpserted, message('waiting'))
    await expect(bubble.getByTestId('file-waiting')).toHaveText('等待连接…')
    await expect(bubble.getByText('40%', { exact: true })).toBeVisible()
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-017/AC-01: a sent file says it is preparing while its sender reads it for its hash. When
// preparing starts and ends is decided in chat-service (chat-service.test.ts, app-core.e2e.test.ts); this case holds
// the window's part: the preparing events the main process sends reach the bubble's status line.
test('a sent file says Preparing while the main process reports it preparing, then Sending', async () => {
  const PEER = 'e2e-preparing-peer-fingerprint'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-preparing-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const { app, page } = await launchQuiet(userData)
  const message: Message = {
    id: 'e2e-preparing-1',
    type: 'file',
    direction: 'sent',
    peerFp: PEER,
    peerAlias: 'E2E Preparing Peer',
    content: null,
    fileName: 'video.mov',
    fileSize: 1000,
    filePath: '/nowhere/video.mov',
    status: 'pending',
    errorReason: null,
    transferId: null,
    createdAt: Date.now(),
    durationMs: null
  }
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: 'E2E Preparing Peer' })
    const bubble = page.getByTestId('message').filter({ hasText: 'video.mov' })

    await sendToWindow(app, EVT.messageUpserted, message)
    await sendToWindow(app, EVT.preparing, { messageIds: ['e2e-preparing-1'], preparing: true })
    await expect(bubble).toContainText('准备中…')
    await expect(bubble).not.toContainText('发送中')

    await sendToWindow(app, EVT.preparing, { messageIds: ['e2e-preparing-1'], preparing: false })
    await expect(bubble).toContainText('发送中')
    await expect(bubble).not.toContainText('准备中…')
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-012/AC-06 and Out of Scope (cancelling while transferred): only a waiting file, sent or
// received, has 取消, and pressing it asks the main process to cancel that message. What the cancel then does is
// held by chat-service.resume.test.ts, resume.integration.test.ts and app-core.e2e.test.ts, from ChatService
// on; the handler between the two is the gap named at the top of this file.
test('a waiting file has Cancel on both sides, a file in progress has none, and Cancel asks to cancel that message', async () => {
  const PEER = 'e2e-cancel-peer-fingerprint'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-cancel-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const { app, page } = await launchQuiet(userData)
  const message = (id: string, direction: Message['direction'], fileName: string, status: Message['status']): Message => ({
    id,
    type: 'file',
    direction,
    peerFp: PEER,
    peerAlias: 'E2E Cancel Peer',
    content: null,
    fileName,
    fileSize: 1000,
    filePath: direction === 'sent' ? `/nowhere/${fileName}` : null,
    status,
    errorReason: null,
    transferId: null,
    createdAt: Date.now(),
    durationMs: null
  })
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: 'E2E Cancel Peer' })
    // The channel of CMD.cancelFile (src/shared/ipc.ts); launchQuiet returned after firstWindow()
    await app.evaluate(({ ipcMain }) => {
      const g = globalThis as { cancelAsked?: string[] }
      g.cancelAsked = []
      ipcMain.removeHandler('message:cancelFile')
      ipcMain.handle('message:cancelFile', (_e, id: string) => void g.cancelAsked!.push(id))
    })
    const bubble = (name: string) => page.getByTestId('file-bubble').filter({ hasText: name })
    await sendToWindow(app, EVT.messageUpserted, message('e2e-cancel-sent', 'sent', 'sent.bin', 'waiting'))
    await sendToWindow(app, EVT.messageUpserted, message('e2e-cancel-recv', 'recv', 'recv.bin', 'waiting'))
    await sendToWindow(app, EVT.messageUpserted, message('e2e-cancel-busy', 'sent', 'busy.bin', 'accepted'))

    await expect(bubble('sent.bin').getByRole('button', { name: '取消' })).toBeVisible()
    await expect(bubble('recv.bin').getByRole('button', { name: '取消' })).toBeVisible()
    await expect(bubble('busy.bin')).toBeVisible()
    await expect(bubble('busy.bin').getByRole('button', { name: '取消' })).toHaveCount(0)

    await bubble('recv.bin').getByRole('button', { name: '取消' }).click()
    await bubble('sent.bin').getByRole('button', { name: '取消' }).click()
    await expect
      .poll(() => app.evaluate(() => (globalThis as { cancelAsked?: string[] }).cancelAsked))
      .toEqual(['e2e-cancel-recv', 'e2e-cancel-sent'])
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::REQ-014/AC-01, AC-02: which messages have 重新发送 / Resend is a rule held in src/shared/message.test.ts
// (canResend); this case holds the window's part over seeded messages (see helpers/open-chat.ts): the button shows
// on a failed text and a failed file and not on a declined text, and pressing it makes the main process remove the
// failed message and send its text again as a new message at the bottom. The peer is nobody, so the new one fails
// offline; that it is a new message is what is looked at.
test('a failed message can be sent again: it leaves the conversation and a new one is added at the bottom', async () => {
  const PEER = 'e2e-resend-peer-fingerprint'
  const ALIAS = 'E2E Resend Peer'
  const userData = mkdtempSync(join(tmpdir(), 'transfer-resend-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
  const file = join(userData, 'photo.bin')
  writeFileSync(file, 'bytes')
  const base = {
    direction: 'sent' as const,
    peerFp: PEER,
    peerAlias: ALIAS,
    transferId: null
  }
  const store = new MessageStore(join(userData, 'messages.db'))
  store.insert({ ...base, id: 'e2e-resend-text', type: 'text', content: 'hello again', fileName: null, fileSize: null, filePath: null, status: 'failed', errorReason: 'offline', createdAt: 1_760_000_000_000 })
  store.insert({ ...base, id: 'e2e-resend-file', type: 'file', content: null, fileName: 'photo.bin', fileSize: 5, filePath: file, status: 'failed', errorReason: 'network', createdAt: 1_760_000_001_000 })
  store.insert({ ...base, id: 'e2e-resend-declined', type: 'text', content: 'declined one', fileName: null, fileSize: null, filePath: null, status: 'rejected', errorReason: null, createdAt: 1_760_000_002_000 })
  store.insert({ ...base, id: 'e2e-resend-later', type: 'text', content: 'a later one', fileName: null, fileSize: null, filePath: null, status: 'done', errorReason: null, createdAt: 1_760_000_003_000 })
  store.close()

  const { app, page } = await launchQuiet(userData)
  try {
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    const message = (text: string): Locator => page.getByTestId('message').filter({ hasText: text })
    const resend = (text: string): Locator => message(text).getByRole('button', { name: '重新发送' })

    await expect(resend('hello again')).toBeVisible()
    await expect(resend('photo.bin')).toBeVisible()
    await expect(message('declined one')).toBeVisible()
    await expect(resend('declined one')).toHaveCount(0)
    await expect(resend('a later one')).toHaveCount(0)

    await resend('hello again').click()
    await expect(page.getByTestId('message').last()).toContainText('hello again')
    await expect(message('hello again')).toHaveCount(1)
    const ids = await page.evaluate(async () =>
      (await (window as unknown as { transfer: TransferApi }).transfer.listMessages())
        .filter((m) => m.type === 'text')
        .map((m) => m.id)
    )
    expect(ids).not.toContain('e2e-resend-text')
    expect(ids).toHaveLength(3)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

// transfer-chat::US-002: the copy button of a text message. One launch serves every case: none of them changes the
// messages, and each one that reads the clipboard writes its own sentinel first, or reads only what it just copied.
test.describe.serial('copying a text message', () => {
  const PEER = 'e2e-copy-text-peer-fingerprint'
  const ALIAS = 'E2E Copy Text Peer'
  const RECEIVED = 'hello from the peer'
  const FAILED = 'this one did not go'
  const SHORT = '好'
  const LINES = '第一行\n第二行'
  let userData = ''
  let app: ElectronApplication
  let page: Page

  const bubble = (text: string): Locator => page.getByTestId('message').filter({ hasText: text })
  const copyButton = (text: string): Locator => bubble(text).getByTestId('copy-text')
  const opacity = (button: Locator): Promise<string> => button.evaluate((el) => getComputedStyle(el).opacity)
  /** Puts the pointer on the window's top-left corner, over no message */
  const pointerAway = (): Promise<void> => page.mouse.move(1, 1)
  const clipboardText = (): Promise<string> => app.evaluate(({ clipboard }) => clipboard.readText())

  test.beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), 'transfer-copy-text-e2e-'))
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'zh' }))
    const file = join(userData, 'report.bin')
    writeFileSync(file, 'bytes')
    const base = { peerFp: PEER, peerAlias: ALIAS, fileName: null, fileSize: null, filePath: null, errorReason: null, transferId: null }
    const store = new MessageStore(join(userData, 'messages.db'))
    store.insert({ ...base, id: 'e2e-copy-recv', type: 'text', direction: 'recv', content: RECEIVED, status: 'done', createdAt: 1_760_000_000_000 })
    store.insert({ ...base, id: 'e2e-copy-failed', type: 'text', direction: 'sent', content: FAILED, status: 'failed', errorReason: 'offline', createdAt: 1_760_000_001_000 })
    store.insert({ ...base, id: 'e2e-copy-file', type: 'file', direction: 'sent', content: null, fileName: 'report.bin', fileSize: 5, filePath: file, status: 'done', createdAt: 1_760_000_002_000 })
    store.insert({ ...base, id: 'e2e-copy-short', type: 'text', direction: 'recv', content: SHORT, status: 'done', createdAt: 1_760_000_003_000 })
    store.insert({ ...base, id: 'e2e-copy-lines', type: 'text', direction: 'sent', content: LINES, status: 'done', createdAt: 1_760_000_004_000 })
    store.close()
    ;({ app, page } = await launchQuiet(userData))
    await openChatWith(app, page, { fingerprint: PEER, alias: ALIAS })
    await expect(bubble('第二行')).toBeVisible()
  })

  test.afterAll(async () => {
    await app?.close()
    rmSync(userData, { recursive: true, force: true })
  })

  test('a received and a failed sent text show 复制 while the pointer is over them; a file message has none', async () => {
    for (const text of [RECEIVED, FAILED]) {
      await pointerAway()
      await expect.poll(() => opacity(copyButton(text)), `${text}: hidden`).toBe('0')
      await bubble(text).hover()
      await expect.poll(() => opacity(copyButton(text)), `${text}: shown`).toBe('1')
      await expect(copyButton(text)).toHaveAttribute('title', '复制')
    }
    await pointerAway()
    await expect.poll(() => opacity(copyButton(FAILED)), 'hidden again once the pointer leaves').toBe('0')
    await expect(bubble('report.bin')).toBeVisible()
    await expect(bubble('report.bin').getByTestId('copy-text')).toHaveCount(0)
  })

  test('Tab reaches a copy button, which shows while focused, and Enter copies its text', async () => {
    await pointerAway()
    await app.evaluate(({ clipboard }) => clipboard.writeText('e2e-sentinel-tab'))
    let reached = false
    for (let i = 0; i < 60 && !reached; i++) {
      await page.keyboard.press('Tab')
      reached = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'copy-text')
    }
    expect(reached, 'a copy button got keyboard focus').toBe(true)
    const focused = page.locator('[data-testid="copy-text"]:focus')
    await expect.poll(() => opacity(focused)).toBe('1')
    // The text of the message the focused button sits in: its bubble's first child
    const owner = await focused.evaluate((el) => el.closest('[data-testid="message"]')?.firstElementChild?.textContent ?? '')
    expect([RECEIVED, FAILED, SHORT, LINES]).toContain(owner)
    await page.keyboard.press('Enter')
    await expect.poll(clipboardText).toBe(owner)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  })

  test('a bubble is as wide with its copy button showing as without it', async () => {
    const width = (): Promise<number> => bubble(SHORT).evaluate((el) => el.getBoundingClientRect().width)
    await pointerAway()
    await expect.poll(() => opacity(copyButton(SHORT))).toBe('0')
    const hidden = await width()
    await bubble(SHORT).hover()
    await expect.poll(() => opacity(copyButton(SHORT))).toBe('1')
    expect(await width()).toBe(hidden)
  })

  test('a click puts the whole text on the clipboard, line break included, and the icon turns into a check mark, then back', async () => {
    await app.evaluate(({ clipboard }) => clipboard.writeText('e2e-sentinel-click'))
    await bubble('第二行').hover()
    await copyButton('第二行').click()
    await expect.poll(clipboardText).toBe('第一行\n第二行')
    // Lucide check is one path, "M20 6 9 17l-5-5"; Lucide copy is a rect and a path
    await expect(copyButton('第二行').locator('path')).toHaveAttribute('d', 'M20 6 9 17l-5-5')
    await expect(copyButton('第二行').locator('rect')).toHaveCount(0)
    await expect(copyButton('第二行').locator('rect')).toHaveCount(1, { timeout: 5_000 })
  })
})

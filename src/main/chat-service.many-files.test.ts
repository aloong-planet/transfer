// A request may name 30,000 files (discovery::REQ-006/AC-05), and each is a message of its own. Written to the disk one by
// one, that many took the app about 20 seconds, during which it answered nothing. The store is a file here for that reason.
import { test, expect, describe, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService, type ChatServiceDeps } from './chat-service'
import { MessageStore } from './db/messages'
import { SettingsStore } from './settings'
import type { Message } from '@shared/message'
import type { FileMeta, PrepareUploadRequest } from '@shared/types'

/** Far above what one takes (under a second) and far below what 30,000 separate writes take */
const LIMIT_MS = 5000

function request(count: number): PrepareUploadRequest {
  const files = Array.from({ length: count }, (_, i): [string, FileMeta] => {
    const id = `f${i}`
    return [id, { id, fileName: `IMG_${i}.jpg`, size: 1, fileType: 'image/jpeg', sha256: 'a', resumeKey: id }]
  })
  return { info: { alias: 'Peer', version: '2.0', fingerprint: 'P' }, files: Object.fromEntries(files) }
}

describe('a request for many files', () => {
  let dir: string
  let store: MessageStore
  let shown: Message[]
  let chat: ChatService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'many-'))
    store = new MessageStore(join(dir, 'messages.db'))
    shown = []
    // Receiving uses no more of the dependencies than these
    const deps: Partial<ChatServiceDeps> = { store, settings: new SettingsStore(dir), onMessageUpserted: (m) => shown.push(m) }
    chat = new ChatService(deps as ChatServiceDeps)
  })

  afterEach(() => {
    chat.shutdown()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Runs it, and checks what it took and that every file's message was shown in its new state */
  function within(status: Message['status'], count: number, step: () => void): void {
    shown = []
    const started = performance.now()
    step()
    expect(performance.now() - started, `${status}, in ms`).toBeLessThan(LIMIT_MS)
    expect(shown).toHaveLength(count)
    expect(shown.every((m) => m.status === status)).toBe(true)
    expect(store.get(shown[count - 1].id)?.status).toBe(status)
  }

  // First, as memory that another case took and freed would hide what this one takes. It took 450 MB with a statement prepared
  // for each use, and takes some 60
  test('it takes little memory beside the messages', () => {
    const req = request(30_000)
    const before = process.memoryUsage().rss
    void chat.askUser('t', req, '')
    chat.respond('t', false)
    expect((process.memoryUsage().rss - before) / 1e6).toBeLessThan(200)
  }, 60_000)

  test('each step of it is over at once, whichever way it goes', () => {
    const count = 30_000
    const req = request(count)
    const ids = Object.keys(req.files)
    within('pending', count, () => void chat.askUser('t1', req, ''))
    within('accepted', count, () => chat.respond('t1', true))
    within('waiting', count, () => chat.handleFilesWaiting(ids, 1))
    within('accepted', count, () => chat.handleFilesResumed(ids))
    within('failed', count, () => chat.handleFilesFailed(ids, 'cancelled'))
    within('accepted', count, () => chat.handleAutoAccept(req.files, req.info))
    within('pending', count, () => void chat.askUser('t2', req, ''))
    within('rejected', count, () => chat.respond('t2', false))
  }, 300_000)

  test('so is the next start, with files asked about and files under way when the app went', () => {
    const req = request(30_000)
    chat.handleAutoAccept(req.files, req.info)
    void chat.askUser('t', req, '')
    const [accepted, asked] = [shown[0].id, shown[30_000].id]
    const next = new MessageStore(join(dir, 'messages.db'))
    const started = performance.now()
    next.interruptUnfinished()
    next.expireAllPending()
    expect(performance.now() - started).toBeLessThan(LIMIT_MS)
    expect(next.get(accepted)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
    expect(next.get(asked)?.status).toBe('expired')
    next.close()
  }, 300_000)

  // transfer-chat::REQ-014/AC-04: each file of a resend is looked for by itself
  test('the bytes kept for each file of a resend are found without reading every message', () => {
    chat.handleAutoAccept(request(30_000).files, { alias: 'Peer', version: '2.0', fingerprint: 'P' })
    store.setPartialPath(shown[0].id, '/received/f0.part')
    store.updateStatus(shown[0].id, 'failed')
    const started = performance.now()
    for (let i = 1; i < 3000; i++) expect(store.findKept('P', `f${i}`, 'a', 1)).toBeNull()
    expect(performance.now() - started).toBeLessThan(LIMIT_MS)
    expect(store.findKept('P', 'f0', 'a', 1)?.id).toBe(shown[0].id)
  }, 60_000)

  test('a request that cannot be stored whole leaves nothing behind', () => {
    const req = request(3)
    req.files['f2'].size = {} as unknown as number // the store takes no such value
    expect(() => chat.askUser('t', req, '')).toThrow()
    expect(() => chat.handleAutoAccept(req.files, req.info)).toThrow()
    expect(shown).toEqual([])
    expect(store.list()).toEqual([])
    // and the store goes on
    void chat.askUser('t', request(2), '')
    expect(store.list()).toHaveLength(2)
  })

  test.each([
    ['declined', 'rejected', (id: string) => chat.respond(id, false)],
    ['replaced or left without an answer', 'expired', (id: string) => chat.expireAsk(id)]
  ] as const)('a request that was %s is over: nothing said of its files later changes them', (_, status, end) => {
    void chat.askUser('t', request(1), '')
    end('t')
    chat.handleFilesFailed(['f0'], 'interrupted')
    chat.handleFileDone('f0', '/received/IMG_0.jpg')
    expect(store.list().map((m) => m.status)).toEqual([status])
  })

  test('a request that ends leaves the files of a later one with the same ids alone', () => {
    void chat.askUser('t1', request(1), '')
    void chat.askUser('t2', request(1), '')
    const [first, second] = shown.map((m) => m.id)
    chat.respond('t1', false)
    chat.respond('t2', true)
    chat.handleFileDone('f0', '/received/IMG_0.jpg')
    expect([first, second].map((id) => store.get(id)?.status)).toEqual(['rejected', 'done'])
  })
})

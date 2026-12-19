// The conversation side of resuming (transfer-chat::REQ-012, REQ-016/AC-02, AC-04): a sent file whose
// connection broke waits, is retried by itself every round, and ends by what the receiver answers; a
// received file follows what the receiver's transfer layer reports. The transfer layer is a fake here;
// resume.integration.test.ts drives the real one.
import { test, expect, describe, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService } from './chat-service'
import { MessageStore } from './db/messages'
import { SettingsStore } from './settings'
import type { ProgressPayload } from '@shared/ipc'
import type { CancelResult, FileOutcome, HeldResult, SendResult, SendTarget, SendTextResult } from './transfer/http-client'

const LIMIT = 24 * 60 * 60_000

describe('a sent file that waits (transfer-chat::REQ-012)', () => {
  let store: MessageStore
  let dir: string
  let chat: ChatService
  let clock: number
  let online: boolean
  let timers: Array<() => void>
  let log: string[]
  /** what each attachment send gives, in order */
  let sends: Array<SendResult | Promise<SendResult>>
  let texts: SendTextResult[]
  let held: Array<HeldResult | Promise<HeldResult>>
  let uploads: Array<FileOutcome | Promise<FileOutcome>>
  /** what the receiver answers each DELETE upload */
  let cancels: CancelResult[]
  let progress: ProgressPayload[]
  /** what the check of a file's original answers */
  let unreadable: string | null | Promise<string | null>

  const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
  /** Runs the retry round that is due, and lets it settle */
  async function round(): Promise<void> {
    const due = timers.splice(0)
    for (const fn of due) fn()
    for (let i = 0; i < 5; i++) await tick()
  }
  const stopped = (fileId: string): SendResult => ({
    kind: 'stopped',
    sessionId: 'S1',
    files: [{ fileId, token: 'T1', outcome: { kind: 'waiting' } }]
  })

  beforeEach(() => {
    store = new MessageStore(':memory:', () => clock)
    dir = mkdtempSync(join(tmpdir(), 'csr-'))
    clock = 1_000_000
    online = true
    timers = []
    log = []
    sends = []
    texts = []
    held = []
    uploads = []
    cancels = []
    progress = []
    unreadable = null
    chat = new ChatService({
      store,
      settings: new SettingsStore(dir),
      sender: {
        sendFiles: async (_t, files, onProgress, onAccepted) => {
          log.push(`files:${files.map((f) => f.path).join(',')}`)
          onAccepted?.()
          onProgress?.(files[0].id, 400, 1000)
          const next = sends.shift() ?? { kind: 'done', sessionId: 'S', sent: files.map((f) => f.id) }
          const res = await next
          // the fake answers with the message id of the first file as the fileId
          if (res.kind === 'stopped') return { ...res, files: res.files.map((f, i) => ({ ...f, fileId: files[i].id })) }
          return res
        },
        sendText: async (_t, text) => {
          log.push(`text:${text}`)
          return texts.shift() ?? { kind: 'done' }
        },
        queryOffset: async (_t, sessionId, _fileId, token) => {
          log.push(`head:${sessionId}:${token}`)
          return held.shift() ?? { kind: 'unreachable', message: 'ECONNREFUSED' }
        },
        uploadFrom: async (_t, _s, _fileId, _token, path, offset, onProgress) => {
          log.push(`upload:${path}@${offset}`)
          onProgress?.(offset + 100, 1000)
          return uploads.shift() ?? { kind: 'done' }
        },
        cancelUpload: async (_t, sessionId, fileId, token) => {
          log.push(`delete:${sessionId}:${fileId}:${token}`)
          return cancels.shift() ?? { kind: 'unreachable', message: 'ECONNREFUSED' }
        }
      },
      cancelReceived: async () => false,
      resolvePeer: (fp) =>
        online
          ? { target: { address: '1.1.1.1', port: 1, protocol: 'https', fingerprint: fp } as SendTarget, alias: `Dev-${fp}`, textsAlongsideFiles: true }
          : null,
      isReceiveDirWritable: () => true,
      isDirectory: () => false,
      sourceError: async () => unreadable,
      writeTextFile: async () => {
        throw new Error('unused')
      },
      onMessageUpserted: () => {},
      onProgress: (p) => progress.push(p),
      now: () => clock,
      waitMaxMs: LIMIT,
      setTimer: (fn) => {
        timers.push(fn)
        return {
          clear: () => {
            const i = timers.indexOf(fn)
            if (i >= 0) timers.splice(i, 1)
          }
        }
      }
    })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('the file shows waiting, and the next attachment to that device goes out at once (AC-01, REQ-016/AC-02)', async () => {
    sends = [stopped('x')]
    const [first] = await chat.sendFiles('P', ['/a.bin'])
    expect(first).toMatchObject({ status: 'waiting' })
    const [second] = await chat.sendFiles('P', ['/b.bin'])
    expect(second.status).toBe('done')
    expect(log).toEqual(['files:/a.bin', 'files:/b.bin'])
  })

  test('a text refused as busy during that send is sent again once the send goes waiting (REQ-016/AC-04)', async () => {
    let finish: (r: SendResult) => void = () => {}
    sends = [new Promise<SendResult>((r) => (finish = r))]
    const file = chat.sendFiles('P', ['/a.bin'])
    await tick()
    texts = [{ kind: 'busy' }]
    const text = chat.sendText('P', 'hi')
    await tick()
    finish(stopped('x'))
    await file
    expect((await text).status).toBe('done')
    expect(log).toEqual(['files:/a.bin', 'text:hi', 'text:hi'])
  })

  test('while the device is offline nothing is asked; once it is back the file continues from the bytes held, its progress going on from there (AC-02)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    online = false
    await round()
    expect(log).toEqual(['files:/a.bin'])
    expect(store.get(msg.id)?.status).toBe('waiting')

    online = true
    clock += 1000
    held = [{ kind: 'held', offset: 400 }]
    await round()
    expect(log).toEqual(['files:/a.bin', 'head:S1:T1', 'upload:/a.bin@400'])
    expect(store.get(msg.id)?.status).toBe('done')
    expect(progress.filter((p) => p.messageId === msg.id).map((p) => p.sent)).toEqual([400, 500])
    await round()
    expect(log).toHaveLength(3)
  })

  test.each([
    { answer: { kind: 'unreachable', message: 'ECONNREFUSED' } as HeldResult, why: 'cannot be reached' },
    { answer: { kind: 'status', status: 409 } as HeldResult, why: 'is busy with another request (AC-04)' },
    { answer: { kind: 'status', status: 403 } as HeldResult, why: 'refuses this address' }
  ])('when the receiver $why the file goes on waiting and is asked about again', async ({ answer }) => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    held = [answer, { kind: 'held', offset: 0 }]
    await round()
    expect(store.get(msg.id)?.status).toBe('waiting')
    await round()
    expect(store.get(msg.id)?.status).toBe('done')
  })

  test.each([
    { status: 410, reason: 'cancelled', why: 'the receiver cancelled it (AC-06)' },
    { status: 404, reason: 'interrupted', why: 'the receiver no longer knows it (AC-07)' }
  ])('the file fails as $reason when $why', async ({ status, reason }) => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    held = [{ kind: 'status', status }]
    await round()
    expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: reason })
    await round()
    expect(log.filter((l) => l.startsWith('head:'))).toHaveLength(1)
  })

  test('a file that waited 24 hours fails as interrupted (AC-05)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    online = false
    clock += LIMIT - 1
    await round()
    expect(store.get(msg.id)?.status).toBe('waiting')
    clock += 1
    await round()
    expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
  })

  test('a file that breaks again while continuing waits again, its 24 hours counted from the new stop', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    clock += 1000
    held = [{ kind: 'held', offset: 400 }]
    uploads = [{ kind: 'waiting' }]
    await round()
    expect(store.get(msg.id)?.status).toBe('waiting')
    online = false
    clock += LIMIT - 1
    await round()
    expect(store.get(msg.id)?.status).toBe('waiting')
  })

  test.each([
    { code: 'ENOENT', reason: 'file-missing', why: 'is gone' },
    { code: 'EACCES', reason: 'no-permission', why: 'can no longer be read' }
  ])('a file whose original $why fails as the local file does, and its receiver is not asked (section B)', async ({ code, reason }) => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    unreadable = code
    held = [{ kind: 'held', offset: 400 }]
    await round()
    expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: reason })
    expect(log).toEqual(['files:/a.bin'])
  })

  test('a file whose original goes while it is being continued fails as the local file does (section B)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    held = [{ kind: 'held', offset: 400 }]
    uploads = [{ kind: 'failed', message: 'ENOENT', code: 'ENOENT' }]
    await round()
    expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'file-missing' })
  })

  test('a file whose upload goes on again when its 24 hours pass is not cut short (AC-05)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    let finish: (o: FileOutcome) => void = () => {}
    clock += LIMIT - 60_000
    held = [{ kind: 'held', offset: 400 }]
    uploads = [new Promise<FileOutcome>((r) => (finish = r))]
    await round()
    expect(store.get(msg.id)?.status).toBe('accepted')
    clock += 120_000
    await round()
    expect(store.get(msg.id)?.status).toBe('accepted')
    finish({ kind: 'done' })
    for (let i = 0; i < 5; i++) await tick()
    expect(store.get(msg.id)).toMatchObject({ status: 'done', errorReason: null })
  })

  test.each(['checking its original', 'asking its receiver'])(
    'a file whose 24 hours pass while its resume is still %s stays failed, and is not uploaded (AC-05)',
    async (step) => {
      sends = [stopped('x')]
      const [msg] = await chat.sendFiles('P', ['/a.bin'])
      let finish: () => void = () => {}
      if (step === 'checking its original') unreadable = new Promise((r) => (finish = () => r(null)))
      held = [
        step === 'asking its receiver'
          ? new Promise<HeldResult>((r) => (finish = () => r({ kind: 'held', offset: 400 })))
          : { kind: 'held', offset: 400 }
      ]
      clock += LIMIT - 1000
      await round()
      clock += 5000
      await round()
      expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
      finish()
      for (let i = 0; i < 5; i++) await tick()
      expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
      expect(log.filter((l) => l.startsWith('upload:'))).toEqual([])
    }
  )

  test.each(['checking its original', 'asking its receiver', 'uploading'])(
    'after shutdown no retry round is left, and a file still %s writes nothing once the store is closed',
    async (step) => {
      sends = [stopped('x'), stopped('y')]
      await chat.sendFiles('P', ['/a.bin'])
      let finish: () => void = () => {}
      if (step === 'checking its original') unreadable = new Promise((r) => (finish = () => r('ENOENT')))
      if (step === 'asking its receiver') held = [new Promise((r) => (finish = () => r({ kind: 'status', status: 410 })))]
      if (step === 'uploading') {
        held = [{ kind: 'held', offset: 400 }]
        uploads = [new Promise((r) => (finish = () => r({ kind: 'done' })))]
      }
      await round()
      await chat.sendFiles('Q', ['/b.bin'])
      expect(timers).toHaveLength(1)

      chat.shutdown()
      expect(timers).toEqual([])
      store.close()
      finish()
      for (let i = 0; i < 5; i++) await tick()
      expect(timers).toEqual([]) // nor once the resume has ended
      store = new MessageStore(':memory:') // for afterEach to close
    }
  )

  test('of a send that stopped, a file that arrived is delivered and one refused fails', async () => {
    sends = [
      {
        kind: 'stopped',
        sessionId: 'S1',
        files: [
          { fileId: 'a', token: 'Ta', outcome: { kind: 'done' } },
          { fileId: 'b', token: 'Tb', outcome: { kind: 'waiting' } },
          { fileId: 'c', token: 'Tc', outcome: { kind: 'failed', message: 'upload status 500', status: 500 } }
        ]
      }
    ]
    const msgs = await chat.sendFiles('P', ['/a.bin', '/b.bin', '/c.bin'])
    expect(msgs.map((m) => [m.status, m.errorReason])).toEqual([
      ['done', null],
      ['waiting', null],
      ['failed', 'peer-error']
    ])
  })

  test('a sent file is stored as accepted while it is transferred, so a restart shows it interrupted (AC-07)', async () => {
    let finish: (r: SendResult) => void = () => {}
    sends = [new Promise<SendResult>((r) => (finish = r))]
    const file = chat.sendFiles('P', ['/a.bin'])
    await tick()
    const [m] = store.list()
    expect(m.status).toBe('accepted')
    chat.onStartup()
    expect(store.get(m.id)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
    finish({ kind: 'done', sessionId: 'S', sent: [] })
    await file
  })

  test.each([204, 404])(
    'a file the user cancels while it waits ends as cancelled at once; the receiver is told once it is reachable, until it answers %i (AC-06)',
    async (status) => {
      sends = [stopped('x')]
      const [msg] = await chat.sendFiles('P', ['/a.bin'])
      online = false
      expect(await chat.cancelFile(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
      expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
      await round()
      expect(log).toEqual(['files:/a.bin'])
      online = true
      cancels = [{ kind: 'unreachable', message: 'ECONNREFUSED' }, { kind: 'status', status: 409 }, { kind: 'status', status }]
      await round()
      await round()
      await round()
      await round()
      expect(log).toEqual(['files:/a.bin', `delete:S1:${msg.id}:T1`, `delete:S1:${msg.id}:T1`, `delete:S1:${msg.id}:T1`])
      expect(timers).toEqual([])
      expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    }
  )

  test('a file being uploaded again has no cancel: it goes on and is delivered (Out of Scope: cancelling while transferred)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    let finish: (o: FileOutcome) => void = () => {}
    held = [{ kind: 'held', offset: 400 }]
    uploads = [new Promise<FileOutcome>((r) => (finish = r))]
    await round()
    expect(store.get(msg.id)?.status).toBe('accepted')
    expect(await chat.cancelFile(msg.id)).toBeNull()
    finish({ kind: 'done' })
    for (let i = 0; i < 5; i++) await tick()
    expect(store.get(msg.id)?.status).toBe('done')
    await round()
    expect(log.filter((l) => l.startsWith('delete:'))).toEqual([])
  })

  test.each(['checking its original', 'asking its receiver'])(
    'a file cancelled while its resume is still %s is not uploaded, and its receiver is told (AC-06)',
    async (step) => {
      sends = [stopped('x')]
      const [msg] = await chat.sendFiles('P', ['/a.bin'])
      let finish: () => void = () => {}
      if (step === 'checking its original') unreadable = new Promise((r) => (finish = () => r(null)))
      held = [
        step === 'asking its receiver'
          ? new Promise<HeldResult>((r) => (finish = () => r({ kind: 'held', offset: 400 })))
          : { kind: 'held', offset: 400 }
      ]
      await round()
      await chat.cancelFile(msg.id)
      finish()
      for (let i = 0; i < 5; i++) await tick()
      expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
      cancels = [{ kind: 'status', status: 204 }]
      await round()
      expect(log.filter((l) => l.startsWith('upload:'))).toEqual([])
      expect(log.filter((l) => l.startsWith('delete:'))).toEqual([`delete:S1:${msg.id}:T1`])
    }
  )

  test('telling the receiver of a cancel stops once the file\'s 24 hours from its stop are over (AC-05)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    online = false
    await chat.cancelFile(msg.id)
    clock += LIMIT - 1
    await round()
    expect(timers).toHaveLength(1)
    clock += 1
    await round()
    expect(timers).toEqual([])
  })
})

describe('a received file that waits (transfer-chat::REQ-012)', () => {
  let store: MessageStore
  let dir: string
  let chat: ChatService
  /** the fileIds the receiver's transfer layer was asked to cancel, and what it answers */
  let cancelledHere: string[]
  let layerCancels: boolean

  beforeEach(() => {
    store = new MessageStore(':memory:')
    dir = mkdtempSync(join(tmpdir(), 'csr-'))
    cancelledHere = []
    layerCancels = true
    chat = new ChatService({
      store,
      settings: new SettingsStore(dir),
      sender: {
        sendFiles: async () => ({ kind: 'busy' }),
        sendText: async () => ({ kind: 'busy' }),
        queryOffset: async () => ({ kind: 'unreachable', message: 'unused' }),
        uploadFrom: async () => ({ kind: 'failed', message: 'unused' }),
        cancelUpload: async () => ({ kind: 'unreachable', message: 'unused' })
      },
      cancelReceived: async (fileId) => {
        cancelledHere.push(fileId)
        return layerCancels
      },
      resolvePeer: () => null,
      isReceiveDirWritable: () => true,
      isDirectory: () => false,
      sourceError: async () => null,
      writeTextFile: async () => '',
      onMessageUpserted: () => {},
      setTimer: () => ({ clear: () => {} })
    })
  })

  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('it waits when its transfer stops, is received again when it continues, and fails as the transfer layer says', () => {
    chat.handleAutoAccept(
      {
        f1: { id: 'f1', fileName: 'a.bin', size: 10, fileType: 'application/octet-stream' },
        f2: { id: 'f2', fileName: 'b.bin', size: 10, fileType: 'application/octet-stream' }
      },
      { alias: 'Peer', version: '2.0', fingerprint: 'P' }
    )
    const byName = (n: string) => store.list().find((m) => m.fileName === n)!
    const [a, b] = [byName('a.bin'), byName('b.bin')]
    chat.handleFilesWaiting(['f1', 'f2'], 5000)
    expect([store.get(a.id)?.status, store.get(b.id)?.status]).toEqual(['waiting', 'waiting'])
    chat.handleFilesResumed(['f1'])
    expect(store.get(a.id)?.status).toBe('accepted')
    chat.handleFileFailed('f2', 'cancelled')
    expect(store.get(b.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
  })
  test('the user cancelling a waiting file ends it as cancelled once the transfer layer dropped it; a file not waiting is left alone (AC-06)', async () => {
    chat.handleAutoAccept(
      {
        f1: { id: 'f1', fileName: 'a.bin', size: 10, fileType: 'application/octet-stream' },
        f2: { id: 'f2', fileName: 'b.bin', size: 10, fileType: 'application/octet-stream' },
        f3: { id: 'f3', fileName: 'c.bin', size: 10, fileType: 'application/octet-stream' }
      },
      { alias: 'Peer', version: '2.0', fingerprint: 'P' }
    )
    const byName = (n: string) => store.list().find((m) => m.fileName === n)!
    const [a, b, c] = [byName('a.bin'), byName('b.bin'), byName('c.bin')]
    chat.handleFilesWaiting(['f1', 'f3'], 5000)
    expect(await chat.cancelFile(a.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    expect(cancelledHere).toEqual(['f1'])
    expect(await chat.cancelFile(b.id)).toBeNull()
    expect(store.get(b.id)?.status).toBe('accepted')
    // the transfer layer found it no longer waiting (its transfer continued meanwhile)
    layerCancels = false
    expect(await chat.cancelFile(c.id)).toBeNull()
    expect(cancelledHere).toEqual(['f1', 'f3'])
    expect(store.get(c.id)?.status).toBe('waiting')
  })
})

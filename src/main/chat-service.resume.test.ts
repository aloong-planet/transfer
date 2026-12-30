// The conversation side of resuming (transfer-chat::REQ-012, REQ-016/AC-02, AC-04): a sent file whose
// connection broke waits, is retried by itself every round, and ends by what the receiver answers; a
// received file follows what the receiver's transfer layer reports. The transfer layer is a fake here;
// resume.integration.test.ts drives the real one.
// Gap: a sent file's stopped_at is cleared when it continues, but nothing reads that column of a sent
// message (only kept bytes of received files are read back), so no case here can see it. Add one when
// a reader of a sent file's stop exists.
import { test, expect, describe, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatService } from './chat-service'
import { MessageStore } from './db/messages'
import { SettingsStore } from './settings'
import type { ProgressPayload } from '@shared/ipc'
import type { Message } from '@shared/message'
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
  let texts: Array<SendTextResult | Promise<SendTextResult>>
  /** the resumeKey of every file sent, in order */
  let keys: Array<string | undefined>
  /** ids of the messages removed from the conversation */
  let removed: string[]
  let held: Array<HeldResult | Promise<HeldResult>>
  let uploads: Array<FileOutcome | Promise<FileOutcome>>
  /** what the receiver answers each DELETE upload */
  let cancels: Array<CancelResult | Promise<CancelResult>>
  let progress: ProgressPayload[]
  /** what the check of a file's original answers */
  let unreadable: string | null | Promise<string | null>
  /** the indexes of the files the receiver accepts; null: all of them */
  let acceptOnly: number[] | null
  /** runs while the files go out: `ended` reports the end of the file at an index, as the transfer layer does */
  let midSend: ((send: { ids: string[]; ended: (i: number, outcome: FileOutcome) => void }) => Promise<void>) | null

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
    keys = []
    removed = []
    held = []
    uploads = []
    cancels = []
    progress = []
    unreadable = null
    acceptOnly = null
    midSend = null
    chat = mkChat()
  })

  /** A ChatService over this test's store and fakes: a second one is the app started again */
  function mkChat(): ChatService {
    return new ChatService({
      store,
      settings: new SettingsStore(dir),
      sender: {
        sendFiles: async (_t, files, onProgress, onAccepted, _onPrepared, onFileEnded) => {
          log.push(`files:${files.map((f) => f.path).join(',')}`)
          keys.push(...files.map((f) => f.resumeKey))
          onAccepted?.(files.filter((_f, i) => acceptOnly?.includes(i) ?? true).map((f) => f.id))
          onProgress?.(files[0].id, 400, 1000)
          await midSend?.({
            ids: files.map((f) => f.id),
            ended: (i, outcome) => onFileEnded?.('S1', { fileId: files[i].id, token: `T${i}`, outcome })
          })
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
      cancelReceived: async () => null,
      rememberCancel: () => {},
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
      onMessageRemoved: (id) => removed.push(id),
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
  }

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

  test('many waiting files continue ten at a time, and do not all ask a receiver that is still away (REQ-018/AC-04, AC-05)', async () => {
    const paths = Array.from({ length: 25 }, (_, i) => `/${i}.bin`)
    sends = [{ kind: 'stopped', sessionId: 'S1', files: paths.map((_, i) => ({ fileId: 'x', token: `T${i}`, outcome: { kind: 'waiting' } })) }]
    const msgs = await chat.sendFiles('P', paths)
    const statuses = (): Set<string | undefined> => new Set(msgs.map((m) => store.get(m.id)?.status))
    const count = (what: string): number => log.filter((l) => l.startsWith(what)).length
    await round()
    expect(count('head:')).toBeLessThan(20)
    expect(statuses()).toEqual(new Set(['waiting']))

    held = paths.map(() => ({ kind: 'held', offset: 0 }))
    const finish: Array<() => void> = []
    uploads = paths.map(() => new Promise<FileOutcome>((r) => finish.push(() => r({ kind: 'done' }))))
    await round()
    expect(count('upload:')).toBe(10)
    finish[0]()
    for (let i = 0; i < 5; i++) await tick()
    expect(count('upload:')).toBe(11)
    for (const end of finish) end()
    for (let i = 0; i < 20; i++) await tick()
    expect(count('upload:')).toBe(25)
    expect(statuses()).toEqual(new Set(['done']))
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

  test.each([
    ['delivered', { kind: 'done' }, { status: 'done', errorReason: null }],
    ['failed', { kind: 'failed', message: 'upload status 500', status: 500 }, { status: 'failed', errorReason: 'peer-error' }],
    ['waiting', { kind: 'waiting' }, { status: 'waiting', errorReason: null }]
  ] as const)(
    'a file shows it %s as soon as its own upload ends, while another file of the send still goes out (transfer-chat::REQ-018/AC-01)',
    async (_case, outcome, shown) => {
      let release: () => void = () => {}
      let during: Array<Partial<Message>> = []
      midSend = async ({ ids, ended }) => {
        ended(0, outcome)
        during = ids.map((id) => store.get(id)!)
        await new Promise<void>((r) => (release = r))
      }
      sends = [{ kind: 'stopped', sessionId: 'S1', files: [{ fileId: 'a', token: 'T0', outcome }, { fileId: 'b', token: 'T1', outcome: { kind: 'done' } }] }]
      const sending = chat.sendFiles('P', ['/a.bin', '/b.bin'])
      await tick()
      expect(during.map((m) => ({ status: m.status, errorReason: m.errorReason }))).toEqual([shown, { status: 'accepted', errorReason: null }])
      release()
      expect((await sending).map((m) => ({ status: m.status, errorReason: m.errorReason }))).toEqual([shown, { status: 'done', errorReason: null }])
    }
  )

  test('a file the receiver did not accept shows declined at its answer, and stays declined when the send ends (transfer-chat::REQ-018/AC-03)', async () => {
    acceptOnly = [0]
    let during: Array<Partial<Message>> = []
    midSend = async ({ ids }) => {
      during = ids.map((id) => store.get(id)!)
    }
    sends = [{ kind: 'done', sessionId: 'S1', sent: [] }]
    const msgs = await chat.sendFiles('P', ['/a.bin', '/b.bin'])
    expect(during.map((m) => m.status)).toEqual(['accepted', 'rejected'])
    expect(msgs.map((m) => m.status)).toEqual(['done', 'rejected'])
  })

  test('a file shown waiting while its send still goes out can be cancelled, and stays cancelled when the send ends (transfer-chat::REQ-012/AC-06, REQ-018/AC-01)', async () => {
    let cancelled: Message | null = null
    midSend = async ({ ids, ended }) => {
      ended(0, { kind: 'waiting' })
      cancelled = await chat.cancelFile(ids[0])
    }
    sends = [{ kind: 'stopped', sessionId: 'S1', files: [{ fileId: 'a', token: 'T0', outcome: { kind: 'waiting' } }, { fileId: 'b', token: 'T1', outcome: { kind: 'done' } }] }]
    const msgs = await chat.sendFiles('P', ['/a.bin', '/b.bin'])
    expect(cancelled).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    expect(msgs.map((m) => [m.status, m.errorReason])).toEqual([
      ['failed', 'cancelled'],
      ['done', null]
    ])
    // it is not continued: only its cancel is told
    online = true
    await round()
    expect(log.filter((l) => l.startsWith('head:'))).toEqual([])
  })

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

  test('a sent file is stored as accepted while it is transferred, so a restart shows it interrupted; one of the send already delivered stays delivered (AC-07, REQ-018/AC-01)', async () => {
    let finish: (r: SendResult) => void = () => {}
    sends = [new Promise<SendResult>((r) => (finish = r))]
    midSend = async ({ ended }) => ended(0, { kind: 'done' })
    const file = chat.sendFiles('P', ['/a.bin', '/b.bin'])
    await tick()
    const byName = (name: string): Message => store.list().find((m) => m.fileName === name)!
    const [a, b] = [byName('a.bin'), byName('b.bin')]
    expect([a.status, b.status]).toEqual(['done', 'accepted'])
    chat.onStartup()
    expect(store.get(a.id)).toMatchObject({ status: 'done' })
    expect(store.get(b.id)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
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

  test.each([
    [LIMIT - 1, true],
    [LIMIT, false]
  ])(
    'a cancel its receiver is yet to be told is kept across a restart of this app: %i ms after the stop it is told, once (AC-06, AC-05)',
    async (elapsed, told) => {
      sends = [stopped('x')]
      const [msg] = await chat.sendFiles('P', ['/a.bin'])
      online = false
      await chat.cancelFile(msg.id)
      const restart = (): void => {
        chat.shutdown()
        timers = []
        chat = mkChat()
        chat.onStartup()
      }
      clock += elapsed
      restart()
      online = true
      cancels = [{ kind: 'status', status: 204 }]
      await round()
      const deletes = told ? [`delete:S1:${msg.id}:T1`] : []
      expect(log.filter((l) => l.startsWith('delete:'))).toEqual(deletes)
      // a cancel the receiver has, or past its 24 hours, is not told after the next start
      restart()
      await round()
      expect(log.filter((l) => l.startsWith('delete:'))).toEqual(deletes)
      expect(store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    }
  )

  test.each([
    [LIMIT - 1, true],
    [LIMIT, false]
  ])(
    'a cancelled file sent again while its device is offline still has its receiver told after a restart, %i ms after its stop (AC-06, AC-05)',
    async (elapsed, told) => {
      sends = [stopped('x')]
      const [msg] = await chat.sendFiles('P', ['/a.bin'])
      online = false
      await chat.cancelFile(msg.id)
      clock += 1000
      expect(await chat.resend(msg.id)).toMatchObject({ status: 'failed', errorReason: 'offline' })
      const restart = (): void => {
        chat.shutdown()
        timers = []
        chat = mkChat()
        chat.onStartup()
      }
      clock += elapsed - 1000
      restart()
      online = true
      cancels = [{ kind: 'status', status: 204 }]
      await round()
      const deletes = told ? [`delete:S1:${msg.id}:T1`] : []
      expect(log.filter((l) => l.startsWith('delete:'))).toEqual(deletes)
      // told: not again after the next start
      restart()
      await round()
      expect(log.filter((l) => l.startsWith('delete:'))).toEqual(deletes)
    }
  )

  test('a cancelled file sent again, which waits and is cancelled too, has both its receivers told after a restart (AC-06)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    online = false
    await chat.cancelFile(msg.id)
    online = true
    sends = [stopped('y')]
    const again = await chat.resend(msg.id)
    expect(again).toMatchObject({ status: 'waiting' })
    await chat.cancelFile(again!.id)
    chat.shutdown()
    timers = []
    chat = mkChat()
    chat.onStartup()
    cancels = [{ kind: 'status', status: 204 }, { kind: 'status', status: 204 }]
    await round()
    expect(log.filter((l) => l.startsWith('delete:')).sort()).toEqual([`delete:S1:${msg.id}:T1`, `delete:S1:${again!.id}:T1`].sort())
  })

  test('a cancelled file sent again while another attachment to its device is still going keeps its cancel through a quit (AC-06)', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    online = false
    await chat.cancelFile(msg.id)
    online = true
    sends = [new Promise<SendResult>(() => {})]
    void chat.sendFiles('P', ['/b.bin'])
    await tick()
    void chat.resend(msg.id)
    await tick()
    chat.shutdown()
    timers = []
    chat = mkChat()
    chat.onStartup()
    cancels = [{ kind: 'status', status: 204 }]
    await round()
    expect(log.filter((l) => l.startsWith('delete:'))).toEqual([`delete:S1:${msg.id}:T1`])
  })

  test('the answer to telling a cancel that comes after the app quit writes nothing: the cancel is still kept', async () => {
    sends = [stopped('x')]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    online = false
    await chat.cancelFile(msg.id)
    online = true
    let answer: (r: CancelResult) => void = () => {}
    cancels = [new Promise<CancelResult>((r) => (answer = r))]
    await round()
    expect(log.filter((l) => l.startsWith('delete:'))).toEqual([`delete:S1:${msg.id}:T1`])
    chat.shutdown()
    answer({ kind: 'status', status: 204 })
    for (let i = 0; i < 5; i++) await tick()
    expect(store.listCancels().map((c) => c.upload.fileId)).toEqual([msg.id])
  })

  // ── Resending a failed message (transfer-chat::REQ-014) ──
  test('a failed text sent again is removed, and goes again as a new message after the texts already queued for that device (AC-02)', async () => {
    texts = [{ kind: 'error', message: 'refused', code: 'ECONNREFUSED' }]
    const failed = await chat.sendText('P', 'hi')
    expect(failed.status).toBe('failed')
    let finish: (r: SendTextResult) => void = () => {}
    texts = [new Promise<SendTextResult>((r) => (finish = r))]
    clock += 1
    const queued = chat.sendText('P', 'queued')
    await tick()
    clock += 1
    const again = chat.resend(failed.id)
    await tick()
    expect(store.get(failed.id)).toBeNull()
    expect(removed).toEqual([failed.id])
    expect(log).toEqual(['text:hi', 'text:queued'])
    finish({ kind: 'done' })
    await queued
    expect(await again).toMatchObject({ type: 'text', content: 'hi', status: 'done' })
    expect(log).toEqual(['text:hi', 'text:queued', 'text:hi'])
    expect(store.list().map((m) => m.content)).toEqual(['queued', 'hi'])
  })

  test('a failed file sent again carries its resumeKey, after the attachments already queued for that device (AC-02, AC-04)', async () => {
    sends = [{ kind: 'error', message: 'refused', code: 'ECONNREFUSED' }]
    const [failed] = await chat.sendFiles('P', ['/a.bin'])
    expect(failed.status).toBe('failed')
    let finish: (r: SendResult) => void = () => {}
    sends = [new Promise<SendResult>((r) => (finish = r))]
    clock += 1
    const queued = chat.sendFiles('P', ['/b.bin'])
    await tick()
    clock += 1
    const again = chat.resend(failed.id)
    await tick()
    expect(removed).toEqual([failed.id])
    expect(log).toEqual(['files:/a.bin', 'files:/b.bin'])
    finish({ kind: 'done', sessionId: 'S', sent: [] })
    await queued
    expect(await again).toMatchObject({ type: 'file', fileName: 'a.bin', filePath: '/a.bin', status: 'done' })
    expect(log).toEqual(['files:/a.bin', 'files:/b.bin', 'files:/a.bin'])
    expect(keys[2]).toBe(keys[0])
    expect(keys[1]).not.toBe(keys[0])
    expect(store.list().map((m) => m.fileName)).toEqual(['b.bin', 'a.bin'])
  })

  test.each([
    ['declined', { kind: 'rejected' } as SendResult],
    ['delivered', { kind: 'done', sessionId: 'S', sent: [] } as SendResult]
  ])('a %s message is not sent again (AC-01)', async (_case, result) => {
    sends = [result]
    const [msg] = await chat.sendFiles('P', ['/a.bin'])
    expect(await chat.resend(msg.id)).toBeNull()
    expect(store.get(msg.id)).toMatchObject({ status: msg.status })
    expect(removed).toEqual([])
    expect(log).toEqual(['files:/a.bin'])
  })

  test('sending the same file again is a new send with a resumeKey of its own (AC-06)', async () => {
    await chat.sendFiles('P', ['/a.bin'])
    await chat.sendFiles('P', ['/a.bin'])
    expect(keys).toHaveLength(2)
    expect(keys.every((k) => typeof k === 'string' && k.length > 0)).toBe(true)
    expect(keys[1]).not.toBe(keys[0])
  })
})

describe('a received file that waits (transfer-chat::REQ-012)', () => {
  let store: MessageStore
  let dir: string
  let chat: ChatService
  /** the fileIds the receiver's transfer layer was asked to cancel, and what it answers */
  let cancelledHere: string[]
  let layerCancels: boolean
  let removed: string[]
  let clock: number
  /** the cancels handed to the transfer layer to answer 410 for, at start */
  let remembered: Array<{ sessionId: string; fileId: string; token: string; stoppedAt: number }>

  beforeEach(() => {
    store = new MessageStore(':memory:')
    dir = mkdtempSync(join(tmpdir(), 'csr-'))
    cancelledHere = []
    layerCancels = true
    clock = 1_000_000
    remembered = []
    removed = []
    chat = mkChat()
  })

  /** A ChatService over this test's store and fakes: a second one is the app started again */
  function mkChat(): ChatService {
    return new ChatService({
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
        return layerCancels ? { upload: { sessionId: 'S9', fileId, token: `T-${fileId}` }, stoppedAt: clock } : null
      },
      rememberCancel: (upload, stoppedAt) => remembered.push({ ...upload, stoppedAt }),
      now: () => clock,
      waitMaxMs: LIMIT,
      resolvePeer: () => null,
      isReceiveDirWritable: () => true,
      isDirectory: () => false,
      sourceError: async () => null,
      writeTextFile: async () => '',
      onMessageUpserted: () => {},
      onMessageRemoved: (id) => removed.push(id),
      setTimer: () => ({ clear: () => {} })
    })
  }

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
    chat.handleFilesFailed(['f2'], 'cancelled')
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

  test('a received file the user cancels no longer keeps bytes (transfer-chat::REQ-013/AC-02)', async () => {
    chat.handleAutoAccept(
      { f1: { id: 'f1', fileName: 'a.bin', size: 10, fileType: 'application/octet-stream' } },
      { alias: 'Peer', version: '2.0', fingerprint: 'P' }
    )
    const [a] = store.list()
    chat.handlePartialReserved('f1', '/in/a.bin.x.part')
    chat.handleFilesWaiting(['f1'], 5000)
    expect(await chat.cancelFile(a.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    expect(store.listKept()).toEqual([])
  })

  test.each([
    [LIMIT - 1, true],
    [LIMIT, false]
  ])(
    'a received file the user cancelled is still answered as cancelled after a restart of this app: %i ms after the stop (AC-06, AC-05)',
    async (elapsed, kept) => {
      chat.handleAutoAccept(
        { f1: { id: 'f1', fileName: 'a.bin', size: 10, fileType: 'application/octet-stream' } },
        { alias: 'Peer', version: '2.0', fingerprint: 'P' }
      )
      const [a] = store.list()
      chat.handleFilesWaiting(['f1'], 5000)
      await chat.cancelFile(a.id)
      chat.shutdown()
      clock += elapsed
      chat = mkChat()
      chat.onStartup()
      expect(remembered).toEqual(kept ? [{ sessionId: 'S9', fileId: 'f1', token: 'T-f1', stoppedAt: 1_000_000 }] : [])
      expect(store.get(a.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    }
  )

  const meta = (id: string, key: string) => ({
    id,
    fileName: `${id}.bin`,
    size: 10,
    fileType: 'application/octet-stream',
    resumeKey: key,
    sha256: `sha-${key}`
  })

  test('a resend that takes over a waiting file replaces its message; the bytes go with the new one (transfer-chat::REQ-014/AC-05)', () => {
    chat.handleAutoAccept({ f0: meta('f0', 'k') }, { alias: 'Peer', version: '2.0', fingerprint: 'P' })
    const [old] = store.list()
    chat.handlePartialReserved('f0', '/in/f0.bin.x.part')
    chat.handleFilesWaiting(['f0'], 5000)
    chat.handleAutoAccept({ f1: meta('f1', 'k') }, { alias: 'Peer', version: '2.0', fingerprint: 'P' })
    chat.handleFileTakenOver('f0')
    chat.handlePartialReserved('f1', '/in/f0.bin.x.part')
    const [now] = store.list()
    expect(store.get(old.id)).toBeNull()
    expect(removed).toEqual([old.id])
    expect(store.listKept().map((k) => [k.id, k.partialPath])).toEqual([[now.id, '/in/f0.bin.x.part']])
    chat.handleFileDone('f1', '/in/f0.bin')
    expect(store.listKept()).toEqual([])
  })

  test('a received file keeps the sender\'s resumeKey and SHA-256 with its bytes, so that after a restart a resend finds them (transfer-chat::REQ-014/AC-04)', () => {
    chat.handleAutoAccept({ f0: meta('f0', 'k') }, { alias: 'Peer', version: '2.0', fingerprint: 'P' })
    const [m] = store.list()
    chat.handlePartialReserved('f0', '/in/f0.bin.x.part')
    store.interruptUnfinished()
    expect(store.findKept('P', 'k', 'sha-k', 10)).toMatchObject({ id: m.id, partialPath: '/in/f0.bin.x.part' })
  })

  test('a received file that continues drops its earlier stop, so a quit before it arrives counts its 24 hours from the bytes\' last write (transfer-chat::REQ-013/AC-01)', () => {
    chat.handleAutoAccept({ f0: meta('f0', 'k') }, { alias: 'Peer', version: '2.0', fingerprint: 'P' })
    chat.handlePartialReserved('f0', '/in/f0.bin.x.part')
    chat.handleFilesWaiting(['f0'], 5000)
    expect(store.findKept('P', 'k', 'sha-k', 10)).toBeNull()
    chat.handleFilesResumed(['f0'])
    store.interruptUnfinished()
    // null: the next start takes the stop from the .part's last write (kept-partials.test.ts)
    expect(store.findKept('P', 'k', 'sha-k', 10)).toMatchObject({ stoppedAt: null })
  })

  test('a received file that fails no longer keeps bytes', () => {
    chat.handleAutoAccept({ f0: meta('f0', 'k') }, { alias: 'Peer', version: '2.0', fingerprint: 'P' })
    chat.handlePartialReserved('f0', '/in/f0.bin.x.part')
    chat.handleFilesFailed(['f0'], 'interrupted')
    expect(store.listKept()).toEqual([])
  })
})

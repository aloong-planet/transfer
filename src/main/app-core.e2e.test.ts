// Gap: the sender's side of a waiting file through AppCore (its queryOffset, uploadFrom and cancelUpload
// reaching ChatService, transfer-chat::REQ-012/AC-02, AC-06) has no case here; the cases drive the receiving
// AppCore with raw requests. It can be covered once a case can stop a sending AppCore's transfer while its
// receiver keeps its state.
import { test, expect, describe, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import selfsigned from 'selfsigned'
import { AppCore } from './app-core'
import { writeTextFile } from './transfer/text-file'
import { MessageStore } from './db/messages'
import type { Message } from '@shared/message'
import { SettingsStore } from './settings'
import { certFingerprint } from '@shared/identity'
import type { DeviceInfo, RemoteDevice } from '@shared/types'
import { createHttpServer } from './transfer/http-server'
import { queryOffset, registerTo, sendFiles } from './transfer/http-client'
import { httpsPostJson, selfInfo, sha256, waitUntil } from './transfer/testing/peers'
import { EP } from '@shared/protocol'
import { SessionManager } from './transfer/session'
import { reservePartial } from './transfer/receive-file'

/** GET 一个 https URL 并解析 JSON,接受自签名证书(测试用) */
async function httpsGetJson(url: string): Promise<{ port: number }> {
  const https = await import('node:https')
  return new Promise((resolve, reject) => {
    https
      .get(url, { rejectUnauthorized: false }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c as Buffer))
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      })
      .on('error', reject)
  })
}

/** 生成一份真实身份(EC 证书 + 证书指纹),HTTPS pinning 端到端必须用真证书,不能用假 fingerprint 串 */
async function makeIdentity(alias: string): Promise<{
  alias: string
  fingerprint: string
  cert: string
  privateKey: string
}> {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Transfer' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256'
  })
  return { alias, fingerprint: certFingerprint(pems.cert), cert: pems.cert, privateKey: pems.private }
}

// 端到端:两个 AppCore 实例走 发现 → chat 发送 → 自动接收/确认 → 落盘+入库 全链路。
// 验证装配层(app-core + chat-service)。用非默认端口避免与系统冲突。
// Every fixed port here lies below 32768, where Linux (macOS and Windows: 49152) starts handing out ports to outgoing
// connections: such a connection holding a test's port made AppCore fall back to the next one, and the test's own
// requests to the port it had asked for were refused.

// Bounds a hang, not a speed: discovery starts on freshly created multicast sockets, whose first datagram was measured
// arriving up to ~3 s late under heavy machine load. The tests that discover a peer carry a 30 s timeout.
function waitFor<T>(fn: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = (): void => {
      const v = fn()
      if (v !== undefined) return resolve(v)
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 50)
    }
    tick()
  })
}

interface Inst {
  core: AppCore
  identity: Awaited<ReturnType<typeof makeIdentity>>
  store: MessageStore
  recvDir: string
  /** Folder of the .txt files long texts are written to (**not created yet**: writing the file has to create it) */
  sentTextsDir: string
  /** 本机证书指纹(= 对端发现/发送时用的 key) */
  fp: string
  devices: () => RemoteDevice[]
  messages: () => Message[]
  /** onMessageUpserted 收到的状态序列(按消息 id 分组),验证流转 */
  statusSeq: (msgId: string) => string[]
  /** Every status onMessageUpserted reported, [message id, status], in the order they came */
  statusOrder: () => Array<[string, string]>
  /** 收到的进度事件(方向 + sent),验证真实字节进度 */
  progress: (direction: 'send' | 'recv') => number[]
}

describe('AppCore 端到端(聊天)', () => {
  const cores: AppCore[] = []
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(cores.map((c) => c.stop()))
    cores.length = 0
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    dirs.length = 0
  })

  async function mkCore(
    alias: string,
    httpPort: number,
    autoAccept: boolean,
    receiverTiming?: { idleMs: number; sweepMs: number },
    /** The instance this one restarts: the same identity, store and receive folder */
    restarts?: Inst
  ): Promise<Inst> {
    const identity = restarts?.identity ?? (await makeIdentity(alias))
    const recvDir = restarts?.recvDir ?? mkdtempSync(join(tmpdir(), `core-${alias}-`))
    const settingsDir = mkdtempSync(join(tmpdir(), `set-${alias}-`))
    const sentTextsRoot = mkdtempSync(join(tmpdir(), `txt-${alias}-`))
    const sentTextsDir = join(sentTextsRoot, 'sent-texts')
    dirs.push(recvDir, settingsDir, sentTextsRoot)
    const store = restarts?.store ?? new MessageStore(':memory:')
    const settings = new SettingsStore(settingsDir)
    if (autoAccept) settings.setAutoAccept({ enabled: true, maxBytes: 1024 * 1024 * 1024 })
    let latest: RemoteDevice[] = []
    const seq = new Map<string, string[]>()
    const order: Array<[string, string]> = []
    const prog: { direction: 'send' | 'recv'; sent: number }[] = []
    const core = new AppCore({
      identity,
      platform: 'darwin',
      receiveDir: () => recvDir,
      multicastPort: 26000,
      interfaceAddr: '', // 测试用 OS 默认接口,隔离本机代理网卡
      httpPort,
      receiverTiming,
      store,
      settings,
      writeTextFile: (text) => writeTextFile(sentTextsDir, 'text', text),
      events: {
        onDevicesUpdated: (d) => (latest = d),
        onMessageUpserted: (m) => {
          const arr = seq.get(m.id) ?? []
          arr.push(m.status)
          seq.set(m.id, arr)
          order.push([m.id, m.status])
        },
        onProgress: (p) => prog.push({ direction: p.direction, sent: p.sent }),
        // In the same sequence as the statuses, so that a case sees when preparing ends (transfer-chat::REQ-017)
        onPreparing: ({ messageIds, preparing }) => {
          for (const id of messageIds) seq.set(id, [...(seq.get(id) ?? []), preparing ? 'preparing' : 'prepared'])
        }
      }
    })
    cores.push(core)
    return {
      core,
      identity,
      store,
      recvDir,
      sentTextsDir,
      fp: identity.fingerprint,
      devices: () => latest,
      messages: () => store.list({ limit: 100 }),
      statusSeq: (id) => seq.get(id) ?? [],
      statusOrder: () => order,
      progress: (direction) => prog.filter((p) => p.direction === direction).map((p) => p.sent)
    }
  }

  test('A 发现 B 后,自动接收下发文件成功落盘 + 两端入库', async () => {
    const a = await mkCore('A', 26317, false)
    const b = await mkCore('B', 26318, true) // B 自动接收

    await a.core.start()
    await b.core.start()

    await waitFor(() =>
      a.devices().find((d) => d.info.fingerprint === b.fp) ? true : undefined
    )

    // 256KB → 多个 64KB 读块,产生递增进度帧(4KB 只有单帧,验不出进度)
    const total = 256 * 1024
    const content = randomBytes(total)
    const srcDir = mkdtempSync(join(tmpdir(), 'core-src-'))
    dirs.push(srcDir)
    const srcPath = join(srcDir, 'payload.bin')
    writeFileSync(srcPath, content)

    await a.core.chat.sendFiles(b.fp, [srcPath])

    // B 完整落盘
    const received = readFileSync(join(b.recvDir, 'payload.bin'))
    expect(received.equals(content)).toBe(true)

    // A 侧:sent 文件消息 done
    const aSent = a.messages().find((m) => m.direction === 'sent' && m.type === 'file')
    expect(aSent?.status).toBe('done')

    // B 侧:recv 文件消息 done + 有落盘路径
    const bRecv = b.messages().find((m) => m.direction === 'recv' && m.type === 'file')
    expect(bRecv?.status).toBe('done')
    expect(bRecv?.filePath).toContain('payload.bin')
    // 验证状态流转(不只终态):自动接收路径应是 accepted→done(不经 pending)
    expect(b.statusSeq(bRecv!.id)).toEqual(['accepted', 'done'])
    // A 侧 sent 流转:pending→accepted(对方接受,开始传)→done; preparing ends before B is asked, so before
    // accepted (transfer-chat::REQ-017/AC-01)
    expect(a.statusSeq(aSent!.id)).toEqual(['pending', 'preparing', 'prepared', 'accepted', 'done'])

    // ── 真实字节进度(§12.3)──
    const sendProg = a.progress('send')
    const recvProg = b.progress('recv')
    // 至少一帧,单调不减,末帧到达 total(终态强推)
    expect(sendProg.length).toBeGreaterThan(0)
    expect(recvProg.length).toBeGreaterThan(0)
    expect(sendProg[sendProg.length - 1]).toBe(total)
    expect(recvProg[recvProg.length - 1]).toBe(total)
    for (let i = 1; i < sendProg.length; i++) expect(sendProg[i]).toBeGreaterThanOrEqual(sendProg[i - 1])
    for (let i = 1; i < recvProg.length; i++) expect(recvProg[i]).toBeGreaterThanOrEqual(recvProg[i - 1])
  }, 30_000)

  test('a file of a send that arrived shows delivered on A before a larger file of the same send (transfer-chat::REQ-018/AC-01)', async () => {
    const a = await mkCore('A', 26337, false)
    const b = await mkCore('B', 26338, true)
    await a.core.start()
    await b.core.start()
    await waitFor(() => (a.devices().find((d) => d.info.fingerprint === b.fp) ? true : undefined))
    const srcDir = mkdtempSync(join(tmpdir(), 'core-src-'))
    dirs.push(srcDir)
    writeFileSync(join(srcDir, 'big.bin'), randomBytes(16 * 1024 * 1024))
    writeFileSync(join(srcDir, 'small.bin'), randomBytes(1000))

    const [big, small] = await a.core.chat.sendFiles(b.fp, [join(srcDir, 'big.bin'), join(srcDir, 'small.bin')])
    const delivered = a
      .statusOrder()
      .filter(([, status]) => status === 'done')
      .map(([id]) => id)
    expect(delivered).toEqual([small.id, big.id])
  }, 30_000)

  test('文本消息端到端:A 发文本 → B 入流(done),不落文件', async () => {
    const a = await mkCore('A2', 26319, false)
    const b = await mkCore('B2', 26320, false) // 文本不受自动接收影响

    await a.core.start()
    await b.core.start()
    await waitFor(() =>
      a.devices().find((d) => d.info.fingerprint === b.fp) ? true : undefined
    )

    await a.core.chat.sendText(b.fp, '你好,这是端到端文本')

    // B 侧:recv 文本 done,正文正确
    const bText = await waitFor(() => {
      const m = b.messages().find((x) => x.direction === 'recv' && x.type === 'text')
      return m ?? undefined
    })
    expect(bText.content).toBe('你好,这是端到端文本')
    expect(bText.status).toBe('done')

    // A 侧:sent 文本 done
    const aText = a.messages().find((m) => m.direction === 'sent' && m.type === 'text')
    expect(aText?.status).toBe('done')
  }, 30_000)

  // ── A text over 32 KiB goes out as a .txt file (the limit counts UTF-8 bytes; exactly 32 KiB is still a text) ──
  test('a text of exactly 32 KiB is still a text message: B gets a text, no file', async () => {
    const a = await mkCore('A4', 26322, false)
    const b = await mkCore('B4', 26323, true)
    await a.core.start()
    await b.core.start()
    await waitFor(() => (a.devices().find((d) => d.info.fingerprint === b.fp) ? true : undefined))

    const text = 'a'.repeat(32 * 1024)
    const sent = await a.core.chat.sendText(b.fp, text)

    expect(sent).toMatchObject({ type: 'text', status: 'done' })
    const bText = await waitFor(() =>
      b.messages().find((m) => m.direction === 'recv' && m.type === 'text')
    )
    expect(bText.content).toBe(text)
    expect(readdirSync(b.recvDir)).toEqual([])
  }, 30_000)

  // 32 KiB + 1 byte of ASCII, and a multibyte text whose character count is far below 32768
  // but whose byte count is over (12000 × '€' = 36000 bytes): both go out as a file. B has
  // auto-accept on (transfer-chat::REQ-008/AC-02; the file is far below the size limit) and
  // gets an ordinary file message whose bytes equal the text.
  test.each([
    { name: '32 KiB + 1 byte, ASCII', text: 'a'.repeat(32 * 1024 + 1), ports: [26324, 26325] },
    { name: '12000 × € = 36000 bytes, multibyte', text: '€'.repeat(12000), ports: [26326, 26327] }
  ])('a text over 32 KiB ($name) goes out as a .txt file that B auto-accepts, byte for byte', async ({ text, ports }) => {
    const a = await mkCore(`A5-${ports[0]}`, ports[0], false)
    const b = await mkCore(`B5-${ports[1]}`, ports[1], true)
    await a.core.start()
    await b.core.start()
    await waitFor(() => (a.devices().find((d) => d.info.fingerprint === b.fp) ? true : undefined))

    const bytes = Buffer.from(text, 'utf8')
    const sent = await a.core.chat.sendText(b.fp, text)

    // Sender: the conversation shows one sent file message, named like a pasted image (transfer-chat::REQ-007/AC-02)
    expect(sent).toMatchObject({
      type: 'file',
      direction: 'sent',
      status: 'done',
      content: null,
      fileSize: bytes.length
    })
    expect(sent.fileName).toMatch(/^text_\d+_[0-9a-f]{8}\.txt$/)
    expect(a.statusSeq(sent.id)).toEqual(['pending', 'preparing', 'prepared', 'accepted', 'done'])
    // The file is still there after the send (the file message's filePath must stay valid),
    // in a folder that did not exist before
    expect(dirname(sent.filePath!)).toBe(a.sentTextsDir)
    expect(readFileSync(sent.filePath!).equals(bytes)).toBe(true)

    // Receiver: an ordinary file message, not a text message; the bytes on disk equal the text
    const bMsgs = b.messages()
    expect(bMsgs.filter((m) => m.type === 'text')).toEqual([])
    const bFile = bMsgs.find((m) => m.direction === 'recv' && m.type === 'file')
    expect(bFile).toMatchObject({ status: 'done', fileName: sent.fileName })
    expect(readdirSync(b.recvDir)).toEqual([sent.fileName])
    expect(readFileSync(join(b.recvDir, sent.fileName!)).equals(bytes)).toBe(true)
  }, 30_000)

  // With auto-accept off, the long text's file waits in B's conversation for Accept, like any
  // file (transfer-chat::REQ-008/AC-01); the sender stays pending until B answers.
  test('a text over 32 KiB waits in B\'s conversation while auto-accept is off, and arrives once B accepts', async () => {
    const a = await mkCore('A6', 26328, false)
    const b = await mkCore('B6', 26329, false)
    await a.core.start()
    await b.core.start()
    await waitFor(() => (a.devices().find((d) => d.info.fingerprint === b.fp) ? true : undefined))

    const text = 'b'.repeat(32 * 1024 + 1)
    const sending = a.core.chat.sendText(b.fp, text)

    const asked = await waitFor(() =>
      b.messages().find((m) => m.direction === 'recv' && m.type === 'file' && m.status === 'pending')
    )
    expect(a.messages().find((m) => m.direction === 'sent')?.status).toBe('pending')
    expect(readdirSync(b.recvDir)).toEqual([])

    b.core.chat.respond(asked.transferId!, true)
    const sent = await sending

    expect(sent.status).toBe('done')
    expect(readFileSync(join(b.recvDir, sent.fileName!), 'utf8')).toBe(text)
  }, 30_000)

  // transfer-chat::REQ-016/AC-01, AC-03, AC-05, discovery::REQ-001/AC-02: A hears B state
  // textsAlongsideFiles, so a text A sends while its own file request awaits B's answer goes out at
  // once; B takes it and its pending request stays, to be accepted afterwards.
  test('a text sent while this device\'s file request awaits the answer reaches B at once, and the request stays', async () => {
    const a = await mkCore('A7', 26330, false)
    const b = await mkCore('B7', 26331, false)
    await a.core.start()
    await b.core.start()
    const bSeen = await waitFor(() => a.devices().find((d) => d.info.fingerprint === b.fp))
    expect(bSeen.info.textsAlongsideFiles).toBe(true)

    const path = join(a.recvDir, 'video.bin')
    const bytes = randomBytes(4096)
    writeFileSync(path, bytes)
    const sendingFile = a.core.chat.sendFiles(b.fp, [path])
    const asked = await waitFor(() =>
      b.messages().find((m) => m.direction === 'recv' && m.type === 'file' && m.status === 'pending')
    )

    const text = await a.core.chat.sendText(b.fp, 'meanwhile')
    expect(text.status).toBe('done')
    expect(b.messages().find((m) => m.direction === 'recv' && m.type === 'text')?.content).toBe('meanwhile')
    expect(b.store.get(asked.id)?.status).toBe('pending')

    b.core.chat.respond(asked.transferId!, true)
    const [file] = await sendingFile
    expect(file.status).toBe('done')
    expect(readFileSync(join(b.recvDir, 'video.bin')).equals(bytes)).toBe(true)
  }, 30_000)

  // transfer-chat::REQ-016/AC-05: toward a receiver whose device info lacks textsAlongsideFiles (an older
  // Transfer, a LocalSend app), a text waits while this device's file request awaits the answer, and goes
  // out once the receiver accepts, while the file is still being uploaded. The receiver here is a bare
  // receiving server that registers with A; it records, in order, its answer, the text and the upload.
  test('toward a receiver without the marker, a text waits for the answer to this device\'s file request, not for the upload', async () => {
    const a = await mkCore('A8', 26332, false)
    await a.core.start()
    const old = await makeIdentity('Old')
    const recvDir = mkdtempSync(join(tmpdir(), 'core-old-'))
    dirs.push(recvDir)
    const events: string[] = []
    let asked = false
    let textArrived: () => void = () => {}
    const textArrival = new Promise<void>((r) => (textArrived = r))
    const within = (ms: number, p: Promise<void>): Promise<void> =>
      Promise.race([p, new Promise<void>((r) => setTimeout(r, ms))])
    let oldInfo: DeviceInfo | undefined
    const server = createHttpServer({
      sessions: new SessionManager({ now: () => Date.now() }),
      tls: { key: old.privateKey, cert: old.cert },
      selfInfo: () => oldInfo!,
      receiveDir: () => recvDir,
      // Answers after a text arrives or after 1 s, whichever is first: a text sent during the ask shows
      // up as 'text' before 'answer'
      onPrepareAsk: async (_id, req) => {
        asked = true
        await within(1000, textArrival)
        events.push('answer')
        return Object.keys(req.files)
      },
      onTextMessage: () => {
        events.push('text')
        textArrived()
      }
    })
    // Holds the upload until the text arrives (at most 3 s): a text held for the whole send shows up after 'upload'
    server.addHook('onRequest', async (req) => {
      if (!req.url.includes('/upload?')) return
      await within(3000, textArrival)
      events.push('upload')
    })
    const address = await server.listen({ host: '127.0.0.1', port: 0 })
    try {
      oldInfo = {
        alias: 'Old',
        version: '2.0',
        deviceModel: 'macOS',
        deviceType: 'desktop',
        fingerprint: old.fingerprint,
        port: Number(new URL(address).port),
        protocol: 'https',
        download: false
      }
      await registerTo({ address: '127.0.0.1', port: 26332, protocol: 'https', fingerprint: a.fp }, oldInfo)
      const seen = await waitFor(() => a.devices().find((d) => d.info.fingerprint === old.fingerprint))
      expect(seen.info.textsAlongsideFiles).not.toBe(true)

      const path = join(a.recvDir, 'video.bin')
      writeFileSync(path, randomBytes(4096))
      const sendingFile = a.core.chat.sendFiles(old.fingerprint, [path])
      await waitFor(() => (asked ? true : undefined))
      const text = await a.core.chat.sendText(old.fingerprint, 'meanwhile')
      const [file] = await sendingFile

      expect(text.status).toBe('done')
      expect(file.status).toBe('done')
      expect(events).toEqual(['answer', 'text', 'upload'])
    } finally {
      await server.close()
    }
  }, 30_000)

  // transfer-chat::REQ-012/AC-01, AC-02 on the receiving side: AppCore's sweep reports a transfer that
  // stopped as waiting, and a HEAD that takes it back as resumed, to the conversation
  test('B shows the files of a transfer whose upload broke as waiting, and as receiving again once the sender asks for one', async () => {
    const b = await mkCore('B9', 26333, true, { idleMs: 300, sweepMs: 50 })
    await b.core.start()
    const content = randomBytes(1_000_000)
    const prep = await httpsPostJson(`https://127.0.0.1:26333${EP.prepareUpload}`, {
      info: selfInfo('Sender', 'FP-RAW-SENDER'),
      files: {
        f: { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'kf' },
        g: { id: 'g', fileName: 'g.bin', size: 10, fileType: 'application/octet-stream', sha256: sha256(Buffer.alloc(10)), resumeKey: 'kg' }
      }
    })
    const body = await prep.json()
    const sessionId = body.sessionId as string
    const token = (body.files as Record<string, string>).f
    const https = await import('node:https')
    const upload = https.request({
      host: '127.0.0.1',
      port: 26333,
      path: `${EP.upload}?sessionId=${encodeURIComponent(sessionId)}&fileId=f&token=${encodeURIComponent(token)}`,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length) }
    })
    upload.on('error', () => {})
    upload.write(content.subarray(0, 200_000))
    await waitUntil(() => b.progress('recv').length > 0, 3000)
    upload.destroy()

    // both files of the transfer, the one whose upload broke and the one not begun
    const ids = await waitFor(() => {
      const recv = b.messages().filter((m) => m.direction === 'recv' && m.type === 'file')
      return recv.length === 2 ? recv.map((m) => m.id) : undefined
    })
    await waitUntil(() => ids.every((id) => b.statusSeq(id).at(-1) === 'waiting'), 3000)
    const held = await queryOffset({ address: '127.0.0.1', port: 26333, protocol: 'https', fingerprint: b.fp }, sessionId, 'f', token)
    expect(held.kind).toBe('held')
    for (const id of ids) expect(b.statusSeq(id)).toEqual(['accepted', 'waiting', 'accepted'])
  }, 30_000)

  // transfer-chat::REQ-012/AC-06, REQ-013/AC-02 on the receiving side: the user's cancel reaches the transfer layer for that file only
  test('B cancelling one waiting file deletes its bytes and answers the sender 410; the other file of the transfer still waits', async () => {
    const b = await mkCore('B10', 26334, true, { idleMs: 300, sweepMs: 50 })
    await b.core.start()
    const content = randomBytes(1_000_000)
    const prep = await httpsPostJson(`https://127.0.0.1:26334${EP.prepareUpload}`, {
      info: selfInfo('Sender', 'FP-RAW-SENDER'),
      files: {
        f: { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'kf' },
        g: { id: 'g', fileName: 'g.bin', size: 10, fileType: 'application/octet-stream', sha256: sha256(Buffer.alloc(10)), resumeKey: 'kg' }
      }
    })
    const body = await prep.json()
    const sessionId = body.sessionId as string
    const tokens = body.files as Record<string, string>
    const https = await import('node:https')
    const upload = https.request({
      host: '127.0.0.1',
      port: 26334,
      path: `${EP.upload}?sessionId=${encodeURIComponent(sessionId)}&fileId=f&token=${encodeURIComponent(tokens.f)}`,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length) }
    })
    upload.on('error', () => {})
    upload.write(content.subarray(0, 200_000))
    await waitUntil(() => b.progress('recv').length > 0, 3000)
    upload.destroy()
    const msgOf = (name: string) => b.messages().find((m) => m.direction === 'recv' && m.fileName === name)
    await waitUntil(() => msgOf('f.bin')?.status === 'waiting' && msgOf('g.bin')?.status === 'waiting', 3000)
    expect(readdirSync(b.recvDir).filter((n) => n.endsWith('.part'))).toHaveLength(1)

    expect(await b.core.chat.cancelFile(msgOf('f.bin')!.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
    expect(readdirSync(b.recvDir).filter((n) => n.endsWith('.part'))).toEqual([])
    const to = { address: '127.0.0.1', port: 26334, protocol: 'https' as const, fingerprint: b.fp }
    expect(await queryOffset(to, sessionId, 'f', tokens.f)).toEqual({ kind: 'status', status: 410 })
    expect((await queryOffset(to, sessionId, 'g', tokens.g)).kind).toBe('held')
  }, 30_000)

  test('a file B cancelled is still answered 410 to its sender after B restarts (transfer-chat::REQ-012/AC-06)', async () => {
    const b = await mkCore('B10', 26338, true, { idleMs: 300, sweepMs: 50 })
    await b.core.start()
    const content = randomBytes(1_000_000)
    const prep = await httpsPostJson(`https://127.0.0.1:26338${EP.prepareUpload}`, {
      info: selfInfo('Sender', 'FP-RAW-SENDER'),
      files: { f: { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'kf' } }
    })
    const body = (await prep.json()) as { sessionId: string; files: Record<string, string> }
    const https = await import('node:https')
    const upload = https.request({
      host: '127.0.0.1',
      port: 26338,
      path: `${EP.upload}?sessionId=${encodeURIComponent(body.sessionId)}&fileId=f&token=${encodeURIComponent(body.files.f)}`,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length) }
    })
    upload.on('error', () => {})
    upload.write(content.subarray(0, 200_000))
    await waitUntil(() => b.progress('recv').length > 0, 3000)
    upload.destroy()
    const msg = await waitFor(() => b.messages().find((m) => m.direction === 'recv' && m.status === 'waiting'))
    expect(await b.core.chat.cancelFile(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })

    await b.core.stop()
    const b2 = await mkCore('B10', 26338, true, { idleMs: 300, sweepMs: 50 }, b)
    b2.core.chat.onStartup()
    await b2.core.start()
    const to = { address: '127.0.0.1', port: 26338, protocol: 'https' as const, fingerprint: b.fp }
    expect(await queryOffset(to, body.sessionId, 'f', body.files.f)).toEqual({ kind: 'status', status: 410 })
    expect(b2.store.get(msg.id)).toMatchObject({ status: 'failed', errorReason: 'cancelled' })
  }, 30_000)

  /** Posts a file's bytes to B as an upload; resolves with the status B answers */
  async function postUpload(port: number, sessionId: string, fileId: string, token: string, bytes: Buffer, headers: Record<string, string> = {}): Promise<number> {
    const https = await import('node:https')
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: '127.0.0.1',
          port,
          path: `${EP.upload}?sessionId=${encodeURIComponent(sessionId)}&fileId=${fileId}&token=${encodeURIComponent(token)}`,
          method: 'POST',
          rejectUnauthorized: false,
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), ...headers }
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', reject)
      req.end(bytes)
    })
  }

  test('a file that arrived whole is answered as arrived to its sender after its transfer ended and B restarted (transfer-chat::REQ-012/AC-08)', async () => {
    const b = await mkCore('B11', 26339, true)
    await b.core.start()
    const content = randomBytes(5000)
    const prep = await httpsPostJson(`https://127.0.0.1:26339${EP.prepareUpload}`, {
      info: selfInfo('Sender', 'FP-RAW-SENDER'),
      files: { f: { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'kf' } }
    })
    const body = (await prep.json()) as { sessionId: string; files: Record<string, string> }
    expect(await postUpload(26339, body.sessionId, 'f', body.files.f, content)).toBe(200)

    await b.core.stop()
    const b2 = await mkCore('B11', 26339, true, undefined, b)
    b2.core.chat.onStartup()
    await b2.core.start()
    const to = { address: '127.0.0.1', port: 26339, protocol: 'https' as const, fingerprint: b.fp }
    expect(await queryOffset(to, body.sessionId, 'f', body.files.f)).toEqual({ kind: 'held', offset: 5000 })
    expect(await postUpload(26339, body.sessionId, 'f', body.files.f, Buffer.alloc(0), { 'upload-offset': '5000' })).toBe(200)
  }, 30_000)

  // transfer-chat::REQ-012/AC-08 and the kept_receipts table across restarts: every file kept is answered within the
  // 24 hours from its transfer's end, and once they are over its row is gone
  test('the files that arrived whole are answered after restarts until 24 hours from their transfer’s end, then their rows go', async () => {
    const realNow = Date.now.bind(Date)
    let ahead = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead)
    try {
      const b = await mkCore('B13', 26341, true)
      await b.core.start()
      const f = randomBytes(5000)
      const g = randomBytes(3000)
      const prep = await httpsPostJson(`https://127.0.0.1:26341${EP.prepareUpload}`, {
        info: selfInfo('Sender', 'FP-RAW-SENDER'),
        files: {
          f: { id: 'f', fileName: 'f.bin', size: f.length, fileType: 'application/octet-stream', sha256: sha256(f), resumeKey: 'kf' },
          g: { id: 'g', fileName: 'g.bin', size: g.length, fileType: 'application/octet-stream', sha256: sha256(g), resumeKey: 'kg' }
        }
      })
      const body = (await prep.json()) as { sessionId: string; files: Record<string, string> }
      expect(await postUpload(26341, body.sessionId, 'f', body.files.f, f)).toBe(200)
      expect(await postUpload(26341, body.sessionId, 'g', body.files.g, g)).toBe(200)
      await b.core.stop()
      const to = { address: '127.0.0.1', port: 26341, protocol: 'https' as const, fingerprint: b.fp }

      ahead = 60 * 60 * 1000
      const b2 = await mkCore('B13', 26341, true, undefined, b)
      await b2.core.start()
      expect(await queryOffset(to, body.sessionId, 'f', body.files.f)).toEqual({ kind: 'held', offset: 5000 })
      expect(await queryOffset(to, body.sessionId, 'g', body.files.g)).toEqual({ kind: 'held', offset: 3000 })
      await b2.core.stop()

      ahead = 24 * 60 * 60 * 1000 + 60 * 1000
      const b3 = await mkCore('B13', 26341, true, undefined, b)
      await b3.core.start()
      expect(await queryOffset(to, body.sessionId, 'f', body.files.f)).toEqual({ kind: 'status', status: 404 })
      expect(b3.store.listReceipts()).toEqual([])
    } finally {
      vi.restoreAllMocks()
    }
  }, 30_000)

  test('the sender cancelling its transfer shows each file not yet arrived as cancelled on B and deletes its bytes; a file that arrived stays (transfer-chat section B, REQ-013/AC-02)', async () => {
    const b = await mkCore('B12', 26340, true)
    await b.core.start()
    const small = randomBytes(3000)
    const big = randomBytes(1_000_000)
    const prep = await httpsPostJson(`https://127.0.0.1:26340${EP.prepareUpload}`, {
      info: selfInfo('Sender', 'FP-RAW-SENDER'),
      files: {
        f: { id: 'f', fileName: 'f.bin', size: small.length, fileType: 'application/octet-stream', sha256: sha256(small), resumeKey: 'kf' },
        g: { id: 'g', fileName: 'g.bin', size: big.length, fileType: 'application/octet-stream', sha256: sha256(big), resumeKey: 'kg' },
        h: { id: 'h', fileName: 'h.bin', size: 10, fileType: 'application/octet-stream', sha256: sha256(Buffer.alloc(10)), resumeKey: 'kh' }
      }
    })
    const body = (await prep.json()) as { sessionId: string; files: Record<string, string> }
    expect(await postUpload(26340, body.sessionId, 'f', body.files.f, small)).toBe(200)
    const https = await import('node:https')
    const upload = https.request({
      host: '127.0.0.1',
      port: 26340,
      path: `${EP.upload}?sessionId=${encodeURIComponent(body.sessionId)}&fileId=g&token=${encodeURIComponent(body.files.g)}`,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(big.length) }
    })
    upload.on('error', () => {})
    upload.write(big.subarray(0, 200_000))
    await waitUntil(() => b.progress('recv').some((n) => n > small.length), 3000)
    expect(readdirSync(b.recvDir).filter((n) => n.endsWith('.part'))).toHaveLength(1)

    const cancel = await fetchCancel(26340, body.sessionId)
    expect(cancel).toBe(200)
    const msgOf = (name: string) => b.messages().find((m) => m.direction === 'recv' && m.fileName === name)
    await waitUntil(() => msgOf('g.bin')?.status === 'failed' && msgOf('h.bin')?.status === 'failed', 3000)
    expect([msgOf('g.bin')?.errorReason, msgOf('h.bin')?.errorReason]).toEqual(['cancelled', 'cancelled'])
    expect(msgOf('f.bin')?.status).toBe('done')
    expect(readdirSync(b.recvDir).filter((n) => n.endsWith('.part'))).toEqual([])
    upload.destroy()
  }, 30_000)

  /** The sender's session cancel, as `POST /cancel?sessionId=` */
  async function fetchCancel(port: number, sessionId: string): Promise<number> {
    const https = await import('node:https')
    return new Promise((resolve, reject) => {
      const req = https.request(
        { host: '127.0.0.1', port, path: `${EP.cancel}?sessionId=${encodeURIComponent(sessionId)}`, method: 'POST', rejectUnauthorized: false },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', reject)
      req.end()
    })
  }

  // transfer-chat::REQ-013/AC-01, REQ-014/AC-04 on the receiving side, across a restart: B records where a
  // file's bytes are as it starts, keeps them when it restarts, and a resend of that file continues from them
  test('after B restarts, a resend of a file whose transfer broke continues from the bytes B kept', async () => {
    const b = await mkCore('B10', 26335, true, { idleMs: 300, sweepMs: 50 })
    await b.core.start()
    const content = randomBytes(1_000_000)
    const meta = { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'kf' }
    const sender = selfInfo('Sender', 'FP-RAW-SENDER')
    const prep = await httpsPostJson(`https://127.0.0.1:26335${EP.prepareUpload}`, { info: sender, files: { f: meta } })
    const body = (await prep.json()) as { sessionId: string; files: Record<string, string> }
    const https = await import('node:https')
    const upload = https.request({
      host: '127.0.0.1',
      port: 26335,
      path: `${EP.upload}?sessionId=${encodeURIComponent(body.sessionId)}&fileId=f&token=${encodeURIComponent(body.files.f)}`,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length) }
    })
    upload.on('error', () => {})
    upload.write(content.subarray(0, 300_000))
    await waitUntil(() => b.progress('recv').length > 0, 3000)
    upload.destroy()
    const old = await waitFor(() => b.messages().find((m) => m.direction === 'recv' && m.status === 'waiting'))
    const held = b.progress('recv').at(-1)!

    await b.core.stop()
    const b2 = await mkCore('B10', 26335, true, { idleMs: 300, sweepMs: 50 }, b)
    b2.core.chat.onStartup()
    await b2.core.start()
    expect(b2.store.get(old.id)).toMatchObject({ status: 'failed', errorReason: 'interrupted' })

    const src = join(b.recvDir, '..', `src-${randomBytes(4).toString('hex')}.bin`)
    writeFileSync(src, content)
    dirs.push(src)
    const res = await sendFiles({ address: '127.0.0.1', port: 26335, protocol: 'https', fingerprint: b.fp }, sender, [
      { id: 'again', path: src, resumeKey: 'kf' }
    ])
    expect(res.kind).toBe('done')
    const got = await waitFor(() => b2.messages().find((m) => m.direction === 'recv' && m.status === 'done'))
    expect(sha256(readFileSync(got.filePath!))).toBe(sha256(content))
    expect(got.filePath).toBe(join(b.recvDir, 'f.bin'))
    // every byte the resend brought came after the ones B kept
    expect(Math.min(...b2.progress('recv'))).toBeGreaterThan(held)
    expect(readdirSync(b.recvDir)).toEqual(['f.bin'])
    expect(b2.store.listKept()).toEqual([])
  }, 30_000)

  test('a resend of a file B still shows waiting takes it over: only the new message remains (transfer-chat::REQ-014/AC-05)', async () => {
    const b = await mkCore('B11', 26336, true, { idleMs: 300, sweepMs: 50 })
    await b.core.start()
    const content = randomBytes(1_000_000)
    const meta = { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'kw' }
    const sender = selfInfo('Sender', 'FP-RAW-SENDER-2')
    const prep = await httpsPostJson(`https://127.0.0.1:26336${EP.prepareUpload}`, { info: sender, files: { f: meta } })
    const body = (await prep.json()) as { sessionId: string; files: Record<string, string> }
    const https = await import('node:https')
    const upload = https.request({
      host: '127.0.0.1',
      port: 26336,
      path: `${EP.upload}?sessionId=${encodeURIComponent(body.sessionId)}&fileId=f&token=${encodeURIComponent(body.files.f)}`,
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(content.length) }
    })
    upload.on('error', () => {})
    upload.write(content.subarray(0, 300_000))
    await waitUntil(() => b.progress('recv').length > 0, 3000)
    upload.destroy()
    const old = await waitFor(() => b.messages().find((m) => m.direction === 'recv' && m.status === 'waiting'))

    const src = join(b.recvDir, '..', `src-${randomBytes(4).toString('hex')}.bin`)
    writeFileSync(src, content)
    dirs.push(src)
    const res = await sendFiles({ address: '127.0.0.1', port: 26336, protocol: 'https', fingerprint: b.fp }, sender, [
      { id: 'again', path: src, resumeKey: 'kw' }
    ])
    expect(res.kind).toBe('done')
    await waitFor(() => b.messages().find((m) => m.direction === 'recv' && m.status === 'done'))
    expect(b.store.get(old.id)).toBeNull()
    expect(b.messages().filter((m) => m.direction === 'recv').map((m) => m.status)).toEqual(['done'])
  }, 30_000)

  test('kept bytes are deleted 24 hours after their stop: at start, the ones whose stop is only their last write; while running, by the sweep (transfer-chat::REQ-013/AC-01)', async () => {
    const LIMIT = 24 * 3_600_000
    const b = await mkCore('B12', 26337, true, { idleMs: 300, sweepMs: 50 })
    const kept = async (name: string, stoppedAt: number | null, lastWrite: number): Promise<string> => {
      const p = await reservePartial(name, b.recvDir)
      writeFileSync(p.partPath, Buffer.alloc(40, 7))
      utimesSync(p.partPath, lastWrite / 1000, lastWrite / 1000)
      const id = `kept-${name}`
      b.store.insert(
        { id, type: 'file', direction: 'recv', peerFp: 'FP-X', peerAlias: 'X', content: null, fileName: name, fileSize: 100, filePath: null, status: 'failed', errorReason: 'interrupted', transferId: null },
        { resumeKey: name, sha256: 'a'.repeat(64) }
      )
      b.store.setPartialPath(id, p.partPath)
      if (stoppedAt !== null) b.store.setStoppedAt(id, stoppedAt)
      return p.partPath
    }
    const now = Date.now()
    // the app quit mid-transfer: no stop recorded, the bytes last written a day and an hour ago, or an hour ago
    const crashedLongAgo = await kept('a.bin', null, now - LIMIT - 3_600_000)
    const crashedRecently = await kept('b.bin', null, now - 3_600_000)
    // a stop recorded just under 24 hours ago, which passes while the app runs
    const dueSoon = await kept('c.bin', now - LIMIT + 1500, now - LIMIT + 1500)
    await b.core.start()
    expect(existsSync(crashedLongAgo)).toBe(false)
    expect(existsSync(crashedRecently)).toBe(true)
    expect(existsSync(dueSoon)).toBe(true)
    await waitUntil(() => !existsSync(dueSoon), 10_000)
    expect(existsSync(crashedRecently)).toBe(true)
  }, 30_000)

  // transfer-chat section A: a request from the same device that replaces the one still asked about closes the
  // earlier ask at once, as one nobody answered (已过期 / Expired), so its Accept can no longer be pressed
  test('B closes an ask as expired once the same sender sends again, and the new request can be accepted', async () => {
    const b = await mkCore('B21', 26342, false)
    await b.core.start()
    const https = await import('node:https')
    const open: Array<{ destroy: () => void }> = []
    // the HTTP status each request was answered with
    const answered = new Map<string, number>()
    const ask = (fileId: string, fileName: string): void => {
      const payload = Buffer.from(
        JSON.stringify({
          info: selfInfo('Sender', 'FP-RETRY-SENDER'),
          files: { [fileId]: { id: fileId, fileName, size: 1, fileType: 'application/octet-stream' } }
        })
      )
      const req = https.request({
        host: '127.0.0.1',
        port: 26342,
        path: EP.prepareUpload,
        method: 'POST',
        rejectUnauthorized: false,
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) }
      })
      req.on('error', () => {})
      req.on('response', (res) => {
        answered.set(fileId, res.statusCode ?? 0)
        res.resume()
      })
      req.end(payload)
      open.push(req)
    }
    const message = (name: string) => b.messages().find((m) => m.fileName === name)
    const byName = (name: string): string | undefined => message(name)?.id
    try {
      ask('first', 'first.bin')
      const first = await waitFor(() => byName('first.bin'))
      ask('second', 'second.bin')
      const second = await waitFor(() => byName('second.bin'))
      await waitUntil(() => b.statusSeq(first).at(-1) === 'expired', 3000).catch(() => {})
      expect(b.statusSeq(first)).toEqual(['pending', 'expired'])
      expect(b.statusSeq(second)).toEqual(['pending'])
      // the new request is the one being asked: accepting it answers its sender with the tokens
      b.core.chat.respond(message('second.bin')?.transferId ?? '', true)
      await waitUntil(() => answered.has('second'), 3000).catch(() => {})
      expect(answered.get('second')).toBe(200)
    } finally {
      for (const req of open) req.destroy()
    }
  }, 30_000)

  test('离线对端:发送失败标 failed(offline)', async () => {
    const a = await mkCore('A3', 26321, false)
    await a.core.start()
    // 未发现任何设备,直接发给不存在的 fingerprint
    await a.core.chat.sendText('FP_NOBODY', 'hello')
    const m = a.messages().find((x) => x.direction === 'sent')
    expect(m?.status).toBe('failed')
    expect(m?.errorReason).toBe('offline')
  })

  test('HTTP 端口被占用时自动回退到下一个端口', async () => {
    const { createServer } = await import('node:net')
    const busyPort = 27317
    const blocker = createServer()
    await new Promise<void>((r) => blocker.listen(busyPort, '0.0.0.0', () => r()))
    try {
      const c = await mkCore('C', busyPort, false)
      await c.core.start()
      expect(c.core.actualHttpPort).toBe(busyPort + 1)
      // HTTPS + 自签名:测试 client 接受自签名(rejectUnauthorized:false)
      const info = await httpsGetJson(
        `https://127.0.0.1:${c.core.actualHttpPort}/api/localsend/v2/info`
      )
      expect(info.port).toBe(busyPort + 1)
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()))
    }
  })
})

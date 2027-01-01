// Files and texts between a real HTTPS receiver and the real sender client, over real streams: what goes wrong here is the
// timing between the two ends, or a stream that does not run to its end, and neither exists where one end is a mock.
//
// Time limits are driven with small values and the real clock: a fake clock shows neither backpressure nor buffering. Only
// the bare timer has one (idle-timer.test.ts). A case for what must not happen has a counterpart in which it does: a server
// that never ends a session would pass "a long transfer is not ended" too. Memory is judged by how it grows, as its size
// follows the garbage collector.

import { test, expect, describe, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createServer, request as httpsRequest } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { createHttpServer } from './http-server'
import { sendFiles, sendText, cancelSession, registerTo, type SendTarget } from './http-client'
import { SessionManager } from './session'
import type { DeviceInfo, PrepareUploadRequest } from '@shared/types'
import { httpsPostJson, makeReceiverTls, selfInfo, sha256, waitUntil } from './testing/peers'

const HOST = '127.0.0.1'

/** POSTs raw bytes over https (self-signed accepted) and returns the status. Tests use it to reach the server directly. */
async function httpsPostBytes(url: string, body: Buffer, type = 'application/octet-stream'): Promise<number> {
  const https = await import('node:https')
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'POST',
        rejectUnauthorized: false,
        headers: { 'content-type': type, 'content-length': String(body.length) }
      },
      (res) => {
        res.on('data', () => {})
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

/** 发起 https POST 但返回可主动 abort 的句柄(模拟发送方中途断开)。接受自签名。 */
async function httpsPostAbortable(
  url: string,
  body: unknown
): Promise<{ done: Promise<void>; abort: () => void }> {
  const https = await import('node:https')
  const payload = Buffer.from(JSON.stringify(body))
  const u = new URL(url)
  const req = https.request({
    host: u.hostname,
    port: u.port,
    path: u.pathname,
    method: 'POST',
    rejectUnauthorized: false,
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) }
  })
  const done = new Promise<void>((resolve) => {
    req.on('response', (res) => {
      res.on('data', () => {})
      res.on('end', () => resolve())
    })
    req.on('error', () => resolve()) // abort 触发的 error 也算结束
  })
  req.write(payload)
  req.end()
  return { done, abort: () => req.destroy() }
}



describe('文件收发(集成)', () => {
  let server: FastifyInstance
  let recvDir: string
  let sendDir: string
  let target: SendTarget
  let sessions: SessionManager
  let receivedTexts: string[]
  let registered: string[]
  // What each sender told of itself, as the receiver hands it on
  let told: DeviceInfo[]
  // Which prepare-upload path each request reached, with the sender's fingerprint
  let reached: [string, string][]
  let uploadCount: number
  // Called when an upload request reaches the receiver, which goes on with it afterwards
  let onUpload: () => void | Promise<void>
  let autoAcceptImpl: (files: PrepareUploadRequest['files']) => boolean
  // Called for each file of an accepted request whose sender resumes
  let onClaim: () => void
  // How far the receiver's clock runs ahead, in ms
  let ahead: number
  // 控制接收方"弹框"决策
  let askImpl: (req: PrepareUploadRequest) => Promise<string[] | false>
  // The received files the receiver reported as failed, with the reason
  let failures: Array<[string, string | null]>

  beforeEach(async () => {
    recvDir = mkdtempSync(join(tmpdir(), 'transfer-recv-'))
    sendDir = mkdtempSync(join(tmpdir(), 'transfer-send-'))
    ahead = 0
    sessions = new SessionManager({ now: () => Date.now() + ahead })
    receivedTexts = []
    registered = []
    told = []
    reached = []
    autoAcceptImpl = () => false // 默认不自动接收
    onClaim = () => {}
    askImpl = async (req) => Object.keys(req.files) // 默认全接受
    failures = []

    const receiver = await makeReceiverTls()
    server = createHttpServer({
      sessions,
      tls: receiver.tls,
      selfInfo: () => selfInfo('Receiver', receiver.fingerprint),
      receiveDir: () => recvDir,
      onPrepareAsk: (_id, req) => {
        reached.push(['ask', req.info.fingerprint])
        told.push(req.info)
        return askImpl(req)
      },
      onTextMessage: (text, info) => {
        receivedTexts.push(text)
        reached.push(['text', info.fingerprint])
        told.push(info)
      },
      shouldAutoAcceptFiles: (files) => autoAcceptImpl(files),
      claimKept: async () => {
        onClaim()
        return null
      },
      onAutoAccept: (_files, info) => {
        reached.push(['auto', info.fingerprint])
        told.push(info)
      },
      onRegister: (info) => {
        registered.push(info.fingerprint)
        told.push(info)
      },
      onFilesFailed: (fileIds, reason) => failures.push(...fileIds.map((id): [string, string | null] => [id, reason]))
    })
    // 计数 upload 路由调用(验证文本不产生 upload)
    uploadCount = 0
    onUpload = () => {}
    server.addHook('onRequest', async (req) => {
      if (req.url.includes('/upload?')) {
        uploadCount++
        await onUpload()
      }
    })
    const address = await server.listen({ host: HOST, port: 0 })
    const port = Number(new URL(address).port)
    // target.fingerprint = 接收方证书指纹 → pinning 通过
    target = { address: HOST, port, protocol: 'https', fingerprint: receiver.fingerprint }
  })

  afterEach(async () => {
    await server.close()
    rmSync(recvDir, { recursive: true, force: true })
    rmSync(sendDir, { recursive: true, force: true })
  })

  function makeFile(name: string, bytes: number): { id: string; path: string; content: Buffer } {
    const content = randomBytes(bytes)
    const path = join(sendDir, name)
    writeFileSync(path, content)
    return { id: name, path, content }
  }

  test('单文件收发:落盘字节完全一致', async () => {
    const f = makeFile('hello.bin', 5000)
    const res = await sendFiles(target, selfInfo('Sender', 'FP_SEND'), [{ id: f.id, path: f.path }])
    expect(res.kind).toBe('done')
    const received = readFileSync(join(recvDir, 'hello.bin'))
    expect(received.equals(f.content)).toBe(true)
    expect(sha256(received)).toBe(sha256(f.content))
  })

  test.skipIf(process.platform !== 'darwin')(
    'a received file carries the quarantine attribute naming Transfer (electron-security::REQ-001/AC-01)',
    async () => {
      const f = makeFile('quarantined.bin', 100)
      const res = await sendFiles(target, selfInfo('Sender', 'FP_SEND'), [{ id: f.id, path: f.path }])
      expect(res.kind).toBe('done')
      // Read back through the system tool, not through the code that wrote it
      const value = execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', join(recvDir, 'quarantined.bin')], { encoding: 'utf8' }).trim()
      expect(value).toMatch(/^0281;[0-9a-f]{8};Transfer;[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/)
    }
  )

  test('多文件并行收发:全部完整落盘(B2)', async () => {
    const files = [makeFile('a.bin', 3000), makeFile('b.bin', 7000), makeFile('c.bin', 1500)]
    const res = await sendFiles(
      target,
      selfInfo('Sender', 'FP_SEND'),
      files.map((f) => ({ id: f.id, path: f.path }))
    )
    expect(res.kind).toBe('done')
    if (res.kind === 'done') expect(res.sent.sort()).toEqual(['a.bin', 'b.bin', 'c.bin'])
    for (const f of files) {
      const got = readFileSync(join(recvDir, f.id))
      expect(got.equals(f.content)).toBe(true)
    }
  })

  // transfer-chat::REQ-018/AC-04
  test('the files of a send go out ten at a time, over ten connections in all', async () => {
    let connections = 0
    server.server.on('connection', () => connections++)
    // None goes on before ten are on their way
    let go = (): void => {}
    const tenThere = new Promise<void>((resolve) => (go = resolve))
    onUpload = () => {
      if (uploadCount === 10) go()
      return tenThere
    }
    const files = Array.from({ length: 35 }, (_, i) => makeFile(`${i}.bin`, 1000))
    const res = await sendFiles(target, selfInfo('Sender', 'FP_SEND'), files)
    expect(res).toMatchObject({ kind: 'done', sent: files.map((f) => f.id) })
    for (const f of files) expect(readFileSync(join(recvDir, f.id)).equals(f.content)).toBe(true)
    expect(connections).toBe(10)
  })

  test('接收方拒绝 → sender 得到 rejected,不产生文件', async () => {
    askImpl = async () => false
    const f = makeFile('x.bin', 1000)
    const res = await sendFiles(target, selfInfo('Sender', 'FP_SEND'), [{ id: f.id, path: f.path }])
    expect(res.kind).toBe('rejected')
    expect(() => readFileSync(join(recvDir, 'x.bin'))).toThrow()
  })

  test('部分接受:只落盘被接受的文件', async () => {
    askImpl = async () => ['keep.bin'] // 只接受 keep
    const keep = makeFile('keep.bin', 2000)
    const drop = makeFile('drop.bin', 2000)
    let accepted: string[] = []
    const res = await sendFiles(
      target,
      selfInfo('Sender', 'FP_SEND'),
      [
        { id: keep.id, path: keep.path },
        { id: drop.id, path: drop.path }
      ],
      undefined,
      (ids) => (accepted = ids)
    )
    expect(res.kind).toBe('done')
    // the sender learns which files were accepted at the answer (transfer-chat::REQ-018/AC-03)
    expect(accepted).toEqual([keep.id])
    expect(readFileSync(join(recvDir, 'keep.bin')).equals(keep.content)).toBe(true)
    expect(() => readFileSync(join(recvDir, 'drop.bin'))).toThrow()
  })

  test('并发会话:第二个发送方拿到 busy(409)', async () => {
    // 让第一个 ask 挂起,占住会话
    let releaseFirst: () => void = () => {}
    askImpl = (req) =>
      new Promise((resolve) => {
        releaseFirst = () => resolve(Object.keys(req.files))
      })

    const f1 = makeFile('first.bin', 1000)
    const f2 = makeFile('second.bin', 1000)
    const p1 = sendFiles(target, selfInfo('S1', 'FP1'), [{ id: f1.id, path: f1.path }])

    // 等第一个会话进入 pending(轮询,不猜固定时长)
    await waitUntil(() => sessions.current?.phase === 'pending')
    const res2 = await sendFiles(target, selfInfo('S2', 'FP2'), [{ id: f2.id, path: f2.path }])
    expect(res2.kind).toBe('busy')

    releaseFirst()
    expect((await p1).kind).toBe('done')
  })

  // transfer-chat::REQ-016/AC-05 needs to know when a file request stops awaiting the answer
  test('sendFiles reports the answer once the receiver accepts, not while it asks', async () => {
    let release: () => void = () => {}
    askImpl = (req) => new Promise((resolve) => (release = () => resolve(Object.keys(req.files))))
    const f = makeFile('answered.bin', 1000)
    let answered = 0
    let answeredWhenUploadArrived = -1
    onUpload = () => {
      if (answeredWhenUploadArrived < 0) answeredWhenUploadArrived = answered
    }
    const sending = sendFiles(target, selfInfo('S', 'FP'), [{ id: f.id, path: f.path }], undefined, () => answered++)
    await waitUntil(() => sessions.current?.phase === 'pending')
    expect(answered).toBe(0)

    release()
    expect((await sending).kind).toBe('done')
    // Reported before the bytes go out, not once the send is over
    expect(answeredWhenUploadArrived).toBe(1)
    expect(answered).toBe(1)
  })

  test('重名文件自动加后缀,不覆盖', async () => {
    const first = makeFile('dup.bin', 1000)
    await sendFiles(target, selfInfo('S', 'FP'), [{ id: first.id, path: first.path }])
    // 再发一个 basename 同为 dup.bin 但内容不同的文件(放在独立子目录避免本地覆盖)
    const secondContent = randomBytes(1200)
    const secondDir = mkdtempSync(join(tmpdir(), 'transfer-send2-'))
    const secondPath = join(secondDir, 'dup.bin')
    writeFileSync(secondPath, secondContent)
    await sendFiles(target, selfInfo('S', 'FP'), [{ id: 'dup.bin', path: secondPath }])
    rmSync(secondDir, { recursive: true, force: true })

    expect(readFileSync(join(recvDir, 'dup.bin')).equals(first.content)).toBe(true)
    expect(readFileSync(join(recvDir, 'dup (1).bin')).equals(secondContent)).toBe(true)
  })

  test('cancel 端点不报错', async () => {
    await expect(cancelSession(target, 'no-such-session')).resolves.toBeUndefined()
  })

  // P1 回归:发送方在接收方弹框挂起期间断开 → respond 后检测到连接已断 → 回滚会话,
  // 不留孤儿(否则后续 prepare 会被 409 挡住直到 idle 超时)。Each file the user accepted then shows
  // 传输中断 / Transfer interrupted at once (transfer-chat section A); a declined one is not reported.
  test('挂起期间发送方断开 → 会话回滚,不挡后续(P1),its accepted files reported interrupted', async () => {
    let releaseAsk: (ids: string[]) => void = () => {}
    askImpl = () => new Promise<string[]>((resolve) => (releaseAsk = resolve))

    // 发起 prepare 后立即 abort(模拟发送方超时断开)
    const prepareUrl = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    const { done, abort } = await httpsPostAbortable(prepareUrl, {
      info: selfInfo('S', 'FP'),
      files: {
        f1: { id: 'f1', fileName: 'a.bin', size: 1, fileType: 'application/octet-stream' },
        f2: { id: 'f2', fileName: 'b.bin', size: 1, fileType: 'application/octet-stream' }
      }
    })

    // 等会话进入 pending,再断开连接
    await waitUntil(() => sessions.current?.phase === 'pending')
    abort()
    await done
    await new Promise((r) => setTimeout(r, 50)) // 让 abort 传播到 server socket

    // 用户此时才"接受" → respond 推进 ACTIVE,但连接已断 → server 应 onCancel 回滚
    releaseAsk(['f1'])
    // 会话应被释放(而非悬挂在 ACTIVE)
    await waitUntil(() => sessions.current === null)
    expect(sessions.current).toBeNull()
    // the report follows the rollback; without it the assertion below shows what was reported
    await waitUntil(() => failures.length > 0).catch(() => {})
    expect(failures).toEqual([['f1', 'interrupted']])

    // 后续正常发送不被 409 挡住
    askImpl = async (req) => Object.keys(req.files)
    const f = makeFile('after.bin', 500)
    const res = await sendFiles(target, selfInfo('S2', 'FP2'), [{ id: f.id, path: f.path }])
    expect(res.kind).toBe('done')
  })

  // cancel 端到端:传输中途发送方 cancel → 会话清理(§9 验收 6);its files reported cancelled: app-core.e2e.test.ts
  test('发送方 cancel 会话 → 清理(cancel 端到端)', async () => {
    const f = makeFile('c.bin', 1000)
    const res = await sendFiles(target, selfInfo('S', 'FP'), [{ id: f.id, path: f.path }])
    expect(res.kind).toBe('done')
    // done 后会话已自然清理;这里验证一个 active 会话被 cancel 的通知路径:
    // 构造一个挂起接受、拿到 sessionId 后 cancel
    let sid = ''
    askImpl = async (req) => Object.keys(req.files)
    const g = makeFile('d.bin', 1000)
    // 手动走 prepare 拿 sessionId
    const prep = await httpsPostJson(
      `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`,
      {
        info: selfInfo('S', 'FP'),
        files: { [g.id]: { id: g.id, fileName: 'd.bin', size: 1000, fileType: 'application/octet-stream' } }
      }
    )
    sid = (await prep.json()).sessionId as string
    expect(sessions.current?.phase).toBe('active')
    await cancelSession(target, sid)
    expect(sessions.current).toBeNull()
  })

  // S2 回归:同一会话内并发上传两个同名(basename)不同内容的文件,
  // 不能相互覆盖(原 existsSync 去重有 TOCTOU)。两个文件都应完整落盘为不同名字。
  test('同会话并发同名文件不互相覆盖(S2)', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'send-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'send-b-'))
    const contentA = randomBytes(8000)
    const contentB = randomBytes(9000)
    writeFileSync(join(dirA, 'same.bin'), contentA)
    writeFileSync(join(dirB, 'same.bin'), contentB)

    const res = await sendFiles(target, selfInfo('Sender', 'FP_SEND'), [
      { id: 'fileA', path: join(dirA, 'same.bin') },
      { id: 'fileB', path: join(dirB, 'same.bin') }
    ])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    expect(res.kind).toBe('done')

    // 两份内容都必须完整存在(名字为 same.bin 和 same (1).bin,顺序不定)
    const got = [
      readFileSync(join(recvDir, 'same.bin')),
      readFileSync(join(recvDir, 'same (1).bin'))
    ]
    const gotHashes = got.map((b) => sha256(b)).sort()
    const wantHashes = [sha256(contentA), sha256(contentB)].sort()
    expect(gotHashes).toEqual(wantHashes)
  })

  // ── 聊天 UI 传输层(§11.2)──────────────────────────────

  test('文本消息:走 prepare-upload 直接入流,不产生 upload,对方回 204', async () => {
    let askCalled = false
    askImpl = async (req) => {
      askCalled = true
      return Object.keys(req.files)
    }
    const res = await sendText(target, selfInfo('Sender', 'FP_SEND'), '你好,这是一条消息')
    expect(res.kind).toBe('done')
    expect(receivedTexts).toEqual(['你好,这是一条消息'])
    expect(askCalled).toBe(false) // 文本不询问用户
    expect(sessions.current).toBeNull() // accepted-empty 后会话已清理
    expect(uploadCount).toBe(0) // 真断言:文本不产生任何 upload 请求(§11.2)
  })

  test('文本消息:会话立即释放,不挡后续传输', async () => {
    await sendText(target, selfInfo('S', 'FP'), 'msg1')
    // 紧接着发文件应正常(单会话锁已释放)
    const f = makeFile('after-text.bin', 1000)
    const res = await sendFiles(target, selfInfo('S', 'FP'), [{ id: f.id, path: f.path }])
    expect(res.kind).toBe('done')
    expect(readFileSync(join(recvDir, 'after-text.bin')).equals(f.content)).toBe(true)
  })

  // 回归:连发两条相同文本,接收端应收到两条(曾只收到一条 = 第二条被去重/挡掉)
  test('文本消息:连发两条相同内容都应收到', async () => {
    const r1 = await sendText(target, selfInfo('S', 'FP'), 'hi')
    const r2 = await sendText(target, selfInfo('S', 'FP'), 'hi')
    expect(r1.kind).toBe('done')
    expect(r2.kind).toBe('done')
    expect(receivedTexts).toEqual(['hi', 'hi'])
  })

  // transfer-chat::REQ-016/AC-03, section A rows: a text is taken whatever the single session is
  // doing, from the asking device itself or another, and the pending request stays as it was (a text
  // from the asking device is not a retry). A file request from another device still gets 409.
  test.each([
    { name: 'the asking device', fp: 'FP_ASK' },
    { name: 'another device', fp: 'FP_OTHER' }
  ])('a text from $name while a file request is asked about → 204 and in the stream; the request stays and can be accepted', async ({ fp }) => {
    let release: () => void = () => {}
    askImpl = (req) => new Promise((resolve) => (release = () => resolve(Object.keys(req.files))))
    const f = makeFile('asked.bin', 1000)
    const asking = sendFiles(target, selfInfo('Asker', 'FP_ASK'), [{ id: f.id, path: f.path }])
    await waitUntil(() => sessions.current?.phase === 'pending')
    const pendingSession = sessions.current?.sessionId

    const res = await sendText(target, selfInfo('Texter', fp), 'while asked')
    expect(res.kind).toBe('done')
    expect(receivedTexts).toEqual(['while asked'])
    expect(sessions.current).toEqual({ phase: 'pending', sessionId: pendingSession })

    const other = makeFile('other.bin', 1000)
    expect((await sendFiles(target, selfInfo('Other', 'FP_OTHER'), [{ id: other.id, path: other.path }])).kind).toBe('busy')

    release()
    expect((await asking).kind).toBe('done')
    expect(readFileSync(join(recvDir, 'asked.bin')).equals(f.content)).toBe(true)
  })

  // transfer-chat::REQ-016/AC-03: while files are being received (the session active, an upload awaited)
  test('a text while files are received → 204 and in the stream; the receiving session goes on', async () => {
    const f = makeFile('active.bin', 1000)
    const prep = await httpsPostJson(`https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`, {
      info: selfInfo('Sender', 'FP_SEND'),
      files: { [f.id]: { id: f.id, fileName: f.id, size: 1000, fileType: 'application/octet-stream' } }
    })
    expect(prep.status).toBe(200)
    const active = sessions.current
    expect(active?.phase).toBe('active')

    const res = await sendText(target, selfInfo('Sender', 'FP_SEND'), 'while receiving')
    expect(res.kind).toBe('done')
    expect(receivedTexts).toEqual(['while receiving'])
    expect(sessions.current).toEqual(active)
  })

  // The receiver's own bound: a sender that does not apply the send limit (this transport-level
  // sendText has none) can still put any size into the text. 64 KiB = 65536 bytes = 21845
  // three-byte characters (65535 bytes) plus the first byte of the next one, which becomes one U+FFFD.
  test('a text over 64 KiB is cut at 64 KiB of UTF-8, and a character split by the cut becomes one U+FFFD', async () => {
    const res = await sendText(target, selfInfo('S', 'FP'), '€'.repeat(30000)) // 90000 bytes
    expect(res.kind).toBe('done')
    expect(receivedTexts).toEqual(['€'.repeat(21845) + '�'])
  })

  test('自动接收开启:文件不询问用户,直接落盘', async () => {
    autoAcceptImpl = () => true // 全部自动接收
    let askCalled = false
    askImpl = async (req) => {
      askCalled = true
      return Object.keys(req.files)
    }
    const f = makeFile('auto.bin', 3000)
    const res = await sendFiles(target, selfInfo('S', 'FP'), [{ id: f.id, path: f.path }])
    expect(res.kind).toBe('done')
    expect(askCalled).toBe(false) // 自动接收,未询问
    expect(readFileSync(join(recvDir, 'auto.bin')).equals(f.content)).toBe(true)
  })

  test('自动接收关闭:文件仍走用户确认', async () => {
    autoAcceptImpl = () => false
    let askCalled = false
    askImpl = async (req) => {
      askCalled = true
      return Object.keys(req.files)
    }
    const f = makeFile('manual.bin', 1000)
    await sendFiles(target, selfInfo('S', 'FP'), [{ id: f.id, path: f.path }])
    expect(askCalled).toBe(true) // 关闭时必须询问
  })

  // 双向发现"用法 A":定向 POST /register 回应,拿回对方 info(替代 UDP 多播回应)
  test('registerTo:定向 POST /register 成功 → 拿回对方 info(带 textsAlongsideFiles),并触发对方 onRegister', async () => {
    let registered: string | null = null
    // 重建 server 以挂 onRegister(默认 setup 没挂)
    await server.close()
    const rx = await makeReceiverTls()
    server = createHttpServer({
      sessions,
      tls: rx.tls,
      selfInfo: () => ({ ...selfInfo('Receiver', rx.fingerprint), textsAlongsideFiles: true }),
      receiveDir: () => recvDir,
      onPrepareAsk: (_id, req) => askImpl(req),
      onTextMessage: (text) => receivedTexts.push(text),
      shouldAutoAcceptFiles: (files) => autoAcceptImpl(files),
      onRegister: (info) => (registered = info.fingerprint)
    })
    const address = await server.listen({ host: HOST, port: 0 })
    // register 走不 pin 的 discoveryAgent(B1),fingerprint 占位即可
    target = {
      address: HOST,
      port: Number(new URL(address).port),
      protocol: 'https',
      fingerprint: rx.fingerprint
    }

    const peer = await registerTo(target, selfInfo('Sender', 'FP_SEND'))
    expect(peer?.fingerprint).toBe(rx.fingerprint) // 拿回对方(server)的 info
    // discovery::REQ-001/AC-02: the answer to register carries textsAlongsideFiles too
    expect(peer?.textsAlongsideFiles).toBe(true)
    expect(registered).toBe('FP_SEND') // 对方 onRegister 收到我们的 fingerprint
  })

  // discovery::REQ-004/AC-03
  test('POST /register from a fingerprint that breaks the fingerprint rule is answered 400 and registers nothing', async () => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/register`
    const rejected = await httpsPostJson(url, selfInfo('Long', 'x'.repeat(129)))
    expect(rejected.status).toBe(400)
    const longest = 'y'.repeat(128)
    const accepted = await httpsPostJson(url, selfInfo('Longest', longest))
    expect(accepted.status).toBe(200)
    expect(registered).toEqual([longest])
  })

  // discovery::REQ-004/AC-03
  test.each([
    { path: 'text', autoAccept: false, fileType: 'text', status: 204 },
    { path: 'auto', autoAccept: true, fileType: 'application/octet-stream', status: 200 },
    { path: 'ask', autoAccept: false, fileType: 'application/octet-stream', status: 200 }
  ])(
    'POST /prepare-upload on the $path path from a fingerprint that breaks the fingerprint rule is answered 400 and opens no session',
    async ({ path, autoAccept, fileType, status }) => {
      autoAcceptImpl = () => autoAccept
      const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
      const request = (fp: string): Record<string, unknown> => ({
        info: selfInfo('S', fp),
        files: { f1: { id: 'f1', fileName: 'f1.txt', size: 4, fileType, preview: fileType === 'text' ? 'kept' : undefined } }
      })
      const rejected = await httpsPostJson(url, request('x'.repeat(129)))
      expect(rejected.status).toBe(400)
      expect(sessions.current).toBeNull()
      const longest = 'y'.repeat(128)
      const accepted = await httpsPostJson(url, request(longest))
      expect(accepted.status).toBe(status)
      expect(reached).toEqual([[path, longest]])
    }
  )

  test.each(['constructor', 'toString'])(
    'a file offered under the id %s gets a token from POST /prepare-upload, and POST /upload with it stores the file',
    async (id) => {
      const base = `https://${HOST}:${target.port}/api/localsend/v2`
      const content = randomBytes(300)
      const prepared = await httpsPostJson(`${base}/prepare-upload`, {
        info: selfInfo('S', 'FP'),
        files: { [id]: { id, fileName: 'odd-id.bin', size: content.length, fileType: 'application/octet-stream' } }
      })
      expect(prepared.status).toBe(200)
      const { sessionId, files } = (await prepared.json()) as { sessionId: string; files: Record<string, string> }
      const tokens = Object.entries(files)
      expect(tokens.map(([fileId]) => fileId)).toEqual([id])
      const query = new URLSearchParams({ sessionId, fileId: id, token: tokens[0][1] })
      expect(await httpsPostBytes(`${base}/upload?${query}`, content)).toBe(200)
      expect(readFileSync(join(recvDir, 'odd-id.bin')).equals(content)).toBe(true)
    }
  )

  // discovery::REQ-005: a body is held in memory whole, before anything in it is looked at
  test('a request that is too large is refused unread; one that names ten thousand files, and a larger file, are taken', async () => {
    const base = `https://${HOST}:${target.port}/api/localsend/v2`
    const [KB, MB] = [1024, 1024 ** 2]
    const info = selfInfo('Sender', 'c'.repeat(64))
    const empty = Buffer.byteLength(JSON.stringify({ ...info, padding: '' }))
    expect((await httpsPostJson(`${base}/register`, { ...info, padding: 'x'.repeat(64 * KB - empty) })).status).toBe(200)
    // Only the length is sent: the answer comes without a byte of the body
    const answerToLength = (path: string, length: number): Promise<unknown> =>
      new Promise((resolve) => {
        const headers = { 'content-type': 'application/json', 'content-length': length }
        const req = httpsRequest(`${base}/${path}`, { method: 'POST', rejectUnauthorized: false, headers }, (res) => {
          resolve(res.statusCode)
          req.destroy()
        })
        req.on('error', resolve)
        req.setTimeout(2000, () => req.destroy(new Error('no answer')))
        req.flushHeaders()
      })
    expect(await answerToLength('register', 64 * KB + 1)).toBe(413)
    expect(await answerToLength('prepare-upload', 8 * MB + 1)).toBe(413)
    expect(registered).toHaveLength(1)

    askImpl = async () => false
    const files = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => {
      const id = String(i).padStart(36, '0')
      return [id, { id, fileName: `${'图'.repeat(80)}${i}.png`, size: 1, fileType: 'application/octet-stream', sha256: 'a'.repeat(64), resumeKey: id }]
    }))
    expect((await httpsPostJson(`${base}/prepare-upload`, { info, files })).status).toBe(403)
    expect(reached).toEqual([['ask', info.fingerprint]])

    askImpl = async (req) => Object.keys(req.files)
    const large = makeFile('large.bin', 9 * MB)
    expect((await sendFiles(target, info, [large])).kind).toBe('done')
    expect(readFileSync(join(recvDir, 'large.bin')).equals(large.content)).toBe(true)
  })

  // discovery::REQ-005: what one such request may take is not what many may
  test('while others hold large requests that do not end, another large one is refused, and a text still arrives', async () => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    const size = 8 * 1024 ** 2
    const part = Buffer.alloc(size - 1, 0x20)
    const open = (): ReturnType<typeof httpsRequest> =>
      httpsRequest(url, { method: 'POST', rejectUnauthorized: false, headers: { 'content-type': 'application/json', 'content-length': size } })
    const holding = Array.from({ length: 4 }, open)
    try {
      await Promise.all(holding.map((req) => new Promise<void>((resolve) => req.on('error', () => {}).write(part, () => resolve()))))
      const fifth = open()
      holding.push(fifth)
      const status = new Promise((resolve) => fifth.on('response', (res) => resolve(res.statusCode)).on('error', resolve))
      fifth.write(part.subarray(0, 100 * 1024)) // had it more to write, it might meet the closed connection before the answer
      expect(await status).toBe(503)
      expect((await sendText(target, selfInfo('Sender', 'FP_SEND'), 'hello')).kind).toBe('done')
      expect(receivedTexts).toEqual(['hello'])
    } finally {
      for (const req of holding) req.destroy()
    }
  })

  // discovery::REQ-005: the limit is not for files, nor is one ever read as JSON. LocalSend up to 1.17 names the file's type.
  // Each is alone in its request, as a text message is: a text file without its text is no message (transfer-chat section E)
  test.each([
    ['data.json', 'application/json', '{"rows":[1,2,3]}'],
    ['broken.json', 'application/json', '{"rows": // a comment'],
    ['long.json', 'application/json', '1'.repeat(9 * 1024 ** 2)],
    ['notes.txt', 'text/plain', 'Some notes\n']
  ])('%s, uploaded as %s, arrives whole', async (fileName, fileType, text) => {
    const base = `https://${HOST}:${target.port}/api/localsend/v2`
    const body = Buffer.from(text)
    const meta = { id: 'f', fileName, size: body.length, fileType, sha256: sha256(body) }
    const answer = await httpsPostJson(`${base}/prepare-upload`, { info: selfInfo('LocalSend', 'c'.repeat(64)), files: { f: meta } })
    expect(answer.status).toBe(200)
    const { sessionId, files } = (await answer.json()) as { sessionId: string; files: Record<string, string> }
    expect(await httpsPostBytes(`${base}/upload?sessionId=${sessionId}&fileId=f&token=${files.f}`, body, fileType)).toBe(200)
    expect(readFileSync(join(recvDir, fileName)).equals(body)).toBe(true)
    expect(reached).toEqual([['ask', 'c'.repeat(64)]])
  })

  // transfer-chat section E: as LocalSend sends one
  test.each(['Hello', ''])('a text/plain file with its text, "%s", is a text message', async (preview) => {
    const files = { f: { id: 'f', fileName: 'f.txt', size: preview.length, fileType: 'text/plain', preview } }
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    expect((await httpsPostJson(url, { info: selfInfo('LocalSend', 'c'.repeat(64)), files })).status).toBe(204)
    expect(reached).toEqual([['text', 'c'.repeat(64)]])
  })

  // discovery::REQ-006/AC-01
  test('what a device tells of itself is cut to what is used, whichever request it comes with', async () => {
    const base = `https://${HOST}:${target.port}/api/localsend/v2`
    const info = { ...selfInfo('x'.repeat(50_000), 'c'.repeat(64)), port: 1234, padding: 'x'.repeat(1000) }
    const file = { id: 'f', fileName: 'f.bin', size: 1, fileType: 'application/octet-stream' }
    const text = { ...file, fileType: 'text', preview: 'Hello' }
    expect((await httpsPostJson(`${base}/register`, info)).status).toBe(200)
    expect((await httpsPostJson(`${base}/prepare-upload`, { info, files: { f: text } })).status).toBe(204)
    askImpl = async () => false
    expect((await httpsPostJson(`${base}/prepare-upload`, { info, files: { f: file } })).status).toBe(403)
    autoAcceptImpl = () => true
    expect((await httpsPostJson(`${base}/prepare-upload`, { info, files: { f: file } })).status).toBe(200)
    expect(reached.map(([path]) => path)).toEqual(['text', 'ask', 'auto'])
    expect(told).toEqual(Array(4).fill({ ...selfInfo('x'.repeat(128), 'c'.repeat(64)), port: 1234, textsAlongsideFiles: false }))
  })

  // discovery::REQ-006/AC-05
  test('a request that names more than 30,000 files is refused', async () => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    const info = selfInfo('Sender', 'c'.repeat(64))
    askImpl = async () => false
    const naming = (count: number): object =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, { id: `f${i}`, fileName: `${i}`, size: 1, fileType: 'x' }]))
    expect((await httpsPostJson(url, { info, files: naming(30_001) })).status).toBe(413)
    expect(reached).toEqual([])
    expect(sessions.current).toBeNull()
    expect((await httpsPostJson(url, { info, files: naming(30_000) })).status).toBe(403)
    expect(reached).toHaveLength(1)
  })

  // discovery::REQ-006/AC-06
  test.each([
    ['no name', { fileName: undefined }],
    ['a name that is no text', { fileName: 5 }],
    ['a name of more than 4,096 characters', { fileName: 'x'.repeat(4097) }],
    ['no size', { size: undefined }],
    ['a size that is no number', { size: '1' }],
    ['a size below zero', { size: -1 }],
    ['a size that is no whole number', { size: 0.5 }],
    // The store takes it and then throws whenever the message is read, at every start too
    ['a size the store cannot give back', { size: 2 ** 53 }],
    ['a SHA-256 of more than 128 characters', { sha256: 'a'.repeat(129) }],
    ['a resume key of more than 128 characters', { resumeKey: 'a'.repeat(129) }]
  ])('a request with a file that has %s is refused, and does not keep the receiver', async (_, odd) => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    const info = selfInfo('Sender', 'c'.repeat(64))
    const file = { id: 'f', fileName: 'x'.repeat(4096), size: 0, fileType: 'x', sha256: 'a'.repeat(128), resumeKey: 'a'.repeat(128) }
    for (const files of [{ g: { ...file, ...odd } }, { f: file, g: { ...file, ...odd } }, { g: null }, { f: file, g: null }]) {
      expect((await httpsPostJson(url, { info, files })).status).toBe(400)
    }
    expect(reached).toEqual([])
    askImpl = async () => false
    expect((await httpsPostJson(url, { info: selfInfo('Other', 'd'.repeat(64)), files: { f: file } })).status).toBe(403)
  })

  test('a request with a file whose id has more than 1,024 characters is refused', async () => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    const named = (id: string): object => ({ info: selfInfo('Sender', 'c'.repeat(64)), files: { [id]: { id, fileName: 'f', size: 0, fileType: 'x' } } })
    askImpl = async () => false
    expect((await httpsPostJson(url, named('x'.repeat(1025)))).status).toBe(400)
    expect(reached).toEqual([])
    expect((await httpsPostJson(url, named('x'.repeat(1024)))).status).toBe(403)
  })

  // discovery::REQ-006/AC-08: a transfer that waits holds its request for a day
  test.each([
    ['asked about', false],
    ['accepted without asking', true]
  ])('of the files of a request that is %s only what is used is kept', async (_, auto) => {
    const taken = vi.spyOn(sessions, 'onPrepareUpload')
    let given: PrepareUploadRequest['files'] = {}
    askImpl = async (req) => {
      given = req.files
      return false
    }
    autoAcceptImpl = (files) => {
      given = files
      return auto
    }
    const long = 'x'.repeat(100_000)
    const more = { id: long, preview: long, metadata: { modified: long }, padding: [[], [], long] }
    const files = {
      a: { ...more, fileName: 'a.bin', size: 1, fileType: 'x', sha256: 'a'.repeat(64), resumeKey: 'k' },
      // LocalSend's protocol allows null for a SHA-256
      b: { ...more, fileName: 'b.bin', size: 2, fileType: long, sha256: null, resumeKey: 5 }
    }
    const answer = await httpsPostJson(`https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`, { info: selfInfo('Sender', 'c'.repeat(64)), files })
    expect(answer.status).toBe(auto ? 200 : 403)
    expect(Object.entries(given)).toEqual([
      ['a', { id: 'a', fileName: 'a.bin', size: 1, fileType: 'x', sha256: 'a'.repeat(64), resumeKey: 'k' }],
      ['b', { id: 'b', fileName: 'b.bin', size: 2, fileType: '' }]
    ])
    expect(taken.mock.calls.map(([req]) => req.files)).toEqual([given])
  })

  const resumable = (count: number, prefix: string): PrepareUploadRequest['files'] =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => {
        const id = `${prefix}${i}`
        return [id, { id, fileName: id, size: 1, fileType: 'x', sha256: 'a'.repeat(64), resumeKey: id }]
      })
    )

  // discovery::REQ-006/AC-07
  test('files are accepted without asking only while no more than 30,000 wait to continue, these included', async () => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    const info = selfInfo('Sender', 'c'.repeat(64))
    autoAcceptImpl = () => true
    expect((await httpsPostJson(url, { info, files: resumable(20_000, 'a') })).status).toBe(200)
    ahead = 60_000
    expect(sessions.sweep().waiting?.fileIds).toHaveLength(20_000)
    askImpl = async () => false
    expect((await httpsPostJson(url, { info, files: resumable(10_001, 'b') })).status).toBe(403)
    expect((await httpsPostJson(url, { info, files: resumable(10_000, 'b') })).status).toBe(200)
    expect(reached.map(([path]) => path)).toEqual(['auto', 'ask', 'auto'])
  })

  test('while what is kept for the files of a request is looked for, the app goes on with other things', async () => {
    const url = `https://${HOST}:${target.port}/api/localsend/v2/prepare-upload`
    let [claims, turns] = [0, 0]
    onClaim = () => {
      if (claims++ === turns) setImmediate(() => turns++)
    }
    const answer = await httpsPostJson(url, { info: selfInfo('Sender', 'c'.repeat(64)), files: resumable(100, 'a') })
    expect(answer.status).toBe(200)
    expect(claims).toBe(100)
    expect(turns).toBeGreaterThan(90)
  })

  // discovery::REQ-005/AC-05
  test('no more than 2,048 connections are taken at once', async () => {
    expect(server.server.maxConnections).toBe(2048)
    // What happens at the limit is driven with a low one: each connection takes one of the system's ports, and with
    // thousands open one of them is soon a port that another test file listens on
    server.server.maxConnections = 8
    const open: Socket[] = []
    const connected = (): Promise<Socket> =>
      new Promise((resolve, reject) => {
        const socket = connect(target.port, HOST, () => resolve(socket)).on('error', reject).resume()
        open.push(socket)
      })
    const taken = (): Promise<number> => new Promise((resolve) => server.server.getConnections((_, count) => resolve(count)))
    const untilTaken = async (count: number): Promise<void> => {
      while ((await taken()) !== count) await new Promise((resolve) => setTimeout(resolve, 1))
    }
    try {
      await Promise.all(Array.from({ length: 8 }, connected))
      await untilTaken(8)
      const closed = (socket: Socket): Promise<boolean> =>
        Promise.race([
          new Promise<boolean>((resolve) => socket.on('close', () => resolve(true))),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000))
        ])
      expect(await closed(await connected())).toBe(true)
      expect(open.filter((s) => !s.destroyed)).toHaveLength(8)
      open[0].destroy()
      await untilTaken(7)
      expect(await closed(await connected())).toBe(false)
    } finally {
      for (const socket of open) socket.destroy()
    }
  })

  // discovery::REQ-005: the answer of a device that merely announced itself is read too
  test('an answer that is too large ends the request, and is not held', async () => {
    const peer = await makeReceiverTls()
    const MB = Buffer.alloc(1024 ** 2, 0x20)
    let sent = 0
    const endless = createServer(peer.tls, (_req, res) => {
      res.on('error', () => {})
      const more = (): void => {
        while (!res.destroyed && sent < 50) {
          sent++
          if (!res.write(MB)) return void res.once('drain', more)
        }
        res.end(JSON.stringify(selfInfo('Peer', peer.fingerprint)))
      }
      more()
    })
    await new Promise<void>((resolve) => endless.listen(0, HOST, resolve))
    const { port } = endless.address() as AddressInfo
    const to: SendTarget = { address: HOST, port, protocol: 'https', fingerprint: peer.fingerprint }
    try {
      expect(await registerTo(to, selfInfo('Sender', 'FP_SEND'))).toBeNull()
      expect(sent).toBeLessThan(20)
      const file = makeFile('a.bin', 10)
      expect((await sendFiles(to, selfInfo('Sender', 'FP_SEND'), [file])).kind).toBe('error')
      expect(sent).toBeLessThan(50)
    } finally {
      endless.closeAllConnections()
      endless.close()
    }
  })

  // discovery::REQ-005/AC-04: the answer to a list of files names them all
  test('the answer to a prepare-upload may be larger than any other', async () => {
    const peer = await makeReceiverTls()
    const server = createServer(peer.tls, (req, res) => {
      req.resume()
      res.end(JSON.stringify({ ...selfInfo('Peer', peer.fingerprint), sessionId: 's', files: {}, padding: 'x'.repeat(100 * 1024) }))
    })
    await new Promise<void>((resolve) => server.listen(0, HOST, resolve))
    const to: SendTarget = { address: HOST, port: (server.address() as AddressInfo).port, protocol: 'https', fingerprint: peer.fingerprint }
    try {
      expect(await registerTo(to, selfInfo('Sender', 'FP_SEND'))).toBeNull()
      expect((await sendText(to, selfInfo('Sender', 'FP_SEND'), 'hello')).kind).toBe('done')
      expect((await sendFiles(to, selfInfo('Sender', 'FP_SEND'), [makeFile('a.bin', 10)])).kind).toBe('done')
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test('registerTo:目标不可达 → 静默返 null,不抛', async () => {
    // 连一个没人监听的端口(afterEach 会关真 server;这里直接指一个死端口)
    const dead: SendTarget = { address: HOST, port: 1, protocol: 'https', fingerprint: 'x' }
    const peer = await registerTo(dead, selfInfo('Sender', 'FP_SEND'))
    expect(peer).toBeNull()
  })
})

// TLS 指纹 pinning(核心安全断言,docs/adr/0004-https-self-signed-tofu.md)。
// 独立 describe:各自起 server,精确控制 target.fingerprint。
describe('TLS 指纹 pinning', () => {
  let server: FastifyInstance
  let recvDir: string
  let sendDir: string
  let port: number
  let realFp: string

  beforeEach(async () => {
    recvDir = mkdtempSync(join(tmpdir(), 'pin-recv-'))
    sendDir = mkdtempSync(join(tmpdir(), 'pin-send-'))
    const rx = await makeReceiverTls()
    realFp = rx.fingerprint
    server = createHttpServer({
      sessions: new SessionManager({ now: () => Date.now() }),
      tls: rx.tls,
      selfInfo: () => selfInfo('Receiver', rx.fingerprint),
      receiveDir: () => recvDir,
      onPrepareAsk: async (_id, req) => Object.keys(req.files), // 全接受
      onTextMessage: () => {},
      shouldAutoAcceptFiles: () => false
    })
    const address = await server.listen({ host: HOST, port: 0 })
    port = Number(new URL(address).port)
  })

  afterEach(async () => {
    await server.close()
    rmSync(recvDir, { recursive: true, force: true })
    rmSync(sendDir, { recursive: true, force: true })
  })

  function file(): { id: string; path: string } {
    const p = join(sendDir, 'x.bin')
    writeFileSync(p, randomBytes(500))
    return { id: 'x.bin', path: p }
  }

  test('指纹匹配 → 传输成功', async () => {
    const target: SendTarget = { address: HOST, port, protocol: 'https', fingerprint: realFp }
    const res = await sendFiles(target, selfInfo('S', 'FP_S'), [file()])
    expect(res.kind).toBe('done')
  })

  test('指纹不匹配 → pinning 拒绝,传输失败(不落盘)', async () => {
    const wrong = realFp.replace(/[0-9A-F]/, (c) => (c === 'A' ? 'B' : 'A')) // 改一位
    const target: SendTarget = { address: HOST, port, protocol: 'https', fingerprint: wrong }
    const res = await sendFiles(target, selfInfo('S', 'FP_S'), [file()])
    expect(res.kind).toBe('error')
    // 未落盘
    expect(existsSync(join(recvDir, 'x.bin'))).toBe(false)
  })

  test('空指纹 → fail-closed,传输失败(B3)', async () => {
    const target: SendTarget = { address: HOST, port, protocol: 'https', fingerprint: '' }
    const res = await sendFiles(target, selfInfo('S', 'FP_S'), [file()])
    expect(res.kind).toBe('error')
  })
})

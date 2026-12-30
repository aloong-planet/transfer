// 发送方 HTTPS client(见 docs/DESIGN §1.1、§5.1、docs/adr/0004-https-self-signed-tofu.md)
//
// 流程:prepare-upload → 对每个被接受的 fileId 并行 upload(裸二进制)。
// 超时契约:prepare-upload 用 T_SENDER_MS(≥ 接收方弹框超时,DESIGN §5.1)。
//
// HTTPS 改造:全走 node:https(不用 fetch —— undici 做指纹 pin 别扭、Electron net 打自签名静默失败)。
// - prepare/upload/cancel:pinnedAgent(TOFU:接受自签名 + 校验证书指纹 = target.fingerprint)。
// - register:discoveryAgent(不 pin —— 此刻可能还没登记对方,无指纹可 pin;B1)。

import { basename } from 'node:path'
import { statSync, createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import https from 'node:https'
import tls from 'node:tls'
import { Transform } from 'node:stream'
import { EP, T_SENDER_MS, T_UPLOAD_IDLE_MS, T_CONNECT_MS } from '@shared/protocol'
import { createIdleTimer } from './idle-timer'
import { FILE_LIST_BYTES, readBody, SMALL_BODY_BYTES } from './body'
import type { DeviceInfo, FileMeta, PrepareUploadResponse } from '@shared/types'
import { tenAtATime } from './ten-at-a-time'
import { encodeTextMessage } from './text-message'

export interface SendTarget {
  address: string
  port: number
  protocol: 'http' | 'https'
  /** 对端证书指纹(发现阶段记住),用于 TLS pinning(docs/adr/0004-https-self-signed-tofu.md)。
   *  register 路径不 pin(discoveryAgent),此字段可为占位。 */
  fingerprint: string
}

export interface SendFile {
  id: string
  path: string
  /** The file's resumeKey (ADR-0028): a resend carries the failed message's (transfer-chat::REQ-014/AC-04); made anew when absent */
  resumeKey?: string
}

/** How one accepted file of a send ended */
export type FileOutcome =
  | { kind: 'done' }
  /** Its connection broke and the receiver resumes: it continues later (transfer-chat::REQ-012/AC-01) */
  | { kind: 'waiting' }
  /** `gone`: its connection broke, and the receiver does not resume */
  | { kind: 'failed'; message: string; status?: number; code?: string; gone?: true }

/**
 * Whether a file ended because its connection broke or its receiver waits, so that the next one would end the same way; not
 * by a refusal, or for want of the file
 */
export function foundGone(outcome: FileOutcome): boolean {
  return outcome.kind === 'waiting' || (outcome.kind === 'failed' && outcome.gone === true)
}

/** An accepted file of a send, with how it ended and what it needs to continue */
export interface SentFile {
  fileId: string
  token: string
  outcome: FileOutcome
}

export type SendResult =
  | { kind: 'done'; sessionId: string; sent: string[] }
  /** Not every accepted file arrived: each with its outcome, waiting only with a receiver that resumes (transfer-chat::REQ-018/AC-02) */
  | { kind: 'stopped'; sessionId: string; files: SentFile[] }
  | { kind: 'rejected' } // 对方 403
  | { kind: 'busy' } // 对方 409
  | { kind: 'error'; message: string; status?: number; code?: string }

// ── TLS agents ──────────────────────────────────────────────────────────

/**
 * 指纹 pinning agent(TOFU:接受自签名,但 pin 证书指纹)。按 fingerprint 缓存复用:
 * 一次 sendFiles(1 prepare + N upload)共用 TLS 握手,keepAlive 免每请求重握手(m2)。
 *
 * ⚠️ **不用 checkServerIdentity**(实测坐实):设 `rejectUnauthorized:false` 接受自签名后,
 * Node **不再调用 checkServerIdentity**(它仅在证书通过链校验后才调)→ 指纹校验形同虚设。
 * 正解:自定义 `createConnection`,用 `tls.connect(rejectUnauthorized:false)` 建连,
 * 在连接回调里**同步比对**握手实际证书(getPeerCertificate)的 fingerprint256,不符即 destroy。
 */
const agentCache = new Map<string, https.Agent>()

/** 造一个带 code='ECERT' 的证书类错误,供上层 classifyError 区分"证书不匹配"与普通网络错误。 */
function certError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = 'ECERT'
  return err
}

function pinnedAgent(target: SendTarget): https.Agent {
  const cached = agentCache.get(target.fingerprint)
  if (cached) return cached
  const agent = new https.Agent({ keepAlive: true, maxCachedSessions: 100 })
  // 覆盖 createConnection:用 tls.connect 建连并在回调里同步 pin(运行时 Agent 支持,官方文档)。
  type CreateConn = (
    opts: tls.ConnectionOptions,
    cb: (err: Error | null, sock?: tls.TLSSocket) => void
  ) => tls.TLSSocket
  ;(agent as unknown as { createConnection: CreateConn }).createConnection = (opts, cb) => {
    const socket = tls.connect({ ...opts, rejectUnauthorized: false }, () => {
      // 握手完成 → 清掉建连超时。⚠️ 回归红线:不清则大文件上传空闲期会被 T_CONNECT_MS 误杀
      //(connect timeout 只管"建连到握手完成",握手后交还请求级 T_UPLOAD_IDLE_MS/T_SENDER_MS)。
      socket.setTimeout(0)
      // fail-closed(B3):期望指纹缺失也要响亮失败,不静默放行
      if (!target.fingerprint) {
        socket.destroy(certError('no pinned fingerprint for target'))
        return
      }
      // 握手实际证书(叶子);证书变则指纹必变(M4:整证书 SHA-256)
      const cert = socket.getPeerCertificate()
      if (!cert || !cert.fingerprint256) {
        socket.destroy(certError('no peer certificate'))
        return
      }
      if (cert.fingerprint256 !== target.fingerprint) {
        socket.destroy(
          certError(`fingerprint mismatch: ${cert.fingerprint256} != ${target.fingerprint}`)
        )
        return
      }
      cb(null, socket) // 通过
    })
    // 建连级短超时:连不上(如对端开 VPN,SYN 被灌进隧道黑洞)时快速失败,不干等 T_SENDER_MS 6min。
    // 只覆盖建连阶段;握手成功回调里 setTimeout(0) 清除(见上)。
    socket.setTimeout(T_CONNECT_MS, () => {
      const err = new Error('connect ETIMEDOUT') as NodeJS.ErrnoException
      err.code = 'ETIMEDOUT'
      socket.destroy(err)
    })
    socket.on('error', (err) => cb(err))
    return socket
  }
  agentCache.set(target.fingerprint, agent)
  return agent
}

/** 发现回应(register)专用 agent:接受任意自签名,**不 pin**(B1)。register 只传公开 DeviceInfo。 */
const discoveryAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: false })

// ── https helpers(把回调式 API 包成 Promise)────────────────────────────

interface HttpsResponse {
  status: number
  body: string
}

/** 发一个带 JSON body 的请求,累积响应体。timeoutMs 为总时长硬超时。 */
function httpsJson(
  agent: https.Agent,
  target: SendTarget,
  path: string,
  method: string,
  jsonBody: unknown,
  timeoutMs: number,
  /** The most the answer may be */
  most = SMALL_BODY_BYTES
): Promise<HttpsResponse> {
  return new Promise((resolve, reject) => {
    const payload = jsonBody === undefined ? undefined : Buffer.from(JSON.stringify(jsonBody))
    const req = https.request(
      {
        host: target.address,
        port: target.port,
        path,
        method,
        agent,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
          : {}
      },
      (res) => {
        readBody(res, most).then(
          (body) => resolve({ status: res.statusCode ?? 0, body }),
          (err) => {
            reject(err)
            req.destroy()
          }
        )
      }
    )
    // 总时长硬超时(非空闲超时:setTimeout 是空闲的,大传输永不触发,M3)
    const timer = setTimeout(() => req.destroy(new Error('request timeout')), timeoutMs)
    const done = (fn: () => void): void => {
      clearTimeout(timer)
      fn()
    }
    req.on('error', (err) => done(() => reject(err)))
    req.on('close', () => clearTimeout(timer))
    if (payload) req.write(payload)
    req.end()
  })
}

/**
 * 流式上传文件(裸二进制 body)。进度计数发生在传输层**拉取** chunk 时(背压驱动),
 * = 真实已发送字节(DESIGN §12.1)。用 pipe(counter).pipe(req),不用 readStream.on('data')(M3)。
 */
export function httpsUpload(
  agent: https.Agent,
  target: SendTarget,
  path: string,
  filePath: string,
  total: number,
  idleMs: number,
  onProgress?: (sent: number, total: number) => void,
  /** Sends the file from this byte on, with `Upload-Offset` (ADR-0028); progress counts the bytes before it as sent */
  offset?: number
): Promise<HttpsResponse> {
  return new Promise((resolve, reject) => {
    const from = offset ?? 0
    const req = https.request({
      host: target.address,
      port: target.port,
      path,
      method: 'POST',
      agent,
      headers: {
        'content-type': 'application/octet-stream',
        // Always stated: the receiver judges it before it takes a byte (transfer-chat::REQ-008/AC-05)
        'content-length': String(Math.max(0, total - from)),
        ...(offset === undefined ? {} : { 'upload-offset': String(offset) })
      }
    })
    /**
     * 空闲超时而非总时长超时:大文件传多久都行,真断线才失败(ADR-0020)。
     *
     * 一个计时器管两个阶段,共用同一份预算:
     *  ① 传输体阶段 —— 下面 counter 的 transform 每被拉一次就 touch。
     *  ② body 交完后等响应 —— 不再有 touch,于是对端最多可以拖 idleMs 才回包(S4 保护)。
     *
     * ⚠️ **touch 的间隔比"每 chunk 一次"粗得多**:pipe 在 `req.write()` 返回 false 后暂停,
     * 而 `drain` 要等用户态缓冲**整个清空**才触发。实测本地环回一次能吞下约 1.4MB 才暂停,
     * 于是两次 touch 的间隔 ≈ 已缓冲字节 / 对端消费速率。idleMs 必须比这个间隔留足余量
     * (1.4MB ÷ 1MB/s 的弱链路 ≈ 1.4s,离 45s 很远),不能按"每 chunk 都会 touch"来估。
     */
    const idle = createIdleTimer(idleMs, () => req.destroy(new Error('upload timeout')))

    req.on('response', (res) => {
      readBody(res, SMALL_BODY_BYTES).then(
        (body) => {
          idle.clear()
          resolve({ status: res.statusCode ?? 0, body })
        },
        (err) => {
          idle.clear()
          reject(err)
          req.destroy()
        }
      )
    })
    req.on('error', (err) => {
      idle.clear()
      reject(err)
    })

    // 计数中间流:_transform 由下游 req.write 背压驱动 → 计的是"已交给传输层"的字节
    let sent = from
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        sent += chunk.length
        // 字节真的被传输层接受了 → 不空闲。背压驱动是这里的关键:对端停止读取时
        // _transform 随之停下,计时器才会到点,正是要捕捉的"卡住了"
        idle.touch()
        onProgress?.(sent, total)
        cb(null, chunk)
      }
    })
    const rs = createReadStream(filePath, { start: from })
    rs.on('error', (err) => {
      idle.clear()
      req.destroy()
      // A failure to read the file is the sender's own, not the connection's: it never waits
      reject(Object.assign(err, { fromFile: true }))
    })
    rs.pipe(counter).pipe(req)
  })
}

// ── 业务:计算文件 map / 发送 ──────────────────────────────────────────

/**
 * 计算文件 sha256(DESIGN §9:发送方主动带 sha256,接收方校验)。
 *
 * **必须逐 chunk 喂,不得 readFile 整份读入**:整份读的峰值内存 = 文件大小(实测 1GB 文件
 * 让主进程 RSS 从 62MB 涨到 1085MB),于是"能发多大文件"被内存而不是磁盘限住。
 * 流式版峰值与文件大小无关。守这条的是 file-hash.test.ts 的峰值 RSS 断言。
 */
export async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function buildFileMap(files: SendFile[]): Promise<Record<string, FileMeta>> {
  const map: Record<string, FileMeta> = {}
  for (const f of files) {
    const size = statSync(f.path).size
    map[f.id] = {
      id: f.id,
      fileName: basename(f.path),
      size,
      fileType: 'application/octet-stream',
      sha256: await fileSha256(f.path),
      // The resume extension (ADR-0028): made for this file when it is first sent, and carried by a resend of it
      resumeKey: f.resumeKey ?? randomUUID()
    }
  }
  return map
}

/**
 * 发送一组文件到目标设备。
 */
export async function sendFiles(
  target: SendTarget,
  selfInfo: DeviceInfo,
  files: SendFile[],
  onProgress?: (fileId: string, sent: number, total: number) => void,
  /** Called once the receiver has accepted, with the ids of the files it accepted, before they go out (transfer-chat::REQ-016/AC-05, REQ-018/AC-03). */
  onAccepted?: (accepted: string[]) => void,
  /** Called once every file has been read for its hash, as the request goes out (transfer-chat::REQ-017/AC-01). */
  onPrepared?: () => void,
  /** Called as each accepted file's upload ends, while the others go on (transfer-chat::REQ-018/AC-01). */
  onFileEnded?: (sessionId: string, file: SentFile) => void
): Promise<SendResult> {
  const agent = pinnedAgent(target)
  let prepareRes: HttpsResponse
  try {
    const fileMap = await buildFileMap(files)
    onPrepared?.()
    prepareRes = await httpsJson(agent, target, EP.prepareUpload, 'POST', { info: selfInfo, files: fileMap }, T_SENDER_MS, FILE_LIST_BYTES)
  } catch (err) {
    return { kind: 'error', message: `prepare-upload failed: ${(err as Error).message}`, code: (err as NodeJS.ErrnoException).code }
  }

  if (prepareRes.status === 403) return { kind: 'rejected' }
  if (prepareRes.status === 409) return { kind: 'busy' }
  if (prepareRes.status !== 200) {
    return { kind: 'error', message: `prepare-upload status ${prepareRes.status}`, status: prepareRes.status }
  }

  const answer = JSON.parse(prepareRes.body) as PrepareUploadResponse
  const { sessionId, files: tokens } = answer
  // A receiver that answers `resume` resumes (ADR-0028); any other one keeps today's behaviour (transfer-chat::REQ-015)
  const resume = typeof answer.resume === 'object' && answer.resume !== null ? answer.resume : null
  const resumable = resume !== null
  const byId = new Map(files.map((f) => [f.id, f]))
  const accepted = Object.entries(tokens).flatMap(([fileId, token]) => {
    const file = byId.get(fileId)
    return file ? [{ fileId, token, path: file.path }] : []
  })
  onAccepted?.(accepted.map((f) => f.fileId))

  const ended = new Map<string, SentFile>()
  const end = (fileId: string, token: string, outcome: FileOutcome): void => {
    const sent: SentFile = { fileId, token, outcome }
    ended.set(fileId, sent)
    onFileEnded?.(sessionId, sent)
  }
  let gone: FileOutcome = { kind: 'waiting' }
  // Each file ends by its own outcome, with a receiver that does not resume too (transfer-chat::REQ-018/AC-02)
  const notStarted = await tenAtATime(accepted, async ({ fileId, token, path }) => {
    // A resent file continues from the bytes the receiver holds for it (transfer-chat::REQ-014/AC-04)
    const held = resume !== null && Object.hasOwn(resume, fileId) ? resume[fileId] : 0
    const offset = Number.isSafeInteger(held) && held > 0 ? held : undefined
    const outcome = await uploadOne(agent, target, uploadPath(sessionId, fileId, token), path, resumable, offset, (sent, t) =>
      onProgress?.(fileId, sent, t)
    )
    end(fileId, token, outcome)
    if (!foundGone(outcome)) return true
    gone = outcome
    return false
  })
  for (const f of notStarted) end(f.fileId, f.token, gone)
  const sent = accepted.flatMap((f) => ended.get(f.fileId) ?? [])
  if (sent.every((f) => f.outcome.kind === 'done')) return { kind: 'done', sessionId, sent: sent.map((f) => f.fileId) }
  return { kind: 'stopped', sessionId, files: sent }
}

function uploadPath(sessionId: string, fileId: string, token: string): string {
  return (
    `${EP.upload}` +
    `?sessionId=${encodeURIComponent(sessionId)}` +
    `&fileId=${encodeURIComponent(fileId)}` +
    `&token=${encodeURIComponent(token)}`
  )
}

/**
 * Uploads one file, from `offset` when given. A connection that breaks (a network error, the idle
 * timeout, the receiver asking for another offset) makes a file of a receiver that resumes wait, and
 * so does its 403; a failure to read the file, or another answer that refuses it, fails it.
 */
async function uploadOne(
  agent: https.Agent,
  target: SendTarget,
  path: string,
  filePath: string,
  resumable: boolean,
  offset: number | undefined,
  onProgress: (sent: number, total: number) => void
): Promise<FileOutcome> {
  let total: number
  try {
    total = statSync(filePath).size
  } catch (err) {
    return { kind: 'failed', message: (err as Error).message, code: (err as NodeJS.ErrnoException).code }
  }
  let res: HttpsResponse
  try {
    res = await httpsUpload(agent, target, path, filePath, total, T_UPLOAD_IDLE_MS, onProgress, offset)
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { fromFile?: boolean }
    if (resumable && !e.fromFile) return { kind: 'waiting' }
    return { kind: 'failed', message: e.message, code: e.code, ...(e.fromFile ? {} : { gone: true }) }
  }
  // 409 to an offset: the receiver holds other bytes than asked; asking again tells which
  if (resumable && offset !== undefined && res.status === 409) return { kind: 'waiting' }
  // 403: the receiver has gone waiting meanwhile, and takes files again once asked about one (transfer-chat::REQ-018/AC-06).
  // What it answers then also ends a file it no longer has
  if (resumable && res.status === 403) return { kind: 'waiting' }
  if (res.status < 200 || res.status >= 300) {
    return { kind: 'failed', message: `upload status ${res.status}`, status: res.status }
  }
  onProgress(total, total) // 补终态 100%
  return { kind: 'done' }
}

/** What a receiver answers when asked how many bytes it holds for a file (HEAD upload, ADR-0028) */
export type HeldResult =
  | { kind: 'held'; offset: number }
  /** 409 busy, 410 cancelled, 404 gone, 403 refused, or another status */
  | { kind: 'status'; status: number }
  /** The receiver could not be reached */
  | { kind: 'unreachable'; message: string; code?: string }

/** Asks the receiver how many bytes it holds for a waiting file (transfer-chat::REQ-012/AC-02) */
export async function queryOffset(
  target: SendTarget,
  sessionId: string,
  fileId: string,
  token: string
): Promise<HeldResult> {
  return new Promise((resolve) => {
    const req = https.request(
      { host: target.address, port: target.port, path: uploadPath(sessionId, fileId, token), method: 'HEAD', agent: pinnedAgent(target) },
      (res) => {
        res.resume()
        const status = res.statusCode ?? 0
        const raw = res.headers['upload-offset']
        const offset = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
        if (status === 204 && Number.isSafeInteger(offset)) resolve({ kind: 'held', offset })
        else resolve({ kind: 'status', status })
      }
    )
    const timer = setTimeout(() => req.destroy(new Error('request timeout')), T_SENDER_MS)
    req.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      resolve({ kind: 'unreachable', message: err.message, code: err.code })
    })
    req.on('close', () => clearTimeout(timer))
    req.end()
  })
}

/** The answer to a DELETE upload: a status the receiver gave, or that it could not be reached */
export type CancelResult = { kind: 'status'; status: number } | { kind: 'unreachable'; message: string; code?: string }

/** Tells the receiver this device cancelled a waiting file (DELETE upload, transfer-chat::REQ-012/AC-06) */
export async function cancelUpload(
  target: SendTarget,
  sessionId: string,
  fileId: string,
  token: string
): Promise<CancelResult> {
  return new Promise((resolve) => {
    const req = https.request(
      { host: target.address, port: target.port, path: uploadPath(sessionId, fileId, token), method: 'DELETE', agent: pinnedAgent(target) },
      (res) => {
        res.resume()
        resolve({ kind: 'status', status: res.statusCode ?? 0 })
      }
    )
    const timer = setTimeout(() => req.destroy(new Error('request timeout')), T_SENDER_MS)
    req.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      resolve({ kind: 'unreachable', message: err.message, code: err.code })
    })
    req.on('close', () => clearTimeout(timer))
    req.end()
  })
}

/**
 * Sends a waiting file from the bytes the receiver holds (transfer-chat::REQ-012/AC-02). The file's size
 * is read again: a file changed meanwhile goes as it is now, and the receiver fails it, by its hash
 * (transfer-chat::REQ-013/AC-02) or, when it grew, by its size (transfer-chat::REQ-008/AC-05).
 */
export async function uploadFrom(
  target: SendTarget,
  sessionId: string,
  fileId: string,
  token: string,
  filePath: string,
  offset: number,
  onProgress?: (sent: number, total: number) => void
): Promise<FileOutcome> {
  return uploadOne(pinnedAgent(target), target, uploadPath(sessionId, fileId, token), filePath, true, offset, (sent, t) =>
    onProgress?.(sent, t)
  )
}

export type SendTextResult =
  | { kind: 'done' } // 对方 204(文本已入流)或 200
  | { kind: 'rejected' } // 403
  | { kind: 'busy' } // 409
  | { kind: 'error'; message: string; status?: number; code?: string }

/**
 * 发送文本消息(DESIGN §11.2):编码成 fileType=text + preview,走 prepare-upload。
 * 对方识别为文本 → 直接入流 → 回 204(不走 upload)。
 */
export async function sendText(
  target: SendTarget,
  selfInfo: DeviceInfo,
  text: string
): Promise<SendTextResult> {
  const { fileId, meta } = encodeTextMessage(text)
  let res: HttpsResponse
  try {
    res = await httpsJson(
      pinnedAgent(target),
      target,
      EP.prepareUpload,
      'POST',
      { info: selfInfo, files: { [fileId]: meta } },
      T_SENDER_MS,
      FILE_LIST_BYTES
    )
  } catch (err) {
    return { kind: 'error', message: `send text failed: ${(err as Error).message}`, code: (err as NodeJS.ErrnoException).code }
  }
  if (res.status === 403) return { kind: 'rejected' }
  if (res.status === 409) return { kind: 'busy' }
  // 204(文本已入流)或 200(对方当普通文件处理了)都算成功
  if (res.status === 204 || res.status === 200) return { kind: 'done' }
  return { kind: 'error', message: `send text status ${res.status}`, status: res.status }
}

/** 通知对方取消会话(DESIGN §5)。fire-and-forget。 */
export async function cancelSession(target: SendTarget, sessionId: string): Promise<void> {
  try {
    await httpsJson(
      pinnedAgent(target),
      target,
      `${EP.cancel}?sessionId=${encodeURIComponent(sessionId)}`,
      'POST',
      undefined,
      T_SENDER_MS
    )
  } catch {
    // 尽力而为
  }
}

/** register 定向回应的超时(短:对方没起 HTTP 就快速放弃,不挂住发现) */
const T_REGISTER_MS = 2000

/**
 * 双向发现"用法 A":收到对方多播 announce 后,向对方定向 `POST /register` 回应本机信息,
 * 让对方也能发现我们(替代原 UDP 多播回应,定向 TCP 更可靠;
 * 见 docs/adr/0005-discovery-respond-via-http-register.md)。
 * **fire-and-forget**:超时/失败/解析异常一律静默返 null,绝不影响发现主流程。
 * **用 discoveryAgent(不 pin,B1)**:此刻可能还没登记对方,无指纹可 pin;register 只传公开信息。
 * @returns 对方在响应体回的 DeviceInfo(可用于顺带刷新登记),失败返 null。
 */
export async function registerTo(
  target: SendTarget,
  selfInfo: DeviceInfo
): Promise<DeviceInfo | null> {
  try {
    const res = await httpsJson(
      discoveryAgent,
      target,
      EP.register,
      'POST',
      selfInfo,
      T_REGISTER_MS
    )
    if (res.status < 200 || res.status >= 300) return null
    const peer = JSON.parse(res.body) as DeviceInfo
    // 校验最小字段,防对方回垃圾
    return peer && typeof peer.fingerprint === 'string' && typeof peer.alias === 'string'
      ? peer
      : null
  } catch {
    return null // 对方没起 HTTP / 超时 / 网络错 / 响应非 JSON —— 静默
  }
}

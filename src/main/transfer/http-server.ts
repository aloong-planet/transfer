// 接收方 HTTP server(Fastify,见 docs/DESIGN §1.1、§5)
//
// 事实层(DESIGN §1.4):upload 是裸二进制,用 addContentTypeParser 交出 request.raw
// pipe 落盘,不用 @fastify/multipart。其他请求的 JSON 由 body.ts 读,有上限(discovery::REQ-005)。

import Fastify, { type FastifyContentTypeParser, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { EP } from '@shared/protocol'
import type { DeviceInfo, FileMeta, PrepareUploadRequest } from '@shared/types'
import { readDeviceInfo } from '../discovery/device-info'
import { SessionManager, type StoppedFiles, type SweepResult } from './session'
import {
  adoptPartial,
  appendToPartial,
  completePartial,
  discardPartial,
  dropKept,
  hasHadBytes,
  heldBytes,
  larger,
  ReceiveError,
  reservePartial,
  type PartialFile
} from './receive-file'
import type { IncomingMessage } from 'node:http'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { readFiles } from './request-files'
import { extractText } from './text-message'
import { FILE_LIST_BYTES, requestBodies, SMALL_BODY_BYTES } from './body'

/**
 * Open connections, idle ones included (discovery::REQ-005/AC-05): with a small body on each they take some 280 MB. Transfer
 * up to 1.3.1 opens one for every file it sends, and another app may
 */
const MOST_CONNECTIONS = 2048
/**
 * Each file of a request is a message of its own (discovery::REQ-006/AC-05). Also how many files may wait to continue and
 * still be joined by files nobody is asked about (AC-07): they are held for a day
 */
const MOST_FILES = 30_000
/** How long the rest of a refused file is read and dropped */
const REST_MS = 2_000

export interface HttpServerDeps {
  sessions: SessionManager
  /** 本机 TLS 证书(PEM):HTTPS server 用(docs/adr/0004-https-self-signed-tofu.md) */
  tls: { key: string; cert: string }
  /** 本机设备信息(GET /info 用) */
  selfInfo: () => DeviceInfo
  /** The receive folder in force. Asking is what notices that the chosen one has failed (spec receive-dir, section C) */
  receiveDir: () => string
  /**
   * 询问用户是否接收(挂起模型,DESIGN §5.1/§11.2)。
   * 返回接受的 fileId 列表(空/false 视为拒绝)。调用方负责挂起+超时(T_ACCEPT_MS)。
   */
  onPrepareAsk: (transferId: string, req: PrepareUploadRequest, fromIp: string) => Promise<string[] | false>
  /** The same device's new request replaced the one still asked about: that ask is closed as expired (transfer-chat section A) */
  onAskReplaced?: (transferId: string) => void
  /** 发现层回调:收到 /register 时登记对方(DESIGN §1.1 fallback) */
  onRegister?: (info: DeviceInfo, address: string) => void
  /** 文件落盘完成回调(供 UI/持久化)。fileId 用于精确关联入库消息 */
  onFileDone?: (info: {
    fileId: string
    fileName: string
    size: number
    path: string
    peerFp: string
  }) => void
  /** 文件落盘失败回调(③-C):对应消息转 failed. Without a reason when none of them fits */
  onFilesFailed?: (fileIds: string[], reason: ReceiveFailure | null) => void
  /** A resumable transfer stopped: its files not yet received wait (transfer-chat::REQ-012/AC-01) */
  onFilesWaiting?: (fileIds: string[], stoppedAt: number) => void
  /** A waiting transfer continues: its files are being received again (transfer-chat::REQ-012/AC-02) */
  onFilesResumed?: (fileIds: string[]) => void
  /**
   * A resend took over a waiting file (transfer-chat::REQ-014/AC-05): `waitingFileId` of the waiting transfer
   * is now `fileId` of the resend
   */
  onFileTakenOver?: (waitingFileId: string, fileId: string) => void
  /**
   * Where the bytes kept for a file of a transfer that resumes are, from when the file starts
   * (transfer-chat::REQ-013/AC-01): recorded then, a crash leaves no `.part` the next start cannot find
   */
  onPartialReserved?: (fileId: string, partPath: string) => void
  /**
   * Where the bytes kept for a failed file are that a resend of it continues from (transfer-chat::REQ-014/AC-04), or null.
   * They are the resend's from then on
   */
  claimKept?: (fingerprint: string, meta: FileMeta) => Promise<string | null>
  /** 接收进度回调(§12.3):fileId + 已接收/总字节 */
  onFileProgress?: (fileId: string, received: number, total: number) => void
  /** 收到自动接收文件请求时(供入库 recv accepted 消息);需在落盘前拿到 alias */
  onAutoAccept?: (files: PrepareUploadRequest['files'], from: DeviceInfo) => void
  /**
   * 收到文本消息(DESIGN §11.2):文本正文已在 preview,直接入流显示,不询问用户。
   * 返回后 server 回 204(不走 upload)。fromInfo 供入库 peer_alias。
   */
  onTextMessage?: (text: string, fromInfo: DeviceInfo) => void
  /** 自动接收判定(DESIGN §11.2):非文本文件是否全部可自动收(需目录可写预检由调用方内含) */
  shouldAutoAcceptFiles?: (files: PrepareUploadRequest['files']) => boolean
}

/** Why a file being received failed */
export type ReceiveFailure = 'enospc' | 'sha256' | 'interrupted' | 'cancelled'

/** Why a file that ended with `err` failed. Of the disk's errors only a full disk has wording of its own (spec transfer-chat, section C) */
function failureOf(err: unknown): ReceiveFailure | null {
  const kind = err instanceof ReceiveError ? err.kind : 'disk'
  if (kind === 'sha256' || kind === 'size') return 'sha256'
  if (kind === 'connection') return 'interrupted'
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOSPC' || code === 'EDQUOT' ? 'enospc' : null
}

/** Query of upload, HEAD upload and DELETE upload */
function uploadQuery(q: Record<string, string | undefined>): { sessionId: string; fileId: string; token: string } | null {
  const { sessionId, fileId, token } = q
  return sessionId && fileId && token ? { sessionId, fileId, token } : null
}

/**
 * The bytes the receiver holds for each accepted file of a request that resumes (ADR-0028 `resume`): a resend
 * takes over a waiting file of the same sender (transfer-chat::REQ-014/AC-05), or else the kept bytes of a
 * failed one (transfer-chat::REQ-014/AC-04). Without bytes to go on from, the file starts from zero in the
 * folder of the resend (transfer-chat::REQ-013/AC-03).
 */
async function takeUpKept(
  deps: HttpServerDeps,
  sessionId: string,
  fingerprint: string,
  files: Record<string, FileMeta>,
  accepted: string[]
): Promise<Record<string, number>> {
  // fileIds are the peer's strings: the answer is built from a map, never by assigning keys of a plain object
  const held = new Map(accepted.map((fileId) => [fileId, 0]))
  const goOn = async (fileId: string, meta: FileMeta, partial: PartialFile): Promise<void> => {
    const bytes = await heldBytes(partial)
    const isOfUse = bytes > 0 && bytes <= meta.size
    if (!isOfUse || !deps.sessions.holdPartial(sessionId, fileId, partial)) return discardPartial(partial)
    deps.onPartialReserved?.(fileId, partial.partPath)
    held.set(fileId, bytes)
  }

  // All waiting files are taken over before the disk is asked for anything: on a slow one this transfer may come to wait
  // itself, when files of it may have gone to a later resend, which would lose them again here
  const waiting: Array<[string, FileMeta, PartialFile]> = []
  const notWaiting: Array<[string, FileMeta]> = []
  for (const fileId of accepted) {
    // There may be thousands, and the app has other things to do meanwhile
    await nextTurn()
    if (!Object.hasOwn(files, fileId)) continue
    const meta = files[fileId]
    const taken = deps.sessions.takeOverWaiting(fingerprint, meta)
    if (!taken) {
      notWaiting.push([fileId, meta])
      continue
    }
    deps.onFileTakenOver?.(taken.fileId, fileId)
    if (taken.partial) waiting.push([fileId, meta, taken.partial])
  }

  for (const [fileId, meta, partial] of waiting) await goOn(fileId, meta, partial)
  for (const [fileId, meta] of notWaiting) {
    await nextTurn()
    const partPath = await deps.claimKept?.(fingerprint, meta)
    if (!partPath) continue
    // Before they are read, so that an app closed meanwhile finds them at its next start (transfer-chat::REQ-013/AC-01)
    deps.onPartialReserved?.(fileId, partPath)
    const partial = await adoptPartial(partPath, () => {
      // Cancelled or taken over while the transfer waited for a slow disk: they go now, not once all of them are read
      if (!deps.sessions.awaits(sessionId, fileId)) throw new Error('The file was given up')
      // Reading them is no less activity than receiving them (ADR-0020)
      deps.sessions.touch(sessionId)
    }).catch(() => null)
    if (partial) await goOn(fileId, meta, partial)
    else await dropKept(partPath)
  }
  return Object.fromEntries(held)
}

/**
 * Advances the receiver's timeouts (AppCore runs it every T_SWEEP_MS): a resumable transfer idle past
 * the timeout waits (transfer-chat::REQ-012/AC-01); a plain one, and a waiting one past its 24 hours,
 * fail as interrupted and their bytes are deleted (transfer-chat::REQ-015, transfer-chat::REQ-012/AC-05).
 */
export async function sweepReceiver(
  sessions: SessionManager,
  deps: Pick<HttpServerDeps, 'onFilesWaiting' | 'onFilesFailed'>
): Promise<SweepResult> {
  const r = sessions.sweep()
  if (r.waiting) deps.onFilesWaiting?.(r.waiting.fileIds, r.waiting.stoppedAt)
  for (const gone of [r.cleared, ...r.waitExpired]) {
    if (gone) await failStopped(deps, gone, 'interrupted')
  }
  return r
}

/** A transfer that ended before all its files arrived: each file not received fails, its bytes deleted first */
async function failStopped(
  deps: Pick<HttpServerDeps, 'onFilesFailed'>,
  stopped: StoppedFiles,
  reason: ReceiveFailure
): Promise<void> {
  await Promise.all(stopped.partials.map(discardPartial))
  deps.onFilesFailed?.(stopped.fileIds, reason)
}

/**
 * The receiver's user cancels a waiting file (transfer-chat::REQ-012/AC-06): its bytes go at once
 * (transfer-chat::REQ-013/AC-02). Gives the cancelled upload and when the file stopped, or null when the
 * file is not waiting.
 */
export async function cancelReceivedFile(sessions: SessionManager, fileId: string): Promise<ReceivedCancel | null> {
  const r = sessions.cancelWaiting(fileId)
  if (r.kind !== 'cancelled') return null
  if (r.partial) await discardPartial(r.partial)
  return { upload: { sessionId: r.sessionId, fileId, token: r.token }, stoppedAt: r.stoppedAt }
}

/** A received file's cancel: the upload it names, and when the file stopped */
export interface ReceivedCancel {
  upload: { sessionId: string; fileId: string; token: string }
  stoppedAt: number
}

/**
 * Drops what a refused upload still sends, and cuts it off after REST_MS. Closed at once, the connection could break
 * before the sender has the answer.
 */
function dropRest(body: IncomingMessage): void {
  const cut = setTimeout(() => body.destroy(), REST_MS)
  body.once('close', () => clearTimeout(cut))
  body.resume()
}

export function createHttpServer(deps: HttpServerDeps): FastifyInstance {
  // HTTPS:自签名证书(PEM 字符串直传,免写盘)。https 字段透传给 Node tls.createServer。
  const app = Fastify({ https: { key: deps.tls.key, cert: deps.tls.cert }, bodyLimit: SMALL_BODY_BYTES })

  app.server.maxConnections = MOST_CONNECTIONS

  // Only JSON is read, by body.ts and not by Fastify; a body of any other type is left alone
  const readRequest = requestBodies()
  const parseJson = app.getDefaultJsonParser('error', 'error')
  const leaveAlone: FastifyContentTypeParser = (_req, _payload, done) => done(null, undefined)
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', leaveAlone)
  app.addContentTypeParser('application/json', (req, payload, done) => {
    readRequest(payload, req.routeOptions.bodyLimit).then((text) => parseJson(req, text, done), done)
  })

  // GET /info — 调试/发现
  app.get(EP.info, async () => deps.selfInfo())

  // POST /register — 双向发现 fallback(DESIGN §1.1)
  app.post(EP.register, async (req, reply) => {
    // discovery::REQ-004/AC-03
    const info = readDeviceInfo(req.body)
    if (!info) {
      return reply.code(400).send({ message: 'Invalid body' })
    }
    deps.onRegister?.(info, req.ip)
    // 响应体是本机 info(省略 port/protocol,DESIGN §1.1)
    const self = deps.selfInfo()
    return {
      alias: self.alias,
      version: self.version,
      deviceModel: self.deviceModel,
      deviceType: self.deviceType,
      fingerprint: self.fingerprint,
      download: self.download,
      // discovery::REQ-001/AC-02: the answer carries the marker too
      textsAlongsideFiles: self.textsAlongsideFiles
    }
  })

  // POST /prepare-upload — 元数据 + 意图协商(挂起等弹框)
  app.post(EP.prepareUpload, { bodyLimit: FILE_LIST_BYTES }, async (req, reply) => {
    const { info: told, files: named } = (req.body ?? {}) as Partial<PrepareUploadRequest>
    // discovery::REQ-004/AC-03
    const info = readDeviceInfo(told)
    if (!info || !named || typeof named !== 'object') {
      return reply.code(400).send({ message: 'Invalid body' })
    }

    // ── 文本消息(DESIGN §11.2):正文在 preview,直接入流,不询问用户,回 204 ──
    // Checked before the single session (transfer-chat::REQ-016/AC-03): a text never touches it, so it
    // is taken while a request is asked about or files are received, and a pending request from the
    // text's own device is not replaced by it.
    const text = extractText(named)
    if (text !== null) {
      deps.onTextMessage?.(text, info)
      return reply.code(204).send()
    }

    const count = Object.keys(named).length
    if (count > MOST_FILES) return reply.code(413).send({ message: 'Too many files' })
    const files = readFiles(named)
    if (!files) return reply.code(400).send({ message: 'Invalid body' })
    const body: PrepareUploadRequest = { info, files }

    const decision = deps.sessions.onPrepareUpload({
      remoteIp: req.ip,
      fingerprint: body.info.fingerprint,
      files: body.files
    })

    if (decision.kind === 'busy') {
      return reply.code(409).send({ message: 'Blocked by another session' })
    }
    if (decision.replaced !== undefined) deps.onAskReplaced?.(decision.replaced)

    // ── 自动接收(DESIGN §11.2):文件全部满足阈值 → 跳过询问,直接 accept 全部 ──
    let accepted: string[] | false
    if (deps.sessions.waitingFiles + count <= MOST_FILES && deps.shouldAutoAcceptFiles?.(body.files)) {
      deps.onAutoAccept?.(body.files, body.info) // 入库 recv accepted 消息
      accepted = Object.keys(body.files)
    } else {
      // 挂起:等用户在聊天流点接收/拒绝(调用方负责 T_ACCEPT_MS 超时 → 返回 false)
      accepted = await deps.onPrepareAsk(decision.transferId, body, req.ip)
    }

    const result = deps.sessions.respond(
      decision.transferId,
      accepted !== false,
      accepted === false ? [] : accepted
    )

    if (result.kind === 'rejected') {
      return reply.code(403).send({ message: 'Rejected' })
    }
    if (result.kind === 'accepted-empty') {
      return reply.code(204).send() // 接受但无文件要传
    }

    // P1 修复:挂起期间发送方可能已超时断开(T_SENDER 到时)。若连接已断,
    // respond 已把会话推进到 ACTIVE 却无人来 upload → 回滚,避免孤儿会话挂到 idle 超时。
    // 判据(均已实测坐实):断开时底层 socket 被销毁(req.raw.socket.destroyed=true)。
    // 不能用 req.raw.destroyed(body 读完后正常也为 true),也不能用 reply.raw.writable
    // (客户端 abort 后它仍为 true,是误导信号)。
    // The files the user accepted show 传输中断 / Transfer interrupted at once (transfer-chat section A),
    // as an idle transfer that is cleared does: the sender never got their tokens, so it cannot resume them.
    if (req.raw.socket?.destroyed || req.raw.aborted) {
      const r = deps.sessions.onCancel(result.sessionId)
      if (r.cancelled) await failStopped(deps, r.stopped, 'interrupted')
      return reply
    }
    deps.sessions.receiveInto(result.sessionId, deps.receiveDir())
    // The resume extension (ADR-0028): only for a sender that resumes
    const answer =
      result.resume === undefined
        ? { sessionId: result.sessionId, files: result.files }
        : {
            sessionId: result.sessionId,
            files: result.files,
            resume: await takeUpKept(deps, result.sessionId, body.info.fingerprint, body.files, Object.keys(result.files))
          }
    return reply.code(200).send(answer)
  })

  // POST /upload?sessionId=&fileId=&token= — 裸二进制;with `Upload-Offset`, the file from that byte on (ADR-0028)
  const receiveUpload = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const q = uploadQuery(req.query as Record<string, string | undefined>)
    if (!q) {
      return reply.code(400).send({ message: 'Missing query params' })
    }
    const { sessionId, fileId, token } = q

    const decision = deps.sessions.onUpload(sessionId, fileId, token, req.ip)
    if (decision.kind === 'reject') {
      return reply.code(decision.status).send({ message: 'Invalid token or IP address' })
    }

    // 已收过(幂等):丢弃流,直接 200
    if (decision.alreadyReceived) {
      // 丢弃期间同样在收字节,照样要刷新空闲计时器。这里回 200 是**立即**的,body 在后台继续丢,
      // 少了这一行,丢一个大文件的耗时会把会话拖到空闲超时 —— 而遭殃的是同会话里**其他**
      // 还没收的文件(token 随会话一起没了 → 403)。我们自己的发送端不重传,但协议兼容
      // LocalSend,第三方客户端会。
      req.raw.on('data', () => deps.sessions.touch(sessionId))
      req.raw.resume()
      return reply.code(200).send()
    }

    const rawOffset = req.headers['upload-offset']
    const wanted = rawOffset === undefined ? 0 : Number(rawOffset)
    if (rawOffset !== undefined && (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(wanted))) {
      return reply.code(400).send({ message: 'Invalid Upload-Offset' })
    }
    // One request per file at a time: a second one would write into the same bytes
    const done = deps.sessions.registerUpload(sessionId, fileId, {
      // With an error: destroyed without one, a request that has come whole but is not yet read to its end leaves the
      // pipeline that reads it waiting for ever, and with it whoever asks for the bytes held or deletes them
      abort: () => req.raw.destroy(new Error('The upload was given up')),
      hasAllCome: () => req.raw.complete
    })
    if (!done) {
      return reply.code(409).header('connection', 'close').send({ message: 'Upload in progress' })
    }

    const inForce = deps.receiveDir()
    let dir = decision.receiveDir ?? inForce
    let partial = deps.sessions.partialOf(sessionId, fileId)
    try {
      const held = partial ? await heldBytes(partial) : 0
      if (rawOffset !== undefined && held !== wanted) {
        return reply
          .code(409)
          .header('upload-offset', String(held))
          .header('connection', 'close')
          .send({ message: 'Upload-Offset differs from the bytes held' })
      }
      if (partial && held === 0) {
        // Nothing to go on from: it starts from zero, and when it is its bytes that are gone, in the receive folder in
        // force (transfer-chat::REQ-013/AC-03)
        dir = hasHadBytes(partial) ? inForce : partial.dir
        deps.sessions.dropPartial(sessionId, fileId)
        const gone = partial
        partial = undefined
        await discardPartial(gone)
      }
      // What it announces is judged before any of it is taken; one that announces nothing, as its bytes arrive
      const size = decision.fileMeta.size
      if (wanted + Number(req.headers['content-length']) > size) throw larger(size)
      if (!partial) {
        partial = await reservePartial(decision.fileMeta.fileName, dir)
        deps.sessions.holdPartial(sessionId, fileId, partial)
        if (deps.sessions.keeps(sessionId, fileId)) deps.onPartialReserved?.(fileId, partial.partPath)
      }
      await appendToPartial(
        req.raw,
        partial,
        wanted,
        size,
        (received, total) => {
          // 字节在流动 = 会话不空闲。放在这里而不是 app-core 的进度处理里:
          // 空闲判定属传输层,且这里是唯一能拿到"确实收到了字节"的位置(见 SessionManager.touch)
          deps.sessions.touch(sessionId)
          deps.onFileProgress?.(fileId, received, total)
        }
      )
      const res = await completePartial(partial, decision.fileMeta.sha256)
      // S3:落盘期间会话可能已被 cancel。markReceived 校验 sessionId,
      // 会话已不在则 done=false 且不触发 onFileDone(避免 cancel 后误报完成)。
      const { stillActive } = deps.sessions.markReceived(sessionId, fileId)
      if (stillActive)
        deps.onFileDone?.({
          fileId, // 精确关联入库消息(③-A)
          fileName: res.fileName, // 实际落盘名(可能去重改名)
          size: res.size,
          path: res.path,
          peerFp: decision.peerFp
        })
      return reply.code(200).send()
    } catch (err) {
      req.log.error(err)
      const kind = err instanceof ReceiveError ? err.kind : 'disk'
      // A broken connection of a transfer that resumes keeps the bytes: the file waits
      // (transfer-chat::REQ-012/AC-01, REQ-013/AC-01). Also when the transfer went waiting meanwhile.
      if (kind === 'connection' && deps.sessions.keeps(sessionId, fileId)) return reply
      if (partial) await discardPartial(partial)
      deps.sessions.dropPartial(sessionId, fileId)
      // This file ends alone, at once rather than at the idle timeout; the other files of the transfer go
      // on (section B, section C). A transfer that is no longer current was ended by whoever ended it (a
      // cancel, a timeout), which reports its files.
      if (deps.sessions.onUploadFailed(sessionId, fileId).failed) {
        // ③-C:通知对应消息转 failed,不留"已接收"假象
        deps.onFilesFailed?.([fileId], failureOf(err))
      }
      if (kind === 'size') dropRest(req.raw)
      return reply.code(500).send({ message: 'Failed to receive file' })
    } finally {
      done()
    }
  }
  // A file is never read as JSON, whatever type the sender gives it: LocalSend up to 1.17 gives the file's own
  app.register(async (uploads) => {
    uploads.removeAllContentTypeParsers()
    uploads.addContentTypeParser('*', leaveAlone)
    uploads.post(EP.upload, receiveUpload)
  })

  // HEAD /upload?sessionId=&fileId=&token= — how many bytes are held for a file (ADR-0028)
  app.head(EP.upload, async (req, reply) => {
    const q = uploadQuery(req.query as Record<string, string | undefined>)
    if (!q) return reply.code(400).send()
    const answer = deps.sessions.resumeQuery(q.sessionId, q.fileId, q.token, req.ip)
    if (answer.kind === 'reject') return reply.code(answer.status).send()
    if (answer.resumed) deps.onFilesResumed?.(answer.resumed)
    if (answer.kind === 'received') return reply.code(204).header('upload-offset', String(answer.size)).send()
    const partial = deps.sessions.partialOf(q.sessionId, q.fileId)
    const held = partial ? await heldBytes(partial) : 0
    return reply.code(204).header('upload-offset', String(held)).send()
  })

  // DELETE /upload?sessionId=&fileId=&token= — the sender cancelled a waiting file (transfer-chat::REQ-012/AC-06)
  app.delete(EP.upload, async (req, reply) => {
    const q = uploadQuery(req.query as Record<string, string | undefined>)
    if (!q) return reply.code(400).send()
    const r = deps.sessions.cancelFile(q.sessionId, q.fileId, q.token)
    if (r.kind === 'unknown') return reply.code(404).send()
    // transfer-chat::REQ-013/AC-02: the bytes held go at once
    if (r.partial) await discardPartial(r.partial)
    deps.onFilesFailed?.([q.fileId], 'cancelled')
    return reply.code(204).send()
  })

  // POST /cancel?sessionId= — the sender cancelled its whole transfer: each file not yet received ends as
  // cancelled, its bytes deleted first (transfer-chat section B, transfer-chat::REQ-013/AC-02)
  app.post(EP.cancel, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>
    const r = q.sessionId ? deps.sessions.onCancel(q.sessionId) : null
    if (r?.cancelled) await failStopped(deps, r.stopped, 'cancelled')
    return reply.code(200).send()
  })

  return app
}

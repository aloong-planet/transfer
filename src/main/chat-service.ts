// 聊天编排:消息持久化 + 发送/接收/确认 + 挂起 resolver 表(见 docs/DESIGN §11.2)
//
// 与 Electron 解耦:发送通过注入的 sender,UI 通知通过 onMessageUpserted 回调。
// 挂起 resolver 表(transferId → resolve)的完整生命周期在此管理(建/清/重复/退出)。

import { randomUUID } from 'node:crypto'
import type { DeviceInfo, FileMeta, PrepareUploadRequest } from '@shared/types'
import { T_ACCEPT_MS, T_RESUME_RETRY_MS, T_WAIT_MAX_MS } from '@shared/protocol'
import type { ProgressPayload } from '@shared/ipc'
import { MessageStore, type CancelledUpload } from './db/messages'
import { canResend, isTerminal, type ErrorReason, type Message } from '@shared/message'
import { SettingsStore } from './settings'
import { isTextMessage, isTextTooLarge } from './transfer/text-message'
import { foundGone, type CancelResult, type FileOutcome, type HeldResult, type SendTarget, type SendResult, type SendTextResult, type SentFile } from './transfer/http-client'
import { tenAtATime } from './transfer/ten-at-a-time'

export interface ChatSender {
  sendFiles: (
    target: SendTarget,
    /** `resumeKey`: the file's, which a resend of it carries again (transfer-chat::REQ-014/AC-04) */
    files: { id: string; path: string; resumeKey: string }[],
    onProgress?: (fileId: string, sent: number, total: number) => void,
    /** Called once the receiver has accepted the request, with the ids of the files it accepted (transfer-chat::REQ-016/AC-05, REQ-018/AC-03) */
    onAccepted?: (accepted: string[]) => void,
    /** Called once every file has been read for its hash, as the request goes out (transfer-chat::REQ-017/AC-01) */
    onPrepared?: () => void,
    /** Called as each accepted file's upload ends, while the others go on (transfer-chat::REQ-018/AC-01) */
    onFileEnded?: (sessionId: string, file: SentFile) => void
  ) => Promise<SendResult>
  sendText: (target: SendTarget, text: string) => Promise<SendTextResult>
  /** Asks the receiver how many bytes it holds for a waiting file (transfer-chat::REQ-012/AC-02) */
  queryOffset: (target: SendTarget, sessionId: string, fileId: string, token: string) => Promise<HeldResult>
  /** Sends a waiting file from the bytes the receiver holds (transfer-chat::REQ-012/AC-02) */
  uploadFrom: (
    target: SendTarget,
    sessionId: string,
    fileId: string,
    token: string,
    path: string,
    offset: number,
    onProgress?: (sent: number, total: number) => void
  ) => Promise<FileOutcome>
  /** Tells the receiver this device cancelled a waiting file (transfer-chat::REQ-012/AC-06) */
  cancelUpload: (target: SendTarget, sessionId: string, fileId: string, token: string) => Promise<CancelResult>
}

export interface ChatServiceDeps {
  store: MessageStore
  settings: SettingsStore
  sender: ChatSender
  /** 解析对端(fingerprint → 连接目标 + alias);离线返回 null */
  resolvePeer: (fingerprint: string) => ResolvedPeer | null
  /** 接收目录是否可写(自动接收前预检,①-A) */
  isReceiveDirWritable: () => boolean
  /** 取本地文件字节数(发送消息入库时填 fileSize);不存在返回 null */
  fileSize?: (path: string) => number | null
  /** 路径是否为目录(含 macOS 的包:.app/.pages 等,访达显示成单个文件但实际是目录)。
   *  注入而非直接用 fs,保持 chat-service 可单测。
   *  **必选**:可选会让"忘记接线"退化成静默不生效——目录重新混进批次、把同批正常
   *  文件一起判失败,而没有任何报错。这个故障会向上层逃逸,不能靠调用方自觉。 */
  isDirectory: (path: string) => boolean
  /** Writes a text over the send limit to a .txt file and returns the file's path.
   *  The file stays in the app's data folder: the `filePath` of the file message that goes
   *  out has to keep pointing at it.
   *  **Required**, for the same reason as `isDirectory`: optional would turn a forgotten
   *  wiring into long texts that silently cannot be sent. */
  writeTextFile: (text: string) => Promise<string>
  /** The error code that keeps a file from being read (`ENOENT`, `EACCES`, …), or null when it can be.
   *  A waiting file is checked before its receiver is asked about it, so a file that can no longer
   *  be sent does not take the receiver back (spec transfer-chat, section B, "A waiting file whose
   *  original the sender deleted or moved meanwhile").
   *  **Required**, for the same reason as `isDirectory`. */
  sourceError: (path: string) => Promise<string | null>
  /** The receiver's transfer layer drops one of its waiting files and the bytes it holds for it
   *  (transfer-chat::REQ-012/AC-06, REQ-013/AC-02), and gives the upload it cancelled with when the file
   *  stopped; null when the file is not waiting there.
   *  **Required**, for the same reason as `isDirectory`. */
  cancelReceived: (fileId: string) => Promise<{ upload: CancelledUpload; stoppedAt: number } | null>
  /** The receiver's transfer layer answers its sender 410 for a file this device cancelled, until `stoppedAt`'s
   *  24 hours are over: at start, for the cancels kept from before it (transfer-chat::REQ-012/AC-06).
   *  **Required**, for the same reason as `isDirectory`: optional would let a restart forget the cancels. */
  rememberCancel: (upload: CancelledUpload, stoppedAt: number) => void
  /** 单条消息新增/更新时通知 UI */
  onMessageUpserted: (msg: Message) => void
  /** A message left the conversation: a failed one sent again, or a received one a resend took over (transfer-chat::REQ-014/AC-02, AC-05) */
  onMessageRemoved?: (id: string) => void
  /** 传输进度通知 UI(不落库,§12.3):messageId + 已传/总字节 + 方向 */
  /** 进度帧。形状用 ProgressPayload,**不在此重复声明** —— 两处各写一份时改一处另一处不跟,
   *  而编译器不会察觉(两个结构相同的字面类型互相兼容)。 */
  onProgress?: (p: ProgressPayload) => void
  /** Sent files start or stop being prepared: read for their hash before the request goes out (transfer-chat::REQ-017).
   *  Not stored, as progress is not: a restart ends every send. */
  onPreparing?: (messageIds: string[], preparing: boolean) => void
  /** 注入时钟(测试) */
  now?: () => number
  /** 确认超时(默认 T_ACCEPT_MS);测试可缩短 */
  acceptTimeoutMs?: number
  /** 定时器工厂(测试可注入 fake) */
  setTimer?: (fn: () => void, ms: number) => { clear: () => void }
  /** How long a sent file waits (default T_WAIT_MAX_MS, transfer-chat::REQ-012/AC-05) */
  waitMaxMs?: number
  /** How often a waiting file looks again for its receiver (default T_RESUME_RETRY_MS) */
  resumeRetryMs?: number
}

/** A sent file waiting to continue (transfer-chat::REQ-012) */
interface WaitingFile {
  msgId: string
  peerFp: string
  sessionId: string
  fileId: string
  token: string
  path: string
  /** When it stopped; its 24 hours count from here */
  stoppedAt: number
}

export interface ResolvedPeer {
  target: SendTarget
  alias: string
  /** The peer's last device info stated `textsAlongsideFiles: true` (transfer-chat::REQ-016/AC-05) */
  textsAlongsideFiles: boolean
}

/**
 * This device's attachment send to one peer while it is in progress (transfer-chat::REQ-016).
 * `answered` settles once the receiver accepted or the send is over, `over` once the send is over.
 */
interface AttachmentInProgress {
  answered: Promise<void>
  over: Promise<void>
}

interface PendingResolver {
  resolve: (accepted: string[] | false) => void
  timer: { clear: () => void }
  messageIds: string[]
  /** 该会话请求的全部 fileId(接受时 resolve 它们) */
  fileIds: string[]
}

/** 发送失败的来源信息。结构在冒泡时保留,分类才不必靠猜关键词(#21)。 */
export interface SendErrorInfo {
  /** 原始错误文本;仅在无 status/code 时用于关键词兜底 */
  message: string
  /** 对端响应的 HTTP 状态码(失败来自响应时) */
  status?: number
  /** Node 错误码(失败来自本地或传输时,如 ENOENT / ECONNRESET) */
  code?: string
}

/**
 * 会处理的协议状态码。**加成员必须同时补下表**,否则编译报错——这正是本次要根治的
 * "新增失败类型静默落兜底"。403/409 不在此列:http-client 已把它们译成
 * rejected/busy,不会走到分类。
 */
type HandledStatus = 400 | 401 | 429 | 500
const BY_STATUS: Record<HandledStatus, ErrorReason> = {
  400: 'protocol',
  401: 'pin-required',
  429: 'rate-limited',
  500: 'peer-error'
}

/** 会处理的 Node 错误码。同上,加成员必须补表。 */
type HandledCode = 'ENOENT' | 'EACCES' | 'EPERM' | 'ETIMEDOUT' | 'ECONNREFUSED' | 'ECERT'
const BY_CODE: Record<HandledCode, ErrorReason> = {
  ENOENT: 'file-missing',
  EACCES: 'no-permission',
  EPERM: 'no-permission',
  ETIMEDOUT: 'timeout',
  ECONNREFUSED: 'refused',
  ECERT: 'cert-mismatch'
}

/**
 * 结构化分类(#21)。优先用 code / status 这类**确定信息**,只有两者都没有时
 * 才退回关键词匹配。落到 'network' 的仅剩真正未知的情形——那时兜底是诚实的,
 * 而不是像从前那样把协议错误、文件不存在、权限不足统统说成"网络错误"。
 */
export function classifySendError(e: SendErrorInfo): ErrorReason {
  // 用 Object.hasOwn 而非 `in`:后者走原型链,code='toString' 会取出函数(类型断言拦不住)
  if (e.code && Object.hasOwn(BY_CODE, e.code)) return BY_CODE[e.code as HandledCode]
  if (e.status !== undefined && Object.hasOwn(BY_STATUS, e.status)) return BY_STATUS[e.status as HandledStatus]
  if (e.code || e.status !== undefined) return 'network' // 有结构但不认识:不再猜关键词
  return classifyError(e.message)
}

/**
 * 关键词兜底(**仅在无 status/code 时使用**)。保留是因为部分错误冒泡后确实只剩文本。
 * 新代码应走 classifySendError 并带上结构信息。
 */
/**
 * 把 http-client 发送失败的错误串映射成细分 errorReason,让 UI 能给出明确文案
 * (而非一律"失败")。error 冒泡到此处只剩 message 字符串,故按关键词匹配:
 *  - ETIMEDOUT / timeout → 连接超时(主 case:对端开 VPN 时局域网 IP 被隧道黑洞)
 *  - ECONNREFUSED       → 对方未在监听(应用未开)
 *  - ECERT / fingerprint / certificate → 证书不匹配(安全语义)
 *  - 其他               → 泛化 network
 * 见 docs/postmortems/send-connect-timeout.md。
 */
export function classifyError(message: string): ErrorReason {
  const m = message.toLowerCase()
  if (m.includes('etimedout') || m.includes('timeout')) return 'timeout'
  if (m.includes('econnrefused')) return 'refused'
  if (m.includes('ecert') || m.includes('fingerprint') || m.includes('certificate'))
    return 'cert-mismatch'
  return 'network'
}

/** The answers to a DELETE upload after which the receiver no longer holds the file */
const TOLD: Partial<Record<number, true>> = { 204: true, 404: true }

/** One cancelled upload: a session's file */
function cancelKey(u: { sessionId: string; fileId: string }): string {
  return `${u.sessionId}\n${u.fileId}`
}

/** A file's resume fields as the sender stated them, when they are strings (ADR-0028) */
function resumeOf(meta: FileMeta): { resumeKey?: string; sha256?: string } {
  return {
    resumeKey: typeof meta.resumeKey === 'string' ? meta.resumeKey : undefined,
    sha256: typeof meta.sha256 === 'string' ? meta.sha256 : undefined
  }
}

export class ChatService {
  private readonly d: ChatServiceDeps
  private readonly acceptTimeoutMs: number
  private readonly setTimer: (fn: () => void, ms: number) => { clear: () => void }
  /** 进度节流用的时钟(注入可测,默认 Date.now) */
  private readonly nowMs: () => number
  /** transferId → 挂起 resolver(DESIGN §11.2.2) */
  private readonly pending = new Map<string, PendingResolver>()
  /** 进度节流:messageId → 上次推送时间戳,避免刷爆 IPC(§12.6) */
  private readonly lastProgressAt = new Map<string, number>()
  /**
   * fileId → recv 消息 id(③-A 修复):精确关联"落盘完成/失败"到入库消息,
   * 避免同名/并发文件靠 fileName 匹配导致 filePath 张冠李戴。落盘 done/failed 后删。
   */
  private readonly recvFileMsg = new Map<string, string>()
  /**
   * The two send lanes per peer (transfer-chat::REQ-016/AC-01): peerFp → the tail of that lane.
   * Within a lane sends go out one after another; the two lanes do not wait for each other.
   */
  private readonly textLanes = new Map<string, Promise<unknown>>()
  private readonly attachmentLanes = new Map<string, Promise<unknown>>()
  /** peerFp → this device's attachment send to it, while one is in progress (at most one: its lane is serial) */
  private readonly attachments = new Map<string, AttachmentInProgress>()
  /** msgId → a sent file waiting to continue (transfer-chat::REQ-012) */
  private readonly waitingFiles = new Map<string, WaitingFile>()
  /** Devices whose waiting files are being continued now, in their attachment lane */
  private readonly resuming = new Set<string>()
  /** Waiting files whose receiver holds their transfer again: their 24 hours stop counting meanwhile */
  private readonly flowing = new Set<string>()
  /** Upload key (cancelKey) → a sent file the user cancelled while it waited, whose receiver is yet to be told (transfer-chat::REQ-012/AC-06) */
  private readonly untold = new Map<string, WaitingFile>()
  /** Upload keys of the cancels being told now */
  private readonly telling = new Set<string>()
  private resumeTimer: { clear: () => void } | null = null
  /** Set by shutdown: no retry round starts, and a resume that ends later writes nothing */
  private stopped = false
  private readonly waitMaxMs: number
  private readonly resumeRetryMs: number

  constructor(deps: ChatServiceDeps) {
    this.d = deps
    this.waitMaxMs = deps.waitMaxMs ?? T_WAIT_MAX_MS
    this.resumeRetryMs = deps.resumeRetryMs ?? T_RESUME_RETRY_MS
    this.acceptTimeoutMs = deps.acceptTimeoutMs ?? T_ACCEPT_MS
    this.nowMs = deps.now ?? Date.now
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const id = setTimeout(fn, ms)
        return { clear: () => clearTimeout(id) }
      })
  }

  /**
   * App 启动:files that were waiting or being transferred fail as interrupted (transfer-chat::REQ-012/AC-07);
   * 把遗留 pending 消息标 expired(挂起会话已随上次进程消失)
   */
  onStartup(): void {
    this.d.store.interruptUnfinished()
    this.restoreCancels()
    const n = this.d.store.expireAllPending()
    if (n > 0) {
      // 不逐条推 UI(启动时 UI 会全量拉);仅确保 DB 状态正确
    }
  }

  /**
   * The cancels kept from before this start (transfer-chat::REQ-012/AC-06): a sent file's receiver is told
   * again in the retry rounds, a received file's sender is answered 410, until the file's 24 hours from its
   * stop are over; after them the cancel goes.
   */
  private restoreCancels(): void {
    const now = this.nowMs()
    for (const c of this.d.store.listCancels()) {
      if (now - c.stoppedAt >= this.waitMaxMs) {
        this.d.store.dropCancel(c.upload)
        continue
      }
      if (c.direction === 'sent') {
        this.untold.set(cancelKey(c.upload), { msgId: '', peerFp: c.peerFp, ...c.upload, path: '', stoppedAt: c.stoppedAt })
      } else {
        this.d.rememberCancel(c.upload, c.stoppedAt)
      }
    }
    this.scheduleResume()
  }

  private upsert(msg: Message): void {
    // 消息进入终态 → 清理进度节流条目(覆盖发送失败/拒绝/超时、接收 total=0 等所有路径,
    // 这些路径不会有 sent>=total 的完成帧来触发 emitProgress 里的清理)
    if (isTerminal(msg.status)) this.lastProgressAt.delete(msg.id)
    this.d.onMessageUpserted(msg)
  }

  // ── 接收方:http-server 的 onPrepareAsk / onTextMessage / shouldAutoAccept 由此提供 ──

  /** 文本消息到达(已由 http-server 识别):入库即 done 显示 */
  handleIncomingText(text: string, from: DeviceInfo): void {
    const msg = this.d.store.insert({
      id: randomUUID(),
      type: 'text',
      direction: 'recv',
      peerFp: from.fingerprint,
      peerAlias: from.alias,
      content: text,
      fileName: null,
      fileSize: null,
      filePath: null,
      status: 'done',
      errorReason: null,
      transferId: null
    })
    this.upsert(msg)
  }

  /** 自动接收的文件请求到达:入库 recv accepted 消息 + 建 fileId 映射(落盘完成/失败据此精确关联) */
  handleAutoAccept(files: PrepareUploadRequest['files'], from: DeviceInfo): void {
    this.addReceived(files, from, 'accepted', null)
  }

  /** One message for each file of a request. Returns their ids, in the order of the files */
  private addReceived(
    files: PrepareUploadRequest['files'],
    from: DeviceInfo,
    status: 'pending' | 'accepted',
    transferId: string | null
  ): string[] {
    const entries = Object.entries(files)
    const messages = this.d.store.asOne(() =>
      entries.map(([, meta]) =>
        this.d.store.insert({
          id: randomUUID(),
          type: 'file',
          direction: 'recv',
          peerFp: from.fingerprint,
          peerAlias: from.alias,
          content: null,
          fileName: meta.fileName,
          fileSize: meta.size,
          filePath: null,
          status,
          errorReason: null,
          transferId
        }, resumeOf(meta))
      )
    )
    messages.forEach((msg, i) => {
      this.recvFileMsg.set(entries[i][0], msg.id) // ③-A:精确关联
      this.upsert(msg)
    })
    return messages.map((msg) => msg.id)
  }

  /** Changes the messages of a request's files as one, then shows them */
  private changeAll(ids: string[], change: (id: string) => Message | null): void {
    const changed = this.d.store.asOne(() => ids.map(change))
    for (const msg of changed) if (msg) this.upsert(msg)
  }

  /** The messages of these received files, those that are not over */
  private messagesOf(fileIds: string[]): string[] {
    return fileIds.flatMap((fileId) => this.recvFileMsg.get(fileId) ?? [])
  }

  /**
   * 自动接收判定(注入 http-server 的 shouldAutoAcceptFiles)。
   * ①-A:自动接收前预检接收目录可写,不可写则不自动收(退回询问),避免无人值守落盘失败。
   */
  shouldAutoAcceptFiles(files: PrepareUploadRequest['files']): boolean {
    if (isTextMessage(files)) return false // 文本另走 handleIncomingText
    if (!this.d.isReceiveDirWritable()) return false // 目录不可写 → 退回询问
    // 所有文件都满足阈值才自动收(任一超阈值则询问)
    return Object.values(files).every((f) => this.d.settings.shouldAutoAccept(f.size))
  }

  /**
   * 文件 prepare-upload 到达,需用户确认(挂起模型)。
   * 建 pending resolver + 入库 pending 文件消息 + 通知 UI,返回挂起 Promise。
   */
  askUser(transferId: string, req: PrepareUploadRequest, _fromIp: string): Promise<string[] | false> {
    // 为每个文件入库一条 pending recv 消息
    const messageIds = this.addReceived(req.files, req.info, 'pending', transferId)
    const fileIds = Object.keys(req.files)
    return new Promise<string[] | false>((resolve) => {
      const timer = this.setTimer(() => {
        // 超时:reject(403)+ 标 expired
        this.finishPending(transferId, 'expired')
      }, this.acceptTimeoutMs)
      this.pending.set(transferId, { resolve, timer, messageIds, fileIds })
    })
  }

  /** The ask was replaced by the same device's new request: it ends as one nobody answered (transfer-chat section A) */
  expireAsk(transferId: string): void {
    this.finishPending(transferId, 'expired')
  }

  /** 用户在聊天流点接收/拒绝(IPC message:respond)。重复/过期静默忽略。 */
  respond(transferId: string, accept: boolean): void {
    this.finishPending(transferId, accept ? 'accept' : 'reject')
  }

  /** 结束一个挂起会话:resolve + 更新消息状态 + 清 resolver。重复调用 no-op(P0-3)。 */
  private finishPending(transferId: string, outcome: 'accept' | 'reject' | 'expired'): void {
    const p = this.pending.get(transferId)
    if (!p) return // 重复/已清 → 静默忽略
    this.pending.delete(transferId)
    p.timer.clear()

    if (outcome === 'accept') {
      // 接受全部:标 accepted(落盘完成后由 handleFileDone 转 done)
      this.changeAll(p.messageIds, (id) => this.d.store.updateStatus(id, 'accepted'))
      p.resolve(p.fileIds) // resolve 真实 fileId 列表,http-server 据此生成 token
    } else {
      // 拒绝或超时
      const status = outcome === 'expired' ? 'expired' : 'rejected'
      this.changeAll(p.messageIds, (id) => this.d.store.updateStatus(id, status))
      // None of its files comes any more. An id may meanwhile stand for the file of a later request
      p.fileIds.forEach((fileId, i) => {
        if (this.recvFileMsg.get(fileId) === p.messageIds[i]) this.recvFileMsg.delete(fileId)
      })
      p.resolve(false)
    }
  }

  /**
   * 文件落盘完成(http-server onFileDone):按 fileId 精确匹配入库消息转 done + 填路径(③-A)。
   * filePath 用实际落盘路径(可能因去重改名与原 fileName 不同)。
   */
  handleFileDone(fileId: string, filePath: string): void {
    const msgId = this.recvFileMsg.get(fileId)
    if (!msgId) return
    this.recvFileMsg.delete(fileId)
    this.d.store.setPartialPath(msgId, null)
    const m = this.d.store.updateStatus(msgId, 'done', { filePath })
    if (m) this.upsert(m)
  }

  /** 文件落盘失败(http-server 落盘错误,③-C):对应消息转 failed,不留"已接收"假象。 */
  handleFilesFailed(fileIds: string[], reason: ErrorReason | null): void {
    const ids = this.messagesOf(fileIds)
    for (const fileId of fileIds) this.recvFileMsg.delete(fileId)
    this.changeAll(ids, (id) => {
      // every path that fails a received file has deleted its bytes first
      this.d.store.setPartialPath(id, null)
      return this.d.store.updateStatus(id, 'failed', reason ? { errorReason: reason } : undefined)
    })
  }

  /**
   * Where the bytes kept for a received file are, from when it starts (transfer-chat::REQ-013/AC-01): stored
   * then, so that bytes a crash leaves behind are found and kept or deleted at the next start
   */
  handlePartialReserved(fileId: string, partPath: string): void {
    const msgId = this.recvFileMsg.get(fileId)
    if (msgId) this.d.store.setPartialPath(msgId, partPath)
  }

  /** A resend took over a waiting received file: its message leaves the conversation (transfer-chat::REQ-014/AC-05) */
  handleFileTakenOver(waitingFileId: string): void {
    const msgId = this.recvFileMsg.get(waitingFileId)
    if (!msgId) return
    this.recvFileMsg.delete(waitingFileId)
    this.remove(msgId)
  }

  private remove(msgId: string): void {
    this.lastProgressAt.delete(msgId)
    this.d.store.delete(msgId)
    this.d.onMessageRemoved?.(msgId)
  }

  /** The receiver's transfer stopped: its files not yet received wait (transfer-chat::REQ-012/AC-01) */
  handleFilesWaiting(fileIds: string[], stoppedAt: number): void {
    this.changeAll(this.messagesOf(fileIds), (id) => this.d.store.updateStatus(id, 'waiting', { stoppedAt }))
  }

  /** A waiting transfer continues: its files are being received again (transfer-chat::REQ-012/AC-02) */
  handleFilesResumed(fileIds: string[]): void {
    this.changeAll(this.messagesOf(fileIds), (id) => {
      // Its earlier stop no longer counts: if the app quits before the file arrives, the next start takes the
      // stop from the kept bytes' last write (transfer-chat::REQ-013/AC-01)
      this.d.store.setStoppedAt(id, null)
      return this.d.store.updateStatus(id, 'accepted')
    })
  }

  /** 接收进度(http-server onFileProgress):按 fileId 找 recv 消息 id,节流推 UI(§12.3)。 */
  handleReceiveProgress(fileId: string, received: number, total: number): void {
    const msgId = this.recvFileMsg.get(fileId)
    if (!msgId) return
    this.emitProgress(msgId, received, total, 'recv')
  }

  /**
   * 进度推送(不落库,§12.3/§12.6)。节流:每 100ms 最多推一次;100% 强制推(终态不丢)。
   * What stays out of the database is what keeps changing during a transfer; a terminal result,
   * the total duration for one, is stored. The line is whether a value keeps changing, not whether
   * it concerns the transfer.
   */
  private emitProgress(
    messageId: string,
    sent: number,
    total: number,
    direction: 'send' | 'recv'
  ): void {
    if (!this.d.onProgress) return
    const done = total > 0 && sent >= total
    const now = this.nowMs()
    const last = this.lastProgressAt.get(messageId)
    // 节流:仅当已有过一次推送、且距上次 <100ms 才丢弃(首帧永远推;100% 强制推)
    if (!done && last !== undefined && now - last < 100) return
    this.lastProgressAt.set(messageId, now)
    this.d.onProgress({ messageId, sent, total, direction, elapsedMs: this.d.store.elapsedMs(messageId) })
    if (done) this.lastProgressAt.delete(messageId) // 终态后清理节流状态
  }

  /** App 退出:所有挂起 reject(403)+ pending 消息标 expired */
  shutdown(): void {
    this.stopped = true
    this.resumeTimer?.clear()
    this.resumeTimer = null
    for (const [transferId] of [...this.pending]) {
      this.finishPending(transferId, 'expired')
    }
  }

  // ── 发送方 ──

  /**
   * Sends a text in the peer's text lane (transfer-chat::REQ-016/AC-01). A text over the send
   * limit is an attachment instead: it is written to a .txt file and sent in the attachment lane,
   * the write in that lane's slot too.
   */
  async sendText(peerFp: string, text: string): Promise<Message> {
    if (isTextTooLarge(text)) {
      return this.enqueue(this.attachmentLanes, peerFp, () => this.sendLongText(peerFp, text))
    }
    return this.enqueue(this.textLanes, peerFp, async () => {
      const peer = this.d.resolvePeer(peerFp)
      const msg = this.insertSentText(peerFp, peer?.alias, text)
      // resolvePeer 契约:离线/已从发现表移除返回 null → 报"对方已离线",而非误导性的连接超时
      if (!peer) return this.fail(msg.id, 'offline')
      // transfer-chat::REQ-016/AC-05: a receiver that does not state it takes texts alongside files
      // would take this text for a retry of the file request it is asking about; wait for its answer.
      if (!peer.textsAlongsideFiles) await this.attachments.get(peerFp)?.answered
      // transfer-chat::REQ-016/AC-04: busy while this device's attachment send to the peer is in
      // progress (when the text went out, or now) → send again once that send is over. With none in
      // progress, busy fails the text.
      for (;;) {
        const during = this.attachments.get(peerFp)
        const res = await this.d.sender.sendText(peer.target, text)
        const attachment = during ?? this.attachments.get(peerFp)
        if (res.kind !== 'busy' || !attachment) return this.applySendResult(msg.id, res)
        await attachment.over
      }
    })
  }

  /** Stores a pending sent text message and pushes it to the UI. */
  private insertSentText(peerFp: string, peerAlias: string | undefined, text: string): Message {
    const msg = this.d.store.insert({
      id: randomUUID(),
      type: 'text',
      direction: 'sent',
      peerFp,
      peerAlias: peerAlias ?? peerFp.slice(0, 8),
      content: text,
      fileName: null,
      fileSize: null,
      filePath: null,
      status: 'pending',
      errorReason: null,
      transferId: null
    })
    this.upsert(msg)
    return msg
  }

  /**
   * A text over the send limit: written to a .txt file, then sent as that file (the
   * conversation shows one sent file message).
   * Must run inside the peer's attachment lane slot (sendText guarantees it). It cannot call
   * sendFiles, which enqueues again behind the current slot while the current slot waits
   * for it (a deadlock), so it calls sendFilesNow.
   */
  private async sendLongText(peerFp: string, text: string): Promise<Message> {
    let path: string
    try {
      path = await this.d.writeTextFile(text)
    } catch (e) {
      // The file cannot be written: do not throw and do not contact the peer. Leave a failed
      // text message in the conversation, like any other send failure. Only a full disk has
      // its own wording; no other reason fits a local write failure (network would say
      // "Network error", no-permission "No permission to read this file"), so the others
      // get the generic "Failed" (no errorReason).
      const msg = this.insertSentText(peerFp, this.d.resolvePeer(peerFp)?.alias, text)
      const code = (e as NodeJS.ErrnoException).code
      const failed = this.d.store.updateStatus(
        msg.id,
        'failed',
        code === 'ENOSPC' ? { errorReason: 'enospc' } : undefined
      )!
      this.upsert(failed)
      return failed
    }
    const [msg] = await this.sendFilesNow(peerFp, [path])
    return msg
  }

  /** Sends files in the peer's attachment lane (transfer-chat::REQ-016/AC-01) */
  async sendFiles(peerFp: string, filePaths: string[]): Promise<Message[]> {
    return this.enqueue(this.attachmentLanes, peerFp, () => this.sendFilesNow(peerFp, filePaths))
  }

  /**
   * Sends a failed sent message again (transfer-chat::REQ-014/AC-01, AC-02): the failed message leaves the
   * conversation, and its text, or its file only, goes to the same device as a new message in its lane.
   * A resent file carries the failed one's resumeKey, so the receiver may continue it from the bytes it
   * holds (transfer-chat::REQ-014/AC-04). Null for any message that is not a sent one that failed: a
   * declined message is not sent again.
   */
  async resend(msgId: string): Promise<Message | null> {
    const m = this.d.store.get(msgId)
    if (!m || !canResend(m)) return null
    if (m.type === 'text' && m.content !== null) {
      this.remove(msgId)
      return this.sendText(m.peerFp, m.content)
    }
    if (m.type !== 'file' || m.filePath === null) return null
    const path = m.filePath
    const resumeKey = this.d.store.resumeKeyOf(msgId) ?? randomUUID()
    this.remove(msgId)
    const [sent] = await this.enqueue(this.attachmentLanes, m.peerFp, () => this.sendFilesNow(m.peerFp, [path], [resumeKey]))
    return sent
  }

  /**
   * The body of sendFiles. **Does not enqueue**: call it only inside the peer's attachment lane slot (sendFiles, sendLongText, resend).
   * `resumeKeys`: a resend's, one per path; a new send makes one for each file (transfer-chat::REQ-014/AC-06).
   */
  private async sendFilesNow(peerFp: string, filePaths: string[], resumeKeys?: string[]): Promise<Message[]> {
    const peer = this.d.resolvePeer(peerFp)
    const keys = filePaths.map((_p, i) => resumeKeys?.[i] ?? randomUUID())
    const msgs = filePaths.map((path, i) => {
      const name = path.split(/[/\\]/).pop() ?? 'file'
      return this.d.store.insert({
        id: randomUUID(),
        type: 'file',
        direction: 'sent',
        peerFp,
        peerAlias: peer?.alias ?? peerFp.slice(0, 8),
        content: null,
        fileName: name,
        fileSize: this.d.fileSize?.(path) ?? null,
        filePath: path,
        status: 'pending',
        errorReason: null,
        transferId: null
      }, { resumeKey: keys[i] })
    })
    msgs.forEach((m) => this.upsert(m))
    if (!peer) {
      return msgs.map((m) => this.fail(m.id, 'offline'))
    }
    // 目录(含 macOS 的包)不受支持,**必须在组批之前剔除**:整批共用一个 sender 调用、
    // 且同一个 status 会套用到批内所有消息,目录若混进去会把同批的正常文件一起判失败。
    // 目录各自标 'directory',不落到 classifyError 的兜底(那会说成"网络错误")。
    const isDir = this.d.isDirectory
    const done = new Map<string, Message>()
    const sendable: { msg: Message; path: string; resumeKey: string }[] = []
    msgs.forEach((m, i) => {
      if (isDir(filePaths[i])) done.set(m.id, this.fail(m.id, 'directory'))
      else sendable.push({ msg: m, path: filePaths[i], resumeKey: keys[i] })
    })
    // 全是目录:无需联系对端
    if (sendable.length === 0) return msgs.map((m) => done.get(m.id)!)

    const files = sendable.map(({ msg, path, resumeKey }) => ({ id: msg.id, path, resumeKey }))
    // While the request is out, texts to this peer look at it (transfer-chat::REQ-016/AC-04, AC-05)
    let markAnswered = (): void => {}
    let markOver = (): void => {}
    const inProgress: AttachmentInProgress = {
      answered: new Promise<void>((r) => (markAnswered = r)),
      over: new Promise<void>((r) => (markOver = r))
    }
    this.attachments.set(peerFp, inProgress)
    // Accepted: the files are transferred from here on. Stored as such, so that a restart tells them from a
    // request still being asked about (transfer-chat::REQ-012/AC-07). A file the receiver did not accept is
    // declined at once (transfer-chat::REQ-018/AC-03).
    const ended = new Set<string>()
    const onAccepted = (accepted: string[]): void => {
      markAnswered()
      for (const { msg } of sendable) {
        if (accepted.includes(msg.id)) {
          const m = this.d.store.updateStatus(msg.id, 'accepted')
          if (m) this.upsert(m)
        } else {
          ended.add(msg.id)
          done.set(msg.id, this.upsertStatus(msg.id, 'rejected'))
        }
      }
    }
    // Each file ends as soon as its own upload does, while the others go on (transfer-chat::REQ-018/AC-01). A
    // waiting one continues in the retry rounds, which run in this device's attachment lane: after this send.
    const pathOf = new Map(sendable.map(({ msg, path }) => [msg.id, path]))
    const onFileEnded = (sessionId: string, f: SentFile): void => {
      const path = pathOf.get(f.fileId)
      if (path === undefined || ended.has(f.fileId) || this.stopped) return
      ended.add(f.fileId)
      done.set(
        f.fileId,
        this.applyOutcome(f.fileId, f.outcome, () => ({ msgId: f.fileId, peerFp, sessionId, fileId: f.fileId, token: f.token, path, stoppedAt: this.nowMs() }))
      )
    }
    // Until every file has been read for its hash, the files are preparing (transfer-chat::REQ-017/AC-01); a file
    // that cannot be read ends it too (AC-02)
    const ids = sendable.map(({ msg }) => msg.id)
    let preparing = true
    const onPrepared = (): void => {
      if (!preparing) return
      preparing = false
      this.d.onPreparing?.(ids, false)
    }
    this.d.onPreparing?.(ids, true)
    let res: SendResult
    try {
      // 发送进度:fileId === 发送方 msgId,直接推 UI(§12.3)
      res = await this.d.sender.sendFiles(
        peer.target,
        files,
        (fileId, sent, total) => this.emitProgress(fileId, sent, total, 'send'),
        onAccepted,
        onPrepared,
        onFileEnded
      )
    } finally {
      onPrepared()
      if (this.attachments.get(peerFp) === inProgress) this.attachments.delete(peerFp)
      markAnswered()
      markOver()
    }
    if (res.kind === 'stopped') {
      // Not every file arrived: each by its own outcome (transfer-chat::REQ-012, REQ-018/AC-02)
      const outcomes = new Map(res.files.map((f) => [f.fileId, f]))
      for (const { msg } of sendable) {
        const f = outcomes.get(msg.id)
        if (f) onFileEnded(res.sessionId, f)
        else if (!ended.has(msg.id)) done.set(msg.id, this.upsertStatus(msg.id, 'rejected'))
      }
      this.scheduleResume()
      return msgs.map((m) => this.d.store.get(m.id) ?? done.get(m.id)!)
    }
    const status =
      res.kind === 'done'
        ? 'done'
        : res.kind === 'rejected'
          ? 'rejected'
          : res.kind === 'busy'
            ? 'failed'
            : 'failed'
    const reason: ErrorReason | undefined =
      res.kind === 'busy' ? 'busy' : res.kind === 'error' ? classifySendError(res) : undefined
    sendable.forEach(({ msg }) => {
      // a file that already ended keeps how it ended (transfer-chat::REQ-018/AC-01)
      if (ended.has(msg.id)) return
      const updated = this.d.store.updateStatus(msg.id, status, reason ? { errorReason: reason } : undefined)!
      this.upsert(updated)
      done.set(msg.id, updated)
    })
    // 按原始入参顺序返回,调用方不感知内部分流
    return msgs.map((m) => this.d.store.get(m.id) ?? done.get(m.id)!)
  }

  /**
   * Ends a sent file as its outcome says; a waiting one is kept for the retry rounds, with the
   * WaitingFile `waiting` gives (transfer-chat::REQ-012).
   */
  private applyOutcome(msgId: string, outcome: FileOutcome, waiting: () => WaitingFile): Message {
    if (outcome.kind === 'done') {
      this.waitingFiles.delete(msgId)
      return this.upsertStatus(msgId, 'done')
    }
    if (outcome.kind === 'failed') {
      this.waitingFiles.delete(msgId)
      return this.fail(msgId, classifySendError(outcome))
    }
    const w = waiting()
    this.waitingFiles.set(msgId, w)
    const m = this.d.store.updateStatus(msgId, 'waiting', { stoppedAt: w.stoppedAt })!
    this.upsert(m)
    return m
  }

  private upsertStatus(msgId: string, status: 'done' | 'rejected' | 'accepted'): Message {
    const m = this.d.store.updateStatus(msgId, status)!
    this.upsert(m)
    return m
  }

  /** Arms the next retry round while files wait */
  private scheduleResume(): void {
    if (this.stopped || this.resumeTimer || (this.waitingFiles.size === 0 && this.untold.size === 0)) return
    this.resumeTimer = this.setTimer(() => {
      this.resumeTimer = null
      this.resumeRound()
    }, this.resumeRetryMs)
  }

  /**
   * One retry round (transfer-chat::REQ-012/AC-02, AC-05): a file past its 24 hours fails as interrupted;
   * the waiting files of each device that is online are continued in that device's attachment lane, so
   * they do not run into an attachment send of this device to it.
   */
  private resumeRound(): void {
    const now = this.nowMs()
    const byPeer = new Map<string, WaitingFile[]>()
    for (const w of [...this.waitingFiles.values()]) {
      // a file whose transfer goes on again has not stopped: its upload is not cut short by the limit
      if (this.flowing.has(w.msgId)) continue
      if (now - w.stoppedAt >= this.waitMaxMs) {
        this.waitingFiles.delete(w.msgId)
        this.fail(w.msgId, 'interrupted')
        continue
      }
      byPeer.set(w.peerFp, [...(byPeer.get(w.peerFp) ?? []), w])
    }
    // a cancel is told until the receiver has it, for as long as the file would have waited
    for (const [key, w] of [...this.untold]) {
      if (now - w.stoppedAt >= this.waitMaxMs) {
        this.untold.delete(key)
        this.d.store.dropCancel(w)
        continue
      }
      const peer = this.telling.has(key) ? null : this.d.resolvePeer(w.peerFp)
      if (!peer) continue
      this.telling.add(key)
      void this.tellCancel(peer.target, w).finally(() => this.telling.delete(key))
    }
    for (const [peerFp, files] of byPeer) {
      if (this.resuming.has(peerFp)) continue
      const peer = this.d.resolvePeer(peerFp)
      if (!peer) continue
      this.resuming.add(peerFp)
      void this.enqueue(this.attachmentLanes, peerFp, () => this.resumeFiles(peerFp, peer.target, files)).finally(() => {
        this.resuming.delete(peerFp)
        this.scheduleResume()
      })
    }
    this.scheduleResume()
  }

  /** Continues the waiting files of one device, each from the bytes its receiver holds. Runs in that device's attachment lane. */
  private async resumeFiles(peerFp: string, target: SendTarget, files: WaitingFile[]): Promise<void> {
    // While they go out, texts to this device that the receiver refuses as busy wait for them (transfer-chat::REQ-016/AC-04)
    let markOver = (): void => {}
    const inProgress: AttachmentInProgress = { answered: Promise.resolve(), over: new Promise<void>((r) => (markOver = r)) }
    this.attachments.set(peerFp, inProgress)
    try {
      // those not started go on waiting, for the next round
      await tenAtATime(files, (w) => this.resumeOne(target, w))
    } finally {
      if (this.attachments.get(peerFp) === inProgress) this.attachments.delete(peerFp)
      markOver()
    }
  }

  /** Gives whether the receiver was there; true too when it was not looked for */
  private async resumeOne(target: SendTarget, w: WaitingFile): Promise<boolean> {
    if (this.waitingFiles.get(w.msgId) !== w) return true
    // A file that can no longer be read fails here, as a file sent new would (section D), before its
    // receiver is asked: asking would take the receiver back for a transfer that cannot go on
    const unreadable = await this.d.sourceError(w.path)
    // meanwhile the app may have quit, or a round may have ended the file (its 24 hours)
    if (this.stopped || this.waitingFiles.get(w.msgId) !== w) return true
    if (unreadable) {
      this.waitingFiles.delete(w.msgId)
      this.fail(w.msgId, classifySendError({ message: unreadable, code: unreadable }))
      return true
    }
    const held = await this.d.sender.queryOffset(target, w.sessionId, w.fileId, w.token)
    if (this.stopped || this.waitingFiles.get(w.msgId) !== w) return true
    if (held.kind !== 'held') {
      // 410: the receiver cancelled it (AC-06); 404: the receiver no longer knows it (AC-07).
      // Anything else (unreachable, busy, another address refused) waits for the next round.
      const reason: ErrorReason | null = held.kind === 'status' && held.status === 410 ? 'cancelled' : held.kind === 'status' && held.status === 404 ? 'interrupted' : null
      if (reason) {
        this.waitingFiles.delete(w.msgId)
        this.fail(w.msgId, reason)
      }
      return held.kind !== 'unreachable'
    }
    // being transferred again: its stop no longer stands (the stopped_at column, transfer-chat data table)
    this.d.store.setStoppedAt(w.msgId, null)
    this.upsertStatus(w.msgId, 'accepted')
    let moved = false
    this.flowing.add(w.msgId)
    let outcome: FileOutcome
    try {
      outcome = await this.d.sender.uploadFrom(target, w.sessionId, w.fileId, w.token, w.path, held.offset, (sent, total) => {
        if (sent > held.offset) moved = true
        this.emitProgress(w.msgId, sent, total, 'send')
      })
    } finally {
      this.flowing.delete(w.msgId)
    }
    if (this.stopped) return true
    // bytes flowed: a later stop counts its 24 hours from then
    this.applyOutcome(w.msgId, outcome, () => ({ ...w, stoppedAt: moved ? this.nowMs() : w.stoppedAt }))
    return !foundGone(outcome)
  }

  /** Tells the receiver of a cancelled file; it has it once it answers 204, or 404 when it no longer knows the file */
  private async tellCancel(target: SendTarget, w: WaitingFile): Promise<void> {
    const r = await this.d.sender.cancelUpload(target, w.sessionId, w.fileId, w.token)
    // meanwhile the app may have quit: the cancel stays kept for the next start
    if (this.stopped) return
    if (r.kind === 'status' && TOLD[r.status] === true) {
      this.untold.delete(cancelKey(w))
      this.d.store.dropCancel(w)
    }
  }

  /**
   * The user cancels a waiting file (transfer-chat::REQ-012/AC-06): it ends as cancelled. A sent one's
   * receiver is told in the retry rounds; a received one's bytes go first. A file that is not waiting
   * (being transferred again, or over) has no cancel: null.
   */
  async cancelFile(msgId: string): Promise<Message | null> {
    const m = this.d.store.get(msgId)
    if (!m || m.type !== 'file' || m.status !== 'waiting') return null
    if (m.direction === 'sent') {
      const w = this.waitingFiles.get(msgId)
      if (!w) return null
      this.waitingFiles.delete(msgId)
      this.untold.set(cancelKey(w), w)
      // kept until the receiver has it, also across a restart of this app
      this.d.store.keepCancel({ direction: 'sent', peerFp: w.peerFp, stoppedAt: w.stoppedAt, upload: w })
      this.scheduleResume()
      return this.fail(msgId, 'cancelled')
    }
    const fileId = [...this.recvFileMsg].find(([, id]) => id === msgId)?.[0]
    if (fileId === undefined) return null
    const cancel = await this.d.cancelReceived(fileId)
    if (!cancel || this.stopped) return null
    // its sender is answered 410 until the file's 24 hours are over, also across a restart of this app
    this.d.store.keepCancel({ direction: 'recv', peerFp: m.peerFp, stoppedAt: cancel.stoppedAt, upload: cancel.upload })
    this.recvFileMsg.delete(fileId)
    this.lastProgressAt.delete(msgId)
    // its bytes are deleted: no kept bytes are left for a later resend to find (the partial_path column)
    this.d.store.setPartialPath(msgId, null)
    return this.fail(msgId, 'cancelled')
  }

  /** Queues a send at the end of one lane of the peer: sends in a lane go out one after another */
  private enqueue<T>(lane: Map<string, Promise<unknown>>, peerFp: string, fn: () => Promise<T>): Promise<T> {
    const prev = lane.get(peerFp) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => {})
    lane.set(peerFp, tail)
    // ④-A:链尾 settle 后若仍是当前尾(无后续入队)则删 key,防 Map 随 peer 增长而泄漏
    tail.then(() => {
      if (lane.get(peerFp) === tail) lane.delete(peerFp)
    })
    return next
  }

  private fail(msgId: string, reason: ErrorReason): Message {
    const m = this.d.store.updateStatus(msgId, 'failed', { errorReason: reason })!
    this.upsert(m)
    return m
  }

  private applySendResult(msgId: string, result: SendTextResult): Message {
    const status =
      result.kind === 'done' ? 'done' : result.kind === 'rejected' ? 'rejected' : 'failed'
    const reason: ErrorReason | undefined =
      result.kind === 'busy'
        ? 'busy'
        : result.kind === 'error'
          ? classifySendError(result)
          : undefined
    const m = this.d.store.updateStatus(msgId, status, reason ? { errorReason: reason } : undefined)!
    this.upsert(m)
    return m
  }

  list(opts?: { limit?: number; before?: number }): Message[] {
    return this.d.store.list(opts)
  }
}

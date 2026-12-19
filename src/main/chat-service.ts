// 聊天编排:消息持久化 + 发送/接收/确认 + 挂起 resolver 表(见 docs/DESIGN §11.2)
//
// 与 Electron 解耦:发送通过注入的 sender,UI 通知通过 onMessageUpserted 回调。
// 挂起 resolver 表(transferId → resolve)的完整生命周期在此管理(建/清/重复/退出)。

import { randomUUID } from 'node:crypto'
import type { DeviceInfo, PrepareUploadRequest } from '@shared/types'
import { T_ACCEPT_MS } from '@shared/protocol'
import type { ProgressPayload } from '@shared/ipc'
import { MessageStore } from './db/messages'
import { isTerminal, type ErrorReason, type Message } from '@shared/message'
import { SettingsStore } from './settings'
import { isTextMessage, isTextTooLarge } from './transfer/text-message'
import type { SendTarget, SendResult, SendTextResult } from './transfer/http-client'

export interface ChatSender {
  sendFiles: (
    target: SendTarget,
    files: { id: string; path: string }[],
    onProgress?: (fileId: string, sent: number, total: number) => void,
    /** Called once the receiver has accepted the request (transfer-chat::REQ-016/AC-05) */
    onAccepted?: () => void
  ) => Promise<SendResult>
  sendText: (target: SendTarget, text: string) => Promise<SendTextResult>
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
  /** 单条消息新增/更新时通知 UI */
  onMessageUpserted: (msg: Message) => void
  /** 传输进度通知 UI(不落库,§12.3):messageId + 已传/总字节 + 方向 */
  /** 进度帧。形状用 ProgressPayload,**不在此重复声明** —— 两处各写一份时改一处另一处不跟,
   *  而编译器不会察觉(两个结构相同的字面类型互相兼容)。 */
  onProgress?: (p: ProgressPayload) => void
  /** 注入时钟(测试) */
  now?: () => number
  /** 确认超时(默认 T_ACCEPT_MS);测试可缩短 */
  acceptTimeoutMs?: number
  /** 定时器工厂(测试可注入 fake) */
  setTimer?: (fn: () => void, ms: number) => { clear: () => void }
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

  constructor(deps: ChatServiceDeps) {
    this.d = deps
    this.acceptTimeoutMs = deps.acceptTimeoutMs ?? T_ACCEPT_MS
    this.nowMs = deps.now ?? Date.now
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const id = setTimeout(fn, ms)
        return { clear: () => clearTimeout(id) }
      })
  }

  /** App 启动:把遗留 pending 消息标 expired(挂起会话已随上次进程消失) */
  onStartup(): void {
    const n = this.d.store.expireAllPending()
    if (n > 0) {
      // 不逐条推 UI(启动时 UI 会全量拉);仅确保 DB 状态正确
    }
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
    for (const [fileId, meta] of Object.entries(files)) {
      const msg = this.d.store.insert({
        id: randomUUID(),
        type: 'file',
        direction: 'recv',
        peerFp: from.fingerprint,
        peerAlias: from.alias,
        content: null,
        fileName: meta.fileName,
        fileSize: meta.size,
        filePath: null,
        status: 'accepted',
        errorReason: null,
        transferId: null
      })
      this.recvFileMsg.set(fileId, msg.id) // ③-A:精确关联
      this.upsert(msg)
    }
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
    const messageIds: string[] = []
    for (const [fileId, meta] of Object.entries(req.files)) {
      const msg = this.d.store.insert({
        id: randomUUID(),
        type: 'file',
        direction: 'recv',
        peerFp: req.info.fingerprint,
        peerAlias: req.info.alias,
        content: null,
        fileName: meta.fileName,
        fileSize: meta.size,
        filePath: null,
        status: 'pending',
        errorReason: null,
        transferId
      })
      messageIds.push(msg.id)
      this.recvFileMsg.set(fileId, msg.id) // ③-A:精确关联
      this.upsert(msg)
    }

    const fileIds = Object.keys(req.files)
    return new Promise<string[] | false>((resolve) => {
      const timer = this.setTimer(() => {
        // 超时:reject(403)+ 标 expired
        this.finishPending(transferId, 'expired')
      }, this.acceptTimeoutMs)
      this.pending.set(transferId, { resolve, timer, messageIds, fileIds })
    })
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
      for (const id of p.messageIds) {
        const m = this.d.store.updateStatus(id, 'accepted')
        if (m) this.upsert(m)
      }
      p.resolve(p.fileIds) // resolve 真实 fileId 列表,http-server 据此生成 token
    } else {
      // 拒绝或超时
      const status = outcome === 'expired' ? 'expired' : 'rejected'
      for (const id of p.messageIds) {
        const m = this.d.store.updateStatus(id, status)
        if (m) this.upsert(m)
      }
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
    const m = this.d.store.updateStatus(msgId, 'done', { filePath })
    if (m) this.upsert(m)
  }

  /** 文件落盘失败(http-server 落盘错误,③-C):对应消息转 failed,不留"已接收"假象。 */
  handleFileFailed(fileId: string, reason: ErrorReason): void {
    const msgId = this.recvFileMsg.get(fileId)
    if (!msgId) return
    this.recvFileMsg.delete(fileId)
    this.lastProgressAt.delete(msgId)
    const m = this.d.store.updateStatus(msgId, 'failed', { errorReason: reason })
    if (m) this.upsert(m)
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

  /** The body of sendFiles. **Does not enqueue**: call it only inside the peer's attachment lane slot (sendFiles, sendLongText). */
  private async sendFilesNow(peerFp: string, filePaths: string[]): Promise<Message[]> {
    const peer = this.d.resolvePeer(peerFp)
    const msgs = filePaths.map((path) => {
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
      })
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
    const sendable: { msg: Message; path: string }[] = []
    msgs.forEach((m, i) => {
      if (isDir(filePaths[i])) done.set(m.id, this.fail(m.id, 'directory'))
      else sendable.push({ msg: m, path: filePaths[i] })
    })
    // 全是目录:无需联系对端
    if (sendable.length === 0) return msgs.map((m) => done.get(m.id)!)

    const files = sendable.map(({ msg, path }) => ({ id: msg.id, path }))
    // While the request is out, texts to this peer look at it (transfer-chat::REQ-016/AC-04, AC-05)
    let markAnswered = (): void => {}
    let markOver = (): void => {}
    const inProgress: AttachmentInProgress = {
      answered: new Promise<void>((r) => (markAnswered = r)),
      over: new Promise<void>((r) => (markOver = r))
    }
    this.attachments.set(peerFp, inProgress)
    let res: SendResult
    try {
      // 发送进度:fileId === 发送方 msgId,直接推 UI(§12.3)
      res = await this.d.sender.sendFiles(
        peer.target,
        files,
        (fileId, sent, total) => this.emitProgress(fileId, sent, total, 'send'),
        markAnswered
      )
    } finally {
      if (this.attachments.get(peerFp) === inProgress) this.attachments.delete(peerFp)
      markAnswered()
      markOver()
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
      const updated = this.d.store.updateStatus(msg.id, status, reason ? { errorReason: reason } : undefined)!
      this.upsert(updated)
      done.set(msg.id, updated)
    })
    // 按原始入参顺序返回,调用方不感知内部分流
    return msgs.map((m) => done.get(m.id)!)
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

// 接收方会话状态机(纯逻辑,见 docs/DESIGN §5 / §5.1)
//
// 设计原则:本模块只管"状态与判定",不做 I/O(落盘、发 IPC、起真实定时器都由调用方做)。
// 时间通过注入的 now() 获取,超时通过 sweep(now) 主动推进 —— 因此完全可单测。

import type { FileMeta } from '@shared/types'
import { T_ACCEPT_MS, T_IDLE_MS, T_WAIT_MAX_MS } from '@shared/protocol'
import type { PartialFile } from './receive-file'
import { generateSessionId, generateToken } from '@shared/identity'

export type SessionPhase = 'pending' | 'active' | 'waiting'

export interface PendingRequest {
  /** 发送方来源 IP(用于 IP 绑定与重试识别) */
  remoteIp: string
  /** 发送方 fingerprint(用于重试识别) */
  fingerprint: string
  /** 请求里的全部文件(fileId -> meta) */
  files: Record<string, FileMeta>
}

interface Session {
  phase: SessionPhase
  sessionId: string
  remoteIp: string
  fingerprint: string
  /** 请求的全部文件(fileId -> meta) */
  requested: Map<string, FileMeta>
  /** The receive folder in force when it was accepted: its files go there, whatever is chosen later (spec receive-dir, C9 and E1) */
  receiveDir: string | null
  /** 接受集合:fileId -> token(仅 active 阶段有) */
  accepted: Map<string, string>
  /**
   * 尚未收完的 fileId(接受集合的子集)。传输完成的判据是它清空,不是请求列表跑完:
   * 用户可只接受部分文件,且 upload 可并行、乱序。
   */
  pending: Set<string>
  /** 最近一次活动时间(pending 起算弹框超时;active 起算空闲超时) */
  lastActivity: number
  /** Every requested file carries a resumeKey: the sender resumes (transfer-chat::REQ-015) */
  resumable: boolean
  /** fileId → the bytes held for it so far */
  partials: Map<string, PartialFile>
  /** fileId → that file's upload request while it is in flight */
  uploads: Map<string, UploadInFlight>
  /** When the transfer stopped and no byte has flowed since; its 24 hours count from here (transfer-chat::REQ-012/AC-05) */
  stoppedAt: number | null
  /** `resendKey` → the requested files it stands for; made when a resend first looks for one (takeOverWaiting) */
  byResendKey?: Map<string, string[]>
}

export interface UploadInFlight {
  abort: () => void
  /**
   * Whether the request has come whole. What is left then is for this device to put the file in place: to write what it
   * has of it, close it, quarantine it and give it its name, which a slow folder (a network drive) can draw out past the
   * idle timeout. Nothing more is awaited from the sender, so that time is not idle (`sweep`): judged idle, a file that
   * arrived whole would wait and later be deleted, while its sender is told that it arrived.
   */
  hasAllCome: () => boolean
}

/** The files of a transfer that stopped before all of them arrived */
export interface StoppedFiles {
  sessionId: string
  /** The accepted files not yet received */
  fileIds: string[]
  stoppedAt: number
  /** The bytes held for those files */
  partials: PartialFile[]
}

export interface SweepResult {
  expired: 'dialog' | 'idle' | null
  /** A plain transfer idle past the timeout, cleared (transfer-chat::REQ-015) */
  cleared?: StoppedFiles
  /** A resumable transfer idle past the timeout, now waiting (transfer-chat::REQ-012/AC-01) */
  waiting?: StoppedFiles
  /** Waiting transfers past their limit, now gone (transfer-chat::REQ-012/AC-05) */
  waitExpired: StoppedFiles[]
}

/** The answer to a sender asking how many bytes are held for a file (HEAD upload, ADR-0028) */
export type ResumeAnswer =
  | { kind: 'held'; resumed?: string[] } // the bytes held (partialOf); `resumed`: the files of a waiting transfer that continues now
  | { kind: 'received'; size: number; resumed?: string[] } // the file arrived whole; `resumed` as for held
  | { kind: 'reject'; status: 403 | 404 | 409 | 410 }

// ── prepare-upload 决策结果 ────────────────────────────────
export type PrepareDecision =
  // 新 PENDING,需向用户弹框; `replaced`: the ask of the same device's earlier request that this one replaced
  | { kind: 'ask'; transferId: string; replaced?: string }
  | { kind: 'busy' } // 409:已有别的设备的会话

// ── 用户响应结果 ──────────────────────────────────────────
export type RespondResult =
  | {
      kind: 'accepted'
      sessionId: string
      files: Record<string, string>
      /** Only for a sender that resumes: fileId → bytes held (ADR-0028) */
      resume?: Record<string, number>
    } // 200 + token map
  | { kind: 'accepted-empty' } // 204:接受但无文件要传(文本消息/接受但选0文件),会话已 clear
  | { kind: 'rejected' } // 403(全拒绝 / 无有效 transferId)

// ── upload 校验结果 ───────────────────────────────────────
export type UploadDecision =
  | { kind: 'accept'; alreadyReceived: false; fileMeta: FileMeta; peerFp: string; receiveDir: string | null }
  | { kind: 'accept'; alreadyReceived: true } // the file arrived whole: the body is discarded
  | { kind: 'reject'; status: 403 | 409 }

/**
 * A file that arrived whole from a sender that resumes, kept so that its sender, should the answer to its
 * upload be lost, learns that it arrived (transfer-chat::REQ-012/AC-08)
 */
export interface KeptReceipt {
  sessionId: string
  fileId: string
  token: string
  /** Answered as `Upload-Offset` */
  size: number
  /** When its transfer stopped or ended, from which its 24 hours count; null while the transfer goes on */
  endedAt: number | null
}

/** Told of every change to the kept receipts, so that they outlive a restart (the table `kept_receipts`) */
export interface ReceiptListener {
  kept(receipt: KeptReceipt): void
  /** Every receipt of this transfer now counts from `endedAt`; null: the transfer goes on again */
  ended(sessionId: string, endedAt: number | null): void
  dropped(sessionId: string, fileId: string): void
}

export interface SessionManagerOpts {
  now: () => number
  dialogTimeoutMs?: number
  idleTimeoutMs?: number
  /** How long a waiting transfer waits (transfer-chat::REQ-012/AC-05), and how long a receipt is kept (AC-08) */
  waitMaxMs?: number
  receipts?: ReceiptListener
}

/**
 * 单会话管理器:同一时刻至多一个 pending/active 会话(DESIGN §5 单会话不变量)。
 */
export class SessionManager {
  private session: Session | null = null
  /** transferId(本地) -> sessionId,弹框响应用;pending 阶段 sessionId 尚未对外暴露 */
  private transferId: string | null = null
  /**
   * Waiting transfers, sessionId → session. They are outside the single session: a waiting transfer does
   * not keep the receiver busy (transfer-chat::REQ-012/AC-04).
   */
  private readonly waiting = new Map<string, Session>()
  /**
   * Files of a waiting transfer the receiver cancelled, by sessionId and fileId: the sender asking about
   * one learns it with 410 (transfer-chat::REQ-012/AC-06) until that transfer's 24 hours are over
   */
  private readonly cancelled = new Map<string, { token: string; stoppedAt: number }>()
  /** Files that arrived whole, by sessionId and fileId, until 24 hours from their `endedAt` are over (transfer-chat::REQ-012/AC-08) */
  private readonly receipts = new Map<string, KeptReceipt>()
  private readonly receiptListener: ReceiptListener | undefined
  private readonly now: () => number
  private readonly dialogTimeoutMs: number
  private readonly idleTimeoutMs: number
  private readonly waitMaxMs: number

  constructor(opts: SessionManagerOpts) {
    this.now = opts.now
    this.dialogTimeoutMs = opts.dialogTimeoutMs ?? T_ACCEPT_MS
    this.idleTimeoutMs = opts.idleTimeoutMs ?? T_IDLE_MS
    this.waitMaxMs = opts.waitMaxMs ?? T_WAIT_MAX_MS
    this.receiptListener = opts.receipts
  }

  /** 当前会话快照(测试/调试用) */
  get current(): { phase: SessionPhase; sessionId: string } | null {
    return this.session ? { phase: this.session.phase, sessionId: this.session.sessionId } : null
  }

  /** The files of the requests whose transfers wait, those that arrived included: what a request named is held until its transfer is over */
  get waitingFiles(): number {
    let count = 0
    for (const w of this.waiting.values()) count += w.requested.size
    return count
  }

  /**
   * prepare-upload 到达。返回 ask(需弹框)或 busy(409)。
   * 同 IP+fingerprint 的重试会覆盖旧 PENDING(DESIGN §5 H3)。
   */
  onPrepareUpload(req: PendingRequest): PrepareDecision {
    let replaced: string | undefined
    if (this.session) {
      const same =
        this.session.remoteIp === req.remoteIp && this.session.fingerprint === req.fingerprint
      // 只有旧会话仍在 pending(用户未响应)时才允许重试覆盖;active 传输中不打断
      if (same && this.session.phase === 'pending') {
        // 覆盖:丢弃旧 pending,用新的(调用方负责关旧弹框)
        replaced = this.transferId ?? undefined
        this.clear()
      } else {
        return { kind: 'busy' }
      }
    }

    const transferId = generateSessionId()
    this.transferId = transferId
    const metas = Object.values(req.files)
    this.session = {
      phase: 'pending',
      sessionId: generateSessionId(),
      remoteIp: req.remoteIp,
      fingerprint: req.fingerprint,
      requested: new Map(Object.entries(req.files)),
      receiveDir: null,
      accepted: new Map(),
      pending: new Set(),
      lastActivity: this.now(),
      resumable: metas.length > 0 && metas.every((f) => typeof f?.resumeKey === 'string'),
      partials: new Map(),
      uploads: new Map(),
      stoppedAt: null
    }
    return replaced === undefined ? { kind: 'ask', transferId } : { kind: 'ask', transferId, replaced }
  }

  /**
   * 用户对弹框的响应。三态(DESIGN §11.2.1):
   * - accept=false → rejected(403),clear
   * - accept=true 但无有效文件要传(文本消息 / 接受但选0文件)→ accepted-empty(204),clear,**不进 active**
   * - accept=true 且有文件要传 → accepted(200),进 active 等 upload
   *
   * acceptedFileIds 省略 = 接受请求里的全部;空数组 + accept=true = 接受但无需传(文本用)。
   * transferId 必须匹配当前 pending 会话,否则视为过期 → rejected。
   */
  respond(transferId: string, accept: boolean, acceptedFileIds?: string[]): RespondResult {
    const s = this.session
    if (!s || s.phase !== 'pending' || this.transferId !== transferId) {
      return { kind: 'rejected' }
    }

    // 拒绝
    if (!accept) {
      this.clear()
      return { kind: 'rejected' }
    }

    const ids = acceptedFileIds ?? [...s.requested.keys()]
    // 只接受确实存在于请求里的 fileId
    const valid = ids.filter((id) => s.requested.has(id))

    // 接受但无文件要传(文本消息:正文已在 preview,不走 upload;或接受了 0 个文件)
    if (valid.length === 0) {
      this.clear() // 立即结束,不进 active、不占单会话锁(P0-2)
      return { kind: 'accepted-empty' }
    }

    for (const id of valid) {
      s.accepted.set(id, generateToken())
      s.pending.add(id)
    }
    // Object.fromEntries keeps every accepted id as an own entry
    const files = Object.fromEntries(s.accepted)
    s.phase = 'active'
    s.lastActivity = this.now()
    if (!s.resumable) return { kind: 'accepted', sessionId: s.sessionId, files }
    // Nothing is held under a new request yet; the caller matches kept bytes to a resend (transfer-chat::REQ-014/AC-04)
    const resume = Object.fromEntries(valid.map((id) => [id, 0]))
    return { kind: 'accepted', sessionId: s.sessionId, files, resume }
  }

  /** The folder for the files of a transfer that has just been accepted */
  receiveInto(sessionId: string, dir: string): void {
    const s = this.activeSession(sessionId)
    if (s) s.receiveDir = dir
  }

  /**
   * upload 到达时的校验(DESIGN §5 不变量)。校验 sessionId+fileId+token+IP,
   * 且仅 active 阶段、fileId ∈ 接受集合。重复已收 fileId → 幂等(accept + alreadyReceived)。
   */
  onUpload(sessionId: string, fileId: string, token: string, remoteIp: string): UploadDecision {
    // A waiting transfer with nothing left to resume takes, from any address presenting the token, the upload
    // by which its sender confirms a file that arrived whole, without taking the receiver
    // (transfer-chat::REQ-012/AC-01, AC-03, AC-04)
    const w = this.waiting.get(sessionId)
    if (w && w.pending.size === 0 && w.accepted.get(fileId) === token) {
      return { kind: 'accept', alreadyReceived: true }
    }
    const s = this.session
    // A file that arrived whole of a transfer that ended takes its confirming upload the same way, also while
    // the receiver is busy with another request (transfer-chat::REQ-012/AC-08)
    if (!this.activeSession(sessionId) && !w) {
      const kept = this.receipts.get(uploadKey(sessionId, fileId))
      if (kept) return kept.token === token ? { kind: 'accept', alreadyReceived: true } : { kind: 'reject', status: 403 }
    }
    // 无会话 / 非本会话 / 非 active(含 pending 门控)→ 403
    if (!s || s.sessionId !== sessionId || s.phase !== 'active') {
      return { kind: 'reject', status: 403 }
    }
    // IP 绑定
    if (s.remoteIp !== remoteIp) {
      return { kind: 'reject', status: 403 }
    }
    // fileId 必须在接受集合且 token 匹配
    const expected = s.accepted.get(fileId)
    if (expected === undefined || expected !== token) {
      return { kind: 'reject', status: 403 }
    }
    // 有活动 → reset 空闲计时器
    s.lastActivity = this.now()

    if (!s.pending.has(fileId)) return { kind: 'accept', alreadyReceived: true }
    return {
      kind: 'accept',
      alreadyReceived: false,
      fileMeta: s.requested.get(fileId)!,
      peerFp: s.fingerprint,
      receiveDir: s.receiveDir
    }
  }

  /**
   * 传输体有字节流入 → 刷新空闲计时器。
   *
   * **必须按字节刷新,不能只在 upload 请求到达时刷一次**:一个文件的传输体可以持续几分钟,
   * 而 `onUpload` 只在请求**开始**时打一次时间戳、`markReceived` 只在**落盘后**打一次。
   * 少了这一条,任何耗时超过 idleTimeoutMs 的单文件传输都会在传输途中被 `sweep` 判为空闲清掉,
   * 后果还特别隐蔽:文件照常落盘、upload 照常回 200,只是 `markReceived` 发现会话没了
   * 而不触发 onFileDone —— 发送方显示成功,接收方那条消息永远停在传输中。
   *
   * 只认当前 active 会话:非本会话或已被 cancel 的,不得因迟到的字节而复活。
   */
  touch(sessionId: string): void {
    const s = this.session
    if (!s || s.sessionId !== sessionId || s.phase !== 'active') return
    s.lastActivity = this.now()
    s.stoppedAt = null
  }

  /**
   * A sender asks how many bytes are held for a file (HEAD upload, ADR-0028). A waiting transfer
   * continues on this answer, from whatever address presents the file's token (transfer-chat::REQ-012/AC-03),
   * unless another request holds the receiver (409, transfer-chat::REQ-012/AC-04). A file in progress
   * keeps the rule that the address must match too.
   */
  resumeQuery(sessionId: string, fileId: string, token: string, remoteIp: string): ResumeAnswer {
    if (this.cancelled.get(uploadKey(sessionId, fileId))?.token === token) return { kind: 'reject', status: 410 }
    const active = this.session?.sessionId === sessionId && this.session.phase === 'active' ? this.session : null
    const s = active ?? this.waiting.get(sessionId)
    if (!s) {
      // A transfer that ended: a file of it that arrived whole is answered as arrived, whoever holds the receiver
      // (transfer-chat::REQ-012/AC-08)
      const kept = this.receipts.get(uploadKey(sessionId, fileId))
      if (!kept) return { kind: 'reject', status: 404 }
      return kept.token === token ? { kind: 'received', size: kept.size } : { kind: 'reject', status: 403 }
    }
    const expected = s.accepted.get(fileId)
    if (expected === undefined) return { kind: 'reject', status: 404 }
    if (expected !== token) return { kind: 'reject', status: 403 }
    if (active && active.remoteIp !== remoteIp) return { kind: 'reject', status: 403 }
    const received = !s.pending.has(fileId)
    const size = s.requested.get(fileId)?.size ?? 0
    if (active && received) return { kind: 'received', size }
    // Only files that arrived whole are left: confirming them does not take the receiver (transfer-chat::REQ-012/AC-04)
    if (!active && s.pending.size === 0) return { kind: 'received', size, resumed: [] }
    if (active) {
      // The sender asks again: the request it had in flight for this file is gone on its side. Drop
      // it here too, so that no late byte lands after the answer; it asks again shortly. One that
      // has come whole has no late bytes: the file is being put in place, and an answer to go on would begin it again.
      const inFlight = active.uploads.get(fileId)
      if (inFlight) {
        if (!inFlight.hasAllCome()) {
          active.uploads.delete(fileId)
          inFlight.abort()
        }
        return { kind: 'reject', status: 409 }
      }
      return { kind: 'held' }
    }
    // A waiting transfer continues only when the receiver is free, whichever of its files is asked about:
    // the sender confirms a file that arrived whole with an upload too, which only a current transfer takes
    if (this.session) return { kind: 'reject', status: 409 }
    this.waiting.delete(sessionId)
    s.phase = 'active'
    s.remoteIp = remoteIp
    s.lastActivity = this.now()
    this.session = s
    this.transferId = null
    this.endReceipts(s.sessionId, null)
    const resumed = [...s.pending]
    return received ? { kind: 'received', size, resumed } : { kind: 'held', resumed }
  }

  /**
   * Keeps the bytes received so far for a file of a transfer that is current, or went waiting while the disk was slow to
   * give them. False when the file is not awaited any more (`awaits`): nobody else knows of the bytes then, so the
   * caller deletes them.
   */
  holdPartial(sessionId: string, fileId: string, partial: PartialFile): boolean {
    const s = this.activeSession(sessionId) ?? this.waiting.get(sessionId)
    if (!s?.pending.has(fileId)) return false
    s.partials.set(fileId, partial)
    return true
  }

  /** Whether a file has still to arrive: its transfer is current or waits, and it was not cancelled or taken over by a resend */
  awaits(sessionId: string, fileId: string): boolean {
    const s = this.activeSession(sessionId) ?? this.waiting.get(sessionId)
    return !!s && s.pending.has(fileId)
  }

  /** The bytes held for a file of the current transfer */
  partialOf(sessionId: string, fileId: string): PartialFile | undefined {
    return this.activeSession(sessionId)?.partials.get(fileId)
  }

  /**
   * Forgets the bytes held for a file of a transfer that is current or waits (the caller deletes them, and lets go of the
   * name reserved for the file: remembered still, the file would later replace or delete whatever has that name by then)
   */
  dropPartial(sessionId: string, fileId: string): void {
    const s = this.activeSession(sessionId) ?? this.waiting.get(sessionId)
    s?.partials.delete(fileId)
  }

  /**
   * Records a file's upload request as in flight. Returns the call that ends the
   * record, or null when that file already has a request in flight (or the transfer is not current).
   */
  registerUpload(sessionId: string, fileId: string, upload: UploadInFlight): (() => void) | null {
    const s = this.activeSession(sessionId)
    if (!s || s.uploads.has(fileId)) return null
    s.uploads.set(fileId, upload)
    return () => {
      if (s.uploads.get(fileId) === upload) s.uploads.delete(fileId)
    }
  }

  /**
   * The sender cancelled a file of a transfer (DELETE upload, transfer-chat::REQ-012/AC-06): it ends, and
   * the transfer goes on as `afterCancel` says. Returns its partial for the caller to delete.
   */
  cancelFile(sessionId: string, fileId: string, token: string):
    | { kind: 'cancelled'; partial: PartialFile | undefined }
    | { kind: 'unknown' } {
    const s = this.activeSession(sessionId) ?? this.waiting.get(sessionId)
    if (!s || !s.pending.has(fileId) || s.accepted.get(fileId) !== token) return { kind: 'unknown' }
    const partial = s.partials.get(fileId)
    s.pending.delete(fileId)
    s.accepted.delete(fileId)
    s.partials.delete(fileId)
    const upload = s.uploads.get(fileId)
    s.uploads.delete(fileId)
    upload?.abort()
    this.afterCancel(s)
    return { kind: 'cancelled', partial }
  }

  /**
   * The receiver cancels one of its waiting files (transfer-chat::REQ-012/AC-06): it ends, and its transfer
   * goes on as `afterCancel` says. A file of the current transfer is not waiting and stays as it is.
   * Returns its partial for the caller to delete (transfer-chat::REQ-013/AC-02).
   */
  cancelWaiting(
    fileId: string
  ):
    | { kind: 'cancelled'; partial: PartialFile | undefined; sessionId: string; token: string; stoppedAt: number }
    | { kind: 'not-waiting' } {
    const s = [...this.waiting.values()].find((w) => w.pending.has(fileId))
    const token = s?.accepted.get(fileId)
    if (!s || token === undefined) return { kind: 'not-waiting' }
    const partial = s.partials.get(fileId)
    s.pending.delete(fileId)
    s.accepted.delete(fileId)
    s.partials.delete(fileId)
    const stoppedAt = s.stoppedAt ?? this.now()
    this.rememberCancelled(s.sessionId, fileId, token, stoppedAt)
    this.afterCancel(s)
    return { kind: 'cancelled', partial, sessionId: s.sessionId, token, stoppedAt }
  }

  /**
   * A file of this device's that the user cancelled: until its 24 hours from `stoppedAt` are over, its sender
   * asking about it is answered 410 (transfer-chat::REQ-012/AC-06), also after a restart of this app
   */
  rememberCancelled(sessionId: string, fileId: string, token: string, stoppedAt: number): void {
    this.cancelled.set(uploadKey(sessionId, fileId), { token, stoppedAt })
  }

  /**
   * A file that arrived whole, kept from before this start (transfer-chat::REQ-012/AC-08). One whose transfer
   * had not ended counts from now; one past its 24 hours goes. The listener is told of either.
   */
  rememberReceipt(receipt: KeptReceipt): void {
    const now = this.now()
    if (receipt.endedAt === null) this.receiptListener?.ended(receipt.sessionId, now)
    const endedAt = receipt.endedAt ?? now
    if (this.isOver(endedAt, now)) {
      this.receiptListener?.dropped(receipt.sessionId, receipt.fileId)
      return
    }
    this.receipts.set(uploadKey(receipt.sessionId, receipt.fileId), { ...receipt, endedAt })
  }

  /** The receipts of a transfer count from `endedAt` (null: it goes on), and the listener is told */
  private endReceipts(sessionId: string, endedAt: number | null): void {
    let any = false
    for (const r of this.receipts.values()) {
      if (r.sessionId !== sessionId) continue
      r.endedAt = endedAt
      any = true
    }
    if (any) this.receiptListener?.ended(sessionId, endedAt)
  }

  /** Whether 24 hours from `since` are over at `now` (transfer-chat::REQ-012/AC-05, AC-06, AC-08) */
  private isOver(since: number, now: number): boolean {
    return now - since >= this.waitMaxMs
  }

  /**
   * Once a cancel leaves no file of a transfer to resume, the transfer ends, unless a file that arrived whole
   * is left: its sender may not have had the answer and confirms it later (transfer-chat::REQ-012/AC-01). The
   * transfer then waits, out of the receiver's way, until its 24 hours are over (transfer-chat::REQ-012/AC-04).
   */
  private afterCancel(s: Session): void {
    if (s.pending.size > 0) return
    const current = this.session === s
    if (s.accepted.size === 0) {
      if (current) this.clear()
      else this.waiting.delete(s.sessionId)
      return
    }
    if (!current) return
    s.stoppedAt ??= this.now()
    this.abortUploads(s)
    s.phase = 'waiting'
    this.waiting.set(s.sessionId, s)
    this.session = null
    this.transferId = null
    this.endReceipts(s.sessionId, s.stoppedAt)
  }

  /**
   * A resend of a file that a waiting transfer still holds takes that file over (transfer-chat::REQ-014/AC-04,
   * AC-05): same sender, same resumeKey, size and SHA-256. The file leaves its waiting transfer, which ends
   * once no file is left, and its bytes (if any) go to the caller for the resend. Null when no waiting file
   * matches: the resend starts from zero.
   */
  takeOverWaiting(fingerprint: string, meta: FileMeta): { fileId: string; partial: PartialFile | undefined } | null {
    if (typeof meta.resumeKey !== 'string' || typeof meta.sha256 !== 'string') return null
    for (const w of this.waiting.values()) {
      if (w.fingerprint !== fingerprint) continue
      const fileId = filesByResendKey(w).get(resendKey(meta))?.find((id) => w.pending.has(id))
      if (fileId === undefined) continue
      const partial = w.partials.get(fileId)
      w.pending.delete(fileId)
      w.accepted.delete(fileId)
      w.partials.delete(fileId)
      if (w.pending.size === 0) this.waiting.delete(w.sessionId)
      return { fileId, partial }
    }
    return null
  }

  /**
   * Whether the bytes held for a file outlive a broken request: its transfer resumes and is current or
   * waiting. A plain transfer's bytes never do (transfer-chat::REQ-015).
   */
  keeps(sessionId: string, fileId: string): boolean {
    const s = this.activeSession(sessionId) ?? this.waiting.get(sessionId)
    return !!s && s.resumable && s.partials.has(fileId)
  }

  private activeSession(sessionId: string): Session | null {
    const s = this.session
    return s && s.sessionId === sessionId && s.phase === 'active' ? s : null
  }

  /**
   * 标记某文件已成功落盘。
   * - stillActive:该 sessionId 是否仍是当前会话(S3:落盘期间被 cancel 则 false,只取消了这一个文件也是)
   * - done:该会话是否已全部收完(收完即清理)
   * 幂等:重复标记同一 fileId 不影响。
   */
  markReceived(sessionId: string, fileId: string): { done: boolean; stillActive: boolean } {
    const s = this.session
    const token = s?.sessionId === sessionId ? s.accepted.get(fileId) : undefined
    if (!s || token === undefined) return { done: false, stillActive: false }
    if (s.resumable && s.pending.has(fileId)) {
      const receipt: KeptReceipt = { sessionId, fileId, token, size: s.requested.get(fileId)?.size ?? 0, endedAt: null }
      this.receipts.set(uploadKey(sessionId, fileId), receipt)
      this.receiptListener?.kept({ ...receipt })
    }
    s.pending.delete(fileId)
    s.partials.delete(fileId)
    s.uploads.delete(fileId)
    s.lastActivity = this.now()
    const done = s.pending.size === 0
    if (done) this.clear()
    return { done, stillActive: true }
  }

  /**
   * A file of the current transfer failed to land (its SHA-256, the disk, or its request broke on a
   * transfer whose bytes do not outlive it). It ends alone: the other files go on (spec transfer-chat,
   * section B "多个文件同时传" and section C "磁盘写满"), and the transfer ends once no file is left.
   * `failed` is false when the transfer is no longer current: whoever ended it reports its files.
   */
  onUploadFailed(sessionId: string, fileId: string): { failed: boolean } {
    const s = this.session
    if (!s || s.sessionId !== sessionId || !s.pending.has(fileId)) return { failed: false }
    s.pending.delete(fileId)
    s.accepted.delete(fileId)
    s.partials.delete(fileId)
    s.uploads.delete(fileId)
    if (s.pending.size === 0) this.clear()
    return { failed: true }
  }

  /**
   * The sender cancels its whole transfer (POST /cancel), checked by sessionId. Returns the accepted files
   * not yet received, with the bytes held for them, for the caller to delete and report as cancelled
   * (transfer-chat section B, transfer-chat::REQ-013/AC-02).
   */
  onCancel(sessionId: string): { cancelled: false } | { cancelled: true; stopped: StoppedFiles } {
    const s = this.session
    if (!s || s.sessionId !== sessionId) return { cancelled: false }
    const stopped = this.stoppedFiles(s, this.now())
    this.clear()
    return { cancelled: true, stopped }
  }

  /**
   * 主动推进超时。调用方定期(或在收到事件时)调用。
   * 返回被清理的会话类型,便于调用方发对应通知 / resolve 挂起的 403。
   * An idle transfer whose sender resumes goes waiting instead of being cleared (transfer-chat::REQ-012/AC-01),
   * and a waiting one past its limit is gone (transfer-chat::REQ-012/AC-05).
   */
  sweep(): SweepResult {
    const result: SweepResult = { expired: null, waitExpired: [] }
    const now = this.now()
    const s = this.session
    if (s) {
      if ([...s.uploads.values()].some((u) => u.hasAllCome())) s.lastActivity = now
      const elapsed = now - s.lastActivity
      if (s.phase === 'pending' && elapsed >= this.dialogTimeoutMs) {
        this.clear()
        result.expired = 'dialog'
      } else if (s.phase === 'active' && elapsed >= this.idleTimeoutMs) {
        s.stoppedAt ??= now
        const stopped = this.stoppedFiles(s, s.stoppedAt)
        if (s.resumable) {
          this.abortUploads(s)
          s.phase = 'waiting'
          this.waiting.set(s.sessionId, s)
          this.session = null
          this.transferId = null
          this.endReceipts(s.sessionId, s.stoppedAt)
          result.waiting = stopped
        } else {
          this.clear()
          result.expired = 'idle'
          result.cleared = stopped
        }
      }
    }
    for (const w of [...this.waiting.values()]) {
      if (!this.isOver(w.stoppedAt ?? now, now)) continue
      this.waiting.delete(w.sessionId)
      result.waitExpired.push(this.stoppedFiles(w, w.stoppedAt ?? now))
    }
    for (const [key, c] of [...this.cancelled]) {
      if (this.isOver(c.stoppedAt, now)) this.cancelled.delete(key)
    }
    for (const [key, r] of [...this.receipts]) {
      // A transfer still current or waiting answers for its files itself
      if (this.session?.sessionId === r.sessionId || this.waiting.has(r.sessionId)) continue
      if (!this.isOver(r.endedAt ?? now, now)) continue
      this.receipts.delete(key)
      this.receiptListener?.dropped(r.sessionId, r.fileId)
    }
    return result
  }

  private stoppedFiles(s: Session, stoppedAt: number): StoppedFiles {
    const fileIds = [...s.pending]
    const partials = fileIds.flatMap((id) => {
      const p = s.partials.get(id)
      return p ? [p] : []
    })
    return { sessionId: s.sessionId, fileIds, stoppedAt, partials }
  }

  private abortUploads(s: Session): void {
    const uploads = [...s.uploads.values()]
    s.uploads.clear()
    for (const { abort } of uploads) abort()
  }

  private clear(): void {
    const s = this.session
    // The uploads still in flight belong to a transfer that is over: nothing they write would be used
    if (s) this.abortUploads(s)
    this.session = null
    this.transferId = null
    if (s) this.endReceipts(s.sessionId, this.now())
  }
}

/** The same for a file and its resend (transfer-chat::REQ-014/AC-04) */
function resendKey({ resumeKey, size, sha256 }: FileMeta): string {
  return JSON.stringify([resumeKey, size, sha256])
}

/** A resend looks for each of its files, and there may be 30,000 on either side */
function filesByResendKey(s: Session): Map<string, string[]> {
  if (!s.byResendKey) {
    s.byResendKey = new Map()
    for (const [fileId, meta] of s.requested) {
      const key = resendKey(meta)
      const same = s.byResendKey.get(key)
      if (same) same.push(fileId)
      else s.byResendKey.set(key, [fileId])
    }
  }
  return s.byResendKey
}

function uploadKey(sessionId: string, fileId: string): string {
  return `${sessionId}\n${fileId}`
}

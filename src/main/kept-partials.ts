// The bytes the receiver keeps for a file that stopped before it was complete, once no transfer in memory
// holds them: after the file failed, and across a restart (transfer-chat::REQ-013/AC-01). They are kept 24
// hours from when the transfer stopped, then deleted, and a resend of the same file takes them up
// (transfer-chat::REQ-014/AC-04). A waiting or current transfer's bytes are its own (SessionManager).

import { stat } from 'node:fs/promises'
import { T_WAIT_MAX_MS } from '@shared/protocol'
import type { FileMeta } from '@shared/types'
import type { MessageStatus } from '@shared/message'
import type { KeptRow, MessageStore } from './db/messages'
import { adoptPartial, discardPartial, dropKept, heldBytes, type PartialFile } from './transfer/receive-file'

/** Whether a transfer in memory holds a message's bytes: its file is waiting or being received */
const HELD_BY_TRANSFER: Record<MessageStatus, boolean> = {
  pending: false,
  accepted: true,
  rejected: false,
  sent: false,
  done: false,
  failed: false,
  expired: false,
  waiting: true
}

function heldByTransfer(status: string): boolean {
  return Object.hasOwn(HELD_BY_TRANSFER, status) && HELD_BY_TRANSFER[status as MessageStatus] === true
}

export interface KeptPartialsDeps {
  store: MessageStore
  now: () => number
  /** How long kept bytes are kept (default T_WAIT_MAX_MS) */
  waitMaxMs?: number
}

export class KeptPartials {
  private readonly store: MessageStore
  private readonly now: () => number
  private readonly waitMaxMs: number

  constructor(deps: KeptPartialsDeps) {
    this.store = deps.store
    this.now = deps.now
    this.waitMaxMs = deps.waitMaxMs ?? T_WAIT_MAX_MS
  }

  /**
   * At start, after the unfinished files failed as interrupted: bytes whose stop was not recorded (the app
   * quit while they were being received) count from their last write; bytes past their 24 hours are deleted.
   */
  async startup(): Promise<void> {
    for (const row of this.store.listKept()) {
      if (row.stoppedAt !== null) continue
      const s = await stat(row.partialPath).catch(() => null)
      this.store.setStoppedAt(row.id, s ? Math.floor(s.mtimeMs) : this.now())
    }
    await this.sweep()
  }

  /** Deletes the kept bytes that no transfer holds once their 24 hours have passed */
  async sweep(): Promise<void> {
    for (const row of this.store.listKept()) {
      if (heldByTransfer(row.status) || !this.overdue(row)) continue
      await this.drop(row)
    }
  }

  /**
   * The kept bytes of a failed file that a resend of it continues from: same sender, `resumeKey`, size and
   * SHA-256, within their 24 hours, and still in their folder (transfer-chat::REQ-013/AC-03). They leave the
   * failed message, so they are claimed once. Null when there are none: the resend starts from zero.
   */
  async claim(peerFp: string, meta: FileMeta): Promise<PartialFile | null> {
    if (typeof meta.resumeKey !== 'string' || typeof meta.sha256 !== 'string') return null
    const row = this.store.findKept(peerFp, meta.resumeKey, meta.sha256, meta.size)
    if (!row) return null
    if (this.overdue(row)) {
      await this.drop(row)
      return null
    }
    this.store.setPartialPath(row.id, null)
    const partial = await adoptPartial(row.partialPath).catch(() => null)
    if (!partial) return null
    if ((await heldBytes(partial)) > meta.size) {
      await discardPartial(partial)
      return null
    }
    return partial
  }

  private overdue(row: KeptRow): boolean {
    return row.stoppedAt === null || this.now() - row.stoppedAt >= this.waitMaxMs
  }

  private async drop(row: KeptRow): Promise<void> {
    await dropKept(row.partialPath)
    this.store.setPartialPath(row.id, null)
  }
}

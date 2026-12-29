// The messages the window holds, and which of a conversation's it draws (transfer-chat::REQ-018).
//
// Any device can send texts and name files without end, and each is a message. A drawn message costs some 70 KB, and up to
// 200 bytes for each character of its text: 10,000 files took 800 MB and stopped the window for seconds, and 200 texts of
// 60 KB took more than 2 GB.

import { isTransferring } from '@shared/message'
import type { UiMessage } from '@shared/ipc'

/** The finished messages held, of all conversations together. An unfinished one is always held */
export const MOST_FINISHED = 2000
/** They are dropped this many at a time, as finding which reads them all */
const DROPPED_AT_ONCE = 200

/** The newest messages of a conversation that are drawn, and the earlier ones added when the user scrolls to the first */
export const DRAWN_AT_ONCE = { messages: 200, characters: 200_000 }
/** The most that are drawn, however far the user scrolled up */
export const MOST_DRAWN = { messages: 2000, characters: 2_000_000 }

export class MessageList {
  private readonly byId = new Map<string, UiMessage>()
  private finished = 0
  /** The messages by time; null once one was added, changed or removed */
  private sorted: UiMessage[] | null = null

  /** Adds a message, or changes the one it has. Tells whether it is a new one, and which it dropped for it */
  put(m: UiMessage): { isNew: boolean; dropped: string[] } {
    const isNew = this.set(m)
    const dropped = this.finished < MOST_FINISHED + DROPPED_AT_ONCE ? [] : this.tooMany()
    for (const id of dropped) this.remove(id)
    return { isNew, dropped }
  }

  /** The messages the store had at the start. One that is here already came since, and is the newer state of it */
  addStored(messages: UiMessage[]): void {
    for (const m of messages) if (!this.byId.has(m.id)) this.set(m)
  }

  remove(id: string): void {
    const m = this.byId.get(id)
    if (!m) return
    this.byId.delete(id)
    if (!isTransferring(m.status)) this.finished--
    this.sorted = null
  }

  /** The messages of a conversation, the oldest first */
  of(peerFp: string): UiMessage[] {
    return this.byTime().filter((m) => m.peerFp === peerFp)
  }

  private byTime(): UiMessage[] {
    this.sorted ??= [...this.byId.values()].sort((a, b) => a.createdAt - b.createdAt)
    return this.sorted
  }

  private set(m: UiMessage): boolean {
    const before = this.byId.get(m.id)
    this.byId.set(m.id, m)
    if (before && !isTransferring(before.status)) this.finished--
    if (!isTransferring(m.status)) this.finished++
    this.sorted = null
    return !before
  }

  /** The finished messages past the limit: the oldest of the longest conversations, so that one that fills up leaves the others be */
  private tooMany(): string[] {
    const finished = new Map<string, string[]>()
    for (const m of this.byTime()) {
      if (isTransferring(m.status)) continue
      const ids = finished.get(m.peerFp)
      if (ids) ids.push(m.id)
      else finished.set(m.peerFp, [m.id])
    }
    // The shortest first: what one leaves of its equal share goes to the longer ones
    const conversations = [...finished.values()].sort((a, b) => a.length - b.length)
    let room = MOST_FINISHED
    return conversations.flatMap((ids, i) => {
      const kept = Math.min(ids.length, Math.floor(room / (conversations.length - i)))
      room -= kept
      return ids.slice(0, ids.length - kept)
    })
  }
}

/** The first of the messages before `end` that fit in `most` together; the last of them always does */
function fitting(messages: UiMessage[], end: number, most: typeof MOST_DRAWN): number {
  let first = end
  let characters = 0
  while (first > 0 && end - first < most.messages) {
    const { content, fileName } = messages[first - 1]
    characters += (content ?? fileName ?? '').length
    if (characters > most.characters && first < end) break
    first--
  }
  return first
}

/**
 * The index of the first message drawn. `from` is the id of the first one while the user is scrolled up, so that messages
 * that arrive do not move what they are reading; null draws the newest.
 */
export function firstDrawn(messages: UiMessage[], from: string | null): number {
  const newest = fitting(messages, messages.length, DRAWN_AT_ONCE)
  if (from === null) return newest
  // Not found: it left the conversation, as did the finished ones before it
  const first = Math.max(0, messages.findIndex((m) => m.id === from))
  return Math.min(newest, Math.max(first, fitting(messages, messages.length, MOST_DRAWN)))
}

/** The index of the first message drawn once the user has scrolled up to `first` */
export function earlierDrawn(messages: UiMessage[], first: number): number {
  return fitting(messages, first, DRAWN_AT_ONCE)
}

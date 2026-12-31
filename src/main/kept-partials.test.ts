// The bytes a receiver keeps for a file that stopped before it was complete, once no transfer holds them
// (transfer-chat::REQ-013/AC-01, AC-03, REQ-014/AC-04): kept 24 hours from when the transfer stopped, also
// across a restart, and taken up by a resend of the same file. A real store on a temporary database and a
// real receive folder; the clock is injected.
//
// Gap: the memory used while the hash of kept bytes is computed again from the disk is not measured here;
// it reads the file chunk by chunk as fileSha256 does, whose peak memory file-hash.test.ts measures.
import { afterEach, describe, expect, test } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MessageStore } from './db/messages'
import { KeptPartials } from './kept-partials'
import { heldBytes, reservePartial } from './transfer/receive-file'
import type { FileMeta } from '@shared/types'

const H = 3_600_000
const LIMIT = 24 * H
const T0 = 1_000_000_000_000

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'transfer-kept-partials-'))
  const receive = join(dir, 'inbox')
  const db = join(dir, 'messages.db')
  let clock = T0
  const store = new MessageStore(db, () => clock)
  const kept = (): KeptPartials => new KeptPartials({ store, now: () => clock, waitMaxMs: LIMIT })
  return {
    receive,
    db,
    store,
    kept,
    advance: (ms: number) => (clock += ms),
    now: () => clock
  }
}

/** A received file of `size` bytes from FP-A whose first `held` bytes are kept in the receive folder, as a broken transfer leaves them */
async function keptFile(
  s: ReturnType<typeof setup>,
  opts: { held: number; stoppedAt: number | null; status?: 'failed' | 'waiting'; folder?: string }
): Promise<{ id: string; partPath: string; meta: FileMeta }> {
  const folder = opts.folder ?? s.receive
  mkdirSync(folder, { recursive: true })
  const p = await reservePartial('doc.bin', folder)
  writeFileSync(p.partPath, Buffer.alloc(opts.held, 7))
  const meta: FileMeta = { id: 'f', fileName: 'doc.bin', size: 100, fileType: 'application/octet-stream', resumeKey: randomUUID(), sha256: 'a'.repeat(64) }
  const id = randomUUID()
  s.store.insert(
    {
      id,
      type: 'file',
      direction: 'recv',
      peerFp: 'FP-A',
      peerAlias: 'A',
      content: null,
      fileName: 'doc.bin',
      fileSize: 100,
      filePath: null,
      status: opts.status ?? 'failed',
      errorReason: opts.status === 'waiting' ? null : 'interrupted',
      transferId: null
    },
    { resumeKey: meta.resumeKey, sha256: meta.sha256 }
  )
  s.store.setPartialPath(id, p.partPath)
  if (opts.stoppedAt !== null) s.store.setStoppedAt(id, opts.stoppedAt)
  return { id, partPath: p.partPath, meta }
}

describe('kept bytes across a restart (transfer-chat::REQ-013/AC-01)', () => {
  test('at start, bytes stopped less than 24 hours ago stay; older ones are deleted with their reserved name', async () => {
    const s = setup()
    const recent = await keptFile(s, { held: 40, stoppedAt: T0 - 1 * H })
    const old = await keptFile(s, { held: 40, stoppedAt: T0 - 25 * H })
    await s.kept().startup()
    expect(existsSync(recent.partPath)).toBe(true)
    expect(existsSync(old.partPath)).toBe(false)
    expect(s.store.listKept().map((k) => k.id)).toEqual([recent.id])
    expect(readdirSync(s.receive).filter((n) => !n.endsWith('.part'))).toEqual(['doc.bin'])
  })

  test.each([
    ['25 hours ago', 25 * H, false],
    ['1 hour ago', 1 * H, true]
  ])('bytes whose stop was not recorded (the app quit mid-transfer) count from their last write, %s', async (_case, ago, stays) => {
    const s = setup()
    const k = await keptFile(s, { held: 40, stoppedAt: null })
    const at = (T0 - ago) / 1000
    utimesSync(k.partPath, at, at)
    await s.kept().startup()
    expect(existsSync(k.partPath)).toBe(stays)
  })

  test('a crash mid-transfer leaves no .part the next start cannot find: its path is recorded as the file starts', async () => {
    const s = setup()
    const k = await keptFile(s, { held: 40, stoppedAt: T0, status: 'waiting' })
    s.store.close()
    // the next start, a day later: the waiting file failed as interrupted, and its bytes are found and deleted
    s.advance(LIMIT)
    const store = new MessageStore(s.db, s.now)
    store.interruptUnfinished()
    await new KeptPartials({ store, now: s.now, waitMaxMs: LIMIT }).startup()
    expect(existsSync(k.partPath)).toBe(false)
    expect(store.listKept()).toEqual([])
    store.close()
  })

  test('while the app runs, a failed file\'s bytes are deleted once its 24 hours have passed; a waiting file\'s are its transfer\'s', async () => {
    const s = setup()
    const failed = await keptFile(s, { held: 40, stoppedAt: T0 })
    const waiting = await keptFile(s, { held: 40, stoppedAt: T0, status: 'waiting' })
    const kept = s.kept()
    s.advance(LIMIT - 1)
    await kept.sweep()
    expect(existsSync(failed.partPath)).toBe(true)
    s.advance(1)
    await kept.sweep()
    expect(existsSync(failed.partPath)).toBe(false)
    expect(existsSync(waiting.partPath)).toBe(true)
  })
})

describe('a resend claims kept bytes (transfer-chat::REQ-014/AC-04, REQ-013/AC-03)', () => {
  test('the same sender, resumeKey, size and SHA-256 get the bytes held, once', async () => {
    const s = setup()
    const k = await keptFile(s, { held: 40, stoppedAt: T0 - H })
    const kept = s.kept()
    const claimed = await kept.claim('FP-A', k.meta)
    expect(claimed && (await heldBytes(claimed))).toBe(40)
    expect(claimed?.dir).toBe(s.receive)
    expect(await kept.claim('FP-A', k.meta)).toBeNull()
  })

  test('bytes past their 24 hours are not claimed and are deleted', async () => {
    const s = setup()
    const k = await keptFile(s, { held: 40, stoppedAt: T0 - LIMIT })
    expect(await s.kept().claim('FP-A', k.meta)).toBeNull()
    expect(existsSync(k.partPath)).toBe(false)
  })

  test('more bytes than the file has are not claimed and are deleted, and a file that has its name by now stays', async () => {
    const s = setup()
    const k = await keptFile(s, { held: 140, stoppedAt: T0 - H })
    writeFileSync(join(s.receive, 'doc.bin'), 'someone else')
    expect(await s.kept().claim('FP-A', k.meta)).toBeNull()
    expect(readdirSync(s.receive)).toEqual(['doc.bin'])
  })

  test('bytes whose folder is gone are not claimed: the file starts from zero', async () => {
    const s = setup()
    const folder = join(dir, 'old-inbox')
    const k = await keptFile(s, { held: 40, stoppedAt: T0 - H, folder })
    rmSync(folder, { recursive: true })
    expect(await s.kept().claim('FP-A', k.meta)).toBeNull()
    expect(s.store.listKept()).toEqual([])
  })
})

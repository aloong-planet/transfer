// The order of a received file's last steps (electron-security::REQ-001/AC-01): the complete partial file is quarantined
// while the final name still holds only its empty placeholder, so the file never appears under that name without it. And
// a transfer cancelled midway or arriving with the wrong hash leaves nothing under any name (the spec's failure modes, as
// before).
//
// Not driven: a rename that fails, which needs the receive folder to vanish during the transfer.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendToPartial,
  completePartial,
  discardPartial,
  heldBytes,
  ReceiveError,
  receiveFileToDir,
  reservePartial
} from './receive-file'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('receiving a file (electron-security::REQ-001)', () => {
  it('quarantines the complete partial file before it has its final name', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-receive-order-'))
    const content = Buffer.from('a received file, complete')
    const seen: Array<{ path: string; partial: string; finalSize: number }> = []
    const result = await receiveFileToDir(Readable.from([content]), 'doc.txt', dir, undefined, undefined, 0, async (path) => {
      seen.push({ path, partial: readFileSync(path, 'utf8'), finalSize: statSync(join(dir, 'doc.txt')).size })
    })
    expect(seen).toHaveLength(1)
    expect(seen[0].path.endsWith('.part')).toBe(true)
    expect(seen[0].partial).toBe('a received file, complete')
    expect(seen[0].finalSize).toBe(0)
    expect(readFileSync(result.path, 'utf8')).toBe('a received file, complete')
  })

  it('leaves nothing behind when the sender stops midway', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-receive-order-'))
    // As a sender's cancel does: the request stream fails after part of the body, while the receive is reading it
    let reads = 0
    const stream = new Readable({
      read() {
        if (reads++ === 0) this.push(Buffer.from('the first part'))
        else this.destroy(new Error('aborted'))
      }
    })
    await expect(receiveFileToDir(stream, 'doc.txt', dir, undefined, undefined, 0, async () => {})).rejects.toThrow('aborted')
    expect(readdirSync(dir)).toEqual([])
  })

  it('leaves nothing behind when the content does not match the sender\'s hash', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-receive-order-'))
    const wrong = '0'.repeat(64)
    await expect(
      receiveFileToDir(Readable.from([Buffer.from('a received file')]), 'doc.txt', dir, wrong, undefined, 0, async () => {})
    ).rejects.toThrow('sha256 mismatch')
    expect(readdirSync(dir)).toEqual([])
  })
})

// ── Keeping a partial file across requests (transfer-chat::REQ-012, REQ-013, ADR-0028) ──
describe('a partial file held while its transfer waits', () => {
  /** A request body that sends `first`, then fails as a broken connection does */
  function breaking(first: Buffer): Readable {
    let reads = 0
    return new Readable({
      read() {
        if (reads++ === 0) this.push(first)
        else this.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }))
      }
    })
  }
  const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

  it('keeps the bytes of a broken request as a .part in the receive folder and completes from them (REQ-013/AC-01, REQ-012/AC-02)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const whole = Buffer.from('0123456789abcdefghij')
    const p = await reservePartial('doc.txt', dir)
    const err = await appendToPartial(breaking(whole.subarray(0, 8)), p, 0).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReceiveError)
    expect((err as ReceiveError).kind).toBe('connection')
    expect(await heldBytes(p)).toBe(8)
    const parts = readdirSync(dir).filter((n) => n.endsWith('.part'))
    expect(parts).toHaveLength(1)
    expect(readFileSync(join(dir, parts[0])).toString()).toBe('01234567')

    const progress: number[] = []
    await appendToPartial(Readable.from([whole.subarray(8)]), p, 8, (received) => progress.push(received), whole.length)
    expect(progress.at(-1)).toBe(whole.length)
    const res = await completePartial(p, sha(whole), async () => {})
    expect(readFileSync(res.path).toString()).toBe(whole.toString())
    expect(res).toMatchObject({ fileName: 'doc.txt', size: whole.length })
    expect(readdirSync(dir)).toEqual(['doc.txt'])
  })

  it('a request from the first byte drops the bytes held before', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const whole = Buffer.from('fresh content')
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(breaking(Buffer.from('old bytes')), p, 0).catch(() => {})
    await appendToPartial(Readable.from([whole]), p, 0)
    expect(await heldBytes(p)).toBe(whole.length)
    const res = await completePartial(p, sha(whole), async () => {})
    expect(readFileSync(res.path).toString()).toBe('fresh content')
  })

  it('a completed file whose hash differs from the sender\'s fails and nothing is kept (REQ-013/AC-02)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(breaking(Buffer.from('first ')), p, 0).catch(() => {})
    await appendToPartial(Readable.from([Buffer.from('changed')]), p, 6)
    const err = await completePartial(p, sha(Buffer.from('first second')), async () => {}).catch((e: unknown) => e)
    expect((err as ReceiveError).kind).toBe('sha256')
    expect(readdirSync(dir)).toEqual([])
  })

  it('discarding a partial deletes its bytes and its reserved name', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(breaking(Buffer.from('some bytes')), p, 0).catch(() => {})
    await discardPartial(p)
    expect(readdirSync(dir)).toEqual([])
  })

  it('a failure to write is a disk error, not a broken connection', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    // the .part path taken by a folder: opening it for writing fails as a disk error does
    mkdirSync(p.partPath)
    const err = await appendToPartial(Readable.from([Buffer.from('x')]), p, 0).catch((e: unknown) => e)
    expect((err as ReceiveError).kind).toBe('disk')
  })
})

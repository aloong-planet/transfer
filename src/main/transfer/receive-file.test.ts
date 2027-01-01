// The order of a received file's last steps (electron-security::REQ-001/AC-01): the complete partial file is quarantined
// while the final name still holds only its empty placeholder, so the file never appears under that name without it. And
// a transfer cancelled midway or arriving with the wrong hash leaves nothing under any name (the spec's failure modes, as
// before).
//
// Not driven: a rename that fails, which needs the receive folder to vanish during the transfer.
//
// Gap: the memory used while the hash of kept bytes is computed again from the disk is not measured here; they are read
// chunk by chunk as fileSha256 reads, whose peak memory file-hash.test.ts measures.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  adoptPartial,
  appendToPartial,
  completePartial,
  dropKept,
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
    const result = await receiveFileToDir(Readable.from([content]), 'doc.txt', dir, content.length, undefined, async (path) => {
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
    await expect(receiveFileToDir(stream, 'doc.txt', dir, 100, undefined, async () => {})).rejects.toThrow('aborted')
    expect(readdirSync(dir)).toEqual([])
  })

  it('leaves nothing behind when the content does not match the sender\'s hash', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-receive-order-'))
    const wrong = '0'.repeat(64)
    await expect(
      receiveFileToDir(Readable.from([Buffer.from('a received file')]), 'doc.txt', dir, 100, wrong, async () => {})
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
    const err = await appendToPartial(breaking(whole.subarray(0, 8)), p, 0, whole.length).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReceiveError)
    expect((err as ReceiveError).kind).toBe('connection')
    expect(await heldBytes(p)).toBe(8)
    const parts = readdirSync(dir).filter((n) => n.endsWith('.part'))
    expect(parts).toHaveLength(1)
    expect(readFileSync(join(dir, parts[0])).toString()).toBe('01234567')

    const progress: number[] = []
    await appendToPartial(Readable.from([whole.subarray(8)]), p, 8, whole.length, (received) => progress.push(received))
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
    await appendToPartial(breaking(Buffer.from('old bytes')), p, 0, whole.length).catch(() => {})
    await appendToPartial(Readable.from([whole]), p, 0, whole.length)
    expect(await heldBytes(p)).toBe(whole.length)
    const res = await completePartial(p, sha(whole), async () => {})
    expect(readFileSync(res.path).toString()).toBe('fresh content')
  })

  it('a completed file whose hash differs from the sender\'s fails and nothing is kept (REQ-013/AC-02)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(breaking(Buffer.from('first ')), p, 0, 13).catch(() => {})
    await appendToPartial(Readable.from([Buffer.from('changed')]), p, 6, 13)
    const err = await completePartial(p, sha(Buffer.from('first second')), async () => {}).catch((e: unknown) => e)
    expect((err as ReceiveError).kind).toBe('sha256')
    expect(readdirSync(dir)).toEqual([])
  })

  it('discarding a partial deletes its bytes and its reserved name', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(breaking(Buffer.from('some bytes')), p, 0, 100).catch(() => {})
    await discardPartial(p)
    expect(readdirSync(dir)).toEqual([])
  })

  it('a failure to write is a disk error, not a broken connection', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    // the .part path taken by a folder: opening it for writing fails as a disk error does
    mkdirSync(p.partPath)
    const err = await appendToPartial(Readable.from([Buffer.from('x')]), p, 0, 1).catch((e: unknown) => e)
    expect((err as ReceiveError).kind).toBe('disk')
  })

  it('a partial cut short while it is quarantined does not get its name', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const whole = Buffer.from('0123456789')
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(Readable.from([whole]), p, 0, whole.length)
    const err = await completePartial(p, sha(whole), async (part) => truncateSync(part, 4)).catch((e: unknown) => e)
    expect((err as ReceiveError).kind).toBe('sha256')
    expect(readdirSync(dir)).toEqual([])
  })

  it('a partial given up is not completed any more', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(Readable.from([Buffer.from('bytes')]), p, 0, 5)
    await discardPartial(p)
    writeFileSync(join(dir, 'doc.txt'), 'someone else')
    await expect(completePartial(p, undefined, async () => {})).rejects.toBeInstanceOf(ReceiveError)
    expect(readdirSync(dir)).toEqual(['doc.txt'])
    expect(readFileSync(join(dir, 'doc.txt'), 'utf8')).toBe('someone else')
  })

  it('nothing more is written to a partial given up', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(Readable.from([Buffer.from('by')]), p, 0, 5)
    await discardPartial(p)
    await expect(appendToPartial(Readable.from([Buffer.from('tes')]), p, 2, 5)).rejects.toBeInstanceOf(ReceiveError)
    expect(readdirSync(dir)).toEqual([])
  })

  it('one given up while it is being completed leaves nothing, and its name is free again', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await appendToPartial(Readable.from([Buffer.from('bytes')]), p, 0, 5)
    let discarded: Promise<void> | undefined
    await completePartial(p, undefined, async () => void (discarded = discardPartial(p)))
    await discarded
    expect(readdirSync(dir)).toEqual([])
    expect((await reservePartial('doc.txt', dir)).finalName).toBe('doc.txt')
  })

  it('a name is free again once the file that had it is gone, received here or not', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    writeFileSync(join(dir, 'doc.txt'), 'someone else')
    const received = await receiveFileToDir(Readable.from([Buffer.from('bytes')]), 'doc.txt', dir, 5, undefined, async () => {})
    expect(received.fileName).toBe('doc (1).txt')
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name))
    expect((await reservePartial('doc.txt', dir)).finalName).toBe('doc.txt')
    expect((await reservePartial('doc.txt', dir)).finalName).toBe('doc (1).txt')
  })

  it('discarding it again leaves the file alone that reserved its name since', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    const p = await reservePartial('doc.txt', dir)
    await discardPartial(p)
    const next = await reservePartial('doc.txt', dir)
    expect(next.finalName).toBe('doc.txt')
    await discardPartial(p)
    expect(readdirSync(dir)).toEqual(['doc.txt'])
  })

  it('a name stays reserved when the empty file at it is deleted, in any letter case', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-partial-'))
    await reservePartial('doc.txt', dir)
    unlinkSync(join(dir, 'doc.txt'))
    expect((await reservePartial('doc.txt', dir)).finalName).toBe('doc (1).txt')
    expect((await reservePartial('DOC.txt', dir)).finalName).toBe('DOC (2).txt')
  })
})

// ── Taking up bytes kept across a restart (transfer-chat::REQ-013/AC-01, REQ-014/AC-04) ──
describe('a partial file kept across a restart', () => {
  const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')

  /** A partial whose first `held` bytes are on the disk, as a broken request leaves them; the app then restarts */
  async function keptOnDisk(whole: Buffer, held: number): Promise<string> {
    const p = await reservePartial('doc.txt', dir)
    writeFileSync(p.partPath, whole.subarray(0, held))
    return p.partPath
  }

  it('is taken up with the bytes on the disk, and completes under its reserved name', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-kept-'))
    const whole = Buffer.from('0123456789abcdefghij')
    const p = await adoptPartial(await keptOnDisk(whole, 8))
    expect(await heldBytes(p)).toBe(8)
    await appendToPartial(Readable.from([whole.subarray(8)]), p, 8, whole.length)
    const res = await completePartial(p, sha(whole), async () => {})
    expect(res.fileName).toBe('doc.txt')
    expect(readFileSync(join(dir, 'doc.txt')).toString()).toBe('0123456789abcdefghij')
    expect(readdirSync(dir)).toEqual(['doc.txt'])
  })

  it('whose reserved name another file took meanwhile gets a new name in the same folder; that file is left alone (section C)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-kept-'))
    const whole = Buffer.from('0123456789abcdefghij')
    const partPath = await keptOnDisk(whole, 8)
    unlinkSync(join(dir, 'doc.txt'))
    writeFileSync(join(dir, 'doc.txt'), 'someone else')
    const p = await adoptPartial(partPath)
    await appendToPartial(Readable.from([whole.subarray(8)]), p, 8, whole.length)
    const res = await completePartial(p, sha(whole), async () => {})
    expect(res.fileName).toBe('doc (1).txt')
    expect(readFileSync(join(dir, 'doc.txt'), 'utf8')).toBe('someone else')
    expect(readFileSync(join(dir, 'doc (1).txt')).toString()).toBe(whole.toString())
  })

  // JavaScript counts these two as line ends, and a sender's file may have them in its name
  it.each(['Q3\u2028report.pdf', 'Q3\u2029report.pdf'])('takes no other name than its own, called %j', async (name) => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-kept-'))
    const whole = Buffer.from('bytes')
    const received = await receiveFileToDir(Readable.from([whole]), name, dir, whole.length, sha(whole), async () => {})
    expect(received.fileName).toBe(name)
    expect(readdirSync(dir)).toEqual([name])
    unlinkSync(join(dir, name))
    await discardPartial(await reservePartial(name, dir))
    expect(readdirSync(dir)).toEqual([])
    writeFileSync(join(dir, name), '')
    writeFileSync(join(dir, `${name}.${randomUUID()}.part`), 'kept')
    const kept = readdirSync(dir).find((n) => n.endsWith('.part'))!
    expect((await adoptPartial(join(dir, kept))).finalName).toBe(name)
  })

  it('leaves the name to a file being received that has reserved it since', async () => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-kept-'))
    const [first, second] = ['.part', '.part'].map((end) => join(dir, `doc.txt.${randomUUID()}${end}`))
    for (const part of [first, second]) writeFileSync(part, 'kept')
    const live = await reservePartial('doc.txt', dir)
    expect(live.finalName).toBe('doc.txt')
    expect((await adoptPartial(first)).finalName).toBe('doc (1).txt')
    await dropKept(second)
    expect(readdirSync(dir).filter((n) => !n.endsWith('.part')).sort()).toEqual(['doc (1).txt', 'doc.txt'])
  })

  it.each([
    ['empty, as reserved', '', ['other.txt']],
    ['holding a file written there meanwhile', 'someone else', ['doc.txt', 'other.txt']]
  ])('dropping it deletes the bytes, and the reserved name when it is %s (section C)', async (_case, atName, left) => {
    dir = mkdtempSync(join(tmpdir(), 'transfer-kept-'))
    writeFileSync(join(dir, 'other.txt'), 'unrelated')
    const partPath = await keptOnDisk(Buffer.from('0123456789'), 4)
    writeFileSync(join(dir, 'doc.txt'), atName)
    await dropKept(partPath)
    expect(readdirSync(dir).sort()).toEqual(left)
  })
})

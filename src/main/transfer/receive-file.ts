// 接收文件落盘(见 docs/DESIGN §7:.part 同目录→rename 防 EXDEV、重名去重、sha256 校验)

import { rename, unlink, open, stat, writeFile, type FileHandle } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createHash, randomUUID, type Hash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Writable, type Readable } from 'node:stream'
import { sanitizeFileName } from '@shared/safe-name'
import { quarantineReceivedFile } from './quarantine'

/**
 * A file being received, kept across upload requests while its transfer waits (transfer-chat::REQ-013/AC-01):
 * the final name it reserved and the `.part` file beside it in `dir`.
 */
export interface PartialFile {
  dir: string
  finalName: string
  finalPath: string
  partPath: string
}

export interface ReceiveResult {
  /** 最终落盘的文件名(经 sanitize + 去重) */
  fileName: string
  /** 最终绝对路径 */
  path: string
  /** 实际写入字节数 */
  size: number
  /** 内容 sha256(hex) */
  sha256: string
}

/** Why receiving a file failed: the sender's connection broke, the disk refused the bytes, the hash differs, or the file is larger than stated */
export class ReceiveError extends Error {
  constructor(
    readonly kind: 'connection' | 'disk' | 'sha256' | 'size',
    message: string,
    readonly code?: string
  ) {
    super(message)
  }
}

/**
 * The hash of the bytes written to each partial so far, and how many there are. In memory while the app
 * runs; a partial kept across a restart (transfer-chat::REQ-013/AC-01) gets it again from its bytes on the
 * disk (adoptPartial).
 */
interface Written {
  hash: Hash
  bytes: number
  /** The request writing to it, until it has settled: the bytes held are known only then */
  busy: Promise<unknown>
}
const written = new WeakMap<PartialFile, Written>()

/**
 * How each partial ended, once it began to: true when it has its final name, false when nothing of it is left. It ends
 * once: whoever gives it up while it is being completed waits, then deletes the complete file.
 */
const ends = new WeakMap<PartialFile, Promise<boolean>>()

/**
 * The final names reserved in this run, each with the id of the partial it is for. The empty placeholder on the disk
 * keeps a name from other programs only while it is there, and does not tell whose it is: something else may delete it
 * while a file waits, and another waiting file may then reserve the same name with a placeholder that looks the same.
 */
const names = new Map<string, string>()

/** Letter case and Unicode composition do not make another name: most disks take `Doc.txt` and `doc.txt` for one file */
function nameKey(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/** Takes a name for a partial. False when it is another's. */
function takeName(path: string, id: string): boolean {
  const key = nameKey(path)
  if ((names.get(key) ?? id) !== id) return false
  names.set(key, id)
  return true
}

function hasName(path: string, id: string): boolean {
  return names.get(nameKey(path)) === id
}

function releaseName(path: string, id: string): void {
  if (hasName(path, id)) names.delete(nameKey(path))
}

/** Lets go of a partial's name, if it still has it, and of the placeholder there: a file with content is somebody else's */
async function dropName(path: string, id: string): Promise<void> {
  if (!hasName(path, id)) return
  if (await isPlaceholder(path)) await safeUnlink(path)
  releaseName(path, id)
}

/** Whether there is nothing at a reserved name but its empty placeholder */
async function isPlaceholder(path: string): Promise<boolean> {
  const there = await stat(path).catch(() => null)
  return there !== null && there.isFile() && there.size === 0
}

/**
 * Reserves the final name in the receive folder and names the `.part` beside it. The name is reserved
 * once per file and kept across its requests (transfer-chat::REQ-013/AC-03: a resumed file is completed
 * in the folder its bytes are in).
 */
export async function reservePartial(rawFileName: string, receiveDir: string): Promise<PartialFile> {
  const safeName = sanitizeFileName(rawFileName)
  // 原子占位去重(S2 修复):用 O_EXCL(wx)独占创建最终文件名,消除 existsSync 的 TOCTOU。
  // 并发同名上传各自抢到不同名字(foo.bin / foo (1).bin ...),不会互相覆盖。
  const id = randomUUID()
  const { finalName, finalPath } = await reserveName(receiveDir, safeName, id)
  // .part 放同目录(同盘),用随机后缀避免并发/重名撞车
  const partPath = join(receiveDir, `${finalName}.${id}.part`)
  return { dir: receiveDir, finalName, finalPath, partPath }
}

/** The name reserved for a `.part` file when it was made, and its id: `<final name>.<uuid>.part` */
function partOf(partPath: string): { reserved: string | undefined; id: string } {
  const [, reserved, id] = /^(.+)\.([0-9a-f-]{36})\.part$/s.exec(basename(partPath)) ?? []
  return { reserved, id: id ?? partPath }
}

/**
 * Takes up the bytes kept in a `.part` file from before a restart, for a resend that continues from them
 * (transfer-chat::REQ-014/AC-04): their hash is computed again from the disk, chunk by chunk. The file is
 * completed in the folder the bytes are in (transfer-chat::REQ-013/AC-03), under the name reserved for it
 * when that name still holds only its empty placeholder; otherwise under a new name reserved in that folder,
 * so whatever took the name meanwhile is never overwritten (spec transfer-chat, section C).
 * Rejects when the `.part` file cannot be read, or `onRead` throws.
 */
export async function adoptPartial(
  partPath: string,
  /** Called for each chunk read: of a large file on a slow disk that goes on for minutes. It throws to stop the reading */
  onRead?: () => void
): Promise<PartialFile> {
  const dir = dirname(partPath)
  const { reserved = sanitizeFileName(basename(partPath)), id } = partOf(partPath)
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(partPath)) {
    hash.update(chunk as Buffer)
    bytes += (chunk as Buffer).length
    onRead?.()
  }
  const p: PartialFile = { dir, ...(await keepName(dir, reserved, id)), partPath }
  written.set(p, { hash, bytes, busy: Promise.resolve() })
  return p
}

/**
 * Deletes bytes kept in a `.part` file that no transfer holds: the file, and the name reserved beside it
 * only while that name holds nothing but its empty placeholder (spec transfer-chat, section C).
 */
export async function dropKept(partPath: string): Promise<void> {
  await safeUnlink(partPath)
  const { reserved, id } = partOf(partPath)
  if (reserved === undefined) return
  const path = join(dirname(partPath), reserved)
  if (takeName(path, id)) await dropName(path, id)
}

/**
 * How many bytes of the file are held, once the request writing to it (if any) has settled. None when the `.part`
 * file is gone or of another length: while a transfer waits, up to a day, something else may delete it (the user, a
 * cleaner, a virus scanner). The hash would not tell, since it goes on in memory from the bytes once written.
 */
export async function heldBytes(p: PartialFile): Promise<number> {
  const w = written.get(p)
  if (!w) return 0
  await w.busy.catch(() => {})
  return (await isOnDisk(p, w.bytes)) ? w.bytes : 0
}

/** Whether bytes of the file came, be they gone from the disk by now. Known, as `heldBytes` is, once the request writing to it has settled */
export function hasHadBytes(p: PartialFile): boolean {
  return (written.get(p)?.bytes ?? 0) > 0
}

/** Whether the `.part` file is there and has the length of the bytes written to it */
async function isOnDisk(p: PartialFile, bytes: number): Promise<boolean> {
  const there = await stat(p.partPath).catch(() => null)
  return there?.size === bytes
}

/**
 * Writes a request body to the partial file: from the first byte when `offset` is 0, which drops any bytes
 * held before (ADR-0028), otherwise after the `offset` bytes held, which the caller has checked.
 * A broken request keeps what was written. Rejects with a ReceiveError: `connection` when the body
 * stopped, `disk` when writing failed, `size` when it goes on past `size`, of which nothing is written: what
 * still comes is dropped, and how long that goes on is up to the caller.
 */
export async function appendToPartial(
  stream: Readable,
  p: PartialFile,
  offset: number,
  /** What the sender stated, by which the file was accepted: the file never grows beyond it (transfer-chat::REQ-008/AC-05) */
  size: number,
  /** 接收进度回调(§12.3):bytes held so far of the whole file, and its size */
  onProgress?: (received: number, total: number) => void
): Promise<void> {
  const prev = written.get(p)
  if (prev) await prev.busy.catch(() => {})
  if (ends.has(p)) {
    stream.resume()
    throw givenUp()
  }
  const w: Written =
    offset > 0 && prev ? prev : { hash: createHash('sha256'), bytes: 0, busy: Promise.resolve() }
  written.set(p, w)
  const run = writeBody(stream, p.partPath, offset > 0 ? 'a' : 'w', w, size, onProgress)
  w.busy = run
  await run
}

async function writeBody(
  stream: Readable,
  partPath: string,
  flags: 'a' | 'w',
  w: Written,
  size: number,
  onProgress: ((received: number, total: number) => void) | undefined
): Promise<void> {
  let fh: FileHandle
  try {
    fh = await open(partPath, flags)
  } catch (err) {
    stream.resume()
    throw diskError(err)
  }
  // Each chunk counts as held, and goes into the hash, only once it is on the disk: the bytes held and
  // the hash then always describe the same bytes, also when the body breaks midway.
  let diskFailure: unknown = null
  let isOver = false
  let goesOver: (err: ReceiveError) => void
  const over = new Promise<never>((_resolve, reject) => (goesOver = reject))
  const out = new Writable({
    write(chunk: Buffer, _enc, cb) {
      if (!isOver && w.bytes + chunk.length > size) {
        isOver = true
        goesOver(larger(size))
      }
      if (isOver) return cb()
      writeAll(fh, chunk).then(
        () => {
          w.hash.update(chunk)
          w.bytes += chunk.length
          onProgress?.(w.bytes, size) // §12.3:与 hash 消费同一 chunk,零额外成本
          cb()
        },
        (err: unknown) => {
          diskFailure = err
          cb(err as Error)
        }
      )
    }
  })
  try {
    await Promise.race([pipeline(stream, out), over])
  } catch (err) {
    if (diskFailure) throw diskError(diskFailure)
    if (err instanceof ReceiveError) throw err
    const code = (err as NodeJS.ErrnoException).code
    throw new ReceiveError('connection', (err as Error).message, code)
  } finally {
    await fh.close().catch(() => {})
  }
}

async function writeAll(fh: FileHandle, chunk: Buffer): Promise<void> {
  let off = 0
  while (off < chunk.length) {
    const { bytesWritten } = await fh.write(chunk, off, chunk.length - off)
    off += bytesWritten
  }
}

/** The failure of a file whose sender sends more bytes of it than the `size` it stated */
export function larger(size: number): ReceiveError {
  return new ReceiveError('size', `more bytes than the ${size} stated`)
}

/** The failure of a file that was given up while its request was still at work */
function givenUp(): ReceiveError {
  return new ReceiveError('connection', 'the file was given up')
}

function diskError(err: unknown): ReceiveError {
  return new ReceiveError('disk', (err as Error).message, (err as NodeJS.ErrnoException).code)
}

/**
 * Completes a partial file: checks the hash of every byte held against the sender's, quarantines it and
 * gives it its final name, or the next free one when another file has taken that name meanwhile. A hash that
 * differs fails the file and deletes what was held (transfer-chat::REQ-013/AC-02); so does a `.part` file
 * without the bytes the hash was made of.
 */
export async function completePartial(
  p: PartialFile,
  expectedSha256?: string,
  /** Quarantines the complete partial file before it gets its final name (electron-security::REQ-001) */
  quarantine: (path: string) => Promise<void> = quarantineReceivedFile
): Promise<ReceiveResult> {
  if (ends.has(p)) throw givenUp()
  const run = complete(p, expectedSha256, quarantine)
  ends.set(
    p,
    run.then(
      () => true,
      () => false
    )
  )
  return run
}

async function complete(
  p: PartialFile,
  expectedSha256: string | undefined,
  quarantine: (path: string) => Promise<void>
): Promise<ReceiveResult> {
  const { id } = partOf(p.partPath)
  const w = written.get(p)
  await w?.busy.catch(() => {})
  const size = w?.bytes ?? 0
  const sha256 = (w?.hash ?? createHash('sha256')).digest('hex')
  written.delete(p)

  try {
    // nothing was written: an empty body still makes an empty file
    if (!w) await writeFile(p.partPath, '')
    if (expectedSha256 && expectedSha256.toLowerCase() !== sha256.toLowerCase()) {
      throw new ReceiveError('sha256', `sha256 mismatch: expected ${expectedSha256}, got ${sha256}`)
    }
    // Quarantined while still the partial file, so it never appears under its final name without it (electron-security::REQ-001)
    await quarantine(p.partPath)
    if (!(await isOnDisk(p, size))) {
      throw new ReceiveError('sha256', `the partial file is gone or no longer has its ${size} bytes`)
    }
    Object.assign(p, await keepName(p.dir, p.finalName, id))
    // rename 原子替换占位空文件(POSIX:目标存在则被替换),同目录不跨盘
    await rename(p.partPath, p.finalPath)
  } catch (err) {
    await deleteHeld(p)
    throw err instanceof ReceiveError ? err : diskError(err)
  }
  releaseName(p.finalPath, id)
  return { fileName: p.finalName, path: p.finalPath, size, sha256 }
}

/**
 * Gives a file up: deletes the bytes held for it and lets go of its reserved name, where a file that something else put
 * there stays. One that has just been completed is deleted under its final name.
 */
export async function discardPartial(p: PartialFile): Promise<void> {
  const run = discard(p, ends.get(p))
  ends.set(
    p,
    run.then(() => false)
  )
  await run
}

async function discard(p: PartialFile, ended: Promise<boolean> | undefined): Promise<void> {
  if (!ended) await deleteHeld(p)
  else if (await ended) await safeUnlink(p.finalPath)
}

async function deleteHeld(p: PartialFile): Promise<void> {
  await written.get(p)?.busy.catch(() => {})
  written.delete(p)
  await safeUnlink(p.partPath)
  await dropName(p.finalPath, partOf(p.partPath).id)
}

/**
 * 把可读流写入接收目录:a whole file in one request, as from a sender that does not resume.
 * - .part 临时文件与最终文件**同目录**(同盘),写完 rename —— 防 EXDEV(DESIGN §1.4)
 * - 文件名 sanitize 防逃逸;重名自动加后缀
 * - 边写边算 sha256
 * - 失败时删除 .part,抛错交调用方(该文件 upload → 500)
 *
 * @param expectedSha256 若提供,写完比对,不符则删文件并抛错
 */
export async function receiveFileToDir(
  stream: Readable,
  rawFileName: string,
  receiveDir: string,
  /** As appendToPartial's */
  size: number,
  expectedSha256?: string,
  /** Quarantines the complete partial file before it gets its final name (electron-security::REQ-001) */
  quarantine: (path: string) => Promise<void> = quarantineReceivedFile
): Promise<ReceiveResult> {
  const p = await reservePartial(rawFileName, receiveDir)
  try {
    await appendToPartial(stream, p, 0, size)
  } catch (err) {
    await discardPartial(p)
    throw err
  }
  return completePartial(p, expectedSha256, quarantine)
}

/**
 * 原子占位:循环用 O_EXCL(wx)独占创建 name / name (1) / name (2)...,
 * 第一个成功创建的即锁定为最终名(消除 existsSync 判重的 TOCTOU,S2 修复)。
 */
async function reserveName(dir: string, name: string, id: string): Promise<ReservedName> {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''

  for (let i = 0; ; i++) {
    const candidate = i === 0 ? name : `${stem} (${i})${ext}`
    const path = join(dir, candidate)
    if (!takeName(path, id)) continue
    try {
      const fh = await open(path, 'wx') // O_CREAT|O_EXCL,已存在则抛 EEXIST
      await fh.close()
      return { finalName: candidate, finalPath: path }
    } catch (err) {
      releaseName(path, id)
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
  }
}

type ReservedName = Pick<PartialFile, 'finalName' | 'finalPath'>

/** The name reserved for a partial before, while it still holds nothing but its placeholder; otherwise the next free one */
async function keepName(dir: string, finalName: string, id: string): Promise<ReservedName> {
  const finalPath = join(dir, finalName)
  if (takeName(finalPath, id)) {
    if (await isPlaceholder(finalPath)) return { finalName, finalPath }
    releaseName(finalPath, id)
  }
  return reserveName(dir, finalName, id)
}

async function safeUnlink(p: string): Promise<void> {
  try {
    await unlink(p)
  } catch {
    // 已不存在,忽略
  }
}

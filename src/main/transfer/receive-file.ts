// 接收文件落盘(见 docs/DESIGN §7:.part 同目录→rename 防 EXDEV、重名去重、sha256 校验)

import { rename, unlink, open, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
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

/** Why receiving a file failed: the sender's connection broke, the disk refused the bytes, or the hash differs */
export class ReceiveError extends Error {
  constructor(
    readonly kind: 'connection' | 'disk' | 'sha256',
    message: string,
    readonly code?: string
  ) {
    super(message)
  }
}

/**
 * The hash of the bytes written to each partial so far, and how many there are. In memory: a partial is
 * held across requests only while the app runs (a waiting file fails at the next start,
 * transfer-chat::REQ-012/AC-07), so the hash never needs to be rebuilt from the disk.
 */
interface Written {
  hash: Hash
  bytes: number
  /** The request writing to it, until it has settled: the bytes held are known only then */
  busy: Promise<unknown>
}
const written = new WeakMap<PartialFile, Written>()

/**
 * Reserves the final name in the receive folder and names the `.part` beside it. The name is reserved
 * once per file and kept across its requests (transfer-chat::REQ-013/AC-03: a resumed file is completed
 * in the folder its bytes are in).
 */
export async function reservePartial(rawFileName: string, receiveDir: string): Promise<PartialFile> {
  const safeName = sanitizeFileName(rawFileName)
  // 原子占位去重(S2 修复):用 O_EXCL(wx)独占创建最终文件名,消除 existsSync 的 TOCTOU。
  // 并发同名上传各自抢到不同名字(foo.bin / foo (1).bin ...),不会互相覆盖。
  const { finalName, finalPath } = await reserveName(receiveDir, safeName)
  // .part 放同目录(同盘),用随机后缀避免并发/重名撞车
  const partPath = join(receiveDir, `${finalName}.${randomUUID()}.part`)
  return { dir: receiveDir, finalName, finalPath, partPath }
}

/** How many bytes of the file are held, once the request writing to it (if any) has settled */
export async function heldBytes(p: PartialFile): Promise<number> {
  const w = written.get(p)
  if (!w) return 0
  await w.busy.catch(() => {})
  return w.bytes
}

/**
 * Writes a request body to the partial file: from the first byte when `offset` is 0, which drops any bytes
 * held before (ADR-0028), otherwise after the `offset` bytes held, which the caller has checked.
 * A broken request keeps what was written. Rejects with a ReceiveError: `connection` when the body
 * stopped, `disk` when writing failed.
 */
export async function appendToPartial(
  stream: Readable,
  p: PartialFile,
  offset: number,
  /** 接收进度回调(§12.3):bytes held so far of the whole file, and its size (0 when unknown) */
  onProgress?: (received: number, total: number) => void,
  total = 0
): Promise<void> {
  const prev = written.get(p)
  if (prev) await prev.busy.catch(() => {})
  const w: Written =
    offset > 0 && prev ? prev : { hash: createHash('sha256'), bytes: 0, busy: Promise.resolve() }
  written.set(p, w)
  const run = writeBody(stream, p.partPath, offset > 0 ? 'a' : 'w', w, onProgress, total)
  w.busy = run
  await run
}

async function writeBody(
  stream: Readable,
  partPath: string,
  flags: 'a' | 'w',
  w: Written,
  onProgress: ((received: number, total: number) => void) | undefined,
  total: number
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
  const out = new Writable({
    write(chunk: Buffer, _enc, cb) {
      writeAll(fh, chunk).then(
        () => {
          w.hash.update(chunk)
          w.bytes += chunk.length
          onProgress?.(w.bytes, total) // §12.3:与 hash 消费同一 chunk,零额外成本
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
    await pipeline(stream, out)
  } catch (err) {
    if (diskFailure) throw diskError(diskFailure)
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

function diskError(err: unknown): ReceiveError {
  return new ReceiveError('disk', (err as Error).message, (err as NodeJS.ErrnoException).code)
}

/**
 * Completes a partial file: checks the hash of every byte held against the sender's, quarantines it and
 * gives it its final name. A hash that differs fails the file and deletes what was held
 * (transfer-chat::REQ-013/AC-02).
 */
export async function completePartial(
  p: PartialFile,
  expectedSha256?: string,
  /** Quarantines the complete partial file before it gets its final name (electron-security::REQ-001) */
  quarantine: (path: string) => Promise<void> = quarantineReceivedFile
): Promise<ReceiveResult> {
  const size = await heldBytes(p)
  const w = written.get(p)
  if (!w) {
    // nothing was written: an empty body still makes an empty file
    await writeFile(p.partPath, '')
  }
  const sha256 = (w?.hash ?? createHash('sha256')).digest('hex')
  written.delete(p)

  if (expectedSha256 && expectedSha256.toLowerCase() !== sha256.toLowerCase()) {
    await discardPartial(p)
    throw new ReceiveError('sha256', `sha256 mismatch: expected ${expectedSha256}, got ${sha256}`)
  }

  try {
    // Quarantined while still the partial file, so it never appears under its final name without it (electron-security::REQ-001)
    await quarantine(p.partPath)
    // rename 原子替换占位空文件(POSIX:目标存在则被替换),同目录不跨盘
    await rename(p.partPath, p.finalPath)
  } catch (err) {
    await discardPartial(p)
    throw diskError(err)
  }

  return { fileName: p.finalName, path: p.finalPath, size, sha256 }
}

/** Deletes the bytes held for a file and its reserved name */
export async function discardPartial(p: PartialFile): Promise<void> {
  const w = written.get(p)
  if (w) await w.busy.catch(() => {})
  written.delete(p)
  await safeUnlink(p.partPath)
  await safeUnlink(p.finalPath)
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
  expectedSha256?: string,
  /** 接收进度回调(§12.3);total 从 Content-Length 头,未知则传 0 */
  onProgress?: (received: number, total: number) => void,
  total = 0,
  /** Quarantines the complete partial file before it gets its final name (electron-security::REQ-001) */
  quarantine: (path: string) => Promise<void> = quarantineReceivedFile
): Promise<ReceiveResult> {
  const p = await reservePartial(rawFileName, receiveDir)
  try {
    await appendToPartial(stream, p, 0, onProgress, total)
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
async function reserveName(
  dir: string,
  name: string
): Promise<{ finalName: string; finalPath: string }> {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''

  for (let i = 0; ; i++) {
    const candidate = i === 0 ? name : `${stem} (${i})${ext}`
    const path = join(dir, candidate)
    try {
      const fh = await open(path, 'wx') // O_CREAT|O_EXCL,已存在则抛 EEXIST
      await fh.close()
      return { finalName: candidate, finalPath: path }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
  }
}

async function safeUnlink(p: string): Promise<void> {
  try {
    await unlink(p)
  } catch {
    // 已不存在,忽略
  }
}

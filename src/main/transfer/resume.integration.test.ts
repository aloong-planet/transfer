// Resuming a broken transfer between two Transfer apps (transfer-chat::REQ-012, REQ-013, REQ-015, ADR-0028):
// a real HTTPS receiver and the real sender client, joined through a TCP proxy that can cut the connection
// and refuse new ones until it is restored. The receiver can be given an entrance at ::1, by which the sender
// comes back from another source address.
//
// The receiver's clock stands still unless a test moves it (`pass`, `idle`), and a transfer is cut at a point it is held at.
// Judged by the time that really passes, a machine that stands still for a moment makes a flowing transfer look idle.
//
// Not driven here: the sender's own waiting and retrying (ChatService, chat-service.resume.test.ts) and
// its 24 hours (the same file, with an injected clock).
import { test, expect, describe, afterEach, vi } from 'vitest'
import net from 'node:net'
import https from 'node:https'
import { appendFileSync, chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { cancelReceivedFile, createHttpServer, sweepReceiver, type HttpServerDeps, type ReceiveFailure } from './http-server'
import { cancelUpload, queryOffset, sendFiles, uploadFrom, type SendTarget, type SentFile } from './http-client'
import { SessionManager } from './session'
import { EP, T_IDLE_MS, T_WAIT_MAX_MS } from '@shared/protocol'
import { httpsPostJson, makeReceiverTls, selfInfo, sha256, waitUntil } from './testing/peers'

const SENDER = selfInfo('Sender', 'FP-SENDER')

/**
 * The first time the receiver's disk reserves a file's name, or opens a `.part` file, writes to it, closes it or has just
 * renamed it (`at`), it stands still until `meanwhile` is over; so it does before each chunk it reads of one, until `reading` is
 */
const disk = vi.hoisted(() => ({ at: '', meanwhile: async (): Promise<unknown> => undefined, reading: async (): Promise<unknown> => undefined }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const createReadStream = (...args: Parameters<typeof real.createReadStream>): unknown => {
    const stream = real.createReadStream(...args)
    if (!String(args[0]).endsWith('.part')) return stream
    return (async function* () {
      for await (const chunk of stream) {
        await disk.reading()
        yield chunk
      }
    })()
  }
  return { ...real, default: { ...real, createReadStream }, createReadStream }
})
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  const reach = async (step: string, path: string): Promise<void> => {
    if (disk.at !== step || (step !== 'reserve' && !path.endsWith('.part'))) return
    disk.at = ''
    await disk.meanwhile()
  }
  const open = async (path: string, flags: string): Promise<unknown> => {
    await reach(flags === 'wx' ? 'reserve' : 'open', path)
    const file = await real.open(path, flags)
    return {
      write: async (bytes: Buffer, from: number, length: number) => {
        await reach('write', path)
        return file.write(bytes, from, length)
      },
      close: async () => {
        await reach('close', path)
        await file.close()
      }
    }
  }
  const rename = async (from: string, to: string): Promise<void> => {
    await real.rename(from, to)
    await reach('rename', from)
  }
  return { ...real, default: { ...real, open, rename }, open, rename }
})

interface Receiver {
  port: number
  fingerprint: string
  dir: string
  done: Map<string, string>
  failed: Map<string, ReceiveFailure | null>
  waiting: string[]
  resumed: string[]
  /** fingerprints whose file requests were taken, in order */
  requests: string[]
  /** fileId → every progress value seen */
  progress: Map<string, number[]>
  /** The receiver's user cancels a waiting file */
  cancel: (fileId: string) => Promise<boolean>
  /** [waiting fileId, the resend's fileId] for each waiting file a resend took over */
  takenOver: Array<[string, string]>
  /** fileId → the path of the bytes kept for it, as reported when it starts */
  reserved: Map<string, string>
  /** `reserved:<id>` and the first `progress:<id>`, in order */
  events: string[]
  /** the senders of the requests the user was asked about, in order */
  asked: string[]
  setReceiveDir: (dir: string) => void
  /** The app is closed and opened again: it knows no transfer any more, and a resend claims the bytes kept for `big` */
  restart: () => void
  /** Opens another entrance to the receiver at `host`, and gives its port */
  alsoAt: (host: string) => Promise<number>
  /** Moves the receiver's clock on, which nothing else does, and has it judge its timeouts */
  pass: (ms: number) => Promise<void>
  /** Once the receiver is through with the uploads that reached it, it hears nothing for its idle timeout */
  idle: () => Promise<void>
  /** The last upload that began has come whole */
  allCome: () => Promise<void>
  /** The receiver has given the last upload that began up */
  gaveUp: () => Promise<void>
  close: () => Promise<void>
}

/** Knows how many uploads the receiver is busy with, and the last one that began */
class Sessions extends SessionManager {
  uploading = 0
  last = { hasAllCome: () => false, isGivenUp: false }

  registerUpload(...[sessionId, fileId, upload]: Parameters<SessionManager['registerUpload']>): ReturnType<SessionManager['registerUpload']> {
    const last = { hasAllCome: upload.hasAllCome, isGivenUp: false }
    const abort = (): void => {
      last.isGivenUp = true
      upload.abort()
    }
    const done = super.registerUpload(sessionId, fileId, { ...upload, abort })
    if (!done) return null
    this.last = last
    this.uploading++
    return () => {
      this.uploading--
      done()
    }
  }
}

/** A receiver that answers without `resume`, as another LocalSend app does */
class PlainSessions extends Sessions {
  respond(...args: Parameters<SessionManager['respond']>): ReturnType<SessionManager['respond']> {
    const res = super.respond(...args)
    if (res.kind === 'accepted') delete res.resume
    return res
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  disk.at = ''
  disk.reading = async () => undefined
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function startReceiver(
  opts: {
    /** The receiver does not resume */
    plain?: boolean
    onProgress?: (fileId: string, received: number) => void
    /** Requests are asked about (accepted) rather than accepted without asking */
    ask?: boolean
  } = {}
): Promise<Receiver> {
  const { tls, fingerprint } = await makeReceiverTls()
  const dir = mkdtempSync(join(tmpdir(), 'transfer-resume-'))
  let receiveDir = dir
  let clock = 0
  const start = (): Sessions => new (opts.plain ? PlainSessions : Sessions)({ now: () => clock })
  let sessions = start()
  let kept: string | null = null
  const r = {
    dir,
    fingerprint,
    done: new Map<string, string>(),
    failed: new Map<string, ReceiveFailure | null>(),
    waiting: [] as string[],
    resumed: [] as string[],
    requests: [] as string[],
    progress: new Map<string, number[]>(),
    takenOver: [] as Array<[string, string]>,
    reserved: new Map<string, string>(),
    events: [] as string[],
    asked: [] as string[],
    setReceiveDir: (d: string) => {
      receiveDir = d
    },
    restart: () => {
      sessions = deps.sessions = start()
      kept = r.reserved.get('big') ?? null
    }
  }
  const deps: HttpServerDeps = {
    sessions,
    tls,
    selfInfo: () => selfInfo('Receiver', fingerprint),
    receiveDir: () => receiveDir,
    onPrepareAsk: async (_id, req) => {
      r.asked.push(req.info.fingerprint)
      r.requests.push(req.info.fingerprint)
      return Object.keys(req.files)
    },
    shouldAutoAcceptFiles: () => !opts.ask,
    onFileTakenOver: (waitingId, fileId) => r.takenOver.push([waitingId, fileId]),
    onPartialReserved: (id, path) => {
      r.reserved.set(id, path)
      r.events.push(`reserved:${id}`)
    },
    claimKept: async () => {
      const claimed = kept
      kept = null
      return claimed
    },
    onAutoAccept: (_files, from) => r.requests.push(from.fingerprint),
    onFileDone: (i) => r.done.set(i.fileId, i.path),
    onFilesFailed: (ids, reason) => ids.forEach((id) => r.failed.set(id, reason)),
    onFilesWaiting: (ids) => r.waiting.push(...ids),
    onFilesResumed: (ids) => r.resumed.push(...ids),
    onFileProgress: (id, received) => {
      if (!r.progress.has(id)) r.events.push(`progress:${id}`)
      r.progress.set(id, [...(r.progress.get(id) ?? []), received])
      opts.onProgress?.(id, received)
    }
  }
  const app: FastifyInstance = createHttpServer(deps)
  // Not on `::`: for that, macOS also gives a port another program has on 127.0.0.1, which then gets what is sent there
  await app.listen({ host: '127.0.0.1', port: 0 })
  const port = (app.server.address() as net.AddressInfo).port
  const alsoAt = async (host: string): Promise<number> => {
    const entrance = net.createServer((socket) => app.server.emit('connection', socket))
    await new Promise<void>((res) => entrance.listen(0, host, res))
    // Its connections end with the receiver's
    cleanups.push(() => void entrance.close())
    return (entrance.address() as net.AddressInfo).port
  }
  const pass = async (ms: number): Promise<void> => {
    clock += ms
    await sweepReceiver(sessions, deps)
  }
  const idle = async (): Promise<void> => {
    await waitUntil(() => sessions.uploading === 0)
    await pass(T_IDLE_MS)
  }
  const close = async (): Promise<void> => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
  cleanups.push(close)
  const allCome = (): Promise<void> => waitUntil(() => sessions.last.hasAllCome())
  const gaveUp = (): Promise<void> => waitUntil(() => sessions.last.isGivenUp)
  return { ...r, port, alsoAt, pass, idle, allCome, gaveUp, close, cancel: async (fileId) => (await cancelReceivedFile(sessions, fileId)) !== null }
}

/** A TCP proxy from 127.0.0.1 to the receiver that can cut every connection and refuse new ones, and hold or slow what is sent */
async function startProxy(toPort: number): Promise<{
  port: number
  cut: () => void
  restore: () => void
  /** Lets no more than about `bytes` of each connection through, until it is cut */
  hold: (bytes: number) => void
  slow: (ms: number) => void
  refused: () => number
}> {
  let refusing = false
  let refused = 0
  let delayMs = 0
  let most = Infinity
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    if (refusing) {
      refused++
      return void client.destroy()
    }
    const upstream = net.connect(toPort, '127.0.0.1')
    for (const s of [client, upstream]) {
      sockets.add(s)
      s.on('error', () => {})
      s.on('close', () => {
        sockets.delete(s)
        client.destroy()
        upstream.destroy()
      })
    }
    let through = 0
    client.on('data', (chunk) => {
      if (delayMs === 0) {
        upstream.write(chunk)
        through += chunk.length
        if (through >= most) client.pause()
        return
      }
      client.pause()
      setTimeout(() => {
        upstream.write(chunk)
        client.resume()
      }, delayMs)
    })
    upstream.pipe(client)
  })
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  cleanups.push(() => {
    for (const s of sockets) s.destroy()
    return new Promise<void>((res) => server.close(() => res()))
  })
  return {
    port: (server.address() as net.AddressInfo).port,
    cut: () => {
      refusing = true
      most = Infinity
      for (const s of sockets) s.destroy()
    },
    restore: () => {
      refusing = false
    },
    hold: (bytes) => {
      most = bytes
    },
    slow: (ms) => {
      delayMs = ms
    },
    refused: () => refused
  }
}

function target(address: string, port: number, fingerprint: string): SendTarget {
  return { address, port, protocol: 'https', fingerprint }
}

function writeTemp(name: string, content: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-resume-src-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

function partsIn(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.endsWith('.part'))
}

/** A request over https (self-signed accepted) with any method, body and headers */
function rawRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer
): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    let answered = false
    const req = https.request(
      { host: '127.0.0.1', port, path, method, rejectUnauthorized: false, headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) } },
      (res) => {
        answered = true
        res.resume()
        resolve({ status: res.statusCode ?? 0, headers: res.headers })
      }
    )
    // an answer that closes the connection before the whole body went (409) ends the write with EPIPE
    req.on('error', (err) => {
      if (!answered) reject(err)
    })
    req.end(body)
  })
}

function uploadPath(sessionId: string, fileId: string, token: string): string {
  return `${EP.upload}?sessionId=${encodeURIComponent(sessionId)}&fileId=${encodeURIComponent(fileId)}&token=${encodeURIComponent(token)}`
}

/**
 * Sends `big` (and `small`, when given) through a proxy that lets no more than 1 MB of `big` through, and cuts once the
 * receiver holds 300 KB of it and the sender knows that `small` arrived. Then the receiver hears nothing until `big` waits.
 */
async function sendAndBreak(opts: { small?: boolean; ask?: boolean; onProgress?: (fileId: string) => void } = {}) {
  const big = randomBytes(8 * 1024 * 1024)
  const bigPath = writeTemp('big.bin', big)
  let proxy: Awaited<ReturnType<typeof startProxy>> | null = null
  let started = false
  let smallEnded = !opts.small
  let cut = false
  const cutWhenDue = (): void => {
    if (cut || !started || !smallEnded) return
    cut = true
    proxy!.cut()
  }
  const r = await startReceiver({
    ask: opts.ask,
    onProgress: (id, received) => {
      if (id === 'big' && received >= 300_000) started = true
      cutWhenDue()
      opts.onProgress?.(id)
    }
  })
  proxy = await startProxy(r.port)
  proxy.hold(1024 * 1024)
  const files = [{ id: 'big', path: bigPath, resumeKey: 'key-big' }]
  const small = randomBytes(1024)
  if (opts.small) files.unshift({ id: 'small', path: writeTemp('small.bin', small), resumeKey: 'key-small' })
  const res = await sendFiles(target('127.0.0.1', proxy.port, r.fingerprint), SENDER, files, undefined, undefined, undefined, (_s, f) => {
    if (f.fileId === 'small') smallEnded = true
    cutWhenDue()
  })
  if (res.kind !== 'stopped') throw new Error(`expected stopped, got ${res.kind}`)
  await r.idle()
  const bigFile = res.files.find((f) => f.fileId === 'big') as SentFile
  return { r, proxy, res, big, bigPath, small, token: bigFile.token, sessionId: res.sessionId }
}

describe('a broken transfer waits and continues (transfer-chat::REQ-012)', () => {
  test('both sides wait for the file not yet received; the received one stays; the bytes stay as a .part (AC-01, REQ-013/AC-01)', async () => {
    const { r, res, small } = await sendAndBreak({ small: true })
    expect(Object.fromEntries(res.files.map((f) => [f.fileId, f.outcome.kind]))).toEqual({ small: 'done', big: 'waiting' })
    expect(r.waiting).toEqual(['big'])
    expect(readFileSync(r.done.get('small')!)).toEqual(small)
    expect(r.failed.size).toBe(0)
    expect(partsIn(r.dir)).toHaveLength(1)
  })

  test('meanwhile another device is accepted and the waiting file is refused as busy; once that is over it continues from the bytes held, unasked (AC-02, AC-04)', async () => {
    const { r, proxy, big, bigPath, sessionId, token } = await sendAndBreak()
    const other = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
      info: selfInfo('Other', 'FP-OTHER'),
      files: { x: { id: 'x', fileName: 'x.bin', size: 3, fileType: 'application/octet-stream' } }
    })
    expect(other.status).toBe(200)
    proxy.restore()
    const t = target('127.0.0.1', proxy.port, r.fingerprint)
    expect(await queryOffset(t, sessionId, 'big', token)).toEqual({ kind: 'status', status: 409 })
    const otherSession = (await other.json()).sessionId as string
    expect((await rawRequest(r.port, 'POST', `${EP.cancel}?sessionId=${encodeURIComponent(otherSession)}`)).status).toBe(200)

    const held = await queryOffset(t, sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error(`expected held, got ${JSON.stringify(held)}`)
    const before = r.progress.get('big')!.at(-1)!
    expect(held.offset).toBe(before)
    expect(held.offset).toBeGreaterThan(0)
    expect(held.offset).toBeLessThan(big.length)

    expect(await uploadFrom(t, sessionId, 'big', token, bigPath, held.offset)).toEqual({ kind: 'done' })
    expect(sha256(readFileSync(r.done.get('big')!))).toBe(sha256(big))
    // the bytes after resuming were the rest of the file only: the receiver's count went on from where it stopped
    const after = r.progress.get('big')!.filter((_v, i, all) => i > all.indexOf(before))
    expect(after[0]).toBeGreaterThan(held.offset)
    expect(r.resumed).toEqual(['big'])
    expect(r.requests).toEqual(['FP-SENDER', 'FP-OTHER'])
    expect(partsIn(r.dir)).toEqual([])
  })

  test('the sender may come back from another address with the token; a file in progress may not (AC-03)', async () => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    const elsewhere = target('::1', await r.alsoAt('::1'), r.fingerprint)
    const held = await queryOffset(elsewhere, sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error(`expected held, got ${JSON.stringify(held)}`)
    expect(await uploadFrom(elsewhere, sessionId, 'big', token, bigPath, held.offset)).toEqual({ kind: 'done' })
    expect(sha256(readFileSync(r.done.get('big')!))).toBe(sha256(big))

    const fresh = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
      info: SENDER,
      files: { y: { id: 'y', fileName: 'y.bin', size: 3, fileType: 'application/octet-stream', resumeKey: 'k' } }
    })
    const body = await fresh.json()
    const yToken = (body.files as Record<string, string>).y
    expect(await queryOffset(elsewhere, body.sessionId as string, 'y', yToken)).toEqual({ kind: 'status', status: 403 })
    expect(await queryOffset(target('127.0.0.1', r.port, r.fingerprint), body.sessionId as string, 'y', yToken)).toEqual({
      kind: 'held',
      offset: 0
    })
  })

  test('a file waiting past its limit fails as interrupted and its bytes are deleted (AC-05)', async () => {
    const { r } = await sendAndBreak()
    await r.pass(T_WAIT_MAX_MS)
    expect(r.failed.get('big')).toBe('interrupted')
    expect(readdirSync(r.dir)).toEqual([])
  })

  test('the sender cancelling a waiting file fails it as cancelled and deletes its bytes; told again, the receiver no longer knows it (AC-06, REQ-013/AC-02)', async () => {
    const { r, sessionId, token } = await sendAndBreak()
    const to = target('127.0.0.1', r.port, r.fingerprint)
    expect(await cancelUpload(to, sessionId, 'big', token)).toEqual({ kind: 'status', status: 204 })
    expect(r.failed.get('big')).toBe('cancelled')
    expect(readdirSync(r.dir)).toEqual([])
    expect(await cancelUpload(to, sessionId, 'big', token)).toEqual({ kind: 'status', status: 404 })
  })

  test('a sender that cannot reach the receiver has not told it of the cancel', async () => {
    const r = await startReceiver()
    const port = r.port
    await r.close()
    expect((await cancelUpload(target('127.0.0.1', port, r.fingerprint), 's', 'big', 't')).kind).toBe('unreachable')
  })

  test('the receiver cancelling a waiting file deletes its bytes, and the sender asking about it gets 410 (AC-06, REQ-013/AC-02)', async () => {
    const { r, sessionId, token } = await sendAndBreak()
    expect(partsIn(r.dir)).toHaveLength(1)
    expect(await r.cancel('big')).toBe(true)
    expect(readdirSync(r.dir)).toEqual([])
    expect(await queryOffset(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'big', token)).toEqual({ kind: 'status', status: 410 })
    expect(await r.cancel('big')).toBe(false)
  })

  test('a receiver that no longer knows the transfer answers 404 (AC-07)', async () => {
    const r = await startReceiver()
    expect(await queryOffset(target('127.0.0.1', r.port, r.fingerprint), 'gone', 'big', 'token')).toEqual({ kind: 'status', status: 404 })
  })

  test('a source changed while waiting completes, fails its SHA-256 check, and the bytes are deleted (REQ-013/AC-02)', async () => {
    const { r, proxy, big, bigPath, sessionId, token } = await sendAndBreak()
    writeFileSync(bigPath, Buffer.from(big.map((b) => b ^ 0xff)))
    proxy.restore()
    const t = target('127.0.0.1', proxy.port, r.fingerprint)
    const held = await queryOffset(t, sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error('expected held')
    expect(await uploadFrom(t, sessionId, 'big', token, bigPath, held.offset)).toMatchObject({ kind: 'failed', status: 500 })
    expect(r.failed.get('big')).toBe('sha256')
    expect(readdirSync(r.dir)).toEqual([])
  })

  test('a file the receiver already holds whole waits as busy like the others while another request holds the receiver, then is confirmed without its bytes', async () => {
    const { r, proxy, small, sessionId, res } = await sendAndBreak({ small: true })
    const smallToken = res.files.find((f) => f.fileId === 'small')!.token
    const other = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
      info: selfInfo('Other', 'FP-OTHER'),
      files: { x: { id: 'x', fileName: 'x.bin', size: 3, fileType: 'application/octet-stream' } }
    })
    proxy.restore()
    const t = target('127.0.0.1', proxy.port, r.fingerprint)
    expect(await queryOffset(t, sessionId, 'small', smallToken)).toEqual({ kind: 'status', status: 409 })
    const otherSession = (await other.json()).sessionId as string
    expect((await rawRequest(r.port, 'POST', `${EP.cancel}?sessionId=${encodeURIComponent(otherSession)}`)).status).toBe(200)

    expect(await queryOffset(t, sessionId, 'small', smallToken)).toEqual({ kind: 'held', offset: small.length })
    // the transfer is current again: its waiting file shows receiving
    expect(r.resumed).toEqual(['big'])
    expect(await uploadFrom(t, sessionId, 'small', smallToken, writeTemp('small.bin', small), small.length)).toEqual({ kind: 'done' })
    expect(readFileSync(r.done.get('small')!)).toEqual(small)
    // no second copy of it: big.bin is the name held for the waiting file
    expect(readdirSync(r.dir).filter((n) => !n.endsWith('.part')).sort()).toEqual(['big.bin', 'small.bin'])
  })

  test('a slow resumed upload longer than the idle timeout is not stopped (ADR-0020)', async () => {
    // A sixth of the idle timeout goes by after each chunk: bytes that did not count as activity would reach it with the sixth
    let took: number | null = null
    const { r, proxy, big, bigPath, sessionId, token } = await sendAndBreak({
      onProgress: () => {
        if (took === null) return
        took += T_IDLE_MS / 6
        void r.pass(T_IDLE_MS / 6)
      }
    })
    proxy.restore()
    const t = target('127.0.0.1', proxy.port, r.fingerprint)
    const held = await queryOffset(t, sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error('expected held')
    took = 0
    expect(await uploadFrom(t, sessionId, 'big', token, bigPath, held.offset)).toEqual({ kind: 'done' })
    expect(took).toBeGreaterThan(T_IDLE_MS * 3)
    expect(r.waiting).toEqual(['big'])
    expect(sha256(readFileSync(r.done.get('big')!))).toBe(sha256(big))
  })
})

describe('a resend continues from the bytes the receiver holds (transfer-chat::REQ-014)', () => {
  /** Sends the file at `path` again as a new message carrying the waiting file's resumeKey */
  function resend(r: Receiver, path: string) {
    return sendFiles(target('127.0.0.1', r.port, r.fingerprint), SENDER, [{ id: 'again', path, resumeKey: 'key-big' }])
  }

  test('the path of a file\'s kept bytes is reported as the file starts, before any byte lands (REQ-013/AC-01)', async () => {
    const { r } = await sendAndBreak()
    expect(r.events.slice(0, 2)).toEqual(['reserved:big', 'progress:big'])
    expect(partsIn(r.dir).map((n) => join(r.dir, n))).toEqual([r.reserved.get('big')])
  })

  test('a resend of the waiting file takes it over and sends only the rest (AC-04, AC-05)', async () => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    const held = r.progress.get('big')!.at(-1)!
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(sha256(readFileSync(r.done.get('again')!))).toBe(sha256(big))
    // every byte the receiver took for the resend came after the ones it held
    expect(Math.min(...r.progress.get('again')!)).toBeGreaterThan(held)
    expect(r.takenOver).toEqual([['big', 'again']])
    expect(r.reserved.get('again')).toBe(r.reserved.get('big'))
    expect(await queryOffset(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'big', token)).toEqual({ kind: 'status', status: 404 })
    expect(readdirSync(r.dir)).toEqual(['big.bin'])
  })

  test('a resend of a file changed meanwhile starts from zero; the waiting file goes on waiting (AC-04)', async () => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    const held = r.progress.get('big')!.at(-1)!
    const changed = Buffer.from(big.map((b) => b ^ 0xff))
    writeFileSync(bigPath, changed)
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(sha256(readFileSync(r.done.get('again')!))).toBe(sha256(changed))
    expect(Math.min(...r.progress.get('again')!)).toBeLessThan(held)
    expect(r.takenOver).toEqual([])
    expect(await queryOffset(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'big', token)).toMatchObject({ kind: 'held' })
  })

  test('a file whose receive folder changed meanwhile is completed in the folder its bytes are in (REQ-013/AC-03)', async () => {
    const { r, big, bigPath } = await sendAndBreak()
    const elsewhere = mkdtempSync(join(tmpdir(), 'transfer-resume-new-'))
    cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    r.setReceiveDir(elsewhere)
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(r.done.get('again')).toBe(join(r.dir, 'big.bin'))
    expect(sha256(readFileSync(r.done.get('again')!))).toBe(sha256(big))
    expect(readdirSync(elsewhere)).toEqual([])
  })

  test('a file whose folder is gone starts from zero in the receive folder in force (REQ-013/AC-03)', async () => {
    const { r, big, bigPath } = await sendAndBreak()
    const elsewhere = mkdtempSync(join(tmpdir(), 'transfer-resume-new-'))
    cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    r.setReceiveDir(elsewhere)
    rmSync(r.dir, { recursive: true })
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(r.done.get('again')).toBe(join(elsewhere, 'big.bin'))
    expect(sha256(readFileSync(r.done.get('again')!))).toBe(sha256(big))
    expect(r.progress.get('again')![0]).toBeLessThan(r.progress.get('big')!.at(-1)!)
  })

  test.each([
    ['accepted without asking when auto-accept takes it', false, 0],
    ['asked as any send is when auto-accept is off', true, 1]
  ])('a resend is %s (AC-03)', async (_case, ask, more) => {
    const { r, bigPath } = await sendAndBreak({ ask })
    const asked = r.asked.length
    const held = r.progress.get('big')!.at(-1)!
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(r.asked.length).toBe(asked + more)
    expect(Math.min(...r.progress.get('again')!)).toBeGreaterThan(held)
  })
})

/** Starts an upload of `size` bytes that the test writes into and ends itself; `result` is its status or error code */
function streamUpload(port: number, path: string, size: number, headers: Record<string, string> = {}): { req: ReturnType<typeof https.request>; result: Promise<string> } {
  const req = https.request({
    host: '127.0.0.1',
    port,
    path,
    method: 'POST',
    rejectUnauthorized: false,
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(size), ...headers }
  })
  const result = new Promise<string>((resolve) => {
    req.on('response', (res) => {
      res.resume()
      resolve(`status ${res.statusCode}`)
    })
    req.on('error', (err) => resolve(`error ${(err as NodeJS.ErrnoException).code ?? err.message}`))
  })
  return { req, result }
}

/** Asks a resumable transfer of `files` (id → content, and the SHA-256 to state when it is not the content's) */
async function askResumable(r: Receiver, files: Record<string, { content: Buffer; statedSha?: string }>) {
  const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
    info: SENDER,
    files: Object.fromEntries(
      Object.entries(files).map(([id, f]) => [
        id,
        { id, fileName: `${id}.bin`, size: f.content.length, fileType: 'application/octet-stream', sha256: f.statedSha ?? sha256(f.content), resumeKey: `k-${id}` }
      ])
    )
  })
  const body = await res.json()
  expect(body.resume).toBeDefined()
  return { sessionId: body.sessionId as string, tokens: body.files as Record<string, string> }
}

describe('one file failing ends alone (spec transfer-chat, section B "多个文件同时传", section C)', () => {
  test('a file failing its SHA-256 check fails alone; the file being received meanwhile arrives', async () => {
    const r = await startReceiver()
    const good = randomBytes(1_000_000)
    const bad = Buffer.from('0123456789')
    const { sessionId, tokens } = await askResumable(r, { good: { content: good }, bad: { content: bad, statedSha: sha256(Buffer.from('else')) } })
    const g = streamUpload(r.port, uploadPath(sessionId, 'good', tokens.good), good.length)
    g.req.write(good.subarray(0, 200_000))
    await waitUntil(() => (r.progress.get('good')?.at(-1) ?? 0) > 0)

    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'bad', tokens.bad), {}, bad)).status).toBe(500)
    g.req.end(good.subarray(200_000))
    expect(await g.result).toBe('status 200')
    expect(Object.fromEntries(r.failed)).toEqual({ bad: 'sha256' })
    expect(sha256(readFileSync(r.done.get('good')!))).toBe(sha256(good))
    expect(readdirSync(r.dir)).toEqual(['good.bin'])
  })

  test('a file the folder refuses fails alone, and not as if the disk were full; the file being received meanwhile arrives', async () => {
    const r = await startReceiver()
    const a = randomBytes(1_000_000)
    const b = Buffer.from('0123456789')
    const { sessionId, tokens } = await askResumable(r, { a: { content: a }, b: { content: b } })
    const upload = streamUpload(r.port, uploadPath(sessionId, 'a', tokens.a), a.length)
    upload.req.write(a.subarray(0, 200_000))
    await waitUntil(() => (r.progress.get('a')?.at(-1) ?? 0) > 0)

    // the folder refuses new files: b cannot be written; a writes into the file it already has
    chmodSync(r.dir, 0o500)
    cleanups.push(() => chmodSync(r.dir, 0o700))
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'b', tokens.b), {}, b)).status).toBe(500)
    expect(Object.fromEntries(r.failed)).toEqual({ b: null })
    chmodSync(r.dir, 0o700)
    upload.req.end(a.subarray(200_000))
    expect(await upload.result).toBe('status 200')
    expect(sha256(readFileSync(r.done.get('a')!))).toBe(sha256(a))
    expect(readdirSync(r.dir)).toEqual(['a.bin'])
  })

  test.each([
    { at: 'reserve', code: 'ENOSPC' },
    { at: 'write', code: 'ENOSPC' },
    { at: 'write', code: 'EDQUOT' }
  ])('a file that finds the disk full ($code at $at) fails as such, and nothing of it is left; the next file arrives', async ({ at, code }) => {
    const r = await startReceiver()
    const [a, b] = [randomBytes(100_000), randomBytes(100_000)]
    const { sessionId, tokens } = await askResumable(r, { a: { content: a }, b: { content: b } })
    disk.at = at
    disk.meanwhile = async () => {
      throw Object.assign(new Error('full'), { code })
    }
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'b', tokens.b), {}, b)).status).toBe(500)
    expect(Object.fromEntries(r.failed)).toEqual({ b: 'enospc' })
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'a', tokens.a), {}, a)).status).toBe(200)
    expect(readdirSync(r.dir)).toEqual(['a.bin'])
  })

  test('a file cancelled while its name is being reserved leaves nothing behind; the other file arrives', async () => {
    const r = await startReceiver()
    const [a, b] = [randomBytes(100_000), randomBytes(100_000)]
    const { sessionId, tokens } = await askResumable(r, { a: { content: a }, b: { content: b } })
    disk.at = 'reserve'
    disk.meanwhile = () => cancelUpload(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'b', tokens.b)
    await rawRequest(r.port, 'POST', uploadPath(sessionId, 'b', tokens.b), {}, b).catch(() => {})
    expect(Object.fromEntries(r.failed)).toEqual({ b: 'cancelled' })
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'a', tokens.a), {}, a)).status).toBe(200)
    await r.idle()
    expect(readdirSync(r.dir)).toEqual(['a.bin'])
  })
})

describe('the files of a transfer go to the receive folder it began with (spec receive-dir, C9 and E1)', () => {
  const [a, b, c] = ['the first', 'the second', 'the third'].map((text) => Buffer.from(text))

  async function begun(): Promise<{ r: Receiver; elsewhere: string; put: (id: string, content: Buffer) => Promise<number>; sessionId: string; tokens: Record<string, string> }> {
    const r = await startReceiver()
    const elsewhere = mkdtempSync(join(tmpdir(), 'transfer-resume-new-'))
    cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    const { sessionId, tokens } = await askResumable(r, { a: { content: a }, b: { content: b }, c: { content: c } })
    const put = async (id: string, content: Buffer): Promise<number> =>
      (await rawRequest(r.port, 'POST', uploadPath(sessionId, id, tokens[id]), {}, content)).status
    return { r, elsewhere, put, sessionId, tokens }
  }

  test('when the folder is changed meanwhile; a later transfer goes to the new one', async () => {
    const { r, elsewhere, put } = await begun()
    expect(await put('a', a)).toBe(200)
    r.setReceiveDir(elsewhere)
    expect([await put('b', b), await put('c', c)]).toEqual([200, 200])
    expect(readdirSync(r.dir).sort()).toEqual(['a.bin', 'b.bin', 'c.bin'])
    expect(readdirSync(elsewhere)).toEqual([])

    const later = await askResumable(r, { d: { content: a } })
    expect((await rawRequest(r.port, 'POST', uploadPath(later.sessionId, 'd', later.tokens.d), {}, a)).status).toBe(200)
    expect(readdirSync(elsewhere)).toEqual(['d.bin'])
  })

  test('when it is changed while the transfer waits: a file no byte of which has come, and one that had not begun', async () => {
    const { r, elsewhere, put, sessionId, tokens } = await begun()
    expect(await put('a', a)).toBe(200)
    const broken = streamUpload(r.port, uploadPath(sessionId, 'b', tokens.b), b.length)
    broken.req.flushHeaders()
    await waitUntil(() => r.reserved.has('b'))
    broken.req.destroy()
    await r.idle()
    expect(r.waiting).toEqual(['b', 'c'])
    r.setReceiveDir(elsewhere)
    expect(await queryOffset(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'b', tokens.b)).toEqual({ kind: 'held', offset: 0 })
    expect([await put('b', b), await put('c', c)]).toEqual([200, 200])
    expect(readdirSync(r.dir).sort()).toEqual(['a.bin', 'b.bin', 'c.bin'])
    expect(readdirSync(elsewhere)).toEqual([])
  })

  test('when it is gone meanwhile: the files still to come fail, and none goes elsewhere', async () => {
    const { r, elsewhere, put } = await begun()
    expect(await put('a', a)).toBe(200)
    r.setReceiveDir(elsewhere)
    rmSync(r.dir, { recursive: true })
    expect([await put('b', b), await put('c', c)]).toEqual([500, 500])
    expect(Object.fromEntries(r.failed)).toEqual({ b: null, c: null })
    expect(readdirSync(elsewhere)).toEqual([])
  })
})

// transfer-chat::REQ-008/AC-05
describe('a file of more bytes than its sender stated ends there', () => {
  /** An upload without a Content-Length, of `length` bytes; gives the status it was answered with, once its connection is done with */
  function upload(port: number, path: string, length: number): Promise<number | undefined> {
    const req = https.request({ host: '127.0.0.1', port, path, method: 'POST', rejectUnauthorized: false })
    return new Promise((resolve) => {
      let went = 0
      const more = (): void => {
        while (went < length) {
          went += 10_000
          if (!req.write(Buffer.alloc(10_000, 'x'))) return void req.once('drain', more)
        }
        req.end()
      }
      let status: number | undefined
      req.on('response', (res) => {
        res.resume()
        status = res.statusCode
      })
      req.on('error', () => {})
      req.on('close', () => resolve(status))
      more()
    })
  }

  test('an upload that announces more is refused before it sends a byte; the file being received meanwhile arrives', async () => {
    const r = await startReceiver()
    const good = randomBytes(1_000_000)
    const { sessionId, tokens } = await askResumable(r, { good: { content: good }, long: { content: Buffer.from('0123456789') } })
    const g = streamUpload(r.port, uploadPath(sessionId, 'good', tokens.good), good.length)
    g.req.write(good.subarray(0, 200_000))
    await waitUntil(() => (r.progress.get('good')?.at(-1) ?? 0) > 0)

    const long = streamUpload(r.port, uploadPath(sessionId, 'long', tokens.long), 11)
    long.req.flushHeaders()
    const cutOff = new Promise<void>((resolve) => long.req.once('close', () => resolve()))
    expect(await long.result).toBe('status 500')
    g.req.end(good.subarray(200_000))
    expect(await g.result).toBe('status 200')
    expect(Object.fromEntries(r.failed)).toEqual({ long: 'sha256' })
    expect(readdirSync(r.dir)).toEqual(['good.bin'])
    // It never sends its body, and is not waited for
    await cutOff
  })

  test('an upload that announces no length is ended once it goes over; no more than the stated size is ever stored', async () => {
    const r = await startReceiver()
    const { sessionId, tokens } = await askResumable(r, { long: { content: Buffer.alloc(100_000, 'x') } })
    // It would go on for ever: only the receiver ends it, once it has answered
    expect(await upload(r.port, uploadPath(sessionId, 'long', tokens.long), Infinity)).toBe(500)
    expect(Object.fromEntries(r.failed)).toEqual({ long: 'sha256' })
    expect(Math.max(...(r.progress.get('long') ?? [0]))).toBeLessThanOrEqual(100_000)
    expect(readdirSync(r.dir)).toEqual([])
  })

  test('a file stated as empty takes no byte, and one stated as large as it is arrives, with and without a length', async () => {
    const r = await startReceiver()
    const whole = Buffer.alloc(100_000, 'x')
    const { sessionId, tokens } = await askResumable(r, { empty: { content: Buffer.alloc(0) }, nothing: { content: Buffer.alloc(0) }, a: { content: whole }, b: { content: whole } })
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'empty', tokens.empty), {}, Buffer.from('x'))).status).toBe(500)
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'nothing', tokens.nothing), {}, Buffer.alloc(0))).status).toBe(200)
    expect((await rawRequest(r.port, 'POST', uploadPath(sessionId, 'a', tokens.a), {}, whole)).status).toBe(200)
    expect(await upload(r.port, uploadPath(sessionId, 'b', tokens.b), whole.length)).toBe(200)
    expect(Object.fromEntries(r.failed)).toEqual({ empty: 'sha256' })
    expect(readFileSync(r.done.get('b')!)).toEqual(whole)
  })

  test('the bytes held count: a waiting file whose original grew fails as it continues, and they are deleted', async () => {
    const { r, proxy, big, bigPath, sessionId, token } = await sendAndBreak()
    writeFileSync(bigPath, Buffer.concat([big, Buffer.from('x')]))
    proxy.restore()
    const t = target('127.0.0.1', proxy.port, r.fingerprint)
    const held = await queryOffset(t, sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error('expected held')
    const before = r.progress.get('big')!.length
    expect((await uploadFrom(t, sessionId, 'big', token, bigPath, held.offset)).kind).toBe('failed')
    expect(r.failed.get('big')).toBe('sha256')
    expect(r.progress.get('big')).toHaveLength(before)
    expect(readdirSync(r.dir)).toEqual([])
    expect(await queryOffset(t, sessionId, 'big', token)).toEqual({ kind: 'status', status: 404 })
  })
})

describe('the resume contract (ADR-0028)', () => {
  test('an offset other than the bytes held → 409 with the bytes held; an upload without one starts from the first byte', async () => {
    const { r, big, sessionId, token } = await sendAndBreak()
    const held = await queryOffset(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error('expected held')
    const wrong = await rawRequest(r.port, 'POST', uploadPath(sessionId, 'big', token), {
      'content-type': 'application/octet-stream',
      'upload-offset': String(held.offset + 1)
    }, Buffer.from('x'))
    expect(wrong.status).toBe(409)
    expect(wrong.headers['upload-offset']).toBe(String(held.offset))

    const whole = await rawRequest(r.port, 'POST', uploadPath(sessionId, 'big', token), { 'content-type': 'application/octet-stream' }, big)
    expect(whole.status).toBe(200)
    expect(sha256(readFileSync(r.done.get('big')!))).toBe(sha256(big))
  })

  test('a peer presenting another certificate is refused for HEAD and the offset POST', async () => {
    const { r, bigPath, sessionId, token } = await sendAndBreak()
    const impostor = target('127.0.0.1', r.port, 'AA:BB')
    expect(await queryOffset(impostor, sessionId, 'big', token)).toMatchObject({ kind: 'unreachable', code: 'ECERT' })
    expect(await uploadFrom(impostor, sessionId, 'big', token, bigPath, 300_000)).toEqual({ kind: 'waiting' })
    expect(r.resumed).toEqual([])
    expect(r.done.has('big')).toBe(false)
  })

  test('a resumeKey of __proto__ resumes like any other', async () => {
    const r = await startReceiver()
    const content = Buffer.from('proto file')
    const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
      info: SENDER,
      files: { f: { id: 'f', fileName: 'f.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: '__proto__' } }
    })
    const body = await res.json()
    expect(body.resume).toEqual({ f: 0 })
    const t = target('127.0.0.1', r.port, r.fingerprint)
    const token = (body.files as Record<string, string>).f
    expect(await queryOffset(t, body.sessionId as string, 'f', token)).toEqual({ kind: 'held', offset: 0 })
    expect(await uploadFrom(t, body.sessionId as string, 'f', token, writeTemp('f.bin', content), 0)).toEqual({ kind: 'done' })
  })
})

describe('a receiver that goes away in the middle of many files (transfer-chat::REQ-018)', () => {
  test.each([
    { which: 'resumes', outcome: 'waiting', plain: false },
    { which: 'does not resume', outcome: 'failed', plain: true }
  ])('one that $which: the files not started end as those whose connection broke, without trying each (AC-05)', async ({ outcome, plain }) => {
    let proxy: Awaited<ReturnType<typeof startProxy>> | null = null
    const r = await startReceiver({
      plain,
      onProgress: (id) => {
        if (id === 'f20') proxy!.cut()
      }
    })
    proxy = await startProxy(r.port)
    const path = writeTemp('f.bin', randomBytes(1000))
    const files = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, path }))
    const ended: string[] = []
    const res = await sendFiles(target('127.0.0.1', proxy.port, r.fingerprint), SENDER, files, undefined, undefined, undefined, (_s, f) =>
      ended.push(f.fileId)
    )
    if (res.kind !== 'stopped') throw new Error(`expected stopped, got ${JSON.stringify(res)}`)
    expect(res.files.map((f) => f.fileId)).toEqual(files.map((f) => f.id))
    expect([...ended].sort()).toEqual(files.map((f) => f.id).sort())
    expect(res.files.some((f) => f.outcome.kind === 'done')).toBe(true)
    // Some after f20 may have overtaken it, not half of all
    expect(new Set(res.files.slice(60).map((f) => f.outcome.kind))).toEqual(new Set([outcome]))
    // The ten on their way break and nine more try, or a few more where an answer still came through in between
    expect(proxy.refused()).toBeLessThan(30)
    // The receiver ends every file as well, and is through with its folder before that is deleted
    // (what PlainSessions leaves out is only in its answer, so its files wait too)
    await r.idle()
    expect(r.done.size + new Set(r.waiting).size).toBe(files.length)
    if (plain) return
    // Back again, every file continues
    proxy.restore()
    for (const { fileId, token } of res.files.filter((f) => f.outcome.kind === 'waiting')) {
      const to = target('127.0.0.1', proxy.port, r.fingerprint)
      const held = await queryOffset(to, res.sessionId, fileId, token)
      if (held.kind !== 'held') throw new Error(`${fileId}: ${JSON.stringify(held)}`)
      expect(await uploadFrom(to, res.sessionId, fileId, token, path, held.offset)).toEqual({ kind: 'done' })
    }
    expect(r.done.size).toBe(files.length)
  }, 15_000)

  test('a file that starts when the receiver already waits is not refused for good: it waits and continues too (AC-06)', async () => {
    let waits = false
    const arriving = new Set<string>()
    const r: Receiver = await startReceiver({
      onProgress: (id) => {
        if (arriving.add(id).size < 10 || waits) return
        waits = true
        // The receiver has heard nothing for its idle timeout; the connection is there again right away
        void r.pass(T_IDLE_MS)
      }
    })
    const big = writeTemp('big.bin', randomBytes(16 * 1024 * 1024))
    const small = writeTemp('small.bin', randomBytes(1000))
    const files = Array.from({ length: 40 }, (_, i) => ({ id: `f${i}`, path: i < 10 ? big : small }))
    const to = target('127.0.0.1', r.port, r.fingerprint)
    const res = await sendFiles(to, SENDER, files)
    if (res.kind !== 'stopped') throw new Error(`expected stopped, got ${JSON.stringify(res)}`)
    expect(res.files.filter((f) => f.outcome.kind !== 'waiting')).toEqual([])
    const { fileId, token } = res.files[10]
    expect(await queryOffset(to, res.sessionId, fileId, token)).toEqual({ kind: 'held', offset: 0 })
    expect(await uploadFrom(to, res.sessionId, fileId, token, small, 0)).toEqual({ kind: 'done' })
  })
})

/**
 * From closing the file on, these hold for a file of any size, and also when its sender has given up waiting for the answer,
 * as Transfer's own does after T_UPLOAD_IDLE_MS. Up to then only for one small enough to come whole while the disk stands
 * still (some 130 KB), and while its connection lasts; another is given up on both sides, as one whose connection breaks.
 */
describe('a file whose last bytes have come, while the receiver puts it in place (transfer-chat section B)', () => {
  /** Small enough to come whole while none of it has been written */
  const content = randomBytes(30_000)
  const octets = { 'content-type': 'application/octet-stream' }

  /** The receiver has accepted the files `ids`, each of `bytes`, and has no byte of them yet */
  async function offer(
    r: Receiver,
    ids: string[],
    { resumes = true, bytes = content } = {}
  ): Promise<{ sessionId: string; tokenOf: (id: string) => string; path: (id: string) => string }> {
    const one = { size: bytes.length, fileType: 'application/octet-stream', sha256: sha256(bytes) }
    const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
      info: SENDER,
      files: Object.fromEntries(ids.map((id) => [id, { ...one, id, fileName: `${id}.bin`, resumeKey: resumes ? `key-${id}` : undefined }]))
    })
    const body = await res.json()
    const sessionId = body.sessionId as string
    const tokenOf = (id: string): string => (body.files as Record<string, string>)[id]
    return { sessionId, tokenOf, path: (id) => uploadPath(sessionId, id, tokenOf(id)) }
  }

  const steps = ['open', 'write', 'close', 'rename']
  test.each(steps.flatMap((at) => [{ at, sender: 'resumes', resumes: true }, { at, sender: 'does not resume', resumes: false }]))(
    'is received however long the disk stands still at $at, when its sender $sender',
    async ({ at, resumes }) => {
      const r = await startReceiver()
      const { path } = await offer(r, ['f'], { resumes })
      disk.at = at
      disk.meanwhile = async () => {
        await r.allCome()
        await r.pass(10 * T_IDLE_MS)
      }
      expect((await rawRequest(r.port, 'POST', path('f'), octets, content)).status).toBe(200)
      expect({ waiting: r.waiting, failed: [...r.failed], done: [...r.done.keys()] }).toEqual({ waiting: [], failed: [], done: ['f'] })
      await r.pass(T_WAIT_MAX_MS)
      expect(readFileSync(r.done.get('f')!)).toEqual(content)
    }
  )

  test.each([
    { at: 'open', sender: 'still waiting for the answer', gone: false },
    { at: 'write', sender: 'still waiting for the answer', gone: false },
    { at: 'close', sender: 'its connection gone', gone: true },
    { at: 'rename', sender: 'its connection gone', gone: true }
  ])('is not begun again when its sender, $sender, asks how much is held, the disk standing still at $at: the answer is 409 until it is received', async ({ at, gone }) => {
    const r = await startReceiver()
    const { sessionId, tokenOf, path } = await offer(r, ['f'])
    const ask = (): ReturnType<typeof queryOffset> => queryOffset(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'f', tokenOf('f'))
    const upload = https.request({ host: '127.0.0.1', port: r.port, path: path('f'), method: 'POST', rejectUnauthorized: false, headers: { ...octets, 'content-length': String(content.length) } })
    upload.on('error', () => {})
    upload.on('response', (res) => res.resume())
    const meanwhile: unknown[] = []
    disk.at = at
    disk.meanwhile = async () => {
      await r.allCome()
      if (gone) await new Promise((over) => upload.once('close', over).destroy())
      meanwhile.push(await ask(), await ask())
    }
    upload.end(content)
    await waitUntil(() => r.done.has('f'))
    expect(meanwhile).toEqual([
      { kind: 'status', status: 409 },
      { kind: 'status', status: 409 }
    ])
    expect(await ask()).toEqual({ kind: 'held', offset: content.length })
    expect(readFileSync(r.done.get('f')!)).toEqual(content)
  })

  test.each(steps)('is cancelled when its sender cancels it, the disk standing still at %s, and the other file goes on', async (at) => {
    const r = await startReceiver()
    const { path } = await offer(r, ['f', 'g'])
    let cancelling: ReturnType<typeof rawRequest> | undefined
    disk.at = at
    disk.meanwhile = async () => {
      await r.allCome()
      cancelling = rawRequest(r.port, 'DELETE', path('f'))
      await r.gaveUp()
    }
    await rawRequest(r.port, 'POST', path('f'), octets, content).catch(() => {})
    expect((await cancelling)?.status).toBe(204)
    expect({ failed: [...r.failed], done: [...r.done.keys()] }).toEqual({ failed: [['f', 'cancelled']], done: [] })
    expect((await rawRequest(r.port, 'POST', path('g'), octets, content)).status).toBe(200)
    expect(readdirSync(r.dir)).toEqual(['g.bin'])
  })

  test('is one only once its request has ended: while the sender keeps that open, the transfer goes idle', async () => {
    const r = await startReceiver()
    const { path } = await offer(r, ['f'])
    const req = https.request({
      host: '127.0.0.1',
      port: r.port,
      path: path('f'),
      method: 'POST',
      rejectUnauthorized: false,
      headers: { ...octets, 'transfer-encoding': 'chunked' }
    })
    req.on('error', () => {})
    cleanups.push(() => void req.destroy())
    req.write(content)
    await waitUntil(() => r.progress.get('f')?.at(-1) === content.length)
    await r.pass(T_IDLE_MS)
    expect(r.waiting).toEqual(['f'])
  })
})

describe('a waiting file that could not be stored (spec transfer-chat, section B, another file taking its name)', () => {
  test.each([
    { sender: 'comes back', comesBack: true },
    { sender: 'does not come back', comesBack: false }
  ])('leaves the file alone that has its name by now, when its sender $sender', async ({ comesBack }) => {
    const r = await startReceiver()
    const [bytes, others] = [randomBytes(1024 * 1024), randomBytes(1000)]
    const offer = async (content: Buffer, resumeKey: string): Promise<{ sessionId: string; token: string; path: string }> => {
      const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
        info: SENDER,
        files: { f: { id: 'f', fileName: 'photo.png', size: content.length, fileType: 'image/png', sha256: sha256(content), resumeKey } }
      })
      const body = await res.json()
      const token = (body.files as Record<string, string>).f
      return { sessionId: body.sessionId as string, token, path: uploadPath(body.sessionId as string, 'f', token) }
    }
    const first = await offer(bytes, 'key-1')
    disk.at = 'open'
    disk.meanwhile = async () => {
      await r.pass(T_IDLE_MS)
      throw new Error('EIO')
    }
    await rawRequest(r.port, 'POST', first.path, {}, bytes).catch(() => {})
    await waitUntil(() => readdirSync(r.dir).length === 0)
    expect(r.waiting).toEqual(['f'])

    const second = await offer(others, 'key-2')
    expect((await rawRequest(r.port, 'POST', second.path, {}, others)).status).toBe(200)
    if (comesBack) {
      const to = target('127.0.0.1', r.port, r.fingerprint)
      expect(await queryOffset(to, first.sessionId, 'f', first.token)).toEqual({ kind: 'held', offset: 0 })
      expect((await rawRequest(r.port, 'POST', first.path, { 'upload-offset': '0' }, bytes)).status).toBe(200)
      expect(readFileSync(join(r.dir, 'photo (1).png'))).toEqual(bytes)
    } else {
      await r.pass(T_WAIT_MAX_MS)
      expect(r.failed.get('f')).toBe('interrupted')
    }
    expect(readFileSync(join(r.dir, 'photo.png'))).toEqual(others)
  })
})

describe('kept bytes that are no longer there as they were received (transfer-chat::REQ-013/AC-03)', () => {
  const others = Buffer.from('a file of somebody else')
  /** What else goes on in the receive folder while `big` waits there */
  const changes: Array<{ change: string; make: (r: Receiver) => void; left?: Buffer }> = [
    { change: 'were deleted', make: (r) => rmSync(r.reserved.get('big')!) },
    { change: 'were cut short', make: (r) => truncateSync(r.reserved.get('big')!, 100_000) },
    { change: 'were added to', make: (r) => appendFileSync(r.reserved.get('big')!, 'x') },
    {
      change: 'were deleted with the empty file beside them, whose name another file has taken',
      make: (r) => {
        rmSync(r.reserved.get('big')!)
        writeFileSync(join(r.dir, 'big.bin'), others)
      },
      left: others
    }
  ]

  test.each(changes)('the file starts from zero when they $change and its sender comes back', async ({ make, left }) => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    make(r)
    const to = target('127.0.0.1', r.port, r.fingerprint)
    expect(await queryOffset(to, sessionId, 'big', token)).toEqual({ kind: 'held', offset: 0 })
    expect(await uploadFrom(to, sessionId, 'big', token, bigPath, 0)).toEqual({ kind: 'done' })
    expect(r.done.get('big')).toBe(join(r.dir, left ? 'big (1).bin' : 'big.bin'))
    expect(readFileSync(r.done.get('big')!).equals(big)).toBe(true)
    if (left) expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(left)
    expect(readdirSync(r.dir)).toHaveLength(left ? 2 : 1)
  })

  test.each(changes)('the file starts from zero when they $change and it is sent again', async ({ make, left }) => {
    const { r, big, bigPath } = await sendAndBreak()
    make(r)
    const files = [{ id: 'again', path: bigPath, resumeKey: 'key-big' }]
    expect(await sendFiles(target('127.0.0.1', r.port, r.fingerprint), SENDER, files)).toMatchObject({ kind: 'done' })
    expect(r.done.get('again')).toBe(join(r.dir, left ? 'big (1).bin' : 'big.bin'))
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
    if (left) expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(left)
    expect(readdirSync(r.dir)).toHaveLength(left ? 2 : 1)
  })

  test('the file that has their name by now is left alone when the sender asks to send again and then does not', async () => {
    const { r, big } = await sendAndBreak()
    rmSync(r.reserved.get('big')!)
    writeFileSync(join(r.dir, 'big.bin'), others)
    const file = { id: 'again', fileName: 'big.bin', size: big.length, fileType: 'application/octet-stream', sha256: sha256(big), resumeKey: 'key-big' }
    const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, { info: SENDER, files: { again: file } })
    expect((await res.json()).resume).toEqual({ again: 0 })
    await r.pass(T_IDLE_MS)
    await r.pass(T_WAIT_MAX_MS)
    expect(r.failed.get('again')).toBe('interrupted')
    expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(others)
  })

  test('the file starts from zero in the receive folder in force when their folder is gone and its sender comes back', async () => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    const elsewhere = mkdtempSync(join(tmpdir(), 'transfer-resume-new-'))
    cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    r.setReceiveDir(elsewhere)
    rmSync(r.dir, { recursive: true })
    const to = target('127.0.0.1', r.port, r.fingerprint)
    expect(await queryOffset(to, sessionId, 'big', token)).toEqual({ kind: 'held', offset: 0 })
    expect(await uploadFrom(to, sessionId, 'big', token, bigPath, 0)).toEqual({ kind: 'done' })
    expect(r.done.get('big')).toBe(join(elsewhere, 'big.bin'))
    expect(readFileSync(r.done.get('big')!).equals(big)).toBe(true)
    expect(r.reserved.get('big')!.startsWith(elsewhere)).toBe(true)
  })

  test('deleted once the sender was told how many there are, they are not gone on from: it is told to ask again', async () => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    const to = target('127.0.0.1', r.port, r.fingerprint)
    const told = await queryOffset(to, sessionId, 'big', token)
    if (told.kind !== 'held') throw new Error(`expected held, got ${told.kind}`)
    expect(told.offset).toBeGreaterThan(0)
    rmSync(r.reserved.get('big')!)
    expect(await uploadFrom(to, sessionId, 'big', token, bigPath, told.offset)).toEqual({ kind: 'waiting' })
    expect(await queryOffset(to, sessionId, 'big', token)).toEqual({ kind: 'held', offset: 0 })
    expect(await uploadFrom(to, sessionId, 'big', token, bigPath, 0)).toEqual({ kind: 'done' })
    expect(readFileSync(r.done.get('big')!).equals(big)).toBe(true)
  })

  test.each([
    { at: 'open', change: 'deleted', make: (part: string) => rmSync(part) },
    { at: 'open', change: 'cut short', make: (part: string) => truncateSync(part, 100_000) },
    { at: 'close', change: 'deleted', make: (part: string) => rmSync(part) },
    { at: 'close', change: 'cut short', make: (part: string) => truncateSync(part, 100_000) }
  ].flatMap((c) => [{ ...c, name: 'free', taken: false }, { ...c, name: "another file's by now", taken: true }]))('$change while the rest arrives, at $at, they fail the file on both sides and nothing of it is left, its name being $name', async ({ at, make, taken }) => {
    const { r, bigPath, sessionId, token } = await sendAndBreak()
    const to = target('127.0.0.1', r.port, r.fingerprint)
    const told = await queryOffset(to, sessionId, 'big', token)
    if (told.kind !== 'held') throw new Error(`expected held, got ${told.kind}`)
    disk.at = at
    disk.meanwhile = async () => {
      make(r.reserved.get('big')!)
      if (taken) writeFileSync(join(r.dir, 'big.bin'), others)
    }
    expect(await uploadFrom(to, sessionId, 'big', token, bigPath, told.offset)).toMatchObject({ kind: 'failed', status: 500 })
    expect({ done: [...r.done], failed: [...r.failed] }).toEqual({ done: [], failed: [['big', 'sha256']] })
    expect(readdirSync(r.dir)).toEqual(taken ? ['big.bin'] : [])
    if (taken) expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(others)
  })

  /** One file of each sender, all called photo.jpg, whose first half has arrived; each sender then went away */
  async function halves(r: Receiver, senders: Array<{ from: typeof SENDER; ids: string[] }>) {
    const files = new Map<string, { content: Buffer; path: string }>()
    for (const { from, ids } of senders) {
      const contents = ids.map(() => randomBytes(200_000))
      const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
        info: from,
        files: Object.fromEntries(
          ids.map((id, i) => [id, { id, fileName: 'photo.jpg', size: 200_000, fileType: 'image/jpeg', sha256: sha256(contents[i]), resumeKey: `key-${id}` }])
        )
      })
      const body = (await res.json()) as { sessionId: string; files: Record<string, string> }
      for (const [i, id] of ids.entries()) {
        const path = uploadPath(body.sessionId, id, body.files[id])
        const { req, result } = streamUpload(r.port, path, 200_000)
        req.write(contents[i].subarray(0, 100_000))
        await waitUntil(() => r.progress.get(id)?.at(-1) === 100_000)
        req.destroy()
        await result
        files.set(id, { content: contents[i], path })
      }
      await r.idle()
    }
    return {
      content: (id: string): Buffer => files.get(id)!.content,
      /** The sender asks how much is held and sends the rest, the last bytes once `meanwhile` is over */
      goOn: async (id: string, meanwhile = async (): Promise<void> => undefined): Promise<void> => {
        const { content, path } = files.get(id)!
        const held = await rawRequest(r.port, 'HEAD', path)
        expect(held.status).toBe(204)
        const offset = Number(held.headers['upload-offset'])
        const { req, result } = streamUpload(r.port, path, content.length - offset, { 'upload-offset': String(offset) })
        req.write(content.subarray(offset, -1000))
        await waitUntil(() => r.progress.get(id)?.at(-1) === content.length - 1000)
        await meanwhile()
        req.end(content.subarray(-1000))
        expect(await result).toBe('status 200')
      },
      cancel: async (id: string): Promise<void> => expect((await rawRequest(r.port, 'DELETE', files.get(id)!.path)).status).toBe(204)
    }
  }
  const empty = (dir: string): void => readdirSync(dir).forEach((n) => rmSync(join(dir, n)))

  test('several files of one name that start from zero at once each arrive under a name of their own', async () => {
    const r = await startReceiver()
    const { content, goOn } = await halves(r, [{ from: SENDER, ids: ['a', 'b'] }])
    empty(r.dir)
    await goOn('b', () => goOn('a'))
    for (const id of ['a', 'b']) expect(readFileSync(r.done.get(id)!).equals(content(id)), id).toBe(true)
    expect(readdirSync(r.dir)).toHaveLength(2)
  })

  test.each([
    { then: 'goes on and arrives', cancelled: false },
    { then: 'is cancelled', cancelled: true }
  ])('a file that starts from zero stays when one of its name from another device, begun meanwhile, $then', async ({ cancelled }) => {
    const r = await startReceiver()
    const first = await halves(r, [{ from: SENDER, ids: ['a'] }])
    empty(r.dir)
    const second = await halves(r, [{ from: selfInfo('Other', 'FP-OTHER'), ids: ['b'] }])
    await first.goOn('a')
    await (cancelled ? second.cancel('b') : second.goOn('b'))
    expect(readFileSync(r.done.get('a')!).equals(first.content('a'))).toBe(true)
    if (!cancelled) expect(readFileSync(r.done.get('b')!).equals(second.content('b'))).toBe(true)
    expect(readdirSync(r.dir)).toHaveLength(cancelled ? 1 : 2)
  })
})

describe('bytes kept across a restart are read again for a resend (transfer-chat::REQ-014/AC-04)', () => {
  /** `big` broke off, and the receiver was closed and opened again; `held` is how much of it is there */
  async function breakAndRestart() {
    const broken = await sendAndBreak()
    broken.r.restart()
    return { ...broken, held: broken.r.progress.get('big')!.at(-1)! }
  }
  const resend = (r: Receiver, path: string, id = 'again') =>
    sendFiles(target('127.0.0.1', r.port, r.fingerprint), SENDER, [{ id, path, resumeKey: 'key-big' }])

  test('however long that takes, the transfer does not go idle and only the rest is sent', async () => {
    const { r, big, bigPath, held } = await breakAndRestart()
    let took = 0
    disk.reading = async () => {
      took += 20_000
      await r.pass(20_000)
    }
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(took).toBeGreaterThan(2 * T_IDLE_MS)
    expect(Math.min(...r.progress.get('again')!)).toBeGreaterThan(held)
    expect(r.waiting).toEqual(['big'])
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
    expect(readdirSync(r.dir)).toEqual(['big.bin'])
  })

  test('where they are is reported before they are read: an app closed meanwhile finds them at its next start (REQ-013/AC-01)', async () => {
    const { r, bigPath } = await breakAndRestart()
    const there = r.reserved.get('big')
    const reported: Array<string | undefined> = []
    disk.reading = async () => reported.push(r.reserved.get('again'))
    await resend(r, bigPath)
    expect(reported[0]).toBe(there)
  })

  test('a sender that gives up waiting for the answer and sends it again later has only the rest to send', async () => {
    const { r, big, bigPath, held } = await breakAndRestart()
    const file = { id: 'given-up', fileName: 'big.bin', size: big.length, fileType: 'application/octet-stream', sha256: sha256(big), resumeKey: 'key-big' }
    const body = JSON.stringify({ info: SENDER, files: { 'given-up': file } })
    const asking = https.request({ host: '127.0.0.1', port: r.port, path: EP.prepareUpload, method: 'POST', rejectUnauthorized: false, headers: { 'content-type': 'application/json' } })
    const gone = new Promise<void>((resolve) => asking.on('close', resolve).on('error', () => {}))
    let chunks = 0
    disk.reading = async () => {
      if (++chunks > 1) return
      asking.destroy()
      await gone
    }
    asking.end(body)
    await waitUntil(() => chunks > 0)
    await gone
    // the bytes read are the waiting transfer's once all of them are
    await waitUntil(() => chunks >= Math.ceil(held / 65_536))
    await r.idle()
    expect(r.waiting).toEqual(['big', 'given-up'])
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(Math.min(...r.progress.get('again')!)).toBeGreaterThan(held)
    expect(readdirSync(r.dir)).toEqual(['big.bin'])
  })

  /** The disk stands still at the first chunk until the transfer waits and `then` is over; gives how many chunks it reads after that */
  function standStill(r: Receiver, then = async (): Promise<unknown> => undefined): () => number {
    let more = 0
    disk.reading = async () => {
      disk.reading = async () => more++
      await r.pass(T_IDLE_MS)
      await then()
    }
    return () => more
  }

  test('a disk that stands still meanwhile lets the transfer wait, and it goes on from them', async () => {
    const { r, big, bigPath, held } = await breakAndRestart()
    standStill(r)
    const res = await resend(r, bigPath)
    if (res.kind !== 'stopped') throw new Error(`expected stopped, got ${res.kind}`)
    expect(r.waiting).toEqual(['big', 'again'])
    const to = target('127.0.0.1', r.port, r.fingerprint)
    expect(await queryOffset(to, res.sessionId, 'again', res.files[0].token)).toEqual({ kind: 'held', offset: held })
    expect(await uploadFrom(to, res.sessionId, 'again', res.files[0].token, bigPath, held)).toEqual({ kind: 'done' })
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
    expect(readdirSync(r.dir)).toEqual(['big.bin'])
  })

  test('a request of several files that waits meanwhile keeps them all', async () => {
    const { r, big, bigPath, held } = await breakAndRestart()
    const other = writeTemp('other.bin', randomBytes(1000))
    standStill(r)
    const files = [{ id: 'again', path: bigPath, resumeKey: 'key-big' }, { id: 'other', path: other, resumeKey: 'key-other' }]
    const res = await sendFiles(target('127.0.0.1', r.port, r.fingerprint), SENDER, files)
    if (res.kind !== 'stopped') throw new Error(`expected stopped, got ${res.kind}`)
    expect(r.waiting).toEqual(['big', 'again', 'other'])
    expect(r.takenOver).toEqual([])
    const to = target('127.0.0.1', r.port, r.fingerprint)
    for (const [id, path, offset] of [['other', other, 0], ['again', bigPath, held]] as const) {
      const token = res.files.find((f) => f.fileId === id)!.token
      expect(await queryOffset(to, res.sessionId, id, token)).toEqual({ kind: 'held', offset })
      expect(await uploadFrom(to, res.sessionId, id, token, path, offset)).toEqual({ kind: 'done' })
    }
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
    expect(readdirSync(r.dir).sort()).toEqual(['big.bin', 'other.bin'])
  })

  test('a file of the same request that is sent again meanwhile stays with its resend', async () => {
    const { r, bigPath } = await breakAndRestart()
    const content = randomBytes(200_000)
    const other = writeTemp('other.bin', content)
    const meta = { id: 'other-2', fileName: 'other.bin', size: content.length, fileType: 'application/octet-stream', sha256: sha256(content), resumeKey: 'key-other' }
    let path = ''
    // The resend brings half of it and breaks off, all while the bytes of the first file are awaited from the disk
    standStill(r, async () => {
      const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, { info: SENDER, files: { 'other-2': meta } })
      const body = (await res.json()) as { sessionId: string; files: Record<string, string> }
      path = uploadPath(body.sessionId, 'other-2', body.files['other-2'])
      const { req, result } = streamUpload(r.port, path, content.length)
      req.write(content.subarray(0, 100_000))
      await waitUntil(() => r.progress.get('other-2')?.at(-1) === 100_000)
      req.destroy()
      await result
      await r.idle()
    })
    const files = [{ id: 'again', path: bigPath, resumeKey: 'key-big' }, { id: 'other', path: other, resumeKey: 'key-other' }]
    await sendFiles(target('127.0.0.1', r.port, r.fingerprint), SENDER, files)
    expect(r.takenOver).toEqual([['other', 'other-2']])
    expect(await rawRequest(r.port, 'HEAD', path)).toMatchObject({ status: 204, headers: { 'upload-offset': '100000' } })
  })

  test('they are read no further and nothing of them is left when the file is cancelled meanwhile', async () => {
    const { r, bigPath } = await breakAndRestart()
    const more = standStill(r, () => r.cancel('again'))
    await resend(r, bigPath)
    expect(r.waiting).toEqual(['big', 'again'])
    expect(more()).toBe(0)
    expect(readdirSync(r.dir)).toEqual([])
  })

  test('they are read no further and nothing of them is left when the file is sent again meanwhile, which starts from zero', async () => {
    const { r, big, bigPath } = await breakAndRestart()
    const more = standStill(r, () => resend(r, bigPath, 'once-more'))
    await resend(r, bigPath)
    expect(more()).toBe(0)
    expect(r.takenOver).toEqual([['again', 'once-more']])
    expect(readFileSync(r.done.get('once-more')!).equals(big)).toBe(true)
    expect(readdirSync(r.dir).map((n) => join(r.dir, n))).toEqual([r.done.get('once-more')])
  })

  test('more of them than the file has are deleted, and a file that has its name by now stays', async () => {
    const { r, big, bigPath } = await breakAndRestart()
    const others = Buffer.from('a file of somebody else')
    writeFileSync(join(r.dir, 'big.bin'), others)
    appendFileSync(r.reserved.get('big')!, big)
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(r.done.get('again')).toBe(join(r.dir, 'big (1).bin'))
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
    expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(others)
    expect(readdirSync(r.dir)).toHaveLength(2)
  })

  test('the file starts from zero, and nothing of them is left, when the disk cannot give them', async () => {
    const { r, big, bigPath } = await breakAndRestart()
    disk.reading = async () => {
      throw new Error('EIO')
    }
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
    expect(readdirSync(r.dir)).toEqual(['big.bin'])
  })

  test('the file starts from zero in the receive folder in force when their folder is gone (REQ-013/AC-03)', async () => {
    const { r, big, bigPath } = await breakAndRestart()
    const elsewhere = mkdtempSync(join(tmpdir(), 'transfer-resume-new-'))
    cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }))
    r.setReceiveDir(elsewhere)
    rmSync(r.dir, { recursive: true })
    expect(await resend(r, bigPath)).toMatchObject({ kind: 'done' })
    expect(r.done.get('again')).toBe(join(elsewhere, 'big.bin'))
    expect(readFileSync(r.done.get('again')!).equals(big)).toBe(true)
  })
})

describe('a waiting file whose name another file has taken (spec transfer-chat, section B)', () => {
  const others = Buffer.from('a file of somebody else')

  test('is completed under the next free name, and the other file is untouched', async () => {
    const { r, big, bigPath, sessionId, token } = await sendAndBreak()
    writeFileSync(join(r.dir, 'big.bin'), others)
    const to = target('127.0.0.1', r.port, r.fingerprint)
    const held = await queryOffset(to, sessionId, 'big', token)
    if (held.kind !== 'held') throw new Error(`expected held, got ${held.kind}`)
    expect(held.offset).toBeGreaterThan(0)
    expect(await uploadFrom(to, sessionId, 'big', token, bigPath, held.offset)).toEqual({ kind: 'done' })
    expect(r.done.get('big')).toBe(join(r.dir, 'big (1).bin'))
    expect(readFileSync(r.done.get('big')!).equals(big)).toBe(true)
    expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(others)
    expect(readdirSync(r.dir)).toHaveLength(2)
  })

  test.each(
    ['its sender cancels it', 'its receiver cancels it', 'its 24 hours are over'].flatMap((end) => [
      { end, bytes: 'there', deleted: false },
      { end, bytes: 'deleted', deleted: true }
    ])
  )('leaves the other file alone when $end, its kept bytes being $bytes', async ({ end, deleted }) => {
    const { r, sessionId, token } = await sendAndBreak()
    if (deleted) rmSync(r.reserved.get('big')!)
    writeFileSync(join(r.dir, 'big.bin'), others)
    if (end === 'its sender cancels it') await cancelUpload(target('127.0.0.1', r.port, r.fingerprint), sessionId, 'big', token)
    else if (end === 'its receiver cancels it') expect(await r.cancel('big')).toBe(true)
    else await r.pass(T_WAIT_MAX_MS)
    expect(readdirSync(r.dir)).toEqual(['big.bin'])
    expect(readFileSync(join(r.dir, 'big.bin'))).toEqual(others)
  })
})

describe('with a peer that does not resume (transfer-chat::REQ-015)', () => {
  test('a plain transfer whose connection breaks fails as interrupted and its temporary file is deleted', async () => {
    const r = await startReceiver()
    const res = await httpsPostJson(`https://127.0.0.1:${r.port}${EP.prepareUpload}`, {
      info: selfInfo('LocalSend', 'FP-LS'),
      files: { p: { id: 'p', fileName: 'p.bin', size: 1_000_000, fileType: 'application/octet-stream' } }
    })
    const body = await res.json()
    expect(body.resume).toBeUndefined()
    const req = https.request({
      host: '127.0.0.1',
      port: r.port,
      path: uploadPath(body.sessionId as string, 'p', (body.files as Record<string, string>).p),
      method: 'POST',
      rejectUnauthorized: false,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1000000' }
    })
    req.on('error', () => {})
    req.write(randomBytes(200_000))
    await waitUntil(() => (r.progress.get('p')?.at(-1) ?? 0) > 0)
    req.destroy()
    await waitUntil(() => r.failed.get('p') === 'interrupted')
    await waitUntil(() => readdirSync(r.dir).length === 0)
  })

  test('a file that fails does not fail or stop the others: each ends by its own outcome (transfer-chat::REQ-018/AC-02)', async () => {
    const r = await startReceiver({ plain: true })
    const keep = randomBytes(2 * 1024 * 1024)
    const goneDir = mkdtempSync(join(tmpdir(), 'transfer-gone-'))
    cleanups.push(() => rmSync(goneDir, { recursive: true, force: true }))
    const gonePath = join(goneDir, 'gone.bin')
    writeFileSync(gonePath, randomBytes(1000))
    const proxy = await startProxy(r.port)
    proxy.slow(10)
    const ended: Array<[string, string]> = []
    const res = await sendFiles(
      target('127.0.0.1', proxy.port, r.fingerprint),
      SENDER,
      [
        { id: 'keep', path: writeTemp('keep.bin', keep) },
        { id: 'gone', path: gonePath }
      ],
      undefined,
      // the original of one file goes after its hash was read, before the files go out (section D, local file)
      () => rmSync(gonePath),
      undefined,
      (_s, f) => ended.push([f.fileId, f.outcome.kind])
    )
    expect(ended).toEqual([
      ['gone', 'failed'],
      ['keep', 'done']
    ])
    expect(res).toMatchObject({ kind: 'stopped', files: [{ fileId: 'keep', outcome: { kind: 'done' } }, { fileId: 'gone', outcome: { kind: 'failed' } }] })
    expect(sha256(readFileSync(r.done.get('keep')!))).toBe(sha256(keep))
  })

  test('a file whose connection is cut fails instead of waiting', async () => {
    const big = randomBytes(8 * 1024 * 1024)
    let proxy: Awaited<ReturnType<typeof startProxy>> | null = null
    let cut = false
    const r = await startReceiver({
      plain: true,
      onProgress: (_id, received) => {
        if (!cut && received >= 300_000) {
          cut = true
          proxy!.cut()
        }
      }
    })
    proxy = await startProxy(r.port)
    const ended: Array<[string, string]> = []
    const res = await sendFiles(
      target('127.0.0.1', proxy.port, r.fingerprint),
      SENDER,
      [{ id: 'big', path: writeTemp('big.bin', big) }],
      undefined,
      undefined,
      undefined,
      (_s, f) => ended.push([f.fileId, f.outcome.kind])
    )
    expect(cut).toBe(true)
    expect(ended).toEqual([['big', 'failed']])
    expect(res).toMatchObject({ kind: 'stopped', files: [{ fileId: 'big', outcome: { kind: 'failed' } }] })
  })
})

describe('each file of a send ends on its own (transfer-chat::REQ-018/AC-01)', () => {
  test('a file that arrived is reported as delivered while another file of the send still goes out', async () => {
    const r = await startReceiver()
    const big = randomBytes(2 * 1024 * 1024)
    const proxy = await startProxy(r.port)
    proxy.slow(10)
    const ended: Array<{ fileId: string; outcome: string; bigArrived: boolean }> = []
    let over = false
    const res = await sendFiles(
      target('127.0.0.1', proxy.port, r.fingerprint),
      SENDER,
      [
        { id: 'big', path: writeTemp('big.bin', big) },
        { id: 'small', path: writeTemp('small.bin', randomBytes(1000)) }
      ],
      undefined,
      undefined,
      undefined,
      (_s, f) => ended.push({ fileId: f.fileId, outcome: f.outcome.kind, bigArrived: r.done.has('big') || over })
    )
    over = true
    expect(ended).toEqual([
      { fileId: 'small', outcome: 'done', bigArrived: false },
      { fileId: 'big', outcome: 'done', bigArrived: true }
    ])
    expect(res.kind).toBe('done')
  })
})

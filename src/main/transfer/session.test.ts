import { test, expect, describe, beforeEach } from 'vitest'
import { SessionManager } from './session'
import type { FileMeta } from '@shared/types'

function meta(id: string, size = 100): FileMeta {
  return { id, fileName: `${id}.bin`, size, fileType: 'application/octet-stream' }
}

function filesOf(...ids: string[]): Record<string, FileMeta> {
  return Object.fromEntries(ids.map((id) => [id, meta(id)]))
}

/** An upload request in flight whose sender still has to send some of it, and one that has come whole */
const coming = (abort: () => void = () => {}) => ({ abort, hasAllCome: () => false })
const allCome = (abort: () => void = () => {}) => ({ abort, hasAllCome: () => true })

describe('SessionManager', () => {
  let clock: number
  let sm: SessionManager
  const now = () => clock

  beforeEach(() => {
    clock = 1000
    sm = new SessionManager({ now, dialogTimeoutMs: 30_000, idleTimeoutMs: 30_000 })
  })

  // ── prepare-upload / 单会话 / 409 ──────────────────────
  test('首个 prepare-upload → ask,并占用会话(pending)', () => {
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    expect(d.kind).toBe('ask')
    expect(sm.current?.phase).toBe('pending')
  })

  test('别的设备在会话占用期间 prepare-upload → 409 busy', () => {
    sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    const d = sm.onPrepareUpload({ remoteIp: '2.2.2.2', fingerprint: 'B', files: filesOf('f2') })
    expect(d.kind).toBe('busy')
  })

  test('同 IP+fingerprint 的重试覆盖旧 PENDING(H3),不返回 409', () => {
    const first = sm.onPrepareUpload({
      remoteIp: '1.1.1.1',
      fingerprint: 'A',
      files: filesOf('f1')
    })
    const retry = sm.onPrepareUpload({
      remoteIp: '1.1.1.1',
      fingerprint: 'A',
      files: filesOf('f1')
    })
    expect(retry.kind).toBe('ask')
    // the retry names the ask it replaced, which the first request, replacing nothing, does not
    expect(first).not.toHaveProperty('replaced')
    expect(retry).toMatchObject({ replaced: first.kind === 'ask' ? first.transferId : 'no first ask' })
    // 新 transferId 覆盖旧的:用旧 transferId 响应应失效
    if (first.kind === 'ask' && retry.kind === 'ask') {
      expect(sm.respond(first.transferId, true).kind).toBe('rejected')
      expect(sm.respond(retry.transferId, true).kind).toBe('accepted')
    }
  })

  test('active 传输中,即便同 IP+fingerprint 也 → 409(不打断)', () => {
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    if (d.kind === 'ask') sm.respond(d.transferId, true)
    expect(sm.current?.phase).toBe('active')
    const again = sm.onPrepareUpload({
      remoteIp: '1.1.1.1',
      fingerprint: 'A',
      files: filesOf('f1')
    })
    expect(again.kind).toBe('busy')
  })

  // ── respond / 接受集合 / 部分接受 ──────────────────────
  test('接受全部 → active,返回每文件 token', () => {
    const d = sm.onPrepareUpload({
      remoteIp: '1.1.1.1',
      fingerprint: 'A',
      files: filesOf('f1', 'f2')
    })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true)
    expect(r.kind).toBe('accepted')
    if (r.kind === 'accepted') {
      expect(Object.keys(r.files).sort()).toEqual(['f1', 'f2'])
      expect(r.sessionId).toBeTruthy()
    }
  })

  test('部分接受 → 只返回接受文件的 token', () => {
    const d = sm.onPrepareUpload({
      remoteIp: '1.1.1.1',
      fingerprint: 'A',
      files: filesOf('f1', 'f2', 'f3')
    })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true, ['f1', 'f3'])
    if (r.kind !== 'accepted') throw new Error('expected accepted')
    expect(Object.keys(r.files).sort()).toEqual(['f1', 'f3'])
  })

  test('a file offered under the id __proto__ gets a token, and that token uploads it', () => {
    const id = '__proto__'
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf(id) })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true)
    if (r.kind !== 'accepted') throw new Error('expected accepted')
    const entries = Object.entries(r.files)
    expect(entries.map(([fileId]) => fileId)).toEqual([id])
    const u = sm.onUpload(r.sessionId, id, entries[0][1], '1.1.1.1')
    expect(u).toMatchObject({ kind: 'accept', alreadyReceived: false })
    if (u.kind === 'accept' && !u.alreadyReceived) expect(u.fileMeta).toEqual({ id, fileName: `${id}.bin`, size: 100, fileType: 'application/octet-stream' })
  })

  test.each(['__proto__', 'constructor', 'toString'])('accepting the id %s that the request did not offer gives no token', (id) => {
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    if (d.kind !== 'ask') throw new Error('expected ask')
    expect(sm.respond(d.transferId, true, [id]).kind).toBe('accepted-empty')
    expect(sm.current).toBeNull()
  })

  test('用户拒绝 → rejected 且清理会话', () => {
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    if (d.kind !== 'ask') throw new Error('expected ask')
    expect(sm.respond(d.transferId, false).kind).toBe('rejected')
    expect(sm.current).toBeNull()
  })

  // 三态 respond(DESIGN §11.2.1)
  test('接受但空集合(文本/选0文件)→ accepted-empty(204),立即清理不进 active', () => {
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    if (d.kind !== 'ask') throw new Error('expected ask')
    expect(sm.respond(d.transferId, true, []).kind).toBe('accepted-empty')
    expect(sm.current).toBeNull() // 不进 active、不占单会话锁
  })

  test('accepted-empty 后单会话锁立即释放(下一个 prepare 不被 409)', () => {
    const d1 = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    if (d1.kind !== 'ask') throw new Error('expected ask')
    sm.respond(d1.transferId, true, []) // 文本 accept
    // 立即来第二个会话,应 ask 而非 busy
    const d2 = sm.onPrepareUpload({ remoteIp: '2.2.2.2', fingerprint: 'B', files: filesOf('f2') })
    expect(d2.kind).toBe('ask')
  })

  test('错误/过期 transferId 响应 → rejected', () => {
    sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    expect(sm.respond('bogus', true).kind).toBe('rejected')
  })

  // ── upload 校验 ────────────────────────────────────────
  function setupActive(ip = '1.1.1.1', ids = ['f1']) {
    const d = sm.onPrepareUpload({ remoteIp: ip, fingerprint: 'A', files: filesOf(...ids) })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true)
    if (r.kind !== 'accepted') throw new Error('expected accepted')
    return r
  }

  test('合法 upload → accept', () => {
    const r = setupActive()
    const u = sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1')
    expect(u.kind).toBe('accept')
  })

  test('token 不匹配 → 403', () => {
    const r = setupActive()
    expect(sm.onUpload(r.sessionId, 'f1', 'wrong', '1.1.1.1')).toEqual({
      kind: 'reject',
      status: 403
    })
  })

  test('IP 绑定:来源 IP 不符 → 403(B3)', () => {
    const r = setupActive('1.1.1.1')
    expect(sm.onUpload(r.sessionId, 'f1', r.files.f1, '9.9.9.9')).toEqual({
      kind: 'reject',
      status: 403
    })
  })

  test('sessionId 不符 → 403', () => {
    const r = setupActive()
    expect(sm.onUpload('other-session', 'f1', r.files.f1, '1.1.1.1').kind).toBe('reject')
  })

  test('未接受的 fileId(部分接受被拒的)→ 403', () => {
    const d = sm.onPrepareUpload({
      remoteIp: '1.1.1.1',
      fingerprint: 'A',
      files: filesOf('f1', 'f2')
    })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true, ['f1'])
    if (r.kind !== 'accepted') throw new Error('expected accepted')
    // f2 未被接受,即便捏造 token 也 403
    expect(sm.onUpload(r.sessionId, 'f2', 'any', '1.1.1.1').kind).toBe('reject')
  })

  test('PENDING 门控:pending 阶段的 upload → 403(H1)', () => {
    const d = sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    if (d.kind !== 'ask') throw new Error('expected ask')
    // 尚未 respond,伪造 upload
    expect(sm.onUpload('guess', 'f1', 'guess', '1.1.1.1').kind).toBe('reject')
  })

  test('重复 upload 已收 fileId → 幂等 accept(alreadyReceived)', () => {
    const r = setupActive()
    sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1')
    sm.markReceived(r.sessionId, 'f1') // 收完即清理(单文件)
    // 会话已清理,重复 upload 落到无会话 → 403(而非崩溃)
    expect(sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1').kind).toBe('reject')
  })

  test('多文件:重复 upload 未收完会话中的已收文件 → alreadyReceived=true', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1')
    sm.markReceived(r.sessionId, 'f1') // f2 未收,会话仍在
    const again = sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1')
    expect(again).toMatchObject({ kind: 'accept', alreadyReceived: true })
  })

  // ── 完成判定(并行 upload)──────────────────────────────
  test('并行多文件:全部 markReceived 才算 done 并清理', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    expect(sm.markReceived(r.sessionId, 'f1').done).toBe(false)
    expect(sm.current?.phase).toBe('active')
    expect(sm.markReceived(r.sessionId, 'f2').done).toBe(true)
    expect(sm.current).toBeNull()
  })

  // ── cancel ────────────────────────────────────────────
  test('发送方 cancel 正确 sessionId → 清理', () => {
    const r = setupActive()
    expect(sm.onCancel(r.sessionId).cancelled).toBe(true)
    expect(sm.current).toBeNull()
  })

  test('cancel 错误 sessionId → 不影响当前会话', () => {
    const r = setupActive()
    expect(sm.onCancel('nope').cancelled).toBe(false)
    expect(sm.current?.sessionId).toBe(r.sessionId)
  })

  // ── 超时 ──────────────────────────────────────────────
  test('弹框超时:pending 超 dialogTimeout → expired dialog 并清理', () => {
    sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    clock += 29_999
    expect(sm.sweep().expired).toBeNull()
    clock += 1
    expect(sm.sweep().expired).toBe('dialog')
    expect(sm.current).toBeNull()
  })

  test('空闲超时:active 无字节超 idleTimeout → expired idle', () => {
    setupActive()
    clock += 30_000
    expect(sm.sweep().expired).toBe('idle')
    expect(sm.current).toBeNull()
  })

  test('upload 有字节会 reset 空闲计时器', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    clock += 20_000
    sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1') // reset
    clock += 20_000 // 距上次活动仅 20s
    expect(sm.sweep().expired).toBeNull()
    clock += 10_000 // 累计 30s 无活动
    expect(sm.sweep().expired).toBe('idle')
  })

  // ── A file that fails to land ends alone (section B, section C) ──────────
  test('a failed file ends alone: the other file goes on, and the transfer ends once it lands', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    expect(sm.onUploadFailed(r.sessionId, 'f1')).toEqual({ failed: true })
    expect(sm.current?.sessionId).toBe(r.sessionId)
    expect(sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 403 })
    expect(sm.onUpload(r.sessionId, 'f2', r.files.f2, '1.1.1.1').kind).toBe('accept')
    expect(sm.markReceived(r.sessionId, 'f2')).toEqual({ done: true, stillActive: true })
    expect(sm.current).toBeNull()
  })

  test('a failure of another transfer, or of a file no longer pending, changes nothing', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    sm.markReceived(r.sessionId, 'f2')
    expect(sm.onUploadFailed('nope', 'f1')).toEqual({ failed: false })
    expect(sm.onUploadFailed(r.sessionId, 'f2')).toEqual({ failed: false })
    expect(sm.current?.sessionId).toBe(r.sessionId)
    expect(sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1').kind).toBe('accept')
  })

  // ── S3:markReceived 反映会话是否仍存活 ──────────────────
  test('markReceived 在会话已被 cancel 后返回 stillActive=false(S3)', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    sm.onCancel(r.sessionId) // 落盘期间对方 cancel
    const m = sm.markReceived(r.sessionId, 'f1')
    expect(m.stillActive).toBe(false)
    expect(m.done).toBe(false)
  })

  test('markReceived 正常情况 stillActive=true', () => {
    const r = setupActive('1.1.1.1', ['f1', 'f2'])
    const m = sm.markReceived(r.sessionId, 'f1')
    expect(m.stillActive).toBe(true)
    expect(m.done).toBe(false)
  })

  test('超时清理后可接受新会话', () => {
    sm.onPrepareUpload({ remoteIp: '1.1.1.1', fingerprint: 'A', files: filesOf('f1') })
    clock += 30_000
    sm.sweep()
    const d = sm.onPrepareUpload({ remoteIp: '2.2.2.2', fingerprint: 'B', files: filesOf('f2') })
    expect(d.kind).toBe('ask')
  })
})

// ── Resuming (transfer-chat::REQ-012, REQ-015, ADR-0028) ─────────────────────
describe('SessionManager — waiting transfers', () => {
  let clock: number
  let sm: SessionManager
  const IDLE = 30_000
  const LIMIT = 100_000

  /** Files as a Transfer sender offers them: each with a resumeKey */
  function resumableFiles(...ids: string[]): Record<string, FileMeta> {
    return Object.fromEntries(ids.map((id) => [id, { ...meta(id), resumeKey: `key-${id}` }]))
  }

  function accept(ip: string, fp: string, files: Record<string, FileMeta>) {
    const d = sm.onPrepareUpload({ remoteIp: ip, fingerprint: fp, files })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true)
    if (r.kind !== 'accepted') throw new Error('expected accepted')
    return r
  }

  beforeEach(() => {
    clock = 1000
    sm = new SessionManager({ now: () => clock, dialogTimeoutMs: IDLE, idleTimeoutMs: IDLE, waitMaxMs: LIMIT })
  })

  test('a receiver that resumes answers 0 held bytes for every accepted file; a plain request gets no resume', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    expect(r.resume).toEqual({ f1: 0, f2: 0 })
    sm.onCancel(r.sessionId)
    expect(accept('1.1.1.1', 'A', filesOf('f3')).resume).toBeUndefined()
  })

  test('a request where one file lacks a resumeKey is plain (transfer-chat::REQ-015)', () => {
    const files = { ...resumableFiles('f1'), ...filesOf('f2') }
    expect(accept('1.1.1.1', 'A', files).resume).toBeUndefined()
  })

  test('a resumable transfer idle past the timeout waits for the files not yet received and frees the receiver (AC-01, AC-04)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    sm.markReceived(r.sessionId, 'f1')
    clock += IDLE
    const res = sm.sweep()
    expect(res.waiting).toEqual({ sessionId: r.sessionId, fileIds: ['f2'], stoppedAt: 1000 + IDLE, partials: [] })
    expect(res.cleared).toBeUndefined()
    expect(sm.current).toBeNull()
    expect(sm.onPrepareUpload({ remoteIp: '2.2.2.2', fingerprint: 'B', files: filesOf('x') }).kind).toBe('ask')
  })

  test('a plain transfer idle past the timeout is cleared and its files reported (transfer-chat::REQ-015)', () => {
    const r = accept('1.1.1.1', 'A', filesOf('f1', 'f2'))
    clock += IDLE
    const res = sm.sweep()
    expect(res.expired).toBe('idle')
    expect(res.cleared).toEqual({ sessionId: r.sessionId, fileIds: ['f1', 'f2'], stoppedAt: 1000 + IDLE, partials: [] })
    expect(res.waiting).toBeUndefined()
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test('the partial bytes held for a file travel with the stopped files', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    const partial = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    sm.holdPartial(r.sessionId, 'f1', partial)
    clock += IDLE
    expect(sm.sweep().waiting?.partials).toEqual([partial])
  })

  test('a waiting file asked about with its token from another address continues there (AC-02, AC-03)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    clock += IDLE
    sm.sweep()
    const q = sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '9.9.9.9')
    expect(q).toEqual({ kind: 'held', resumed: ['f1'] })
    expect(sm.current).toEqual({ phase: 'active', sessionId: r.sessionId })
    expect(sm.onUpload(r.sessionId, 'f1', r.files.f1, '9.9.9.9').kind).toBe('accept')
    expect(sm.onUpload(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 403 })
  })

  test('a file in progress asked about from another address → 403; from its own address → held (AC-03)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '9.9.9.9')).toEqual({ kind: 'reject', status: 403 })
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'held' })
  })

  test('a waiting file asked about with a wrong token → 403; unknown session or file → 404', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    clock += IDLE
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'f1', 'wrong', '1.1.1.1')).toEqual({ kind: 'reject', status: 403 })
    expect(sm.resumeQuery(r.sessionId, 'nope', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
    expect(sm.resumeQuery('nope', 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test('a waiting transfer asked about while another request holds the receiver → 409, and it continues once that one is over (AC-04)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    clock += IDLE
    sm.sweep()
    const other = accept('2.2.2.2', 'B', filesOf('x'))
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 409 })
    sm.markReceived(other.sessionId, 'x')
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'held', resumed: ['f1'] })
  })

  test('a file waits until its limit from when it stopped, then expires with its partial (AC-05)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    const partial = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    sm.holdPartial(r.sessionId, 'f1', partial)
    clock += IDLE
    sm.sweep()
    const stoppedAt = clock
    // reaching it again without bytes flowing does not restart the 24 hours
    sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')
    clock += IDLE
    expect(sm.sweep().waiting?.stoppedAt).toBe(stoppedAt)
    clock = stoppedAt + LIMIT - 1
    expect(sm.sweep().waitExpired).toEqual([])
    clock = stoppedAt + LIMIT
    expect(sm.sweep().waitExpired).toEqual([{ sessionId: r.sessionId, fileIds: ['f1'], stoppedAt, partials: [partial] }])
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test('bytes flowing after it continued count a later stop from then', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    clock += IDLE
    sm.sweep()
    sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')
    clock += 5
    sm.touch(r.sessionId)
    clock += IDLE
    expect(sm.sweep().waiting?.stoppedAt).toBe(clock)
  })

  test('an upload of a file already in flight is refused, and going waiting aborts the uploads in flight', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    const aborted: string[] = []
    const done = sm.registerUpload(r.sessionId, 'f1', coming(() => aborted.push('f1')))
    expect(done).not.toBeNull()
    expect(sm.registerUpload(r.sessionId, 'f1', coming(() => aborted.push('again')))).toBeNull()
    clock += IDLE
    sm.sweep()
    expect(aborted).toEqual(['f1'])
  })

  test('asking about a file whose upload is still in flight aborts that upload and answers 409', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    const aborted: string[] = []
    sm.registerUpload(r.sessionId, 'f1', coming(() => aborted.push('f1')))
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 409 })
    expect(aborted).toEqual(['f1'])
  })

  test.each([
    { sender: 'that resumes', files: () => resumableFiles('f1', 'f2') },
    { sender: 'that does not resume', files: () => filesOf('f1', 'f2') }
  ])('the time a file whose upload has come whole takes to be put in place is not idle, with a sender $sender', ({ files }) => {
    const r = accept('1.1.1.1', 'A', files())
    const over = sm.registerUpload(r.sessionId, 'f1', allCome())
    clock += 3 * IDLE
    expect(sm.sweep()).toEqual({ expired: null, waitExpired: [] })
    // Failed, or done: from here on bytes of the other file are awaited again
    over?.()
    clock += IDLE - 1
    sm.sweep()
    expect(sm.current).toEqual({ phase: 'active', sessionId: r.sessionId })
    clock += 1
    sm.sweep()
    expect(sm.current).toBeNull()
  })

  test('asking about a file whose upload has come whole answers 409 without aborting it, until it is received', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    const aborted: string[] = []
    sm.registerUpload(r.sessionId, 'f1', allCome(() => aborted.push('f1')))
    for (let i = 0; i < 2; i++) {
      expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 409 })
    }
    expect(aborted).toEqual([])
    sm.markReceived(r.sessionId, 'f1')
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'received', size: 100 })
  })

  test('a file its sender cancels while it is put in place is not received, while the other files go on', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    sm.registerUpload(r.sessionId, 'f1', allCome())
    expect(sm.cancelFile(r.sessionId, 'f1', r.files.f1).kind).toBe('cancelled')
    expect(sm.markReceived(r.sessionId, 'f1')).toEqual({ done: false, stillActive: false })
    expect(sm.current).toEqual({ phase: 'active', sessionId: r.sessionId })
  })

  test('a file already received answers that it is held whole', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    sm.markReceived(r.sessionId, 'f1')
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'received', size: 100 })
  })

  test('the sender cancelling a waiting file ends it with its partial; the last one ends the transfer (AC-06)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    const partial = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    sm.holdPartial(r.sessionId, 'f1', partial)
    clock += IDLE
    sm.sweep()
    expect(sm.cancelFile(r.sessionId, 'f1', 'wrong')).toEqual({ kind: 'unknown' })
    expect(sm.cancelFile(r.sessionId, 'f1', r.files.f1)).toEqual({ kind: 'cancelled', partial })
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
    expect(sm.cancelFile(r.sessionId, 'f2', r.files.f2)).toEqual({ kind: 'cancelled', partial: undefined })
    expect(sm.resumeQuery(r.sessionId, 'f2', r.files.f2, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
    clock += LIMIT
    expect(sm.sweep().waitExpired).toEqual([])
  })

  test('the receiver cancelling a waiting file ends it with its partial and answers the sender 410; the other file still waits (AC-06)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    const p1 = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    const p2 = { dir: '/d', finalName: 'f2.bin', finalPath: '/d/f2.bin', partPath: '/d/f2.bin.y.part' }
    sm.holdPartial(r.sessionId, 'f1', p1)
    sm.holdPartial(r.sessionId, 'f2', p2)
    clock += IDLE
    sm.sweep()
    // the transfer stopped at the sweep that found it idle: the cancel names its upload and that stop
    expect(sm.cancelWaiting('f1')).toEqual({ kind: 'cancelled', partial: p1, sessionId: r.sessionId, token: r.files.f1, stoppedAt: clock })
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 410 })
    // a wrong token learns nothing about the file
    expect(sm.resumeQuery(r.sessionId, 'f1', 'wrong', '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
    expect(sm.cancelWaiting('f1')).toEqual({ kind: 'not-waiting' })
    expect(sm.resumeQuery(r.sessionId, 'f2', r.files.f2, '1.1.1.1')).toEqual({ kind: 'held', resumed: ['f2'] })
    expect(sm.partialOf(r.sessionId, 'f2')).toEqual(p2)
  })

  // discovery::REQ-006/AC-07
  test('every file of a request counts as waiting for as long as its transfer waits', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2', 'f3'))
    sm.markReceived(r.sessionId, 'f1')
    expect(sm.waitingFiles).toBe(0)
    clock += IDLE
    sm.sweep()
    expect(sm.waitingFiles).toBe(3)
    sm.cancelFile(r.sessionId, 'f2', r.files.f2)
    expect(sm.waitingFiles).toBe(3)
    sm.cancelFile(r.sessionId, 'f3', r.files.f3)
    // f1 arrived, and its sender may still ask about it (transfer-chat::REQ-012/AC-08)
    expect(sm.waitingFiles).toBe(3)
    clock += LIMIT
    sm.sweep()
    expect(sm.waitingFiles).toBe(0)
  })

  // f2 landed whole, but the sender did not get its answer: it asks about f2 again later and confirms it
  // with an upload from its end. Cancelling the last file still pending must neither lose f2 nor keep the
  // receiver busy (AC-01, AC-04, AC-06).
  function receivedOneOfTwo() {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    sm.markReceived(r.sessionId, 'f2')
    clock += IDLE
    sm.sweep()
    return r
  }

  function expectF2ConfirmedAndReceiverFree(r: { sessionId: string; files: Record<string, string> }) {
    expect(sm.onUpload(r.sessionId, 'f2', r.files.f2, '1.1.1.1')).toMatchObject({ kind: 'accept', alreadyReceived: true })
    expect(sm.current).toBeNull()
    expect(sm.onPrepareUpload({ remoteIp: '2.2.2.2', fingerprint: 'B', files: filesOf('g') }).kind).toBe('ask')
  }

  test.each([
    ['the receiver', (_r: { sessionId: string; files: Record<string, string> }) => sm.cancelWaiting('f1').kind],
    ['the sender', (r: { sessionId: string; files: Record<string, string> }) => sm.cancelFile(r.sessionId, 'f1', r.files.f1).kind]
  ])('%s cancelling the last waiting file leaves a file that arrived whole to confirm, without taking the receiver', (_who, cancel) => {
    const r = receivedOneOfTwo()
    expect(cancel(r)).toBe('cancelled')
    expect(sm.resumeQuery(r.sessionId, 'f2', r.files.f2, '1.1.1.1')).toEqual({ kind: 'received', size: 100, resumed: [] })
    expect(sm.current).toBeNull()
    expectF2ConfirmedAndReceiverFree(r)
  })

  test('the sender cancelling the only file of the current transfer ends it and frees the receiver', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    expect(sm.cancelFile(r.sessionId, 'f1', r.files.f1).kind).toBe('cancelled')
    expect(sm.current).toBeNull()
    clock += LIMIT
    expect(sm.sweep().waitExpired).toEqual([])
  })

  test('the sender cancelling the last pending file after asking about a whole one lets that one be confirmed, without taking the receiver', () => {
    const r = receivedOneOfTwo()
    expect(sm.resumeQuery(r.sessionId, 'f2', r.files.f2, '1.1.1.1')).toEqual({ kind: 'received', size: 100, resumed: ['f1'] })
    expect(sm.cancelFile(r.sessionId, 'f1', r.files.f1).kind).toBe('cancelled')
    expectF2ConfirmedAndReceiverFree(r)
  })

  test('a file of the current transfer cannot be cancelled by the receiver (Out of Scope: cancelling while transferred)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    expect(sm.cancelWaiting('f1')).toEqual({ kind: 'not-waiting' })
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'held' })
  })

  test('a file the receiver cancelled answers 410 until its transfer\'s 24 hours from the stop are over, then 404 (AC-05, AC-06)', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    clock += IDLE
    sm.sweep()
    sm.cancelWaiting('f1')
    sm.cancelWaiting('f2')
    clock += LIMIT - 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 410 })
    clock += 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test('whether a file\'s partial is kept: while its transfer is current or waiting, not once it is gone', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1'))
    const partial = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    sm.holdPartial(r.sessionId, 'f1', partial)
    expect(sm.keeps(r.sessionId, 'f1')).toBe(true)
    clock += IDLE
    sm.sweep()
    expect(sm.keeps(r.sessionId, 'f1')).toBe(true)
    clock += LIMIT
    sm.sweep()
    expect(sm.keeps(r.sessionId, 'f1')).toBe(false)
    const plain = accept('1.1.1.1', 'A', filesOf('p1'))
    sm.holdPartial(plain.sessionId, 'p1', partial)
    expect(sm.keeps(plain.sessionId, 'p1')).toBe(false)
  })

  test('bytes are held for a file of a transfer that is current or went waiting, not for one cancelled or of a transfer that is gone', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('f1', 'f2'))
    const partial = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    sm.cancelFile(r.sessionId, 'f2', r.files.f2)
    expect(sm.holdPartial(r.sessionId, 'f2', partial)).toBe(false)
    clock += IDLE
    sm.sweep()
    expect(sm.holdPartial(r.sessionId, 'f1', partial)).toBe(true)
    clock += LIMIT
    expect(sm.sweep().waitExpired.map((w) => w.partials)).toEqual([[partial]])
    expect(sm.holdPartial(r.sessionId, 'f1', partial)).toBe(false)
  })

  test('the transfer ends when its last pending file fails', () => {
    const r = accept('1.1.1.1', 'A', filesOf('f1', 'f2', 'f3'))
    sm.markReceived(r.sessionId, 'f3')
    sm.onUploadFailed(r.sessionId, 'f1')
    expect(sm.current?.sessionId).toBe(r.sessionId)
    expect(sm.onUploadFailed(r.sessionId, 'f2')).toEqual({ failed: true })
    expect(sm.current).toBeNull()
  })

  // ── A resend takes over a waiting file (transfer-chat::REQ-014/AC-04, AC-05) ──
  function resent(id: string, change: Partial<FileMeta> = {}): FileMeta {
    return { ...meta(id), resumeKey: `key-${id}`, sha256: `sha-${id}`, ...change }
  }

  function waitingTwo() {
    const files = { f1: resent('f1'), f2: resent('f2') }
    const r = accept('1.1.1.1', 'A', files)
    const partial = { dir: '/d', finalName: 'f1.bin', finalPath: '/d/f1.bin', partPath: '/d/f1.bin.x.part' }
    sm.holdPartial(r.sessionId, 'f1', partial)
    clock += IDLE
    sm.sweep()
    return { r, partial }
  }

  test('a resend of a waiting file takes it over with its bytes; the other file of that transfer goes on waiting', () => {
    const { r, partial } = waitingTwo()
    expect(sm.takeOverWaiting('A', resent('f1', { id: 'n1' }))).toEqual({ fileId: 'f1', partial })
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
    clock += LIMIT
    expect(sm.sweep().waitExpired.map((w) => w.fileIds)).toEqual([['f2']])
  })

  test('files that are alike are taken over one after the other, a cancelled one never', () => {
    const alike = { resumeKey: 'same', sha256: 'same', size: 5 }
    accept('1.1.1.1', 'A', { f1: resent('f1', alike), f2: resent('f2', alike), f3: resent('f3', alike) })
    clock += IDLE
    sm.sweep()
    expect(sm.cancelWaiting('f2').kind).toBe('cancelled')
    expect(sm.takeOverWaiting('A', resent('n1', alike))?.fileId).toBe('f1')
    expect(sm.takeOverWaiting('A', resent('n2', alike))?.fileId).toBe('f3')
    expect(sm.takeOverWaiting('A', resent('n3', alike))).toBeNull()
  })

  test('the last waiting file taken over ends its transfer, also when no byte of it was held', () => {
    const r = accept('1.1.1.1', 'A', { f1: resent('f1') })
    clock += IDLE
    sm.sweep()
    expect(sm.takeOverWaiting('A', resent('f1'))).toEqual({ fileId: 'f1', partial: undefined })
    clock += LIMIT
    expect(sm.sweep().waitExpired).toEqual([])
    expect(sm.resumeQuery(r.sessionId, 'f1', r.files.f1, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test.each([
    ['another sender', 'B', {}],
    ['another resumeKey', 'A', { resumeKey: 'other' }],
    ['another size', 'A', { size: 101 }],
    ['another SHA-256', 'A', { sha256: 'other' }]
  ])('a resend from %s takes nothing over: the file starts from zero (REQ-014/AC-04)', (_case, fp, change) => {
    waitingTwo()
    expect(sm.takeOverWaiting(fp, resent('f1', change))).toBeNull()
    clock += LIMIT
    expect(sm.sweep().waitExpired.map((w) => w.fileIds)).toEqual([['f1', 'f2']])
  })
})

// A file that arrived whole stays confirmable after its transfer ends (transfer-chat::REQ-012/AC-08):
// the 200 for it may have been lost, and its sender asks again with HEAD
describe('SessionManager — kept receipts', () => {
  let clock: number
  let sm: SessionManager
  const IDLE = 30_000
  const LIMIT = 100_000

  function resumableFiles(...ids: string[]): Record<string, FileMeta> {
    return Object.fromEntries(ids.map((id) => [id, { ...meta(id, id.length * 111), resumeKey: `key-${id}` }]))
  }

  function accept(ip: string, fp: string, files: Record<string, FileMeta>) {
    const d = sm.onPrepareUpload({ remoteIp: ip, fingerprint: fp, files })
    if (d.kind !== 'ask') throw new Error('expected ask')
    const r = sm.respond(d.transferId, true)
    if (r.kind !== 'accepted') throw new Error('expected accepted')
    return r
  }

  beforeEach(() => {
    clock = 1000
    sm = new SessionManager({ now: () => clock, dialogTimeoutMs: IDLE, idleTimeoutMs: IDLE, waitMaxMs: LIMIT })
  })

  test.each([
    ['the last file arrives', (sessionId: string) => sm.markReceived(sessionId, 'b')],
    ['the last file fails', (sessionId: string) => sm.onUploadFailed(sessionId, 'b')]
  ])('a file that arrived whole is answered as arrived after %s and its transfer ends', (_how, last) => {
    const r = accept('1.1.1.1', 'A', resumableFiles('aaa', 'b'))
    sm.markReceived(r.sessionId, 'aaa')
    last(r.sessionId)
    expect(sm.current).toBeNull()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toMatchObject({ kind: 'received', size: 333 })
  })

  test('it is answered as arrived also while another device holds the receiver, and from another address', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('aaa', 'b'))
    sm.markReceived(r.sessionId, 'aaa')
    sm.markReceived(r.sessionId, 'b')
    accept('2.2.2.2', 'B', resumableFiles('g'))
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '3.3.3.3')).toMatchObject({ kind: 'received', size: 333 })
    expect(sm.onUpload(r.sessionId, 'aaa', r.files.aaa, '3.3.3.3')).toMatchObject({ kind: 'accept', alreadyReceived: true })
    expect(sm.current?.phase).toBe('active')
  })

  test('a wrong token is refused and an unknown file is not found', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('aaa'))
    sm.markReceived(r.sessionId, 'aaa')
    expect(sm.resumeQuery(r.sessionId, 'aaa', 'wrong', '1.1.1.1')).toEqual({ kind: 'reject', status: 403 })
    expect(sm.onUpload(r.sessionId, 'aaa', 'wrong', '1.1.1.1')).toEqual({ kind: 'reject', status: 403 })
    expect(sm.resumeQuery(r.sessionId, 'zzz', r.files.aaa, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test('it is kept until 24 hours from the end are over', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('aaa'))
    clock += 5_000
    sm.markReceived(r.sessionId, 'aaa')
    clock += LIMIT - 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toMatchObject({ kind: 'received' })
    clock += 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
    expect(sm.onUpload(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toEqual({ kind: 'reject', status: 403 })
  })

  test('a transfer that waited, went on and ended counts its 24 hours from the end', () => {
    const r = accept('1.1.1.1', 'A', resumableFiles('aaa', 'b'))
    sm.markReceived(r.sessionId, 'aaa')
    clock += IDLE
    sm.sweep() // waiting from here
    clock += LIMIT / 2
    expect(sm.resumeQuery(r.sessionId, 'b', r.files.b, '1.1.1.1')).toMatchObject({ kind: 'held' })
    sm.markReceived(r.sessionId, 'b') // ends here
    clock += LIMIT - 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toMatchObject({ kind: 'received' })
    clock += 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test.each([
    ['the receiver cancels it', (_r: { sessionId: string; files: Record<string, string> }) => sm.cancelWaiting('b').kind],
    ['its sender cancels it', (r: { sessionId: string; files: Record<string, string> }) => sm.cancelFile(r.sessionId, 'b', r.files.b).kind],
    ['a resend takes it over', () => (sm.takeOverWaiting('A', { ...resumableFiles('b').b, sha256: 'sha-b' }) ? 'cancelled' : 'none')]
  ])('when %s, the last waiting file of a transfer that stopped, its whole file is kept for 24 hours from the stop', (_how, end) => {
    const files = { ...resumableFiles('aaa'), b: { ...resumableFiles('b').b, sha256: 'sha-b' } }
    const r = accept('1.1.1.1', 'A', files)
    sm.markReceived(r.sessionId, 'aaa')
    clock += IDLE
    sm.sweep() // stops here
    const stop = clock
    clock += LIMIT / 2
    expect(end(r)).toBe('cancelled')
    clock = stop + LIMIT - 1
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '2.2.2.2')).toMatchObject({ kind: 'received', size: 333 })
    clock = stop + LIMIT
    sm.sweep()
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '2.2.2.2')).toEqual({ kind: 'reject', status: 404 })
  })

  test('a transfer whose sender does not resume keeps no receipt (transfer-chat::REQ-015)', () => {
    const r = accept('1.1.1.1', 'A', filesOf('aaa'))
    sm.markReceived(r.sessionId, 'aaa')
    expect(sm.resumeQuery(r.sessionId, 'aaa', r.files.aaa, '1.1.1.1')).toEqual({ kind: 'reject', status: 404 })
  })

  test.each([
    ['ended 1 ms short of its 24 hours', 1000 - LIMIT + 1, 'received', []],
    ['ended its 24 hours ago', 1000 - LIMIT, 'gone', [['dropped', 's', 'f']]],
    ['whose transfer had not ended, counted from this start', null, 'received', [['ended', 's', 1000]]]
  ])('a receipt kept from before a start, %s', (_what, endedAt, answer, told) => {
    const events: unknown[] = []
    sm = new SessionManager({
      now: () => clock,
      waitMaxMs: LIMIT,
      receipts: {
        kept: () => events.push('kept'),
        ended: (sessionId, at) => events.push(['ended', sessionId, at]),
        dropped: (sessionId, fileId) => events.push(['dropped', sessionId, fileId])
      }
    })
    sm.rememberReceipt({ sessionId: 's', fileId: 'f', token: 't', size: 42, endedAt })
    expect(events).toEqual(told)
    expect(sm.resumeQuery('s', 'f', 't', '9.9.9.9')).toEqual(
      answer === 'received' ? { kind: 'received', size: 42 } : { kind: 'reject', status: 404 }
    )
  })

  test('a receipt kept from before a start whose transfer had not ended has its 24 hours from this start', () => {
    sm.rememberReceipt({ sessionId: 's', fileId: 'f', token: 't', size: 42, endedAt: null })
    clock += LIMIT - 1
    sm.sweep()
    expect(sm.resumeQuery('s', 'f', 't', '9.9.9.9')).toMatchObject({ kind: 'received' })
    clock += 1
    sm.sweep()
    expect(sm.resumeQuery('s', 'f', 't', '9.9.9.9')).toEqual({ kind: 'reject', status: 404 })
  })

  test('the listener is told what to keep, when it ends and when it goes', () => {
    const events: unknown[] = []
    sm = new SessionManager({
      now: () => clock,
      idleTimeoutMs: IDLE,
      waitMaxMs: LIMIT,
      receipts: {
        kept: (k) => events.push(['kept', k]),
        ended: (sessionId, endedAt) => events.push(['ended', sessionId, endedAt]),
        dropped: (sessionId, fileId) => events.push(['dropped', sessionId, fileId])
      }
    })
    const r = accept('1.1.1.1', 'A', resumableFiles('aaa', 'b'))
    sm.markReceived(r.sessionId, 'aaa')
    clock += 7
    sm.markReceived(r.sessionId, 'b')
    clock += LIMIT
    sm.sweep()
    expect(events).toEqual([
      ['kept', { sessionId: r.sessionId, fileId: 'aaa', token: r.files.aaa, size: 333, endedAt: null }],
      ['kept', { sessionId: r.sessionId, fileId: 'b', token: r.files.b, size: 111, endedAt: null }],
      ['ended', r.sessionId, 1007],
      ['dropped', r.sessionId, 'aaa'],
      ['dropped', r.sessionId, 'b']
    ])
  })
})

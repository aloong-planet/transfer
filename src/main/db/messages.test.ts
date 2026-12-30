import { test, expect, describe, beforeEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { MessageStore } from './messages'
import type { Message } from '@shared/message'

function baseMsg(over: Partial<Message>): Omit<Message, 'createdAt' | 'durationMs'> & { createdAt?: number } {
  // 用 'in' 判断而非 ?? ,否则显式传 null 会被默认值覆盖(content:null → 'hello' 的坑)
  const has = <K extends keyof Message>(k: K): boolean => k in over
  return {
    id: has('id') ? over.id! : 'm1',
    type: has('type') ? over.type! : 'text',
    direction: has('direction') ? over.direction! : 'recv',
    peerFp: has('peerFp') ? over.peerFp! : 'FP',
    peerAlias: has('peerAlias') ? over.peerAlias! : 'Peer',
    content: has('content') ? over.content! : 'hello',
    fileName: has('fileName') ? over.fileName! : null,
    fileSize: has('fileSize') ? over.fileSize! : null,
    filePath: has('filePath') ? over.filePath! : null,
    status: has('status') ? over.status! : 'done',
    errorReason: has('errorReason') ? over.errorReason! : null,
    transferId: has('transferId') ? over.transferId! : null,
    createdAt: over.createdAt
  }
}

describe('MessageStore', () => {
  let clock: number
  let store: MessageStore

  beforeEach(() => {
    clock = 1000
    store = new MessageStore(':memory:', () => clock)
  })

  test('insert + get', () => {
    store.insert(baseMsg({ id: 'm1', content: 'hi' }))
    const got = store.get('m1')
    expect(got?.content).toBe('hi')
    expect(got?.createdAt).toBe(1000)
  })

  test('insert 用注入时钟填 createdAt', () => {
    clock = 5555
    const m = store.insert(baseMsg({ id: 'm2' }))
    expect(m.createdAt).toBe(5555)
  })

  test('updateStatus 改状态 + error_reason', () => {
    store.insert(baseMsg({ id: 'm1', status: 'pending' }))
    const updated = store.updateStatus('m1', 'failed', { errorReason: 'enospc' })
    expect(updated?.status).toBe('failed')
    expect(updated?.errorReason).toBe('enospc')
    expect(store.get('m1')?.status).toBe('failed')
  })

  test('updateStatus 填 filePath', () => {
    store.insert(baseMsg({ id: 'm1', type: 'file', status: 'accepted' }))
    store.updateStatus('m1', 'done', { filePath: '/downloads/a.png' })
    expect(store.get('m1')?.filePath).toBe('/downloads/a.png')
  })

  test('updateStatus 不存在的 id → null', () => {
    expect(store.updateStatus('nope', 'done')).toBeNull()
  })

  test('updateStatusByTransferId 批量更新', () => {
    store.insert(baseMsg({ id: 'm1', transferId: 'T1', status: 'pending' }))
    store.insert(baseMsg({ id: 'm2', transferId: 'T1', status: 'pending' }))
    store.insert(baseMsg({ id: 'm3', transferId: 'T2', status: 'pending' }))
    const affected = store.updateStatusByTransferId('T1', 'rejected')
    expect(affected.sort()).toEqual(['m1', 'm2'])
    expect(store.get('m1')?.status).toBe('rejected')
    expect(store.get('m3')?.status).toBe('pending') // 未受影响
  })

  test('expireAllPending 把 pending 标 expired', () => {
    store.insert(baseMsg({ id: 'm1', status: 'pending' }))
    store.insert(baseMsg({ id: 'm2', status: 'done' }))
    store.insert(baseMsg({ id: 'm3', status: 'pending' }))
    expect(store.expireAllPending()).toBe(2)
    expect(store.get('m1')?.status).toBe('expired')
    expect(store.get('m2')?.status).toBe('done') // done 不变
    expect(store.get('m3')?.status).toBe('expired')
  })

  // transfer-chat::REQ-012/AC-07: at start, the files that were waiting or being transferred when the
  // app closed show as interrupted; a request still being asked about expires as before.
  test('interruptUnfinished: waiting and accepted files fail as interrupted, nothing else changes', () => {
    store.insert(baseMsg({ id: 'w', type: 'file', direction: 'sent', status: 'waiting' }))
    store.insert(baseMsg({ id: 'ws', type: 'file', direction: 'recv', status: 'waiting' }))
    store.insert(baseMsg({ id: 'a', type: 'file', direction: 'sent', status: 'accepted' }))
    store.insert(baseMsg({ id: 'ar', type: 'file', direction: 'recv', status: 'accepted' }))
    store.insert(baseMsg({ id: 'p', type: 'file', direction: 'sent', status: 'pending' }))
    store.insert(baseMsg({ id: 'd', type: 'file', direction: 'recv', status: 'done' }))
    expect(store.interruptUnfinished()).toBe(4)
    for (const id of ['w', 'ws', 'a', 'ar']) {
      expect(store.get(id), id).toMatchObject({ status: 'failed', errorReason: 'interrupted' })
    }
    expect(store.get('p')?.status).toBe('pending')
    expect(store.get('d')?.status).toBe('done')
  })

  // app-update::REQ-002/AC-01: what makes an install ask first
  test.each([
    ['a sent file being prepared, or awaiting acceptance', { type: 'file', direction: 'sent', status: 'pending' }, true],
    ['a received file awaiting acceptance', { type: 'file', direction: 'recv', status: 'pending' }, true],
    ['a sent file being transferred', { type: 'file', direction: 'sent', status: 'accepted' }, true],
    ['a received file being transferred', { type: 'file', direction: 'recv', status: 'accepted' }, true],
    ['a file waiting for its connection', { type: 'file', direction: 'recv', status: 'waiting' }, true],
    ['a file that arrived', { type: 'file', direction: 'recv', status: 'done' }, false],
    ['a file that failed', { type: 'file', direction: 'sent', status: 'failed' }, false],
    ['a file that was declined', { type: 'file', direction: 'sent', status: 'rejected' }, false],
    ['a file whose request expired', { type: 'file', direction: 'recv', status: 'expired' }, false],
    ['a text on its way', { type: 'text', direction: 'sent', status: 'pending' }, false],
    ['a file with a status another version wrote', { type: 'file', direction: 'sent', status: 'later' as Message['status'] }, false]
  ] as const)('hasUnfinishedFile: %s', (_what, over, expected) => {
    // Beside finished ones, so that one unfinished file among many is what counts
    store.insert(baseMsg({ id: 'd', type: 'file', direction: 'sent', status: 'done' }))
    store.insert(baseMsg({ id: 'x', ...over }))
    store.insert(baseMsg({ id: 'f', type: 'file', direction: 'recv', status: 'failed' }))
    expect(store.hasUnfinishedFile()).toBe(expected)
  })

  test('hasUnfinishedFile: none in an empty store', () => {
    expect(store.hasUnfinishedFile()).toBe(false)
  })

  describe('list 分页', () => {
    beforeEach(() => {
      // 插入 5 条,created_at 100..500
      for (let i = 1; i <= 5; i++) {
        clock = i * 100
        store.insert(baseMsg({ id: `m${i}` }))
      }
    })

    test('默认按 created_at 升序', () => {
      const all = store.list()
      expect(all.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    })

    test('limit 取最新 N 条(升序返回)', () => {
      const last2 = store.list({ limit: 2 })
      expect(last2.map((m) => m.id)).toEqual(['m4', 'm5'])
    })

    test('before 游标分页(取更早的)', () => {
      // before=300 → created_at<300 的最近 limit 条 = m1,m2
      const older = store.list({ before: 300, limit: 10 })
      expect(older.map((m) => m.id)).toEqual(['m1', 'm2'])
    })

    test('limit 超上限被钳到 200(LIST_MAX_LIMIT),返回最新 200 条', () => {
      // beforeEach 已插 m1..m5;再插到共 206 条,超过钳制上限才能证明钳制真的发生
      for (let i = 6; i <= 206; i++) {
        clock = i * 100
        store.insert(baseMsg({ id: `m${i}` }))
      }
      const r = store.list({ limit: 99999 })
      expect(r.length).toBe(200) // 独立字面量:钳制上限的契约值
      expect(r[0].id).toBe('m7') // 取最新 200 条(m7..m206),升序返回
      expect(r[r.length - 1].id).toBe('m206')
    })

    // The files of one request are stored within a millisecond or two
    test('messages of the same time come in the order they were stored in', () => {
      clock = 600
      for (let i = 6; i <= 9; i++) store.insert(baseMsg({ id: `m${i}`, type: 'file', direction: 'recv', status: 'done' }))
      expect(store.list().map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'])
      expect(store.list({ limit: 3 }).map((m) => m.id)).toEqual(['m7', 'm8', 'm9'])
      expect(store.list({ limit: 3, before: 601 }).map((m) => m.id)).toEqual(['m7', 'm8', 'm9'])
      expect(store.listReceivedFiles({ limit: 3 }).map((m) => m.id)).toEqual(['m9', 'm8', 'm7'])
      expect(store.listReceivedFiles({ limit: 3, before: 601 }).map((m) => m.id)).toEqual(['m9', 'm8', 'm7'])
    })
  })

  test('file 消息完整字段往返', () => {
    store.insert(
      baseMsg({
        id: 'f1',
        type: 'file',
        direction: 'sent',
        content: null,
        fileName: 'photo.png',
        fileSize: 2048,
        status: 'sent'
      })
    )
    const got = store.get('f1')!
    expect(got.type).toBe('file')
    expect(got.fileName).toBe('photo.png')
    expect(got.fileSize).toBe(2048)
    expect(got.content).toBeNull()
  })

  describe('listReceivedFiles(下载列表,§12.5)', () => {
    beforeEach(() => {
      // 只 recv+file+done 才该出现;造各种干扰项
      clock = 100
      store.insert(baseMsg({ id: 'r1', type: 'file', direction: 'recv', status: 'done', fileName: 'a.png' }))
      clock = 200
      store.insert(baseMsg({ id: 'r2', type: 'file', direction: 'recv', status: 'done', fileName: 'b.png' }))
      // 干扰:sent 文件、recv 文本、recv 文件但未 done
      store.insert(baseMsg({ id: 's1', type: 'file', direction: 'sent', status: 'done' }))
      store.insert(baseMsg({ id: 't1', type: 'text', direction: 'recv', status: 'done' }))
      store.insert(baseMsg({ id: 'p1', type: 'file', direction: 'recv', status: 'accepted' }))
      store.insert(baseMsg({ id: 'f1', type: 'file', direction: 'recv', status: 'failed' }))
    })

    test('只返回 recv+file+done,按接收时间降序(最新在前)', () => {
      const got = store.listReceivedFiles()
      expect(got.map((m) => m.id)).toEqual(['r2', 'r1']) // 降序
    })

    test('limit 生效', () => {
      expect(store.listReceivedFiles({ limit: 1 }).map((m) => m.id)).toEqual(['r2'])
    })

    test('before 游标取更早的', () => {
      expect(store.listReceivedFiles({ before: 200 }).map((m) => m.id)).toEqual(['r1'])
    })
  })
})

// A kept cancel is read as it was stored until it is dropped; a direction this version does not know,
// as another version may have written it, counts as none (transfer-chat data table, kept_cancels)
describe('kept cancels', () => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cancels-'))
    return () => rmSync(dir, { recursive: true, force: true })
  })

  test('a cancel is kept per upload until it is dropped, apart from the messages', () => {
    const store = new MessageStore(':memory:', () => 1000)
    const a = { direction: 'sent' as const, peerFp: 'FP', stoppedAt: 5, upload: { sessionId: 'S', fileId: 'F1', token: 'T' } }
    const b = { direction: 'recv' as const, peerFp: 'FQ', stoppedAt: 6, upload: { sessionId: 'S', fileId: 'F2', token: 'U' } }
    store.keepCancel(a)
    store.keepCancel(b)
    store.dropCancel(a.upload)
    expect(store.listCancels()).toEqual([b])
    store.close()
  })

  test.each([
    ['sent', 1],
    ['recv', 1],
    ['other', 0]
  ])('a kept cancel stored with direction %s is read %i time(s)', (direction, n) => {
    const path = join(dir, 'messages.db')
    new MessageStore(path, () => 1000).close()
    const raw = new DatabaseSync(path)
    raw
      .prepare('INSERT INTO kept_cancels (session_id, file_id, token, direction, peer_fp, stopped_at) VALUES (?,?,?,?,?,?)')
      .run('S', 'F', 'T', direction, 'FP', 5)
    raw.close()
    const store = new MessageStore(path, () => 1000)
    expect(store.listCancels()).toHaveLength(n)
    store.close()
  })
})

describe('kept receipts (transfer-chat::REQ-012/AC-08)', () => {
  test('a receipt is kept, ended with its transfer, and dropped alone', () => {
    const store = new MessageStore(':memory:', () => 1000)
    store.keepReceipt({ sessionId: 'S', fileId: 'F1', token: 'T', size: 10, endedAt: null })
    store.keepReceipt({ sessionId: 'S', fileId: 'F2', token: 'U', size: 20, endedAt: null })
    store.keepReceipt({ sessionId: 'R', fileId: 'F1', token: 'V', size: 30, endedAt: null })
    store.endReceipts('S', 77)
    store.dropReceipt('S', 'F1')
    expect(store.listReceipts()).toEqual([
      { sessionId: 'S', fileId: 'F2', token: 'U', size: 20, endedAt: 77 },
      { sessionId: 'R', fileId: 'F1', token: 'V', size: 30, endedAt: null }
    ])
    store.endReceipts('S', null)
    expect(store.listReceipts()[0]?.endedAt).toBeNull()
    store.close()
  })
})

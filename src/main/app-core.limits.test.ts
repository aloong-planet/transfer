// What devices on the network can make the app do before anyone is asked (discovery::REQ-006). As in the alias suite, no
// network is started: the cases hand over what discovery would.
import { test, expect, describe, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppCore } from './app-core'
import { MessageStore } from './db/messages'
import { SettingsStore } from './settings'
import type { DeviceInfo, RemoteDevice } from '@shared/types'

/** What discovery calls with a device it heard, private to AppCore */
interface Discovered {
  handleDevice: (info: DeviceInfo, address: string) => void
  respondViaRegister: (info: DeviceInfo, address: string) => void
}

describe('AppCore, flooded', () => {
  let dir: string
  let core: AppCore
  let heard: Discovered
  let pushes: RemoteDevice[][]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'limits-'))
    pushes = []
    core = new AppCore({
      identity: { alias: 'me', fingerprint: 'self-fp', cert: 'c', privateKey: 'k' },
      platform: 'darwin',
      receiveDir: () => dir,
      store: new MessageStore(':memory:'),
      settings: new SettingsStore(dir),
      writeTextFile: () => Promise.reject(new Error('unused in this suite')),
      events: { onDevicesUpdated: (d) => pushes.push(d), onMessageUpserted: () => {} }
    })
    heard = core as unknown as Discovered
  })

  afterEach(async () => {
    vi.useRealTimers()
    await core.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  const device = (i: number, port = 53317): DeviceInfo => ({ alias: `d${i}`, version: '2.0', fingerprint: `fp-${i}`, port, protocol: 'https' })

  // discovery::REQ-006/AC-03
  test('the window gets the device list at most ten times a second, and the last change with the next one', () => {
    vi.useFakeTimers()
    for (let i = 0; i < 300; i++) heard.handleDevice(device(i), '192.168.1.5')
    // The first is not kept waiting
    expect(pushes.map((list) => list.length)).toEqual([1])
    vi.advanceTimersByTime(100)
    expect(pushes.map((list) => list.length)).toEqual([1, 300])
    vi.advanceTimersByTime(60_000)
    expect(pushes).toHaveLength(2)
    for (let i = 0; i < 1000; i++) {
      heard.handleDevice(device(i % 300, i), '192.168.1.5')
      vi.advanceTimersByTime(1)
    }
    expect(pushes.length - 2).toBeLessThanOrEqual(11)
    // The user's own change does not wait
    const before = pushes.length
    core.setRemoteAlias('fp-0', 'Study')
    expect(pushes).toHaveLength(before + 1)
    expect(pushes[before][0].info.alias).toBe('Study')
  })

  test('a push that is due when the app stops does not come', async () => {
    vi.useFakeTimers()
    for (let i = 0; i < 20; i++) heard.handleDevice(device(i), '192.168.1.5')
    await core.stop()
    vi.advanceTimersByTime(5000)
    expect(pushes).toHaveLength(1)
  })

  // discovery::REQ-006/AC-04
  test('announcements are answered 128 at a time, whether or not the devices take the answer', async () => {
    const open = new Set<Socket>()
    let most = 0
    const silent: Server = createServer((socket) => {
      open.add(socket.on('error', () => {}).on('close', () => open.delete(socket)).resume())
      most = Math.max(most, open.size)
    })
    const port = await new Promise<number>((resolve) => silent.listen(0, '127.0.0.1', () => resolve((silent.address() as AddressInfo).port)))
    try {
      for (let i = 0; i < 400; i++) heard.respondViaRegister(device(i, port), '127.0.0.1')
      await vi.waitUntil(() => open.size >= 128, { timeout: 5000 })
      // They are given up after two seconds, and then others are answered
      await vi.waitUntil(() => open.size === 0, { timeout: 10_000 })
      expect(most).toBe(128)
      heard.respondViaRegister(device(1, port), '127.0.0.1')
      await vi.waitUntil(() => open.size === 1, { timeout: 5000 })
    } finally {
      for (const socket of open) socket.destroy()
      silent.close()
    }
  }, 30_000)
})

import { test, expect, describe, afterEach } from 'vitest'
import { MulticastDiscovery } from './multicast'
import type { Announcement } from '@shared/types'

// 集成测:两个真实 socket 在非默认端口互相发现。
// 用非 53317 端口,避免与系统上真实 LocalSend / 其他实例冲突。
// Below 32768, so that no outgoing socket is handed it (docs/postmortems/test-timing-under-load.md)
const TEST_PORT = 25317
const TEST_ADDR = '224.0.0.167'

function announcementFactory(alias: string, fingerprint: string) {
  return (announce: boolean): Announcement => ({
    alias,
    version: '2.0',
    deviceModel: 'macOS',
    deviceType: 'desktop',
    fingerprint,
    port: TEST_PORT,
    protocol: 'http',
    download: false,
    announce
  })
}

// Bounds a hang, not a speed: under heavy machine load the first datagram on a freshly created socket was measured
// arriving up to ~3 s late (nothing lost), so a few seconds is not enough. Tests that wait carry a 30 s timeout.
function waitFor<T>(fn: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      const v = fn()
      if (v !== undefined) return resolve(v)
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'))
      setTimeout(tick, 30)
    }
    tick()
  })
}

describe('MulticastDiscovery(集成)', () => {
  const running: MulticastDiscovery[] = []
  afterEach(() => {
    for (const m of running) m.stop()
    running.length = 0
  })

  test('两个实例互相发现,且不发现自己', async () => {
    const seenByA: string[] = []
    const seenByB: string[] = []

    const a = new MulticastDiscovery({
      selfFingerprint: 'FP_A',
      buildAnnouncement: announcementFactory('Device-A', 'FP_A'),
      onDevice: (info) => seenByA.push(info.fingerprint),
      port: TEST_PORT,
      multicastAddr: TEST_ADDR,
      interfaceAddr: '' // 测试强制 OS 默认接口,隔离本机代理网卡
    })
    const b = new MulticastDiscovery({
      selfFingerprint: 'FP_B',
      buildAnnouncement: announcementFactory('Device-B', 'FP_B'),
      onDevice: (info) => seenByB.push(info.fingerprint),
      port: TEST_PORT,
      multicastAddr: TEST_ADDR,
      interfaceAddr: '' // 测试强制 OS 默认接口,隔离本机代理网卡
    })
    running.push(a, b)

    await a.start() // a announce(true) 一次(此时 b 未起,b 收不到)
    await b.start() // b announce(true) → a 收到 → seenByA 得 FP_B
    // 双向发现靠**双方各自的主动 announce**(真实运行时每 5s 心跳),不靠回应:
    // 回应已改为 HTTP register(纯多播单测里不起 HTTP,故这里模拟 a 的下一次心跳)。
    a.announce(true) // a 再广播一次 → b 收到 → seenByB 得 FP_A

    // A 应发现 B,B 应发现 A
    await waitFor(() => (seenByA.includes('FP_B') ? true : undefined))
    await waitFor(() => (seenByB.includes('FP_A') ? true : undefined))

    // 防自发现:A 不应发现 FP_A,B 不应发现 FP_B(尽管 loopback 默认开)
    expect(seenByA).not.toContain('FP_A')
    expect(seenByB).not.toContain('FP_B')
  }, 30_000)

  test('收到 announce=true 触发 onRespond(用于 HTTP 定向回应);announce=false 不触发', async () => {
    const responded: { fp: string; addr: string }[] = []
    const seen: string[] = []
    const a = new MulticastDiscovery({
      selfFingerprint: 'FP_A',
      buildAnnouncement: announcementFactory('Device-A', 'FP_A'),
      onDevice: (info) => seen.push(info.fingerprint),
      onRespond: (info, address) => responded.push({ fp: info.fingerprint, addr: address }),
      port: TEST_PORT,
      multicastAddr: TEST_ADDR,
      interfaceAddr: ''
    })
    running.push(a)
    await a.start()

    const { createSocket } = await import('node:dgram')
    const s = createSocket({ type: 'udp4', reuseAddr: true })
    await new Promise<void>((r) => s.bind(() => r()))
    // 别人的主动广播(announce=true)→ 应触发 onRespond
    s.send(
      Buffer.from(JSON.stringify(announcementFactory('Peer', 'FP_PEER')(true))),
      TEST_PORT,
      TEST_ADDR
    )
    await waitFor(() => (responded.some((r) => r.fp === 'FP_PEER') ? true : undefined))

    // 别人的回应(announce=false)→ 不应触发 onRespond(否则无限对回)
    s.send(
      Buffer.from(JSON.stringify(announcementFactory('PeerReply', 'FP_REPLY')(false))),
      TEST_PORT,
      TEST_ADDR
    )
    // Wait until the reply has been handled (onDevice runs before the onRespond decision), so the check below
    // looks at a handled datagram rather than one that has not arrived yet
    await waitFor(() => (seen.includes('FP_REPLY') ? true : undefined))
    s.close()

    expect(responded.some((r) => r.fp === 'FP_PEER')).toBe(true)
    expect(responded.some((r) => r.fp === 'FP_REPLY')).toBe(false)
  }, 30_000)

  // 广播兜底:announce 时应对真实网卡的子网广播地址也发一份。
  // 用一个 bind 到测试端口的接收 socket 监听广播;discovery 不传 interfaceAddr(算真实广播目标)。
  // 无真实 LAN 网卡的环境(如某些 CI)自动跳过。
  test('announce 会对子网广播地址发包(广播兜底)', async (ctx) => {
    const { networkInterfaces } = await import('node:os')
    const { pickBroadcastTargets } = await import('./pick-interface')
    const targets = pickBroadcastTargets(networkInterfaces())
    // Reported as skipped, not passed: a bare return would show this test green without having sent anything
    if (targets.length === 0) return ctx.skip()

    const { createSocket } = await import('node:dgram')
    const rx = createSocket({ type: 'udp4', reuseAddr: true })
    const gotBroadcast: string[] = []
    rx.on('message', (buf) => {
      try {
        const m = JSON.parse(buf.toString())
        if (m.fingerprint === 'FP_BC') gotBroadcast.push(m.fingerprint)
      } catch {
        /* ignore */
      }
    })
    await new Promise<void>((r) => rx.bind(TEST_PORT, () => r()))

    const d = new MulticastDiscovery({
      selfFingerprint: 'FP_BC',
      buildAnnouncement: announcementFactory('BC', 'FP_BC'),
      onDevice: () => {},
      port: TEST_PORT,
      multicastAddr: TEST_ADDR
      // 不传 interfaceAddr → 算真实广播目标
    })
    running.push(d)
    await d.start() // start 内 announce(true) 会发多播 + 子网广播

    await waitFor(() => (gotBroadcast.length > 0 ? true : undefined)).finally(() => rx.close())
    expect(gotBroadcast.length).toBeGreaterThan(0)
  }, 30_000)

  // 防自发现强证:loopback 默认开,本实例发出的 announce 自己会收到;
  // 若 fingerprint 过滤失效,onDevice 会被自己的广播触发。用"另一个 socket 冒充
  // 相同 fingerprint 发包"来确认:相同 fingerprint 的报文一定被丢弃(而非碰巧没收到)。
  test('相同 fingerprint 的报文被丢弃(防自发现真生效)', async () => {
    const seen: string[] = []
    const a = new MulticastDiscovery({
      selfFingerprint: 'FP_SELF',
      buildAnnouncement: announcementFactory('Me', 'FP_SELF'),
      onDevice: (info) => seen.push(info.fingerprint),
      port: TEST_PORT,
      multicastAddr: TEST_ADDR,
      interfaceAddr: '' // 测试强制 OS 默认接口,隔离本机代理网卡
    })
    running.push(a)
    await a.start() // a 自己 announce(true),loopback 会让 a 收到自己的包

    // 再用独立 socket 主动发一个 fingerprint=FP_SELF 的报文(冒充"自己")
    const { createSocket } = await import('node:dgram')
    const s = createSocket({ type: 'udp4', reuseAddr: true })
    await new Promise<void>((r) => s.bind(() => r()))
    s.send(
      Buffer.from(JSON.stringify(announcementFactory('Impostor', 'FP_SELF')(true))),
      TEST_PORT,
      TEST_ADDR
    )
    // 同时发一个不同 fingerprint 的,作为"过滤器确实在工作、不是全丢"的对照
    s.send(
      Buffer.from(JSON.stringify(announcementFactory('Other', 'FP_OTHER')(true))),
      TEST_PORT,
      TEST_ADDR
    )
    await waitFor(() => (seen.includes('FP_OTHER') ? true : undefined))
    s.close()

    // FP_OTHER 收到了(证明 socket 在正常收包);FP_SELF 一个都不能有(被过滤)
    expect(seen).toContain('FP_OTHER')
    expect(seen).not.toContain('FP_SELF')
  }, 30_000)

  test('非法报文不会导致 onDevice 触发或崩溃', async () => {
    const seen: string[] = []
    const a = new MulticastDiscovery({
      selfFingerprint: 'FP_A',
      buildAnnouncement: announcementFactory('Device-A', 'FP_A'),
      onDevice: (info) => seen.push(info.fingerprint),
      port: TEST_PORT,
      multicastAddr: TEST_ADDR,
      interfaceAddr: '' // 测试强制 OS 默认接口,隔离本机代理网卡
    })
    running.push(a)
    await a.start()

    // 手动发一段非 JSON 和一段缺字段的 JSON 到多播组
    const { createSocket } = await import('node:dgram')
    const s = createSocket({ type: 'udp4', reuseAddr: true })
    await new Promise<void>((r) => s.bind(() => r()))
    s.send(Buffer.from('not json'), TEST_PORT, TEST_ADDR)
    s.send(Buffer.from(JSON.stringify({ hello: 'world' })), TEST_PORT, TEST_ADDR)
    // A valid datagram sent after them from the same socket: once it has been handled, the two before it have had
    // their chance, so an empty result means they were dropped rather than not yet delivered
    s.send(Buffer.from(JSON.stringify(announcementFactory('Witness', 'FP_WITNESS')(false))), TEST_PORT, TEST_ADDR)
    await waitFor(() => (seen.includes('FP_WITNESS') ? true : undefined))
    s.close()

    expect(seen).toEqual(['FP_WITNESS'])
  }, 30_000)

  // discovery::REQ-001/AC-03, discovery::REQ-004/AC-02
  test('an announcement whose fingerprint breaks the fingerprint rule is not listed and not answered', async () => {
    const seen: string[] = []
    const responded: string[] = []
    const a = new MulticastDiscovery({
      selfFingerprint: 'FP_A',
      buildAnnouncement: announcementFactory('Device-A', 'FP_A'),
      onDevice: (info) => seen.push(info.fingerprint),
      onRespond: (info) => responded.push(info.fingerprint),
      port: TEST_PORT,
      multicastAddr: TEST_ADDR,
      interfaceAddr: ''
    })
    running.push(a)
    await a.start()

    const { createSocket } = await import('node:dgram')
    const s = createSocket({ type: 'udp4', reuseAddr: true })
    await new Promise<void>((r) => s.bind(() => r()))
    const tooLong = 'x'.repeat(129)
    const longest = 'y'.repeat(128)
    s.send(Buffer.from(JSON.stringify(announcementFactory('Long', tooLong)(true))), TEST_PORT, TEST_ADDR)
    // Sent after it from the same socket: once it has been handled, the one before it has had its chance
    s.send(Buffer.from(JSON.stringify(announcementFactory('Witness', longest)(true))), TEST_PORT, TEST_ADDR)
    await waitFor(() => (responded.includes(longest) ? true : undefined))
    s.close()

    expect(seen).toEqual([longest])
    expect(responded).toEqual([longest])
  }, 30_000)
})

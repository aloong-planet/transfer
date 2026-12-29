// 已发现设备的内存表(纯逻辑,带过期,见 docs/DESIGN §3)
//
// 时间通过注入 now() 获取,过期通过 prune(now) 主动推进 —— 可单测。

import type { DeviceInfo, RemoteDevice } from '@shared/types'

/** Any device can put itself, or a thousand made-up ones, on the list (discovery::REQ-006/AC-02) */
const MOST_DEVICES = 500

export interface DeviceRegistryOpts {
  now: () => number
  /** 超过该时长未再听到则视为离线(默认 15s) */
  ttlMs?: number
  /** 转离线后再保留该时长才真正删除(§12.2,默认 5min);之前灰置底保留 */
  offlineKeepMs?: number
}

export class DeviceRegistry {
  /** key = fingerprint(设备唯一标识) */
  private devices = new Map<string, RemoteDevice>()
  private readonly now: () => number
  private readonly ttlMs: number
  /** 离线保留时长(ms);可运行时改。Infinity = 永不删。 */
  private offlineKeepMs: number

  constructor(opts: DeviceRegistryOpts) {
    this.now = opts.now
    this.ttlMs = opts.ttlMs ?? 15_000
    this.offlineKeepMs = opts.offlineKeepMs ?? 5 * 60_000
  }

  /**
   * 记录/刷新一个设备。返回是否发生了可见变化(新增、信息更新、或从离线转回在线),
   * 便于调用方决定是否推 devices:updated。单纯刷新在线 lastSeen 不算变化。
   * A new device is left out while the list is full of devices that are online.
   */
  upsert(info: DeviceInfo, address: string, port: number, protocol: 'http' | 'https'): boolean {
    const existing = this.devices.get(info.fingerprint)
    if (!existing && this.devices.size >= MOST_DEVICES && !this.makeRoom()) return false
    const now = this.now()
    const next: RemoteDevice = { info, address, port, protocol, lastSeen: now, status: 'online' }
    this.devices.set(info.fingerprint, next)

    if (!existing) return true
    // 从离线转回在线是可见变化;否则看信息有无实质变化(lastSeen 刷新不算)
    return (
      existing.status === 'offline' ||
      existing.address !== address ||
      existing.port !== port ||
      existing.protocol !== protocol ||
      existing.info.alias !== info.alias
    )
  }

  /** Drops the offline device heard from longest ago; false when none is offline */
  private makeRoom(): boolean {
    let oldest: RemoteDevice | undefined
    for (const dev of this.devices.values()) {
      if (dev.status === 'offline' && (!oldest || dev.lastSeen < oldest.lastSeen)) oldest = dev
    }
    return oldest !== undefined && this.devices.delete(oldest.info.fingerprint)
  }

  /**
   * 运行时改离线保留时长(ms)。Infinity = 永不删除。
   * 防御:非有限值(NaN/undefined/负数)一律忽略——否则 `idle >= ttlMs + NaN` 恒 false,
   * 会把非法输入静默伪装成"永不删除"(C1)。Infinity 是唯一允许的非有限值。
   */
  setOfflineKeep(ms: number): void {
    if (ms === Infinity || (Number.isFinite(ms) && ms >= 0)) {
      this.offlineKeepMs = ms
    }
  }

  /**
   * 两段过期(§12.2):online 超 TTL → offline(灰置底保留);offline 超 keep → 真删。
   * offlineKeepMs=Infinity 时 `idle >= ttlMs + Infinity` 恒 false → 永不删(从不)。
   * 返回是否发生可见变化(有设备转离线或被删),供调用方决定推 devices:updated。
   */
  prune(): { changed: boolean; removed: string[] } {
    const now = this.now()
    const removed: string[] = []
    let changed = false
    for (const [fp, dev] of this.devices) {
      const idle = now - dev.lastSeen
      if (dev.status === 'online' && idle >= this.ttlMs) {
        dev.status = 'offline' // 转离线,保留在列表(灰置底)
        changed = true
      } else if (dev.status === 'offline' && idle >= this.ttlMs + this.offlineKeepMs) {
        this.devices.delete(fp)
        removed.push(fp)
        changed = true
      }
    }
    return { changed, removed }
  }

  list(): RemoteDevice[] {
    return [...this.devices.values()]
  }

  remove(fingerprint: string): void {
    this.devices.delete(fingerprint)
  }

  clear(): void {
    this.devices.clear()
  }
}

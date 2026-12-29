// 应用核心装配:发现层 + 传输层 + 身份(与 Electron 解耦,见 docs/DESIGN §2)
//
// 弹框决策通过注入的 askUser 回调完成 —— 主进程用 Electron dialog 实现,
// 从而核心逻辑不直接依赖 Electron。

import { statSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'
import type { DeviceInfo, RemoteDevice } from '@shared/types'
import { DEFAULT_PORT, T_SWEEP_MS } from '@shared/protocol'
import { minutesToKeepMs } from '@shared/offline-keep'
import { buildDeviceInfo, type Identity } from '@shared/identity'
import { MulticastDiscovery } from './discovery/multicast'
import { DeviceRegistry } from './discovery/device-registry'
import { SessionManager } from './transfer/session'
import { cancelReceivedFile, createHttpServer, sweepReceiver, type HttpServerDeps } from './transfer/http-server'
import { cancelUpload, queryOffset, sendFiles, sendText, uploadFrom, registerTo, type SendTarget } from './transfer/http-client'
import { ChatService, type ResolvedPeer } from './chat-service'
import { KeptPartials } from './kept-partials'
import { isDirWritable } from './receive-dir'
import { sourceError } from './source-error'
import type { MessageStore } from './db/messages'
import type { SettingsStore } from './settings'
import type { Message } from '@shared/message'
import type { PreparingPayload } from '@shared/ipc'

/**
 * How often a second the window gets the device list when devices change it (discovery::REQ-006/AC-03): each time it gets all
 * of it and draws it anew, and any device can make a change with one datagram
 */
const DEVICE_PUSHES = 10
/** How many announcements are being answered at once (discovery::REQ-006/AC-04). One left out is announced again in 5 seconds */
const MOST_REPLIES = 128
/** How often kept bytes past their 24 hours are looked for while the app runs */
const KEPT_SWEEP_MS = 60_000

export interface AppCoreEvents {
  onDevicesUpdated: (devices: RemoteDevice[]) => void
  /** 单条消息新增/状态变化,推给 UI */
  onMessageUpserted: (msg: Message) => void
  /** A message left the conversation (transfer-chat::REQ-014/AC-02, AC-05) */
  onMessageRemoved?: (id: string) => void
  /** 传输进度(不落库,§12.3),推给 UI */
  onProgress?: (p: { messageId: string; sent: number; total: number; direction: 'send' | 'recv' }) => void
  /** Sent files start or stop being prepared (transfer-chat::REQ-017), pushed to the UI */
  onPreparing?: (p: PreparingPayload) => void
}

export interface AppCoreOpts {
  identity: Identity
  platform: NodeJS.Platform
  /**
   * 本次该往哪儿落。**惰性求值**:目录可能在两次接收之间被拔掉或删掉,
   * 构造时固化成字符串就检测不到(spec receive-dir C5)。
   */
  receiveDir: () => string
  /** 消息持久化(注入,便于测试用 :memory:) */
  store: MessageStore
  /** 设置(自动接收) */
  settings: SettingsStore
  /**
   * Writes a text over the send limit to a .txt file and returns its path (see
   * ChatService.writeTextFile). **Required**: optional would turn a forgotten wiring into
   * long texts that silently cannot be sent.
   */
  writeTextFile: (text: string) => Promise<string>
  /** HTTP 服务端口(对方连接用)。默认 DEFAULT_PORT。同机多实例须不同(DESIGN §7/M5) */
  httpPort?: number
  /** UDP 多播监听端口。固定 DEFAULT_PORT 才能互相发现;仅测试可覆盖(DESIGN §7/M5) */
  multicastPort?: number
  /** 多播绑定接口:不传=自动选真实局域网接口;''=OS 默认(测试隔离用) */
  interfaceAddr?: string
  /** The receiver's idle timeout and sweep interval, also that of kept bytes; tests shorten them. Default T_IDLE_MS, and T_SWEEP_MS and a minute */
  receiverTiming?: { idleMs: number; sweepMs: number }
  events: AppCoreEvents
}

export class AppCore {
  private readonly registry: DeviceRegistry
  private readonly sessions: SessionManager
  private readonly discovery: MulticastDiscovery
  private server: FastifyInstance | null = null
  private pruneTimer: NodeJS.Timeout | null = null
  private sweepTimer: NodeJS.Timeout | null = null
  private keptTimer: NodeJS.Timeout | null = null
  /** The pushes of the device list in the second that began at `since`, and the one that waits for its end */
  private readonly pushes = { since: 0, count: 0, next: null as NodeJS.Timeout | null }
  private replies = 0
  /** The bytes kept for received files that no transfer holds (transfer-chat::REQ-013/AC-01) */
  private readonly kept: KeptPartials
  /** What the receiver reports on files that stop or fail, from a request or from the sweep alike */
  private readonly receiverEvents: Pick<HttpServerDeps, 'onFilesFailed' | 'onFilesWaiting'> = {
    onFilesFailed: (fileIds, reason) => this.chat.handleFilesFailed(fileIds, reason),
    onFilesWaiting: (fileIds, stoppedAt) => this.chat.handleFilesWaiting(fileIds, stoppedAt)
  }
  private readonly opts: AppCoreOpts
  /** HTTP 服务端口(= announce.port,对方连接用)。EADDRINUSE 时向上回退,故非 readonly */
  private httpPort: number
  /** 端口回退时的最大尝试次数(53317..53317+N) */
  private readonly maxPortAttempts = 20
  /** UDP 多播端口(固定,同机多实例共享) */
  private readonly multicastPort: number
  readonly chat: ChatService

  constructor(opts: AppCoreOpts) {
    this.opts = opts
    this.httpPort = opts.httpPort ?? DEFAULT_PORT
    this.multicastPort = opts.multicastPort ?? DEFAULT_PORT
    const now = () => Date.now()
    // 离线保留时长从设置读初值(分钟→ms;0→Infinity 永不删);运行时改走 setOfflineKeepMinutes。
    this.registry = new DeviceRegistry({
      now,
      offlineKeepMs: minutesToKeepMs(opts.settings.getOfflineKeepMinutes())
    })
    this.sessions = new SessionManager({
      now,
      idleTimeoutMs: opts.receiverTiming?.idleMs,
      // A file that arrived whole stays confirmable across a restart (transfer-chat::REQ-012/AC-08)
      receipts: {
        kept: (r) => opts.store.keepReceipt(r),
        ended: (sessionId, endedAt) => opts.store.endReceipts(sessionId, endedAt),
        dropped: (sessionId, fileId) => opts.store.dropReceipt(sessionId, fileId)
      }
    })

    // 聊天编排:持久化 + 发送/接收/确认 + 挂起 resolver 表
    this.chat = new ChatService({
      store: opts.store,
      settings: opts.settings,
      sender: {
        sendFiles: (target, files, onProgress, onAccepted, onPrepared, onFileEnded) =>
          sendFiles(target, this.selfInfo(), files, onProgress, onAccepted, onPrepared, onFileEnded),
        sendText: (target, text) => sendText(target, this.selfInfo(), text),
        queryOffset,
        uploadFrom,
        cancelUpload
      },
      cancelReceived: (fileId) => cancelReceivedFile(this.sessions, fileId),
      rememberCancel: (u, stoppedAt) => this.sessions.rememberCancelled(u.sessionId, u.fileId, u.token, stoppedAt),
      writeTextFile: opts.writeTextFile,
      resolvePeer: (fp) => this.resolvePeer(fp),
      isReceiveDirWritable: () => this.isReceiveDirWritable(),
      fileSize: (path) => {
        try {
          return statSync(path).size
        } catch {
          return null
        }
      },
      // 目录判定不能靠扩展名:macOS 的包(.app/.pages/.xcodeproj)在访达里显示成单个
      // 文件,文件对话框也允许选中,但它们实际是目录。取不到 stat 时按非目录处理,
      // 让后续真实的读取错误自行归类。
      isDirectory: (path) => {
        try {
          return statSync(path).isDirectory()
        } catch {
          return false
        }
      },
      sourceError,
      onMessageUpserted: (msg) => opts.events.onMessageUpserted(msg),
      onMessageRemoved: (id) => opts.events.onMessageRemoved?.(id),
      onProgress: (p) => opts.events.onProgress?.(p),
      onPreparing: (messageIds, preparing) => opts.events.onPreparing?.({ messageIds, preparing })
    })

    this.kept = new KeptPartials({ store: opts.store, now })

    this.discovery = new MulticastDiscovery({
      selfFingerprint: opts.identity.fingerprint,
      buildAnnouncement: (announce) => ({
        ...this.selfInfo(),
        port: this.httpPort,
        protocol: 'https',
        announce
      }),
      onDevice: (info, address) => this.handleDevice(info, address),
      // 收到别人主动广播 → HTTP 定向 register 回应,让对方也发现我们(替代 UDP 多播回应)。
      onRespond: (info, address) => this.respondViaRegister(info, address),
      port: this.multicastPort,
      interfaceAddr: opts.interfaceAddr
    })
  }

  private selfInfo(): DeviceInfo {
    // info.port = HTTP 端口(对方要连的),非多播端口
    return buildDeviceInfo(this.opts.identity, this.opts.platform, this.httpPort)
  }

  /** 接收目录是否可写(①-A:自动接收前预检)。取用即触发一次目录判定,失效时已退回默认。 */
  private isReceiveDirWritable(): boolean {
    return isDirWritable(this.opts.receiveDir())
  }

  /** fingerprint → 连接目标 + alias(离线返回 null) */
  private resolvePeer(fingerprint: string): ResolvedPeer | null {
    const dev = this.registry.list().find((d) => d.info.fingerprint === fingerprint)
    // 契约:只解析"可达的在线对端"。offline 设备虽仍灰置底保留在表内(§12.2 两段过期),
    // 但直连必失败,当作离线返回 null → 调用方报"对方已离线"而非误导的连接超时。
    if (!dev || dev.status === 'offline') return null
    return {
      // fingerprint = 发现阶段记住的对端证书指纹,连接时用它 pin TLS(§3.4)
      target: {
        address: dev.address,
        port: dev.port,
        protocol: dev.protocol,
        fingerprint: dev.info.fingerprint
      },
      alias: dev.info.alias,
      // Only `true` states it (transfer-chat::REQ-016/AC-05); the registry keeps the last device info heard
      textsAlongsideFiles: dev.info.textsAlongsideFiles === true
    }
  }

  /**
   * 收到对方主动广播时,向对方定向 `POST /register` 回应本机信息(替代 UDP 多播回应),
   * 好让**对方**发现我们(对方的 server 收 /register 会登记我们)。fire-and-forget:失败静默
   * (对方每 5s 还会 announce,天然有重试节奏)。
   *
   * ⚠️ **不用 register 响应体刷新我方登记**:LocalSend 协议规定 /register 响应体**省略 port**
   * (http-server.ts 只回 alias/version/fingerprint…无 port)。若拿它 handleDevice,会用
   * DEFAULT_PORT 覆盖掉我方已从 announce 拿到的对方真实端口 → 连错端口传输失败。
   * 我方对对方的登记已由收到的 announce(onDevice→handleDevice,info 含正确 port)完成,无需再刷。
   */
  private respondViaRegister(info: DeviceInfo, address: string): void {
    if (this.replies >= MOST_REPLIES) return
    this.replies++
    const target: SendTarget = {
      address,
      port: info.port ?? DEFAULT_PORT,
      protocol: info.protocol ?? 'https',
      // register 走不 pin 的 discoveryAgent(B1:此刻可能还没登记对方,无指纹可 pin)。
      // fingerprint 仅占位,registerTo 不校验它。
      fingerprint: info.fingerprint
    }
    void registerTo(target, this.selfInfo()).finally(() => this.replies--) // 只为让对方发现我们;返回值忽略
  }

  private handleDevice(info: DeviceInfo, address: string): void {
    const changed = this.registry.upsert(
      info,
      address,
      info.port ?? DEFAULT_PORT,
      info.protocol ?? 'https'
    )
    if (changed) this.devicesChanged()
  }

  /** Pushes the device list now, or once the second is over that has had its pushes */
  private devicesChanged(): void {
    const { pushes } = this
    if (pushes.next) return
    const now = Date.now()
    // Also when the clock was set back
    if (Math.abs(now - pushes.since) >= 1000) Object.assign(pushes, { since: now, count: 0 })
    if (pushes.count < DEVICE_PUSHES) {
      pushes.count++
      this.emitDevices()
      return
    }
    pushes.next = setTimeout(() => {
      pushes.next = null
      this.devicesChanged()
    }, 1000 - Math.abs(now - pushes.since))
  }

  async start(): Promise<void> {
    // S6:任一步失败都回滚已分配的资源(HTTP server / socket / 定时器),不泄漏
    try {
      // Bytes kept from before this start: past their 24 hours they go (transfer-chat::REQ-013/AC-01)
      await this.kept.startup()
      // Receipts kept from before this start (transfer-chat::REQ-012/AC-08)
      for (const r of this.opts.store.listReceipts()) this.sessions.rememberReceipt(r)
      this.server = createHttpServer({
        sessions: this.sessions,
        tls: { key: this.opts.identity.privateKey, cert: this.opts.identity.cert },
        selfInfo: () => this.selfInfo(),
        receiveDir: this.opts.receiveDir,
        onPrepareAsk: (transferId, req, fromIp) => this.chat.askUser(transferId, req, fromIp),
        onAskReplaced: (transferId) => this.chat.expireAsk(transferId),
        onTextMessage: (text, from) => this.chat.handleIncomingText(text, from),
        shouldAutoAcceptFiles: (files) => this.chat.shouldAutoAcceptFiles(files),
        onAutoAccept: (files, from) => this.chat.handleAutoAccept(files, from),
        onRegister: (info, address) => this.handleDevice(info, address),
        onFileDone: (i) => this.chat.handleFileDone(i.fileId, i.path),
        ...this.receiverEvents,
        onFilesResumed: (fileIds) => this.chat.handleFilesResumed(fileIds),
        onFileTakenOver: (waitingFileId) => this.chat.handleFileTakenOver(waitingFileId),
        onPartialReserved: (fileId, partPath) => this.chat.handlePartialReserved(fileId, partPath),
        claimKept: (fingerprint, meta) => this.kept.claim(fingerprint, meta),
        onFileProgress: (fileId, received, total) =>
          this.chat.handleReceiveProgress(fileId, received, total)
      })
      // HTTP 端口回退(DESIGN §7):53317 被占(如本机已有 LocalSend / 残留实例)时,
      // 向上试 53318、53319…。多播端口固定不变,announce.port 用实际 HTTP 端口(selfInfo 自动反映)。
      await this.listenWithFallback(this.server)

      // 发现
      await this.discovery.start()

      // 定期 announce(心跳)、过期清理(online→offline→删)、会话超时推进
      this.pruneTimer = setInterval(() => {
        this.discovery.announce(true)
        const { changed } = this.registry.prune()
        if (changed) this.emitDevices()
      }, 5_000)
      this.sweepTimer = setInterval(
        () => void sweepReceiver(this.sessions, this.receiverEvents),
        this.opts.receiverTiming?.sweepMs ?? T_SWEEP_MS
      )
      this.keptTimer = setInterval(() => void this.kept.sweep(), this.opts.receiverTiming?.sweepMs ?? KEPT_SWEEP_MS)
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  /**
   * 监听 HTTP 端口,EADDRINUSE 时向上回退(53317 → 53318 → …)。
   * 成功后 this.httpPort 更新为实际端口(announce/selfInfo 随之反映)。
   */
  private async listenWithFallback(server: FastifyInstance): Promise<void> {
    const startPort = this.httpPort
    for (let i = 0; i < this.maxPortAttempts; i++) {
      const port = startPort + i
      try {
        await server.listen({ host: '0.0.0.0', port })
        this.httpPort = port
        return
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          continue // 该端口被占,试下一个
        }
        throw err // 其他错误直接抛
      }
    }
    throw new Error(
      `HTTP 端口 ${startPort}..${startPort + this.maxPortAttempts - 1} 全部被占用`
    )
  }

  /** 实际使用的 HTTP 端口(回退后可能非默认) */
  get actualHttpPort(): number {
    return this.httpPort
  }

  listDevices(): RemoteDevice[] {
    return this.applyAliases(this.registry.list())
  }

  /**
   * 把用户自定义备注合并进设备列表(发给 renderer 前)。见 CONTEXT.md「备注(远端设备别名)」。
   * 只产出新对象,不写回 registry(registry 恒存对端原始 info)。
   */
  private applyAliases(devices: RemoteDevice[]): RemoteDevice[] {
    const aliases = this.opts.settings.getDeviceAliases()
    return devices.map((d) => {
      const custom = aliases.get(d.info.fingerprint) // 恒非空或 undefined(SettingsStore normalize 已滤空)
      return {
        ...d,
        info: {
          ...d.info,
          defaultAlias: d.info.alias, // 原名恒保留
          alias: custom || d.info.alias, // 备注优先
          hasCustomAlias: !!custom // 菜单据此判定,不靠字符串比对(Bug#1)
        }
      }
    })
  }

  /**
   * The Received Files page's list: each file's sender is named by the alias held for the fingerprint stored
   * with the message, and otherwise by the name stored with it (device-alias::REQ-002/AC-02).
   * The alias comes from settings, not from the registry, so a device that is offline or has left the device
   * list keeps its alias here (device-alias::REQ-003/AC-02). Only the returned objects change: the stored
   * name stays in the store, and clearing the alias shows it again.
   */
  listReceivedFiles(args?: { limit?: number; before?: number }): Message[] {
    const aliases = this.opts.settings.getDeviceAliases()
    return this.opts.store.listReceivedFiles(args).map((m) => {
      // device-alias::REQ-003/AC-04
      const alias = aliases.get(m.peerFp)
      return alias !== undefined ? { ...m, peerAlias: alias } : m
    })
  }

  /** 合并备注后推一次 devices:updated(统一出口,三处发现层变化都走它)。 */
  private emitDevices(): void {
    this.opts.events.onDevicesUpdated(this.applyAliases(this.registry.list()))
  }

  /**
   * 设置远端设备备注 + 立即刷新列表。返回 {ok}(持久化失败为 false,供 renderer 反馈)。
   * 见 device-alias::REQ-003。不校验 fingerprint 是否在线:允许给离线/已删设备写(永久保留)。
   */
  setRemoteAlias(fingerprint: string, alias: string): { ok: boolean } {
    const ok = this.opts.settings.setDeviceAlias(fingerprint, alias)
    if (ok) this.emitDevices() // 不等下次多播,立即可见
    return { ok }
  }

  /**
   * 改离线设备保留时长(分钟,0=从不):持久化 + 即时打通 registry。
   * 立即 prune 一次:缩短时长后超期的离线设备当即从列表消失,不等下一个 5s prune tick(S2)。
   * 返回归一化后的实际分钟值。
   */
  setOfflineKeepMinutes(minutes: number): number {
    const saved = this.opts.settings.setOfflineKeepMinutes(minutes)
    this.registry.setOfflineKeep(minutesToKeepMs(saved))
    const { changed } = this.registry.prune()
    if (changed) this.emitDevices()
    return saved
  }

  // 发送/接收/确认由 this.chat(ChatService)承载,见 index.ts IPC 接线。

  async stop(): Promise<void> {
    // S6b:幂等 —— 置 null 防重复 stop 时二次 clearInterval / 二次 server.close(会 reject)
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = null
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.keptTimer) {
      clearInterval(this.keptTimer)
      this.keptTimer = null
    }
    if (this.pushes.next) {
      clearTimeout(this.pushes.next)
      this.pushes.next = null
    }
    this.chat.shutdown() // 挂起 resolver 全部 reject + pending 标 expired(DESIGN §11.2.2)
    this.discovery.stop()
    if (this.server) {
      const server = this.server
      this.server = null
      // fastify close() 会等所有活动/keep-alive 连接关闭,有挂起连接时可能久等甚至不 resolve
      // → 拖住退出(僵尸进程根因)。给 1.5s 上限,超时就不等了(进程即将退出,OS 会回收 socket)。
      await Promise.race([
        server.close(),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ])
    }
  }
}

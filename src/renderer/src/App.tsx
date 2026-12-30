import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useState, useRef, useCallback } from 'react'
import { shouldStickToBottom, shouldAutoScrollOnNewMessage } from './scroll-stick'
import { earlierDrawn, firstDrawn, MessageList } from './message-list'
import { textParts } from './text-parts'
import { placeMenu } from './menu-placement'
import { useLongPress } from './long-press'
import { isUnchangedCommit } from './alias-edit'
import type { RemoteDevice } from '@shared/types'
import { isImageFile } from '@shared/ipc'
import { pickImageItemIndices } from '@shared/clipboard-image'
import { atMostEvery } from '@shared/at-most-every'
import { eventToAccelerator, acceleratorRejectReason } from '@shared/accelerator'
import { addUnread, removeUnread, shouldCountUnread, totalUnread } from '@shared/unread'
import { OFFLINE_KEEP_PRESETS } from '@shared/offline-keep'
import { isTerminal, isTransferring, canRespond, canResend } from '@shared/message'
import type { ErrorReason } from '@shared/message'
import { isUpdateInFlight, updateAction, updateLineText, type UpdateState } from '@shared/update'
import { failedLabelKey } from '@shared/i18n/failed-label'
import { regionFormatFromSearch, regionFormats, type RegionFormats } from '@shared/i18n/region-format'
import type {
  IdentityInfo,
  UiMessage,
  AutoAcceptSettings,
  ProgressPayload,
  PreparingPayload,
  ReceiveDirInfo,
  UpdatesView,
  LangPref
} from '@shared/ipc'
import { ErrorBoundary } from './ErrorBoundary'
import { useI18n } from './i18n'
import { useUpdates, useUpdatesRequest } from './use-updates'
import type { TFn } from '@shared/i18n/t'
import type { TKey } from '@shared/i18n/dict'
import {
  SunMoonIcon,
  SunIcon,
  MoonIcon,
  SettingsIcon,
  CameraIcon,
  PaperclipIcon,
  InboxIcon,
  FolderOpenIcon,
  TriangleAlertIcon,
  FileImageIcon,
  FileVideoIcon,
  FileAudioIcon,
  FileTextIcon,
  FileArchiveIcon,
  FileSheetIcon,
  FileIcon,
  RadarIcon,
  MessageCircleIcon,
  DownloadIcon,
  LoaderCircleIcon,
  SendIcon, ChevronDownIcon,
  CopyIcon,
  CheckIcon } from './icons'
import { makeFlash } from './copy-flash'
import { fmtDuration, fmtSpeed, nextSpeed, type SpeedSample } from './transfer-stats'

/** 传输进度快照:messageId → 已传/总字节 + 实时速度(不落库,仅内存)。bps 为 null = 还算不出 */
type ProgressMap = Record<string, { sent: number; total: number; bps: number | null; elapsedMs: number | null }>

/** The time between two drawings of messages that arrive or change (transfer-chat::REQ-020); the first is drawn at once */
const REDRAW_MS = 100

/** How often the window asks for this computer's address: nothing tells it that the network has changed */
const OWN_ADDRESS_MS = 5_000

/** This computer's addresses on the LAN in one line, empty while it is on no network; null until main has answered (discovery::REQ-007) */
function useOwnAddress(): string | null {
  const [address, setAddress] = useState<string | null>(null)
  useEffect(() => {
    const ask = (): void => void window.transfer.getOwnAddresses().then((a) => setAddress(a.join(' · ')))
    ask()
    const timer = setInterval(ask, OWN_ADDRESS_MS)
    return () => clearInterval(timer)
  }, [])
  return address
}

type ThemePref = 'system' | 'light' | 'dark'

/**
 * 主题:跟随系统 / 手动浅 / 手动深。持久化走 **main 侧**(settings.json + IPC),
 * 不用 localStorage —— 打包版 file:// 下 localStorage 首次访问会卡数秒(阻塞首屏)。
 * 手动时在 <html> 上打 data-theme(CSS 里 :root[data-theme] 覆盖 @media)。
 */
function useTheme(): { pref: ThemePref; cycle: () => void } {
  // 初值 system(默认):不阻塞首屏;真实偏好由 IPC 异步拉回后应用。
  const [pref, setPref] = useState<ThemePref>('system')

  // 首次:从 main 拉持久化的主题偏好
  useEffect(() => {
    window.transfer.getTheme().then((t) => setPref(t))
  }, [])

  // pref 变化 → 应用到 DOM + 写回 main 持久化
  useEffect(() => {
    const root = document.documentElement
    if (pref === 'system') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', pref)
    void window.transfer.setTheme(pref)
  }, [pref])

  // 循环:system → light → dark → system
  const cycle = (): void =>
    setPref((p) => (p === 'system' ? 'light' : p === 'light' ? 'dark' : 'system'))
  return { pref, cycle }
}

export function App(): JSX.Element {
  const { pref: themePref, cycle: cycleTheme } = useTheme()
  const [identity, setIdentity] = useState<IdentityInfo | null>(null)
  const [devices, setDevices] = useState<RemoteDevice[]>([])
  const [peer, setPeer] = useState<string | null>(null) // 选中对端 fingerprint
  // Held outside the state: each change would copy it, and one request may bring thousands
  const messages = useRef(new MessageList()).current
  const [drawing, draw] = useReducer((n: number) => n + 1, 0)
  // Drawing each of thousands of messages as it comes, only to take it away for the next, took more than a gigabyte
  const redraw = useRef(atMostEvery(REDRAW_MS, draw)).current
  const [progress, setProgress] = useState<ProgressMap>({})
  /** Sent files being read for their hash before their request goes out (transfer-chat::REQ-017); not stored */
  const [preparing, setPreparing] = useState<ReadonlySet<string>>(() => new Set())
  /** 上一帧的进度采样(算速度用)。存 ref 不存 state:它只是计算的中间量,不该驱动重渲染。 */
  const speedRef = useRef<Map<string, SpeedSample>>(new Map())

  /**
   * 清掉一笔传输的**全部**残留状态。
   *
   * 两处状态(进度条数据与速度采样)分开存是对的 —— 后者进 state 会白白触发重渲染。
   * 但它们必须**同进同出**:清理路径不止一条(收到完成帧 / 消息转终态,将来还可能有取消),
   * 每条都靠人记得清两处的话迟早漏一处 —— 已经漏过一次(终态那条只清了进度,速度采样
   * 在每笔失败的传输后越积越多)。所以清理只留这一个入口。
   */
  const clearTransferState = useCallback((msgId: string) => {
    speedRef.current.delete(msgId)
    setProgress((prev) => {
      if (!(msgId in prev)) return prev
      const { [msgId]: _drop, ...rest } = prev
      return rest
    })
  }, [])
  const [showSettings, setShowSettings] = useState(false)
  const { updates, setAutoCheck } = useUpdates()
  /** Counts the requests to show the Updates section while Settings is open, so that each one scrolls to it; 0: none */
  const [updatesRequest, setUpdatesRequest] = useState(0)
  useUpdatesRequest(
    useCallback(() => {
      setShowSettings(true)
      setUpdatesRequest((n) => n + 1)
    }, [])
  )
  const closeSettings = (): void => {
    setShowSettings(false)
    setUpdatesRequest(0)
  }
  /** The confirmation before an install that would interrupt files (app-update::REQ-002) */
  const [confirmingInstall, setConfirmingInstall] = useState(false)
  const installUpdate = async (): Promise<void> => {
    if ((await window.transfer.installUpdate(false)) === 'needsConfirmation') setConfirmingInstall(true)
  }
  const [view, setView] = useState<'chat' | 'downloads'>('chat')
  const [auto, setAuto] = useState<AutoAcceptSettings>({ enabled: false, maxBytes: 100 * 1024 * 1024 })
  // 每个对端的未读数(app 内角标 + 总数驱动 Dock)。正在看该会话时清零。
  const [unread, setUnread] = useState<ReadonlyMap<string, number>>(() => new Map())
  // 窗口聚焦态用 **state**(驱动清零 effect),同时镜像到 ref(供消息回调闭包读最新值)。
  const [focused, setFocused] = useState(true)

  // 消息订阅 effect 依赖数组为空(见下),闭包会捕获初始 peer/view/focused。
  // 用 ref 存最新值,effect 内读 ref.current 判断"是否正在看该会话"。
  const peerRef = useRef(peer)
  const viewRef = useRef(view)
  const focusedRef = useRef(focused)
  peerRef.current = peer
  viewRef.current = view
  focusedRef.current = focused
  // The last message sent to each peer since the window opened, by fingerprint. Told as it comes: which one is the last in the
  // conversation changes too when a message leaves it
  const lastSentRef = useRef(new Map<string, string>())
  // The messages now counted as unread, and their peer: one that leaves the conversation leaves the count
  const countedRef = useRef<Map<string, string>>(new Map())

  // 初始化
  useEffect(() => {
    window.transfer.getIdentity().then(setIdentity)
    window.transfer.listDevices().then(setDevices)
    // 历史消息入列,避免后续同 id upsert 被误判为"新消息"计未读
    window.transfer.listMessages().then((ms) => {
      messages.addStored(ms)
      redraw.run()
    })
    window.transfer.getAutoAccept().then(setAuto)

    const unsubs = [
      window.transfer.onDevicesUpdated((d) => setDevices(d)),
      window.transfer.onMessageUpserted((m) => {
        // 未读累加放在 updater **之外**:updater 必须是纯函数,React(尤其 StrictMode)会
        // 双调它 → 若在里面 setUnread 会累加两次("发 1 条显示 2"的 bug)。
        const { isNew, dropped } = messages.put(m)
        if (isNew && m.direction === 'sent') lastSentRef.current.set(m.peerFp, m.id)
        if (
          shouldCountUnread({
            direction: m.direction,
            isNew,
            windowFocused: focusedRef.current,
            view: viewRef.current,
            currentPeer: peerRef.current,
            msgPeer: m.peerFp
          })
        ) {
          countedRef.current.set(m.id, m.peerFp)
          setUnread((u) => addUnread(u, m.peerFp))
        }
        // They stay counted: a finished received message is never removed from its conversation
        for (const id of dropped) countedRef.current.delete(id)
        redraw.run()
        // 消息进入终态 → 清理残留状态(失败/拒绝/超时不会有完成进度帧)
        if (isTerminal(m.status)) clearTransferState(m.id)
      }),
      // A message left the list: a failed one sent again, or a waiting one its resend took over
      window.transfer.onMessageRemoved((id) => {
        messages.remove(id)
        redraw.run()
        clearTransferState(id)
        const counted = countedRef.current.get(id)
        if (counted !== undefined) {
          countedRef.current.delete(id)
          setUnread((u) => removeUnread(u, counted))
        }
      }),
      window.transfer.onProgress((p: ProgressPayload) => {
        // 完成即清理(气泡改由 status 显示"已送达/已接收")。判断放在 updater 外,
        // 才能与终态那条走同一个清理入口。
        if (p.total > 0 && p.sent >= p.total) {
          clearTransferState(p.messageId)
          return
        }
        // 速度靠两帧之间的字节增量算 —— 进度事件本身不带时间戳
        const last = speedRef.current.get(p.messageId)
        const at = Date.now()
        const bps = nextSpeed(last, { sent: p.sent, at })
        speedRef.current.set(p.messageId, { sent: p.sent, at, bps })
        setProgress((prev) => ({
          ...prev,
          [p.messageId]: { sent: p.sent, total: p.total, bps, elapsedMs: p.elapsedMs }
        }))
      }),
      window.transfer.onPreparing((p: PreparingPayload) => {
        setPreparing((prev) => {
          const next = new Set(prev)
          for (const id of p.messageIds) {
            if (p.preparing) next.add(id)
            else next.delete(id)
          }
          return next
        })
      }),
      window.transfer.onWindowFocus((f) => {
        focusedRef.current = f // 立即更新 ref(供消息回调读)
        setFocused(f) // 驱动清零 effect(聚焦到正在看的会话时清未读)
      })
    ]
    return () => {
      unsubs.forEach((u) => u())
      redraw.stop()
    }
    // clearTransferState 是 useCallback([]),引用恒定 —— 列进来只为依赖完整,不会让本 effect 重跑
    // (重跑意味着退订再订阅一遍全部 IPC 监听);messages、redraw 同理,是同一个对象
  }, [clearTransferState, messages, redraw])

  // 同步"当前聊天对象"给 main(决定截图"发聊天"可用性,§4.3)。
  // 仅聊天视图下的选中 peer 才算活跃对象;下载页/未选设备时为 null。
  useEffect(() => {
    window.transfer.setShotActivePeer(view === 'chat' ? peer : null)
  }, [peer, view])

  // 正在看某会话(chat 视图 + 选中 peer + 窗口聚焦)→ 清该 peer 未读。
  // 依赖含 focused 和该 peer 未读数:覆盖"切进会话""聚焦回来""已在会话上又来新未读"三种情形
  // ——只靠 [peer,view] 会漏掉后两种(后台收消息时已停在该会话,呼出后 peer/view 不变,不清零的 bug)。
  const peerUnread = peer ? (unread.get(peer) ?? 0) : 0
  useEffect(() => {
    if (view === 'chat' && peer && focused && peerUnread > 0) {
      setUnread((u) => (u.get(peer) ? new Map(u).set(peer, 0) : u))
      for (const [id, p] of countedRef.current) if (p === peer) countedRef.current.delete(id)
    }
  }, [peer, view, focused, peerUnread])

  // 未读变化 → 把总未读同步给 main(驱动 mac Dock 数字角标)。
  useEffect(() => {
    window.transfer.setUnread(totalUnread(unread))
  }, [unread])

  // 选中对端的消息(按对端 fingerprint 过滤)
  // As of the last drawing: the window may draw for another reason in between
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const peerMessages = useMemo(() => (peer ? messages.of(peer) : []), [messages, peer, drawing])

  return (
    <div style={S.app}>
      {/* 侧栏与主区各自包错误边界:一块崩溃不影响另一块(用户诉求) */}
      <ErrorBoundary labelKey="sidebar.boundaryDevices">
        <Sidebar
          identity={identity}
          devices={devices}
          peer={peer}
          view={view}
          unread={unread}
          themePref={themePref}
          onCycleTheme={cycleTheme}
          onPick={(fp) => {
            setPeer(fp)
            setView('chat')
          }}
          onShowDownloads={() => setView('downloads')}
          onOpenSettings={() => setShowSettings(true)}
          update={updates?.state ?? null}
          onInstallUpdate={installUpdate}
        />
      </ErrorBoundary>
      <div style={S.main}>
        <ErrorBoundary labelKey="sidebar.boundaryChat" key={view + (peer ?? '')}>
          {view === 'downloads' ? (
            <Downloads />
          ) : peer ? (
            <Chat
              peer={peer}
              peerAlias={peerAliasOf(devices, peer)}
              online={devices.find((d) => d.info.fingerprint === peer)?.status !== 'offline'}
              messages={peerMessages}
              lastSentId={lastSentRef.current.get(peer)}
              progress={progress}
              preparing={preparing}
            />
          ) : (
            <Empty devices={devices} />
          )}
        </ErrorBoundary>
      </div>
      {showSettings && (
        <SettingsModal
          value={auto}
          updates={updates}
          updatesRequest={updatesRequest}
          onSetAutoCheck={setAutoCheck}
          onInstallUpdate={installUpdate}
          onClose={closeSettings}
          onSave={async (s) => {
            const next = await window.transfer.setAutoAccept(s)
            setAuto(next)
            closeSettings()
          }}
        />
      )}
      {confirmingInstall && (
        <InstallConfirm
          onCancel={() => setConfirmingInstall(false)}
          onInstall={() => {
            setConfirmingInstall(false)
            void window.transfer.installUpdate(true)
          }}
        />
      )}
    </div>
  )
}

function peerAliasOf(devices: RemoteDevice[], fp: string): string {
  return devices.find((d) => d.info.fingerprint === fp)?.info.alias ?? fp.slice(0, 8)
}

function Sidebar(props: {
  identity: IdentityInfo | null
  devices: RemoteDevice[]
  peer: string | null
  view: 'chat' | 'downloads'
  unread: ReadonlyMap<string, number>
  themePref: ThemePref
  onCycleTheme: () => void
  onPick: (fp: string) => void
  onShowDownloads: () => void
  onOpenSettings: () => void
  /** Null until main has answered */
  update: UpdateState | null
  onInstallUpdate: () => void
}): JSX.Element {
  const { identity, devices, peer, view, unread, themePref, onCycleTheme, onPick, onShowDownloads, onOpenSettings, update, onInstallUpdate } = props
  const { t } = useI18n()
  const ownAddress = useOwnAddress()
  const online = devices.filter((d) => d.status !== 'offline')
  const offline = devices.filter((d) => d.status === 'offline')
  const themeIcon =
    themePref === 'system' ? <SunMoonIcon /> : themePref === 'light' ? <SunIcon /> : <MoonIcon />
  const themeLabel =
    themePref === 'system' ? t('theme.system') : themePref === 'light' ? t('theme.light') : t('theme.dark')

  // ── 设备备注:右键菜单 + 行内编辑(见 device-alias::REQ-001)──
  const [menuFp, setMenuFp] = useState<string | null>(null)
  const [menuPos, setMenuPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [menuClearError, setMenuClearError] = useState(false) // 「清除备注」失败(Bug#2)
  const [editingFp, setEditingFp] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [openedWith, setOpenedWith] = useState('') // the name the row showed when the input opened
  const [saveError, setSaveError] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const openMenu = (e: React.MouseEvent, fp: string): void => {
    e.preventDefault() // 阻原生右键菜单
    e.stopPropagation() // 不冒泡到行 onClick(选中)——memory 冒泡坑
    setMenuPos({ x: e.clientX, y: e.clientY })
    setMenuFp(fp)
    setMenuClearError(false)
  }
  const closeMenu = (): void => {
    setMenuFp(null)
    setMenuClearError(false)
  }
  const startEdit = (fp: string, currentAlias: string): void => {
    // Bug#2 修:若正在编辑**另一台**设备 → 先用其当前草稿提交它(不丢输入),再切到新设备。
    // 传显式 value(而非依赖 draft 闭包),避免下面 setDraft 覆盖后提交到错的值。
    if (editingFp && editingFp !== fp) void commitEdit(editingFp, draft)
    setEditingFp(fp)
    setDraft(currentAlias)
    setOpenedWith(currentAlias)
    setSaveError(false)
    closeMenu()
  }
  const closeEditOf = (fp: string): void => {
    // 只在"仍在编辑刚提交的这台"时才关编辑态:防切换设备后,旧提交的 await 迟到清掉新编辑(race)
    setEditingFp((cur) => (cur === fp ? null : cur))
    setSaveError(false)
  }
  const commitEdit = async (fp: string, value: string): Promise<void> => {
    // The unchanged commit: device-alias::REQ-001/AC-04
    if (isUnchangedCommit(value, openedWith)) {
      closeEditOf(fp)
      return
    }
    const { ok } = await window.transfer.setRemoteAlias(fp, value) // main 侧 trim+空判删
    if (ok) {
      closeEditOf(fp)
    } else {
      setSaveError(true) // 失败:编辑态不关,标红
    }
  }
  const cancelEdit = (): void => {
    setEditingFp(null)
    setSaveError(false)
  }
  const clearAlias = async (fp: string): Promise<void> => {
    const { ok } = await window.transfer.setRemoteAlias(fp, '') // 空串=删备注
    if (ok) closeMenu()
    else setMenuClearError(true) // 失败:不关菜单+红字
  }

  // 编辑框自动 focus+全选
  useEffect(() => {
    if (editingFp && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [editingFp])

  // 兜底:正在编辑的设备从列表消失(offline 超 keep 真删)→ 提交(不丢输入,§5.4)
  useEffect(() => {
    if (editingFp && !devices.some((d) => d.info.fingerprint === editingFp)) {
      void commitEdit(editingFp, draft)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devices])

  // Bug#1 修:右键菜单针对的设备从列表消失 → 关菜单(否则悬挂,指向已不存在的设备)
  useEffect(() => {
    if (menuFp && !devices.some((d) => d.info.fingerprint === menuFp)) closeMenu()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devices])

  const DeviceRow = (d: RemoteDevice): JSX.Element => {
    const off = d.status === 'offline'
    const active = view === 'chat' && peer === d.info.fingerprint
    const n = unread.get(d.info.fingerprint) ?? 0
    const editing = editingFp === d.info.fingerprint
    return (
      <div
        key={d.info.fingerprint}
        className="tf-row"
        onClick={() => !editing && onPick(d.info.fingerprint)}
        onContextMenu={(e) => openMenu(e, d.info.fingerprint)}
        style={{ ...S.devItem, ...(active ? S.devItemActive : {}), ...(off ? S.devItemOffline : {}) }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 550, display: 'flex', alignItems: 'center', gap: 7 }}>
              <span style={{ ...S.dot, background: off ? 'var(--offline)' : 'var(--online)' }} />
              {editing ? (
                <input
                  ref={inputRef}
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value)
                    setSaveError(false)
                  }}
                  onClick={(e) => e.stopPropagation()} // 点输入框不触发行选中
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void commitEdit(d.info.fingerprint, draft)
                    else if (e.key === 'Escape') cancelEdit()
                  }}
                  onBlur={() => {
                    // 仅当仍在编辑该行才提交:Esc 已置 null → blur 被忽略(§5.2)
                    if (editingFp === d.info.fingerprint) void commitEdit(d.info.fingerprint, draft)
                  }}
                  style={{ ...S.aliasInput, ...(saveError ? S.aliasInputError : {}) }}
                />
              ) : (
                <span style={S.devName} title={d.info.alias}>
                  {d.info.alias}
                </span>
              )}
            </div>
            {editing && saveError ? (
              <div style={S.aliasErr}>{t('sidebar.aliasSaveFail')}</div>
            ) : (
              <div
                style={S.devSub}
                title={`${d.info.deviceModel} · ${off ? t('sidebar.deviceOffline') : d.address}`}
              >
                {d.info.deviceModel} · {off ? t('sidebar.deviceOffline') : d.address}
              </div>
            )}
          </div>
          {n > 0 && !editing && <span style={S.unreadBadge}>{n > 99 ? '99+' : n}</span>}
        </div>
      </div>
    )
  }

  return (
    <div style={S.sidebar}>
      <div style={S.brand}>
        <strong style={S.brandName}>Transfer</strong>
        <div style={{ display: 'flex', gap: 2 }}>
          {update && <UpdateButton update={update} onInstall={onInstallUpdate} />}
          {/* data-testid:给 e2e 用的语言无关定位锚。界面语言跟随系统,按 title 文案定位会随
              运行机器的语言变红,不是被测行为的问题。不可见,不影响用户。 */}
          <button
            className="tf-icon-btn"
            data-testid="btn-theme"
            onClick={onCycleTheme}
            title={t('theme.tooltip', { label: themeLabel })}
            style={S.iconBtn}
          >
            {themeIcon}
          </button>
          <button
            className="tf-icon-btn"
            data-testid="btn-settings"
            onClick={onOpenSettings}
            title={t('common.settings')}
            style={S.iconBtn}
          >
            <SettingsIcon />
          </button>
        </div>
      </div>
      {identity && (
        <div style={S.self}>
          {t('sidebar.self', { alias: identity.alias })}
          {/* The title holds what a line too narrow for several addresses cuts off */}
          <div data-testid="own-address" style={S.ownAddress} title={ownAddress || undefined}>
            {ownAddress === '' ? t('sidebar.noOwnAddress') : (ownAddress ?? '\u00a0')}
          </div>
        </div>
      )}

      <div
        className="tf-row"
        onClick={onShowDownloads}
        style={{ ...S.downloadsEntry, ...(view === 'downloads' ? S.devItemActive : {}) }}
      >
        <InboxIcon size={16} />
        {t('sidebar.received')}
      </div>

      <div style={S.devHeader}>{t('sidebar.online', { count: online.length })}</div>
      {online.length === 0 && <div style={S.hint}>{t('sidebar.searching')}</div>}
      {online.map(DeviceRow)}

      {offline.length > 0 && (
        <>
          <div style={S.devHeader}>{t('sidebar.offlineGroup', { count: offline.length })}</div>
          {offline.map(DeviceRow)}
        </>
      )}

      {menuFp && (
        <DeviceContextMenu
          pos={menuPos}
          hasCustomAlias={
            devices.find((d) => d.info.fingerprint === menuFp)?.info.hasCustomAlias ?? false
          }
          clearError={menuClearError}
          onEdit={() => {
            const dev = devices.find((d) => d.info.fingerprint === menuFp)
            if (dev) startEdit(menuFp, dev.info.alias)
          }}
          onClear={() => void clearAlias(menuFp)}
          onClose={closeMenu}
        />
      )}
    </div>
  )
}

/** 自绘右键菜单:改/清除备注。定位在鼠标处,超出视口回弹;点外/Esc 关闭。见 device-alias::REQ-001。 */
function DeviceContextMenu(props: {
  pos: { x: number; y: number }
  hasCustomAlias: boolean
  clearError: boolean
  onEdit: () => void
  onClear: () => void
  onClose: () => void
}): JSX.Element {
  const { pos, hasCustomAlias, clearError, onEdit, onClear, onClose } = props
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement | null>(null)
  const [adj, setAdj] = useState(pos)

  // 定位回弹:渲染后测量,超出右/下边则回移
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    let { x, y } = pos
    if (x + r.width > window.innerWidth) x = Math.max(4, window.innerWidth - r.width - 4)
    if (y + r.height > window.innerHeight) y = Math.max(4, window.innerHeight - r.height - 4)
    setAdj({ x, y })
  }, [pos])

  // 点菜单外 / Esc 关闭
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return (
    <div
      ref={ref}
      style={{ ...S.ctxMenu, left: adj.x, top: adj.y }}
      onClick={(e) => e.stopPropagation()} // 不冒泡到行/root(memory 冒泡坑)
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="tf-row" style={S.ctxItem} onClick={onEdit}>
        {t('sidebar.ctxRenameAlias')}
      </div>
      {hasCustomAlias && (
        <div className="tf-row" style={S.ctxItem} onClick={onClear}>
          {t('sidebar.ctxClearAlias')}
        </div>
      )}
      {clearError && <div style={S.ctxErr}>{t('sidebar.aliasClearFail')}</div>}
    </div>
  )
}

/** 空状态插画的尺寸。显式给,不靠 font-size —— 见 icons.tsx 顶部注释 */
const EMPTY_ICON = 40

function Empty({ devices }: { devices: RemoteDevice[] }): JSX.Element {
  const { t } = useI18n()
  const found = devices.length > 0
  // 图标与文案走同一个条件:没发现设备时是"还在找"(雷达),发现了才是"挑一个聊"(气泡)
  return (
    <div style={S.empty} data-testid="chat-empty">
      {found ? <MessageCircleIcon size={EMPTY_ICON} /> : <RadarIcon size={EMPTY_ICON} />}
      <p>{found ? t('chat.emptyPickDevice') : t('chat.emptySearching')}</p>
    </div>
  )
}

function Chat(props: {
  peer: string
  peerAlias: string
  online: boolean
  messages: UiMessage[]
  /** The message sent last from here; undefined when none was since the window opened */
  lastSentId: string | undefined
  progress: ProgressMap
  preparing: ReadonlySet<string>
}): JSX.Element {
  const { peer, peerAlias, online, messages, lastSentId, progress, preparing } = props
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [dragging, setDragging] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  // 滚到最新。**不能只在消息条数变化时滚一次**:滚完之后气泡还会继续长高——图片气泡
  // 要等缩略图加载完(占位 div 换成 <img>、像素到位)、文件气泡要渲出进度条。那样滚到的
  // 是"旧的底部",新内容留在视口下方(即"发文件和图片时不滚到最新";文本气泡高度当场
  // 确定,所以一直正常)。
  //
  // 关键:"用户是否在底部"必须在**内容长高之前**记录。若等观察到长高再算,那时正因为
  // 这次长高而离底部很远,守卫会把自己否掉——第一版就栽在这里,实测不生效。
  // 故用 ref 记状态,只由**用户的滚动动作**更新:内容长高不触发 scroll 事件(scrollTop
  // 未变),所以不会污染该状态。
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const [hasNewBelow, setHasNewBelow] = useState(false)
  // The first message drawn while the user is scrolled up (firstDrawn); the scroll handler reads what is drawn now
  const [from, setFrom] = useState<string | null>(null)
  const first = firstDrawn(messages, from)
  const drawnRef = useRef({ messages, first })
  drawnRef.current = { messages, first }

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    stickRef.current = true
    setAtBottom(true)
    setHasNewBelow(false)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const sync = (): void => {
      const stuck = shouldStickToBottom(el.scrollTop, el.clientHeight, el.scrollHeight)
      stickRef.current = stuck
      setAtBottom(stuck)
      if (stuck) setHasNewBelow(false) // 滚回底部即视为已看到
      const { messages, first } = drawnRef.current
      const earlier = !stuck && first > 0 && el.scrollTop < el.clientHeight
      // Messages added above leave what the user sees in its place (scroll anchoring), except at the very top
      if (earlier && el.scrollTop === 0) el.scrollTop = 1
      setFrom(stuck ? null : (messages[earlier ? earlierDrawn(messages, first) : first]?.id ?? null))
    }
    const repin = (): void => {
      if (stickRef.current) el.scrollTo({ top: el.scrollHeight })
    }
    el.addEventListener('scroll', sync, { passive: true })
    // MutationObserver 覆盖"占位换成 img""进度条出现"这类 DOM 变化;
    // capture 阶段的 load 覆盖 <img> 像素到位(load 事件不冒泡,必须用捕获)。
    const mo = new MutationObserver(repin)
    mo.observe(el, { childList: true, subtree: true, attributes: true })
    el.addEventListener('load', repin, true)
    return () => {
      el.removeEventListener('scroll', sync)
      el.removeEventListener('load', repin, true)
      mo.disconnect()
    }
  }, [])

  // 新消息到达:自己发的无条件滚;收到的只在已贴底时滚,否则只亮"有新消息"圆点,
  // 不打断正在翻历史的用户(判据见 shouldAutoScrollOnNewMessage)。
  const last = messages.at(-1)
  const seenSentRef = useRef(lastSentId)
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !last) return
    // Messages are drawn several at a time, so a received one may be the last although the user has just sent one before it
    const sentNow = lastSentId !== seenSentRef.current
    seenSentRef.current = lastSentId
    if (shouldAutoScrollOnNewMessage(sentNow ? 'sent' : 'recv', stickRef.current)) {
      stickRef.current = true
      setAtBottom(true)
      setHasNewBelow(false)
      el.scrollTo({ top: el.scrollHeight })
    } else {
      setHasNewBelow(true)
    }
    // 依赖只取最后一条的 id:同一条消息的状态更新(pending→done)不该再次触发滚动;
    // 取条数的话,窗口丢掉旧消息(MessageList)也会触发,把正在翻历史的用户拉到底部
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [last?.id])

  const sendText = useCallback(async () => {
    const trimmed = text.trim()
    if (!trimmed) return
    setText('')
    await window.transfer.sendText({ peerFp: peer, text: trimmed })
  }, [text, peer])

  const sendPaths = useCallback(
    async (paths: string[]) => {
      if (paths.length) await window.transfer.sendFiles({ peerFp: peer, filePaths: paths })
    },
    [peer]
  )

  const pickAndSend = useCallback(async () => {
    sendPaths(await window.transfer.pickFiles())
  }, [sendPaths])

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDragging(false)
      // §12.4:必须传原始 File 给 preload 的 getFilePaths(不能克隆/过 IPC)
      const files = Array.from(e.dataTransfer.files)
      if (files.length) sendPaths(window.transfer.getFilePaths(files))
    },
    [sendPaths]
  )

  // 粘贴文件或剪贴板图片直接发送,其余放行正常文本粘贴。
  // 在文件管理器里复制的文件有磁盘路径,发原文件;它优先于图片,因为复制的图片文件两者都算。
  // 没有路径的图片(截图、网页里复制的图)→ 全部发送,经 File→ArrayBuffer→Uint8Array 过 IPC(同 overlay 导出范例)。
  const onPaste = useCallback(
    (e: React.ClipboardEvent) => {
      const paths = window.transfer.getFilePaths(Array.from(e.clipboardData.files))
      if (paths.length > 0) {
        e.preventDefault() // 否则文件名会作为文字贴进输入框
        void sendPaths(paths)
        return
      }
      const items = Array.from(e.clipboardData.items)
      const imgs = pickImageItemIndices(items)
        .map((i) => items[i].getAsFile())
        .filter((f): f is File => f !== null)
      if (imgs.length === 0) return // 非图片:放行默认文本粘贴
      e.preventDefault()
      for (const file of imgs) {
        void file
          .arrayBuffer()
          .then((buf) => window.transfer.sendImage({ peerFp: peer, png: new Uint8Array(buf) }))
          .catch((err) => console.error('[paste] 发送粘贴图片失败', err))
      }
    },
    [peer, sendPaths]
  )

  return (
    <div style={S.chat}>
      <div style={S.chatHeader}>
        {peerAlias}
        {!online && <span style={S.offlineTag}>{t('chat.offlineTag')}</span>}
      </div>
      <div
        ref={scrollRef}
        style={{ ...S.stream, ...(dragging ? S.streamDragging : {}) }}
        onDragOver={(e) => {
          e.preventDefault() // 必须,否则不触发 drop
          if (!dragging) setDragging(true)
        }}
        onDragLeave={(e) => {
          // 仅当离开整个区域(而非子元素间移动)才取消高亮
          if (e.currentTarget === e.target) setDragging(false)
        }}
        onDrop={onDrop}
      >
        {messages.length === 0 && <div style={S.hint}>{t('chat.noMessages')}</div>}
        {messages.slice(first).map((m) => (
          <Bubble key={m.id} msg={m} prog={progress[m.id]} preparing={preparing.has(m.id)} />
        ))}
        {dragging && <div style={S.dropHint}>{t('chat.dropHint')}</div>}
        {!atBottom && (
          <button
            className="tf-jump-btn"
            onClick={jumpToBottom}
            style={S.jumpBtn}
            title={t('chat.jumpToLatest')}
            aria-label={t('chat.jumpToLatest')}
          >
            <ChevronDownIcon size={18} />
            {hasNewBelow && <span style={S.jumpDot} />}
          </button>
        )}
      </div>
      <div style={S.inputBar}>
        <button
          onClick={() => window.transfer.beginShot()}
          style={S.inputIconBtn}
          title={t('chat.captureTitle')}
        >
          <CameraIcon size={19} />
        </button>
        <button
          onClick={pickAndSend}
          style={{ ...S.inputIconBtn, marginLeft: -6 }}
          title={t('chat.sendFileTitle')}
        >
          <PaperclipIcon size={19} />
        </button>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            // 中文输入法组字中按 Enter 是"确认选词",不是发送。
            // e.nativeEvent.isComposing 在 IME 组字期间为 true,此时不发送。
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              sendText()
            }
          }}
          placeholder={t('chat.inputPlaceholder')}
          rows={1}
          style={S.textarea}
        />
        <button className="tf-btn" onClick={sendText} disabled={!text.trim()} style={S.sendBtn}>
          <SendIcon size={16} />
        </button>
      </div>
    </div>
  )
}

/** 已接收文件下载列表(§12.5) */
function Downloads(): JSX.Element {
  const { t } = useI18n()
  const [files, setFiles] = useState<UiMessage[]>([])
  useEffect(() => {
    const reload = (): void => {
      window.transfer.listReceivedFiles().then(setFiles)
    }
    reload()
    // 仅当"接收文件落盘完成"(recv+file+done)才重拉,避免任意 upsert 刷爆 IPC/查询(3-B)
    const offMessage = window.transfer.onMessageUpserted((m) => {
      if (m.direction === 'recv' && m.type === 'file' && m.status === 'done') reload()
    })
    // The list names each sender by its alias (device-alias::REQ-002/AC-02) and saving or clearing an alias
    // pushes the device list, so the page reloads on that push to follow the change without being reopened
    // (device-alias::REQ-002/AC-03)
    const offDevices = window.transfer.onDevicesUpdated(reload)
    return () => {
      offMessage()
      offDevices()
    }
  }, [])
  return (
    <div style={S.chat}>
      <div style={S.chatHeader}>{t('downloads.title')}</div>
      <div style={{ ...S.stream, gap: 0 }}>
        {files.length === 0 && <div style={S.hint}>{t('downloads.empty')}</div>}
        {files.map((f) => (
          <div key={f.id} className="tf-row" style={S.dlRow}>
            <div style={S.fileIcon}>{fileTypeIcon(f.fileName)}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={S.dlName} title={f.fileName ?? ''}>
                {f.fileName}
              </div>
              <div style={S.dlMeta}>
                {f.fileSize != null ? fmtSize(f.fileSize) : ''} ·{' '}
                {t('downloads.from', { alias: f.peerAlias ?? '' })} ·{' '}
                <span data-testid="received-file-time">{fmtDateTime(f.createdAt)}</span>
              </div>
            </div>
            <button
              className="tf-btn"
              style={S.openBtn}
              onClick={() => window.transfer.showInFolder(f.id)}
            >
              {t('common.openFolder')}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

/** Drawn anew only when its own message changes: the window draws for each unread message, hundreds a second when flooded */
const Bubble = memo(function Bubble({
  msg,
  prog,
  preparing
}: {
  msg: UiMessage
  prog?: ProgressMap[string]
  preparing: boolean
}): JSX.Element {
  const { t } = useI18n()
  const own = msg.direction === 'sent'
  return (
    <div style={{ ...S.bubbleRow, justifyContent: own ? 'flex-end' : 'flex-start' }}>
      <div
        className={msg.type === 'text' ? 'tf-text-msg' : undefined}
        style={{ ...S.bubble, ...(own ? S.bubbleOwn : S.bubbleOther) }}
        data-testid="message"
      >
        {msg.type === 'text' ? (
          <div style={S.text}>{textParts(msg.content ?? '')}</div>
        ) : (
          <FileBubble msg={msg} prog={prog} own={own} />
        )}
        {canResend(msg) && (
          <div>
            <button
              className="tf-btn"
              style={S.openBtn}
              data-testid="resend"
              onClick={() => void window.transfer.resendMessage(msg.id)}
            >
              {t('chat.resend')}
            </button>
          </div>
        )}
        <div style={msg.type === 'text' ? { ...S.meta, ...S.metaRow } : S.meta}>
          <span>
            {preparing ? t('chat.status.preparing') : statusLabel(t, msg)} · <span data-testid="message-time">{fmtTime(msg.createdAt)}</span>
          </span>
          {msg.type === 'text' && <CopyTextButton text={msg.content ?? ''} />}
        </div>
      </div>
    </div>
  )
})

/** transfer-chat::US-002: copies a text message's whole text; when it shows is theme.css's .tf-copy-btn */
function CopyTextButton({ text }: { text: string }): JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const flash = useRef(makeFlash(setCopied)).current
  useEffect(() => () => flash.stop(), [flash])
  return (
    <button
      className="tf-icon-btn tf-copy-btn"
      style={S.copyBtn}
      data-testid="copy-text"
      title={t('menu.copy')}
      aria-label={t('menu.copy')}
      onClick={() => void navigator.clipboard.writeText(text).then(flash.trigger, () => {})}
    >
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  )
}

/** 文件类型图标尺寸(px):承载它的 30×30 圆角块见 S.fileIcon / S.fileIconOwn */
const FILE_ICON = 17

/**
 * The icon for a file name, chosen by its extension (transfer-chat::REQ-011/AC-01). Purely decorative: a name
 * that matches nothing gets the plain file icon.
 *
 * Every icon comes from Lucide's `file-*` family, so a list of files reads evenly. PDF has no glyph of its own
 * (transfer-chat::REQ-011/AC-02): Lucide has none, the family has no second suitable shape, and borrowing one
 * from another family would break the family's unity.
 */
function fileTypeIcon(name: string | null): JSX.Element {
  // A name with no dot has no extension, so the whole name is never read as one
  const fileName = name ?? ''
  const dot = fileName.lastIndexOf('.')
  const ext = dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase()
  if (/^(png|jpg|jpeg|gif|webp|heic|bmp|svg)$/.test(ext)) return <FileImageIcon size={FILE_ICON} />
  if (/^(mp4|mov|avi|mkv|webm)$/.test(ext)) return <FileVideoIcon size={FILE_ICON} />
  if (/^(mp3|wav|flac|aac|m4a)$/.test(ext)) return <FileAudioIcon size={FILE_ICON} />
  if (/^(pdf)$/.test(ext)) return <FileTextIcon size={FILE_ICON} />
  if (/^(zip|rar|7z|tar|gz|dmg|pkg|exe|msi)$/.test(ext)) return <FileArchiveIcon size={FILE_ICON} />
  if (/^(doc|docx|txt|md|rtf)$/.test(ext)) return <FileTextIcon size={FILE_ICON} />
  if (/^(xls|xlsx|csv)$/.test(ext)) return <FileSheetIcon size={FILE_ICON} />
  return <FileIcon size={FILE_ICON} />
}

function FileBubble({
  msg,
  prog,
  own
}: {
  msg: UiMessage
  prog?: ProgressMap[string]
  own: boolean
}): JSX.Element {
  const { t } = useI18n()
  const respondable = canRespond(msg)
  const canOpen = msg.status === 'done' && msg.filePath
  // A text sent as a file that did not arrive: its .txt is the only copy of the text, so it gets the
  // same button. Only main knows whether the message is such a file and whether it is still there.
  const [unfinishedTextFile, setUnfinishedTextFile] = useState(false)
  useEffect(() => {
    if (msg.type !== 'file' || msg.direction !== 'sent' || msg.status === 'done') {
      setUnfinishedTextFile(false)
      return
    }
    let current = true
    void window.transfer.canShowUnfinishedTextFile(msg.id).then((ok) => {
      if (current) setUnfinishedTextFile(ok)
    })
    return () => {
      current = false
    }
  }, [msg.id, msg.type, msg.direction, msg.status])
  // 传输中(pending/accepted)且有进度 → 百分比进度条(§12.3)
  const transferring = isTransferring(msg.status)
  const waiting = msg.status === 'waiting'
  const pct = prog && prog.total > 0 ? Math.min(100, Math.round((prog.sent / prog.total) * 100)) : null
  const speed = prog ? fmtSpeed(prog.bps) : null
  // 图片消息(已完成落盘)尝试缩略图;解不开的由 ImageThumb 回退文件行
  const showThumb = canOpen && isImageFile(msg.fileName)
  /**
   * 用时。**图片消息不显示** —— 它传完变缩略图,那一支整个没有文件行,没有依附的位置;
   * 为它单独造一行不值得(2026-08-22 用户裁定)。失败照常显示:花掉的时间是事实。
   * 拿不到时长(升级前的老消息、重启后失去起点的)时 fmtDuration 返回 null,整个右端不出现。
   */
  // 传输中用进度帧带来的已用时间(每帧刷新,所以它会走);终态用落库定格的时长。
  // 两者同源(都是"从点发送/点接收算起"),所以传完的瞬间数字不会跳。
  const took = showThumb ? null : fmtDuration(prog ? prog.elapsedMs : msg.durationMs)
  return (
    <div data-testid="file-bubble">
      {showThumb ? (
        <ImageThumb msg={msg} />
      ) : (
        <div style={S.fileLine}>
          <div style={own ? S.fileIconOwn : S.fileIcon}>{fileTypeIcon(msg.fileName)}</div>
          {/* flex:1 让这块撑到气泡内容区右边缘 —— 用时因此与进度条、速度的右端对齐成一条竖线。
              用时必须放在**这块内部**:挂到文件行那一层会让它的宽度叠加在文件名的完整宽度之上
              (文件名 nowrap,按 max-content 撑开),把气泡额外撑长(实测 44px),且文件名越长框越长。 */}
          <div style={S.fileMeta}>
            <div style={S.fileName}>{msg.fileName}</div>
            <div style={S.sizeRow}>
              <span>{msg.fileSize != null ? fmtSize(msg.fileSize) : ''}</span>
              {took && <span style={S.took}>{took}</span>}
            </div>
          </div>
        </div>
      )}
      {/* A waiting file keeps its bar where it stopped and says it waits in place of the speed
          (transfer-chat::REQ-012/AC-01); without a progress frame (after a reload) only the words show */}
      {transferring && (pct !== null || waiting) && (
        <>
          {pct !== null && (
            <div style={own ? S.progWrapOwn : S.progWrap}>
              <div style={{ ...(own ? S.progBarOwn : S.progBar), width: `${pct}%` }} />
            </div>
          )}
          <div style={S.progRow}>
            <span>{pct !== null ? `${pct}%` : ''}</span>
            {/* 速度算不出来时该位留空(第一帧还没有可比的前帧),不显示 0 MB/s 误导 */}
            {waiting ? <span data-testid="file-waiting">{t('chat.waiting')}</span> : speed && <span>{speed}</span>}
          </div>
        </>
      )}
      {/* 接收确认按钮只出现在 recv(对方=灰底气泡),用中性描边按钮 */}
      {respondable && (
        <div style={S.actions}>
          <button
            className="tf-btn"
            style={S.acceptBtn}
            onClick={() =>
              msg.transferId && window.transfer.respond({ transferId: msg.transferId, accept: true })
            }
          >
            {t('common.accept')}
          </button>
          <button
            className="tf-btn"
            style={S.rejectBtn}
            onClick={() =>
              msg.transferId && window.transfer.respond({ transferId: msg.transferId, accept: false })
            }
          >
            {t('common.reject')}
          </button>
        </div>
      )}
      {/* Only a waiting file can be cancelled, on both sides (transfer-chat::REQ-012/AC-06) */}
      {waiting && (
        <button className="tf-btn" style={S.openBtn} onClick={() => void window.transfer.cancelFile(msg.id)}>
          {t('common.cancel')}
        </button>
      )}
      {(canOpen || unfinishedTextFile) && !showThumb && <ShowInFolderButton id={msg.id} />}
    </div>
  )
}

function ShowInFolderButton({ id }: { id: string }): JSX.Element {
  const { t } = useI18n()
  return (
    <button className="tf-btn" style={S.openBtn} onClick={() => window.transfer.showInFolder(id)}>
      {t('common.openFolder')}
    </button>
  )
}

/** Copies the file itself; the label changes for a moment once it is on the clipboard, which takes Windows about a second */
function CopyFileButton({ id }: { id: string }): JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const flash = useRef(makeFlash(setCopied)).current
  useEffect(() => () => flash.stop(), [flash])
  const label = (text: string, shown: boolean): JSX.Element => (
    <span style={{ gridArea: '1 / 1', visibility: shown ? 'visible' : 'hidden' }}>{text}</span>
  )
  return (
    <button
      className="tf-btn"
      style={{ ...S.openBtn, display: 'inline-grid' }}
      onClick={() => void window.transfer.copyFile(id).then((ok) => ok && flash.trigger())}
    >
      {/* Both labels take their place, so the button keeps its width */}
      {label(t('image.copyFile'), !copied)}
      {label(t('image.fileCopied'), copied)}
    </button>
  )
}

/**
 * An image message: its thumbnail, which a click opens at full size in the window. One that cannot be decoded shows its
 * file row instead, with buttons that open and copy the file itself (transfer-chat::REQ-019/AC-04).
 */
function ImageThumb({ msg }: { msg: UiMessage }): JSX.Element {
  const { t } = useI18n()
  const [thumb, setThumb] = useState<string | null | undefined>(undefined) // undefined=加载中
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null) // 菜单位置(右键或长按处)
  // Where the open menu is drawn; null until it has been measured (see the layout effect below)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [viewer, setViewer] = useState<Blob | null>(null) // the picture in the full-size view, while that is open
  const viewerImg = useRef<HTMLImageElement>(null)

  const openViewer = (): void => {
    window.transfer.getFullSizeImage(msg.id).then((image) => {
      if (image) setViewer(new Blob([image.bytes], { type: image.mime }))
    })
  }
  useLayoutEffect(() => {
    if (!viewer || !viewerImg.current) return
    const url = URL.createObjectURL(viewer)
    viewerImg.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [viewer])

  const openMenu = (at: { x: number; y: number }): void => {
    setMenuPos(null)
    setMenu(at)
  }
  // 缩略图、大图和文件行共用:右键或长按都开同一个菜单
  const menuTriggers = {
    ...useLongPress(openMenu),
    onContextMenu: (e: React.MouseEvent): void => {
      e.preventDefault()
      openMenu({ x: e.clientX, y: e.clientY })
    },
    // 长按开出菜单后鼠标还按着,再一动就会拖起图片
    onDragStart: (e: React.DragEvent): void => {
      if (menu) e.preventDefault()
    }
  }

  // 弹层打开时 Esc 关闭,开着的菜单一并关
  useEffect(() => {
    if (!viewer) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      setMenu(null)
      setViewer(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewer])

  useEffect(() => {
    let alive = true
    window.transfer.getThumbnail(msg.id).then((d) => {
      if (alive) setThumb(d)
    })
    return () => {
      alive = false
    }
  }, [msg.id])

  // Place the menu once its size is known, before it is painted: it is first rendered hidden at the
  // window's top-left, where nothing narrows it, then flipped and clamped to stay whole inside the
  // window (spec transfer-chat REQ-002)
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!menu || !el) return
    // the exact (fractional) size: offsetWidth rounds, which let a flipped menu overlap the pointer
    const { width, height } = el.getBoundingClientRect()
    setMenuPos(placeMenu(menu, { width, height }, { width: window.innerWidth, height: window.innerHeight }))
  }, [menu])

  // 菜单打开时,点别处/滚动关闭
  // A right-click anywhere closes it too, so right-clicking another image leaves one menu, not two
  // (spec transfer-chat group I). It runs in the capture phase, before this image's own handler, which
  // re-opens the menu when the right-click is on this image again.
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('contextmenu', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('contextmenu', close, true)
    }
  }, [menu])

  const closeAnd = (act: () => unknown) => (): void => {
    setMenu(null)
    void act()
  }
  // A picture that cannot be decoded has no pixels to copy: its menu copies the file
  const menuItems: Array<[label: string, act: () => unknown]> = [
    thumb === null
      ? [t('image.copyFile'), () => window.transfer.copyFile(msg.id)]
      : [t('image.copyImage'), () => window.transfer.copyImage(msg.id)],
    [t('image.saveImage'), () => window.transfer.saveImageAs(msg.id)],
    [t('image.openWithSystem'), () => window.transfer.openFile(msg.id)]
  ]
  const menuBox = menu && (
    <div
      ref={menuRef}
      style={{
        ...S.imgMenu,
        left: menuPos?.left ?? 0,
        top: menuPos?.top ?? 0,
        visibility: menuPos ? undefined : 'hidden'
      }}
      onClick={(e) => e.stopPropagation()}
      data-testid="img-menu"
    >
      {menuItems.map(([label, act]) => (
        <div key={label} className="tf-row" style={S.imgMenuItem} onClick={closeAnd(act)}>
          {label}
        </div>
      ))}
    </div>
  )

  if (thumb === null) {
    return (
      <>
        <div style={S.fileLine} data-testid="image-file-row" {...menuTriggers}>
          <div style={S.fileIcon}>{fileTypeIcon(msg.fileName)}</div>
          <div style={{ minWidth: 0 }}>
            <div style={S.fileName}>{msg.fileName}</div>
            {msg.fileSize != null && <div style={S.fileSize}>{fmtSize(msg.fileSize)}</div>}
          </div>
        </div>
        <div style={S.fileButtons}>
          <button className="tf-btn" style={S.openBtn} onClick={() => void window.transfer.openFile(msg.id)}>
            {t('image.open')}
          </button>
          <CopyFileButton id={msg.id} />
          <ShowInFolderButton id={msg.id} />
        </div>
        {menuBox}
      </>
    )
  }
  // 加载中:占位(保持文件名,避免闪)
  if (thumb === undefined) {
    return <div style={S.thumbLoading}>{msg.fileName}</div>
  }
  return (
    <>
      <img
        src={thumb}
        style={S.thumb}
        onClick={openViewer}
        {...menuTriggers}
        title={t('image.thumbTitle')}
        alt={msg.fileName ?? ''}
      />
      {viewer && (
        // 菜单开着时,点一下只关菜单(由上面的 window 监听关)
        <div style={S.lightbox} onClick={() => !menu && setViewer(null)} data-testid="image-viewer">
          <img ref={viewerImg} style={S.lightboxImg} {...menuTriggers} alt={msg.fileName ?? ''} />
        </div>
      )}
      {menuBox}
    </>
  )
}

/**
 * 截图快捷键录制:显示当前键;点输入框进"按下快捷键…"态,捕获组合键。
 * 捕获到合法 accelerator 即调 setShortcut 立即生效(成功即显示,失败红字提示,无需额外保存)。
 * Esc / 失焦退出录制,不改键。
 * When the system refused the saved combination at startup (another application holds it), Settings shows the notice
 * of a refused change from the moment it opens, until a combination that registers is set; a message the section
 * shows itself (the choosing guidance, a refused change) takes its place meanwhile (screenshot::REQ-001/AC-05).
 */
function ShortcutRecorder(): JSX.Element {
  const { t } = useI18n()
  const [accel, setAccel] = useState<string | null>(null) // 当前生效的键(null=加载中)
  const [recording, setRecording] = useState(false)
  const [hint, setHint] = useState<string | null>(null) // 提示(录制引导 / 冲突 / 非法)
  const [hintErr, setHintErr] = useState(false) // hint 是否红字(错误)
  const [conflict, setConflict] = useState(false) // the system refused the saved combination at startup

  useEffect(() => {
    window.transfer.getShortcut().then((s) => {
      setAccel(s.accel)
      setConflict(s.conflict)
    })
  }, [])

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (!recording) return
    e.preventDefault()
    e.stopPropagation()
    if (e.key === 'Escape') {
      setRecording(false)
      setHint(null)
      return
    }
    const info = {
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      key: e.key
    }
    const next = eventToAccelerator(info)
    if (!next) {
      // 未构成合法快捷键:给引导,继续等
      const reason = acceleratorRejectReason(info)
      setHintErr(false)
      setHint(
        reason === 'need-modifier'
          ? t('shortcut.hintNeedModifier')
          : reason === 'unsupported'
            ? t('shortcut.hintUnsupported')
            : t('shortcut.hintContinue')
      )
      return
    }
    // 合法 → 立即试生效
    setRecording(false)
    setHint(t('shortcut.saving'))
    setHintErr(false)
    window.transfer.setShortcut(next).then((r) => {
      if (r.ok) {
        setAccel(r.accel)
        setConflict(false)
        setHint(null)
      } else {
        setHintErr(true)
        setHint(r.reason === 'conflict' ? t('shortcut.errConflict') : t('shortcut.errInvalid'))
      }
    })
  }

  const showConflict = hint === null && conflict
  const shownHint = showConflict ? t('shortcut.errConflict') : hint
  const shownHintErr = showConflict || hintErr

  return (
    <div style={S.settingRow}>
      <span style={{ flexShrink: 0 }}>{t('shortcut.captureLabel')}</span>
      <button
        className="tf-btn"
        style={{ ...S.shortcutBox, ...(recording ? S.shortcutBoxRec : {}) }}
        onClick={() => {
          setRecording(true)
          setHint(t('shortcut.recordGuideEsc'))
          setHintErr(false)
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // 仅在"仍处录制态"时因失焦取消(清引导提示);已捕获后 setShortcut 的
          // 成功/冲突结果不能被 blur 清掉(捕获时已 setRecording(false),故用它区分)。
          if (recording) {
            setRecording(false)
            setHint(null)
          }
        }}
      >
        {recording ? t('shortcut.recordGuide') : (accel ?? '…')}
      </button>
      {shownHint && (
        <span style={{ ...S.shortcutHint, color: shownHintErr ? 'var(--danger)' : 'var(--muted)' }}>
          {shownHint}
        </span>
      )}
    </div>
  )
}

/**
 * The update button (app-update::REQ-001): there while an update is on its way, and a button only once it can be installed.
 */
function UpdateButton(props: { update: UpdateState; onInstall: () => void }): JSX.Element | null {
  const { t } = useI18n()
  const { phase, version, progress } = props.update
  if (!isUpdateInFlight(phase)) return null
  if (phase === 'ready') {
    const name = t('update.ready', { version: version ?? '' })
    return (
      <button
        className="tf-update-btn"
        data-testid="btn-update"
        style={{ ...S.updateBox, cursor: 'pointer' }}
        title={name}
        aria-label={name}
        onClick={props.onInstall}
      >
        <span className="tf-update-dot" style={S.updateDot}>
          <DownloadIcon size={12} />
        </span>
      </button>
    )
  }
  const downloading = phase === 'downloading'
  const name = downloading ? t('update.downloading', { percent: progress }) : t('update.installing')
  return (
    <span data-testid="btn-update" role="img" style={S.updateBox} title={name} aria-label={name}>
      <span className="tf-update-dot" style={S.updateDot}>
        {downloading ? (
          <ProgressRing percent={progress} />
        ) : (
          <span className="tf-update-spin">
            <LoaderCircleIcon size={13} />
          </span>
        )}
      </span>
    </span>
  )
}

/** A ring filled clockwise from the top; a drawing of the progress, not an icon */
function ProgressRing(props: { percent: number }): JSX.Element {
  const r = 7
  const length = 2 * Math.PI * r
  return (
    <svg width={14} height={14} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth={2.4}>
      <circle cx={9} cy={9} r={r} opacity={0.35} />
      <circle
        cx={9}
        cy={9}
        r={r}
        strokeLinecap="round"
        strokeDasharray={length}
        strokeDashoffset={length * (1 - props.percent / 100)}
        transform="rotate(-90 9 9)"
        style={{ transition: 'stroke-dashoffset 0.3s linear' }}
      />
    </svg>
  )
}

/** Asked before an install while a file has not finished (app-update::REQ-002); it covers Settings when that is open */
function InstallConfirm(props: { onCancel: () => void; onInstall: () => void }): JSX.Element {
  const { t } = useI18n()
  return (
    <div style={S.modalMask} data-testid="install-confirm-mask" onClick={props.onCancel}>
      <div
        role="alertdialog"
        aria-modal
        aria-labelledby="install-confirm-title"
        aria-describedby="install-confirm-body"
        style={S.confirm}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="install-confirm-title" style={S.confirmTitle}>
          {t('update.confirm.title')}
        </h3>
        <p id="install-confirm-body" style={S.confirmBody}>
          {t('update.confirm.body')}
        </p>
        <div style={S.modalActions}>
          <button autoFocus onClick={props.onCancel} style={S.btn}>
            {t('common.cancel')}
          </button>
          <button onClick={props.onInstall} style={{ ...S.btn, ...S.btnPrimary }}>
            {t('update.confirm.install')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** The Updates section of Settings (app-update::REQ-003, app-update::REQ-004, app-update::REQ-006). All of it takes effect at once, without Save */
function UpdatesSection(props: {
  updates: UpdatesView
  onSetAutoCheck: (on: boolean) => void
  onInstall: () => void
}): JSX.Element {
  const { t } = useI18n()
  const { copy, version, autoCheck, state } = props.updates
  const { action, enabled } = updateAction(state.phase)
  const line = updateLineText(props.updates)
  return (
    <section data-testid="updates-section">
      <div style={S.settingSectionTitle}>{t('settings.sectionUpdates')}</div>
      {copy === 'self' && (
        <>
          <label style={S.settingRow}>
            <input type="checkbox" checked={autoCheck} onChange={(e) => props.onSetAutoCheck(e.target.checked)} />
            {t('settings.update.auto')}
          </label>
          <div style={S.langHint}>{t('settings.update.autoHint')}</div>
        </>
      )}
      <div style={S.settingRow}>
        <span>{t('settings.update.currentVersion')}</span>
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>{version}</span>
      </div>
      {copy === 'self' && (
        <div style={{ ...S.receiveDirActions, alignItems: 'baseline' }}>
          <button
            className="tf-link-btn"
            style={{ flexShrink: 0 }}
            disabled={!enabled}
            onClick={() => (action === 'install' ? props.onInstall() : void window.transfer.checkForUpdates())}
          >
            {action === 'install' ? t('settings.update.installNow') : t('settings.update.checkNow')}
          </button>
          <span role="status" style={{ fontSize: 12, color: line?.danger ? 'var(--danger)' : 'var(--ink-2)' }}>
            {line && t(line.key, line.version === undefined ? undefined : { version: line.version })}
          </span>
        </div>
      )}
      {copy === 'store' && <div style={S.langHint}>{t('settings.update.byStore')}</div>}
      {copy === 'source' && <div style={S.langHint}>{t('settings.update.fromSource')}</div>}
    </section>
  )
}

function SettingsModal(props: {
  value: AutoAcceptSettings
  updates: UpdatesView | null
  /** A change asks for the Updates section to be scrolled into view; 0: Settings was opened as usual */
  updatesRequest: number
  onSetAutoCheck: (on: boolean) => void
  onInstallUpdate: () => void
  onClose: () => void
  onSave: (s: Partial<AutoAcceptSettings>) => void
}): JSX.Element {
  const { t, pref: langPref, setPref: setLangPref } = useI18n()
  const [enabled, setEnabled] = useState(props.value.enabled)
  const [mb, setMb] = useState(Math.round(props.value.maxBytes / (1024 * 1024)))
  const [recvDir, setRecvDir] = useState<ReceiveDirInfo | null>(null)
  /** 刚改过接收文件夹 → 提示旧文件仍在原处。只在本次开着设置页期间显示,不持久化 */
  const [justMoved, setJustMoved] = useState(false)
  const [offlineKeep, setOfflineKeep] = useState<number | null>(null)
  useEffect(() => {
    window.transfer.getReceiveDir().then(setRecvDir)
    window.transfer.getOfflineKeep().then(setOfflineKeep)
  }, [])
  // The Updates section is the last one, so the end of the rows shows it. Again once the receive folder is known: its
  // notice makes the rows above taller.
  const rowsRef = useRef<HTMLDivElement | null>(null)
  const rowsComplete = recvDir !== null && props.updates !== null
  useLayoutEffect(() => {
    const rows = rowsRef.current
    if (props.updatesRequest > 0 && rows) rows.scrollTop = rows.scrollHeight
  }, [props.updatesRequest, rowsComplete])
  return (
    <div style={S.modalMask} onClick={props.onClose}>
      <div style={S.settings} data-testid="settings" onClick={(e) => e.stopPropagation()}>
        <h3 style={S.settingsTitle}>{t('settings.title')}</h3>

        <div ref={rowsRef} style={S.settingsRows} data-testid="settings-rows">
          <div style={{ ...S.settingSectionTitle, marginTop: 0 }}>{t('settings.sectionReceive')}</div>
          <label style={S.settingRow}>
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            {t('settings.autoAcceptLabel')}
          </label>
          <label style={{ ...S.settingRow, opacity: enabled ? 1 : 0.5 }}>
            {t('settings.maxSizeLabel')}
            <input
              type="number"
              value={mb}
              disabled={!enabled}
              onChange={(e) => setMb(Math.max(0, Number(e.target.value)))}
              style={S.numInput}
            />
            MB
          </label>

          <div style={S.settingSectionTitle}>{t('settings.sectionStorage')}</div>
          <div style={S.storageRow}>
            <span style={S.storageLabel}>{t('settings.receiveDirLabel')}</span>
            {/*
              <bdi> 隔离文本方向。外层 storagePath 是 direction:rtl —— 那是为了让省略号落在
              **左边**(路径太长时省掉前缀、保留末尾的文件夹名,信息量在末尾)。代价是开头的 "/"
              属中性字符,会被双向算法重排到末尾,显示成 "Users/me/Downloads/"。
              包一层 bdi 让路径自成左到右段落,截断仍归外层管。
              改成整体左到右不行:省略号会跟着跑到右边,把末尾文件夹名截掉。
            */}
            <span style={S.storagePath} title={recvDir?.path ?? ''}>
              <bdi>{recvDir?.path ?? '…'}</bdi>
            </span>
            <button
              className="tf-icon-btn"
              data-testid="btn-open-receive-dir"
              style={S.storageIconBtn}
              title={t('settings.openFolderTitle')}
              onClick={() => window.transfer.openReceiveDir()}
            >
              <FolderOpenIcon size={15} />
            </button>
          </div>
          {/*
            三个操作都**立即生效**,不跟随本页的「保存」——与同页的语言、离线设备保留一致。
            「保存」只管自动接收开关与大小上限。
          */}
          <div style={S.receiveDirActions}>
            <button
              className="tf-link-btn"
              data-testid="btn-change-receive-dir"
              onClick={async () => {
                // changed 由 main 判定:只有它同时看得到改动前后的选择。
                // 在这儿比较展示路径也能得出近似答案,但那是第二处判定,会与 main 的口径漂移。
                const { info, changed } = await window.transfer.pickReceiveDir()
                setRecvDir(info)
                setJustMoved(changed)
              }}
            >
              {t('settings.receiveDir.change')}
            </button>
            {/* 已经是默认目录时不出现:那个按钮点了什么也不会发生 */}
            {recvDir && !recvDir.isDefault && (
              <button
                className="tf-link-btn"
                data-testid="btn-reset-receive-dir"
                onClick={async () => {
                  setRecvDir(await window.transfer.resetReceiveDir())
                  setJustMoved(false)
                }}
              >
                {t('settings.receiveDir.reset')}
              </button>
            )}
          </div>
          {recvDir?.notice && (
            <div style={S.receiveDirNotice} data-testid="receive-dir-notice">
              <TriangleAlertIcon size={14} />
              <div>
                <div style={S.receiveDirNoticeTitle}>{t('settings.receiveDir.noticeTitle')}</div>
                <div style={S.receiveDirNoticeBody}>{t('settings.receiveDir.noticeBody')}</div>
                <button
                  className="tf-link-btn tf-link-btn-warn"
                  data-testid="btn-dismiss-receive-dir-notice"
                  style={S.receiveDirDismiss}
                  onClick={async () => setRecvDir(await window.transfer.dismissReceiveDirNotice())}
                >
                  {t('settings.receiveDir.dismiss')}
                </button>
              </div>
            </div>
          )}
          {justMoved && (
            <div style={S.receiveDirMoved} data-testid="receive-dir-moved">
              {t('settings.receiveDir.movedNote')}
            </div>
          )}

          <div style={S.settingSectionTitle}>{t('settings.sectionShortcut')}</div>
          <ShortcutRecorder />

          <div style={S.settingSectionTitle}>{t('settings.sectionDiscovery')}</div>
          <div style={S.settingRow}>
            <span style={S.storageLabel}>{t('settings.offlineKeepLabel')}</span>
            <select
              value={offlineKeep ?? ''}
              disabled={offlineKeep === null}
              onChange={(e) => {
                const minutes = Number(e.target.value)
                setOfflineKeep(minutes)
                void window.transfer.setOfflineKeep(minutes).then(setOfflineKeep)
              }}
              style={S.langSelect}
            >
              {OFFLINE_KEEP_PRESETS.map((p) => (
                <option key={p.minutes} value={p.minutes}>
                  {t(p.labelKey as TKey)}
                </option>
              ))}
            </select>
          </div>
          <div style={S.langHint}>{t('settings.offlineKeepHint')}</div>

          <div style={S.settingSectionTitle}>{t('settings.sectionLanguage')}</div>
          <div style={S.settingRow}>
            <select
              value={langPref}
              onChange={(e) => setLangPref(e.target.value as LangPref)}
              style={S.langSelect}
            >
              <option value="system">{t('settings.lang.system')}</option>
              <option value="zh">{t('settings.lang.zh')}</option>
              <option value="en">{t('settings.lang.en')}</option>
            </select>
          </div>
          {langPref === 'system' && <div style={S.langHint}>{t('settings.lang.systemHint')}</div>}

          {props.updates && (
            <UpdatesSection
              updates={props.updates}
              onSetAutoCheck={props.onSetAutoCheck}
              onInstall={props.onInstallUpdate}
            />
          )}
        </div>

        <div style={{ ...S.modalActions, padding: '0 24px' }}>
          <button onClick={props.onClose} style={S.btn}>
            {t('common.cancel')}
          </button>
          <button
            onClick={() => props.onSave({ enabled, maxBytes: mb * 1024 * 1024 })}
            style={{ ...S.btn, ...S.btnPrimary }}
          >
            {t('common.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── helpers ──
/** failed 消息按 errorReason 给明确文案(映射表与兜底见 @shared/i18n/failed-label)。 */
function failedLabel(t: TFn<TKey>, reason: ErrorReason | null): string {
  return t(failedLabelKey(reason))
}
function statusLabel(t: TFn<TKey>, m: UiMessage): string {
  switch (m.status) {
    case 'pending':
      return m.direction === 'sent' ? t('chat.status.pendingSent') : t('chat.status.pendingRecv')
    // A sent file is stored as accepted while it is transferred (so that a restart tells it from one
    // still being asked, transfer-chat::REQ-012/AC-07); on screen it is still being sent.
    case 'accepted':
    case 'waiting':
      return m.direction === 'sent' ? t('chat.status.pendingSent') : t('chat.status.accepting')
    case 'sent':
      return t('chat.status.sent')
    case 'done':
      return m.direction === 'sent' ? t('chat.status.delivered') : t('chat.status.received')
    case 'rejected':
      return t('chat.status.rejected')
    case 'expired':
      return t('chat.status.expired')
    case 'failed':
      return failedLabel(t, m.errorReason)
    default: {
      // 无 default 兜底:MessageStatus 新增成员时此处编译报错,
      // 强制补上对应文案,而不是把状态原始字符串("paused" 之类)漏到界面上。
      const exhaustive: never = m.status
      return exhaustive
    }
  }
}
// language::REQ-004: both write in the system's region format, which the window's URL carries. The formatters are built on
// first use and kept: the locale is fixed for the life of the page.
let regionFormatsOfPage: RegionFormats | undefined
function pageFormats(): RegionFormats {
  regionFormatsOfPage ??= regionFormats(regionFormatFromSearch(window.location.search))
  return regionFormatsOfPage
}
function fmtTime(ts: number): string {
  return pageFormats().time.format(ts)
}
function fmtDateTime(ts: number): string {
  return pageFormats().dateTime.format(ts)
}
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// 静谧石墨中性 + Notion 紫:所有颜色走 CSS 变量(见 theme.css),字号小一档、边框细、留白从容。
const S: Record<string, React.CSSProperties> = {
  app: { display: 'flex', height: '100vh', color: 'var(--ink)', fontSize: 13 },
  sidebar: { width: 220, flexShrink: 0, borderRight: '1px solid var(--line)', background: 'var(--side)', display: 'flex', flexDirection: 'column', padding: '14px 12px', boxSizing: 'border-box', overflowY: 'auto' },
  brand: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 },
  brandName: { fontSize: 15, fontWeight: 640, letterSpacing: '-0.01em' },
  // background 不写在这里:它由 .tf-icon-btn 给(内联会压死该 class 的 :hover,见 theme.css)
  iconBtn: { border: 'none', fontSize: 14, cursor: 'pointer', color: 'var(--muted)', width: 26, height: 26, borderRadius: 7, display: 'grid', placeItems: 'center' },
  // The box of the icons beside it, so that they keep their places when it comes and goes. No background: the circle in it,
  // coloured by .tf-update-dot, is the button's look
  updateBox: { width: 26, height: 26, padding: 0, border: 0, background: 'none', display: 'grid', placeItems: 'center', cursor: 'default' },
  updateDot: { width: 20, height: 20, borderRadius: '50%', display: 'grid', placeItems: 'center' },
  self: { fontSize: 11, color: 'var(--muted)', margin: '3px 0 14px' },
  ownAddress: { marginTop: 1, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  devHeader: { fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--muted)', margin: '12px 4px 5px' },
  hint: { color: 'var(--muted)', fontSize: 12.5, padding: 8, lineHeight: 1.5 },
  devItem: { padding: '7px 9px', borderRadius: 8, cursor: 'pointer', marginBottom: 1 },
  devItemActive: { background: 'var(--accent-soft)', color: 'var(--accent)' },
  devItemOffline: { opacity: 0.5 },
  devName: { minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  devSub: { fontSize: 10.5, color: 'var(--muted)', marginTop: 1, paddingLeft: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  dot: { width: 7, height: 7, borderRadius: '50%', display: 'inline-block', flexShrink: 0 },
  unreadBadge: { flexShrink: 0, minWidth: 18, height: 18, padding: '0 5px', borderRadius: 9, background: 'var(--danger)', color: '#fff', fontSize: 11, fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', fontVariantNumeric: 'tabular-nums' },
  // 设备备注:行内编辑输入框 + 右键菜单(theme.css 变量,深浅色自适配)
  aliasInput: { flex: 1, minWidth: 0, font: 'inherit', fontWeight: 550, color: 'var(--ink)', background: 'var(--card)', border: '1px solid var(--line-strong)', borderRadius: 5, padding: '1px 5px', outline: 'none' },
  aliasInputError: { borderColor: 'var(--danger)' },
  aliasErr: { fontSize: 10.5, color: 'var(--danger)', marginTop: 2, paddingLeft: 14 },
  ctxMenu: { position: 'fixed', zIndex: 50, minWidth: 120, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 8, boxShadow: 'var(--shadow-md)', padding: 4 },
  ctxItem: { padding: '6px 10px', borderRadius: 5, cursor: 'pointer', fontSize: 13, color: 'var(--ink)' },
  ctxErr: { padding: '4px 10px', fontSize: 11, color: 'var(--danger)' },
  downloadsEntry: { padding: '7px 9px', borderRadius: 8, cursor: 'pointer', marginBottom: 8, fontSize: 12.5, fontWeight: 550, display: 'flex', alignItems: 'center', gap: 7 },
  main: { flex: 1, display: 'flex', minWidth: 0, background: 'var(--card)' },
  empty: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)', gap: 8 },
  chat: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 },
  chatHeader: { padding: '13px 18px', borderBottom: '1px solid var(--line)', fontWeight: 600, fontSize: 14, display: 'flex', alignItems: 'center', gap: 8 },
  offlineTag: { fontSize: 10.5, fontWeight: 450, color: 'var(--muted)', border: '1px solid var(--line)', borderRadius: 5, padding: '1px 7px' },
  stream: { flex: 1, overflowY: 'auto', padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 9, position: 'relative' },
  streamDragging: { outline: '2px dashed var(--accent)', outlineOffset: -8, background: 'var(--accent-soft)' },
  // 此处只放几何与定位;染色玻璃的底色/模糊/阴影/hover 在 theme.css 的 .tf-jump-btn
  // (内联样式优先级高于 class,底色若写这里会把 :hover 压住)。三处易踩的坑:
  // ① sticky 而非 absolute——absolute 的子元素在**可滚动容器内**相对内容盒定位,会跟着内容
  //    滚走(实测:往上翻后按钮消失在视口下方);sticky 才钉在视口。dropHint 同法。
  // ② 负 marginBottom 抵消自身高度,使它不在流中占位、纯浮于内容之上。
  // ③ flexShrink: 0 不能省——消息流是 flex column,内容溢出时会把按钮的高压扁成椭圆。
  jumpBtn: { position: 'sticky', bottom: 14, alignSelf: 'flex-end', flexShrink: 0, marginBottom: -36, marginRight: 4, width: 36, height: 36, borderRadius: '50%', display: 'grid', placeItems: 'center', color: 'var(--accent)', border: 0, cursor: 'pointer', padding: 0 },
  jumpDot: { position: 'absolute', top: 0, right: 0, width: 9, height: 9, borderRadius: '50%', background: 'var(--accent)', boxShadow: '0 0 0 2px var(--bg)' },
  dropHint: { position: 'sticky', bottom: 8, alignSelf: 'center', background: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent)', padding: '6px 16px', borderRadius: 18, fontSize: 12.5, pointerEvents: 'none', boxShadow: 'var(--shadow-md)' },
  bubbleRow: { display: 'flex' },
  bubble: { maxWidth: '74%', padding: '8px 12px', borderRadius: 14 },
  bubbleOwn: { background: 'var(--bubble-me)', color: 'var(--bubble-me-ink)', borderBottomRightRadius: 5 },
  bubbleOther: { background: 'var(--bubble-you)', color: 'var(--bubble-you-ink)', borderBottomLeftRadius: 5 },
  text: { fontSize: 13, lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
  meta: { fontSize: 9.5, opacity: 0.7, marginTop: 4 },
  /** A text message's meta line: status and time, then the copy button at its end (transfer-chat::US-002/AC-01) */
  metaRow: { display: 'flex', alignItems: 'center', gap: 6 },
  /** 16px box: the 26px iconBtn would make the 9.5px meta line taller. Background and opacity are .tf-copy-btn's */
  copyBtn: { width: 16, height: 16, padding: 0, margin: '-2px 0 -2px auto', border: 'none', borderRadius: 4, cursor: 'pointer', color: 'inherit', display: 'grid', placeItems: 'center', flexShrink: 0 },
  fileLine: { display: 'flex', alignItems: 'center', gap: 9 },
  // color 必须显式给:emoji 自带颜色,换成 SVG 后走 currentColor,不给会继承 --ink 变墨色
  // (theme.css 的既有配对:accent-soft 柔底 + accent 紫图标)。fontSize 是撑 emoji 用的,已失效。
  fileIcon: { width: 30, height: 30, borderRadius: 8, display: 'grid', placeItems: 'center', flexShrink: 0, background: 'var(--accent-soft)', color: 'var(--accent)' },
  // me 气泡是柔紫底,图标底不能再用同支柔紫(会糊),改用紫墨半透明:比气泡深一档、浅深底都可见
  fileIconOwn: { width: 30, height: 30, borderRadius: 8, display: 'grid', placeItems: 'center', flexShrink: 0, background: 'var(--own-wash)', color: 'var(--accent)' },
  fileName: { fontWeight: 560, fontSize: 12.5 },
  fileSize: { fontSize: 10.5, opacity: 0.65, marginTop: 1 },
  // flex:1 让这块撑到气泡内容区右边缘,用时的右端因此与进度条、速度对齐(见 FileBubble 注释)
  fileMeta: { flex: 1, minWidth: 0 },
  sizeRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 14,
    fontSize: 10.5,
    opacity: 0.65,
    marginTop: 1,
    fontVariantNumeric: 'tabular-nums'
  },
  // 等宽数字 + 不折行:时长每秒都在变,宽度一抖右端就左右摆
  took: { whiteSpace: 'nowrap', flexShrink: 0 },
  thumb: {
    display: 'block',
    maxWidth: 180,
    maxHeight: 240,
    borderRadius: 8,
    cursor: 'pointer',
    objectFit: 'cover'
  },
  thumbLoading: {
    minWidth: 100,
    padding: '18px 12px',
    fontSize: 11.5,
    color: 'var(--muted)',
    background: 'var(--track)',
    borderRadius: 8,
    textAlign: 'center'
  },
  imgMenu: {
    position: 'fixed',
    zIndex: 2001, // 盖过 lightbox:大图上也开这个菜单
    background: 'var(--card)',
    border: '1px solid var(--line)',
    borderRadius: 8,
    padding: 4,
    boxShadow: 'var(--shadow-md)',
    minWidth: 132
  },
  imgMenuItem: {
    padding: '7px 10px',
    fontSize: 12.5,
    borderRadius: 5,
    cursor: 'pointer',
    color: 'var(--ink)'
  },
  lightbox: {
    position: 'fixed',
    inset: 0,
    zIndex: 2000,
    background: 'rgba(0,0,0,0.85)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'zoom-out',
    padding: 32,
    boxSizing: 'border-box'
  },
  lightboxImg: {
    maxWidth: '100%',
    maxHeight: '100%',
    objectFit: 'contain',
    borderRadius: 4,
    boxShadow: '0 8px 40px rgba(0,0,0,0.5)'
  },
  progWrap: { position: 'relative', height: 5, background: 'var(--track)', borderRadius: 3, marginTop: 8, overflow: 'hidden' },
  progWrapOwn: { position: 'relative', height: 5, background: 'var(--own-wash)', borderRadius: 3, marginTop: 8, overflow: 'hidden' },
  progBar: { position: 'absolute', left: 0, top: 0, bottom: 0, background: 'var(--accent)', borderRadius: 3, transition: 'width 0.12s linear' },
  // 全柔紫方案:me 气泡里的填充条也用中等紫(和非 own 一致),柔底上够清楚
  progBarOwn: { position: 'absolute', left: 0, top: 0, bottom: 0, background: 'var(--accent)', borderRadius: 3, transition: 'width 0.12s linear' },
  // 左端百分比、右端速度。两端分居而不是串排:速度位数一变,串排会把百分比也推得左右晃
  progRow: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: 10,
    fontSize: 9.5,
    marginTop: 3,
    opacity: 0.85,
    fontVariantNumeric: 'tabular-nums'
  },
  dlRow: { display: 'flex', alignItems: 'center', gap: 12, padding: '11px 4px', borderBottom: '1px solid var(--line)' },
  dlName: { fontWeight: 550, fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  dlMeta: { fontSize: 10.5, color: 'var(--muted)', marginTop: 2, fontVariantNumeric: 'tabular-nums' },
  actions: { display: 'flex', gap: 7, marginTop: 8 },
  acceptBtn: { padding: '4px 13px', border: '1px solid var(--accent-soft)', borderRadius: 6, background: 'var(--accent-soft)', color: 'var(--accent)', cursor: 'pointer', fontSize: 11.5 },
  rejectBtn: { padding: '4px 13px', border: '1px solid var(--line-strong)', borderRadius: 6, background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', fontSize: 11.5 },
  openBtn: { marginTop: 8, padding: '4px 13px', border: '1px solid var(--line-strong)', borderRadius: 6, background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', fontSize: 11.5 },
  /** Each button brings its own space above, also in a second line */
  fileButtons: { display: 'flex', flexWrap: 'wrap', columnGap: 7 },
  inputBar: { display: 'flex', gap: 8, padding: '11px 14px', borderTop: '1px solid var(--line)', alignItems: 'flex-end' },
  // 截图/附件按钮:固定 34×34 盒子与输入框首行等高,grid 居中 SVG。inputBar 的 flex-end 下
  // 按钮盒底与 textarea 底对齐,图标又在盒内垂直居中 → 视觉上与输入框首行对齐。
  inputIconBtn: { width: 34, height: 34, border: 'none', background: 'none', cursor: 'pointer', opacity: 0.55, display: 'grid', placeItems: 'center', padding: 0, color: 'var(--ink)', flexShrink: 0 },
  textarea: { flex: 1, border: '1px solid var(--line-strong)', borderRadius: 10, padding: '8px 12px', fontSize: 13, resize: 'none', fontFamily: 'inherit', maxHeight: 120, background: 'var(--bg)', color: 'var(--ink)', outline: 'none' },
  sendBtn: { width: 34, height: 34, border: 'none', borderRadius: '50%', background: 'var(--accent-soft)', color: 'var(--accent)', cursor: 'pointer', fontSize: 14, display: 'grid', placeItems: 'center', flexShrink: 0 },
  // Above the full-size picture and its menu (2000, 2001): the application menu can open Settings over them
  modalMask: { position: 'fixed', inset: 0, zIndex: 2002, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(2px)' },
  // Settings: the title and the buttons stay, the rows between them scroll (app-update::REQ-003/AC-05). The scrollbar's 9px
  // come out of the rows' right padding and are kept free without a scrollbar too, so the rows never change their width.
  settings: { background: 'var(--card)', color: 'var(--ink)', borderRadius: 14, padding: '24px 0', width: 430, maxHeight: 'calc(100% - 32px)', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', border: '1px solid var(--line)', boxShadow: 'var(--shadow-md)' },
  settingsTitle: { margin: '0 0 16px', padding: '0 24px' },
  settingsRows: { overflowY: 'auto', scrollbarGutter: 'stable', padding: '0 15px 0 24px', minHeight: 0 },
  modalActions: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 },
  confirm: { background: 'var(--card)', color: 'var(--ink)', borderRadius: 14, padding: 24, width: 340, boxSizing: 'border-box', border: '1px solid var(--line)', boxShadow: 'var(--shadow-md)' },
  confirmTitle: { fontSize: 14, margin: '0 0 8px' },
  confirmBody: { margin: 0, lineHeight: 1.55, color: 'var(--ink-2)' },
  settingRow: { display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0', fontSize: 13 },
  settingSectionTitle: { fontSize: 12, fontWeight: 600, color: 'var(--muted)', letterSpacing: '0.03em', margin: '16px 0 4px' },
  storageRow: { display: 'flex', alignItems: 'center', gap: 6, margin: '8px 0', fontSize: 12 },
  storageLabel: { flexShrink: 0, color: 'var(--ink)' },
  storagePath: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--muted)', direction: 'rtl', textAlign: 'left' },
  // 同 iconBtn:background 归 .tf-icon-btn 管
  storageIconBtn: { flexShrink: 0, border: 'none', cursor: 'pointer', color: 'var(--muted)', width: 22, height: 22, borderRadius: 6, padding: 0, display: 'grid', placeItems: 'center' },
  // 接收文件夹的操作行与两个提示块。**不缩进**,左对齐到弹层内边距——与同页的 langHint 一致;
  // 标签宽度随语言变(中文「接收文件夹:」比英文 "Receive folder:" 窄),固定 px 缩进必错位。
  // 颜色与交互态归 .tf-link-btn(见 theme.css),这里只管几何。
  receiveDirActions: { display: 'flex', gap: 14, margin: '-2px 0 4px' },
  receiveDirNotice: { display: 'flex', gap: 7, margin: '6px 0 4px', padding: '8px 10px', borderRadius: 7, background: 'var(--warn-soft)', border: '1px solid var(--warn)', color: 'var(--warn)' },
  receiveDirNoticeTitle: { fontSize: 12, fontWeight: 600 },
  receiveDirNoticeBody: { fontSize: 11.5, marginTop: 2, opacity: 0.92, lineHeight: 1.45 },
  receiveDirDismiss: { marginTop: 5 },
  receiveDirMoved: { margin: '6px 0 4px', padding: '8px 10px', borderRadius: 7, fontSize: 11.5, lineHeight: 1.45, background: 'var(--accent-soft)', color: 'var(--ink-2)' },
  shortcutBox: { minWidth: 120, padding: '4px 12px', border: '1px solid var(--line-strong)', borderRadius: 6, background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', fontSize: 12, fontFamily: 'ui-monospace, monospace', textAlign: 'center' },
  shortcutBoxRec: { borderColor: 'var(--accent)', color: 'var(--accent)' },
  shortcutHint: { fontSize: 11, flex: 1, minWidth: 0 },
  langSelect: { padding: '4px 10px', border: '1px solid var(--line-strong)', borderRadius: 6, background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', fontSize: 12.5 },
  langHint: { fontSize: 11, color: 'var(--muted)', margin: '-2px 0 4px' },
  numInput: { width: 80, padding: '4px 8px', border: '1px solid var(--line-strong)', borderRadius: 6, background: 'var(--bg)', color: 'var(--ink)' },
  btn: { padding: '6px 16px', border: '1px solid var(--line-strong)', borderRadius: 8, background: 'var(--card)', color: 'var(--ink)', cursor: 'pointer', fontSize: 13 },
  btnPrimary: { border: '1px solid var(--accent-soft)', background: 'var(--accent-soft)', color: 'var(--accent)' }
}

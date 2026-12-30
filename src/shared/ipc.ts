// IPC 契约(main ↔ renderer,见 docs/DESIGN §8、§11.5)

import type { RemoteDevice } from './types'
import type { Message } from './message'
import type { InstallAnswer, UpdatesView } from './update'

// ── 消息(聊天流)UI 数据模型 ──
// 就是 shared/message 的 Message,别名只为在渲染侧保留习惯叫法。**刻意完全相同**:
// main 把 Message 原样过 IPC 送来,中间无转换,所以这里再手抄一份字段只会漂移
// (preload 那句 Promise<UiMessage[]> 是 any 断言,漏字段编译器不会报)。
// 若将来 UI 确实需要库里没有的字段,那时才拆开并引入映射函数。
export type UiMessage = Message

// ── 主 → 渲染 事件 channel ──
export const EVT = {
  devicesUpdated: 'devices:updated',
  /** 单条消息新增/状态变化(带完整 UiMessage) */
  messageUpserted: 'message:upserted',
  /** A message left the list: a failed one sent again, or a waiting one taken over by its resend (payload: its id) */
  messageRemoved: 'message:removed',
  /** 传输进度(不落库,§12.3) */
  progress: 'transfer:progress',
  /** Sent files start or stop being read for their hash before the request goes out (not stored, transfer-chat::REQ-017) */
  preparing: 'transfer:preparing',
  /** 截图:main → overlay,进入会话(带 shotId),overlay 按复位清单复位并拉背景 */
  shotShow: 'shot:show',
  /** 截图:main → overlay,会话结束,overlay 清空状态(回等待态,防下次 show 闪旧框) */
  shotHide: 'shot:hide',
  /** 主窗聚焦态变化(focus→true / blur→false):renderer 据此决定新消息是否计未读 */
  windowFocus: 'window:focus',
  /** 界面语言变化(setLanguage 后 main 广播 effective):所有 window 据此热切换,含常驻 overlay */
  languageChanged: 'language:changed',
  /** Something the user sees of the app update changed (carries the whole UpdatesView) */
  updatesChanged: 'updates:changed',
  /** Settings is to open at its Updates section; the window answers by taking the request (CMD.takeUpdatesRequest) */
  openUpdates: 'updates:open'
} as const

export interface PreparingPayload {
  messageIds: string[]
  preparing: boolean
}

export interface ProgressPayload {
  messageId: string
  sent: number
  total: number
  direction: 'send' | 'recv'
  /**
   * 传输**已用**毫秒数。由主进程算并随帧带过来 —— 起点(点发送/点接收那一刻)只有
   * 主进程知道,渲染层拿首帧时间自己算会漏掉发送前算摘要那段(大文件时那正是几十秒
   * "点了没反应"的时间,而用户要的口径恰好包含它)。拿不到起点时为 null。
   */
  elapsedMs: number | null
}

// ── 渲染 → 主 调用 channel ──
export const CMD = {
  getIdentity: 'device:getIdentity',
  /** This computer's addresses on the LAN, for the user to read (discovery::REQ-007) */
  getOwnAddresses: 'device:getOwnAddresses',
  setAlias: 'device:setAlias',
  setRemoteAlias: 'device:setRemoteAlias',
  listDevices: 'devices:list',
  pickFiles: 'dialog:pickFiles',
  // 聊天
  sendText: 'message:sendText',
  sendFiles: 'message:sendFiles',
  /** 发送剪贴板/内存里的图片(png buffer):main 落盘持久副本后走 sendFiles 链路 */
  sendImage: 'message:sendImage',
  respond: 'message:respond',
  /** Cancel a waiting file (transfer-chat::REQ-012/AC-06); a message that is not waiting is left as it is */
  cancelFile: 'message:cancelFile',
  /** Send a failed sent message again (transfer-chat::REQ-014): the failed one is removed, a new one is added */
  resendMessage: 'message:resend',
  listMessages: 'message:list',
  listReceivedFiles: 'message:listReceivedFiles',
  openFile: 'message:openFile',
  /** 在系统文件管理器中定位并高亮选中该文件(收到的文件"打开所在文件夹") */
  showInFolder: 'message:showInFolder',
  /** Whether "Show in Folder" is offered for a sent message that ended without arriving because it is a text sent as a file (its .txt is then the only copy of the text) */
  canShowUnfinishedTextFile: 'message:canShowUnfinishedTextFile',
  /** 取图片消息缩略图 dataURL(解不开返回 null → UI 回退文件行) */
  getThumbnail: 'message:getThumbnail',
  /** 图片"另存为":弹系统对话框把原图复制到用户选定位置,返回保存路径或 null(取消) */
  saveImageAs: 'message:saveImageAs',
  /** Copy an image message to the clipboard as an image (turned upright by its EXIF orientation); leaves the clipboard alone when the file can't be read or decoded */
  copyImage: 'message:copyImage',
  /** Copy a message's file itself to the clipboard, for an image that cannot be decoded; false when it is not there now */
  copyFile: 'message:copyFile',
  /** The picture for the full-size view (FullSizeImage): the file itself, or a picture made from it; null when there is none */
  getFullSizeImage: 'message:getFullSizeImage',
  getAutoAccept: 'settings:getAutoAccept',
  setAutoAccept: 'settings:setAutoAccept',
  /** 取接收文件夹的当前状态给设置页展示(展示路径已解符号链接 + 是否默认 + 有无未读告知) */
  getReceiveDir: 'settings:getReceiveDir',
  /** 打开**当前**接收文件夹(可能是用户自选的,不一定是系统下载目录) */
  openReceiveDir: 'settings:openReceiveDir',
  /** 弹系统选择器改接收文件夹;选中不可写的目录会被当场拒绝 */
  pickReceiveDir: 'settings:pickReceiveDir',
  /** 改回用系统下载目录 */
  resetReceiveDir: 'settings:resetReceiveDir',
  /** 清掉「已改回默认」的未读告知(用户点了「知道了」) */
  dismissReceiveDirNotice: 'settings:dismissReceiveDirNotice',
  /** 主题偏好读写(存 main 侧,避开 file:// 下 localStorage 慢) */
  getTheme: 'settings:getTheme',
  setTheme: 'settings:setTheme',
  /** 界面语言:读回 {pref,effective};写 pref 后回传新 {pref,effective}(effective 由 main 解析 system) */
  getLanguage: 'settings:getLanguage',
  setLanguage: 'settings:setLanguage',
  /** Screenshot shortcut: read its state (ShortcutState) / set a new one (the registration is tried; a refusal returns ok:false) */
  getShortcut: 'settings:getShortcut',
  setShortcut: 'settings:setShortcut',
  /** 离线设备保留时长(分钟,0=从不):取当前值 / 设新值(即时打通 registry,返归一化后的分钟) */
  getOfflineKeep: 'settings:getOfflineKeep',
  setOfflineKeep: 'settings:setOfflineKeep',
  /** 同步总未读数给 main(驱动 mac Dock 数字角标;0=隐藏) */
  setUnread: 'notify:setUnread',
  /** App update (docs/specs/app-update.md): the whole UpdatesView; later changes come as EVT.updatesChanged */
  getUpdates: 'updates:get',
  checkForUpdates: 'updates:check',
  /** (confirmed) → InstallAnswer: with a file unfinished, an unconfirmed click only gets `needsConfirmation` back */
  installUpdate: 'updates:install',
  /** The switch for automatic checks; takes effect at once */
  setAutoUpdateCheck: 'updates:setAutoCheck',
  /** Whether a request to open Settings at Updates is waiting; taking it ends it */
  takeUpdatesRequest: 'updates:takeRequest'
} as const

/** setShortcut 结果:ok 时 accel 为已生效的键;失败给原因(conflict=被占用,invalid=格式非法) */
export type SetShortcutResult =
  | { ok: true; accel: string }
  | { ok: false; reason: 'conflict' | 'invalid' }

/** The answer to getShortcut: `accel` is the saved combination; `conflict` is set when the system refused to register it
 *  at startup (another application holds it), which Settings tells the user. */
export interface ShortcutState {
  accel: string
  conflict: boolean
}

export type ThemePref = 'system' | 'light' | 'dark'

// 界面语言:偏好(存盘)与有效语言(渲染用)分离;system 由 main 解析成 effective。
export type { LangPref } from './i18n/resolve'
export type { Lang } from './i18n/t'
/** 语言 IPC 返回:pref=用户选的偏好,effective=实际生效语言(system 已解析) */
export type LangResult = { pref: import('./i18n/resolve').LangPref; effective: import('./i18n/t').Lang }

// ── 截图(overlay ↔ main)独立分组,避免 CMD 膨胀(见 docs/screenshot-feature §4.3)──
export const SHOT_CMD = {
  /** 主窗 setPeer 时同步当前 peerFp|null 给 main 缓存(决定"发聊天"可用性) */
  setActivePeer: 'shot:setActivePeer',
  /** 主窗 → main:从聊天区截图按钮触发一次会话(隐藏主窗再抓屏,与 F1 走同一守卫) */
  beginFromMain: 'shot:beginFromMain',
  /** overlay 拉背景位图 + display 信息 + 有无当前 peer(返回 ShotSource) */
  getShot: 'shot:getShot',
  /** (pngBuffer) → void;写进系统剪贴板(不落盘) */
  toClipboard: 'shot:toClipboard',
  /** (pngBuffer) → savedPath|null;直接写到用户选定路径(不经临时文件) */
  saveAs: 'shot:saveAs',
  /** (pngBuffer) → void;fire-and-forget,peer 从 main 缓存取,不由 overlay 传 */
  sendToChat: 'shot:sendToChat',
  /** overlay → main:结束会话,hide 遮罩窗回 idle */
  cancel: 'shot:cancel'
} as const

/** 截图背景位图 payload(getShot 返回);坐标换算规则见 docs/screenshot-feature §3.3/§4.5 */
export interface ShotSource {
  /** 本次会话 id(overlay 用作 React key 强制重挂,保证复位) */
  shotId: string
  /** 屏幕快照 PNG(物理像素)dataURL */
  dataUrl: string
  /** 位图物理尺寸(thumbnail.getSize() 实测) */
  bitmapW: number
  bitmapH: number
  /** display.size 逻辑尺寸 */
  displayW: number
  displayH: number
  /** = bitmapW/displayW、bitmapH/displayH(两轴各自算,非等比时不同) */
  ratioX: number
  ratioY: number
  /** display.rotation(0/90/180/270);≠0 时第一版走 scaleFactor 兜底 */
  rotation: number
  /** 有无当前聊天对象 → 决定"发聊天"按钮是否可用 */
  hasActivePeer: boolean
}

/** 按文件名扩展名判断是否图片(决定聊天里是否尝试显示缩略图)。 */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'svg'])
export function isImageFile(fileName: string | null): boolean {
  if (!fileName) return false
  const ext = fileName.split('.').pop()?.toLowerCase()
  return ext ? IMAGE_EXTS.has(ext) : false
}

/** A picture as the window shows it at full size, encoded in a format an <img> reads */
export interface FullSizeImage {
  mime: string
  bytes: Uint8Array<ArrayBuffer>
}

export interface IdentityInfo {
  alias: string
  fingerprint: string
}

export interface SendTextArgs {
  peerFp: string
  text: string
}

export interface SendFilesArgs {
  peerFp: string
  filePaths: string[]
}

export interface SendImageArgs {
  peerFp: string
  /** PNG 字节(结构化克隆过 IPC);main 落盘为持久 png 副本后走 sendFiles 发送 */
  png: Uint8Array
}

export interface RespondArgs {
  transferId: string
  accept: boolean
}

export interface ListMessagesArgs {
  limit?: number
  before?: number
}

export interface AutoAcceptSettings {
  enabled: boolean
  maxBytes: number
}

/** 接收文件夹的当前状态(设置页「接收文件夹」一行展示用) */
export interface ReceiveDirInfo {
  /**
   * 当前接收文件夹的**展示路径**——已解开符号链接。
   * 沙盒下 downloads 是指向真实 ~/Downloads 的符号链接,不解开会显示一串容器路径。
   */
  path: string
  /** 用的是不是系统下载目录。false 时设置页才出现「恢复默认」 */
  isDefault: boolean
  /** 有一条未读的「接收文件夹已改回默认」告知 */
  notice: boolean
}

/** 「更改…」的结果。changed 由 main 判定——只有它同时看得到改动前后的选择。 */
export interface PickReceiveDirResult {
  info: ReceiveDirInfo
  /**
   * 目录确实变了。用来决定要不要提示"旧文件仍在原处"——取消选择器、选了同一个目录、
   * 选中不可写被拒,这三种都是 false。
   */
  changed: boolean
}

export type { InstallAnswer, UpdatesView }
export type { RemoteDevice }

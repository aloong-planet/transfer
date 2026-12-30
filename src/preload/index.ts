import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  CMD,
  EVT,
  SHOT_CMD,
  type SendTextArgs,
  type SendFilesArgs,
  type SendImageArgs,
  type RespondArgs,
  type ListMessagesArgs,
  type AutoAcceptSettings,
  type FullSizeImage,
  type IdentityInfo,
  type UiMessage,
  type ProgressPayload,
  type PreparingPayload,
  type ShotSource,
  type ThemePref,
  type LangPref,
  type LangResult,
  type Lang,
  type ReceiveDirInfo,
  type PickReceiveDirResult,
  type SetShortcutResult,
  type ShortcutState,
  type InstallAnswer,
  type UpdatesView
} from '@shared/ipc'
import type { RemoteDevice } from '@shared/types'

const api = {
  getIdentity: (): Promise<IdentityInfo> => ipcRenderer.invoke(CMD.getIdentity),
  /** This computer's addresses on the LAN; none while it is on no network */
  getOwnAddresses: (): Promise<string[]> => ipcRenderer.invoke(CMD.getOwnAddresses),
  setAlias: (alias: string): Promise<void> => ipcRenderer.invoke(CMD.setAlias, alias),
  /** 设置远端设备备注(fingerprint→备注)。空串=删备注恢复默认名。返回 {ok} 供失败反馈。 */
  setRemoteAlias: (fingerprint: string, alias: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(CMD.setRemoteAlias, { fingerprint, alias }),
  listDevices: (): Promise<RemoteDevice[]> => ipcRenderer.invoke(CMD.listDevices),
  pickFiles: (): Promise<string[]> => ipcRenderer.invoke(CMD.pickFiles),
  /**
   * 拖入或粘贴的文件 → 真实路径(§12.4)。必须在 preload 对**原始** File 调 webUtils.getPathForFile;
   * 不能过 IPC/克隆(会丢磁盘背书→空串)。过滤掉空串(不来自磁盘,如截图、网页里复制的图)。
   */
  getFilePaths: (files: File[]): string[] =>
    files.map((f) => webUtils.getPathForFile(f)).filter((p) => p.length > 0),

  // 聊天
  sendText: (args: SendTextArgs): Promise<void> => ipcRenderer.invoke(CMD.sendText, args),
  sendFiles: (args: SendFilesArgs): Promise<void> => ipcRenderer.invoke(CMD.sendFiles, args),
  /** 发送剪贴板/内存里的图片(png 字节):main 落盘持久副本后走 sendFiles 链路 */
  sendImage: (args: SendImageArgs): Promise<void> => ipcRenderer.invoke(CMD.sendImage, args),
  respond: (args: RespondArgs): Promise<void> => ipcRenderer.invoke(CMD.respond, args),
  /** Send a failed sent message again: main removes it and sends a new one */
  resendMessage: (messageId: string): Promise<void> => ipcRenderer.invoke(CMD.resendMessage, messageId),
  listMessages: (args?: ListMessagesArgs): Promise<UiMessage[]> =>
    ipcRenderer.invoke(CMD.listMessages, args),
  listReceivedFiles: (args?: ListMessagesArgs): Promise<UiMessage[]> =>
    ipcRenderer.invoke(CMD.listReceivedFiles, args),
  openFile: (messageId: string): Promise<void> => ipcRenderer.invoke(CMD.openFile, messageId),
  /** Cancel a waiting file; the message's new state arrives as an update */
  cancelFile: (messageId: string): Promise<void> => ipcRenderer.invoke(CMD.cancelFile, messageId),
  /** 取图片消息缩略图 dataURL(拿不到返回 null,UI 回退文件行) */
  getThumbnail: (messageId: string): Promise<string | null> =>
    ipcRenderer.invoke(CMD.getThumbnail, messageId),
  /** 图片另存为(弹对话框复制原图到选定位置),返回保存路径或 null(取消) */
  saveImageAs: (messageId: string): Promise<string | null> =>
    ipcRenderer.invoke(CMD.saveImageAs, messageId),
  /** Copy the image to the clipboard (upright, pixels only); no result — copying gives no feedback */
  copyImage: (messageId: string): Promise<void> => ipcRenderer.invoke(CMD.copyImage, messageId),
  /** Copy the message's file itself to the clipboard; whether it is there now */
  copyFile: (messageId: string): Promise<boolean> => ipcRenderer.invoke(CMD.copyFile, messageId),
  /** The picture for the full-size view: the file itself, or a picture made from it (SVG, HEIC, one too large for the window); null when there is none */
  getFullSizeImage: (messageId: string): Promise<FullSizeImage | null> =>
    ipcRenderer.invoke(CMD.getFullSizeImage, messageId),
  getAutoAccept: (): Promise<AutoAcceptSettings> => ipcRenderer.invoke(CMD.getAutoAccept),
  setAutoAccept: (s: Partial<AutoAcceptSettings>): Promise<AutoAcceptSettings> =>
    ipcRenderer.invoke(CMD.setAutoAccept, s),
  /** 主题偏好读写(存 main 侧,避开 file:// 下 localStorage 慢) */
  getTheme: (): Promise<ThemePref> => ipcRenderer.invoke(CMD.getTheme),
  setTheme: (t: ThemePref): Promise<ThemePref> => ipcRenderer.invoke(CMD.setTheme, t),
  /** 界面语言:读回 {pref,effective};写 pref 后回传新 {pref,effective}(main 解析 system) */
  getLanguage: (): Promise<LangResult> => ipcRenderer.invoke(CMD.getLanguage),
  setLanguage: (pref: LangPref): Promise<LangResult> => ipcRenderer.invoke(CMD.setLanguage, pref),
  /** 截图快捷键:取当前 / 设新(设时 main 试注册,冲突返 ok:false) */
  getShortcut: (): Promise<ShortcutState> => ipcRenderer.invoke(CMD.getShortcut),
  setShortcut: (accel: string): Promise<SetShortcutResult> =>
    ipcRenderer.invoke(CMD.setShortcut, accel),
  getOfflineKeep: (): Promise<number> => ipcRenderer.invoke(CMD.getOfflineKeep),
  setOfflineKeep: (minutes: number): Promise<number> =>
    ipcRenderer.invoke(CMD.setOfflineKeep, minutes),
  /** 接收文件夹:取状态展示 / 打开 / 改 / 恢复默认 / 清告知。后三个**立即生效**,不跟随设置页的「保存」 */
  getReceiveDir: (): Promise<ReceiveDirInfo> => ipcRenderer.invoke(CMD.getReceiveDir),
  openReceiveDir: (): Promise<void> => ipcRenderer.invoke(CMD.openReceiveDir),
  /** 返回改动后的状态;用户取消选择器或选了不可写目录时,返回的状态与改动前一致 */
  pickReceiveDir: (): Promise<PickReceiveDirResult> => ipcRenderer.invoke(CMD.pickReceiveDir),
  resetReceiveDir: (): Promise<ReceiveDirInfo> => ipcRenderer.invoke(CMD.resetReceiveDir),
  dismissReceiveDirNotice: (): Promise<ReceiveDirInfo> =>
    ipcRenderer.invoke(CMD.dismissReceiveDirNotice),
  /** 在文件管理器中定位并选中收到的文件 */
  showInFolder: (messageId: string): Promise<void> => ipcRenderer.invoke(CMD.showInFolder, messageId),
  /** 发出去没送到的"长文本文件"消息(失败/被拒/过期)是否还该给"打开所在文件夹":文件还在 sent-texts 里 */
  canShowUnfinishedTextFile: (messageId: string): Promise<boolean> =>
    ipcRenderer.invoke(CMD.canShowUnfinishedTextFile, messageId),
  /** 同步总未读数给 main(驱动 mac Dock 数字角标) */
  setUnread: (total: number): Promise<void> => ipcRenderer.invoke(CMD.setUnread, total),

  // App update (docs/specs/app-update.md)
  getUpdates: (): Promise<UpdatesView> => ipcRenderer.invoke(CMD.getUpdates),
  checkForUpdates: (): Promise<void> => ipcRenderer.invoke(CMD.checkForUpdates),
  /** Installs the downloaded update, or answers that the user has to confirm first (pass `true` once they did) */
  installUpdate: (confirmed: boolean): Promise<InstallAnswer> => ipcRenderer.invoke(CMD.installUpdate, confirmed),
  setAutoUpdateCheck: (on: boolean): Promise<void> => ipcRenderer.invoke(CMD.setAutoUpdateCheck, on),
  /** Whether Settings is to open at the Updates section; asking takes the request */
  takeUpdatesRequest: (): Promise<boolean> => ipcRenderer.invoke(CMD.takeUpdatesRequest),

  // 事件订阅(返回取消函数)
  onDevicesUpdated: (cb: (devices: RemoteDevice[]) => void) => subscribe(EVT.devicesUpdated, cb),
  onMessageUpserted: (cb: (msg: UiMessage) => void) => subscribe(EVT.messageUpserted, cb),
  /** A message left the list (its id) */
  onMessageRemoved: (cb: (id: string) => void) => subscribe(EVT.messageRemoved, cb),
  onProgress: (cb: (p: ProgressPayload) => void) => subscribe(EVT.progress, cb),
  /** Sent files start or stop being prepared (transfer-chat::REQ-017) */
  onPreparing: (cb: (p: PreparingPayload) => void) => subscribe(EVT.preparing, cb),
  /** 主窗聚焦态变化(用于"正在看→不计未读") */
  onWindowFocus: (cb: (focused: boolean) => void) => subscribe(EVT.windowFocus, cb),
  /** 界面语言变化(main 广播 effective):所有 window 热切换,含常驻 overlay */
  onLanguageChanged: (cb: (lang: Lang) => void) => subscribe(EVT.languageChanged, cb),
  onUpdatesChanged: (cb: (view: UpdatesView) => void) => subscribe(EVT.updatesChanged, cb),
  onOpenUpdates: (cb: () => void) => subscribe(EVT.openUpdates, cb),

  // ── 截图(主窗同步 peer;overlay 用 shot 子分组,见 docs/screenshot-feature §4.1)──
  /** 主窗当前聊天对象变化时同步给 main(决定截图"发聊天"可用性) */
  setShotActivePeer: (peerFp: string | null): Promise<void> =>
    ipcRenderer.invoke(SHOT_CMD.setActivePeer, peerFp),

  /** 聊天区截图按钮:触发一次截图会话(main 隐藏主窗再抓屏,与 F1 等效) */
  beginShot: (): Promise<void> => ipcRenderer.invoke(SHOT_CMD.beginFromMain),

  shot: {
    /** overlay 拉背景位图 + display 信息 + 有无 peer(会话未就绪时为 null) */
    getShot: (): Promise<ShotSource | null> => ipcRenderer.invoke(SHOT_CMD.getShot),
    /** 复制到剪贴板(不落盘) */
    toClipboard: (png: Uint8Array): Promise<void> =>
      ipcRenderer.invoke(SHOT_CMD.toClipboard, png),
    /** 另存为(直写选定路径),返回保存路径或 null(取消) */
    saveAs: (png: Uint8Array): Promise<string | null> => ipcRenderer.invoke(SHOT_CMD.saveAs, png),
    /** 发到当前聊天(fire-and-forget,peer 由 main 缓存) */
    sendToChat: (png: Uint8Array): Promise<void> => ipcRenderer.invoke(SHOT_CMD.sendToChat, png),
    /** 结束会话(Esc/取消)→ main hide 遮罩窗 */
    cancel: (): Promise<void> => ipcRenderer.invoke(SHOT_CMD.cancel),
    /** 订阅"进入会话"(main → overlay,带 shotId) */
    onShow: (cb: (shotId: string) => void) => subscribe(EVT.shotShow, cb),
    /** 订阅"会话结束"(main → overlay:清空状态回等待态) */
    onHide: (cb: () => void) => subscribe(EVT.shotHide, cb)
  }
}

function subscribe(channel: string, cb: (payload: any) => void): () => void {
  const listener = (_e: unknown, payload: unknown): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('transfer', api)

export type TransferApi = typeof api

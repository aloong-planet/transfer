// The application menu (language::REQ-003/AC-05): Electron's default menu, rebuilt here so that it is worded in the
// interface language and can hold 检查更新… / Check for Updates… on macOS (app-update::US-003/AC-02). Each item keeps
// Electron's role, which gives it its action and its shortcut; only the words are ours.
import type { MenuItemConstructorOptions } from 'electron'
import type { TKey } from '@shared/i18n/dict'

type Item = MenuItemConstructorOptions

export interface MenuContext {
  t: (key: TKey) => string
  mac: boolean
  /** Asks for an update check; null in a copy that does not update itself, whose menu has no such item */
  checkForUpdates: (() => void) | null
}

const SEPARATOR: Item = { type: 'separator' }

export function appMenuTemplate({ t, mac, checkForUpdates }: MenuContext): Item[] {
  const item = (role: Item['role'], key: TKey): Item => ({ role, label: t(key) })

  const app: Item = {
    role: 'appMenu',
    label: 'Transfer',
    submenu: [
      item('about', 'menu.about'),
      ...(checkForUpdates ? [{ id: 'checkForUpdates', label: t('menu.checkForUpdates'), click: () => checkForUpdates() }] : []),
      SEPARATOR,
      item('services', 'menu.services'),
      SEPARATOR,
      item('hide', 'menu.hide'),
      item('hideOthers', 'menu.hideOthers'),
      item('unhide', 'menu.showAll'),
      SEPARATOR,
      item('quit', 'menu.quit')
    ]
  }
  const file: Item = {
    role: 'fileMenu',
    label: t('menu.file'),
    submenu: [mac ? item('close', 'menu.closeWindow') : item('quit', 'menu.exit')]
  }
  const editMac: Item[] = [
    item('pasteAndMatchStyle', 'menu.pasteAndMatchStyle'),
    item('delete', 'menu.delete'),
    item('selectAll', 'menu.selectAll'),
    SEPARATOR,
    {
      label: t('menu.substitutions'),
      submenu: [
        item('showSubstitutions', 'menu.showSubstitutions'),
        SEPARATOR,
        item('toggleSmartQuotes', 'menu.smartQuotes'),
        item('toggleSmartDashes', 'menu.smartDashes'),
        item('toggleTextReplacement', 'menu.textReplacement')
      ]
    },
    { label: t('menu.speech'), submenu: [item('startSpeaking', 'menu.startSpeaking'), item('stopSpeaking', 'menu.stopSpeaking')] }
  ]
  const edit: Item = {
    role: 'editMenu',
    label: t('menu.edit'),
    submenu: [
      item('undo', 'menu.undo'),
      item('redo', 'menu.redo'),
      SEPARATOR,
      item('cut', 'menu.cut'),
      item('copy', 'menu.copy'),
      item('paste', 'menu.paste'),
      ...(mac ? editMac : [item('delete', 'menu.delete'), SEPARATOR, item('selectAll', 'menu.selectAll')])
    ]
  }
  const view: Item = {
    role: 'viewMenu',
    label: t('menu.view'),
    submenu: [
      item('reload', 'menu.reload'),
      item('forceReload', 'menu.forceReload'),
      item('toggleDevTools', 'menu.toggleDevTools'),
      SEPARATOR,
      item('resetZoom', 'menu.actualSize'),
      item('zoomIn', 'menu.zoomIn'),
      item('zoomOut', 'menu.zoomOut'),
      SEPARATOR,
      item('togglefullscreen', 'menu.toggleFullScreen')
    ]
  }
  const window: Item = {
    role: 'windowMenu',
    label: t('menu.window'),
    submenu: [
      item('minimize', 'menu.minimize'),
      item('zoom', 'menu.zoom'),
      ...(mac ? [SEPARATOR, item('front', 'menu.bringAllToFront')] : [item('close', 'menu.close')])
    ]
  }
  const help: Item = { role: 'help', label: t('menu.help'), submenu: [] }
  return [...(mac ? [app] : []), file, edit, view, window, help]
}

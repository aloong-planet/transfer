// The application menu's words, order and roles (language::REQ-003/AC-05, app-update::US-003/AC-02). The expected values
// are the spec's table and, for the order and the roles, the default menu of Electron 35 (lib/browser/default-menu.ts and
// lib/browser/api/menu-item-roles.ts in its source). That the menu is really installed, and follows a change of language,
// is e2e/app-update.spec.ts's to show.
import { describe, expect, test, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { DICT } from '@shared/i18n/dict'
import { createT, type Lang } from '@shared/i18n/t'
import { appMenuTemplate } from './app-menu'

type Item = MenuItemConstructorOptions

const template = (lang: Lang, mac: boolean, checkForUpdates: (() => void) | null = null): Item[] =>
  appMenuTemplate({ t: createT(DICT, () => lang), mac, checkForUpdates })

const children = (item: Item): Item[] => (item.submenu ?? []) as Item[]

/** A menu as text: `label (role)` a line, `---` for a separator, two spaces deeper for a submenu */
const drawn = (items: Item[], depth = 0): string[] =>
  items.flatMap((item) => [
    '  '.repeat(depth) + (item.type === 'separator' ? '---' : `${item.label} (${item.role ?? item.id ?? 'none'})`),
    ...drawn(children(item), depth + 1)
  ])

const MAC_EN = `Transfer (appMenu)
  About Transfer (about)
  Check for Updates… (checkForUpdates)
  ---
  Services (services)
  ---
  Hide Transfer (hide)
  Hide Others (hideOthers)
  Show All (unhide)
  ---
  Quit Transfer (quit)
File (fileMenu)
  Close Window (close)
Edit (editMenu)
  Undo (undo)
  Redo (redo)
  ---
  Cut (cut)
  Copy (copy)
  Paste (paste)
  Paste and Match Style (pasteAndMatchStyle)
  Delete (delete)
  Select All (selectAll)
  ---
  Substitutions (none)
    Show Substitutions (showSubstitutions)
    ---
    Smart Quotes (toggleSmartQuotes)
    Smart Dashes (toggleSmartDashes)
    Text Replacement (toggleTextReplacement)
  Speech (none)
    Start Speaking (startSpeaking)
    Stop Speaking (stopSpeaking)
View (viewMenu)
  Reload (reload)
  Force Reload (forceReload)
  Toggle Developer Tools (toggleDevTools)
  ---
  Actual Size (resetZoom)
  Zoom In (zoomIn)
  Zoom Out (zoomOut)
  ---
  Toggle Full Screen (togglefullscreen)
Window (windowMenu)
  Minimize (minimize)
  Zoom (zoom)
  ---
  Bring All to Front (front)
Help (help)`

const WINDOWS_ZH = `文件 (fileMenu)
  退出 (quit)
编辑 (editMenu)
  撤销 (undo)
  重做 (redo)
  ---
  剪切 (cut)
  复制 (copy)
  粘贴 (paste)
  删除 (delete)
  ---
  全选 (selectAll)
显示 (viewMenu)
  重新加载 (reload)
  强制重新加载 (forceReload)
  切换开发者工具 (toggleDevTools)
  ---
  实际大小 (resetZoom)
  放大 (zoomIn)
  缩小 (zoomOut)
  ---
  切换全屏 (togglefullscreen)
窗口 (windowMenu)
  最小化 (minimize)
  缩放 (zoom)
  关闭 (close)
帮助 (help)`

/** The words Windows does not show, and the check item */
const MAC_ONLY_ZH = [
  '关于 Transfer',
  '检查更新…',
  '服务',
  '隐藏 Transfer',
  '隐藏其他',
  '全部显示',
  '退出 Transfer',
  '关闭窗口',
  '粘贴并匹配样式',
  '替换',
  '显示替换',
  '智能引号',
  '智能破折号',
  '文本替换',
  '语音',
  '开始朗读',
  '停止朗读',
  '前置全部窗口'
]

describe('the application menu', () => {
  test('macOS, in English', () => {
    expect(drawn(template('en', true, () => {})).join('\n')).toBe(MAC_EN)
  })

  test('macOS, in Chinese', () => {
    const labels = drawn(template('zh', true, () => {})).map((line) => line.trim().replace(/ \(\w+\)$/, ''))
    expect(labels).toEqual(expect.arrayContaining(MAC_ONLY_ZH))
  })

  test('Windows, in Chinese', () => {
    expect(drawn(template('zh', false)).join('\n')).toBe(WINDOWS_ZH)
  })

  test('Windows, in English: the words macOS does not show', () => {
    const [file, , , window] = template('en', false)
    expect(children(file!).map((item) => item.label)).toEqual(['Exit'])
    expect(children(window!).map((item) => item.label)).toEqual(['Minimize', 'Zoom', 'Close'])
  })

  test('Check for Updates… asks for a check, and is absent in a copy that does not update itself', () => {
    const checkForUpdates = vi.fn()
    const item = children(template('en', true, checkForUpdates)[0]!).find((i) => i.id === 'checkForUpdates')
    ;(item!.click as () => void)()
    expect(checkForUpdates).toHaveBeenCalledOnce()

    expect(drawn(template('en', true)).join('\n')).toBe(MAC_EN.replace('  Check for Updates… (checkForUpdates)\n', ''))
  })
})

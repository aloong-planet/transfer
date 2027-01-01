// App updates end to end (docs/specs/app-update.md): what only the running app can show, namely that the lifecycle in the main
// process reaches the sidebar, Settings and the application menu, and that a click there reaches the installer.
//
// A run from source never updates itself, so the cases give it a scripted update source: TRANSFER_UPDATE_SCRIPT names a
// file saying what checks, downloads and installs do (src/main/update-script.ts), read at every step, and every request is
// a line in its log. The rules themselves are unit-tested (src/main/update-controller.test.ts, update-source.test.ts).
//
// Not covered here: the real download and install on macOS and Windows, which need an installed package and a published
// one; the release that adds the updater is verified with packages built for it (its pull request has the evidence). The
// Mac App Store version's Updates section needs that build.
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { UpdateScript } from '../src/main/update-script'
import { MessageStore } from '../src/main/db/messages'
import type { TransferApi } from '../src/preload'
import { launchQuiet } from './helpers/quiet-launch'

let userData: string
let running: ElectronApplication | null = null

test.beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'transfer-update-e2e-'))
  save('settings.json', { language: 'en' })
})
test.afterEach(async () => {
  await quit()
  rmSync(userData, { recursive: true, force: true })
})

const file = (name: string): string => join(userData, name)
const save = (name: string, content: unknown): void => {
  // Replaced in one step: the app may be reading it
  writeFileSync(file(`${name}.new`), JSON.stringify(content))
  renameSync(file(`${name}.new`), file(name))
}
const script = (content: UpdateScript): void => save('update.json', content)
/** What the app has asked the update source for so far, across restarts */
const requests = (): string[] =>
  existsSync(file('update.json.log')) ? readFileSync(file('update.json.log'), 'utf8').trim().split('\n') : []

/** Starts the app; `scripted: false` gives an ordinary run from source. Returns once the launch's check has been decided */
async function launch({ scripted = true } = {}): Promise<Page> {
  const env = scripted ? { TRANSFER_UPDATE_SCRIPT: file('update.json') } : undefined
  const { app, page } = await launchQuiet(userData, { env })
  running = app
  await started(page)
  return page
}

/** The screenshot service answers from the moment in the start-up at which the automatic check is made */
async function started(page: Page): Promise<void> {
  await expect(async () => {
    await page.evaluate(() => (window as unknown as { transfer: TransferApi }).transfer.getShortcut())
  }).toPass({ timeout: 15_000 })
}

async function quit(): Promise<void> {
  await running?.close()
  running = null
}

const updateButton = (page: Page): Locator => page.getByTestId('btn-update')
const section = (page: Page): Locator => page.getByTestId('updates-section')
const line = (page: Page): Locator => section(page).getByRole('status')
const checkNow = (page: Page): Locator => section(page).getByRole('button', { name: /^(Check Now|立即检查)$/ })
const autoCheck = (page: Page): Locator => section(page).getByRole('switch', { name: 'Check for updates automatically' })

async function openSettings(page: Page): Promise<void> {
  await page.getByTestId('btn-settings').click()
  await expect(section(page)).toBeVisible()
}
async function closeSettings(page: Page): Promise<void> {
  await page.getByTestId('settings').getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByTestId('settings')).toHaveCount(0)
}

/** Whether the Updates section lies wholly within the part of Settings that scrolls */
async function sectionInView(page: Page): Promise<boolean> {
  const rows = (await page.getByTestId('settings-rows').boundingBox())!
  const updates = (await section(page).boundingBox())!
  return updates.y >= rows.y - 1 && updates.y + updates.height <= rows.y + rows.height + 1
}

const smallestWindow = (): Promise<void> =>
  running!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(640, 600))

/** What Settings shows with this in `settings.json` is taller than the smallest window: a notice stands under the receive folder */
const tallSettings = { language: 'en', receiveDirNotice: true }
/** The notice arrives after Settings has opened, and until then Settings fits the window */
const grownTall = (page: Page): Promise<void> => expect(page.getByTestId('receive-dir-notice')).toBeVisible()

const DANGER = 'rgb(220, 38, 38)' // --danger in the light theme

test('a new version downloads on its own, and its button installs it (app-update::US-001, app-update::REQ-001)', async () => {
  script({ check: 'found', version: '1.4.0', steps: [37, 100], holdCheck: true, holdDownload: true })
  const page = await launch()
  const theme = page.getByTestId('btn-theme')
  const settings = page.getByTestId('btn-settings')
  await expect(updateButton(page)).toHaveCount(0)
  const places = [await theme.boundingBox(), await settings.boundingBox()]

  script({ check: 'found', version: '1.4.0', steps: [37, 100], holdDownload: true })
  await expect(updateButton(page)).toHaveAttribute('aria-label', 'Downloading update 37%')
  await expect(updateButton(page)).toHaveAttribute('title', 'Downloading update 37%')
  // The neighbours have not moved, and the new box is theirs, one gap to the left
  expect([await theme.boundingBox(), await settings.boundingBox()]).toEqual(places)
  const [first, second] = [places[0]!, places[1]!]
  expect(await updateButton(page).boundingBox()).toEqual({ ...first, x: first.x - (second.x - first.x) })
  await updateButton(page).click()
  await expect(page.getByRole('button', { name: /update/i })).toHaveCount(0)

  script({ check: 'found', version: '1.4.0' })
  const ready = page.getByRole('button', { name: 'Version 1.4.0 is downloaded (click to install and restart)' })
  await expect(ready).toBeVisible()
  // Nothing else has come up, and nothing was installed before the click on the finished download
  await expect(page.getByTestId('settings')).toHaveCount(0)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(requests()).toEqual(['check'])

  await ready.click()
  await expect(updateButton(page)).toHaveAttribute('aria-label', 'Installing update…')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await updateButton(page).click()
  expect(requests()).toEqual(['check', 'install'])
})

test('the switch takes effect at once and decides whether the next launch checks (app-update::US-002, app-update::REQ-003/AC-02)', async () => {
  script({ check: 'upToDate' })
  let page = await launch()
  expect(requests()).toEqual(['check'])
  await openSettings(page)
  await expect(autoCheck(page)).toBeChecked()
  await autoCheck(page).uncheck()
  await closeSettings(page)
  await quit()

  page = await launch()
  expect(requests()).toEqual(['check'])
  await openSettings(page)
  await expect(autoCheck(page)).not.toBeChecked()
  await autoCheck(page).check()
  await expect(checkNow(page)).toBeEnabled()
  expect(requests()).toEqual(['check'])
  await quit()

  await launch()
  expect(requests()).toEqual(['check', 'check'])
})

test('a check by hand reports in the result line, an automatic one does not (app-update::US-003/AC-01, app-update::REQ-004)', async () => {
  script({ check: 'fail' })
  let page = await launch()
  await openSettings(page)
  await expect(checkNow(page)).toBeEnabled()
  expect(requests()).toEqual(['check'])
  await expect(line(page)).toHaveText('')

  script({ check: 'upToDate', holdCheck: true })
  await checkNow(page).click()
  await expect(line(page)).toHaveText('Checking…')
  await expect(checkNow(page)).toBeDisabled()
  script({ check: 'upToDate' })
  await expect(line(page)).toHaveText('You’re up to date')

  await closeSettings(page)
  await openSettings(page)
  await expect(line(page)).toHaveText('You’re up to date')
  await page.getByTestId('settings').getByRole('combobox').last().selectOption('zh')
  await expect(line(page)).toHaveText('已是最新版本')

  script({ check: 'fail' })
  await checkNow(page).click()
  await expect(line(page)).toHaveText('检查更新失败')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(line(page)).toHaveCSS('color', DANGER)
  await quit()

  page = await launch()
  await openSettings(page)
  await expect(checkNow(page)).toBeEnabled()
  await expect(line(page)).toHaveText('')
})

test('the first run after the version went up says it is up to date (app-update::REQ-004/AC-04)', async () => {
  save('last-run-version.json', { version: '1.0.0' })
  script({ check: 'fail' })
  let page = await launch()
  await openSettings(page)
  await expect(line(page)).toHaveText('You’re up to date')
  await quit()

  page = await launch()
  await openSettings(page)
  await expect(line(page)).toHaveText('')
})

test('Check for Updates… opens Settings at the Updates section, also without a window (app-update::US-003/AC-02, app-update::US-003/AC-05)', async () => {
  test.skip(process.platform !== 'darwin', 'only macOS has this menu item')
  const choose = (): Promise<void> =>
    running!.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('checkForUpdates')!.click())
  save('settings.json', tallSettings)
  script({ check: 'upToDate', holdCheck: true })
  const page = await launch()
  await smallestWindow()

  // The launch's check is still running: it answers the user, too
  await choose()
  await expect(line(page)).toHaveText('Checking…')
  await grownTall(page)
  await expect.poll(() => sectionInView(page)).toBe(true)
  expect(await page.getByTestId('settings-rows').evaluate((rows) => rows.scrollTop)).toBeGreaterThan(0)
  script({ check: 'upToDate' })
  await expect(line(page)).toHaveText('You’re up to date')
  expect(requests()).toEqual(['check'])

  // Closed as the user closes it, and gone before the next click
  await running!.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows()[0]!
    return new Promise<void>((resolve) => {
      main.once('closed', () => resolve())
      main.close()
    })
  })
  const opened = running!.waitForEvent('window')
  await choose()
  const next = await opened
  await expect(line(next)).toHaveText('You’re up to date')
  await grownTall(next)
  await expect.poll(() => sectionInView(next)).toBe(true)
  expect(requests()).toEqual(['check', 'check'])
})

test('with a file unfinished an install asks first (app-update::REQ-002, app-update::REQ-003/AC-03, app-update::REQ-003/AC-04)', async () => {
  script({ check: 'found', version: '1.4.0' })
  const page = await launch()
  const ready = page.getByRole('button', { name: /^Version 1\.4\.0 is downloaded/ })
  await expect(ready).toBeVisible()
  // Stored while the app runs: at the start it closes the files its last run left unfinished
  const store = new MessageStore(file('messages.db'))
  store.insert({
    id: 'unfinished',
    type: 'file',
    direction: 'sent',
    peerFp: 'peer',
    peerAlias: 'Peer',
    content: null,
    fileName: 'a.zip',
    fileSize: 1,
    filePath: null,
    status: 'accepted',
    errorReason: null,
    transferId: null
  })
  store.close()

  const dialog = page.getByRole('alertdialog', { name: 'Installing will interrupt transfers' })
  await ready.click()
  await expect(dialog).toContainText(
    'Some files have not finished transferring. Installing the update restarts Transfer and interrupts them; they will have to be sent again.'
  )
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await ready.click()
  await expect(dialog).toBeVisible()
  await page.getByTestId('install-confirm-mask').click({ position: { x: 5, y: 5 } })
  await expect(dialog).toHaveCount(0)
  await expect(ready).toBeVisible()
  expect(requests()).toEqual(['check'])

  await openSettings(page)
  await expect(line(page)).toHaveText('Version 1.4.0 is ready to install')
  await section(page).getByRole('button', { name: 'Install Now' }).click()
  // Esc closes Settings only while nothing lies over it (settings::REQ-003/AC-02)
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings')).toBeVisible()
  await dialog.getByRole('button', { name: 'Install and Restart' }).click()
  await expect(line(page)).toHaveText('Installing update…')
  await expect(section(page).getByRole('button', { name: 'Install Now' })).toBeDisabled()
  expect(requests()).toEqual(['check', 'install'])
})

test('a failed install opens Settings with the reason, and the next check offers it again (app-update::REQ-005/AC-03, app-update::REQ-005/AC-04)', async () => {
  save('settings.json', tallSettings)
  script({ check: 'found', version: '1.4.0', installFails: true })
  const page = await launch()
  await smallestWindow()
  await page.emulateMedia({ colorScheme: 'light' })
  await page.getByRole('button', { name: /^Version 1\.4\.0 is downloaded/ }).click()
  await expect(line(page)).toHaveText('Couldn’t install the update')
  await expect(line(page)).toHaveCSS('color', DANGER)
  await grownTall(page)
  await expect.poll(() => sectionInView(page)).toBe(true)
  await expect(updateButton(page)).toHaveCount(0)

  await checkNow(page).click()
  await expect(line(page)).toHaveText('Version 1.4.0 is ready to install')
  await expect(updateButton(page)).toHaveCount(1)
})

test('a run from source never checks, and says so (app-update::REQ-006)', async () => {
  const { version } = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }
  const page = await launch({ scripted: false })
  await openSettings(page)
  await expect(section(page)).toHaveText(`UpdatesCurrent version${version} · Not checked when running from source`)
  await expect(section(page).locator('input, button')).toHaveCount(0)
  const item = await running!.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('checkForUpdates'))
  expect(item).toBeNull()
  // It shares the installed app's data directory, whose record of the last version is not its own to write
  expect(existsSync(file('last-run-version.json'))).toBe(false)
})

test('Settings taller than the window scrolls under its title and its close button (app-update::REQ-003/AC-05)', async () => {
  save('settings.json', tallSettings)
  script({ check: 'upToDate' })
  const page = await launch()
  await smallestWindow()
  await openSettings(page)
  await grownTall(page)
  const settings = page.getByTestId('settings')
  const fixed = [settings.getByRole('heading', { name: 'Settings' }), settings.getByRole('button', { name: 'Close' })]
  const places = async (): Promise<unknown[]> => Promise.all(fixed.map((part) => part.boundingBox()))
  const before = await places()
  const rows = page.getByTestId('settings-rows')
  expect(await rows.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  await expect(fixed[1]!).toBeInViewport({ ratio: 1 })

  await rows.hover()
  await page.mouse.wheel(0, 2000)
  await expect.poll(() => sectionInView(page)).toBe(true)
  expect(await places()).toEqual(before)
})

test('the application menu is in the interface language and follows it (language::REQ-003/AC-05)', async () => {
  save('settings.json', { language: 'zh' })
  script({ check: 'upToDate' })
  const page = await launch()
  const titles = (): Promise<string[]> =>
    running!.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.map((item) => item.label))
  const app = process.platform === 'darwin' ? ['Transfer'] : []
  expect(await titles()).toEqual([...app, '文件', '编辑', '显示', '窗口', '帮助'])

  await page.getByTestId('btn-settings').click()
  await page.getByTestId('settings').getByRole('combobox').last().selectOption('en')
  await expect.poll(titles).toEqual([...app, 'File', 'Edit', 'View', 'Window', 'Help'])
})

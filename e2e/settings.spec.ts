// The settings dialog in the running app (docs/specs/settings.md): when a change takes effect, and what closes the dialog.
// What each setting does is tested with its own feature.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchQuiet } from './helpers/quiet-launch'

const MB = 1024 * 1024

let userData: string
let app: ElectronApplication
let page: Page
let dialog: Locator

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'transfer-settings-e2e-'))
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ language: 'en' }))
  ;({ app, page } = await launchQuiet(userData))
  dialog = page.getByTestId('settings')
  await open()
})
test.afterEach(async () => {
  await app.close()
  rmSync(userData, { recursive: true, force: true })
})

async function open(): Promise<void> {
  await page.getByTestId('btn-settings').click()
  await expect(dialog).toBeVisible()
}

/** What the file holds, once every request the page has made before this one has been answered */
async function autoAcceptOnDisk(): Promise<unknown> {
  await page.evaluate(() => (window as unknown as { transfer: { getAutoAccept: () => Promise<unknown> } }).transfer.getAutoAccept())
  return (JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as { autoAccept?: unknown }).autoAccept
}

test('auto-accept takes effect at once, its size limit when the field is done with (settings::REQ-002, transfer-chat::REQ-008/AC-03)', async () => {
  const accept = dialog.getByRole('switch', { name: 'Auto-accept files' })
  const limit = dialog.getByRole('spinbutton', { name: 'Auto-accept file size limit' })
  await expect(accept).not.toBeChecked()
  await expect(limit).toBeDisabled()
  await expect(limit).toHaveValue('100')

  await accept.check()
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 100 * MB })
  await expect(limit).toBeEnabled()

  // Not at each digit: 5 on the way to 50 is no limit the user chose
  await limit.fill('5')
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 100 * MB })
  await limit.fill('50')
  await limit.press('Enter')
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 50 * MB })
  await limit.fill('250')
  await limit.blur()
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 250 * MB })

  await limit.fill('')
  await limit.blur()
  await expect(limit).toHaveValue('250')
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 250 * MB })
  await limit.fill('-3')
  await limit.blur()
  await expect(limit).toHaveValue('0')
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 0 })

  // Esc closes the dialog without the field being left first
  await limit.fill('7')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(await autoAcceptOnDisk()).toEqual({ enabled: true, maxBytes: 7 * MB })
  await open()
  await expect(limit).toHaveValue('7')
})

test('the close button, a click outside and Esc close the dialog, a click inside does not (settings::REQ-003)', async () => {
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  await open()
  await dialog.getByRole('heading', { name: 'General' }).click()
  await expect(dialog).toBeVisible()
  await page.getByTestId('settings-mask').click({ position: { x: 5, y: 5 } })
  await expect(dialog).toHaveCount(0)

  // The first Esc ends the choosing of a shortcut and the second closes the dialog
  await open()
  await dialog.getByRole('button', { name: 'F1', exact: true }).click()
  await expect(dialog.getByRole('button', { name: 'Press a shortcut…' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('button', { name: 'F1', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

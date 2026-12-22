// e2e: closing the main window, above all once a screenshot has been taken (spec main-window, main-window::REQ-001).
//
// What only the running app shows: the window that covers the screen during a capture outlives the capture, hidden
// (ADR-0009), so the app still has a window when the main one is closed. Which systems quit is a rule of its own, tested
// in src/main/window-lifecycle.test.ts.
//
// Both systems' behaviour is tested on whichever system runs the suite: `process.platform` of the main process is set
// right before the main window is closed, which is where the app reads it. Known gaps:
// - The Dock click and the second start from Explorer are the system's own; here the `activate` event is emitted, and the
//   second start is a new process on the same data directory. Closable by a run against an installed copy on each system.
// - Of the clean-up before quitting, only a failure or a time-out is seen, not one cut short by a second quit. Closable by
//   a transfer held open while the window is closed, which needs the network a quiet instance does not start.
//
// The capture is real except at Electron's boundary: nothing of the screen is recorded, and no window is shown.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import type { TransferApi } from '../src/preload'
import { launchQuiet } from './helpers/quiet-launch'

/** Puts a blank picture in the place of the screen and keeps every window hidden, the capture's own included */
async function replaceScreen(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow, desktopCapturer, nativeImage, systemPreferences }) => {
    const thumbnail = nativeImage.createFromBitmap(Buffer.alloc(8 * 8 * 4, 255), { width: 8, height: 8 })
    desktopCapturer.getSources = async () => [{ id: 'screen:0', name: 'screen', display_id: '', thumbnail, appIcon: thumbnail }]
    systemPreferences.getMediaAccessStatus = () => 'granted'
    for (const method of ['show', 'showInactive', 'focus'] as const) BrowserWindow.prototype[method] = () => {}
  })
}

/** Starts a capture from the main window and cancels it with Esc */
async function takeAndCancelScreenshot(app: ElectronApplication, page: Page): Promise<void> {
  await replaceScreen(app)
  const opened = app.waitForEvent('window', { predicate: (w) => w.url().includes('overlay.html') })
  await page.evaluate(() => (window as unknown as { transfer: TransferApi }).transfer.beginShot())
  const overlay = await opened
  const capturing = (): Promise<boolean> =>
    overlay.evaluate(async () => (await (window as unknown as { transfer: TransferApi }).transfer.shot.getShot()) !== null)
  await expect.poll(capturing).toBe(true)
  // The page answers Esc only once it has drawn the capture
  await expect
    .poll(async () => {
      await overlay.keyboard.press('Escape')
      return capturing()
    })
    .toBe(false)
}

/**
 * Closes the main window as its close button does, on a system of the given name. Answers once the app has handled the
 * window's `closed`: Playwright's own `close` event of the page can come before that.
 */
async function closeMainWindow(app: ElectronApplication, platform: NodeJS.Platform): Promise<void> {
  await app.evaluate(({ BrowserWindow }, platform) => {
    Object.defineProperty(process, 'platform', { value: platform })
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))!
    return new Promise<void>((resolve) => {
      main.once('closed', () => resolve())
      main.close()
    })
  }, platform)
}

// Without a screenshot the main window is the app's last one, and Electron itself would quit
for (const screenshotFirst of [true, false]) {
  const before = screenshotFirst ? 'after a screenshot' : 'without a screenshot'
  test(`macOS: ${before}, the app outlives its main window and a click on the Dock icon opens it again`, async () => {
    const userData = mkdtempSync(join(tmpdir(), 'transfer-main-window-e2e-'))
    const { app, page } = await launchQuiet(userData)
    try {
      if (screenshotFirst) await takeAndCancelScreenshot(app, page)
      await closeMainWindow(app, 'darwin')
      const mainWindows = (): number => app.windows().filter((w) => w.url().includes('index.html')).length
      await expect.poll(mainWindows, 'the main window is closed').toBe(0)
      await app.evaluate(({ app }) => void app.emit('activate', {}, false))
      await expect.poll(mainWindows, 'the main window is open again').toBe(1)
    } finally {
      await app.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
}

test('Windows: after a screenshot, closing the main window quits the app, and starting it again opens it', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'transfer-main-window-e2e-'))
  let stderr = ''
  let running: ElectronApplication | null = null
  try {
    const first = await launchQuiet(userData, {
      onLaunch: (app) => app.process().stderr?.on('data', (chunk) => (stderr += String(chunk)))
    })
    running = first.app
    await takeAndCancelScreenshot(first.app, first.page)
    const child = first.app.process()
    // An app that quits can be gone before the call is answered
    await closeMainWindow(first.app, 'win32').catch(() => {})
    await expect.poll(() => child.exitCode, { message: 'the app has quit', timeout: 10_000 }).toBe(0)
    running = null
    expect(stderr, 'the clean-up before quitting neither failed nor timed out').not.toContain('[quit]')

    const second = await launchQuiet(userData)
    running = second.app
    await expect(second.page.getByTestId('btn-settings')).toBeVisible()
  } finally {
    await running?.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

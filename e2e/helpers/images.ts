// Shared by the end-to-end specs on the chat's images: reading the system clipboard back, and the pointer events the
// hidden test window cannot take from a real pointer (see ui-icons.spec.ts), dispatched as DOM events.
import { expect, type ElectronApplication, type Locator } from '@playwright/test'

export interface ClipboardState {
  text: string
  formats: string[]
  width: number
  height: number
  /** dominant colour at the given points: 'red', 'green', 'blue' or 'other' */
  colours: string[]
}

/** Reads the system clipboard in the main process; `points` are pixel positions to sample */
export function readClipboardOf(app: ElectronApplication, points: Array<[number, number]> = []): Promise<ClipboardState> {
  return app.evaluate(({ clipboard }, pts) => {
    const img = clipboard.readImage()
    const { width, height } = img.getSize()
    const bmp = img.isEmpty() ? Buffer.alloc(0) : img.toBitmap()
    const colours = pts.map(([x, y]) => {
      const i = (y * width + x) * 4
      const [b, g, r] = [bmp[i], bmp[i + 1], bmp[i + 2]]
      if (r > 180 && g < 80 && b < 80) return 'red'
      if (g > 180 && r < 80 && b < 80) return 'green'
      if (b > 180 && r < 80 && g < 80) return 'blue'
      return 'other'
    })
    return { text: clipboard.readText(), formats: clipboard.availableFormats(), width, height, colours }
  }, points)
}

/** Right-clicks an element with the pointer at a place in the window */
export async function rightClickOn(target: Locator, at: { x: number; y: number }): Promise<void> {
  // Built in the page: Playwright's dispatchEvent('contextmenu') creates a plain Event, without
  // clientX/clientY (checked 2026-10-22), so the menu would open at no position
  await target.evaluate(
    (el, p) =>
      el.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: p.x, clientY: p.y })
      ),
    at
  )
}

/** Presses the main mouse button on an image for `ms`, moving `drift` px on the way, then lets go: the browser's click follows */
export async function press(image: Locator, ms: number, drift = 0): Promise<void> {
  await expect(image).toBeVisible()
  await image.evaluate(
    async (el, [hold, move]) => {
      const box = el.getBoundingClientRect()
      const at = { clientX: Math.round(box.x + 20), clientY: Math.round(box.y + 20) }
      const base = { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }
      el.dispatchEvent(new PointerEvent('pointerdown', { ...base, ...at }))
      if (move) el.dispatchEvent(new PointerEvent('pointermove', { ...base, ...at, clientX: at.clientX + move }))
      await new Promise((done) => setTimeout(done, hold))
      el.dispatchEvent(new PointerEvent('pointerup', { ...base, ...at }))
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...at }))
    },
    [ms, drift] as const
  )
}

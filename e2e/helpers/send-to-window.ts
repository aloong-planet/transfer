// Shared by the end-to-end specs that stand in for the main process: sends the main window what the main
// process sends it (a message event, a progress frame, a focus change), without a peer behind it.
import type { ElectronApplication } from '@playwright/test'

export function sendToWindow(app: ElectronApplication, channel: string, payload: unknown): Promise<void> {
  return app.evaluate(
    ({ BrowserWindow }, [ch, p]) => {
      const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!
      main.webContents.send(ch, p)
    },
    [channel, payload] as const
  )
}

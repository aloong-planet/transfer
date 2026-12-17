// Shared by the end-to-end specs that need a chat open without a real peer.
//
// Quiet instances run no discovery (they would announce on the LAN), so a spec seeds the message
// store with messages from one made-up peer, then calls this to stand in for discovery: it sends the
// renderer a device-list update naming that peer — the channel discovery uses in the product — and
// opens the chat. The device only opens the chat; nothing talks to it.
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import type { TransferApi } from '../../src/preload'
import { EVT } from '../../src/shared/ipc'

export async function openChatWith(
  app: ElectronApplication,
  page: Page,
  peer: { fingerprint: string; alias: string }
): Promise<void> {
  const device = {
    info: {
      alias: peer.alias,
      version: '2.1',
      fingerprint: peer.fingerprint,
      deviceType: 'desktop',
      hasCustomAlias: false
    },
    address: '127.0.0.1',
    port: 53399,
    protocol: 'https',
    lastSeen: Date.now(),
    status: 'online'
  }
  const row = page.getByText(peer.alias, { exact: true }).first()
  const announce = (): Promise<void> =>
    app.evaluate(
      ({ BrowserWindow }, [channel, d]) => {
        const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('overlay'))!
        main.webContents.send(channel, [d])
      },
      [EVT.devicesUpdated, device] as const
    )
  // Sent until the row shows: an update sent before the renderer subscribed is lost
  await expect(async () => {
    await announce()
    await expect(row).toBeVisible({ timeout: 500 })
  }).toPass({ timeout: 15_000 })
  // The renderer asks for the devices once as it starts, and the answer, an empty list, takes the row away again. That
  // request went out before the row could show, so once a later one is answered it is over, and this update stays.
  await page.evaluate(() => (window as unknown as { transfer: TransferApi }).transfer.listDevices())
  await announce()
  await row.dispatchEvent('click')
}

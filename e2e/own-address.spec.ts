// e2e: this computer's LAN address below its name in the sidebar (discovery::REQ-007).
//
// Which addresses count is a pure rule, tested in src/main/discovery/pick-interface.test.ts. What only the running app
// shows: the line is there, follows a change of network by itself, and says so when there is none. The network cards are
// given to the main process here, so the case does not depend on the network of the machine it runs on.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, type ElectronApplication } from '@playwright/test'
import { launchQuiet } from './helpers/quiet-launch'

/** Puts the main process on the given networks: the address of each card by its name */
async function putOn(app: ElectronApplication, cards: Record<string, string>): Promise<void> {
  await app.evaluate((_electron, cards) => {
    const os = process.getBuiltinModule('node:os')
    os.networkInterfaces = () =>
      Object.fromEntries(
        Object.entries(cards).map(([name, address]) => [
          name,
          [{ address, netmask: '255.255.255.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: false, cidr: null }]
        ])
      )
    // The main process imports the function by its name; this carries the change over to such an import
    process.getBuiltinModule('node:module').syncBuiltinESMExports()
  }, cards)
}

test('the sidebar shows the address on the LAN and follows a change of network', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'transfer-own-address-e2e-'))
  const { app, page } = await launchQuiet(userData)
  try {
    const line = page.getByTestId('own-address')
    // The window asks every 5 seconds
    const soon = { timeout: 10_000 }
    await putOn(app, { utun4: '198.18.0.1', en0: '192.168.3.45' })
    await expect(line).toHaveText('192.168.3.45', soon)
    await putOn(app, { 'Wi-Fi': '192.168.100.145', Ethernet: '192.168.200.112', 'Ethernet 2': '192.168.210.113' })
    await expect(line).toHaveText('192.168.100.145 · 192.168.200.112 · 192.168.210.113', soon)
    await expect(line).toHaveAttribute('title', '192.168.100.145 · 192.168.200.112 · 192.168.210.113')
    // Cut off on one line, not wrapped, and never wider than the sidebar
    expect(await line.evaluate((el) => el.scrollWidth > el.clientWidth && el.clientHeight < 20)).toBe(true)
    await putOn(app, { utun4: '198.18.0.1' })
    await expect(line).toHaveText(/^(未连接局域网|No local network)$/, soon)
  } finally {
    await app.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

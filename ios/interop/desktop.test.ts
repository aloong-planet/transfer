// The iOS app against the desktop's own code: this file runs an AppCore, then starts the iOS test that talks to it
// (ios/TransferTests/DesktopInteropTests.swift) in a simulator. It is what shows that a change on either side still
// speaks the other's protocol.
//
// Run with `pnpm test:ios-interop`. IOS_DESTINATION overrides the simulator.

import { expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { AppCore } from '../../src/main/app-core'
import { MessageStore } from '../../src/main/db/messages'
import { loadOrCreateIdentity, saveAlias } from '../../src/main/device-identity'
import { SettingsStore } from '../../src/main/settings'
import { writeTextFile } from '../../src/main/transfer/text-file'
import type { Message } from '@shared/message'

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

test('the iOS app and the desktop exchange texts and files', { timeout: 900_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-interop-'))
  await saveAlias(dir, 'Desktop')
  const settings = new SettingsStore(dir)
  settings.setAutoAccept({ enabled: true, maxBytes: 1024 * 1024 * 1024 })
  const fromDesktop = join(dir, 'from-desktop.bin')
  writeFileSync(fromDesktop, randomBytes(5_000_000))

  const handled = new Set<string>()
  const answer = async (msg: Message): Promise<void> => {
    if (msg.direction !== 'recv' || msg.status !== 'done' || handled.has(msg.id)) return
    handled.add(msg.id)
    const say = (text: string): Promise<Message> => core.chat.sendText(msg.peerFp, text)
    if (msg.type === 'file') {
      await say(`file:${msg.fileName}:${sha256(msg.filePath!)}`)
    } else if (msg.content === 'send-file') {
      const [sent] = await core.chat.sendFiles(msg.peerFp, [fromDesktop])
      await say(`${sent.status === 'done' ? 'sent' : sent.errorReason}:${sha256(fromDesktop)}`)
    } else if (msg.content === 'offer-file') {
      const [sent] = await core.chat.sendFiles(msg.peerFp, [fromDesktop])
      await say(`offer:${sent.status}`)
    } else {
      await say(`text:${msg.content}`)
    }
  }

  const core = new AppCore({
    identity: await loadOrCreateIdentity(dir),
    platform: 'win32',
    receiveDir: () => dir,
    store: new MessageStore(':memory:'),
    settings,
    writeTextFile: (text) => writeTextFile(join(dir, 'sent-texts'), basename(dir), text),
    httpPort: 55_317,
    // Away from the real port, so that nothing of this run reaches the devices on the LAN
    multicastPort: 55_999,
    interfaceAddr: '',
    events: { onDevicesUpdated: () => {}, onMessageUpserted: (msg) => void answer(msg) }
  })
  await core.start()

  try {
    const args = [
      'test', '-project', resolve('ios/Transfer.xcodeproj'), '-scheme', 'Transfer',
      '-destination', process.env['IOS_DESTINATION'] ?? 'platform=iOS Simulator,name=iPhone 17e',
      '-only-testing:TransferTests/DesktopInteropTests'
    ]
    const { code, output } = await new Promise<{ code: number | null; output: string }>((done, fail) => {
      // xcodebuild hands TEST_RUNNER_* on to the tests with the prefix removed
      const child = spawn('xcodebuild', args, {
        env: { ...process.env, TEST_RUNNER_TRANSFER_INTEROP_PORT: String(core.actualHttpPort) }
      })
      let output = ''
      child.stdout.on('data', (data) => (output += data))
      child.stderr.on('data', (data) => (output += data))
      child.on('error', fail)
      child.on('close', (code) => done({ code, output }))
    })
    expect(code, output.slice(-4000)).toBe(0)
    // A run that skipped the test also exits with 0
    expect(output).toMatch(/Test talksToTheDesktop\(\) passed|talksToTheDesktop\(\).* passed/)
    expect(handled.size).toBeGreaterThanOrEqual(6)
  } finally {
    await core.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

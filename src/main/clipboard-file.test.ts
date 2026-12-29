// Copying a file itself (transfer-chat::REQ-019/AC-05). The name is another device's, so what matters most is that it is
// never read as code. The case that starts Windows PowerShell and pastes with the shell needs Windows, which the checks of
// a pull request do not have: a change to clipboard-file.ts or windows-powershell.ts is tested by running this file and
// portable-swap.test.ts there. What macOS and Linux get is read back by e2e/image-formats.spec.ts.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const writeBuffer = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ clipboard: { writeBuffer } }))

import { copyFileToClipboard } from './clipboard-file'
import type { PowerShellCall } from './windows-powershell'

const NAME = "it's $(exit 7) `x` $env;PATH [1] 图片 & calc.heic"

let folder: string
let path: string
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'transfer-copy-file-'))
  path = join(folder, NAME)
  writeFileSync(path, 'the file')
  writeBuffer.mockReset()
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

describe('copyFileToClipboard', () => {
  it('gives Windows PowerShell the path as a variable, and the same script for every file', async () => {
    const calls: PowerShellCall[] = []
    const run = async (call: PowerShellCall): Promise<void> => void calls.push(call)
    const other = join(folder, 'plain.heic')
    writeFileSync(other, '')
    expect(await copyFileToClipboard(path, { platform: 'win32', run })).toBe(true)
    expect(await copyFileToClipboard(other, { platform: 'win32', run })).toBe(true)
    expect(calls[0]!.options.env['COPY_FILE']).toBe(path)
    expect(calls[1]!.options.env['COPY_FILE']).toBe(other)
    expect(calls[0]!.args).toEqual(calls[1]!.args)
    expect(Buffer.from(calls[0]!.args.at(-1)!, 'base64').toString('utf16le')).not.toContain('calc')
    expect(writeBuffer).not.toHaveBeenCalled()
  })

  it('says no when Windows PowerShell fails', async () => {
    const run = (): Promise<void> => Promise.reject(new Error('exit code 1'))
    expect(await copyFileToClipboard(path, { platform: 'win32', run })).toBe(false)
  })

  it('touches the clipboard on no system for a file that is gone', async () => {
    const run = vi.fn()
    for (const platform of ['win32', 'darwin', 'linux']) {
      expect(await copyFileToClipboard(join(folder, 'gone.heic'), { platform, run })).toBe(false)
    }
    expect(run).not.toHaveBeenCalled()
    expect(writeBuffer).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== 'win32')('is pasted by the Windows shell, under a name full of special characters', async () => {
    const target = join(folder, 'pasted')
    mkdirSync(target)
    expect(await copyFileToClipboard(path)).toBe(true)
    const paste =
      "(New-Object -ComObject Shell.Application).NameSpace($env:PASTE_TO).Self.InvokeVerb('Paste');" +
      'for ($i = 0; $i -lt 100 -and -not (Get-ChildItem -LiteralPath $env:PASTE_TO); $i++) { Start-Sleep -Milliseconds 100 }'
    execFileSync('powershell.exe', ['-NoProfile', '-Command', paste], { env: { ...process.env, PASTE_TO: target } })
    expect(existsSync(join(target, NAME))).toBe(true)
    expect(readFileSync(join(target, NAME), 'utf8')).toBe('the file')
  }, 60_000)
})

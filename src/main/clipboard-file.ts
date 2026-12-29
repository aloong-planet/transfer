// Puts a file itself on the clipboard, as copying it in Finder or Explorer does (transfer-chat::REQ-019/AC-05).
import { clipboard } from 'electron'
import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { windowsPowerShell, type PowerShellCall } from './windows-powershell'

/**
 * Electron can write a clipboard format by name only, and Explorer pastes from a format that has a number and no name
 * (CF_HDROP), so Windows PowerShell writes it.
 */
const COPY = `
$ErrorActionPreference = 'Stop'
Set-Clipboard -LiteralPath $env:COPY_FILE
`
const TIMEOUT_MS = 15_000

type Run = (call: PowerShellCall) => Promise<unknown>
const runPowerShell: Run = ({ file, args, options }) => promisify(execFile)(file, args, { ...options, timeout: TIMEOUT_MS })

/** Whether the file is on the clipboard now. A file that is gone leaves the clipboard as it was. */
export async function copyFileToClipboard(
  path: string,
  { platform = process.platform as string, run = runPowerShell }: { platform?: string; run?: Run } = {}
): Promise<boolean> {
  try {
    await access(path)
    if (platform === 'win32') {
      await run(windowsPowerShell(COPY, { COPY_FILE: path }))
    } else {
      const format = platform === 'darwin' ? 'public.file-url' : 'text/uri-list'
      clipboard.writeBuffer(format, Buffer.from(pathToFileURL(path).href))
    }
    return true
  } catch {
    return false
  }
}

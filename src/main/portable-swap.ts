// Replaces the Windows portable edition's own file (app-update::REQ-008/AC-03, ADR-0030). The launcher the user started
// keeps its file open until the app has closed, so the replacing is done from outside the app: a PowerShell script waits
// for the app to end, moves the new file over the old one in one step, and starts it when the user asked for that.
// Its tests run on Windows only, which the checks of a pull request do not have (portable-swap.test.ts).
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export interface PortableSwap {
  /** The user's own file */
  target: string
  /** The downloaded package, to be copied beside the target once the app has ended; null when that has been done */
  packageFile: string | null
  /** Whether the file at `target`, the new one or else the old one, is started afterwards */
  restart: boolean
}

/** Where the new file waits: beside the user's own, so that moving it there never crosses a disk */
export const stagedFile = (target: string): string => `${target}.transfer-update`

/** How long replacing the file is tried while another process holds it (app-update, Failure modes and boundaries, Installing) */
const TRY_FOR_MS = 60_000

/**
 * The lasting script. Paths reach it through the environment, so that none is ever read as code.
 *
 * - The move is one MoveFileEx that replaces its target: the file is at every moment the old one or the new one, whole.
 *   `[IO.File]::Replace` would rename twice, and carry the old file's download mark over to the new one.
 * - A target that is gone was moved away or deleted by the user, who gets no second one.
 * - A target that is running again was opened by the user in the meantime. A second start would empty the folder the first
 *   one runs from, which the launcher unpacks to.
 * - `Process.Start` takes the path as it is; `Start-Process` would read brackets in it as a pattern.
 */
const SWAP = `
$ErrorActionPreference = 'Stop'
$target = $env:SWAP_TARGET; $staged = $env:SWAP_STAGED; $package = $env:SWAP_PACKAGE
$app = [int]$env:SWAP_APP; $limit = [int]$env:SWAP_LIMIT; $restart = $env:SWAP_RESTART -eq '1'
Get-ChildItem Env:SWAP_* | Remove-Item
Add-Type -AssemblyName Microsoft.VisualBasic
Wait-Process -Id $app -ErrorAction SilentlyContinue
try {
  if ($package) { [IO.File]::Copy($package, $staged, $true) }
  $flushed = $false
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ([IO.File]::Exists($target) -and [IO.File]::Exists($staged)) {
    try {
      if (-not $flushed) {
        $file = [IO.File]::Open($staged, 'Open', 'ReadWrite', 'ReadWrite, Delete')
        try { $file.Flush($true) } finally { $file.Dispose() }
        $flushed = $true
      }
      [Microsoft.VisualBasic.FileIO.FileSystem]::MoveFile($staged, $target, $true)
      break
    } catch {
      if ($clock.ElapsedMilliseconds -ge $limit) { break }
      Start-Sleep -Milliseconds 300
    }
  }
} catch {}
for ($i = 0; $i -lt 20 -and [IO.File]::Exists($staged); $i++) {
  try { [IO.File]::Delete($staged) } catch { Start-Sleep -Milliseconds 300 }
}
if (-not $restart -or -not [IO.File]::Exists($target)) { exit }
foreach ($process in Get-Process) {
  try { if ($process.MainModule.FileName -eq $target) { exit } } catch {}
}
$start = New-Object Diagnostics.ProcessStartInfo $target
$start.UseShellExecute = $false
$start.WorkingDirectory = [IO.Path]::GetDirectoryName($target)
[void][Diagnostics.Process]::Start($start)
`

const encoded = (script: string): string => Buffer.from(script, 'utf16le').toString('base64')

/** A process Node starts on Windows ends with the app that started it, so a short-lived PowerShell starts the lasting one */
const START = `
$ErrorActionPreference = 'Stop'
Start-Process -FilePath "$PSHOME\\powershell.exe" -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${encoded(SWAP)}'
`

/** Starts the script and returns once it runs by itself; throws when it could not be started */
export function startPortableSwap(swap: PortableSwap, appPid = process.pid, tryForMs = TRY_FOR_MS): void {
  // Also the working directory: the app's own can be the folder the launcher has to remove
  const system = process.env['SystemRoot'] ?? 'C:\\Windows'
  // Set by a PowerShell 7 the app was started from, it would lead Windows PowerShell to modules it cannot load
  const inherited = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH')
  const result = spawnSync(
    join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(START)],
    {
      cwd: system,
      env: {
        ...Object.fromEntries(inherited),
        SWAP_TARGET: swap.target,
        SWAP_STAGED: stagedFile(swap.target),
        SWAP_PACKAGE: swap.packageFile ?? '',
        SWAP_APP: String(appPid),
        SWAP_LIMIT: String(tryForMs),
        SWAP_RESTART: swap.restart ? '1' : '0'
      },
      stdio: 'ignore',
      timeout: 30_000,
      windowsHide: true
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`the script that replaces the file could not be started: exit code ${result.status}`)
}

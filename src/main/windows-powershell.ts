// How Transfer starts Windows PowerShell. A script is a constant of the app: a path or any other value reaches it as an
// environment variable and is never read as code, because another device can choose a file's name.
import { join } from 'node:path'

export interface PowerShellCall {
  file: string
  args: string[]
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: true }
}

export const encodeScript = (script: string): string => Buffer.from(script, 'utf16le').toString('base64')

export function windowsPowerShell(script: string, variables: Record<string, string>): PowerShellCall {
  // Also the working directory: the app's own can be the folder the portable launcher has to remove
  const system = process.env['SystemRoot'] ?? 'C:\\Windows'
  // Set by a PowerShell 7 the app was started from, it would lead Windows PowerShell to modules it cannot load
  const inherited = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH')
  return {
    file: join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeScript(script)],
    options: { cwd: system, env: { ...Object.fromEntries(inherited), ...variables }, windowsHide: true }
  }
}

// The script that replaces the portable edition's file (app-update::REQ-008/AC-03), run by Windows PowerShell on plain
// files. It needs Windows, which the checks of a pull request do not have: there every case is skipped, and a change to
// portable-swap.ts or windows-powershell.ts is tested by running this file on Windows.
//
// Known gaps, held by evidence from the built portable app updated on Windows: the launcher holding its file, and the file
// being started afterwards. Untested: antivirus products, and a computer that shuts down or loses power meanwhile.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stagedFile, startPortableSwap } from './portable-swap'

const NAME = "Transfer-1.2.3-win-portable [1] it's 便携 $env;.exe"
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** Within the time PowerShell may need to start on a busy machine */
const SOON = { timeout: 40_000, interval: 100 }

describe.skipIf(process.platform !== 'win32')('replacing the portable file on Windows', { timeout: 90_000 }, () => {
  let folder: string
  let target: string
  let packageFile: string
  let app: ChildProcess
  const processes: ChildProcess[] = []
  const modulePath = process.env['PSModulePath']

  const start = (command: string, args: string[], env: Record<string, string> = {}): ChildProcess => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    processes.push(child)
    return child
  }
  const content = (): string => readFileSync(target, 'utf8')
  const files = (): string[] => readdirSync(folder)

  /** Another process that lets nobody replace the file, until it is ended */
  async function hold(): Promise<ChildProcess> {
    const script = "$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); 'held'; [void][Console]::In.ReadLine()"
    const holder = start('powershell.exe', ['-NoProfile', '-Command', script], { HELD: target })
    await new Promise((resolve) => holder.stdout!.once('data', resolve))
    return holder
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "transfer it's [2] 便携 "))
    target = join(folder, NAME)
    packageFile = join(mkdtempSync(join(tmpdir(), 'transfer-package-')), 'package.exe')
    writeFileSync(target, 'old')
    writeFileSync(packageFile, 'new')
    app = start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    // As in an app started from PowerShell 7, whose modules Windows PowerShell cannot load
    process.env['PSModulePath'] = 'C:\\Program Files\\PowerShell\\7\\Modules'
  })
  afterEach(async () => {
    if (modulePath === undefined) delete process.env['PSModulePath']
    else process.env['PSModulePath'] = modulePath
    // What a process holds is let go of only once it has ended
    for (const child of processes.splice(0)) {
      const ended = new Promise((resolve) => child.once('exit', resolve))
      if (child.exitCode === null && child.signalCode === null && child.kill()) await ended
    }
    for (const dir of [folder, dirname(packageFile)]) rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['put there before the app quit', true],
    ['copied by the script, over what an earlier one left there', false]
  ])('the new file, %s, takes the place of the old one once the app has ended, without its download mark and with nothing beside it', async (_what, staged) => {
    writeFileSync(`${target}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n')
    writeFileSync(stagedFile(target), staged ? 'new' : 'half of an older one')
    startPortableSwap({ target, packageFile: staged ? null : packageFile, restart: false }, app.pid)
    await sleep(3000)
    expect(content()).toBe('old')
    app.kill()
    await expect.poll(content, SOON).toBe('new')
    await expect.poll(files, SOON).toEqual([NAME])
    expect(existsSync(`${target}:Zone.Identifier`)).toBe(false)
  })

  it('a file held by another process for longer than the time allowed stays, with nothing beside it (app-update, Failure modes and boundaries, Installing)', async () => {
    await hold()
    writeFileSync(stagedFile(target), 'new')
    app.kill()
    const since = Date.now()
    startPortableSwap({ target, packageFile: null, restart: false }, app.pid, 6000)
    await expect.poll(files, SOON).toEqual([NAME])
    expect(Date.now() - since).toBeGreaterThan(6000)
    expect(content()).toBe('old')
  })

  it('a file let go of within the time allowed is replaced', async () => {
    const holder = await hold()
    writeFileSync(stagedFile(target), 'new')
    app.kill()
    startPortableSwap({ target, packageFile: null, restart: false }, app.pid)
    await sleep(8000)
    expect(files()).toHaveLength(2)
    holder.kill()
    await expect.poll(content, SOON).toBe('new')
    expect(files()).toEqual([NAME])
  })

  it('a file the user has moved away meanwhile is not put back', async () => {
    writeFileSync(stagedFile(target), 'new')
    startPortableSwap({ target, packageFile: null, restart: false }, app.pid)
    renameSync(target, `${packageFile}.moved`)
    app.kill()
    await expect.poll(files, SOON).toEqual([])
    await sleep(2000)
    expect(files()).toEqual([])
  })
})

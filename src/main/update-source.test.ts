// The update source of an installed copy: the real electron-updater, reading releases from a local server that answers as
// GitHub does, with Electron's parts replaced (update-source.fixture.ts).
//
// Known gaps, held by evidence from real packages updated from a test feed: Squirrel.Mac's signature check, its unpacking
// and its replacing of the app; the Windows installer itself; that electron-updater picks the arm64 package in an app
// running translated (this test runs untranslated); that Electron emits `quit` when the app is forced to exit; and the
// portable file being replaced after the app has closed, whose script has tests of its own (portable-swap.test.ts).
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppUpdater } from 'electron-updater'
import type { PortableSwap } from './portable-swap'
import { GitHub, install } from './update-source.fixture'
import { chooseUpdates, createUpdater, installedUpdateSource, type InstalledCopy } from './update-source'

const APPLE_SILICON = process.arch === 'arm64'

let github: GitHub
let cleanups: (() => void)[]
beforeEach(async () => {
  github = new GitHub()
  await github.open()
  cleanups = [() => github.close()]
})
afterEach(() => {
  for (const cleanup of cleanups) cleanup()
})

/** An installation of `version` and its update source, over electron-updater's updater for `platform` */
function installation(
  version: string,
  platform: InstalledCopy['platform'] = 'win32',
  { appleSilicon = APPLE_SILICON, portableFile = null as string | null, startSwap = (_swap: PortableSwap): void => {} } = {}
) {
  const { app, squirrel, home, remove } = install(version, github)
  cleanups.push(remove)
  /** What the Windows installer was started with */
  const installerRuns: { isSilent: boolean; isForceRunAfter: boolean }[] = []
  const create = async (): Promise<AppUpdater> =>
    Object.assign(await createUpdater(platform), {
      logger: null,
      // electron-updater's own way to read another platform's update information than the machine's. For a portable copy it
      // may also ask for a list of changed parts, as outside a test, which the app has to keep it from
      _testOnlyOptions: { platform, isUseDifferentialDownload: portableFile !== null },
      doInstall: ({ isSilent, isForceRunAfter }: { isSilent: boolean; isForceRunAfter: boolean }) => {
        installerRuns.push({ isSilent, isForceRunAfter })
        return true
      }
    })
  const source = installedUpdateSource({ platform, portableFile, appleSilicon, app, nativeUpdater: squirrel }, create, startSwap)
  return { source, app, squirrel, home, installerRuns }
}

/** What an installation of `running` is offered, once the package has been downloaded */
async function offered(running: string): Promise<string | null> {
  const found = await installation(running).source.check(() => {})
  await found?.downloaded
  return found?.version ?? null
}

/** Whether something is still open after everything that could settle it has had its time */
const stillOpen = (promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([promise.then(() => false, () => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 60))])

describe('which release an installation is offered (app-update::US-004)', () => {
  // The releases in the order they were published
  it.each([
    ['a formal release, the newest formal one', '1.2.3', ['1.2.3', '1.3.0-beta.1', '1.3.0', '1.4.0-alpha.1', '1.4.0-beta.1'], '1.3.0'],
    ['a formal release with only prereleases after it, nothing', '1.3.0', ['1.3.0', '1.4.0-alpha.1', '1.4.0-beta.1'], null],
    ['a beta, the next beta, by number and not as text', '1.3.0-beta.9', ['1.2.3', '1.3.0-beta.9', '1.3.0-beta.10'], '1.3.0-beta.10'],
    ['a beta, never an alpha', '1.3.0-beta.1', ['1.2.3', '1.3.0-beta.1', '1.4.0-alpha.1'], null],
    ['a beta, the beta behind a newer alpha', '1.3.0-beta.1', ['1.2.3', '1.3.0-beta.1', '1.3.0-beta.2', '1.4.0-alpha.1'], '1.3.0-beta.2'],
    ['a beta, its formal release', '1.3.0-beta.2', ['1.3.0-beta.2', '1.3.0'], '1.3.0'],
    ['an alpha, the next alpha', '1.3.0-alpha.1', ['1.2.3', '1.3.0-alpha.1', '1.3.0-alpha.2'], '1.3.0-alpha.2'],
    ['an alpha, a beta', '1.3.0-alpha.2', ['1.2.3', '1.3.0-alpha.2', '1.3.0-beta.1'], '1.3.0-beta.1'],
    ['an alpha, a formal release', '1.3.0-alpha.2', ['1.3.0-alpha.2', '1.3.0'], '1.3.0'],
    ['a formal release newer than the one marked Latest, nothing', '1.4.0', ['1.2.3', '1.3.0'], null],
    ['a beta newer than the newest release, nothing', '1.4.0-beta.2', ['1.4.0-beta.1', '1.3.0'], null]
  ])('to %s', async (_what, running, releases, expected) => {
    for (const version of releases) github.publish(version)
    expect(await offered(running)).toBe(expected)
  })
})

describe('what the requests carry and where they go (app-update::CON-001, app-update::CON-002)', () => {
  it.each([
    ['installed copies', 'Transfer-1.3.0-win-setup-update.exe', null],
    ['portable copies', 'Transfer-1.3.0-win-portable-update.exe', 'D:\\Transfer.exe']
  ])('only GitHub is asked, for the package of this edition, and two %s ask in the same words', async (_what, name, portableFile) => {
    github.publish('1.3.0')
    const asked = []
    for (const running of ['1.2.3', '1.2.3']) {
      github.requests.length = 0
      const copy = installation(running, 'win32', { portableFile })
      await (await copy.source.check(() => {}))!.downloaded
      asked.push([...github.requests])
      // electron-updater would keep an identifier of its own here
      expect(readdirSync(copy.app.userData)).toEqual([])
    }
    expect(asked[0].map((r) => `${r.host}${r.path.replace(/\?.*/, '')}`)).toEqual([
      'github.com/aloong-planet/transfer/releases.atom',
      'github.com/aloong-planet/transfer/releases/latest',
      'github.com/aloong-planet/transfer/releases/tag/v1.3.0',
      'github.com/aloong-planet/transfer/releases/download/v1.3.0/latest.yml',
      'release-assets.githubusercontent.com/1.3.0/latest.yml',
      `github.com/aloong-planet/transfer/releases/download/v1.3.0/${name}`,
      `release-assets.githubusercontent.com/1.3.0/${name}`
    ])
    const identifiers = asked[0].map((r) => r.headers['x-user-staging-id']).filter((id) => id !== undefined)
    expect(new Set(identifiers)).toEqual(new Set(['00000000-0000-4000-8000-000000000000']))
    expect(asked[1]).toEqual(asked[0])
  })
})

describe('an answer that cannot be used is a failed check, and nothing is downloaded (app-update, Failure modes and boundaries, Checking)', () => {
  const without = (name: string) => (info: string): string =>
    info.replace(new RegExp(`  - url: \\S*${name}\\n    sha512: .*\\n    size: .*\\n`), '')

  it.each([
    ['a version no release can have', 'win32', true, (info: string) => info.replace('version: 1.3.0', 'version: 1.3.0+5'), /not a release's/],
    ['a version no release can have, though it is an older one', 'win32', true, (info: string) => info.replace('version: 1.3.0', 'version: 1.0.0-rc.1'), /not a release's/],
    ['a version that is markup', 'win32', true, (info: string) => info.replace('version: 1.3.0', 'version: "<b>1.3.0</b>"'), /does not have a valid semver version/],
    ['no file at all', 'win32', true, (info: string) => info.replace(/files:[^]*?path:/, 'files: []\npath:'), /does not list the package/],
    ['only the portable edition for Windows', 'win32', true, without('win-setup-update.exe'), /does not list the package/],
    ['no Apple silicon package, for a Mac with it', 'darwin', true, without('mac-arm64.zip'), /does not list the package/],
    ['no Intel package, for an Intel Mac', 'darwin', false, without('mac-x64.zip'), /does not list the package/],
    ['an empty file', 'win32', true, () => '', /Cannot parse update info/]
  ] as const)('%s', async (_what, platform, appleSilicon, change, reason) => {
    github.publish('1.3.0', change)
    const { source } = installation('1.2.3', platform, { appleSilicon })
    await expect(source.check(() => {})).rejects.toThrow(reason)
    expect(github.requests.filter((r) => /\.(exe|zip)/.test(r.path))).toEqual([])
  })

  it('no portable package, for a portable copy', async () => {
    github.publish('1.3.0', without('win-portable-update.exe'))
    const { source } = installation('1.2.3', 'win32', { portableFile: 'D:\\Transfer.exe' })
    await expect(source.check(() => {})).rejects.toThrow('does not list the package')
    expect(github.requests.filter((r) => r.path.includes('.exe'))).toEqual([])
  })

  it('a release without update information, as those before the first updating version', async () => {
    github.publish('1.3.0', null)
    await expect(installation('1.2.3').source.check(() => {})).rejects.toThrow('Cannot find latest.yml')
  })

  it('offline; and the next check, back online, finds the release', async () => {
    github.publish('1.3.0')
    const { source } = installation('1.2.3')
    github.online = false
    await expect(source.check(() => {})).rejects.toThrow('ERR_INTERNET_DISCONNECTED')
    github.online = true
    expect((await source.check(() => {}))?.version).toBe('1.3.0')
  })
})

describe('the download', () => {
  it('reports its progress', async () => {
    github.publish('1.3.0')
    const seen: number[] = []
    await (await installation('1.2.3').source.check((percent) => seen.push(percent)))!.downloaded
    expect(seen.at(-1)).toBe(100)
  })

  it('a package that is not the one the update information describes is a failed download, and the next check downloads again', async () => {
    github.publish('1.3.0', (info) => info.replace(/sha512: \S+/, `sha512: ${Buffer.alloc(64).toString('base64')}`))
    const { source, home } = installation('1.2.3')
    await expect((await source.check(() => {}))!.downloaded).rejects.toThrow('sha512 checksum mismatch')
    expect(packagesIn(home)).toEqual([])
    github.publish('1.3.1')
    const again = await source.check(() => {})
    await again!.downloaded
    expect(again!.version).toBe('1.3.1')
  })

  it('a connection that breaks off is a failed download', async () => {
    github.publish('1.3.0')
    github.breaksOff = 'Transfer-1.3.0-win-setup-update.exe'
    const { source, home } = installation('1.2.3')
    await expect((await source.check(() => {}))!.downloaded).rejects.toThrow(/aborted|reset|hang up/i)
    expect(packagesIn(home)).toEqual([])
  })
})

/** The packages downloaded under a home, wherever the platform puts its caches */
function packagesIn(home: string): string[] {
  return readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((path) => /\.(exe|zip)$/.test(path))
}

describe('installing on Windows', () => {
  async function downloaded() {
    github.publish('1.3.0')
    const copy = installation('1.2.3', 'win32')
    await (await copy.source.check(() => {}))!.downloaded
    return copy
  }

  it('a click quits the app, and only then starts the installer, without its pages and starting the app again (app-update::US-001/AC-03, app-update::REQ-008/AC-02)', async () => {
    const { source, app, installerRuns } = await downloaded()
    void source.install()
    await expect.poll(() => app.quits).toBe(1)
    expect(installerRuns).toEqual([])
    app.emit('quit', {}, 0)
    expect(installerRuns).toEqual([{ isSilent: true, isForceRunAfter: true }])
  })

  it('quitting without a click installs without starting the app again (app-update::US-001/AC-04, app-update::CON-003)', async () => {
    const { app, installerRuns } = await downloaded()
    app.emit('quit', {}, 0)
    expect(installerRuns).toEqual([{ isSilent: true, isForceRunAfter: false }])
  })

  it('quitting during the download installs nothing', async () => {
    github.publish('1.3.0')
    const { source, app, installerRuns } = installation('1.2.3', 'win32')
    const found = await source.check(() => {})
    app.emit('quit', {}, 0)
    await found!.downloaded
    expect(installerRuns).toEqual([])
  })

  it('a package that is gone when the user clicks is a failed install, and the app stays open', async () => {
    const { source, app, home } = await downloaded()
    const [file] = packagesIn(home)
    rmSync(join(home, file))
    await expect(source.install()).rejects.toThrow('ENOENT')
    expect(app.quits).toBe(0)
  })
})

describe('installing the Windows portable edition', () => {
  /** What the launcher's file is called when the user keeps it as downloaded, in a folder named to catch bad quoting */
  const NAME = "Transfer-1.2.3-win-portable [1] it's 便携.exe"
  // The update's copy of the package holds the bytes of the one people download
  const PACKAGE = 'bytes of Transfer-1.3.0-win-portable.exe'

  function portable(startSwap?: (swap: PortableSwap) => void) {
    const folder = mkdtempSync(join(tmpdir(), "transfer it's 便携 "))
    const portableFile = join(folder, NAME)
    writeFileSync(portableFile, 'the old version')
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }))
    /** What was replaced how, and how often the app had been told to quit by then */
    const swaps: (PortableSwap & { quits: number })[] = []
    const record = (swap: PortableSwap): void => void swaps.push({ ...swap, quits: copy.app.quits })
    const copy = installation('1.2.3', 'win32', { portableFile, startSwap: startSwap ?? record })
    return { ...copy, folder, portableFile, swaps }
  }
  async function downloaded(startSwap?: (swap: PortableSwap) => void) {
    github.publish('1.3.0')
    const copy = portable(startSwap)
    await (await copy.source.check(() => {}))!.downloaded
    return copy
  }

  it('a click puts the new file beside the old one and starts the replacing before the app quits, once (app-update::US-001/AC-03, app-update::REQ-008/AC-03)', async () => {
    const { source, app, folder, portableFile, swaps, installerRuns } = await downloaded()
    await source.install()
    expect(readFileSync(`${portableFile}.transfer-update`, 'utf8')).toBe(PACKAGE)
    expect(readdirSync(folder)).toHaveLength(2)
    expect(app.quits).toBe(1)
    app.emit('quit', {}, 0)
    expect(swaps).toEqual([{ target: portableFile, packageFile: null, restart: true, quits: 0 }])
    expect(installerRuns).toEqual([])
  })

  it('quitting without a click replaces the file without starting the app again (app-update::US-001/AC-04, app-update::CON-003)', async () => {
    const { app, home, portableFile, swaps, installerRuns } = await downloaded()
    app.emit('quit', {}, 0)
    const [file] = packagesIn(home)
    expect(swaps).toEqual([{ target: portableFile, packageFile: join(home, file), restart: false, quits: 0 }])
    expect(readFileSync(join(home, file), 'utf8')).toBe(PACKAGE)
    expect(installerRuns).toEqual([])
  })

  it('the app ending with an error replaces nothing', async () => {
    const { app, swaps } = await downloaded()
    app.emit('quit', {}, 1)
    expect(swaps).toEqual([])
  })

  it('quitting during the download replaces nothing', async () => {
    github.publish('1.3.0')
    const { source, app, swaps } = portable()
    const found = await source.check(() => {})
    app.emit('quit', {}, 0)
    await found!.downloaded
    expect(swaps).toEqual([])
  })

  it('quitting while a click still copies the new file replaces it as without a click', async () => {
    const { source, app, swaps } = await downloaded()
    const installing = source.install()
    app.emit('quit', {}, 0)
    expect(swaps).toMatchObject([{ packageFile: expect.stringContaining('win-portable-update.exe'), restart: false }])
    await installing
  })

  // Neither root nor Windows is refused by the permission bits
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a folder that does not allow writing is a failed install, the app stays open, and quitting does not try again',
    async () => {
      const { source, app, folder, swaps } = await downloaded()
      chmodSync(folder, 0o555)
      cleanups.unshift(() => chmodSync(folder, 0o755))
      await expect(source.install()).rejects.toThrow('EACCES')
      expect(app.quits).toBe(0)
      expect(readdirSync(folder)).toEqual([NAME])
      app.emit('quit', {}, 0)
      expect(swaps).toEqual([])
    }
  )

  it('replacing that cannot be started is a failed install with nothing left beside the file, and the next check offers the update again', async () => {
    const { source, app, folder } = await downloaded(() => {
      throw new Error('spawnSync powershell.exe ENOENT')
    })
    await expect(source.install()).rejects.toThrow('ENOENT')
    expect(app.quits).toBe(0)
    expect(readdirSync(folder)).toEqual([NAME])
    const again = await source.check(() => {})
    await again!.downloaded
    expect(again!.version).toBe('1.3.0')
  })
})

describe('installing on macOS, with Squirrel.Mac', () => {
  async function fetchedBySquirrel() {
    github.publish('1.3.0')
    const copy = installation('1.2.3', 'darwin')
    const fetched = new Promise((resolve) => copy.squirrel.once('test:fetched', resolve))
    const found = (await copy.source.check(() => {}))!
    // Observed from the start, as the controller does
    found.downloaded.catch(() => {})
    await fetched
    return { ...copy, found }
  }

  it("the update is this machine's package, and counts as downloaded once Squirrel has accepted it (app-update::REQ-008/AC-01)", async () => {
    const { squirrel, found } = await fetchedBySquirrel()
    expect(squirrel.fetched?.toString()).toBe(`bytes of Transfer-1.3.0-mac-${APPLE_SILICON ? 'arm64' : 'x64'}.zip`)
    expect(await stillOpen(found.downloaded)).toBe(true)
    squirrel.emit('update-downloaded')
    await found.downloaded
  })

  it('a package Squirrel refuses is a failed download, and the one after it is awaited anew', async () => {
    const { source, squirrel, found } = await fetchedBySquirrel()
    // At once, before electron-updater itself has finished
    squirrel.emit('error', new Error('Code signature at URL file:///x/Transfer.app did not pass validation'))
    await expect(found.downloaded).rejects.toThrow('did not pass validation')
    const fetched = new Promise((resolve) => squirrel.once('test:fetched', resolve))
    const again = (await source.check(() => {}))!
    await fetched
    expect(await stillOpen(again.downloaded)).toBe(true)
    squirrel.emit('update-downloaded')
    await again.downloaded
  })

  it('a click hands the restart to Squirrel, and an error it reports then is a failed install', async () => {
    const { source, squirrel, found } = await fetchedBySquirrel()
    squirrel.emit('update-downloaded')
    await found.downloaded
    const installing = source.install()
    expect(await stillOpen(installing)).toBe(true)
    expect(squirrel.installs).toBe(1)
    squirrel.emit('error', new Error('could not write the update request'))
    await expect(installing).rejects.toThrow('could not write the update request')
  })
})

describe('how a run is updated (app-update::REQ-006, app-update::REQ-008)', () => {
  const run = { store: false, packaged: true, platform: 'win32' as NodeJS.Platform, executable: '/apps/Transfer.exe', env: {} as Record<string, string> }
  const portable = { PORTABLE_EXECUTABLE_FILE: 'D:\\Transfer.exe' }

  it.each([
    ['an installed copy', {}, { copy: 'self', script: null, portableFile: null }],
    ['the App Store version', { store: true }, { copy: 'store', script: null, portableFile: null }],
    ['a run from source', { packaged: false }, { copy: 'source', script: null, portableFile: null }],
    ['the Windows portable edition', { env: portable }, { copy: 'self', script: null, portableFile: 'D:\\Transfer.exe' }],
    ['a run from source with a script', { packaged: false, env: { TRANSFER_UPDATE_SCRIPT: '/tmp/s.json' } }, { copy: 'self', script: '/tmp/s.json', portableFile: null }],
    ['a run from source with an empty script variable', { packaged: false, env: { TRANSFER_UPDATE_SCRIPT: '' } }, { copy: 'source', script: null, portableFile: null }]
  ])('%s', (_what, change, expected) => {
    expect(chooseUpdates({ ...run, ...change })).toEqual(expected)
  })

  it("a copy installed by the installer is not taken for the portable app it was opened from, whose variable it inherited", () => {
    const folder = mkdtempSync(join(tmpdir(), 'transfer-installed-'))
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }))
    writeFileSync(join(folder, 'Uninstall Transfer.exe'), '')
    expect(chooseUpdates({ ...run, executable: join(folder, 'Transfer.exe'), env: portable }).portableFile).toBeNull()
  })
})

it('the packaged app is told to read this repository on GitHub (app-update::CON-002)', () => {
  const { home } = installation('1.2.3')
  expect(existsSync(join(home, 'resources', 'app-update.yml'))).toBe(true)
  expect(readFileSync(join(home, 'resources', 'app-update.yml'), 'utf8')).toBe(
    'provider: github\nowner: aloong-planet\nrepo: transfer\nupdaterCacheDirName: transfer-updater\n'
  )
})

// How this copy is updated, and electron-updater as the update source of an installed one (docs/specs/app-update.md,
// ADR-0030). Electron's own objects are handed in, so that the tests drive the real electron-updater without Electron.
import { existsSync } from 'node:fs'
import { access, copyFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { AppUpdater, NsisUpdater } from 'electron-updater'
import { isReleaseVersion, type UpdateCopy } from '@shared/update'
import { stagedFile, startPortableSwap } from './portable-swap'
import type { FoundUpdate, UpdateSource } from './update-controller'

/**
 * How a run is updated. `TRANSFER_UPDATE_SCRIPT` names a scripted source (update-script.ts) and makes a run from source
 * behave as a copy that updates itself; an installed copy refuses it at launch (ADR-0024). `portableFile` is the user's own
 * file of a Windows portable copy, and null for every other copy.
 */
export function chooseUpdates(run: {
  /** The Mac App Store build */
  store: boolean
  packaged: boolean
  platform: NodeJS.Platform
  /** The running executable */
  executable: string
  env: Readonly<Record<string, string | undefined>>
}): { copy: UpdateCopy; script: string | null; portableFile: string | null } {
  const script = run.env['TRANSFER_UPDATE_SCRIPT']
  if (script) return { copy: 'self', script, portableFile: null }
  if (run.store) return { copy: 'store', script: null, portableFile: null }
  if (!run.packaged) return { copy: 'source', script: null, portableFile: null }
  return { copy: 'self', script: null, portableFile: run.platform === 'win32' ? portableFileOf(run) : null }
}

/**
 * The portable edition's launcher sets PORTABLE_EXECUTABLE_FILE to the path of the file the user started. An installed copy
 * can have inherited it from another portable app it was opened from, whose file must not be touched; the uninstaller
 * beside its executable tells it (app-update, Failure modes and boundaries, Installing).
 */
function portableFileOf(run: { executable: string; env: Readonly<Record<string, string | undefined>> }): string | null {
  const uninstaller = join(dirname(run.executable), `Uninstall ${basename(run.executable)}`)
  return existsSync(uninstaller) ? null : run.env['PORTABLE_EXECUTABLE_FILE'] || null
}

/** Electron's own autoUpdater: Squirrel.Mac on macOS */
export interface NativeUpdater {
  on(event: 'update-downloaded' | 'error', listener: (...args: any[]) => void): unknown
  removeListener(event: 'update-downloaded' | 'error', listener: (...args: any[]) => void): unknown
}

/** An installed copy and the parts of Electron an install needs */
export interface InstalledCopy {
  platform: 'darwin' | 'win32'
  /** The user's own file when this is the Windows portable edition */
  portableFile: string | null
  /** Whether the Mac has Apple silicon, also while the app runs translated */
  appleSilicon: boolean
  app: {
    once(event: 'quit', listener: (event: unknown, exitCode: number) => void): unknown
    prependOnceListener(event: 'quit', listener: () => void): unknown
    quit(): void
  }
  nativeUpdater: NativeUpdater
}

/**
 * The `x-user-staging-id` electron-updater sends with its requests, the same in every installation. Its own is random, one
 * per installation, and would tell installations apart (app-update::CON-001/AC-02).
 */
const SHARED_STAGING_ID = '00000000-0000-4000-8000-000000000000'

/**
 * electron-updater's updater for a platform. The rest of its settings are its defaults, which the app relies on: install a
 * downloaded update when the app quits, never go back to an older version, and offer prereleases only while a prerelease
 * is running. The feed is the app-update.yml electron-builder puts into the app from its `publish` setting.
 */
export async function createUpdater(platform: InstalledCopy['platform']): Promise<AppUpdater> {
  const { MacUpdater, NsisUpdater } = await import('electron-updater')
  const updater = platform === 'darwin' ? new MacUpdater() : new NsisUpdater()
  // Downloading waits until the answer has been checked here
  updater.autoDownload = false
  updater.disableWebInstaller = true
  // The private field that would make the random identifier and keep it in the data directory
  ;(updater as unknown as { stagingUserIdPromise: { value: Promise<string> } }).stagingUserIdPromise = {
    value: Promise.resolve(SHARED_STAGING_ID)
  }
  return updater
}

/** The package this copy installs, of those a release's update information lists (app-update::REQ-008) */
function packageFor<F extends { url: string }>(files: readonly F[] | undefined, copy: InstalledCopy): F | undefined {
  if (!Array.isArray(files)) return undefined
  const endingIn = (ending: string): F | undefined => files.find((file) => typeof file?.url === 'string' && file.url.endsWith(ending))
  const portable = '-win-portable-update.exe'
  if (copy.platform === 'darwin') return endingIn(copy.appleSilicon ? '-arm64.zip' : '-x64.zip')
  if (copy.portableFile !== null) return endingIn(portable)
  const first = endingIn('.exe')
  return first?.url.endsWith(portable) ? undefined : first
}

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

/** The update source of an installed copy. electron-updater is loaded at the first check, so other runs never load it */
export function installedUpdateSource(copy: InstalledCopy, create = createUpdater, startSwap = startPortableSwap): UpdateSource {
  let onProgress: (percent: number) => void = () => {}
  let created: Promise<AppUpdater> | null = null
  /** The downloaded package, on Windows; null also once it is no longer to be installed when the app quits */
  let packageFile: string | null = null

  const updater = (): Promise<AppUpdater> =>
    (created ??= create(copy.platform).then((u) => {
      u.on('download-progress', (progress) => onProgress(progress.percent))
      if (copy.portableFile !== null) replaceOnQuit(u, copy.portableFile)
      return u
    }))

  /** Quitting without a click replaces the portable file, as electron-updater installs the other packages then */
  function replaceOnQuit(u: AppUpdater, target: string): void {
    // Its package is no installer, and no release lists its changed parts
    u.autoInstallOnAppQuit = false
    u.disableDifferentialDownload = true
    copy.app.once('quit', (_event, exitCode) => {
      if (packageFile === null || exitCode !== 0) return
      try {
        startSwap({ target, packageFile, restart: false })
      } catch (error) {
        console.error('[update] could not replace the portable file on quitting:', error)
      }
    })
  }

  /** A click: whatever can fail while the app still runs is done before it quits, so that the user is told */
  async function replacePortableFile(target: string): Promise<void> {
    const staged = stagedFile(target)
    try {
      // Quitting meanwhile replaces the file as without a click: the script then copies the package anew
      await copyFile(packageFile ?? '', staged)
      startSwap({ target, packageFile: null, restart: true })
    } catch (error) {
      await rm(staged, { force: true }).catch(() => {})
      throw error
    } finally {
      packageFile = null
    }
    copy.app.quit()
  }

  /**
   * Downloads the package and waits until it can be installed. On macOS electron-updater is done once Squirrel.Mac has
   * fetched the package from it; Squirrel then still checks the signature and unpacks it, and only its own event tells
   * that it did (app-update, Failure modes and boundaries, Downloading).
   */
  async function download(u: AppUpdater): Promise<void> {
    if (copy.platform !== 'darwin') {
      ;[packageFile = null] = await u.downloadUpdate()
      return
    }
    const native = copy.nativeUpdater
    let stopListening = (): void => {}
    const staged = new Promise<void>((resolve, reject) => {
      const fail = (error: unknown): void => reject(asError(error))
      native.on('update-downloaded', resolve)
      native.on('error', fail)
      stopListening = () => {
        native.removeListener('update-downloaded', resolve)
        native.removeListener('error', fail)
      }
    })
    try {
      await Promise.all([u.downloadUpdate(), staged])
    } finally {
      stopListening()
    }
  }

  return {
    async check(progress): Promise<FoundUpdate | null> {
      const u = await updater()
      const answer = await u.checkForUpdates()
      if (!answer) throw new Error('the updater is not active')
      const { version, files } = answer.updateInfo
      if (!isReleaseVersion(version)) throw new Error('the feed answered with a version that is not a release\'s')
      if (!answer.isUpdateAvailable) return null
      const wanted = packageFor(files, copy)
      if (!wanted) throw new Error(`the release ${version} does not list the package this copy installs`)
      // electron-updater downloads from this same object, and would take the first package of the platform
      Object.assign(answer.updateInfo, { files: [wanted] })
      onProgress = progress
      return { version, downloaded: download(u) }
    },

    async install(): Promise<void> {
      if (copy.portableFile !== null) return replacePortableFile(copy.portableFile)
      const u = await updater()
      // electron-updater does not say when it had no file to start, so the file is looked for while the app still runs
      if (copy.platform === 'win32') await access(packageFile ?? '')
      return new Promise<void>((_resolve, reject) => {
        // An installer that cannot be started, or a package Squirrel.Mac refuses after all
        u.once('error', (error) => reject(asError(error)))
        if (copy.platform === 'darwin') {
          u.quitAndInstall()
          return
        }
        // The installer closes the app by force when it still runs a moment later, and quitting may take longer than that
        // (it closes the transfers first), so the installer starts once the app has quit. Ahead of electron-updater's own
        // handler, which would install without starting the app again.
        copy.app.prependOnceListener('quit', () => (u as NsisUpdater).install(true, true))
        copy.app.quit()
      })
    }
  }
}

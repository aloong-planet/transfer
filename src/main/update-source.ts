// How this copy is updated, and electron-updater as the update source of an installed one (docs/specs/app-update.md,
// ADR-0030). Electron's own objects are handed in, so that the tests drive the real electron-updater without Electron.
import { access } from 'node:fs/promises'
import type { AppUpdater, NsisUpdater } from 'electron-updater'
import { isReleaseVersion, type UpdateCopy } from '@shared/update'
import type { FoundUpdate, UpdateSource } from './update-controller'

/**
 * How a run is updated. `TRANSFER_UPDATE_SCRIPT` names a scripted source (update-script.ts) and makes a run from source
 * behave as a copy that updates itself; an installed copy refuses it at launch (ADR-0024).
 */
export function chooseUpdates(run: {
  /** The Mac App Store build */
  store: boolean
  packaged: boolean
  env: Readonly<Record<string, string | undefined>>
}): { copy: UpdateCopy; script: string | null } {
  const script = run.env['TRANSFER_UPDATE_SCRIPT']
  if (script) return { copy: 'self', script }
  if (run.store) return { copy: 'store', script: null }
  if (!run.packaged) return { copy: 'source', script: null }
  // Set by the portable edition's launcher to the path of the file the user started
  if (run.env['PORTABLE_EXECUTABLE_FILE']) return { copy: 'portable', script: null }
  return { copy: 'self', script: null }
}

/** Electron's own autoUpdater: Squirrel.Mac on macOS */
export interface NativeUpdater {
  on(event: 'update-downloaded' | 'error', listener: (...args: any[]) => void): unknown
  removeListener(event: 'update-downloaded' | 'error', listener: (...args: any[]) => void): unknown
}

/** An installed copy and the parts of Electron an install needs */
export interface InstalledCopy {
  platform: 'darwin' | 'win32'
  /** Whether the Mac has Apple silicon, also while the app runs translated */
  appleSilicon: boolean
  app: {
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

/** Whether a release's update information lists the package this copy installs (app-update::REQ-008) */
function listsPackage(files: unknown, copy: InstalledCopy): boolean {
  if (!Array.isArray(files)) return false
  const names = files.map((file: { url?: unknown } | null) => (typeof file?.url === 'string' ? file.url : ''))
  if (copy.platform === 'darwin') return names.some((name) => name.endsWith(copy.appleSilicon ? '-arm64.zip' : '-x64.zip'))
  // electron-updater takes the first .exe, which must not be the portable edition's
  const first = names.find((name) => name.endsWith('.exe'))
  return first !== undefined && !first.endsWith('-win-portable-update.exe')
}

const asError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

/** The update source of an installed copy. electron-updater is loaded at the first check, so other runs never load it */
export function installedUpdateSource(copy: InstalledCopy, create = createUpdater): UpdateSource {
  let onProgress: (percent: number) => void = () => {}
  let created: Promise<AppUpdater> | null = null
  /** The downloaded package, for the Windows install to look for */
  let packageFile: string | null = null

  const updater = (): Promise<AppUpdater> =>
    (created ??= create(copy.platform).then((u) => {
      u.on('download-progress', (progress) => onProgress(progress.percent))
      return u
    }))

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
      if (!listsPackage(files, copy)) throw new Error(`the release ${version} does not list the package this copy installs`)
      onProgress = progress
      return { version, downloaded: download(u) }
    },

    async install(): Promise<void> {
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

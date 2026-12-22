// The app update wired to Electron (docs/specs/app-update.md): which source this copy has, what the renderer is told, and
// how Settings is opened at its Updates section. The rules are in update-controller.ts and update-source.ts, which know no
// Electron; this file has none of its own beyond who asks before an install.
import { app, autoUpdater, powerMonitor } from 'electron'
import type { InstallAnswer, UpdatesView } from '@shared/update'
import { recordRunVersion } from './run-version'
import type { SettingsStore } from './settings'
import { UpdateController, type UpdateSource } from './update-controller'
import { scriptedUpdateSource } from './update-script'
import { chooseUpdates, installedUpdateSource } from './update-source'

export interface UpdatesDeps {
  settings: SettingsStore
  /** Whether any file, sent or received, has not finished (app-update::REQ-002/AC-01) */
  hasUnfinishedFile: () => boolean
  /** Sends the view to the main window */
  sendView: (view: UpdatesView) => void
  /** Brings the main window up, creating it when it is closed, and tells it that a request to open Updates is waiting */
  openUpdates: () => void
}

export interface Updates {
  view(): UpdatesView
  /** The launch's automatic check and the schedule after it */
  start(): void
  /** 立即检查 / Check Now */
  checkByHand(): void
  /** 检查更新… / Check for Updates… in the application menu; null when this copy has no such item */
  checkFromMenu: (() => void) | null
  /** A click that installs. `confirmed`: the user has answered the confirmation of app-update::REQ-002 */
  install(confirmed: boolean): InstallAnswer
  setAutoCheck(on: boolean): void
  /**
   * Whether Settings is to open at the Updates section, asked by the window once it can do it. A request stays until a
   * window takes it, so one made while the window is still loading is not lost.
   */
  takeRequest(): boolean
}

export function createUpdates(deps: UpdatesDeps): Updates {
  const { copy, script, portableFile } = chooseUpdates({
    store: process.mas === true,
    packaged: app.isPackaged,
    platform: process.platform,
    executable: process.execPath,
    env: process.env
  })
  const updatesItself = copy === 'self'
  let requested = false

  const open = (): void => {
    requested = true
    deps.openUpdates()
  }

  const view = (): UpdatesView => ({
    copy,
    version: app.getVersion(),
    autoCheck: deps.settings.getAutoUpdateCheck(),
    state: controller.state(),
    line: controller.line()
  })

  const source = (): UpdateSource | null => {
    if (script) return scriptedUpdateSource(script)
    if (!updatesItself) return null
    return installedUpdateSource({
      platform: process.platform === 'darwin' ? 'darwin' : 'win32',
      portableFile,
      appleSilicon: process.arch === 'arm64' || app.runningUnderARM64Translation,
      app,
      nativeUpdater: autoUpdater
    })
  }

  const controller = new UpdateController({
    source: source(),
    autoChecksOn: () => deps.settings.getAutoUpdateCheck(),
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms)
      return () => clearTimeout(timer)
    },
    changed: () => deps.sendView(view()),
    openUpdates: open
  })

  return {
    view,
    start(): void {
      if (!updatesItself) return
      // A run from source shares the installed app's data directory, so only a copy that updates itself writes the record
      controller.start(recordRunVersion(app.getPath('userData'), app.getVersion()))
      powerMonitor.on('resume', () => controller.wake())
    },
    checkByHand: () => controller.checkByHand(),
    checkFromMenu: updatesItself
      ? () => {
          open()
          controller.checkByHand()
        }
      : null,
    install(confirmed): InstallAnswer {
      if (!confirmed && controller.state().phase === 'ready' && deps.hasUnfinishedFile()) return 'needsConfirmation'
      controller.install()
      return 'started'
    },
    setAutoCheck(on): void {
      deps.settings.setAutoUpdateCheck(on)
      deps.sendView(view())
    },
    takeRequest(): boolean {
      const taken = requested
      requested = false
      return taken
    }
  }
}

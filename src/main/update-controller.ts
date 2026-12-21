// The app update's lifecycle and schedule (docs/specs/app-update.md, Implementation Decisions): the only thing that asks
// the update source for anything, and the one owner of what the button and the Updates section show.
import { IDLE_UPDATE, isUpdateInFlight, type UpdateLine, type UpdateState } from '@shared/update'

/** A newer version the source found and has started to download */
export interface FoundUpdate {
  version: string
  /** Settles when the update can be installed, or when the download fails */
  downloaded: Promise<void>
}

/** Where updates come from: GitHub's releases in an installed copy, a script in e2e (update-source.ts) */
export interface UpdateSource {
  /** Looks for a newer version and starts its download; null when there is none. Rejects when the check fails */
  check(onProgress: (percent: number) => void): Promise<FoundUpdate | null>
  /** Installs the downloaded update and starts the app again. When it works the app quits; it settles only by rejecting */
  install(): Promise<void>
}

export interface UpdateControllerDeps {
  /** null for a copy that does not update itself: nothing is ever checked (app-update::REQ-006/AC-01) */
  source: UpdateSource | null
  /** The switch as it stands when an automatic check falls due (app-update::REQ-007/AC-01) */
  autoChecksOn: () => boolean
  /** Wall-clock time in milliseconds */
  now: () => number
  /** Arms a one-shot timer and returns its cancel */
  setTimer: (fn: () => void, ms: number) => () => void
  /** Something the user sees has changed */
  changed: () => void
  /** Opens Settings at the Updates section (app-update::REQ-005/AC-03) */
  openUpdates: () => void
}

/** From one automatic check to the next while the app stays open (app-update::US-001/AC-02) */
export const CHECK_PERIOD_MS = 24 * 60 * 60 * 1000

const EMPTY_LINE: UpdateLine = { checking: false, outcome: null }

export class UpdateController {
  private current: UpdateState = IDLE_UPDATE
  private shownLine: UpdateLine = EMPTY_LINE
  /** When the next automatic check falls due, in wall-clock time */
  private nextDue = 0
  private cancelTimer: (() => void) | null = null

  constructor(private readonly deps: UpdateControllerDeps) {}

  state(): UpdateState {
    return this.current
  }

  line(): UpdateLine {
    return this.shownLine
  }

  /** The launch: its automatic check, and the schedule after it. `wentUp`: the version is higher than the one that last ran */
  start(wentUp: boolean): void {
    if (!this.deps.source) return
    if (wentUp) this.show(this.current, { checking: false, outcome: 'upToDate' })
    this.tick()
  }

  /**
   * The computer woke up: the check that fell due while it slept is made now, and the schedule runs on from it, so that a
   * timer that fires late adds none (app-update::REQ-007/AC-02).
   */
  wake(): void {
    if (this.cancelTimer && this.deps.now() >= this.nextDue) this.tick()
  }

  /**
   * A check the user asked for. With an update on its way there is nothing to ask, and the line already shows it
   * (app-update::US-003/AC-04); while another check runs, that one's outcome becomes the user's (app-update::US-003/AC-05).
   */
  checkByHand(): void {
    if (!this.deps.source || isUpdateInFlight(this.current.phase)) return
    this.show(this.current, { ...this.shownLine, checking: true })
    this.check()
  }

  /** The user clicked to install. Only a downloaded update installs, and once (app-update::REQ-003/AC-04) */
  install(): void {
    const source = this.deps.source
    if (!source || this.current.phase !== 'ready') return
    this.show({ ...this.current, phase: 'installing' })
    source.install().catch((error: unknown) => {
      console.error('[update] install failed:', error)
      this.show(IDLE_UPDATE, { checking: false, outcome: 'installFailed' })
      this.deps.openUpdates()
    })
  }

  /** An automatic check, if the switch allows it now, and the timer for the next one */
  private tick(): void {
    this.cancelTimer?.()
    if (this.deps.autoChecksOn()) this.check()
    this.nextDue = this.deps.now() + CHECK_PERIOD_MS
    this.cancelTimer = this.deps.setTimer(() => this.tick(), CHECK_PERIOD_MS)
  }

  private check(): void {
    const source = this.deps.source
    if (!source || this.current.phase !== 'idle') return
    this.show({ phase: 'checking', version: null, progress: 0 })
    source.check((percent) => this.onProgress(percent)).then(
      (found) => {
        if (!found) return this.checkEnded('upToDate')
        this.show({ phase: 'downloading', version: found.version, progress: 0 }, EMPTY_LINE)
        found.downloaded.then(
          () => this.show({ phase: 'ready', version: found.version, progress: 100 }),
          (error: unknown) => {
            console.error('[update] download failed:', error)
            this.show(IDLE_UPDATE)
          }
        )
      },
      (error: unknown) => {
        console.error('[update] check failed:', error)
        this.checkEnded('failed')
      }
    )
  }

  /** A check that found nothing or failed: only a user who asked is told (app-update::REQ-005/AC-01) */
  private checkEnded(outcome: 'upToDate' | 'failed'): void {
    this.show(IDLE_UPDATE, this.shownLine.checking ? { checking: false, outcome } : this.shownLine)
  }

  private onProgress(percent: number): void {
    if (this.current.phase !== 'downloading' || !Number.isFinite(percent)) return
    const progress = Math.min(100, Math.max(0, Math.round(percent)))
    if (progress !== this.current.progress) this.show({ ...this.current, progress })
  }

  private show(state: UpdateState, line: UpdateLine = this.shownLine): void {
    this.current = state
    this.shownLine = line
    this.deps.changed()
  }
}

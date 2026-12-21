// The app update contract between main and the renderer (docs/specs/app-update.md): the lifecycle, and what the Updates
// section shows of it. Every word the user reads comes from the dictionary; the version is the one text that comes from
// the feed, and it gets this far only after `isReleaseVersion` accepted it.

export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'ready' | 'installing'

export interface UpdateState {
  phase: UpdatePhase
  /** The version downloading, downloaded or installing; null while idle or checking */
  version: string | null
  /** The download's progress, a whole number from 0 to 100 */
  progress: number
}

export const IDLE_UPDATE: UpdateState = { phase: 'idle', version: null, progress: 0 }

/** The phases with an update on its way or waiting: they show the update button and answer a check without a request */
const IN_FLIGHT: Record<UpdatePhase, boolean> = {
  idle: false,
  checking: false,
  downloading: true,
  ready: true,
  installing: true
}

export function isUpdateInFlight(phase: UpdatePhase): boolean {
  return IN_FLIGHT[phase] === true
}

/** What the result line reports of the past while no update is in flight (app-update::REQ-004) */
export interface UpdateLine {
  /** A check asked for by hand is running */
  checking: boolean
  outcome: 'upToDate' | 'failed' | 'installFailed' | null
}

/**
 * How this copy is updated: by itself, by the App Store, not at all because it runs from source, or, for the Windows
 * portable edition, not yet.
 */
export type UpdateCopy = 'self' | 'store' | 'source' | 'portable'

/** All the renderer knows about updates, sent whole at every change */
export interface UpdatesView {
  copy: UpdateCopy
  /** The running version */
  version: string
  /** The switch 自动检查更新 / Check for updates automatically */
  autoCheck: boolean
  state: UpdateState
  line: UpdateLine
}

/** The answer to a click that installs: a file has not finished and the user has to confirm, or the install is on its way */
export type InstallAnswer = 'needsConfirmation' | 'started'

const NUMBER = '(?:0|[1-9]\\d*)'
const RELEASE_VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(?:alpha|beta)(?:\\.${NUMBER})?)?$`)

/**
 * Whether a version is one a release can have (mac-distribution::REQ-008): the same rule as scripts/release-tag.mjs, which
 * runs outside the app and cannot be imported here; update.test.ts holds the two together.
 */
export function isReleaseVersion(version: unknown): version is string {
  return typeof version === 'string' && RELEASE_VERSION.test(version)
}

/** The result line's text by its dictionary key, and whether it reads in the danger colour */
export interface UpdateLineText {
  key:
    | 'settings.update.checking'
    | 'settings.update.upToDate'
    | 'settings.update.checkFailed'
    | 'settings.update.downloading'
    | 'settings.update.ready'
    | 'update.installing'
    | 'settings.update.installFailed'
  /** For the texts that name the version */
  version?: string
  danger: boolean
}

/** What the result line reads, or null when it is empty (app-update::REQ-004) */
export function updateLineText(view: Pick<UpdatesView, 'state' | 'line'>): UpdateLineText | null {
  const { state, line } = view
  const version = state.version ?? ''
  if (state.phase === 'downloading') return { key: 'settings.update.downloading', version, danger: false }
  if (state.phase === 'ready') return { key: 'settings.update.ready', version, danger: false }
  if (state.phase === 'installing') return { key: 'update.installing', danger: false }
  if (line.checking) return { key: 'settings.update.checking', danger: false }
  if (line.outcome === 'upToDate') return { key: 'settings.update.upToDate', danger: false }
  if (line.outcome === 'failed') return { key: 'settings.update.checkFailed', danger: true }
  if (line.outcome === 'installFailed') return { key: 'settings.update.installFailed', danger: true }
  return null
}

/** The Updates section's one action and whether it can be used (app-update::REQ-003/AC-03) */
export function updateAction(phase: UpdatePhase): { action: 'check' | 'install'; enabled: boolean } {
  if (phase === 'ready' || phase === 'installing') return { action: 'install', enabled: phase === 'ready' }
  return { action: 'check', enabled: phase === 'idle' }
}

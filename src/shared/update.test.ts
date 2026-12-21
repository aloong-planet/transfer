// The app update contract's decisions: which versions from the feed are a release's, and what the Updates section shows.
import { describe, expect, it } from 'vitest'
import { IDLE_UPDATE, isReleaseVersion, updateAction, updateLineText, type UpdateLine, type UpdatePhase, type UpdateState } from './update'

/** The release workflow's tag check: the versions it releases are the ones the app may accept (mac-distribution::REQ-008) */
const releaseTagScript = new URL('../../scripts/release-tag.mjs', import.meta.url).href
const { checkReleaseTag } = (await import(/* @vite-ignore */ releaseTagScript)) as { checkReleaseTag: (tag: string, version: string) => unknown }
function workflowReleases(version: string): boolean {
  try {
    checkReleaseTag(`v${version}`, version)
    return true
  } catch {
    return false
  }
}

describe('isReleaseVersion', () => {
  it.each(['1.3.0', '10.0.12', '1.3.0-alpha', '1.3.0-beta', '1.3.0-beta.2', '1.3.0-alpha.10'])(
    'accepts a version the release workflow releases: %s',
    (version) => {
      expect(isReleaseVersion(version)).toBe(true)
      expect(workflowReleases(version)).toBe(true)
    }
  )

  it.each([
    'v1.3.0', '1.3', '1.3.0.1', '01.3.0', '1.3.0-rc.1', '1.3.0-beta2', '1.3.0-beta.02', '1.3.0-beta.1.2', '1.3.0-Beta',
    '1.3.0+5', '1.3.0-beta+5', ' 1.3.0', '1.3.0\n', '<b>1.3.0</b>', 'latest', ''
  ])('refuses any other text the feed could carry: %j', (version) => {
    expect(isReleaseVersion(version)).toBe(false)
    expect(workflowReleases(version)).toBe(false)
  })

  it.each([undefined, null, 1, {}])('refuses what is not a text: %j', (version) => {
    expect(isReleaseVersion(version)).toBe(false)
  })
})

const inFlight = (phase: UpdatePhase, progress = 100): UpdateState => ({ phase, version: '1.4.0', progress })
const line = (over: Partial<UpdateLine> = {}): UpdateLine => ({ checking: false, outcome: null, ...over })

describe('the result line (app-update::REQ-004)', () => {
  it.each([
    ['nothing has happened', line(), null],
    ['a check by hand is running', line({ checking: true }), { key: 'settings.update.checking', danger: false }],
    ['a check by hand found nothing newer', line({ outcome: 'upToDate' }), { key: 'settings.update.upToDate', danger: false }],
    ['a check by hand failed', line({ outcome: 'failed' }), { key: 'settings.update.checkFailed', danger: true }],
    ['an install failed', line({ outcome: 'installFailed' }), { key: 'settings.update.installFailed', danger: true }],
    ['a check by hand runs after one that failed', line({ checking: true, outcome: 'failed' }), { key: 'settings.update.checking', danger: false }]
  ])('with no update on its way, when %s', (_when, given, expected) => {
    expect(updateLineText({ state: IDLE_UPDATE, line: given })).toEqual(expected)
  })

  it('an automatic check while it runs leaves the earlier outcome in place', () => {
    const checking: UpdateState = { phase: 'checking', version: null, progress: 0 }
    expect(updateLineText({ state: checking, line: line({ outcome: 'upToDate' }) })).toEqual({ key: 'settings.update.upToDate', danger: false })
    expect(updateLineText({ state: checking, line: line() })).toBeNull()
  })

  it.each([
    [inFlight('downloading', 40), { key: 'settings.update.downloading', version: '1.4.0', danger: false }],
    [inFlight('ready'), { key: 'settings.update.ready', version: '1.4.0', danger: false }],
    [inFlight('installing'), { key: 'update.installing', danger: false }]
  ])('an update on its way takes the place of any earlier outcome: %j', (state, expected) => {
    expect(updateLineText({ state, line: line({ outcome: 'failed' }) })).toEqual(expected)
  })
})

describe('the one action of the Updates section (app-update::REQ-003/AC-03)', () => {
  it.each([
    ['idle', { action: 'check', enabled: true }],
    ['checking', { action: 'check', enabled: false }],
    ['downloading', { action: 'check', enabled: false }],
    ['ready', { action: 'install', enabled: true }],
    ['installing', { action: 'install', enabled: false }]
  ] as const)('while %s', (phase, expected) => {
    expect(updateAction(phase)).toEqual(expected)
  })
})

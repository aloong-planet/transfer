// The iPhone app's TestFlight command (scripts/ios-testflight.mjs): the build number and what a package must carry.
// Not covered here: archiving, signing and uploading, which need a Mac signed in to the team. `pnpm dist:ios` runs the
// first two and reads the real package back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildNumber, missingFrom } from './ios-testflight.mjs'

test('a later build has a higher build number, across an hour, a day and a year', () => {
  const builds = [
    ['2026-12-22T00:00:59Z', '20261222.0'],
    ['2026-12-22T00:07:00Z', '20261222.7'],
    ['2026-12-22T09:59:00Z', '20261222.959'],
    ['2026-12-22T10:00:00Z', '20261222.1000'],
    ['2026-12-31T23:59:00Z', '20261231.2359'],
    ['2027-01-01T00:00:00Z', '20270101.0']
  ]
  for (const [time, number] of builds) assert.equal(buildNumber(new Date(time)), number, time)
  // As Apple compares them: integer by integer
  const parts = builds.map(([, number]) => number.split('.').map(Number))
  for (let i = 1; i < parts.length; i++) {
    const [[day, minute], [nextDay, nextMinute]] = [parts[i - 1], parts[i]]
    assert.ok(nextDay > day || (nextDay === day && nextMinute > minute), builds[i][0])
  }
})

test('a package without the multicast entitlement or the privacy manifest is refused, naming what it lacks', () => {
  const entitlements = { 'com.apple.developer.networking.multicast': true, 'application-identifier': 'TEAM.app' }
  const files = ['Info.plist', 'PrivacyInfo.xcprivacy', 'Transfer']
  assert.deepEqual(missingFrom({ entitlements, files }), [])

  const unentitled = missingFrom({ entitlements: { 'application-identifier': 'TEAM.app' }, files })
  assert.equal(unentitled.length, 1)
  assert.match(unentitled[0], /networking\.multicast/)

  const undeclared = missingFrom({ entitlements, files: ['Info.plist', 'Transfer'] })
  assert.equal(undeclared.length, 1)
  assert.match(undeclared[0], /PrivacyInfo\.xcprivacy/)
})

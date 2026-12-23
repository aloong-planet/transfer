#!/usr/bin/env node
// The iPhone app for TestFlight, in two steps so that nothing leaves this Mac unasked (docs/ops/ios-build.md):
//
//   pnpm dist:ios      archive the committed app, export the package Apple would get, and check it
//   pnpm upload:ios    check it again and send that archive to App Store Connect
//
// Both need a Mac with Xcode, signed in to the team under Settings > Accounts.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = join('release', 'ios')
const ARCHIVE = join(OUT, 'Transfer.xcarchive')
const PACKAGE = join(OUT, 'export', 'Transfer.ipa')
const MULTICAST = 'com.apple.developer.networking.multicast'

/**
 * The build number of a build made at `date`: the day, a dot, and the time as a plain number, in UTC. App Store Connect
 * refuses a number it already has and TestFlight offers the highest; taken from the clock, each is higher than the last
 * without a counter to keep.
 */
export function buildNumber(date) {
  const day = date.getUTCFullYear() * 10_000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate()
  return `${day}.${date.getUTCHours() * 100 + date.getUTCMinutes()}`
}

/** What a package lacks that fails only later: silently on a tester's phone, or by mail after the upload */
export function missingFrom({ entitlements, files }) {
  const missing = []
  if (entitlements[MULTICAST] !== true) missing.push(`the entitlement ${MULTICAST}: the phone cannot announce itself`)
  if (!files.includes('PrivacyInfo.xcprivacy')) missing.push('PrivacyInfo.xcprivacy at the root of the app: Apple refuses the upload')
  return missing
}

function run(command, args, options = {}) {
  const env = { DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer', ...process.env }
  return execFileSync(command, args, { env, stdio: 'inherit', ...options })
}

function readPlist(input) {
  return JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', '--', '-'], { input, stdio: ['pipe', 'pipe', 'inherit'] }))
}

function exportArchive(destination, path) {
  const options = join(OUT, `export-options-${destination}.json`)
  // Xcode would otherwise replace the build number while uploading, and the build in TestFlight would not be the one checked
  writeFileSync(options, JSON.stringify({ method: 'app-store-connect', destination, signingStyle: 'automatic', manageAppVersionAndBuildNumber: false }))
  run('plutil', ['-convert', 'xml1', options])
  run('xcodebuild', ['-exportArchive', '-archivePath', ARCHIVE, '-exportPath', path, '-exportOptionsPlist', options, '-allowProvisioningUpdates'])
}

/** Checks the exported package and returns the version it carries */
function checkPackage() {
  if (!existsSync(PACKAGE)) throw new Error(`there is no ${PACKAGE}: run pnpm dist:ios first`)
  const dir = mkdtempSync(join(tmpdir(), 'transfer-ios-'))
  try {
    run('unzip', ['-q', PACKAGE, '-d', dir])
    const app = join(dir, 'Payload', 'Transfer.app')
    const signed = run('codesign', ['-d', '--entitlements', '-', '--xml', app], { stdio: ['ignore', 'pipe', 'ignore'] })
    const missing = missingFrom({ entitlements: signed.length > 0 ? readPlist(signed) : {}, files: readdirSync(app) })
    if (missing.length > 0) throw new Error(`the package lacks ${missing.join('; and ')}`)
    const info = readPlist(readFileSync(join(app, 'Info.plist')))
    return `${info.CFBundleShortVersionString} (${info.CFBundleVersion})`
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function build() {
  const changed = run('git', ['status', '--porcelain', '--', 'ios'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (changed !== '') throw new Error(`ios/ has uncommitted changes, so no commit would say what testers got:\n${changed}`)
  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })
  run('xcodebuild', [
    'archive', '-quiet', '-project', 'ios/Transfer.xcodeproj', '-scheme', 'Transfer', '-destination', 'generic/platform=iOS',
    '-archivePath', ARCHIVE, '-allowProvisioningUpdates', `CURRENT_PROJECT_VERSION=${buildNumber(new Date())}`
  ])
  exportArchive('export', join(OUT, 'export'))
  console.log(`[ios] ${PACKAGE} is ${checkPackage()}; nothing was uploaded. pnpm upload:ios sends it to App Store Connect`)
}

function upload() {
  const version = checkPackage()
  exportArchive('upload', join(OUT, 'upload'))
  console.log(`[ios] uploaded ${version}; it shows in TestFlight once App Store Connect has processed it`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const step = { build, upload }[process.argv[2]]
    if (step === undefined) throw new Error('say which step: build or upload')
    step()
  } catch (error) {
    console.error(`[ios] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

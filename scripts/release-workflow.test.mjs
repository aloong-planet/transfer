// The release workflow (.github/workflows/build.yml): in which order its jobs run and on which event, and what reaches
// R2. The conditions are evaluated for each way a run starts, not compared as text, and the R2 steps' own commands run
// over the files both platforms package, with a stand-in for the aws command. The macOS job's packaging tiers are in
// src/shared/dmg-notarization.test.ts.
//
// Gap: GitHub's own evaluation of the workflow, the artifact upload and download, and R2 itself run only in a real run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { releaseSet } from './fixtures/release-set.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const workflow = YAML.parse(readFileSync(join(ROOT, '.github/workflows/build.yml'), 'utf8'))
const { jobs } = workflow

const push = (tag) => ({ event_name: 'push', ref: `refs/tags/${tag}`, ref_name: tag })
const dispatch = (ref) => ({ event_name: 'workflow_dispatch', ref, ref_name: ref.replace(/^refs\/(?:heads|tags)\//, '') })

/** Whether a condition holds for a run. The workflow's operators and these two functions mean the same in JavaScript */
function holds(condition, github) {
  assert.doesNotMatch(condition, /\b(?:always|failure|cancelled)\s*\(/)
  const startsWith = (text, prefix) => text.startsWith(prefix)
  const contains = (text, part) => text.includes(part)
  return new Function('github', 'startsWith', 'contains', `return ${condition}`)(github, startsWith, contains)
}

test('the tag is checked on every tag push before either platform packages, and a refused tag stops both (mac-distribution::REQ-008/AC-02)', () => {
  const check = jobs.tag.steps.find((step) => step.run === 'node scripts/release-tag.mjs')
  assert.equal(holds(check.if, push('v1.3.0-rc')), true)
  // A manual run has no tag to check, and must still reach the packaging: a job whose `needs` was skipped is skipped
  assert.equal(holds(check.if, dispatch('refs/heads/master')), false)
  assert.equal(jobs.tag.if, undefined)
  for (const platform of ['build-win', 'build-mac']) {
    assert.equal(jobs[platform].needs, 'tag', platform)
    assert.equal(jobs[platform].if, undefined, platform)
  }
})

test('a release is published on a tag push only, after both platforms packaged (mac-distribution::CON-004, mac-distribution::US-003/AC-02, mac-distribution::US-004/AC-02)', () => {
  assert.deepEqual([...jobs.publish.needs].sort(), ['build-mac', 'build-win'])
  assert.equal(holds(jobs.publish.if, push('v1.3.0')), true)
  assert.equal(holds(jobs.publish.if, push('v1.3.0-beta.1')), true)
  assert.equal(holds(jobs.publish.if, dispatch('refs/heads/master')), false)
  // A manual run can be started on a tag: its ref then looks like a release's
  assert.equal(holds(jobs.publish.if, dispatch('refs/tags/v1.3.0')), false)
  assert.ok(jobs.publish.steps.some((step) => step.run === 'node scripts/publish-release.mjs artifact'))
})

test('only the publish job may write to the repository (mac-distribution::CON-004)', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  const own = Object.entries(jobs).filter(([, job]) => job.permissions !== undefined).map(([name, job]) => [name, job.permissions])
  assert.deepEqual(own, [['publish', { contents: 'write' }]])
})

test('R2 is synced after the release is public, for a formal tag only (mac-distribution::US-001/AC-02, mac-distribution::US-002/AC-02)', () => {
  assert.equal(jobs.sync.needs, 'publish')
  assert.equal(holds(jobs.sync.if, push('v1.3.0')), true)
  for (const tag of ['v1.3.0-beta', 'v1.3.0-alpha', 'v1.3.0-beta.2', 'v1.3.0-alpha.10']) assert.equal(holds(jobs.sync.if, push(tag)), false, tag)
  assert.equal(holds(jobs.sync.if, dispatch('refs/tags/v1.3.0')), false)
})

test('no failed step is passed over (mac-distribution::REQ-009/AC-02)', () => {
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(job['continue-on-error'], undefined, name)
    for (const step of job.steps) assert.equal(step['continue-on-error'], undefined, `${name}: ${step.name}`)
  }
})

const upload = (job) => job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@')).with

/** An upload step's patterns as regular expressions; `*` stands for anything within one path segment */
const patterns = (job) => upload(job).path.trim().split('\n')
  .map((glob) => new RegExp(`^${glob.split('*').map((part) => part.replace(/[.\\]/g, '\\$&')).join('[^/]*')}$`))

test("each platform's artifact takes every file the release needs from it, and none of the unpacked app's", (t) => {
  const { root } = releaseSet('1.3.0')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [platform, artifact] of [['build-win', 'win'], ['build-mac', 'mac']]) {
    const listed = spawnSync('find', ['.', '-type', 'f'], { cwd: join(root, artifact), encoding: 'utf8' }).stdout.trim().split('\n')
    assert.ok(listed.length > 0)
    for (const file of listed) {
      assert.ok(patterns(jobs[platform]).some((pattern) => pattern.test(`release/${file.slice(2)}`)), `${platform} leaves ${file}`)
    }
  }
  for (const other of ['release/1.3.0/win-unpacked/Transfer.exe', 'release/1.3.0/Transfer-1.3.0-win-setup.exe.blockmap', 'release/1.3.0/builder-debug.yml']) {
    assert.ok(!patterns(jobs['build-win']).some((pattern) => pattern.test(other)), other)
  }
})

test('the five installers and nothing else go to R2, latest.json last (mac-distribution::US-001/AC-02)', (t) => {
  const { root, win, mac } = releaseSet('1.3.0')
  const dir = mkdtempSync(join(tmpdir(), 'r2-sync-'))
  t.after(() => { for (const made of [root, dir]) rmSync(made, { recursive: true, force: true }) })
  // As the job's two download steps leave them, each finding its artifact by the name the packaging job gave it
  mkdirSync(join(dir, 'dist'))
  for (const [platform, from] of [['build-win', win], ['build-mac', mac]]) {
    const step = jobs.sync.steps.find((entry) => entry.uses?.startsWith('actions/download-artifact@') && entry.with.name === upload(jobs[platform]).name)
    mkdirSync(join(dir, step.with.path))
    renameSync(from, join(dir, step.with.path, '1.3.0'))
  }
  // aws, writing down what it is asked to copy where
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin', 'aws'), '#!/bin/sh\necho "$4" >> "$AWS_CALLS"\n', { mode: 0o755 })

  const runStep = (name, env) => {
    const step = jobs.sync.steps.find((entry) => entry.name === name)
    const script = step.run.replace('${{ steps.ver.outputs.version }}', '1.3.0').replace('build/gen-latest-json.cjs', join(ROOT, 'build/gen-latest-json.cjs'))
    assert.doesNotMatch(script, /\$\{\{/)
    const result = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } })
    assert.equal(result.status, 0, result.stderr)
  }
  runStep('Generate latest.json', { RELEASE_TIMESTAMP: '' })
  const calls = join(dir, 'calls')
  runStep('Upload to Cloudflare R2', {
    PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, AWS_CALLS: calls, R2_BUCKET: 'bucket', R2_ENDPOINT: 'https://r2.invalid', VERSION: '1.3.0'
  })

  const installers = ['mac-arm64.dmg', 'mac-universal.dmg', 'mac-x64.dmg', 'win-portable.exe', 'win-setup.exe'].map((name) => `Transfer-1.3.0-${name}`)
  const copied = readFileSync(calls, 'utf8').trim().split('\n')
  assert.equal(copied.at(-1), 's3://bucket/latest.json')
  assert.deepEqual(copied.slice(0, -1).sort(), installers.map((name) => `s3://bucket/releases/v1.3.0/${name}`))
  const latest = JSON.parse(readFileSync(join(dir, 'dist', 'latest.json'), 'utf8'))
  assert.equal(latest.version, '1.3.0')
  assert.deepEqual(latest.files.map(({ name }) => name).sort(), installers)
})

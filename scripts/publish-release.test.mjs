// The release workflow's publish step (scripts/publish-release.mjs, mac-distribution::REQ-009): one release, public only
// once it holds every file of both platforms.
//
// publishRelease is driven against an in-memory model of the repository's releases, which stands in for GitHub at the
// system boundary and records every state in which a release is public, so "never public with part of the files" is
// asserted over all of them. ghReleases, which does the same operations with the GitHub CLI, is tested for the arguments
// it sends and the output it reads. The check of the files themselves is tested in scripts/lib/release-files.test.mjs.
//
// Gap: neither touches GitHub. The real gh against the real repository runs first on the first tag push (the first
// prerelease); the Latest marking on the first formal release.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { published, releaseSet } from './fixtures/release-set.mjs'
import { ghReleases, main, publishRelease } from './publish-release.mjs'

const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

/** GitHub's releases of one repository, with the behaviour publishRelease relies on; `alter` changes what an upload stores */
function fakeReleases(initial = [], alter = (assets) => assets) {
  const releases = structuredClone(initial)
  const publicStates = []
  return {
    releases,
    publicStates,
    list: () => releases.map((r) => ({ tagName: r.tag, isDraft: r.draft, isLatest: r.latest, isPrerelease: r.prerelease })),
    deleteDraft: (tag) => {
      const index = releases.findIndex((r) => r.tag === tag && r.draft)
      if (index < 0) throw new Error(`release not found: ${tag}`)
      releases.splice(index, 1)
    },
    createDraft: ({ tag, title, notes, prerelease, files }) => {
      const assets = alter(files.map((file) => ({ name: basename(file), digest: sha256(readFileSync(file)) })))
      releases.push({ tag, title, notes, draft: true, prerelease, latest: false, assets })
    },
    // Like gh, which finds the public release of a tag before a draft of it
    view: (tag) => ({ assets: (releases.find((r) => r.tag === tag && !r.draft) ?? releases.find((r) => r.tag === tag)).assets }),
    publish: (tag, { latest }) => {
      const release = releases.find((r) => r.tag === tag && r.draft)
      if (!release) throw new Error(`release not found: ${tag}`)
      release.draft = false
      if (latest) for (const other of releases) other.latest = other === release
      publicStates.push(structuredClone(release))
    }
  }
}

function packagedFiles(t, version) {
  const { root, win } = releaseSet(version)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, win }
}
const publish = (releases, dir, version) => publishRelease({ dir, tag: `v${version}`, packageVersion: version, releases, log: () => {} })
const formal = (tag, assets = []) => ({ tag, title: `${tag}-release`, notes: '', draft: false, prerelease: false, latest: true, assets })
const draft = (tag) => ({ tag, title: '', notes: '', draft: true, prerelease: false, latest: false, assets: [{ name: 'latest.yml', digest: 'sha256:5ca1e' }] })

test('a formal tag is published in one step with every file, marked Latest (mac-distribution::US-001/AC-02, mac-distribution::REQ-009/AC-01)', (t) => {
  const { root } = packagedFiles(t, '1.3.0')
  const store = fakeReleases([formal('v1.2.3')])
  publish(store, root, '1.3.0')

  assert.equal(store.publicStates.length, 1)
  const [{ assets, ...release }] = store.publicStates
  assert.deepEqual(release, {
    tag: 'v1.3.0', title: 'v1.3.0-release', notes: 'Transfer 1.3.0. Release notes for this version follow.', draft: false, prerelease: false, latest: true
  })
  assert.deepEqual(assets.map(({ name }) => name).sort(), published('1.3.0'))
  assert.equal(store.releases.find((r) => r.tag === 'v1.2.3').latest, false)
})

test('a prerelease tag is published as Pre-release, and Latest stays where it was (mac-distribution::US-002/AC-02)', (t) => {
  const { root } = packagedFiles(t, '1.3.0-beta.1')
  const store = fakeReleases([formal('v1.2.3')])
  publish(store, root, '1.3.0-beta.1')

  const release = store.releases.find((r) => r.tag === 'v1.3.0-beta.1')
  assert.deepEqual([release.title, release.draft, release.prerelease, release.latest], ['v1.3.0-beta.1', false, true, false])
  assert.equal(store.releases.find((r) => r.tag === 'v1.2.3').latest, true)
})

test('nothing becomes public when an upload fails, is missing afterwards, or was stored with other bytes (mac-distribution::REQ-009/AC-02)', (t) => {
  const { root } = packagedFiles(t, '1.3.0')
  const cases = [
    ['the upload fails', () => { throw new Error('gh failed (exit 1): upload interrupted') }, /upload interrupted/],
    ['one file did not arrive', (assets) => assets.filter(({ name }) => name !== 'latest.yml'), /the draft of v1\.3\.0 differs from the packaged files: latest\.yml is missing/],
    [
      'one file arrived altered',
      (assets) => assets.map((asset) => (asset.name === 'Transfer-1.3.0-mac-x64.zip' ? { ...asset, digest: 'sha256:00' } : asset)),
      /the draft of v1\.3\.0 differs from the packaged files: Transfer-1\.3\.0-mac-x64\.zip has other bytes/
    ]
  ]
  for (const [what, alter, message] of cases) {
    const store = fakeReleases([], alter)
    assert.throws(() => publish(store, root, '1.3.0'), message, what)
    assert.deepEqual(store.publicStates, [], what)
  }
})

test("an incomplete set of files, or a tag that is not package.json's version, fails before GitHub is touched (mac-distribution::REQ-009/AC-02, mac-distribution::REQ-008/AC-02)", (t) => {
  const untouchable = new Proxy({}, { get: (_, operation) => () => assert.fail(`the release store was touched: ${String(operation)}`) })
  const { root, win } = packagedFiles(t, '1.3.0')
  assert.throws(() => publishRelease({ dir: root, tag: 'v1.3.0', packageVersion: '1.3.1', releases: untouchable, log: () => {} }), /does not match the version in package\.json/)
  rmSync(join(win, 'Transfer-1.3.0-win-setup.exe'))
  assert.throws(() => publish(untouchable, root, '1.3.0'), /a release of 1\.3\.0 also carries Transfer-1\.3\.0-win-setup\.exe/)
})

test("a rerun deletes the tag's leftover drafts and no other, and publishes this run's files (mac-distribution::REQ-009/AC-03)", (t) => {
  const { root, win } = packagedFiles(t, '1.3.0')
  const store = fakeReleases([draft('v1.3.0'), draft('v1.3.0'), draft('v1.4.0')])
  publish(store, root, '1.3.0')

  assert.deepEqual(store.releases.map((r) => [r.tag, r.draft]), [['v1.4.0', true], ['v1.3.0', false]])
  const held = store.releases[1].assets.find(({ name }) => name === 'latest.yml')
  assert.equal(held.digest, sha256(readFileSync(join(win, 'latest.yml'))))
})

/** The release an earlier run made public from the files under `root`, as the store then holds it */
function publicRelease(root, version) {
  const store = fakeReleases()
  publish(store, root, version)
  return store.releases[0]
}

test('a rerun that packaged exactly the files the public release holds passes and changes nothing (mac-distribution::REQ-009/AC-03)', (t) => {
  for (const version of ['1.3.0', '1.3.0-beta.1']) {
    const { root } = packagedFiles(t, version)
    // The draft listed before the public release: its mark must not be read for the release's, and it stays too
    const before = [draft(`v${version}`), publicRelease(root, version)]
    const store = fakeReleases(before)
    publish(store, root, version)
    assert.deepEqual(store.releases, before, version)
    assert.deepEqual(store.publicStates, [], version)
  }
})

test('a rerun whose files differ from the public release is refused, and nothing in it changes (mac-distribution::REQ-009/AC-03)', (t) => {
  const { root } = packagedFiles(t, '1.3.0')
  const held = publicRelease(root, '1.3.0')
  const cases = [
    ['other bytes', held.assets.map((asset) => (asset.name === 'latest.yml' ? { ...asset, digest: 'sha256:01d' } : asset)), /latest\.yml has other bytes/],
    ['one file less', held.assets.filter(({ name }) => name !== 'latest.yml'), /latest\.yml is missing/],
    ['one file more', [...held.assets, { name: 'Transfer-1.3.0-linux.deb', digest: 'sha256:01d' }], /Transfer-1\.3\.0-linux\.deb was not packaged/]
  ]
  for (const [what, assets, difference] of cases) {
    // A draft beside it, which a run that fails on the public release must not have deleted either
    const before = [{ ...held, assets }, draft('v1.3.0')]
    const store = fakeReleases(before)
    assert.throws(() => publish(store, root, '1.3.0'), (error) => {
      assert.match(error.message, /^v1\.3\.0 is already published with other files than this run packaged/, what)
      assert.match(error.message, difference, what)
      return true
    })
    assert.deepEqual(store.releases, before, what)
  }
})

test('a rerun over the same files still fails when the public release is not marked as its tag requires, and leaves the mark alone (mac-distribution::REQ-009/AC-03)', (t) => {
  const cases = [
    ['1.3.0', { latest: false }, /v1\.3\.0 was published but is not as intended: expected a formal release, Latest/],
    ['1.3.0-beta.1', { prerelease: false }, /v1\.3\.0-beta\.1 was published but is not as intended: expected a prerelease, not Latest/]
  ]
  for (const [version, mark, message] of cases) {
    const { root } = packagedFiles(t, version)
    const before = [{ ...publicRelease(root, version), ...mark }, formal('v1.2.3')]
    const store = fakeReleases(before)
    assert.throws(() => publish(store, root, version), message)
    assert.deepEqual(store.releases, before, version)
  }
})

test('a formal release that does not end up Latest fails the run', (t) => {
  const { root } = packagedFiles(t, '1.3.0')
  const store = fakeReleases([formal('v1.2.3')])
  // GitHub publishes the draft and leaves Latest where it was
  store.publish = (tag) => { store.releases.find((r) => r.tag === tag).draft = false }
  assert.throws(() => publish(store, root, '1.3.0'), /v1\.3\.0 was published but is not as intended: expected a formal release, Latest/)
})

// The arguments are the contract with the GitHub CLI (each flag checked in the --help of gh 2.97.0), so asserting them is
// asserting the boundary. The output shapes are what that version prints
test('the GitHub CLI is sent the command that does each operation, and its answers are read', () => {
  const calls = []
  const answers = {
    list: '[{"isDraft":true,"isLatest":false,"isPrerelease":true,"tagName":"v1.3.0-beta.1"}]\n',
    view: '{"assets":[{"apiUrl":"https://api.github.com/repos/o/r/releases/assets/1","digest":"sha256:afe4","downloadCount":0,"name":"latest.yml","size":1971,"state":"uploaded"}]}\n'
  }
  const gh = ghReleases('aloong-planet/transfer', (args) => {
    calls.push(args)
    return answers[args[1]] ?? ''
  })
  assert.deepEqual(gh.list(), [{ tagName: 'v1.3.0-beta.1', isDraft: true, isLatest: false, isPrerelease: true }])
  assert.deepEqual(gh.view('v1.3.0').assets.map(({ name, digest }) => [name, digest]), [['latest.yml', 'sha256:afe4']])
  gh.deleteDraft('v1.3.0')
  gh.createDraft({ tag: 'v1.3.0', title: 'v1.3.0-release', notes: 'n', prerelease: false, files: ['d/a.dmg', 'd/b.exe'] })
  gh.createDraft({ tag: 'v1.3.0-beta.1', title: 'v1.3.0-beta.1', notes: 'n', prerelease: true, files: ['d/a.dmg'] })
  gh.publish('v1.3.0', { latest: true })
  gh.publish('v1.3.0-beta.1', { latest: false })
  const repo = ['-R', 'aloong-planet/transfer']
  assert.deepEqual(calls, [
    ['release', 'list', '--json', 'tagName,isDraft,isLatest,isPrerelease', '--limit', '1000', ...repo],
    ['release', 'view', 'v1.3.0', '--json', 'assets', ...repo],
    ['release', 'delete', 'v1.3.0', '--yes', ...repo],
    ['release', 'create', 'v1.3.0', 'd/a.dmg', 'd/b.exe', '--draft', '--verify-tag', '--title', 'v1.3.0-release', '--notes', 'n', ...repo],
    ['release', 'create', 'v1.3.0-beta.1', 'd/a.dmg', '--draft', '--verify-tag', '--title', 'v1.3.0-beta.1', '--notes', 'n', '--prerelease', ...repo],
    ['release', 'edit', 'v1.3.0', '--draft=false', '--latest', ...repo],
    ['release', 'edit', 'v1.3.0-beta.1', '--draft=false', '--latest=false', ...repo]
  ])
})

test('the command refuses to run without a directory, a tag or a repository, before any gh command', () => {
  const env = { GITHUB_REF_NAME: 'v1.3.0', GITHUB_REPOSITORY: 'aloong-planet/transfer' }
  const run = () => assert.fail('gh was called')
  assert.throws(() => main([], env, run, '1.3.0'), /usage: /)
  assert.throws(() => main(['artifact'], { ...env, GITHUB_REF_NAME: undefined }, run, '1.3.0'), /GITHUB_REF_NAME is not set/)
  assert.throws(() => main(['artifact'], { ...env, GITHUB_REPOSITORY: undefined }, run, '1.3.0'), /GITHUB_REPOSITORY is not set/)
})

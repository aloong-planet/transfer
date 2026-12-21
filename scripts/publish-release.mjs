#!/usr/bin/env node
// The release workflow's publish step (mac-distribution::REQ-009): publishes the GitHub release of a tag from the files
// both platforms packaged, all of them or none.
//
//   GITHUB_REF_NAME=v1.3.0 GITHUB_REPOSITORY=<owner>/<repo> GH_TOKEN=… \
//     node scripts/publish-release.mjs <directory with both artifacts>     run from the repository root
//
// The files are checked against each other first (scripts/lib/release-files.mjs). The release is then created as a draft,
// which only the repository's writers see, with every file uploaded to it; each upload is compared with the packaged file
// by its SHA-256 before the draft is made public in one step. A failed or partial upload therefore leaves a draft and
// nothing public. A rerun deletes the drafts an earlier run left for the tag and starts again.
//
// Once the release is public nothing here changes it, because installed copies may have read it. A rerun that packaged
// exactly the files it holds passes, so that the jobs after this step can still run when an earlier run failed after
// making the release public; a rerun with any other files is refused.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileDigest, releaseFiles } from './lib/release-files.mjs'
import { checkReleaseTag } from './release-tag.mjs'

/**
 * Publishes the packaged files under `dir` as the release of `tag`. `releases` is the release store (ghReleases below,
 * or a stand-in): list, deleteDraft, createDraft, view and publish.
 */
export function publishRelease({ dir, tag, packageVersion, releases, log = console.log }) {
  const { version, prerelease } = checkReleaseTag(tag, packageVersion)
  const files = releaseFiles(dir, version)

  const existing = releases.list().filter((release) => release.tagName === tag)
  if (existing.some((release) => !release.isDraft)) {
    const difference = differenceFrom(files, releases.view(tag).assets)
    if (difference) {
      throw new Error(`${tag} is already published with other files than this run packaged, and a published release's files are never replaced: ${difference}`)
    }
    log(`[release] ${tag} is already published with exactly these ${files.length} files; nothing in it is changed`)
    checkMark(tag, prerelease, releases)
    return
  }
  for (let i = 0; i < existing.length; i += 1) releases.deleteDraft(tag)
  if (existing.length > 0) log(`[release] removed ${existing.length} draft(s) an earlier run left for ${tag}`)

  log(`[release] uploading ${files.length} files to a draft of ${tag}: ${files.map((file) => basename(file)).join(', ')}`)
  releases.createDraft({
    tag,
    title: prerelease ? tag : `${tag}-release`,
    notes: `Transfer ${version}. Release notes for this version follow.`,
    prerelease,
    files
  })
  const difference = differenceFrom(files, releases.view(tag).assets)
  if (difference) throw new Error(`the draft of ${tag} differs from the packaged files: ${difference}`)

  releases.publish(tag, { latest: !prerelease })
  checkMark(tag, prerelease, releases)
  log(`[release] published ${tag} (${prerelease ? 'Pre-release' : 'Latest'})`)
}

/** How the files a release holds differ from the packaged ones, by name and SHA-256; an empty string when they do not */
function differenceFrom(files, assets) {
  const held = new Map(assets.map((asset) => [asset.name, asset.digest]))
  const differences = []
  for (const file of files) {
    const name = basename(file)
    if (!held.has(name)) differences.push(`${name} is missing`)
    else if (held.get(name) !== `sha256:${fileDigest(file, 'sha256', 'hex')}`) differences.push(`${name} has other bytes`)
    held.delete(name)
  }
  for (const name of held.keys()) differences.push(`${name} was not packaged`)
  return differences.join(', ')
}

/** Fails unless GitHub reports the public release of `tag` with the mark its kind of tag has */
function checkMark(tag, prerelease, releases) {
  const published = releases.list().find((release) => release.tagName === tag && !release.isDraft)
  if (!published || published.isPrerelease !== prerelease || published.isLatest !== !prerelease) {
    const intended = prerelease ? 'a prerelease, not Latest' : 'a formal release, Latest'
    throw new Error(`${tag} was published but is not as intended: expected ${intended}; GitHub reports ${JSON.stringify(published ?? null)}`)
  }
}

/** The release store through the GitHub CLI; `run` takes gh's arguments and returns its standard output, or throws */
export function ghReleases(repo, run) {
  const gh = (...args) => run([...args, '-R', repo])
  return {
    list: () => JSON.parse(gh('release', 'list', '--json', 'tagName,isDraft,isLatest,isPrerelease', '--limit', '1000')),
    deleteDraft: (tag) => gh('release', 'delete', tag, '--yes'),
    createDraft: ({ tag, title, notes, prerelease, files }) =>
      gh('release', 'create', tag, ...files, '--draft', '--verify-tag', '--title', title, '--notes', notes, ...(prerelease ? ['--prerelease'] : [])),
    view: (tag) => JSON.parse(gh('release', 'view', tag, '--json', 'assets')),
    publish: (tag, { latest }) => gh('release', 'edit', tag, '--draft=false', latest ? '--latest' : '--latest=false')
  }
}

export function main(argv, env, run, packageVersion) {
  const [dir] = argv
  if (!dir) throw new Error('usage: node scripts/publish-release.mjs <directory with both artifacts>')
  const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repo } = env
  if (!tag) throw new Error('GITHUB_REF_NAME is not set: run this on a tag push')
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
  publishRelease({ dir, tag, packageVersion, releases: ghReleases(repo, run) })
}

/** gh with the given arguments; its output on failure, never the token, which gh reads from GH_TOKEN */
function runGh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
  if (result.error) throw new Error(`gh could not start: ${result.error.message}`)
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed (exit ${result.status})${output ? `\n${output}` : ''}`)
  }
  return result.stdout
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2), process.env, runGh, JSON.parse(readFileSync('package.json', 'utf8')).version)
  } catch (error) {
    console.error(`[release] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

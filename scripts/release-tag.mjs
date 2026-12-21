#!/usr/bin/env node
// The release workflow's tag check (mac-distribution::REQ-008): which tags release, and that a tag releases the version
// in package.json. It runs before anything is packaged, so a refused tag costs no packaging and reaches neither Apple
// nor GitHub's releases.
//
//   GITHUB_REF_NAME=v1.3.0-beta.1 node scripts/release-tag.mjs     run from the repository root
//
// The workflow tells a prerelease by a `-` in the tag, which is exact for every tag that passes here.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const NUMBER = '(?:0|[1-9]\\d*)'
const RELEASE_TAG = new RegExp(`^v(${NUMBER}\\.${NUMBER}\\.${NUMBER}(-(?:alpha|beta)(?:\\.${NUMBER})?)?)$`)

/** The version a tag releases and whether that is a prerelease, or an error saying what is wrong with the tag */
export function checkReleaseTag(tag, packageVersion) {
  const match = RELEASE_TAG.exec(tag)
  if (match === null) {
    throw new Error(
      `the tag ${tag} releases nothing: a formal release is v<major>.<minor>.<patch>, and a prerelease the same followed by ` +
        '-alpha or -beta, or by either with a dot and a number (v1.3.0-beta.2)'
    )
  }
  const [, version, suffix] = match
  if (version !== packageVersion) {
    throw new Error(`the tag ${tag} does not match the version in package.json, ${packageVersion} (its tag is v${packageVersion})`)
  }
  return { version, prerelease: suffix !== undefined }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const tag = process.env.GITHUB_REF_NAME
    if (!tag) throw new Error('GITHUB_REF_NAME is not set: run this on a tag push')
    const { version, prerelease } = checkReleaseTag(tag, JSON.parse(readFileSync('package.json', 'utf8')).version)
    console.log(`[release] tag ${tag} releases ${version} (${prerelease ? 'prerelease' : 'formal release'})`)
  } catch (error) {
    console.error(`[release] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

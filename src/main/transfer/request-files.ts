// What a request tells of its files, read like what a device tells of itself (discovery/device-info.ts): the list is held for
// as long as its transfer, a day when that waits for its connection, so only what Transfer uses is taken from it, and nothing
// in it is longer than a sender has a use for (discovery::REQ-006/AC-06, AC-08).
import type { FileMeta, PrepareUploadRequest } from '@shared/types'

/** The most characters, in UTF-16 code units */
const LONGEST = {
  /** LocalSend and Transfer take a UUID; each upload names it in its address */
  id: 1024,
  /** No system takes a longer path */
  fileName: 4096,
  /** One in hexadecimal has 64 */
  sha256: 128,
  /** Transfer takes a UUID */
  resumeKey: 128,
  fileType: 128
}

/** Null when a file does not tell what its message is made of, or something of it is too long */
export function readFiles(files: object): PrepareUploadRequest['files'] | null {
  const read: Array<[string, FileMeta]> = []
  for (const [id, value] of Object.entries(files)) {
    const file = readFile(id, value)
    if (!file) return null
    read.push([id, file])
  }
  return Object.fromEntries(read)
}

function readFile(id: string, value: unknown): FileMeta | null {
  if (typeof value !== 'object' || value === null) return null
  const { fileName, size, sha256, resumeKey, fileType } = value as Partial<Record<keyof FileMeta, unknown>>
  if (id.length > LONGEST.id || typeof fileName !== 'string' || fileName.length > LONGEST.fileName || !isSize(size)) return null
  // LocalSend tells a SHA-256 it has not computed as null
  const told = (text: unknown): string | undefined => (typeof text === 'string' ? text : undefined)
  const file = { id, fileName, size, sha256: told(sha256), resumeKey: told(resumeKey) }
  if ((file.sha256?.length ?? 0) > LONGEST.sha256 || (file.resumeKey?.length ?? 0) > LONGEST.resumeKey) return null
  // Nothing depends on it, so an odd one does not refuse the file
  return { ...file, fileType: typeof fileType === 'string' && fileType.length <= LONGEST.fileType ? fileType : '' }
}

/** A safe integer, as node:sqlite stores a larger one and then throws at each reading of the message: the app would show no messages any more */
function isSize(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

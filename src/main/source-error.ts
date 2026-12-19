// Whether a file can still be read, for a waiting file before its receiver is asked about it
// (ChatServiceDeps.sourceError; spec transfer-chat, section B, "A waiting file whose original the sender
// deleted or moved meanwhile").
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'

/** The error code that keeps the file from being read (`ENOENT`, `EACCES`, …), or null when it can be */
export async function sourceError(path: string): Promise<string | null> {
  try {
    await access(path, constants.R_OK)
    return null
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'EACCES'
  }
}

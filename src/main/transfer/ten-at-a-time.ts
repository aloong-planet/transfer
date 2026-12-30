// How many files of a send are on their way at the same time (transfer-chat::REQ-018/AC-04). Each takes a connection, which
// the next one goes on with. A system lets only so many new connections wait until the app takes them, 128 on macOS, and drops
// the others: of hundreds of files sent at once, each over a connection of its own, some do not arrive.

export const FILES_AT_A_TIME = 10

/**
 * Runs `send` for each file, ten at a time and in order. It says whether the device was there: once ten in a row have found
 * it gone, no other is started, as each would wait for its own connection to fail (transfer-chat::REQ-018/AC-05). Returns
 * the files not started.
 */
export async function tenAtATime<T>(files: readonly T[], send: (file: T) => Promise<boolean>): Promise<T[]> {
  let next = 0
  let gone = 0
  const oneAfterAnother = async (): Promise<void> => {
    while (next < files.length && gone < FILES_AT_A_TIME) gone = (await send(files[next++])) ? 0 : gone + 1
  }
  await Promise.all(Array.from({ length: FILES_AT_A_TIME }, oneAfterAnother))
  return files.slice(next)
}

/** Returns a function that runs what it is given, at most `max` at a time; the rest wait their turn in order */
export function limit(max: number): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: Array<() => void> = []
  return async (work) => {
    // One that ends hands its place to the next in line, so `running` changes only when nobody waits
    if (running >= max) await new Promise<void>((start) => waiting.push(start))
    else running++
    try {
      return await work()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

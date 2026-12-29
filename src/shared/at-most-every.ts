// Work that a change asks for and that any number of changes, one after the other, may ask for again.

export interface Limited {
  /** Runs it now or, within the time after a run, once at the end of it for all calls until then */
  run(): void
  /** Forgets a run that is due */
  stop(): void
}

export function atMostEvery(ms: number, work: () => void): Limited {
  let timer: ReturnType<typeof setTimeout> | null = null
  let due = false
  const now = (): void => {
    timer = setTimeout(() => {
      timer = null
      if (due) now()
    }, ms)
    due = false
    work()
  }
  return {
    run: () => {
      if (timer) due = true
      else now()
    },
    stop: () => {
      if (timer) clearTimeout(timer)
      timer = null
      due = false
    }
  }
}

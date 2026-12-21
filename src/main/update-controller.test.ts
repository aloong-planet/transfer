// The app update's lifecycle, schedule and result line, through the controller's public surface, with the feed, the clock
// and the timers standing in for GitHub and 24 hours.
import { describe, expect, it } from 'vitest'
import { UpdateController, type FoundUpdate, type UpdateSource } from './update-controller'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Lets what has been settled reach the controller */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** The feed: a request stays open until the test answers it */
class Feed implements UpdateSource {
  requests = 0
  installs = 0
  progress: (percent: number) => void = () => {}
  private answer = deferred<FoundUpdate | null>()
  private download = deferred<void>()
  private installing = deferred<void>()

  check(onProgress: (percent: number) => void): Promise<FoundUpdate | null> {
    this.requests++
    this.progress = onProgress
    this.answer = deferred()
    return this.answer.promise
  }
  install(): Promise<void> {
    this.installs++
    this.installing = deferred()
    return this.installing.promise
  }
  async findsNothing(): Promise<void> {
    this.answer.resolve(null)
    await settled()
  }
  async fails(): Promise<void> {
    this.answer.reject(new Error('offline'))
    await settled()
  }
  async finds(version = '1.4.0'): Promise<void> {
    this.download = deferred()
    this.answer.resolve({ version, downloaded: this.download.promise })
    await settled()
  }
  async downloaded(): Promise<void> {
    this.download.resolve()
    await settled()
  }
  async downloadFails(): Promise<void> {
    this.download.reject(new Error('disk full'))
    await settled()
  }
  async installFails(): Promise<void> {
    this.installing.reject(new Error('no permission'))
    await settled()
  }
}

/** Wall-clock time and one-shot timers. `awake` passes time and fires what falls due; `asleep` passes it and fires nothing */
class Clock {
  private time = 1_000_000
  private timers: { at: number; fn: () => void }[] = []
  now = (): number => this.time
  setTimer = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.time + ms, fn }
    this.timers.push(timer)
    return () => {
      this.timers = this.timers.filter((t) => t !== timer)
    }
  }
  awake(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.time = Math.max(this.time, due.at)
      this.timers = this.timers.filter((t) => t !== due)
      due.fn()
    }
    this.time = end
  }
  asleep(ms: number): void {
    this.time += ms
  }
}

function setup(opts: { switchedOn?: boolean; updatesItself?: boolean } = {}) {
  const feed = new Feed()
  const clock = new Clock()
  const seen = { switchedOn: opts.switchedOn ?? true, opened: 0, shown: [] as string[] }
  const controller: UpdateController = new UpdateController({
    source: opts.updatesItself === false ? null : feed,
    autoChecksOn: () => seen.switchedOn,
    now: clock.now,
    setTimer: clock.setTimer,
    changed: () => {
      const phase = controller.state().phase
      if (seen.shown.at(-1) !== phase) seen.shown.push(phase)
    },
    openUpdates: () => {
      seen.opened++
    }
  })
  return { feed, clock, seen, controller }
}

/** A controller whose launch check found 1.4.0 and downloaded it */
async function withDownloaded() {
  const s = setup()
  s.controller.start(false)
  await s.feed.finds()
  await s.feed.downloaded()
  return s
}

describe('the automatic check at launch (app-update::US-001)', () => {
  it('downloads what it finds without asking, tells every step of the way, and waits for a click', async () => {
    const { controller, feed, seen } = setup()
    controller.start(false)
    expect(feed.requests).toBe(1)
    await feed.finds()
    expect(controller.state()).toEqual({ phase: 'downloading', version: '1.4.0', progress: 0 })
    await feed.downloaded()
    expect(controller.state()).toEqual({ phase: 'ready', version: '1.4.0', progress: 100 })
    expect(seen.shown).toEqual(['checking', 'downloading', 'ready'])
    expect(feed.installs).toBe(0)
    expect(seen.opened).toBe(0)
  })

  it('the progress is a whole number from 0 to 100, whatever the feed reports (app-update::REQ-001/AC-03)', async () => {
    const { controller, feed } = setup()
    controller.start(false)
    await feed.finds()
    const shown = [-1, 12.6, Number.NaN, 57.4, 250].map((percent) => {
      feed.progress(percent)
      return controller.state().progress
    })
    expect(shown).toEqual([0, 13, 13, 57, 100])
  })

  it('progress reported late does not touch an update already downloaded', async () => {
    const { controller, feed } = await withDownloaded()
    feed.progress(40)
    expect(controller.state()).toEqual({ phase: 'ready', version: '1.4.0', progress: 100 })
  })
})

describe('the schedule (app-update::REQ-007)', () => {
  it('checks once every 24 hours while the app stays open, a failed check no sooner', async () => {
    const { controller, feed, clock } = setup()
    controller.start(false)
    await feed.fails()
    clock.awake(DAY - 1)
    expect(feed.requests).toBe(1)
    clock.awake(1)
    expect(feed.requests).toBe(2)
    await feed.findsNothing()
    clock.awake(DAY)
    expect(feed.requests).toBe(3)
  })

  it('follows the switch as it stands at each check; turning it on starts none (app-update::US-002/AC-01, app-update::US-002/AC-03)', async () => {
    const { controller, feed, clock, seen } = setup({ switchedOn: false })
    controller.start(false)
    clock.awake(DAY)
    expect(feed.requests).toBe(0)
    seen.switchedOn = true
    clock.awake(DAY - 1)
    expect(feed.requests).toBe(0)
    clock.awake(1)
    expect(feed.requests).toBe(1)
    await feed.findsNothing()
    seen.switchedOn = false
    clock.awake(DAY)
    expect(feed.requests).toBe(1)
  })

  it('makes none while an update is downloading, downloaded or installing', async () => {
    const { controller, feed, clock } = setup()
    controller.start(false)
    await feed.finds()
    clock.awake(DAY)
    await feed.downloaded()
    clock.awake(DAY)
    controller.install()
    clock.awake(DAY)
    expect(feed.requests).toBe(1)
    expect(controller.state().phase).toBe('installing')
  })

  it('a computer that slept through several ticks makes one check on waking, and the next one 24 hours later', async () => {
    const { controller, feed, clock } = setup()
    controller.start(false)
    await feed.findsNothing()
    clock.asleep(3 * DAY + HOUR)
    controller.wake()
    expect(feed.requests).toBe(2)
    await feed.findsNothing()
    // The timer that fell due during the sleep may still fire, and the system may report the waking twice
    clock.awake(0)
    controller.wake()
    expect(feed.requests).toBe(2)
    clock.awake(DAY - 1)
    expect(feed.requests).toBe(2)
    clock.awake(1)
    expect(feed.requests).toBe(3)
  })

  it('waking before the next check is due makes none', async () => {
    const { controller, feed, clock } = setup()
    controller.start(false)
    await feed.findsNothing()
    clock.asleep(DAY - HOUR)
    controller.wake()
    expect(feed.requests).toBe(1)
  })

  it('turning the switch off keeps the download under way and the update downloaded (app-update::US-002/AC-02)', async () => {
    const { controller, feed, seen } = setup()
    controller.start(false)
    await feed.finds()
    seen.switchedOn = false
    await feed.downloaded()
    expect(controller.state().phase).toBe('ready')
    controller.install()
    expect(feed.installs).toBe(1)
  })
})

describe('a check by hand (app-update::US-003)', () => {
  it('is made with the switch off, and tells its outcome', async () => {
    const { controller, feed } = setup({ switchedOn: false })
    controller.start(false)
    controller.checkByHand()
    expect(controller.line()).toEqual({ checking: true, outcome: null })
    await feed.findsNothing()
    expect(controller.line()).toEqual({ checking: false, outcome: 'upToDate' })
    controller.checkByHand()
    await feed.fails()
    expect(controller.line()).toEqual({ checking: false, outcome: 'failed' })
    expect(feed.requests).toBe(2)
  })

  it('downloads what it finds, and the line has nothing left to say of the past (app-update::US-003/AC-03, app-update::REQ-004/AC-03)', async () => {
    const { controller, feed } = setup({ switchedOn: false })
    controller.start(false)
    controller.checkByHand()
    await feed.finds()
    expect(controller.state().phase).toBe('downloading')
    expect(controller.line()).toEqual({ checking: false, outcome: null })
  })

  it.each([
    ['finds nothing', 'findsNothing', { checking: false, outcome: 'upToDate' }],
    ['fails', 'fails', { checking: false, outcome: 'failed' }],
    ['finds an update', 'finds', { checking: false, outcome: null }]
  ] as const)('while an automatic check runs starts no second request and tells its outcome: it %s (app-update::US-003/AC-05)', async (_what, answer, line) => {
    const { controller, feed } = setup()
    controller.start(false)
    controller.checkByHand()
    controller.checkByHand()
    expect(controller.line().checking).toBe(true)
    await feed[answer]()
    expect(controller.line()).toEqual(line)
    expect(feed.requests).toBe(1)
  })

  it('makes no request while an update is downloading, downloaded or installing (app-update::US-003/AC-04)', async () => {
    const { controller, feed } = setup()
    controller.start(false)
    await feed.finds()
    controller.checkByHand()
    await feed.downloaded()
    controller.checkByHand()
    controller.install()
    controller.checkByHand()
    expect(feed.requests).toBe(1)
    expect(controller.state().phase).toBe('installing')
    expect(controller.line()).toEqual({ checking: false, outcome: null })
  })
})

describe('what the line keeps (app-update::REQ-004, app-update::REQ-005)', () => {
  it('a failed automatic check shows nothing (app-update::REQ-005/AC-01)', async () => {
    const { controller, feed } = setup()
    controller.start(false)
    await feed.fails()
    expect(controller.state().phase).toBe('idle')
    expect(controller.line()).toEqual({ checking: false, outcome: null })
  })

  it('the outcome of the last check by hand outlives automatic checks that find nothing or fail', async () => {
    const { controller, feed, clock } = setup()
    controller.start(false)
    await feed.findsNothing()
    controller.checkByHand()
    await feed.fails()
    clock.awake(DAY)
    await feed.findsNothing()
    expect(controller.line()).toEqual({ checking: false, outcome: 'failed' })
    controller.checkByHand()
    await feed.findsNothing()
    clock.awake(DAY)
    await feed.fails()
    expect(controller.line()).toEqual({ checking: false, outcome: 'upToDate' })
  })

  it('after a failed download there is no update and nothing to read, and the next check downloads again (app-update::REQ-005/AC-02, app-update::REQ-005/AC-04)', async () => {
    const { controller, feed, clock, seen } = setup()
    controller.start(false)
    await feed.fails()
    controller.checkByHand()
    await feed.fails()
    clock.awake(DAY)
    await feed.finds()
    await feed.downloadFails()
    expect(controller.state()).toEqual({ phase: 'idle', version: null, progress: 0 })
    expect(controller.line()).toEqual({ checking: false, outcome: null })
    expect(seen.opened).toBe(0)
    clock.awake(DAY)
    await feed.finds()
    await feed.downloaded()
    expect(controller.state().phase).toBe('ready')
  })

  it('the first run after the version went up says it is up to date, until there is something else to say (app-update::REQ-004/AC-04)', async () => {
    const { controller, feed, clock } = setup()
    controller.start(true)
    expect(controller.line()).toEqual({ checking: false, outcome: 'upToDate' })
    await feed.fails()
    expect(controller.line()).toEqual({ checking: false, outcome: 'upToDate' })
    clock.awake(DAY)
    await feed.finds()
    expect(controller.line()).toEqual({ checking: false, outcome: null })
  })
})

describe('installing', () => {
  it('installs once, however often it is asked for (app-update::REQ-003/AC-04)', async () => {
    const { controller, feed } = await withDownloaded()
    controller.install()
    controller.install()
    expect(feed.installs).toBe(1)
    expect(controller.state()).toEqual({ phase: 'installing', version: '1.4.0', progress: 100 })
  })

  it('installs nothing before the update is downloaded (app-update::REQ-001/AC-04)', async () => {
    const { controller, feed } = setup()
    controller.install()
    controller.start(false)
    controller.install()
    await feed.finds()
    controller.install()
    expect(feed.installs).toBe(0)
    expect(controller.state().phase).toBe('downloading')
  })

  it('a failed install takes the update away, opens the Updates section and says so there; the next check downloads again (app-update::REQ-005/AC-03, app-update::REQ-005/AC-04)', async () => {
    const { controller, feed, seen } = await withDownloaded()
    controller.install()
    await feed.installFails()
    expect(controller.state()).toEqual({ phase: 'idle', version: null, progress: 0 })
    expect(controller.line()).toEqual({ checking: false, outcome: 'installFailed' })
    expect(seen.opened).toBe(1)
    controller.checkByHand()
    await feed.finds()
    expect(controller.line()).toEqual({ checking: false, outcome: null })
    await feed.downloaded()
    expect(controller.state().phase).toBe('ready')
  })
})

it('a copy that does not update itself never checks, whatever asks (app-update::REQ-006/AC-01)', () => {
  const { controller, feed, clock, seen } = setup({ updatesItself: false })
  controller.start(true)
  clock.awake(2 * DAY)
  clock.asleep(2 * DAY)
  controller.wake()
  controller.checkByHand()
  controller.install()
  expect(feed.requests).toBe(0)
  expect(controller.state().phase).toBe('idle')
  expect(controller.line()).toEqual({ checking: false, outcome: null })
  expect(seen.shown).toEqual([])
})

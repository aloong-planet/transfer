import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { quitAfterCleanUp, quitsWithMainWindow } from './window-lifecycle'

describe('closing the main window (main-window::REQ-001)', () => {
  it.each([
    ['darwin', false],
    ['win32', true],
    ['linux', true]
  ] as const)('on %s, quits the app: %s', (platform, quits) => {
    expect(quitsWithMainWindow(platform)).toBe(quits)
  })
})

describe('quitting waits for the clean-up', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** An app as Electron runs it: every quit asks the handler first, and ends the app unless it is held back */
  function app(cleanUp: () => Promise<void>): { quit: () => void; events: string[] } {
    const events: string[] = []
    const quit = (): void => {
      let held = false
      beforeQuit({ preventDefault: () => (held = true) })
      if (!held) events.push('ended')
    }
    const beforeQuit = quitAfterCleanUp({
      cleanUp: async () => {
        events.push('clean-up starts')
        await cleanUp()
        events.push('clean-up done')
      },
      quit,
      forceQuit: () => events.push('ended by force'),
      limitMs: 3000
    })
    return { quit, events }
  }
  const lasting = (ms: number) => (): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  it('ends the app once the clean-up is done', async () => {
    const { quit, events } = app(lasting(1000))
    quit()
    expect(events).toEqual(['clean-up starts'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(events).toEqual(['clean-up starts', 'clean-up done', 'ended'])
  })

  it('a second quit during the clean-up neither cuts it short nor starts it again', async () => {
    const { quit, events } = app(lasting(1000))
    quit()
    await vi.advanceTimersByTimeAsync(500)
    quit()
    expect(events).toEqual(['clean-up starts'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(events).toEqual(['clean-up starts', 'clean-up done', 'ended'])
  })

  it('ends the app when the clean-up fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { quit, events } = app(() => Promise.reject(new Error('no')))
    quit()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(events).toEqual(['clean-up starts', 'ended'])
  })

  it('ends the app by force when the clean-up lasts beyond the limit', async () => {
    const { quit, events } = app(() => new Promise(() => {}))
    quit()
    await vi.advanceTimersByTimeAsync(2999)
    expect(events).toEqual(['clean-up starts'])
    await vi.advanceTimersByTimeAsync(1)
    expect(events).toEqual(['clean-up starts', 'ended by force'])
  })
})

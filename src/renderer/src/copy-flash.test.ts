import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFlash } from './copy-flash'

// transfer-chat::US-002/AC-05: after a click the check mark shows for 1.5 seconds; a click meanwhile starts the
// 1.5 seconds again. Times are the spec's, written out.
describe('the copy button\'s check mark', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function watch(): { shown: () => boolean; flash: ReturnType<typeof makeFlash> } {
    let on = false
    const flash = makeFlash((v) => (on = v))
    return { shown: () => on, flash }
  }

  it('shows for 1.5 seconds after a click', () => {
    const { shown, flash } = watch()
    flash.trigger()
    expect(shown()).toBe(true)
    vi.advanceTimersByTime(1499)
    expect(shown()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(shown()).toBe(false)
  })

  it('a second click 1 second in shows it until 1.5 seconds after that click', () => {
    const { shown, flash } = watch()
    flash.trigger()
    vi.advanceTimersByTime(1000)
    flash.trigger()
    vi.advanceTimersByTime(1499)
    expect(shown()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(shown()).toBe(false)
  })
})

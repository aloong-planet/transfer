import { describe, expect, it } from 'vitest'
import { quitsWithMainWindow } from './window-lifecycle'

describe('closing the main window (main-window::REQ-001)', () => {
  it.each([
    ['darwin', false],
    ['win32', true],
    ['linux', true]
  ] as const)('on %s, quits the app: %s', (platform, quits) => {
    expect(quitsWithMainWindow(platform)).toBe(quits)
  })
})

import { describe, expect, it } from 'vitest'
import { limitBytes, limitText } from './auto-accept-limit'

describe('the auto-accept size limit in its field (transfer-chat::REQ-008/AC-03)', () => {
  it('is written in MB and read back as the same number of bytes', () => {
    for (const bytes of [0, 100 * 1024 * 1024, 1.5 * 1024 * 1024]) expect(limitBytes(limitText(bytes))).toBe(bytes)
    expect(limitText(100 * 1024 * 1024)).toBe('100')
    expect(limitText(1.5 * 1024 * 1024)).toBe('1.5')
  })

  it('counts a negative number as 0', () => {
    expect(limitBytes('-5')).toBe(0)
  })

  it('is no limit when the field is empty or holds what cannot be stored as a number', () => {
    for (const text of ['', ' ', 'abc', '1e305']) expect(limitBytes(text)).toBeNull()
  })
})

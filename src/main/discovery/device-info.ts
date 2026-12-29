// What another device tells of itself, read the same way wherever it comes in: in an announcement, in a register request and
// with a list of files. It is held for as long as the device is listed, is stored with every message, and is sent to the
// window, so only what Transfer uses is taken from it, and no more than a little of that (discovery::REQ-006/AC-01).
import { isPeerFingerprint } from '@shared/protocol'
import type { DeviceInfo, DeviceType } from '@shared/types'

/** The longest text kept, in UTF-16 code units */
const MOST_TEXT = 128

const DEVICE_TYPES: Record<DeviceType, true> = { mobile: true, desktop: true, web: true, headless: true, server: true }

/** Null when the value does not state a fingerprint that is accepted (discovery::REQ-004/AC-01) */
export function readDeviceInfo(value: unknown): DeviceInfo | null {
  if (typeof value !== 'object' || value === null) return null
  const told = value as Partial<Record<keyof DeviceInfo, unknown>>
  if (!isPeerFingerprint(told.fingerprint)) return null
  return {
    alias: text(told.alias) ?? '',
    version: text(told.version) ?? '',
    deviceModel: text(told.deviceModel),
    deviceType: isDeviceType(told.deviceType) ? told.deviceType : null,
    fingerprint: told.fingerprint,
    port: isPort(told.port) ? told.port : undefined,
    protocol: told.protocol === 'http' || told.protocol === 'https' ? told.protocol : undefined,
    download: typeof told.download === 'boolean' ? told.download : undefined,
    // transfer-chat::REQ-016/AC-05: only `true` states it
    textsAlongsideFiles: told.textsAlongsideFiles === true
  }
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length <= MOST_TEXT) return value
  // A pair of code units the cut would split goes as a whole
  const end = (value.charCodeAt(MOST_TEXT - 1) & 0xfc00) === 0xd800 ? MOST_TEXT - 1 : MOST_TEXT
  // Copied: what slice() returns refers to the whole string, and would keep it in memory
  return Buffer.from(value.slice(0, end), 'utf16le').toString('utf16le')
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535
}

function isDeviceType(value: unknown): value is DeviceType {
  return typeof value === 'string' && Object.hasOwn(DEVICE_TYPES, value)
}

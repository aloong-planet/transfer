// The size limit of auto-accept as its field in Settings writes and reads it, in MB (transfer-chat::REQ-008/AC-03)

const MB = 1024 * 1024

export function limitText(maxBytes: number): string {
  return String(Number((maxBytes / MB).toFixed(2)))
}

/** The limit in bytes, or null when the text is no number a limit can have, so that the one in force stays */
export function limitBytes(text: string): number | null {
  if (text.trim() === '') return null
  const bytes = Math.round(Math.max(0, Number(text)) * MB)
  return Number.isFinite(bytes) ? bytes : null
}

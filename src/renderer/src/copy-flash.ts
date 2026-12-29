// How long a text message's copy button shows the check mark after a click (transfer-chat::US-002/AC-05), and the Copy File
// button of an image that cannot be decoded says Copied (transfer-chat::REQ-019/AC-05).

export const COPIED_MS = 1500

export interface Flash {
  /** Shows the mark, or keeps it showing, for COPIED_MS from now */
  trigger(): void
  /** Hides the mark at once and drops the pending timeout (on unmount) */
  stop(): void
}

/** `onChange(true)` when the mark should show, `onChange(false)` when it should go back to the copy icon */
export function makeFlash(onChange: (on: boolean) => void): Flash {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    trigger() {
      if (timer === null) onChange(true)
      else clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        onChange(false)
      }, COPIED_MS)
    },
    stop() {
      if (timer === null) return
      clearTimeout(timer)
      timer = null
      onChange(false)
    }
  }
}

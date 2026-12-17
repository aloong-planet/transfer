// Press and hold with a mouse or a pen (transfer-chat::US-001/AC-06). A finger needs none of this: the system turns
// a held finger into a contextmenu event by itself.
import { useEffect, useRef, type PointerEvent } from 'react'

export const LONG_PRESS_MS = 500
/** A hand that holds still moves a pixel or two; more than this is the start of a drag */
export const LONG_PRESS_SLOP_PX = 5

interface LongPressHandlers {
  onPointerDown: (e: PointerEvent) => void
  onPointerMove: (e: PointerEvent) => void
  onPointerUp: () => void
  onPointerCancel: () => void
  onPointerLeave: () => void
}

/** The handlers to spread on the element; `onLongPress` gets the place where the button went down */
export function useLongPress(onLongPress: (at: { x: number; y: number }) => void): LongPressHandlers {
  const timer = useRef<number>()
  const start = useRef({ x: 0, y: 0 })
  const cancel = (): void => window.clearTimeout(timer.current)
  useEffect(() => cancel, [])
  return {
    onPointerDown: (e) => {
      cancel()
      if (e.button !== 0 || e.pointerType === 'touch') return
      const at = { x: e.clientX, y: e.clientY }
      start.current = at
      timer.current = window.setTimeout(() => {
        swallowClickOfThisPress()
        onLongPress(at)
      }, LONG_PRESS_MS)
    },
    onPointerMove: (e) => {
      if (Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > LONG_PRESS_SLOP_PX) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel
  }
}

/**
 * Letting go makes the browser send a click, wherever the pointer is by then. It ends this press and means nothing else:
 * it must neither open the image nor close the menu that has just opened.
 */
function swallowClickOfThisPress(): void {
  const swallow = (e: MouseEvent): void => e.stopPropagation()
  const done = (): void => {
    // The click comes right after the release, before any timer
    window.setTimeout(() => window.removeEventListener('click', swallow, true))
    window.removeEventListener('pointerup', done, true)
    window.removeEventListener('pointercancel', done, true)
  }
  window.addEventListener('click', swallow, true)
  window.addEventListener('pointerup', done, true)
  window.addEventListener('pointercancel', done, true)
}
